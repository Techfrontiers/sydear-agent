// Multi-user SYDEAR Agent Core Server: auth, encrypted settings, Gateway/InstaBox
// proxies, static Web UI, and per-user Telegram bots.

import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { readFileSync, statSync } from "node:fs";
import { extname, join, normalize } from "node:path";
import { isWebPath } from "../scripts/serve-web.mjs";
import { createNoneProvider, createComputeProvider } from "./compute.js";
import "./compute-instabox.js";
import { MODELS } from "./provider.js";
import { redactSecrets } from "./secrets.js";
import { classifyCreditError, errorBodyText } from "./credit-errors.js";
import { DEFAULT_CHAT_MAX_TOKENS, boundTurnBudgetTokens, clampMaxTokens } from "./context-budget.js";
import { boundTimeout, createTimeoutSignal } from "./timeouts.js";
import { createCoreStore, loadMasterKey } from "./core-store.js";
import {
  MOBILE_CLIENT_ID, MOBILE_CODE_TTL_MS, MOBILE_REDIRECT_URI, MOBILE_TOKEN_TTL_MS,
  hashSecret, isAllowedRedirectUri, isValidPkceChallenge, isValidState,
  mobileAuthorizePage, newMobileAccessToken, parseBearerToken, pkceMatches, randomUrlToken,
} from "./mobile-auth.js";
import { randomUUID } from "node:crypto";
import { contentDispositionAttachment } from "./file-tools.js";
import { extractIssuedKey, gatewayEndpoint, streamInternalChat } from "./core-chat.js";
import { createTelegramManager } from "./telegram-manager.js";
import { createRoutineScheduler } from "./routines.js";
import { MAX_ACTIVE_JOBS, createJobRunner } from "./jobs.js";
import { createConnectorService } from "./connectors.js";
import { fetchPublicWebPage, searchPublicWeb } from "./web-tools.js";
import { createReverseGeocoder, parseCoordinate } from "./geocode.js";
import {
  AGENT_PLATFORM_URL, CONSOLE_URL, SPU_RATE_NOTE, approxThb, bangkokIso, identitySystemPrompt,
} from "./identity.js";

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json",
};

const NO_CACHE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate",
  Pragma: "no-cache",
  Expires: "0",
};

// Deterministic per-deploy build id: short git HEAD when available, otherwise
// package.json version + mtime, finally the startup timestamp.
export function computeBuildVersion(root = process.cwd()) {
  try {
    const out = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: root, encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (/^[0-9a-f]{4,40}$/i.test(out)) return out;
  } catch { /* not a git checkout */ }
  try {
    const pkgPath = join(root, "package.json");
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    const mtime = Math.floor(statSync(pkgPath).mtimeMs);
    return `${pkg.version || "0"}-${mtime.toString(36)}`;
  } catch { /* fall through */ }
  return "t" + Date.now().toString(36);
}

const HTML_ESCAPES = { "&": "&amp;", '"': "&quot;", "<": "&lt;", ">": "&gt;" };

// Version-stamp index.html for Core mode so mobile browsers never reuse an old module graph.
export function injectBuildVersion(html, version) {
  const v = encodeURIComponent(version);
  const meta = `<meta name="sydear-build" content="${String(version).replace(/[&"<>]/g, c => HTML_ESCAPES[c])}">`;
  let out = String(html)
    .replace(/(<script\s+src="src\/vendor\/sweetalert2\.all\.min\.js)("[^>]*>)/, `$1?v=${v}$2`)
    .replace(/(<script\s+type="module"\s+src="src\/app\.js)("[^>]*>)/, `$1?v=${v}$2`);
  if (!/<meta\s+name="sydear-build"/.test(out)) out = out.replace(/<head>/, () => `<head>\n${meta}`);
  return out;
}

const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
};

const PAGE_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com",
  "img-src 'self' data: blob: https:",
  "media-src 'self' blob: data:",
  "connect-src 'self' https: wss:",
  "worker-src 'self' blob:",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self' https://portal.sydear.space https://sydear.space",
].join("; ");

const JSON_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
  ...SECURITY_HEADERS,
};

function parseCookies(header) {
  const out = {};
  for (const part of String(header || "").split(";")) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (key) {
      try { out[key] = decodeURIComponent(value); }
      catch { out[key] = value; }
    }
  }
  return out;
}

function sendJson(res, status, body, extraHeaders = null) {
  const payload = JSON.stringify(body);
  res.writeHead(status, extraHeaders ? { ...JSON_HEADERS, ...extraHeaders } : JSON_HEADERS);
  res.end(payload);
}

async function readBody(req, limit = 1_000_000) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) {
      const err = new Error("คำขอใหญ่เกินไป");
      err.status = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  if (!chunks.length) return "";
  return Buffer.concat(chunks).toString("utf8");
}

// Chat requests may carry compressed image attachments (base64), so the chat
// proxy accepts up to 8 MB (nginx in front allows 10 MB).
export const CHAT_BODY_LIMIT = 8_000_000;
export const FILE_BODY_LIMIT = 4_000_000;
export const ARTIFACT_BODY_LIMIT = 1_000_000;

async function readJson(req, limit) {
  const raw = await readBody(req, limit);
  if (!raw) return {};
  let parsed;
  try { parsed = JSON.parse(raw); }
  catch {
    const err = new Error("JSON ไม่ถูกต้อง");
    err.status = 400;
    throw err;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    const err = new Error("รูปแบบข้อมูล JSON ไม่ถูกต้อง");
    err.status = 400;
    throw err;
  }
  return parsed;
}

function requestHost(req) {
  return String(req.headers["x-forwarded-host"] || req.headers.host || "").split(",")[0].trim();
}

function originAllowed(req, authMode) {
  const host = requestHost(req);
  const check = (value) => {
    if (!value) return false;
    try { return new URL(value).host === host; }
    catch { return false; }
  };
  if (req.headers.origin) return check(req.headers.origin);
  if (req.headers.referer) return check(req.headers.referer);
  // Non-browser local clients (curl) may omit Origin. Cookie CSRF applies
  // to gateway mode, where browsers always send Origin on POST/PUT/DELETE.
  return authMode === "local";
}

function mutatingOriginAllowed(req, authMode, path) {
  if (originAllowed(req, authMode)) return true;
  // Native apps send Authorization instead of cookies, so CSRF via cookie
  // does not apply. Token exchange is a public PKCE POST from the app.
  if (path === "/api/mobile/token") return true;
  if (parseBearerToken(req.headers.authorization || req.headers.Authorization)) return true;
  return false;
}

function identityView(identity) {
  return { agent_name: identity.agentName, agent_persona: identity.agentPersona };
}

function loginPayload(loginUrl) {
  return { error: "unauthorized", loginUrl };
}

function banned(user) {
  if (!user || typeof user !== "object") return false;
  if (user.banned === true || user.is_banned === true || user.isBanned === true) return true;
  const status = String(user.ban_status || user.banStatus || user.status || "").toLowerCase();
  return status === "banned" || status === "ban";
}

function normalizeUser(raw) {
  if (!raw || typeof raw !== "object") return null;
  const userId = raw.user_id ?? raw.userId ?? raw.id;
  if (userId == null || userId === "") return null;
  return {
    user_id: String(userId),
    email: raw.email || raw.user_email || "",
    displayName: raw.display_name || raw.displayName || raw.name || "",
    creditBalance: raw.credit_balance ?? raw.creditBalance ?? null,
    banned: banned(raw),
  };
}

function bytesToBase64(bytes) {
  return Buffer.from(bytes).toString("base64");
}

function base64ToBytes(text) {
  return new Uint8Array(Buffer.from(String(text || ""), "base64"));
}

export async function createCoreRuntime({
  env = process.env,
  root = process.cwd(),
  fetchImpl = globalThis.fetch,
  telegramRequest = globalThis.fetch,
  log = console,
  dbPath,
  keyPath,
  routineRunPrompt,
  routineDeliverTelegram,
  routineNow = () => Date.now(),
  routineIntervalMs = 30_000,
  startRoutines = true,
  jobRunPrompt,
  jobNow = () => Date.now(),
  jobTimeoutMs,
  connectorFetchImpl,
  connectorLookup,
  webFetchImpl,
  geocodeFetchImpl,
  webLookup,
  webRateLimit = 30,
  fileTtlMs,
  artifactTtlMs,
  artifactBaseUrl: artifactBaseUrlOption,
  sweepIntervalMs = 5 * 60 * 1000,
  storeNow,
  buildVersion: buildVersionOption,
} = {}) {
  const buildVersion = String(buildVersionOption || computeBuildVersion(root));
  const authMode = env.SYDEAR_CORE_AUTH_MODE === "gateway" ? "gateway" : "local";
  const loginUrl = env.SYDEAR_LOGIN_URL || "https://portal.sydear.space";
  const gatewayBase = env.SYDEAR_GATEWAY_INTERNAL_URL || "http://127.0.0.1:28080";
  const instaboxBaseUrl = env.SYDEAR_INSTABOX_BASE_URL || undefined;
  const masterKey = loadMasterKey({ env, authMode, keyPath, log });
  const artifactBaseUrl = String(artifactBaseUrlOption ?? env.SYDEAR_ARTIFACT_BASE_URL ?? "").trim().replace(/\/+$/, "");
  let artifactHost = "";
  if (artifactBaseUrl) {
    try { artifactHost = new URL(artifactBaseUrl).hostname.toLowerCase(); }
    catch { artifactHost = ""; }
  }
  const store = createCoreStore({
    dbPath: dbPath || env.SYDEAR_CORE_DB_PATH || "./data/sydear-core.db",
    masterKey,
    ...(fileTtlMs !== undefined ? { fileTtlMs } : {}),
    ...(artifactTtlMs !== undefined ? { artifactTtlMs } : {}),
    ...(typeof storeNow === "function" ? { now: storeNow } : {}),
  });
  function withArtifactUrl(meta) {
    if (!meta) return null;
    return {
      ...meta,
      url: artifactBaseUrl ? `${artifactBaseUrl}/p/${encodeURIComponent(meta.id)}` : "",
    };
  }
  const sweepTimer = sweepIntervalMs > 0
    ? setInterval(() => {
        try {
          store.purgeExpiredFiles();
          store.purgeExpiredArtifacts();
        } catch { /* non-fatal */ }
      }, sweepIntervalMs)
    : null;
  sweepTimer?.unref?.();


  // Per-user SSE notification streams (in-memory hub, cleaned up on close).
  const notificationStreams = new Map(); // userId -> Set<{ res, timer }>
  function emitNotification(userId, notification) {
    const subs = notificationStreams.get(String(userId));
    if (!subs || !subs.size) return;
    const payload = `event: notification\ndata: ${JSON.stringify(notification)}\n\n`;
    for (const sub of [...subs]) {
      try {
        sub.res.write(payload);
      } catch {
        clearInterval(sub.timer);
        subs.delete(sub);
      }
    }
    if (!subs.size) notificationStreams.delete(String(userId));
  }
  function closeNotificationStreams() {
    for (const subs of notificationStreams.values()) {
      for (const sub of subs) {
        clearInterval(sub.timer);
        try { sub.res.end(); } catch { /* ignore */ }
      }
    }
    notificationStreams.clear();
  }

  const telegram = createTelegramManager({
    request: telegramRequest,
    getIdentity: userId => store.getIdentity(userId),
    getSelfTools: userId => ({
      getIdentity: () => store.getIdentity(userId),
      saveIdentity: patch => store.saveIdentity(userId, {
        ...(patch.agent_name !== undefined ? { agentName: patch.agent_name } : {}),
        ...(patch.agent_persona !== undefined ? { agentPersona: patch.agent_persona } : {}),
      }),
      listRoutines: () => store.listRoutines(userId),
      createRoutine: payload => store.createRoutine(userId, payload, { now: routineNow() }),
      updateRoutine: (id, payload) => store.updateRoutine(userId, id, payload, { now: routineNow() }),
      deleteRoutine: id => store.deleteRoutine(userId, id),
      listSkills: () => store.listSkills(userId),
      createSkill: payload => store.createSkill(userId, payload),
      updateSkill: (id, payload) => store.updateSkill(userId, id, payload),
      deleteSkill: id => store.deleteSkill(userId, id),
      listJobs: () => store.listJobs(userId),
      startJob: payload => jobs.start(userId, payload),
    }),
    getFileTools: userId => ({
      listFiles: () => store.listFiles(userId),
      readFile: id => store.getFile(userId, id),
      writeFile: payload => store.saveFile(userId, payload),
      deleteFile: id => store.deleteFile(userId, id),
      downloadBaseUrl: AGENT_PLATFORM_URL,
    }),
    getArtifactTools: userId => ({
      listArtifacts: () => store.listArtifacts(userId).map(withArtifactUrl),
      publishArtifact: payload => withArtifactUrl(store.createArtifact(userId, payload)),
      deleteArtifact: id => store.deleteArtifact(userId, id),
    }),
    fetchImpl,
    instaboxBaseUrl,
    log,
    createChat: ({ apiKey, model, timeoutMs, ...opts }) => streamInternalChat({
      ...opts, apiKey, model, timeoutMs, baseUrl: gatewayBase, fetchImpl,
    }),
  });

  async function defaultRoutineRunPrompt({ routine, settings, memories }) {
    const apiKey = String(settings.sydearApiKey || env.SYDEAR_ROUTINE_GATEWAY_KEY || "").trim();
    if (!apiKey) {
      throw new Error("ยังไม่ได้ตั้งค่าคีย์ SYDEAR Gateway กรุณาตั้งค่าคีย์ก่อนใช้งานงานตั้งเวลา");
    }
    const tz = routine.timezone || "Asia/Bangkok";
    let nowLabel = "";
    try {
      nowLabel = new Intl.DateTimeFormat("th-TH", {
        timeZone: tz, dateStyle: "medium", timeStyle: "short",
      }).format(new Date(routineNow()));
    } catch {
      nowLabel = new Date(routineNow()).toISOString();
    }
    const who = store.getIdentity(settings.userId);
    let sys = identitySystemPrompt({
      agentName: who.agentName, agentPersona: who.agentPersona,
      model: settings.model || MODELS[0], now: new Date(routineNow()), withTools: false,
    }) + `\nขณะนี้คุณกำลังดำเนินงานตั้งเวลาอัตโนมัติ\nชื่องาน: ${routine.name}\nเวลาปัจจุบัน (${tz}): ${nowLabel}\nกรุณาตอบอย่างกระชับ ชัดเจน และตรงตามคำสั่งของผู้ใช้`;
    if (Array.isArray(memories) && memories.length) {
      const lines = memories.slice(0, 30).map(m => "- " + m.text).join("\n");
      sys += `\n\nความจำส่วนตัวของผู้ใช้:\n${lines}`;
    }
    const result = await streamInternalChat({
      baseUrl: gatewayBase,
      apiKey,
      model: settings.model || MODELS[0],
      messages: [
        { role: "system", content: sys },
        { role: "user", content: routine.prompt },
      ],
      maxTokens: DEFAULT_CHAT_MAX_TOKENS,
      timeoutMs: settings.llmTimeoutMs,
      fetchImpl,
    });
    return { text: result.content || "" };
  }

  async function defaultRoutineDeliverTelegram({ userId, settings, text }) {
    const status = telegram.getUserBotStatus(userId);
    const token = String(settings.telegramBotToken || "").trim();
    const ownerId = String(settings.telegramOwnerId || "").trim();
    if (status.state !== "running" || !token || !ownerId) {
      return { delivered: false, reason: "บอท Telegram ยังไม่ได้เชื่อมต่อหรือหยุดทำงานอยู่" };
    }
    const extras = [token, settings.sydearApiKey].filter(Boolean);
    const bodyText = String(text || "");
    const chunks = [];
    for (let i = 0; i < bodyText.length; i += 4000) {
      chunks.push(bodyText.slice(i, i + 4000));
    }
    if (!chunks.length) chunks.push("(ไม่มีข้อความ)");
    for (const chunk of chunks) {
      try {
        const res = await telegramRequest(`https://api.telegram.org/bot${token}/sendMessage`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ chat_id: ownerId, text: chunk }),
        });
        if (!res || !res.ok) {
          return { delivered: false, reason: `ส่งข้อความ Telegram ไม่สำเร็จ (${res?.status || "error"})` };
        }
      } catch (err) {
        return {
          delivered: false,
          reason: redactSecrets(err?.message || "ส่งข้อความ Telegram ไม่สำเร็จ", extras),
        };
      }
    }
    return { delivered: true };
  }

  const routines = createRoutineScheduler({
    store,
    runPrompt: routineRunPrompt || defaultRoutineRunPrompt,
    deliverTelegram: routineDeliverTelegram || defaultRoutineDeliverTelegram,
    onNotification: emitNotification,
    now: routineNow,
    intervalMs: routineIntervalMs,
    log,
  });

  // Background tasks reuse the routine prompt pattern (user's model + synced
  // memories) but are abortable. Tests inject jobRunPrompt: no LLM credits.
  async function defaultJobRunPrompt({ job, settings, memories, signal }) {
    const apiKey = String(settings.sydearApiKey || env.SYDEAR_ROUTINE_GATEWAY_KEY || "").trim();
    if (!apiKey) {
      throw new Error("ยังไม่ได้ตั้งค่าคีย์ SYDEAR Gateway กรุณาตั้งค่าคีย์ก่อนใช้งานงานเบื้องหลัง");
    }
    let nowLabel = "";
    try {
      nowLabel = new Intl.DateTimeFormat("th-TH", {
        timeZone: "Asia/Bangkok", dateStyle: "medium", timeStyle: "short",
      }).format(new Date(jobNow()));
    } catch {
      nowLabel = new Date(jobNow()).toISOString();
    }
    const who = store.getIdentity(settings.userId);
    let sys = identitySystemPrompt({
      agentName: who.agentName, agentPersona: who.agentPersona,
      model: settings.model || MODELS[0], now: new Date(jobNow()), withTools: false,
    }) + `\nขณะนี้คุณกำลังทำงานเบื้องหลังตามคำสั่งของผู้ใช้\nชื่องาน: ${job.title}\nเวลาปัจจุบัน (Asia/Bangkok): ${nowLabel}\nกรุณาตอบอย่างครบถ้วน ชัดเจน และตรงตามคำสั่งของผู้ใช้`;
    if (Array.isArray(memories) && memories.length) {
      const lines = memories.slice(0, 30).map(m => "- " + m.text).join("\n");
      sys += `\n\nความจำส่วนตัวของผู้ใช้:\n${lines}`;
    }
    const result = await streamInternalChat({
      baseUrl: gatewayBase,
      apiKey,
      model: settings.model || MODELS[0],
      messages: [
        { role: "system", content: sys },
        { role: "user", content: job.prompt },
      ],
      maxTokens: DEFAULT_CHAT_MAX_TOKENS,
      timeoutMs: settings.llmTimeoutMs,
      signal,
      fetchImpl,
    });
    return { text: result.content || "" };
  }

  store.failInterruptedJobs();
  const jobs = createJobRunner({
    store,
    runPrompt: jobRunPrompt || defaultJobRunPrompt,
    onNotification: emitNotification,
    now: jobNow,
    timeoutMs: jobTimeoutMs,
    log,
  });
  const connectors = createConnectorService({
    store,
    fetchImpl: connectorFetchImpl || fetchImpl,
    ...(connectorLookup ? { lookup: connectorLookup } : {}),
  });

  function extrasFor(priv) {
    return [priv.sydearApiKey, priv.instaboxApiKey, priv.telegramBotToken].filter(Boolean);
  }

  function computeFor(priv) {
    if (priv.computeProvider !== "instabox") return createNoneProvider();
    return createComputeProvider({
      provider: "instabox",
      apiKey: priv.instaboxApiKey,
      machineId: priv.instaboxMachineId,
      machineName: priv.instaboxMachineName,
      timeoutMs: priv.toolTimeoutMs,
      fetchImpl,
      baseUrl: instaboxBaseUrl,
    });
  }

  // Built-in web tools: per-user sliding window (default 30 calls per minute).
  const webCalls = new Map();
  function webRateLimited(userId) {
    const now = Date.now();
    const recent = (webCalls.get(userId) || []).filter(t => now - t < 60_000);
    if (recent.length >= webRateLimit) { webCalls.set(userId, recent); return true; }
    recent.push(now);
    webCalls.set(userId, recent);
    return false;
  }

  const reverseGeocode = createReverseGeocoder({ fetchImpl: geocodeFetchImpl || globalThis.fetch });

  async function syncTelegram(userId) {
    const priv = store.getPrivate(userId);
    if (!priv.telegramEnabled) {
      await telegram.stopUserBot(userId);
      return telegram.getUserBotStatus(userId);
    }
    return telegram.startUserBot(userId, priv);
  }

  async function restoreTelegramBots() {
    for (const userId of store.listTelegramEnabledUserIds()) {
      try { await syncTelegram(userId); }
      catch (err) {
        log.error?.("restore telegram failed: " + redactSecrets(err?.message || err));
      }
    }
  }

  async function lookupGatewayUser(session) {
    if (!session) return null;
    let res;
    try {
      res = await fetchImpl(gatewayEndpoint(gatewayBase, "/v1/auth/me"), {
        method: "GET",
        redirect: "error",
        headers: { Cookie: "sydear_session=" + session, Accept: "application/json" },
      });
    } catch {
      return null;
    }
    if (res.status === 401 || res.status === 403) return null;
    if (!res.ok) return null;
    let body;
    try { body = await res.json(); }
    catch { return null; }
    const user = normalizeUser(body.user || body);
    if (!user || user.banned) return null;
    user.cookie = session;
    return user;
  }

  async function authenticateCookie(req) {
    const cookies = parseCookies(req.headers.cookie);
    return lookupGatewayUser(cookies.sydear_session);
  }

  async function authenticateMobile(req) {
    const token = parseBearerToken(req.headers.authorization || req.headers.Authorization);
    if (!token) return null;
    const record = store.getMobileTokenByHash(hashSecret(token));
    if (!record) return null;
    store.touchMobileToken(hashSecret(token));
    if (authMode === "local") {
      return {
        user_id: record.userId,
        email: record.email,
        displayName: record.displayName || "เจ้าของเครื่องนี้",
        creditBalance: null,
        cookie: "",
        mobile: true,
      };
    }
    const live = await lookupGatewayUser(record.gatewaySession);
    if (!live) return null;
    if (live.user_id !== record.userId) return null;
    live.mobile = true;
    return live;
  }

  async function authenticate(req) {
    if (authMode === "local") {
      const bearer = parseBearerToken(req.headers.authorization || req.headers.Authorization);
      if (bearer) return authenticateMobile(req);
      return {
        user_id: "local-owner",
        email: "",
        displayName: "เจ้าของเครื่องนี้",
        creditBalance: null,
        cookie: "",
      };
    }
    // A presented mobile Bearer token is authoritative: never fall back to cookies.
    if (parseBearerToken(req.headers.authorization || req.headers.Authorization)) {
      return authenticateMobile(req);
    }
    return authenticateCookie(req);
  }

  // Android in-app update feed. Files live outside the repo (default
  // /var/lib/sydear-agent/app) so git pull never clobbers the published APK.
  async function serveAppDownloadPage(req, res) {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8", ...SECURITY_HEADERS });
      return res.end("Method Not Allowed");
    }
    const appDir = process.env.SYDEAR_APP_DIR || "/var/lib/sydear-agent/app";
    let info = null;
    try { info = JSON.parse((await readFile(join(appDir, "update.json"))).toString("utf8")); } catch {}
    const esc = v => String(v ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
    const version = info ? `เวอร์ชัน ${esc(info.versionName)} (รุ่น ${esc(info.versionCode)})` : "ยังไม่มีไฟล์ให้ดาวน์โหลด";
    const notes = info?.notes ? `<p>${esc(info.notes)}</p>` : "";
    const button = info
      ? `<a class="btn" href="/app/sydear-agent.apk">ดาวน์โหลดแอป Android</a>`
      : "";
    const html = `<!doctype html><html lang="th"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>ดาวน์โหลด SYDEAR Agent</title>
<style>body{font-family:system-ui,sans-serif;background:#F7F6FB;color:#18181B;margin:0;display:grid;place-items:center;min-height:100dvh}
.card{background:#fff;border:1px solid #EAE7F5;border-radius:24px;padding:32px;max-width:420px;margin:20px;text-align:center;box-shadow:0 14px 36px rgba(109,40,217,.10)}
h1{font-size:22px;margin:0 0 8px}.ver{color:#6D28D9;font-weight:700}p{color:#6B7280}
.btn{display:inline-block;background:linear-gradient(135deg,#7C3AED,#6D28D9);color:#fff;text-decoration:none;
padding:14px 28px;border-radius:14px;font-weight:700;margin-top:12px}</style></head>
<body><main class="card"><h1>SYDEAR Agent สำหรับ Android</h1>
<div class="ver">${version}</div>${notes}${button}
<p>ติดตั้งแล้วอัปเดตรุ่นต่อไปได้จากในแอปโดยตรง ไม่ต้องลบแอปเก่า</p>
<p><a href="/">กลับไปหน้าเว็บ SYDEAR Agent</a></p></main></body></html>`;
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      ...SECURITY_HEADERS,
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
    });
    return res.end(req.method === "HEAD" ? undefined : html);
  }

  async function serveAppUpdate(req, res, pathname) {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8", ...SECURITY_HEADERS });
      return res.end("Method Not Allowed");
    }
    const appDir = process.env.SYDEAR_APP_DIR || "/var/lib/sydear-agent/app";
    try {
      if (pathname === "/app/update.json") {
        const body = await readFile(join(appDir, "update.json"));
        JSON.parse(body.toString("utf8")); // never serve a broken feed
        res.writeHead(200, { ...JSON_HEADERS, "Content-Length": String(body.length) });
        return res.end(req.method === "HEAD" ? undefined : body);
      }
      const apkPath = join(appDir, "sydear-agent.apk");
      const size = statSync(apkPath).size;
      res.writeHead(200, {
        "Content-Type": "application/vnd.android.package-archive",
        "Content-Length": String(size),
        "Content-Disposition": 'attachment; filename="sydear-agent.apk"',
        "Cache-Control": "no-store",
        ...SECURITY_HEADERS,
      });
      if (req.method === "HEAD") return res.end();
      return createReadStream(apkPath).pipe(res);
    } catch {
      res.writeHead(404, { ...JSON_HEADERS });
      return res.end(req.method === "HEAD" ? undefined : JSON.stringify({ error: "ยังไม่มีไฟล์อัปเดต" }));
    }
  }

  async function serveStatic(req, res, pathname) {
    if ((req.method !== "GET" && req.method !== "HEAD") || !isWebPath(pathname)) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      return res.end(req.method === "HEAD" ? undefined : "ไม่พบไฟล์");
    }
    const rel = pathname === "/" ? "index.html" : normalize(pathname.slice(1));
    try {
      let body = await readFile(join(root, rel));
      if (rel === "index.html") body = Buffer.from(injectBuildVersion(body.toString("utf8"), buildVersion), "utf8");
      res.writeHead(200, {
        "Content-Type": TYPES[extname(rel)] || "application/octet-stream",
        ...NO_CACHE_HEADERS,
        ...SECURITY_HEADERS,
        ...(rel === "index.html" ? { "Content-Security-Policy": PAGE_CSP } : {}),
      });
      res.end(req.method === "HEAD" ? undefined : body);
    } catch {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(req.method === "HEAD" ? undefined : "ไม่พบไฟล์");
    }
  }

  function parseAuthorizeQuery(url) {
    const q = {
      client_id: url.searchParams.get("client_id") || MOBILE_CLIENT_ID,
      redirect_uri: url.searchParams.get("redirect_uri") || "",
      state: url.searchParams.get("state") || "",
      code_challenge: url.searchParams.get("code_challenge") || "",
      code_challenge_method: url.searchParams.get("code_challenge_method") || "",
      response_type: url.searchParams.get("response_type") || "code",
    };
    q.continueUrl = "/mobile/authorize?" + new URLSearchParams({
      client_id: q.client_id,
      redirect_uri: q.redirect_uri,
      state: q.state,
      code_challenge: q.code_challenge,
      code_challenge_method: q.code_challenge_method,
      response_type: q.response_type,
    }).toString();
    return q;
  }

  function authorizeParamsValid(q) {
    return q.client_id === MOBILE_CLIENT_ID
      && q.response_type === "code"
      && isAllowedRedirectUri(q.redirect_uri)
      && isValidState(q.state)
      && isValidPkceChallenge(q.code_challenge)
      && q.code_challenge_method === "S256";
  }

  function sendHtml(res, status, html) {
    res.writeHead(status, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      ...SECURITY_HEADERS,
    });
    res.end(html);
  }

  function redirectDeepLink(res, redirectUri, params) {
    const target = redirectUri + "?" + new URLSearchParams(params).toString();
    res.writeHead(302, {
      Location: target,
      "Cache-Control": "no-store",
      ...SECURITY_HEADERS,
    });
    res.end();
  }

  async function readForm(req) {
    const raw = await readBody(req, 20_000);
    return Object.fromEntries(new URLSearchParams(raw));
  }

  async function handleMobileAuthorize(req, res, url) {
    const method = (req.method || "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD" && method !== "POST") {
      res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8", ...SECURITY_HEADERS });
      return res.end("method_not_allowed");
    }
    let q = parseAuthorizeQuery(url);
    if (method === "POST") {
      if (!originAllowed(req, authMode) && authMode === "gateway") {
        return sendHtml(res, 403, mobileAuthorizePage({
          loginUrl, consoleUrl: CONSOLE_URL, authenticated: false, query: q,
          error: "คำขอไม่ถูกต้อง กรุณาเริ่มเข้าสู่ระบบจากแอปอีกครั้ง",
        }));
      }
      const form = await readForm(req);
      q = {
        client_id: form.client_id || MOBILE_CLIENT_ID,
        redirect_uri: form.redirect_uri || "",
        state: form.state || "",
        code_challenge: form.code_challenge || "",
        code_challenge_method: form.code_challenge_method || "",
        response_type: form.response_type || "code",
      };
      q.continueUrl = "/mobile/authorize";
      if (!authorizeParamsValid(q)) {
        return sendHtml(res, 400, mobileAuthorizePage({
          loginUrl, consoleUrl: CONSOLE_URL, authenticated: false, query: q,
          error: "พารามิเตอร์การอนุญาตไม่ถูกต้อง",
        }));
      }
      const user = authMode === "local"
        ? { user_id: "local-owner", email: "", displayName: "เจ้าของเครื่องนี้", cookie: "" }
        : await authenticateCookie(req);
      if (!user) {
        return sendHtml(res, 401, mobileAuthorizePage({
          loginUrl, consoleUrl: CONSOLE_URL, authenticated: false, query: q,
        }));
      }
      if (form.decision === "deny") {
        return redirectDeepLink(res, q.redirect_uri, { error: "access_denied", state: q.state });
      }
      if (form.decision !== "allow") {
        return sendHtml(res, 400, mobileAuthorizePage({
          loginUrl, consoleUrl: CONSOLE_URL, authenticated: true,
          displayName: user.displayName || user.email, query: q,
          error: "กรุณาเลือกอนุญาตหรือปฏิเสธ",
        }));
      }
      const code = randomUrlToken(32);
      store.saveMobileAuthCode({
        codeHash: hashSecret(code),
        userId: user.user_id,
        email: user.email,
        displayName: user.displayName,
        codeChallenge: q.code_challenge,
        redirectUri: q.redirect_uri,
        state: q.state,
        gatewaySession: user.cookie || "",
        expiresAt: Date.now() + MOBILE_CODE_TTL_MS,
      });
      return redirectDeepLink(res, q.redirect_uri, { code, state: q.state });
    }

    if (!authorizeParamsValid(q)) {
      return sendHtml(res, 400, mobileAuthorizePage({
        loginUrl, consoleUrl: CONSOLE_URL, authenticated: false, query: q,
        error: "พารามิเตอร์การอนุญาตไม่ถูกต้อง",
      }));
    }
    const user = authMode === "local"
      ? { user_id: "local-owner", email: "", displayName: "เจ้าของเครื่องนี้", cookie: "" }
      : await authenticateCookie(req);
    const html = mobileAuthorizePage({
      loginUrl,
      consoleUrl: CONSOLE_URL,
      authenticated: Boolean(user),
      displayName: user?.displayName || user?.email || "",
      query: q,
    });
    if (method === "HEAD") {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        ...SECURITY_HEADERS,
      });
      return res.end();
    }
    return sendHtml(res, user ? 200 : 401, html);
  }

  async function exchangeMobileToken(req, res) {
    const body = await readJson(req, 20_000);
    if (body.grant_type !== "authorization_code")
      return sendJson(res, 400, { error: "grant_type ไม่ถูกต้อง" });
    if (!isAllowedRedirectUri(body.redirect_uri))
      return sendJson(res, 400, { error: "redirect_uri ไม่ถูกต้อง" });
    const code = String(body.code || "");
    const verifier = String(body.code_verifier || "");
    if (!code || !verifier)
      return sendJson(res, 400, { error: "ต้องระบุรหัสอนุญาตและตัวยืนยัน PKCE" });
    const consumed = store.consumeMobileAuthCode(hashSecret(code));
    if (!consumed) return sendJson(res, 400, { error: "รหัสอนุญาตไม่ถูกต้องหรือหมดอายุ" });
    if (consumed.redirectUri !== body.redirect_uri)
      return sendJson(res, 400, { error: "redirect_uri ไม่ตรงกับคำขออนุญาต" });
    if (!pkceMatches(verifier, consumed.codeChallenge))
      return sendJson(res, 400, { error: "ตัวยืนยัน PKCE ไม่ถูกต้อง" });
    if (authMode === "gateway") {
      const live = await lookupGatewayUser(consumed.gatewaySession);
      if (!live || live.user_id !== consumed.userId)
        return sendJson(res, 401, loginPayload(loginUrl));
    }
    const access = newMobileAccessToken();
    const now = Date.now();
    store.saveMobileToken({
      tokenHash: hashSecret(access),
      tokenId: randomUUID(),
      userId: consumed.userId,
      email: consumed.email,
      displayName: consumed.displayName,
      gatewaySession: consumed.gatewaySession,
      createdAt: now,
      expiresAt: now + MOBILE_TOKEN_TTL_MS,
    });
    return sendJson(res, 200, {
      access_token: access,
      token_type: "Bearer",
      expires_in: Math.floor(MOBILE_TOKEN_TTL_MS / 1000),
      user: {
        user_id: consumed.userId,
        email: consumed.email,
        display_name: consumed.displayName,
      },
    });
  }

  async function handleApi(req, res, url) {
    const path = url.pathname;
    const method = req.method || "GET";

    if (path === "/api/health" && (method === "GET" || method === "HEAD")) {
      return sendJson(res, 200, { ok: true, mode: authMode });
    }

    if (path === "/api/version" && (method === "GET" || method === "HEAD")) {
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        ...NO_CACHE_HEADERS,
        "X-Content-Type-Options": "nosniff",
      });
      return res.end(method === "HEAD" ? undefined : JSON.stringify({ version: buildVersion }));
    }

    const mutating = method === "POST" || method === "PUT" || method === "DELETE" || method === "PATCH";
    if (mutating && !mutatingOriginAllowed(req, authMode, path)) {
      return sendJson(res, 403, { error: "forbidden_origin" });
    }

    if (path === "/api/mobile/token" && method === "POST") {
      return exchangeMobileToken(req, res);
    }

    const user = await authenticate(req);
    if (path === "/api/me" && method === "GET") {
      if (!user) return sendJson(res, 401, loginPayload(loginUrl));
      return sendJson(res, 200, {
        authenticated: true,
        userId: user.user_id,
        email: user.email,
        displayName: user.displayName,
        creditBalance: user.creditBalance,
        authMode,
        loginUrl,
        sync: { enabled: true },
      });
    }

    if (!user) return sendJson(res, 401, loginPayload(loginUrl));
    const userId = user.user_id;

    try {
      if (path === "/api/models" && method === "GET") {
        return sendJson(res, 200, { models: MODELS, default: MODELS[0] });
      }
      if (path === "/api/chats" && method === "GET") {
        return sendJson(res, 200, store.listSessions(userId));
      }
      if (path === "/api/mobile/revoke" && method === "POST") {
        const token = parseBearerToken(req.headers.authorization || req.headers.Authorization);
        if (!token) return sendJson(res, 400, { error: "ต้องใช้โทเคนของแอปมือถือ" });
        store.revokeMobileTokenByHash(hashSecret(token));
        return sendJson(res, 200, { ok: true });
      }
      if (path === "/api/settings" && method === "GET") {
        const settings = store.getPublic(userId);
        return sendJson(res, 200, {
          ...settings,
          telegram: telegram.getUserBotStatus(userId),
        });
      }

      if (path === "/api/settings" && method === "PUT") {
        const body = await readJson(req);
        if (body.model && !MODELS.includes(body.model))
          return sendJson(res, 400, { error: "โมเดลไม่ถูกต้อง" });
        if (body.llmTimeoutMs != null) body.llmTimeoutMs = boundTimeout(body.llmTimeoutMs, "llm");
        if (body.toolTimeoutMs != null) body.toolTimeoutMs = boundTimeout(body.toolTimeoutMs, "tool");
        if (body.turnTimeoutMs != null) body.turnTimeoutMs = boundTimeout(body.turnTimeoutMs, "turn");
        if (body.turnBudgetTokens != null) body.turnBudgetTokens = boundTurnBudgetTokens(body.turnBudgetTokens);
        const settings = store.saveSettings(userId, body);
        try {
          const telegramStatus = await syncTelegram(userId);
          return sendJson(res, 200, { ...settings, telegram: telegramStatus });
        } catch (err) {
          return sendJson(res, err?.kind === "conflict" ? 409 : 500, {
            ...settings,
            error: redactSecrets(err?.message || "เริ่มบอท Telegram ไม่สำเร็จ"),
            telegram: telegram.getUserBotStatus(userId),
          });
        }
      }

      if (path === "/api/identity" && method === "GET") {
        return sendJson(res, 200, identityView(store.getIdentity(userId)));
      }

      if (path === "/api/identity" && method === "PUT") {
        const body = await readJson(req);
        const patch = {};
        for (const [snake, camel] of [["agent_name", "agentName"], ["agent_persona", "agentPersona"]]) {
          const value = body[snake] !== undefined ? body[snake] : body[camel];
          if (value === undefined) continue;
          if (value !== null && typeof value !== "string")
            return sendJson(res, 400, { error: "รูปแบบข้อมูลตัวตนของผู้ช่วยไม่ถูกต้อง" });
          // null resets the field to its default.
          patch[camel] = value === null ? "" : value;
        }
        return sendJson(res, 200, identityView(store.saveIdentity(userId, patch)));
      }

      // Live, secret-free account summary for the account_status tool. The credit
      // balance comes from the same Gateway /v1/auth/me lookup that authenticate()
      // just performed with the user's own session cookie (no new auth flow).
      if (path === "/api/account-status" && method === "GET") {
        const priv = store.getPrivate(userId);
        const who = store.getIdentity(userId);
        const spu = user.creditBalance == null || user.creditBalance === "" ? NaN : Number(user.creditBalance);
        const credit = Number.isFinite(spu) ? spu : null;
        const routinesList = store.listRoutines(userId);
        return sendJson(res, 200, {
          email: user.email || "",
          user_id: user.user_id,
          credit_balance_spu: credit,
          approx_thb: approxThb(credit),
          thb_note: SPU_RATE_NOTE,
          console_url: CONSOLE_URL,
          agent_name: who.agentName,
          agent_persona: who.agentPersona,
          features: {
            memories_count: store.listMemories(userId).filter(m => m.enabled).length,
            skills_count: store.listSkills(userId).filter(sk => sk.enabled).length,
            routines_enabled: routinesList.filter(r => r.enabled).length,
            routines_total: routinesList.length,
            active_jobs_count: store.countActiveJobs(userId),
            connectors_count: store.listConnectors(userId).filter(c => c.enabled).length,
            has_gateway_key: Boolean(priv.sydearApiKey),
            has_instabox_key: Boolean(priv.instaboxApiKey),
            telegram_connected: telegram.getUserBotStatus(userId).state === "running",
          },
          server_time_bangkok: bangkokIso(new Date()),
        });
      }

      // Built-in web tools. Authenticated, origin-checked (POST), never cached.
      if ((path === "/api/web/search" || path === "/api/web/fetch") && method === "POST") {
        const body = await readJson(req, 20_000);
        if (webRateLimited(userId))
          return sendJson(res, 429, { error: "เรียกใช้เครื่องมือเว็บถี่เกินไป กรุณารอสักครู่แล้วลองใหม่อีกครั้ง" });
        if (path === "/api/web/search") {
          if (typeof body.query !== "string" || !body.query.trim())
            return sendJson(res, 400, { error: "กรุณาระบุคำค้นหา" });
          return sendJson(res, 200, await searchPublicWeb(body.query, {
            limit: body.limit, fetchImpl: webFetchImpl || globalThis.fetch,
          }));
        }
        if (typeof body.url !== "string" || !body.url.trim())
          return sendJson(res, 400, { error: "กรุณาระบุ URL" });
        return sendJson(res, 200, await fetchPublicWebPage(body.url, {
          maxChars: body.maxChars, fetchImpl: webFetchImpl || globalThis.fetch,
          ...(webLookup ? { lookupImpl: webLookup } : {}),
        }));
      }

      // Reverse geocoding for get_location (Nominatim, cached, never fails the caller).
      if (path === "/api/geocode/reverse" && method === "GET") {
        const lat = parseCoordinate(url.searchParams.get("lat") ?? "", -90, 90);
        const lng = parseCoordinate(url.searchParams.get("lng") ?? "", -180, 180);
        if (lat === null || lng === null)
          return sendJson(res, 400, { error: "พิกัดไม่ถูกต้อง (lat ต้องอยู่ระหว่าง -90 ถึง 90 และ lng ระหว่าง -180 ถึง 180)" });
        if (webRateLimited(userId))
          return sendJson(res, 429, { error: "เรียกใช้เครื่องมือถี่เกินไป กรุณารอสักครู่แล้วลองใหม่อีกครั้ง" });
        const geo = await reverseGeocode(lat, lng);
        delete geo.cached;
        return sendJson(res, 200, geo);
      }

      if (path === "/api/gateway/issue-key" && method === "POST") {
        if (authMode !== "gateway" || !user.cookie)
          return sendJson(res, 400, { error: "ออกคีย์อัตโนมัติได้เฉพาะเมื่อล็อกอินผ่าน SYDEAR Gateway" });
        const upstream = await fetchImpl(gatewayEndpoint(gatewayBase, "/v1/portal/keys/issue"), {
          method: "POST",
          redirect: "error",
          headers: {
            Cookie: "sydear_session=" + user.cookie,
            Accept: "application/json",
            "Content-Type": "application/json",
          },
          body: "{}",
        });
        let payload = {};
        try { payload = await upstream.json(); } catch { payload = {}; }
        if (!upstream.ok) {
          return sendJson(res, upstream.status === 401 ? 401 : 502, {
            error: redactSecrets(payload?.error?.message || payload?.error || "ออกคีย์ไม่สำเร็จ"),
            loginUrl,
          });
        }
        const issued = extractIssuedKey(payload);
        if (!issued) return sendJson(res, 502, { error: "เกตเวย์ไม่ส่งคีย์กลับมา" });
        const settings = store.saveSydearKey(userId, issued);
        return sendJson(res, 200, { ok: true, sydearKeyMask: settings.sydearKeyMask });
      }

      if (path === "/api/gateway/chat" && method === "POST") {
        const priv = store.getPrivate(userId);
        if (!priv.sydearApiKey)
          return sendJson(res, 400, { error: "ยังไม่ได้ตั้งคีย์ SYDEAR Gateway" });
        const body = await readJson(req, CHAT_BODY_LIMIT);
        const extras = extrasFor(priv);
        let upstream;
        const timeout = createTimeoutSignal(priv.llmTimeoutMs || 90_000, "เกตเวย์ตอบช้าเกินกำหนด ลองใหม่อีกครั้ง");
        try {
          upstream = await fetchImpl(gatewayEndpoint(gatewayBase, "/v1/chat/completions"), {
            method: "POST",
            redirect: "error",
            headers: {
              "Content-Type": "application/json",
              Authorization: "Bearer " + priv.sydearApiKey,
              Accept: "text/event-stream",
            },
            body: JSON.stringify({
              model: body.model || priv.model,
              messages: body.messages || [],
              stream: true,
              max_tokens: clampMaxTokens(body.max_tokens ?? body.maxTokens, DEFAULT_CHAT_MAX_TOKENS),
              stream_options: body.stream_options && typeof body.stream_options === "object"
                ? body.stream_options
                : { include_usage: true },
              ...(Array.isArray(body.tools) && body.tools.length ? { tools: body.tools } : {}),
            }),
            signal: timeout.signal,
          });
        } catch (err) {
          timeout.clear();
          return sendJson(res, 502, { error: redactSecrets(err?.message || "เชื่อมต่อเกตเวย์ไม่สำเร็จ", extras) });
        }
        timeout.clear();
        if (!upstream.ok) {
          let detail = "";
          try {
            const errBody = await upstream.json();
            detail = redactSecrets(errorBodyText(errBody), extras);
          } catch { /* ignore */ }
          const credit = classifyCreditError(upstream.status, detail);
          if (credit)
            return sendJson(res, upstream.status, { error: credit.message, code: credit.code });
          if (upstream.status === 429) {
            const retryAfter = upstream.headers?.get?.("retry-after");
            const extraHdrs = retryAfter ? { "Retry-After": retryAfter } : null;
            return sendJson(res, 429, {
              error: "เรียกถี่เกินเพดาน รอสักครู่แล้วลองใหม่",
              code: "rate_limit",
            }, extraHdrs);
          }
          return sendJson(res, upstream.status, {
            error: redactSecrets(detail || `เกตเวย์ตอบกลับผิดพลาด (${upstream.status})`, extras),
          });
        }
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        });
        if (!upstream.body) return res.end();
        try {
          for await (const chunk of upstream.body) res.write(chunk);
        } catch (err) {
          log.error?.("chat proxy stream error: " + redactSecrets(err?.message || err, extras));
        }
        return res.end();
      }

      const computeMatch = path.match(/^\/api\/compute\/(status|wake|exec|read-file|write-file|screenshot|pause)$/);
      if (computeMatch) {
        const action = computeMatch[1];
        if (action === "status" && method !== "GET") return sendJson(res, 405, { error: "method_not_allowed" });
        if (action !== "status" && method !== "POST") return sendJson(res, 405, { error: "method_not_allowed" });
        const priv = store.getPrivate(userId);
        const extras = extrasFor(priv);
        const provider = computeFor(priv);
        const body = method === "POST" ? await readJson(req) : {};
        try {
          if (action === "status") return sendJson(res, 200, await provider.status());
          if (action === "wake") return sendJson(res, 200, await provider.wake());
          if (action === "pause") return sendJson(res, 200, await provider.pause());
          if (action === "exec") {
            const result = await provider.exec(body.command, {
              cwd: body.cwd, timeoutMs: body.timeoutMs,
            });
            return sendJson(res, 200, result);
          }
          if (action === "read-file") {
            const bytes = await provider.readFile(body.path);
            return sendJson(res, 200, { bytes: bytesToBase64(bytes) });
          }
          if (action === "write-file") {
            const data = body.contentBase64 != null
              ? base64ToBytes(body.contentBase64)
              : String(body.content || "");
            await provider.writeFile(body.path, data);
            return sendJson(res, 200, { ok: true });
          }
          if (action === "screenshot") {
            const png = await provider.screenshot();
            return sendJson(res, 200, { bytes: png ? bytesToBase64(png) : null });
          }
        } catch (err) {
          const status = err?.kind === "auth" ? 401 :
            err?.kind === "not_configured" ? 400 :
            err?.kind === "unsupported" ? 400 : 502;
          return sendJson(res, status, {
            error: redactSecrets(err?.message || "เรียกเครื่องไม่สำเร็จ", extras),
            kind: err?.kind || "network",
          });
        }
      }

      // ---------- Synced chat sessions ----------
      if (path === "/api/sessions" && method === "GET") {
        return sendJson(res, 200, store.listSessions(userId));
      }
      if (path === "/api/sessions" && method === "DELETE") {
        const result = store.clearSessions(userId);
        return sendJson(res, 200, { ok: true, ...result });
      }
      if (path === "/api/sessions/active" && method === "PUT") {
        const body = await readJson(req);
        const sid = body.activeSessionId !== undefined ? body.activeSessionId : body.sessionId;
        return sendJson(res, 200, store.setActiveSessionId(userId, sid ?? null));
      }
      const sessionMatch = path.match(/^\/api\/sessions\/([^/]+)$/);
      if (sessionMatch) {
        let sessionId;
        try { sessionId = decodeURIComponent(sessionMatch[1]); }
        catch { return sendJson(res, 400, { error: "รหัสห้องสนทนาไม่ถูกต้อง" }); }
        if (method === "GET") {
          const session = store.getSession(userId, sessionId);
          if (!session) return sendJson(res, 404, { error: "not_found" });
          return sendJson(res, 200, { session });
        }
        if (method === "PUT") {
          const body = await readJson(req, CHAT_BODY_LIMIT);
          return sendJson(res, 200, store.upsertSession(userId, sessionId, body));
        }
        if (method === "DELETE") {
          const result = store.deleteSession(userId, sessionId);
          if (!result.deleted) return sendJson(res, 404, { error: "not_found" });
          return sendJson(res, 200, { ok: true, ...result });
        }
        return sendJson(res, 405, { error: "method_not_allowed" });
      }

      // ---------- Synced memories ----------
      if (path === "/api/memories" && method === "GET") {
        return sendJson(res, 200, { memories: store.listMemories(userId) });
      }
      if (path === "/api/memories" && method === "POST") {
        const body = await readJson(req);
        const result = store.createMemory(userId, body);
        return sendJson(res, result.created ? 201 : 200, {
          memory: result.memory,
          duplicate: result.duplicate,
        });
      }
      if (path === "/api/memories" && method === "DELETE") {
        const result = store.clearMemories(userId);
        return sendJson(res, 200, { ok: true, ...result });
      }
      const memoryMatch = path.match(/^\/api\/memories\/([^/]+)$/);
      if (memoryMatch) {
        let memoryId;
        try { memoryId = decodeURIComponent(memoryMatch[1]); }
        catch { return sendJson(res, 400, { error: "รหัสความจำไม่ถูกต้อง" }); }
        if (method === "PUT") {
          const body = await readJson(req);
          return sendJson(res, 200, store.updateMemory(userId, memoryId, body));
        }
        if (method === "DELETE") {
          const result = store.deleteMemory(userId, memoryId);
          if (!result.deleted) return sendJson(res, 404, { error: "not_found" });
          return sendJson(res, 200, { ok: true, ...result });
        }
        return sendJson(res, 405, { error: "method_not_allowed" });
      }

      // ---------- Scheduled Routines ----------
      if (path === "/api/routines" && method === "GET") {
        return sendJson(res, 200, { routines: store.listRoutines(userId) });
      }
      if (path === "/api/routines" && method === "POST") {
        const body = await readJson(req);
        const result = store.createRoutine(userId, body, { now: routineNow() });
        return sendJson(res, 201, result);
      }
      const routineRunMatch = path.match(/^\/api\/routines\/([^/]+)\/(run|runs)$/);
      if (routineRunMatch) {
        let routineId;
        try { routineId = decodeURIComponent(routineRunMatch[1]); }
        catch { return sendJson(res, 400, { error: "รหัสงานตั้งเวลาไม่ถูกต้อง" }); }
        const sub = routineRunMatch[2];
        if (sub === "run") {
          if (method !== "POST") return sendJson(res, 405, { error: "method_not_allowed" });
          const result = await routines.executeRoutine(userId, routineId, { manual: true });
          return sendJson(res, 200, result);
        }
        if (sub === "runs") {
          if (method !== "GET") return sendJson(res, 405, { error: "method_not_allowed" });
          const runs = store.listRoutineRuns(userId, routineId);
          return sendJson(res, 200, { runs });
        }
      }
      const routineMatch = path.match(/^\/api\/routines\/([^/]+)$/);
      if (routineMatch) {
        let routineId;
        try { routineId = decodeURIComponent(routineMatch[1]); }
        catch { return sendJson(res, 400, { error: "รหัสงานตั้งเวลาไม่ถูกต้อง" }); }
        if (method === "GET") {
          const routine = store.getRoutine(userId, routineId);
          if (!routine) return sendJson(res, 404, { error: "not_found" });
          return sendJson(res, 200, { routine });
        }
        if (method === "PUT") {
          const body = await readJson(req);
          const result = store.updateRoutine(userId, routineId, body, { now: routineNow() });
          return sendJson(res, 200, result);
        }
        if (method === "DELETE") {
          const result = store.deleteRoutine(userId, routineId);
          if (!result.deleted) return sendJson(res, 404, { error: "not_found" });
          return sendJson(res, 200, { ok: true, ...result });
        }
        return sendJson(res, 405, { error: "method_not_allowed" });
      }

      // ---------- Skills Library ----------
      if (path === "/api/skills" && method === "GET") {
        return sendJson(res, 200, { skills: store.listSkills(userId) });
      }
      if (path === "/api/skills" && method === "POST") {
        const body = await readJson(req);
        return sendJson(res, 201, store.createSkill(userId, body));
      }
      const skillMatch = path.match(/^\/api\/skills\/([^/]+)$/);
      if (skillMatch) {
        let skillId;
        try { skillId = decodeURIComponent(skillMatch[1]); }
        catch { return sendJson(res, 400, { error: "รหัสทักษะไม่ถูกต้อง" }); }
        if (method === "GET") {
          const skill = store.getSkill(userId, skillId);
          if (!skill) return sendJson(res, 404, { error: "not_found" });
          return sendJson(res, 200, { skill });
        }
        if (method === "PUT") {
          const body = await readJson(req);
          return sendJson(res, 200, store.updateSkill(userId, skillId, body));
        }
        if (method === "DELETE") {
          const result = store.deleteSkill(userId, skillId);
          if (!result.deleted) return sendJson(res, 404, { error: "not_found" });
          return sendJson(res, 200, { ok: true, ...result });
        }
        return sendJson(res, 405, { error: "method_not_allowed" });
      }

      // ---------- Encrypted Vault ----------
      if (path === "/api/vault" && method === "GET") {
        return sendJson(res, 200, { items: store.listVaultItems(userId) });
      }
      if (path === "/api/vault" && method === "POST") {
        const body = await readJson(req);
        return sendJson(res, 201, store.createVaultItem(userId, body));
      }
      const vaultRevealMatch = path.match(/^\/api\/vault\/([^/]+)\/reveal$/);
      if (vaultRevealMatch) {
        if (method !== "POST") return sendJson(res, 405, { error: "method_not_allowed" });
        let itemId;
        try { itemId = decodeURIComponent(vaultRevealMatch[1]); }
        catch { return sendJson(res, 400, { error: "รหัสรายการในห้องนิรภัยไม่ถูกต้อง" }); }
        return sendJson(res, 200, store.revealVaultItem(userId, itemId));
      }
      const vaultMatch = path.match(/^\/api\/vault\/([^/]+)$/);
      if (vaultMatch) {
        let itemId;
        try { itemId = decodeURIComponent(vaultMatch[1]); }
        catch { return sendJson(res, 400, { error: "รหัสรายการในห้องนิรภัยไม่ถูกต้อง" }); }
        if (method === "PUT") {
          const body = await readJson(req);
          return sendJson(res, 200, store.updateVaultItem(userId, itemId, body));
        }
        if (method === "DELETE") {
          const result = store.deleteVaultItem(userId, itemId);
          if (!result.deleted) return sendJson(res, 404, { error: "not_found" });
          return sendJson(res, 200, { ok: true, ...result });
        }
        return sendJson(res, 405, { error: "method_not_allowed" });
      }

      // ---------- Background Tasks ----------
      if (path === "/api/jobs" && method === "GET") {
        return sendJson(res, 200, {
          jobs: store.listJobs(userId),
          active: store.countActiveJobs(userId),
          maxActive: MAX_ACTIVE_JOBS,
        });
      }
      if (path === "/api/jobs" && method === "POST") {
        const body = await readJson(req);
        const job = jobs.start(userId, body);
        return sendJson(res, 202, { job });
      }
      const jobCancelMatch = path.match(/^\/api\/jobs\/([^/]+)\/cancel$/);
      if (jobCancelMatch) {
        if (method !== "POST") return sendJson(res, 405, { error: "method_not_allowed" });
        let jobId;
        try { jobId = decodeURIComponent(jobCancelMatch[1]); }
        catch { return sendJson(res, 400, { error: "รหัสงานเบื้องหลังไม่ถูกต้อง" }); }
        return sendJson(res, 200, { job: jobs.cancel(userId, jobId) });
      }
      const jobMatch = path.match(/^\/api\/jobs\/([^/]+)$/);
      if (jobMatch) {
        let jobId;
        try { jobId = decodeURIComponent(jobMatch[1]); }
        catch { return sendJson(res, 400, { error: "รหัสงานเบื้องหลังไม่ถูกต้อง" }); }
        if (method === "GET") {
          const job = store.getJob(userId, jobId);
          if (!job) return sendJson(res, 404, { error: "not_found" });
          return sendJson(res, 200, { job });
        }
        if (method === "DELETE") {
          const result = store.deleteJob(userId, jobId);
          if (!result.deleted) return sendJson(res, 404, { error: "not_found" });
          return sendJson(res, 200, { ok: true, ...result });
        }
        return sendJson(res, 405, { error: "method_not_allowed" });
      }

      // ---------- Connector Hub (secrets never leave the server) ----------
      if (path === "/api/connectors" && method === "GET") {
        return sendJson(res, 200, {
          connectors: store.listConnectors(userId),
          presets: store.connectorPresets(),
        });
      }
      if (path === "/api/connectors" && method === "POST") {
        const body = await readJson(req);
        return sendJson(res, 201, store.createConnector(userId, body));
      }
      const connectorMatch = path.match(/^\/api\/connectors\/([^/]+)$/);
      if (connectorMatch) {
        let connectorId;
        try { connectorId = decodeURIComponent(connectorMatch[1]); }
        catch { return sendJson(res, 400, { error: "รหัสตัวเชื่อมต่อไม่ถูกต้อง" }); }
        if (method === "PUT") {
          const body = await readJson(req);
          return sendJson(res, 200, store.updateConnector(userId, connectorId, body));
        }
        if (method === "DELETE") {
          const result = store.deleteConnector(userId, connectorId);
          if (!result.deleted) return sendJson(res, 404, { error: "not_found" });
          return sendJson(res, 200, { ok: true, ...result });
        }
        return sendJson(res, 405, { error: "method_not_allowed" });
      }

      // ---------- Draft-and-Confirm cards ----------
      if (path === "/api/drafts" && method === "GET") {
        return sendJson(res, 200, { drafts: store.listDrafts(userId) });
      }
      if (path === "/api/drafts" && method === "POST") {
        const body = await readJson(req);
        // Always creates a pending draft. Never sends.
        return sendJson(res, 201, store.createDraft(userId, body));
      }
      const draftActionMatch = path.match(/^\/api\/drafts\/([^/]+)\/(send|discard)$/);
      if (draftActionMatch) {
        if (method !== "POST") return sendJson(res, 405, { error: "method_not_allowed" });
        let draftId;
        try { draftId = decodeURIComponent(draftActionMatch[1]); }
        catch { return sendJson(res, 400, { error: "รหัสฉบับร่างไม่ถูกต้อง" }); }
        if (draftActionMatch[2] === "send") {
          return sendJson(res, 200, await connectors.sendDraft(userId, draftId));
        }
        return sendJson(res, 200, store.discardDraft(userId, draftId));
      }
      const draftMatch = path.match(/^\/api\/drafts\/([^/]+)$/);
      if (draftMatch && method === "GET") {
        let draftId;
        try { draftId = decodeURIComponent(draftMatch[1]); }
        catch { return sendJson(res, 400, { error: "รหัสฉบับร่างไม่ถูกต้อง" }); }
        const draft = store.getDraft(userId, draftId);
        if (!draft) return sendJson(res, 404, { error: "not_found" });
        return sendJson(res, 200, { draft });
      }


      // ---------- Per-User File Workspace ----------
      if (path === "/api/files" && method === "GET") {
        return sendJson(res, 200, { files: store.listFiles(userId) });
      }
      if (path === "/api/files" && method === "POST") {
        const body = await readJson(req, FILE_BODY_LIMIT);
        const file = store.saveFile(userId, body);
        return sendJson(res, 201, { file, ...file });
      }
      const fileDownloadMatch = path.match(/^\/api\/files\/([^/]+)\/download$/);
      if (fileDownloadMatch) {
        if (method !== "GET" && method !== "HEAD") return sendJson(res, 405, { error: "method_not_allowed" });
        let fileId;
        try { fileId = decodeURIComponent(fileDownloadMatch[1]); }
        catch { return sendJson(res, 400, { error: "รหัสไฟล์ไม่ถูกต้อง" }); }
        const file = store.getFileRaw(userId, fileId);
        if (!file) return sendJson(res, 404, { error: "ไม่พบไฟล์ หรือไฟล์หมดอายุและถูกลบอัตโนมัติแล้ว" });
        if (file.expired) return sendJson(res, 410, { error: "ไฟล์นี้หมดอายุและถูกลบอัตโนมัติแล้ว" });
        res.writeHead(200, {
          "Content-Type": file.mime_type,
          "Content-Disposition": contentDispositionAttachment(file.name),
          "Content-Security-Policy": "default-src 'none'; sandbox",
          ...SECURITY_HEADERS,
          "Cache-Control": "no-store",
          "Content-Length": String(file.buffer.length),
        });
        return res.end(method === "HEAD" ? undefined : file.buffer);
      }
      const fileMatch = path.match(/^\/api\/files\/([^/]+)$/);
      if (fileMatch) {
        let fileId;
        try { fileId = decodeURIComponent(fileMatch[1]); }
        catch { return sendJson(res, 400, { error: "รหัสไฟล์ไม่ถูกต้อง" }); }
        if (method === "GET") {
          const file = store.getFile(userId, fileId);
          if (!file) return sendJson(res, 404, { error: "not_found" });
          return sendJson(res, 200, { file });
        }
        if (method === "DELETE") {
          const result = store.deleteFile(userId, fileId);
          if (!result.deleted) return sendJson(res, 404, { error: "not_found" });
          return sendJson(res, 200, { ok: true, deleted: true });
        }
        return sendJson(res, 405, { error: "method_not_allowed" });
      }

      // ---------- Per-User Hosted Web Artifacts (3-day auto-TTL) ----------
      if (path === "/api/artifacts" && method === "GET") {
        return sendJson(res, 200, { artifacts: store.listArtifacts(userId).map(withArtifactUrl) });
      }
      if (path === "/api/artifacts" && method === "POST") {
        const body = await readJson(req, ARTIFACT_BODY_LIMIT);
        const artifact = withArtifactUrl(store.createArtifact(userId, body));
        return sendJson(res, 201, { artifact, ...artifact });
      }
      const artifactMatch = path.match(/^\/api\/artifacts\/([^/]+)$/);
      if (artifactMatch) {
        if (method !== "DELETE") return sendJson(res, 405, { error: "method_not_allowed" });
        let artifactId;
        try { artifactId = decodeURIComponent(artifactMatch[1]); }
        catch { return sendJson(res, 400, { error: "รหัสตัวอย่างเว็บไม่ถูกต้อง" }); }
        const result = store.deleteArtifact(userId, artifactId);
        if (!result.deleted) return sendJson(res, 404, { error: "not_found" });
        return sendJson(res, 200, { ok: true, deleted: true });
      }

      // ---------- Per-User Notifications + SSE Stream ----------
      if (path === "/api/notifications" && method === "GET") {
        const unreadOnly = url.searchParams.get("unread_only") === "1" || url.searchParams.get("unread_only") === "true";
        const limit = url.searchParams.get("limit");
        return sendJson(res, 200, store.listNotifications(userId, { unreadOnly, limit }));
      }
      if (path === "/api/notifications/read" && method === "POST") {
        const body = await readJson(req);
        return sendJson(res, 200, store.markNotificationsRead(userId, {
          id: body?.id || null,
          all: Boolean(body?.all),
        }));
      }
      if (path === "/api/notifications/stream" && method === "GET") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-store, must-revalidate",
          "Connection": "keep-alive",
          "X-Content-Type-Options": "nosniff",
          "X-Accel-Buffering": "no",
        });
        const unread_count = store.countUnreadNotifications(userId);
        res.write(`event: ready\ndata: ${JSON.stringify({ unread_count })}\n\n`);
        const timer = setInterval(() => {
          try { res.write(": ping\n\n"); } catch { cleanup(); }
        }, 25_000);
        timer.unref?.();
        const sub = { res, timer };
        const uid = String(userId);
        let subs = notificationStreams.get(uid);
        if (!subs) { subs = new Set(); notificationStreams.set(uid, subs); }
        while (subs.size >= 10) {
          const oldest = subs.values().next().value;
          if (!oldest) break;
          clearInterval(oldest.timer);
          subs.delete(oldest);
          try { oldest.res.end(); } catch { /* ignore */ }
        }
        subs.add(sub);
        const cleanup = () => {
          clearInterval(timer);
          subs.delete(sub);
          if (!subs.size) notificationStreams.delete(uid);
        };
        req.on("close", cleanup);
        res.on("close", cleanup);
        return;
      }
      const notifMatch = path.match(/^\/api\/notifications\/([^/]+)$/);
      if (notifMatch) {
        if (method !== "DELETE") return sendJson(res, 405, { error: "method_not_allowed" });
        let notifId;
        try { notifId = decodeURIComponent(notifMatch[1]); }
        catch { return sendJson(res, 400, { error: "รหัสการแจ้งเตือนไม่ถูกต้อง" }); }
        const result = store.deleteNotification(userId, notifId);
        if (!result.deleted) return sendJson(res, 404, { error: "not_found" });
        return sendJson(res, 200, { ok: true, unread_count: result.unread_count });
      }

      return sendJson(res, 404, { error: "not_found" });
    } catch (err) {
      const status = err.status || 500;
      return sendJson(res, status, {
        error: redactSecrets(err?.message || "เซิร์ฟเวอร์ผิดพลาด"),
        ...(err?.draft ? { draft: err.draft } : {}),
      });
    }
  }

  const ARTIFACT_CSP =
    "default-src 'self' 'unsafe-inline' 'unsafe-eval' https: data: blob:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'";

  function minimalArtifactPage(title, heading, body) {
    return `<!doctype html><html lang="th"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>${title}</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;font-family:system-ui,-apple-system,sans-serif;background:#f8fafc;color:#0f172a;padding:24px}.card{max-width:460px;background:#fff;border:1px solid #e2e8f0;border-radius:16px;padding:28px;text-align:center;box-shadow:0 4px 20px rgba(15,23,42,.06)}h1{margin:0 0 8px;font-size:18px}p{margin:0;color:#475569;font-size:14px;line-height:1.6}</style></head><body><div class="card"><h1>${heading}</h1><p>${body}</p></div></body></html>`;
  }

  function handleArtifactHost(req, res, url) {
    const method = (req.method || "GET").toUpperCase();
    const baseHeaders = {
      "Content-Type": "text/html; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "X-Robots-Tag": "noindex, nofollow",
      "X-Frame-Options": "DENY",
    };
    if (method !== "GET" && method !== "HEAD") {
      res.writeHead(404, { ...baseHeaders, "Cache-Control": "no-store" });
      return res.end(minimalArtifactPage("ไม่พบหน้านี้", "404 — ไม่พบหน้านี้", "พื้นที่นี้ใช้สำหรับแสดงตัวอย่างเว็บชั่วคราวเท่านั้น"));
    }
    if (url.pathname === "/" || url.pathname === "") {
      const html = minimalArtifactPage(
        "พื้นที่แสดงตัวอย่างเว็บชั่วคราว (Artifact)",
        "พื้นที่แสดงตัวอย่างเว็บชั่วคราว (Artifact)",
        "โดเมนนี้ใช้สำหรับแสดงตัวอย่างเว็บไซต์ที่สร้างชั่วคราวเท่านั้น โดยแต่ละตัวอย่างมีอายุการใช้งาน 3 วันและจะถูกลบอัตโนมัติ",
      );
      res.writeHead(200, { ...baseHeaders, "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'", "Cache-Control": "public, max-age=300" });
      return res.end(method === "HEAD" ? undefined : html);
    }
    const match = url.pathname.match(/^\/p\/([A-Za-z0-9_-]{8,64})$/);
    if (match) {
      const artifact = store.getPublicArtifact(match[1]);
      if (!artifact) {
        const html = minimalArtifactPage(
          "ไม่พบตัวอย่างเว็บ",
          "ไม่พบตัวอย่างเว็บนี้",
          "ไม่พบตัวอย่างเว็บนี้ หรือหมดอายุครบ 3 วันและถูกลบอัตโนมัติแล้ว",
        );
        res.writeHead(404, { ...baseHeaders, "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'", "Cache-Control": "no-store" });
        return res.end(method === "HEAD" ? undefined : html);
      }
      const buf = Buffer.from(artifact.html_content, "utf8");
      res.writeHead(200, {
        ...baseHeaders,
        "Content-Security-Policy": ARTIFACT_CSP,
        "Cache-Control": "public, max-age=60",
        "Content-Length": String(buf.length),
      });
      return res.end(method === "HEAD" ? undefined : buf);
    }
    // Block ALL other paths (including /api/*, /src/*, etc.) on the isolated artifact domain.
    res.writeHead(404, { ...baseHeaders, "Cache-Control": "no-store" });
    return res.end(method === "HEAD" ? undefined : minimalArtifactPage("ไม่พบหน้านี้", "404 — ไม่พบหน้านี้", "ไม่พบเส้นทางที่ร้องขอ"));
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      const incomingHost = requestHost(req).replace(/:\d+$/, "").toLowerCase();
      if (artifactHost && incomingHost === artifactHost) {
        return handleArtifactHost(req, res, url);
      }
      // Never serve live artifact HTML on the main Agent host.
      if (url.pathname === "/p" || url.pathname.startsWith("/p/")) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", ...SECURITY_HEADERS, "Cache-Control": "no-store" });
        return res.end("Not Found");
      }
      if (url.pathname === "/app" || url.pathname === "/app/download") {
        return await serveAppDownloadPage(req, res);
      }
      if (url.pathname === "/app/update.json" || url.pathname === "/app/sydear-agent.apk") {
        return await serveAppUpdate(req, res, url.pathname);
      }
      if (url.pathname.startsWith("/api/")) return await handleApi(req, res, url);
      if (url.pathname === "/mobile/authorize" || url.pathname === "/mobile/login") {
        return handleMobileAuthorize(req, res, url);
      }
      return await serveStatic(req, res, url.pathname);
    } catch (err) {
      if (!res.headersSent) sendJson(res, 500, { error: "เซิร์ฟเวอร์ผิดพลาด" });
      else res.end();
      log.error?.("core server error: " + redactSecrets(err?.message || err));
    }
  });

  await restoreTelegramBots();
  if (startRoutines) routines.start();

  async function close() {
    if (sweepTimer) clearInterval(sweepTimer);
    closeNotificationStreams();
    routines.stop();
    await jobs.shutdown();
    await telegram.stopAll();
    store.close();
    if (server.listening) {
      server.closeIdleConnections?.();
      server.closeAllConnections?.();
      await new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    }
  }

  return {
    server,
    store,
    telegram,
    routines,
    jobs,
    connectors,
    emitNotification,
    authMode,
    loginUrl,
    buildVersion,
    close,
    restoreTelegramBots,
  };
}

export async function createCoreServer(options = {}) {
  const runtime = await createCoreRuntime(options);
  runtime.server.runtime = runtime;
  return runtime.server;
}
