// Connector Hub + Draft-and-Confirm workflow for SYDEAR Agent Core Server.
// Connectors hold an encrypted secret (GitHub PAT or webhook URL). Nothing is
// ever sent without an explicit user confirmation of a pending draft.

import { isBlockedHostname, isPrivateIp } from "./safe-url.js";
import { redactSecrets } from "./secrets.js";

export const CONNECTOR_TYPES = ["github", "slack_webhook", "discord_webhook", "webhook"];
export const MAX_CONNECTORS_PER_USER = 30;
export const MAX_DRAFTS_PER_USER = 30;
export const DRAFT_STATUSES = ["pending", "sent", "discarded", "error"];
export const CONNECTOR_NAME_MAX_CHARS = 80;
export const DRAFT_TITLE_MAX_CHARS = 200;
export const DRAFT_RECIPIENT_MAX_CHARS = 200;
export const DRAFT_BODY_MAX_CHARS = 8000;
export const SEND_TIMEOUT_MS = 15_000;
export const DRAFT_ACTIONS = ["message", "github_issue", "github_comment"];

export const CONNECTOR_TYPE_LABELS = {
  github: "GitHub",
  slack_webhook: "Slack Webhook",
  discord_webhook: "Discord Webhook",
  webhook: "Webhook ทั่วไป",
};

export const DRAFT_ACTION_LABELS = {
  message: "ส่งข้อความ",
  github_issue: "สร้าง Issue",
  github_comment: "แสดงความเห็น",
};

// Descriptions shown in the Settings UI (all Thai, formal).
export const CONNECTOR_PRESETS = [
  {
    type: "github",
    label: "GitHub",
    description: "สร้าง Issue หรือแสดงความเห็นใน Repository ผ่าน Personal Access Token (PAT)",
    secretLabel: "Personal Access Token",
    secretPlaceholder: "ghp_... หรือ github_pat_...",
    configFields: [{ key: "defaultRepo", label: "Repository เริ่มต้น", placeholder: "octocat/hello-world (ไม่บังคับ)" }],
    actions: ["github_issue", "github_comment"],
  },
  {
    type: "slack_webhook",
    label: "Slack Webhook",
    description: "ส่งข้อความเข้าช่อง Slack ผ่าน Incoming Webhook URL",
    secretLabel: "Webhook URL",
    secretPlaceholder: "https://hooks.slack.com/services/...",
    configFields: [],
    actions: ["message"],
  },
  {
    type: "discord_webhook",
    label: "Discord Webhook",
    description: "ส่งข้อความเข้าช่อง Discord ผ่าน Webhook URL",
    secretLabel: "Webhook URL",
    secretPlaceholder: "https://discord.com/api/webhooks/...",
    configFields: [],
    actions: ["message"],
  },
  {
    type: "webhook",
    label: "Webhook ทั่วไป",
    description: "ส่งข้อมูล JSON { title, recipient, body } ไปยัง HTTPS Webhook ของท่านเอง",
    secretLabel: "Webhook URL",
    secretPlaceholder: "https://example.com/hook",
    configFields: [],
    actions: ["message"],
  },
];

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

export function isValidConnectorType(type) {
  return CONNECTOR_TYPES.includes(type);
}

export function defaultActionFor(type) {
  return type === "github" ? "github_issue" : "message";
}

export function maskConnectorSecret(secret) {
  const s = String(secret ?? "").trim();
  if (s.length >= 12) return "••••" + s.slice(-4);
  return "••••";
}

// ---------- SSRF protection ----------

/**
 * Syntactic webhook URL check (no DNS): HTTPS only, no embedded credentials,
 * no IP literals in private/loopback/link-local/metadata ranges, no IPv6
 * literals at all, no internal names.
 */
export function parseWebhookUrl(raw) {
  let url;
  try { url = new URL(String(raw ?? "").trim()); }
  catch { throw httpError(400, "URL ของ Webhook ไม่ถูกต้อง"); }
  if (url.protocol !== "https:") throw httpError(400, "Webhook ต้องใช้ HTTPS เท่านั้น");
  if (url.username || url.password) throw httpError(400, "ห้ามใส่ชื่อผู้ใช้หรือรหัสผ่านใน URL");
  const host = url.hostname.toLowerCase();
  if (host.startsWith("[") || host.includes(":")) {
    throw httpError(400, "ไม่อนุญาตให้ใช้ที่อยู่ IPv6 โดยตรง");
  }
  if (!host.includes(".") || isBlockedHostname(host) || isPrivateIp(host)) {
    throw httpError(400, "ปฏิเสธปลายทางที่เป็นเครือข่ายภายในหรือ metadata");
  }
  if (url.href.length > 1000) throw httpError(400, "URL ยาวเกินไป");
  return url;
}

export async function defaultDnsLookup(hostname) {
  const dns = await import("node:dns/promises");
  const records = await Promise.race([
    dns.lookup(hostname, { all: true, verbatim: true }),
    new Promise((_, reject) => setTimeout(() => reject(new Error("dns timeout")), 3000)),
  ]);
  return records.map(r => r.address);
}

/** Syntactic check plus DNS resolution check (blocks DNS rebinding to private IPs). */
export async function assertSafeWebhookDestination(raw, { lookup = defaultDnsLookup } = {}) {
  const url = parseWebhookUrl(raw);
  let addresses;
  try { addresses = await lookup(url.hostname); }
  catch { throw httpError(502, "ตรวจสอบปลายทาง Webhook ไม่สำเร็จ กรุณาลองใหม่อีกครั้ง"); }
  if (!Array.isArray(addresses) || !addresses.length) {
    throw httpError(502, "ไม่พบที่อยู่ของปลายทาง Webhook");
  }
  for (const address of addresses) {
    if (isPrivateIp(address)) throw httpError(400, "ปฏิเสธปลายทางที่ชี้ไปยังเครือข่ายภายใน");
  }
  return url;
}

// ---------- GitHub helpers ----------

const REPO_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;

export function normalizeRepo(raw) {
  const repo = String(raw ?? "").trim().replace(/^https?:\/\/github\.com\//i, "").replace(/\.git$/i, "").replace(/\/+$/, "");
  if (!REPO_RE.test(repo)) throw httpError(400, "รูปแบบที่เก็บโค้ด (Repository) ต้องเป็น เจ้าของ/ชื่อที่เก็บโค้ด เช่น octocat/hello-world");
  return repo;
}

/**
 * Resolve the GitHub target of a draft. Issue: "octocat/hello-world" (or default repo).
 * Comment: "octocat/hello-world#12" (or "#12" / "12" with the default repo).
 */
export function resolveGithubTarget(action, recipient, config = {}) {
  const raw = String(recipient ?? "").trim();
  const defaultRepo = config?.defaultRepo ? String(config.defaultRepo) : "";
  if (action === "github_issue") {
    const repo = normalizeRepo(raw || defaultRepo || "");
    return { repo };
  }
  if (action === "github_comment") {
    let repoPart = "";
    let numPart = "";
    const hashIdx = raw.lastIndexOf("#");
    if (hashIdx >= 0) {
      repoPart = raw.slice(0, hashIdx).trim();
      numPart = raw.slice(hashIdx + 1).trim();
    } else if (/^\d+$/.test(raw)) {
      numPart = raw;
    }
    if (!/^\d{1,9}$/.test(numPart) || Number(numPart) < 1) {
      throw httpError(400, "ผู้รับต้องระบุหมายเลข Issue เช่น octocat/hello-world#12");
    }
    const repo = normalizeRepo(repoPart || defaultRepo || "");
    return { repo, number: Number(numPart) };
  }
  throw httpError(400, "การกระทำของ GitHub ไม่ถูกต้อง");
}

// ---------- Connector input ----------

function cleanName(value) {
  return String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
}

function normalizeConfig(type, rawConfig) {
  const cfg = rawConfig && typeof rawConfig === "object" ? rawConfig : {};
  if (type === "github") {
    const out = {};
    const repo = String(cfg.defaultRepo ?? "").trim();
    if (repo) out.defaultRepo = normalizeRepo(repo);
    return out;
  }
  return {};
}

function validateSecret(type, rawSecret) {
  const secret = String(rawSecret ?? "").trim();
  if (!secret) {
    throw httpError(400, type === "github" ? "กรุณาระบุ Personal Access Token" : "กรุณาระบุ Webhook URL");
  }
  if (type === "github") {
    if (secret.length < 8 || secret.length > 300 || /\s/.test(secret)) {
      throw httpError(400, "รูปแบบ Personal Access Token ไม่ถูกต้อง");
    }
  } else {
    parseWebhookUrl(secret);
  }
  return secret;
}

export function connectorHint(type, secret) {
  if (type === "github") return "PAT " + maskConnectorSecret(secret);
  let host = "";
  try { host = new URL(secret).hostname; } catch { host = ""; }
  return (host ? host + " · " : "") + maskConnectorSecret(secret);
}

/**
 * Validate create input. Returns { type, name, config, secret, hint }.
 */
export function normalizeConnectorCreate(input = {}) {
  const type = String(input?.type ?? "").trim().toLowerCase();
  if (!isValidConnectorType(type)) throw httpError(400, "ประเภทตัวเชื่อมต่อไม่ถูกต้อง");
  const name = cleanName(input?.name) || CONNECTOR_TYPE_LABELS[type];
  if (name.length > CONNECTOR_NAME_MAX_CHARS) {
    throw httpError(400, `ชื่อตัวเชื่อมต่อยาวเกิน ${CONNECTOR_NAME_MAX_CHARS} ตัวอักษร`);
  }
  const config = normalizeConfig(type, input?.config);
  const secret = validateSecret(type, input?.secret);
  return { type, name, config, secret, hint: connectorHint(type, secret) };
}

/**
 * Validate a patch against an existing connector. Secret is optional; when
 * omitted/blank the stored encrypted secret is preserved.
 */
export function normalizeConnectorPatch(existing, patch = {}) {
  const out = {};
  if (patch.type !== undefined && String(patch.type).trim().toLowerCase() !== existing.type) {
    throw httpError(400, "ไม่สามารถเปลี่ยนประเภทตัวเชื่อมต่อได้ กรุณาสร้างใหม่");
  }
  if (patch.name !== undefined) {
    const name = cleanName(patch.name);
    if (!name) throw httpError(400, "กรุณาระบุชื่อตัวเชื่อมต่อ");
    if (name.length > CONNECTOR_NAME_MAX_CHARS) {
      throw httpError(400, `ชื่อตัวเชื่อมต่อยาวเกิน ${CONNECTOR_NAME_MAX_CHARS} ตัวอักษร`);
    }
    out.name = name;
  }
  if (patch.config !== undefined) out.config = normalizeConfig(existing.type, patch.config);
  if (patch.enabled !== undefined) out.enabled = Boolean(patch.enabled);
  if (patch.secret !== undefined && String(patch.secret).trim() !== "") {
    out.secret = validateSecret(existing.type, patch.secret);
    out.hint = connectorHint(existing.type, out.secret);
  }
  return out;
}

// ---------- Draft input ----------

/**
 * Validate a draft against its connector. Returns normalized fields.
 */
export function normalizeDraftInput(connector, input = {}) {
  const action = String(input?.action ?? "").trim() || defaultActionFor(connector.type);
  if (!DRAFT_ACTIONS.includes(action)) throw httpError(400, "การกระทำของฉบับร่างไม่ถูกต้อง");
  if (connector.type === "github" ? action === "message" : action !== "message") {
    throw httpError(400, "การกระทำนี้ไม่รองรับกับตัวเชื่อมต่อประเภทนี้");
  }
  const title = String(input?.title ?? "").replace(/\s+/g, " ").trim();
  if (title.length > DRAFT_TITLE_MAX_CHARS) {
    throw httpError(400, `หัวข้อยาวเกิน ${DRAFT_TITLE_MAX_CHARS} ตัวอักษร`);
  }
  let recipient = String(input?.recipient ?? "").trim();
  if (recipient.length > DRAFT_RECIPIENT_MAX_CHARS) {
    throw httpError(400, `ผู้รับยาวเกิน ${DRAFT_RECIPIENT_MAX_CHARS} ตัวอักษร`);
  }
  const body = String(input?.body ?? "").replace(/\r\n/g, "\n").trim();
  if (!body) throw httpError(400, "กรุณาระบุเนื้อหาของฉบับร่าง");
  if (body.length > DRAFT_BODY_MAX_CHARS) {
    throw httpError(400, `เนื้อหายาวเกิน ${DRAFT_BODY_MAX_CHARS} ตัวอักษร`);
  }
  if (action === "github_issue" && !title) throw httpError(400, "กรุณาระบุหัวข้อของ Issue");
  if (connector.type === "github") {
    const target = resolveGithubTarget(action, recipient, connector.config);
    recipient = action === "github_comment" ? `${target.repo}#${target.number}` : target.repo;
  }
  return { action, title, recipient, body };
}

// ---------- Sending ----------

function clip(text, max) {
  const s = String(text ?? "");
  return s.length > max ? s.slice(0, max - 1) + "…" : s;
}

async function readTextSafe(res) {
  try { return await res.text(); } catch { return ""; }
}

function sendError(status, message) {
  return httpError(status, message);
}

/**
 * Deliver one draft through its connector. Throws an Error (with .status) on
 * failure and returns { resultText } on success. `fetchImpl` and `lookup` are
 * injectable so tests never touch the network.
 */
export async function deliverDraft({ connector, secret, draft, fetchImpl = globalThis.fetch, lookup }) {
  const redact = text => redactSecrets(text, [secret]);
  const signal = AbortSignal.timeout(SEND_TIMEOUT_MS);
  try {
    if (connector.type === "github") {
      const target = resolveGithubTarget(draft.action, draft.recipient, connector.config);
      const base = `https://api.github.com/repos/${target.repo}`;
      const isIssue = draft.action === "github_issue";
      const url = isIssue ? base + "/issues" : `${base}/issues/${target.number}/comments`;
      const res = await fetchImpl(url, {
        method: "POST",
        redirect: "error",
        signal,
        headers: {
          Authorization: "Bearer " + secret,
          Accept: "application/vnd.github+json",
          "Content-Type": "application/json",
          "User-Agent": "sydear-agent",
          "X-GitHub-Api-Version": "2022-11-28",
        },
        body: JSON.stringify(isIssue ? { title: draft.title, body: draft.body } : { body: draft.body }),
      });
      const text = await readTextSafe(res);
      if (!res.ok) {
        let detail = "";
        try { detail = JSON.parse(text)?.message || ""; } catch { detail = ""; }
        throw sendError(502, redact(`GitHub ตอบกลับผิดพลาด (HTTP ${res.status})${detail ? ": " + clip(detail, 200) : ""}`));
      }
      let parsed = {};
      try { parsed = JSON.parse(text); } catch { parsed = {}; }
      const link = typeof parsed.html_url === "string" ? parsed.html_url : "";
      return {
        resultText: isIssue
          ? `สร้าง Issue${parsed.number ? " #" + parsed.number : ""} เรียบร้อยแล้ว${link ? " " + link : ""}`
          : `ส่งความเห็นเรียบร้อยแล้ว${link ? " " + link : ""}`,
      };
    }

    const url = await assertSafeWebhookDestination(secret, { lookup });
    let payload;
    if (connector.type === "slack_webhook") {
      payload = { text: draft.title ? draft.title + "\n" + draft.body : draft.body };
    } else if (connector.type === "discord_webhook") {
      payload = { content: clip(draft.title ? draft.title + "\n" + draft.body : draft.body, 2000) };
    } else {
      payload = { title: draft.title, recipient: draft.recipient, body: draft.body };
    }
    const res = await fetchImpl(url.href, {
      method: "POST",
      redirect: "error",
      signal,
      headers: { "Content-Type": "application/json", "User-Agent": "sydear-agent" },
      body: JSON.stringify(payload),
    });
    await readTextSafe(res);
    if (!res.ok) throw sendError(502, redact(`ปลายทางตอบกลับผิดพลาด (HTTP ${res.status})`));
    return { resultText: `ส่งข้อความเรียบร้อยแล้ว (HTTP ${res.status})` };
  } catch (err) {
    if (err?.status) {
      err.message = redact(err.message);
      throw err;
    }
    const msg = err?.name === "TimeoutError" || err?.name === "AbortError"
      ? "ปลายทางตอบช้าเกินกำหนด"
      : "เชื่อมต่อปลายทางไม่สำเร็จ";
    throw sendError(502, redact(msg));
  }
}

/**
 * Service that wires the store to deliverDraft with a per-draft send lock so
 * a double click can never send twice.
 */
export function createConnectorService({
  store, fetchImpl = globalThis.fetch, lookup = defaultDnsLookup, now = () => Date.now(),
} = {}) {
  if (!store) throw new Error("createConnectorService requires store");
  const sending = new Set();

  async function sendDraft(userId, draftId) {
    const uid = String(userId);
    const draft = store.getDraft(uid, String(draftId));
    if (!draft) throw httpError(404, "ไม่พบฉบับร่าง");
    if (draft.status !== "pending" && draft.status !== "error") {
      throw httpError(409, draft.status === "sent"
        ? "ฉบับร่างนี้ถูกส่งไปแล้ว ไม่สามารถส่งซ้ำได้"
        : "ฉบับร่างนี้ถูกยกเลิกแล้ว ไม่สามารถส่งได้");
    }
    const key = uid + ":" + draft.id;
    if (sending.has(key)) throw httpError(409, "ฉบับร่างนี้กำลังถูกส่งอยู่ กรุณารอสักครู่");
    sending.add(key);
    try {
      const found = store.getConnectorWithSecret(uid, draft.connectorId);
      if (!found) throw httpError(409, "ไม่พบตัวเชื่อมต่อของฉบับร่างนี้ (อาจถูกลบไปแล้ว)");
      if (!found.connector.enabled) throw httpError(409, "ตัวเชื่อมต่อนี้ถูกปิดใช้งานอยู่ กรุณาเปิดใช้งานก่อนส่ง");
      try {
        const out = await deliverDraft({
          connector: found.connector, secret: found.secret, draft, fetchImpl, lookup,
        });
        const updated = store.finishDraft(uid, draft.id, { status: "sent", resultText: out.resultText, now: now() });
        return { draft: updated };
      } catch (err) {
        const updated = store.finishDraft(uid, draft.id, {
          status: "error", errorText: String(err?.message || "ส่งไม่สำเร็จ"), now: now(),
        });
        const wrapped = httpError(err?.status && err.status >= 400 && err.status < 600 ? err.status : 502, String(err?.message || "ส่งไม่สำเร็จ"));
        wrapped.draft = updated;
        throw wrapped;
      }
    } finally {
      sending.delete(key);
    }
  }

  return { sendDraft };
}

// ---------- Assistant tool (draft only, never sends) ----------

export function connectorsSystemPrompt(connectors = []) {
  const active = connectors.filter(c => c.enabled);
  if (!active.length) return "";
  const lines = active.slice(0, 20).map(c => {
    const t = CONNECTOR_TYPE_LABELS[c.type] || c.type;
    return `- "${c.name}" (${t})`;
  }).join("\n");
  return "\n\nตัวเชื่อมต่อบริการที่ผู้ใช้เปิดไว้:\n" + lines +
    "\nหากผู้ใช้ต้องการส่งข้อความหรือดำเนินการกับบริการเหล่านี้ ให้ใช้เครื่องมือ connector_draft เพื่อเตรียมฉบับร่างเท่านั้น " +
    "ห้ามอ้างว่าส่งสำเร็จ — ผู้ใช้ต้องตรวจและกด ยืนยันส่งจริง เองในหน้าตั้งค่า";
}

/**
 * Register the safe `connector_draft` tool. It only creates a pending draft via
 * `createDraft` (POST /api/drafts). It has no way to send.
 */
export function registerConnectorDraftTool(registry, { getConnectors, createDraft, onCreated } = {}) {
  registry.register("connector_draft", {
    name: "connector_draft",
    description: "เตรียมฉบับร่างข้อความ/การกระทำสำหรับตัวเชื่อมต่อบริการ (GitHub, Slack, Discord, Webhook) เพื่อให้ผู้ใช้ตรวจและกดยืนยันส่งจริงเอง เครื่องมือนี้ไม่ส่งข้อความจริง",
    parameters: {
      type: "object",
      properties: {
        connector: { type: "string", description: "ชื่อตัวเชื่อมต่อ (ตามรายการที่ผู้ใช้เปิดไว้)" },
        action: { type: "string", enum: DRAFT_ACTIONS, description: "message|github_issue|github_comment" },
        title: { type: "string", description: "หัวข้อ (github_issue)" },
        recipient: { type: "string", description: "ปลายทาง เช่น owner/repo หรือ owner/repo#12" },
        body: { type: "string", description: "เนื้อหา" },
      },
      required: ["connector", "body"],
    },
  }, async (args) => {
    const list = (await getConnectors()).filter(c => c.enabled);
    const key = String(args?.connector ?? "").trim().toLowerCase();
    const connector = list.find(c => c.id === args?.connector) ||
      list.find(c => c.name.toLowerCase() === key) ||
      list.find(c => c.name.toLowerCase().includes(key) && key);
    if (!connector) {
      return "ไม่พบตัวเชื่อมต่อชื่อนี้ ตัวเชื่อมต่อที่ใช้ได้: " + (list.map(c => c.name).join(", ") || "(ไม่มี)");
    }
    const res = await createDraft({
      connectorId: connector.id,
      action: args?.action,
      title: args?.title,
      recipient: args?.recipient,
      body: args?.body,
    });
    await onCreated?.(res?.draft);
    return "สร้างฉบับร่างสำหรับ \"" + connector.name + "\" แล้ว สถานะ: รอการยืนยัน (ยังไม่ได้ส่ง) " +
      "แจ้งผู้ใช้ให้เปิด ตั้งค่า → ฉบับร่างรอการยืนยัน เพื่อตรวจและกด ยืนยันส่งจริง";
  }, { kind: "local" });
}
