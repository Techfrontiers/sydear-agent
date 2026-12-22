// Multi-user SYDEAR Agent Core Server: auth, encrypted settings, Gateway/InstaBox
// proxies, static Web UI, and per-user Telegram bots.

import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { isWebPath } from "../scripts/serve-web.mjs";
import { createNoneProvider, createComputeProvider } from "./compute.js";
import "./compute-instabox.js";
import { MODELS } from "./provider.js";
import { redactSecrets } from "./secrets.js";
import { boundTimeout } from "./timeouts.js";
import { createCoreStore, loadMasterKey } from "./core-store.js";
import { extractIssuedKey, gatewayEndpoint, streamInternalChat } from "./core-chat.js";
import { createTelegramManager } from "./telegram-manager.js";

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json",
};

const JSON_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};

function parseCookies(header) {
  const out = {};
  for (const part of String(header || "").split(";")) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (key) out[key] = decodeURIComponent(value);
  }
  return out;
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, JSON_HEADERS);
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

async function readJson(req, limit) {
  const raw = await readBody(req, limit);
  if (!raw) return {};
  try { return JSON.parse(raw); }
  catch {
    const err = new Error("JSON ไม่ถูกต้อง");
    err.status = 400;
    throw err;
  }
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
} = {}) {
  const authMode = env.SYDEAR_CORE_AUTH_MODE === "gateway" ? "gateway" : "local";
  const loginUrl = env.SYDEAR_LOGIN_URL || "https://portal.sydear.space";
  const gatewayBase = env.SYDEAR_GATEWAY_INTERNAL_URL || "http://127.0.0.1:28080";
  const instaboxBaseUrl = env.SYDEAR_INSTABOX_BASE_URL || undefined;
  const masterKey = loadMasterKey({ env, authMode, keyPath, log });
  const store = createCoreStore({
    dbPath: dbPath || env.SYDEAR_CORE_DB_PATH || "./data/sydear-core.db",
    masterKey,
  });

  const telegram = createTelegramManager({
    request: telegramRequest,
    fetchImpl,
    instaboxBaseUrl,
    log,
    createChat: ({ apiKey, model, timeoutMs, ...opts }) => streamInternalChat({
      ...opts, apiKey, model, timeoutMs, baseUrl: gatewayBase, fetchImpl,
    }),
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

  async function authenticate(req) {
    if (authMode === "local") {
      return {
        user_id: "local-owner",
        email: "",
        displayName: "เจ้าของเครื่องนี้",
        creditBalance: null,
        cookie: "",
      };
    }
    const cookies = parseCookies(req.headers.cookie);
    const session = cookies.sydear_session;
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

  async function serveStatic(req, res, pathname) {
    if ((req.method !== "GET" && req.method !== "HEAD") || !isWebPath(pathname)) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      return res.end(req.method === "HEAD" ? undefined : "ไม่พบไฟล์");
    }
    const rel = pathname === "/" ? "index.html" : normalize(pathname.slice(1));
    try {
      const body = await readFile(join(root, rel));
      res.writeHead(200, {
        "Content-Type": TYPES[extname(rel)] || "application/octet-stream",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      });
      res.end(req.method === "HEAD" ? undefined : body);
    } catch {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(req.method === "HEAD" ? undefined : "ไม่พบไฟล์");
    }
  }

  async function handleApi(req, res, url) {
    const path = url.pathname;
    const method = req.method || "GET";

    if (path === "/api/health" && (method === "GET" || method === "HEAD")) {
      return sendJson(res, 200, { ok: true, mode: authMode });
    }

    const mutating = method === "POST" || method === "PUT" || method === "DELETE" || method === "PATCH";
    if (mutating && !originAllowed(req, authMode)) {
      return sendJson(res, 403, { error: "forbidden_origin" });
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
        const timeout = AbortSignal.timeout(priv.llmTimeoutMs || 90_000);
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
              ...(Array.isArray(body.tools) && body.tools.length ? { tools: body.tools } : {}),
            }),
            signal: timeout,
          });
        } catch (err) {
          return sendJson(res, 502, { error: redactSecrets(err?.message || "เชื่อมต่อเกตเวย์ไม่สำเร็จ", extras) });
        }
        if (!upstream.ok) {
          let detail = "";
          try {
            const errBody = await upstream.json();
            detail = redactSecrets(errBody?.error?.message || errBody?.message || "", extras);
          } catch { /* ignore */ }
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

      return sendJson(res, 404, { error: "not_found" });
    } catch (err) {
      const status = err.status || 500;
      return sendJson(res, status, { error: redactSecrets(err?.message || "เซิร์ฟเวอร์ผิดพลาด") });
    }
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      if (url.pathname.startsWith("/api/")) return await handleApi(req, res, url);
      return await serveStatic(req, res, url.pathname);
    } catch (err) {
      if (!res.headersSent) sendJson(res, 500, { error: "เซิร์ฟเวอร์ผิดพลาด" });
      else res.end();
      log.error?.("core server error: " + redactSecrets(err?.message || err));
    }
  });

  await restoreTelegramBots();

  async function close() {
    await telegram.stopAll();
    store.close();
    await new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
  }

  return {
    server,
    store,
    telegram,
    authMode,
    loginUrl,
    close,
    restoreTelegramBots,
  };
}

export async function createCoreServer(options = {}) {
  const runtime = await createCoreRuntime(options);
  runtime.server.runtime = runtime;
  return runtime.server;
}
