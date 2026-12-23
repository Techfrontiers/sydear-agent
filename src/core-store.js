// Encrypted per-user settings, synced chat sessions, and memories store for SYDEAR Agent Core Server.
// Secrets are AES-256-GCM at rest. Public APIs never return plaintext keys.

import { DatabaseSync } from "node:sqlite";
import {
  createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID,
} from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { MODELS } from "./provider.js";
import { DEFAULT_TURN_BUDGET_TOKENS, boundTurnBudgetTokens } from "./context-budget.js";
import {
  DEFAULT_AGENT_NAME, normalizeAgentName, normalizeAgentPersona,
} from "./identity.js";
import {
  AUTO_MEMORY_MAX_CHARS, AUTO_MEMORY_MAX_ITEMS, looksLikeSecret, normalizeFact,
} from "./memory.js";
import {
  DEFAULT_LLM_TIMEOUT_MS, DEFAULT_TOOL_TIMEOUT_MS, DEFAULT_TURN_TIMEOUT_MS, boundTimeout,
} from "./timeouts.js";
import {
  DEFAULT_ROUTINE_TIMEZONE, DELIVER_TARGETS, MAX_ROUTINES_PER_USER, MAX_ROUTINE_RUNS,
  SCHEDULE_TYPES, computeNextRunAt, validateTimezone,
} from "./routines.js";
import {
  MAX_SKILLS_PER_USER, SKILL_DESC_MAX_CHARS, SKILL_INSTRUCTIONS_MAX_CHARS,
  SKILL_NAME_MAX_CHARS, isValidSkillSlug, normalizeSkillSlug,
} from "./skills.js";
import {
  ACTIVE_JOB_STATUSES, MAX_ACTIVE_JOBS, MAX_JOBS_PER_USER,
} from "./jobs.js";
import {
  CONNECTOR_PRESETS, MAX_CONNECTORS_PER_USER, MAX_DRAFTS_PER_USER,
  normalizeConnectorCreate, normalizeConnectorPatch, normalizeDraftInput,
} from "./connectors.js";
import {
  MAX_VAULT_ITEMS_PER_USER, VAULT_LABEL_MAX_CHARS, computeVaultHint,
  isValidVaultKind, normalizeVaultPayload,
} from "./vault.js";
import {
  FILE_TTL_MS, MAX_FILE_BYTES, MAX_USER_FILES_BYTES, inferMimeType, sanitizeFileName,
} from "./file-tools.js";
import {
  ARTIFACT_TTL_MS, MAX_ARTIFACTS_PER_USER, normalizeArtifactTitle, validateArtifactHtml,
} from "./artifact-tools.js";

export const MAX_NOTIFICATIONS_PER_USER = 200;

const SECRET_FIELDS = ["sydearApiKey", "instaboxApiKey", "telegramBotToken"];

export const DEFAULT_CORE_SETTINGS = {
  model: MODELS[0],
  computeProvider: "none",
  instaboxMachineId: "",
  instaboxMachineName: "",
  telegramOwnerId: "",
  telegramEnabled: false,
  llmTimeoutMs: DEFAULT_LLM_TIMEOUT_MS,
  toolTimeoutMs: DEFAULT_TOOL_TIMEOUT_MS,
  turnTimeoutMs: DEFAULT_TURN_TIMEOUT_MS,
  turnBudgetTokens: DEFAULT_TURN_BUDGET_TOKENS,
};

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

export function maskSecret(value) {
  const text = String(value || "");
  if (!text) return "";
  const last = text.slice(-4);
  if (text.startsWith("sk-syd-")) return "sk-syd-..." + last;
  if (text.startsWith("ibk_")) return "ibk_..." + last;
  if (text.length <= 8) return "..." + last;
  return text.slice(0, 4) + "..." + last;
}

export function deriveMasterKey(material) {
  const raw = String(material || "");
  if (!raw) throw new Error("ต้องมีมาสเตอร์คีย์สำหรับเข้ารหัสความลับ");
  if (/^[0-9a-fA-F]{64}$/.test(raw)) return Buffer.from(raw, "hex");
  try {
    const buf = Buffer.from(raw, "base64");
    if (buf.length === 32) return buf;
  } catch { /* hash below */ }
  return createHash("sha256").update(raw, "utf8").digest();
}

function fileMode(path) {
  return statSync(path).mode & 0o777;
}

export function loadMasterKey({
  env = process.env,
  authMode = "local",
  keyPath,
  log = console,
} = {}) {
  if (env.SYDEAR_CORE_MASTER_KEY) return deriveMasterKey(env.SYDEAR_CORE_MASTER_KEY);

  const path = resolve(keyPath || env.SYDEAR_CORE_KEY_PATH || "./data/sydear-core.key");
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });

  if (existsSync(path)) {
    const mode = fileMode(path);
    if (mode !== 0o600) {
      if (authMode === "gateway")
        throw new Error("ไฟล์มาสเตอร์คีย์ต้องมีสิทธิ์ 0600");
      chmodSync(path, 0o600);
      log.warn?.("ปรับสิทธิ์ไฟล์มาสเตอร์คีย์เป็น 0600 แล้ว");
    }
    return deriveMasterKey(readFileSync(path, "utf8").trim());
  }

  if (authMode === "gateway" && env.SYDEAR_CORE_REQUIRE_MASTER_KEY === "1")
    throw new Error("โหมด gateway ต้องตั้ง SYDEAR_CORE_MASTER_KEY หรือไฟล์คีย์ 0600");

  const generated = randomBytes(32).toString("hex");
  writeFileSync(path, generated + "\n", { mode: 0o600 });
  chmodSync(path, 0o600);
  log.warn?.(
    "ยังไม่ได้ตั้ง SYDEAR_CORE_MASTER_KEY จึงสร้างไฟล์คีย์ท้องถิ่นสิทธิ์ 0600 ที่ " + path +
    " เก็บไฟล์นี้ไว้ ห้ามแชร์ และตั้ง SYDEAR_CORE_MASTER_KEY ในระบบจริง",
  );
  return deriveMasterKey(generated);
}

export function encryptSecret(plaintext, key) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const enc = Buffer.concat([cipher.update(String(plaintext), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, enc]).toString("base64");
}

export function decryptSecret(payload, key) {
  if (!payload) return "";
  const buf = Buffer.from(String(payload), "base64");
  if (buf.length < 29) throw new Error("ข้อมูลลับที่เก็บไว้ไม่ถูกต้อง");
  const iv = buf.subarray(0, 12);
  const tag = buf.subarray(12, 28);
  const enc = buf.subarray(28);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(enc), decipher.final()]).toString("utf8");
}

function asUserId(userId) {
  const id = String(userId || "").trim();
  if (!id) throw new Error("ต้องระบุ user_id");
  return id;
}

function asRecordId(id, label = "id") {
  const clean = String(id || "").trim();
  if (!clean || clean.length > 128) throw httpError(400, `รหัส ${label} ไม่ถูกต้อง`);
  return clean;
}

function countTurns(messages) {
  if (!Array.isArray(messages) || !messages.length) return 0;
  const userTurns = messages.filter(m => m && m.role === "user").length;
  return userTurns > 0 ? userTurns : 1;
}

function parseMessagesJson(raw) {
  try {
    const parsed = JSON.parse(String(raw || "[]"));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function rowToSession(row) {
  if (!row) return null;
  const messages = parseMessagesJson(row.messages_json);
  return {
    id: row.id,
    title: row.title,
    messages,
    turnCount: countTurns(messages),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToSkill(row) {
  if (!row) return null;
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    description: row.description || "",
    instructions: row.instructions,
    enabled: Boolean(row.enabled),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToVaultMeta(row) {
  if (!row) return null;
  return {
    id: row.id,
    kind: row.kind,
    label: row.label,
    hint: row.hint || "",
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToJob(row) {
  if (!row) return null;
  return {
    id: row.id,
    title: row.title,
    prompt: row.prompt,
    status: row.status,
    resultText: row.result_text || "",
    errorText: row.error_text || "",
    sessionId: row.session_id || null,
    createdAt: Number(row.created_at),
    startedAt: row.started_at == null ? null : Number(row.started_at),
    finishedAt: row.finished_at == null ? null : Number(row.finished_at),
    updatedAt: Number(row.updated_at),
  };
}

function parseConfigJson(raw) {
  try {
    const v = JSON.parse(raw || "{}");
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch { return {}; }
}

// Public connector view: metadata + masked hint only. NEVER the secret.
function rowToConnector(row) {
  if (!row) return null;
  return {
    id: row.id,
    type: row.type,
    name: row.name,
    config: parseConfigJson(row.config_json),
    hint: row.hint || "",
    enabled: Boolean(row.enabled),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function rowToDraft(row) {
  if (!row) return null;
  return {
    id: row.id,
    connectorId: row.connector_id,
    connectorName: row.connector_name,
    connectorType: row.connector_type,
    action: row.action,
    title: row.title || "",
    recipient: row.recipient || "",
    body: row.body,
    status: row.status,
    resultText: row.result_text || "",
    errorText: row.error_text || "",
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function isEmptyPayloadPatch(payload) {
  if (payload === undefined || payload === null) return true;
  if (typeof payload === "string") return payload.trim() === "";
  if (typeof payload === "object" && !Array.isArray(payload)) {
    const vals = Object.values(payload);
    return vals.length === 0 || vals.every((v) => v == null || String(v).trim() === "");
  }
  return false;
}

function rowToMemory(row) {
  if (!row) return null;
  return {
    id: row.id,
    text: row.text,
    source: row.source === "auto" ? "auto" : "manual",
    category: row.category || "",
    scope: row.scope || "personal",
    enabled: Boolean(row.enabled),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function normalizeMemoryText(rawText, category = "") {
  const clean = String(rawText ?? "").replace(/\s+/g, " ").trim();
  if (!clean) throw httpError(400, "ข้อความความจำว่างเปล่า");
  if (clean.length > AUTO_MEMORY_MAX_CHARS)
    throw httpError(400, `ข้อความยาวเกิน ${AUTO_MEMORY_MAX_CHARS} ตัวอักษร`);
  if (looksLikeSecret(clean) || looksLikeSecret(category))
    throw httpError(400, "ข้อมูลอาจเป็นรหัสผ่านหรือข้อมูลลับ ระบบไม่บันทึก");
  return clean;
}

function normalizeSettings(input = {}, previous = DEFAULT_CORE_SETTINGS) {
  const model = MODELS.includes(input.model) ? input.model : previous.model;
  const computeProvider = input.computeProvider === "instabox" ? "instabox" : "none";
  return {
    model,
    computeProvider: input.computeProvider == null ? previous.computeProvider : computeProvider,
    instaboxMachineId: input.instaboxMachineId == null
      ? previous.instaboxMachineId : String(input.instaboxMachineId || "").trim(),
    instaboxMachineName: input.instaboxMachineName == null
      ? previous.instaboxMachineName : String(input.instaboxMachineName || "").trim(),
    telegramOwnerId: input.telegramOwnerId == null
      ? previous.telegramOwnerId : String(input.telegramOwnerId || "").trim(),
    telegramEnabled: input.telegramEnabled == null
      ? previous.telegramEnabled : Boolean(input.telegramEnabled),
    llmTimeoutMs: input.llmTimeoutMs == null
      ? previous.llmTimeoutMs : boundTimeout(input.llmTimeoutMs, "llm"),
    toolTimeoutMs: input.toolTimeoutMs == null
      ? previous.toolTimeoutMs : boundTimeout(input.toolTimeoutMs, "tool"),
    turnTimeoutMs: input.turnTimeoutMs == null
      ? previous.turnTimeoutMs : boundTimeout(input.turnTimeoutMs, "turn"),
    turnBudgetTokens: input.turnBudgetTokens == null
      ? (previous.turnBudgetTokens ?? DEFAULT_TURN_BUDGET_TOKENS)
      : boundTurnBudgetTokens(input.turnBudgetTokens, previous.turnBudgetTokens ?? DEFAULT_TURN_BUDGET_TOKENS),
  };
}

export function createCoreStore({
  dbPath = process.env.SYDEAR_CORE_DB_PATH || "./data/sydear-core.db",
  masterKey,
  fileTtlMs = FILE_TTL_MS,
  artifactTtlMs = ARTIFACT_TTL_MS,
  now = () => Date.now(),
} = {}) {
  if (!masterKey || masterKey.length !== 32)
    throw new Error("มาสเตอร์คีย์ต้องยาว 32 ไบต์");

  const persistent = dbPath !== ":memory:";
  if (persistent) mkdirSync(dirname(resolve(dbPath)), { recursive: true, mode: 0o700 });

  const db = new DatabaseSync(dbPath);
  db.exec(`PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    PRAGMA synchronous = FULL;
    CREATE TABLE IF NOT EXISTS user_settings (
      user_id TEXT PRIMARY KEY,
      model TEXT NOT NULL,
      compute_provider TEXT NOT NULL,
      instabox_machine_id TEXT NOT NULL DEFAULT '',
      instabox_machine_name TEXT NOT NULL DEFAULT '',
      telegram_owner_id TEXT NOT NULL DEFAULT '',
      telegram_enabled INTEGER NOT NULL DEFAULT 0,
      llm_timeout_ms INTEGER NOT NULL,
      tool_timeout_ms INTEGER NOT NULL,
      turn_timeout_ms INTEGER NOT NULL,
      turn_budget_tokens INTEGER NOT NULL DEFAULT 30000,
      sydear_api_key_enc TEXT,
      instabox_api_key_enc TEXT,
      telegram_bot_token_enc TEXT,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS user_identity (
      user_id TEXT PRIMARY KEY,
      agent_name TEXT NOT NULL DEFAULT 'SYDEAR Agent',
      agent_persona TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS user_sessions (
      user_id TEXT NOT NULL,
      id TEXT NOT NULL,
      title TEXT NOT NULL,
      messages_json TEXT NOT NULL DEFAULT '[]',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, id)
    );
    CREATE INDEX IF NOT EXISTS idx_user_sessions_updated
      ON user_sessions(user_id, updated_at DESC);
    CREATE TABLE IF NOT EXISTS user_sync_state (
      user_id TEXT PRIMARY KEY,
      active_session_id TEXT,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS user_memories (
      user_id TEXT NOT NULL,
      id TEXT NOT NULL,
      text TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'manual',
      category TEXT NOT NULL DEFAULT '',
      scope TEXT NOT NULL DEFAULT 'personal',
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, id)
    );
    CREATE INDEX IF NOT EXISTS idx_user_memories_created
      ON user_memories(user_id, created_at ASC);
    CREATE TABLE IF NOT EXISTS user_routines (
      id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      name TEXT NOT NULL,
      prompt TEXT NOT NULL,
      schedule_type TEXT NOT NULL,
      schedule_value TEXT NOT NULL,
      timezone TEXT NOT NULL DEFAULT 'Asia/Bangkok',
      deliver_to TEXT NOT NULL DEFAULT 'chat',
      enabled INTEGER NOT NULL DEFAULT 1,
      next_run_at INTEGER,
      last_run_at INTEGER,
      last_status TEXT,
      last_error TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, id)
    );
    CREATE INDEX IF NOT EXISTS idx_user_routines_user
      ON user_routines(user_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_user_routines_due
      ON user_routines(enabled, next_run_at ASC);
    CREATE TABLE IF NOT EXISTS routine_runs (
      id TEXT NOT NULL,
      routine_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      finished_at INTEGER NOT NULL,
      status TEXT NOT NULL,
      output_text TEXT NOT NULL DEFAULT '',
      delivered_chat INTEGER NOT NULL DEFAULT 0,
      delivered_telegram INTEGER NOT NULL DEFAULT 0,
      error_text TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (user_id, id)
    );
    CREATE INDEX IF NOT EXISTS idx_routine_runs_lookup
      ON routine_runs(user_id, routine_id, started_at DESC);
    CREATE TABLE IF NOT EXISTS user_skills (
      user_id TEXT NOT NULL,
      id TEXT NOT NULL,
      slug TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      instructions TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, id),
      UNIQUE (user_id, slug)
    );
    CREATE INDEX IF NOT EXISTS idx_user_skills_user_updated
      ON user_skills(user_id, updated_at DESC);
    CREATE TABLE IF NOT EXISTS user_vault (
      user_id TEXT NOT NULL,
      id TEXT NOT NULL,
      kind TEXT NOT NULL,
      label TEXT NOT NULL,
      hint TEXT NOT NULL DEFAULT '',
      payload_enc TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, id)
    );
    CREATE INDEX IF NOT EXISTS idx_user_vault_user_updated
      ON user_vault(user_id, updated_at DESC);
    CREATE TABLE IF NOT EXISTS user_jobs (
      user_id TEXT NOT NULL,
      id TEXT NOT NULL,
      title TEXT NOT NULL,
      prompt TEXT NOT NULL,
      status TEXT NOT NULL,
      result_text TEXT NOT NULL DEFAULT '',
      error_text TEXT NOT NULL DEFAULT '',
      session_id TEXT,
      created_at INTEGER NOT NULL,
      started_at INTEGER,
      finished_at INTEGER,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, id)
    );
    CREATE INDEX IF NOT EXISTS idx_user_jobs_user_created
      ON user_jobs(user_id, created_at DESC);
    CREATE TABLE IF NOT EXISTS user_connectors (
      user_id TEXT NOT NULL,
      id TEXT NOT NULL,
      type TEXT NOT NULL,
      name TEXT NOT NULL,
      config_json TEXT NOT NULL DEFAULT '{}',
      hint TEXT NOT NULL DEFAULT '',
      secret_enc TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, id)
    );
    CREATE TABLE IF NOT EXISTS user_drafts (
      user_id TEXT NOT NULL,
      id TEXT NOT NULL,
      connector_id TEXT NOT NULL,
      connector_name TEXT NOT NULL,
      connector_type TEXT NOT NULL,
      action TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      recipient TEXT NOT NULL DEFAULT '',
      body TEXT NOT NULL,
      status TEXT NOT NULL,
      result_text TEXT NOT NULL DEFAULT '',
      error_text TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, id)
    );
    CREATE INDEX IF NOT EXISTS idx_user_drafts_user_created
      ON user_drafts(user_id, created_at DESC);
    CREATE TABLE IF NOT EXISTS user_files (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      name TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      is_binary INTEGER NOT NULL DEFAULT 0,
      content BLOB NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_user_files_user_name
      ON user_files(user_id, name);
    CREATE INDEX IF NOT EXISTS idx_user_files_user_updated
      ON user_files(user_id, updated_at DESC);
    CREATE TABLE IF NOT EXISTS user_artifacts (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      title TEXT NOT NULL,
      html_content TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_user_artifacts_user_created
      ON user_artifacts(user_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_user_artifacts_expires
      ON user_artifacts(expires_at);
    CREATE TABLE IF NOT EXISTS user_notifications (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      category TEXT NOT NULL,
      title TEXT NOT NULL,
      body TEXT NOT NULL DEFAULT '',
      ref_id TEXT,
      read_at INTEGER,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_user_notifications_user_created
      ON user_notifications(user_id, created_at DESC);
    CREATE TABLE IF NOT EXISTS mobile_auth_codes (
      code_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      email TEXT NOT NULL DEFAULT '',
      display_name TEXT NOT NULL DEFAULT '',
      code_challenge TEXT NOT NULL,
      redirect_uri TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT '',
      gateway_session_enc TEXT,
      expires_at INTEGER NOT NULL,
      used_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS mobile_tokens (
      token_hash TEXT PRIMARY KEY,
      token_id TEXT NOT NULL UNIQUE,
      user_id TEXT NOT NULL,
      email TEXT NOT NULL DEFAULT '',
      display_name TEXT NOT NULL DEFAULT '',
      gateway_session_enc TEXT,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      revoked_at INTEGER,
      last_used_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_mobile_tokens_user
      ON mobile_tokens(user_id, created_at DESC);`);

    // Safe migration for existing DBs created before user_settings.turn_budget_tokens existed.
  {
    const cols = db.prepare("PRAGMA table_info(user_settings)").all();
    if (!cols.some(c => c.name === "turn_budget_tokens")) {
      db.exec(`ALTER TABLE user_settings ADD COLUMN turn_budget_tokens INTEGER NOT NULL DEFAULT ${DEFAULT_TURN_BUDGET_TOKENS}`);
    }
  }

  // Safe migration for existing DBs created before user_files.expires_at existed.
  {
    const cols = db.prepare("PRAGMA table_info(user_files)").all();
    if (!cols.some(c => c.name === "expires_at")) {
      db.exec("ALTER TABLE user_files ADD COLUMN expires_at INTEGER NOT NULL DEFAULT 0");
    }
    db.prepare("UPDATE user_files SET expires_at = updated_at + ? WHERE expires_at = 0").run(FILE_TTL_MS);
    db.exec("CREATE INDEX IF NOT EXISTS idx_user_files_expires ON user_files(expires_at)");
  }

  const selectStmt = db.prepare("SELECT * FROM user_settings WHERE user_id = ?");
  const upsertStmt = db.prepare(`INSERT INTO user_settings (
      user_id, model, compute_provider, instabox_machine_id, instabox_machine_name,
      telegram_owner_id, telegram_enabled, llm_timeout_ms, tool_timeout_ms, turn_timeout_ms,
      turn_budget_tokens,
      sydear_api_key_enc, instabox_api_key_enc, telegram_bot_token_enc, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET
      model=excluded.model,
      compute_provider=excluded.compute_provider,
      instabox_machine_id=excluded.instabox_machine_id,
      instabox_machine_name=excluded.instabox_machine_name,
      telegram_owner_id=excluded.telegram_owner_id,
      telegram_enabled=excluded.telegram_enabled,
      llm_timeout_ms=excluded.llm_timeout_ms,
      tool_timeout_ms=excluded.tool_timeout_ms,
      turn_timeout_ms=excluded.turn_timeout_ms,
      turn_budget_tokens=excluded.turn_budget_tokens,
      sydear_api_key_enc=excluded.sydear_api_key_enc,
      instabox_api_key_enc=excluded.instabox_api_key_enc,
      telegram_bot_token_enc=excluded.telegram_bot_token_enc,
      updated_at=excluded.updated_at`);
  const selectIdentityStmt = db.prepare("SELECT * FROM user_identity WHERE user_id = ?");
  const upsertIdentityStmt = db.prepare(`INSERT INTO user_identity (
      user_id, agent_name, agent_persona, updated_at
    ) VALUES (?, ?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET
      agent_name=excluded.agent_name,
      agent_persona=excluded.agent_persona,
      updated_at=excluded.updated_at`);
  const listTelegramStmt = db.prepare(
    "SELECT user_id FROM user_settings WHERE telegram_enabled = 1",
  );


  // File Workspace statements (strictly scoped by user_id, 1-hour auto-TTL)
  const purgeExpiredFilesStmt = db.prepare(
    "DELETE FROM user_files WHERE expires_at <= ?",
  );
  const purgeUserExpiredFilesStmt = db.prepare(
    "DELETE FROM user_files WHERE user_id = ? AND expires_at <= ?",
  );
  const listFilesStmt = db.prepare(`SELECT id, user_id, name, mime_type, size_bytes, is_binary, created_at, updated_at, expires_at
    FROM user_files WHERE user_id = ? AND expires_at > ? ORDER BY updated_at DESC, name ASC`);
  const getFileByIdStmt = db.prepare(
    "SELECT * FROM user_files WHERE user_id = ? AND id = ?",
  );
  const getFileByNameStmt = db.prepare(
    "SELECT id, size_bytes, created_at, expires_at FROM user_files WHERE user_id = ? AND name = ?",
  );
  const sumUserFileBytesStmt = db.prepare(
    "SELECT COALESCE(SUM(size_bytes), 0) AS total FROM user_files WHERE user_id = ? AND expires_at > ?",
  );
  const upsertFileStmt = db.prepare(`INSERT INTO user_files (
      id, user_id, name, mime_type, size_bytes, is_binary, content, created_at, updated_at, expires_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(user_id, name) DO UPDATE SET
      mime_type = excluded.mime_type,
      size_bytes = excluded.size_bytes,
      is_binary = excluded.is_binary,
      content = excluded.content,
      updated_at = excluded.updated_at,
      expires_at = excluded.expires_at`);
  const deleteFileStmt = db.prepare(
    "DELETE FROM user_files WHERE user_id = ? AND id = ?",
  );

  function rowToFileMeta(row) {
    if (!row) return null;
    return {
      id: row.id,
      name: row.name,
      mime_type: row.mime_type,
      size_bytes: Number(row.size_bytes) || 0,
      is_binary: Boolean(row.is_binary),
      created_at: Number(row.created_at) || 0,
      updated_at: Number(row.updated_at) || 0,
      expires_at: Number(row.expires_at) || 0,
      download_url: "/api/files/" + encodeURIComponent(row.id) + "/download",
    };
  }

  // Hosted Web Artifact statements (strictly scoped by user_id for management; public read by unguessable id)
  const purgeExpiredArtifactsStmt = db.prepare(
    "DELETE FROM user_artifacts WHERE expires_at <= ?",
  );
  const purgeUserExpiredArtifactsStmt = db.prepare(
    "DELETE FROM user_artifacts WHERE user_id = ? AND expires_at <= ?",
  );
  const listArtifactsStmt = db.prepare(`SELECT id, user_id, title, size_bytes, created_at, updated_at, expires_at
    FROM user_artifacts WHERE user_id = ? AND expires_at > ? ORDER BY created_at DESC, id ASC`);
  const countUserArtifactsStmt = db.prepare(
    "SELECT COUNT(*) AS c FROM user_artifacts WHERE user_id = ? AND expires_at > ?",
  );
  const insertArtifactStmt = db.prepare(`INSERT INTO user_artifacts (
      id, user_id, title, html_content, size_bytes, created_at, updated_at, expires_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  const getArtifactByIdPublicStmt = db.prepare(
    "SELECT id, title, html_content, size_bytes, created_at, updated_at, expires_at FROM user_artifacts WHERE id = ?",
  );
  const deleteArtifactByIdPublicStmt = db.prepare(
    "DELETE FROM user_artifacts WHERE id = ?",
  );
  const deleteUserArtifactStmt = db.prepare(
    "DELETE FROM user_artifacts WHERE user_id = ? AND id = ?",
  );

  function rowToArtifactMeta(row) {
    if (!row) return null;
    return {
      id: row.id,
      title: row.title,
      size_bytes: Number(row.size_bytes) || 0,
      created_at: Number(row.created_at) || 0,
      updated_at: Number(row.updated_at) || 0,
      expires_at: Number(row.expires_at) || 0,
    };
  }

  // Notification statements (strictly scoped by user_id)
  const insertNotifStmt = db.prepare(`INSERT INTO user_notifications (
      id, user_id, category, title, body, ref_id, read_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?)`);
  const listNotifsAllStmt = db.prepare(`SELECT * FROM user_notifications
    WHERE user_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?`);
  const listNotifsUnreadStmt = db.prepare(`SELECT * FROM user_notifications
    WHERE user_id = ? AND read_at IS NULL ORDER BY created_at DESC, rowid DESC LIMIT ?`);
  const countUnreadNotifsStmt = db.prepare(
    "SELECT COUNT(*) AS c FROM user_notifications WHERE user_id = ? AND read_at IS NULL",
  );
  const markOneNotifReadStmt = db.prepare(
    "UPDATE user_notifications SET read_at = ? WHERE user_id = ? AND id = ? AND read_at IS NULL",
  );
  const markAllNotifsReadStmt = db.prepare(
    "UPDATE user_notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL",
  );
  const deleteNotifStmt = db.prepare(
    "DELETE FROM user_notifications WHERE user_id = ? AND id = ?",
  );
  const pruneNotifsStmt = db.prepare(`DELETE FROM user_notifications
    WHERE user_id = ? AND id NOT IN (
      SELECT id FROM user_notifications WHERE user_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?
    )`);

  function rowToNotification(row) {
    if (!row) return null;
    return {
      id: row.id,
      user_id: row.user_id,
      category: row.category,
      title: row.title,
      body: row.body || "",
      ref_id: row.ref_id || null,
      read_at: row.read_at == null ? null : Number(row.read_at),
      created_at: Number(row.created_at) || 0,
    };
  }

  // Session statements (strictly scoped by user_id)
  const listSessionsStmt = db.prepare(
    "SELECT * FROM user_sessions WHERE user_id = ? ORDER BY updated_at DESC, id ASC",
  );
  const getSessionStmt = db.prepare(
    "SELECT * FROM user_sessions WHERE user_id = ? AND id = ?",
  );
  const upsertSessionStmt = db.prepare(`INSERT INTO user_sessions (
      user_id, id, title, messages_json, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(user_id, id) DO UPDATE SET
      title=excluded.title,
      messages_json=excluded.messages_json,
      created_at=excluded.created_at,
      updated_at=excluded.updated_at`);
  const deleteSessionStmt = db.prepare(
    "DELETE FROM user_sessions WHERE user_id = ? AND id = ?",
  );
  const clearSessionsStmt = db.prepare(
    "DELETE FROM user_sessions WHERE user_id = ?",
  );
  const getSyncStateStmt = db.prepare(
    "SELECT active_session_id FROM user_sync_state WHERE user_id = ?",
  );
  const upsertSyncStateStmt = db.prepare(`INSERT INTO user_sync_state (
      user_id, active_session_id, updated_at
    ) VALUES (?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET
      active_session_id=excluded.active_session_id,
      updated_at=excluded.updated_at`);

  // Memory statements (strictly scoped by user_id)
  const listMemoriesStmt = db.prepare(
    "SELECT * FROM user_memories WHERE user_id = ? ORDER BY created_at ASC, id ASC",
  );
  const getMemoryStmt = db.prepare(
    "SELECT * FROM user_memories WHERE user_id = ? AND id = ?",
  );
  const upsertMemoryStmt = db.prepare(`INSERT INTO user_memories (
      user_id, id, text, source, category, scope, enabled, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(user_id, id) DO UPDATE SET
      text=excluded.text,
      source=excluded.source,
      category=excluded.category,
      scope=excluded.scope,
      enabled=excluded.enabled,
      updated_at=excluded.updated_at`);
  const deleteMemoryStmt = db.prepare(
    "DELETE FROM user_memories WHERE user_id = ? AND id = ?",
  );
  const clearMemoriesStmt = db.prepare(
    "DELETE FROM user_memories WHERE user_id = ?",
  );

  // Skills statements (strictly scoped by user_id)
  const listSkillsStmt = db.prepare(
    "SELECT * FROM user_skills WHERE user_id = ? ORDER BY updated_at DESC, id ASC",
  );
  const countSkillsStmt = db.prepare(
    "SELECT COUNT(*) AS count FROM user_skills WHERE user_id = ?",
  );
  const getSkillStmt = db.prepare(
    "SELECT * FROM user_skills WHERE user_id = ? AND id = ?",
  );
  const getSkillBySlugStmt = db.prepare(
    "SELECT * FROM user_skills WHERE user_id = ? AND slug = ?",
  );
  const insertSkillStmt = db.prepare(`INSERT INTO user_skills (
      user_id, id, slug, name, description, instructions, enabled, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const updateSkillStmt = db.prepare(`UPDATE user_skills
    SET slug = ?, name = ?, description = ?, instructions = ?, enabled = ?, updated_at = ?
    WHERE user_id = ? AND id = ?`);
  const deleteSkillStmt = db.prepare(
    "DELETE FROM user_skills WHERE user_id = ? AND id = ?",
  );

  // Vault statements (strictly scoped by user_id)
  const listVaultStmt = db.prepare(
    "SELECT id, kind, label, hint, created_at, updated_at FROM user_vault WHERE user_id = ? ORDER BY updated_at DESC, id ASC",
  );
  const countVaultStmt = db.prepare(
    "SELECT COUNT(*) AS count FROM user_vault WHERE user_id = ?",
  );
  const getVaultStmt = db.prepare(
    "SELECT * FROM user_vault WHERE user_id = ? AND id = ?",
  );
  const insertVaultStmt = db.prepare(`INSERT INTO user_vault (
      user_id, id, kind, label, hint, payload_enc, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  const updateVaultStmt = db.prepare(`UPDATE user_vault
    SET kind = ?, label = ?, hint = ?, payload_enc = ?, updated_at = ?
    WHERE user_id = ? AND id = ?`);
  const deleteVaultStmt = db.prepare(
    "DELETE FROM user_vault WHERE user_id = ? AND id = ?",
  );

    // Routine statements (strictly scoped by user_id)
  const listRoutinesStmt = db.prepare(
    "SELECT * FROM user_routines WHERE user_id = ? ORDER BY created_at DESC, id ASC",
  );
  const countRoutinesStmt = db.prepare(
    "SELECT COUNT(*) AS count FROM user_routines WHERE user_id = ?",
  );
  const getRoutineStmt = db.prepare(
    "SELECT * FROM user_routines WHERE user_id = ? AND id = ?",
  );
  const insertRoutineStmt = db.prepare(`INSERT INTO user_routines (
      id, user_id, name, prompt, schedule_type, schedule_value, timezone, deliver_to,
      enabled, next_run_at, last_run_at, last_status, last_error, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const updateRoutineStmt = db.prepare(`UPDATE user_routines SET
      name = ?, prompt = ?, schedule_type = ?, schedule_value = ?, timezone = ?,
      deliver_to = ?, enabled = ?, next_run_at = ?, updated_at = ?
    WHERE user_id = ? AND id = ?`);
  const markRoutineRunningStmt = db.prepare(`UPDATE user_routines SET
      last_status = 'running', updated_at = ?
    WHERE user_id = ? AND id = ?`);
  const updateRoutineAfterRunStmt = db.prepare(`UPDATE user_routines SET
      last_run_at = ?, last_status = ?, last_error = ?, next_run_at = ?, updated_at = ?
    WHERE user_id = ? AND id = ?`);
  const deleteRoutineStmt = db.prepare(
    "DELETE FROM user_routines WHERE user_id = ? AND id = ?",
  );
  const listDueRoutinesStmt = db.prepare(
    "SELECT * FROM user_routines WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ? ORDER BY next_run_at ASC",
  );
  const insertRoutineRunStmt = db.prepare(`INSERT INTO routine_runs (
      id, routine_id, user_id, started_at, finished_at, status,
      output_text, delivered_chat, delivered_telegram, error_text
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const listRoutineRunsStmt = db.prepare(
    "SELECT * FROM routine_runs WHERE user_id = ? AND routine_id = ? ORDER BY started_at DESC, id DESC LIMIT ?",
  );
  const getRoutineRunStmt = db.prepare(
    "SELECT * FROM routine_runs WHERE user_id = ? AND id = ?",
  );
  const deleteRoutineRunsStmt = db.prepare(
    "DELETE FROM routine_runs WHERE user_id = ? AND routine_id = ?",
  );
  const pruneRoutineRunsStmt = db.prepare(`DELETE FROM routine_runs
    WHERE user_id = ? AND routine_id = ? AND id NOT IN (
      SELECT id FROM routine_runs
      WHERE user_id = ? AND routine_id = ?
      ORDER BY started_at DESC, id DESC
      LIMIT ?
    )`);

  function rowToRoutine(row) {
    if (!row) return null;
    return {
      id: row.id,
      userId: row.user_id,
      name: row.name,
      prompt: row.prompt,
      scheduleType: row.schedule_type,
      scheduleValue: row.schedule_value,
      timezone: row.timezone || DEFAULT_ROUTINE_TIMEZONE,
      deliverTo: row.deliver_to || "chat",
      enabled: Boolean(row.enabled),
      nextRunAt: row.next_run_at == null ? null : Number(row.next_run_at),
      lastRunAt: row.last_run_at == null ? null : Number(row.last_run_at),
      lastStatus: row.last_status || null,
      lastError: row.last_error || null,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  function rowToRoutineRun(row) {
    if (!row) return null;
    return {
      id: row.id,
      routineId: row.routine_id,
      userId: row.user_id,
      startedAt: Number(row.started_at),
      finishedAt: Number(row.finished_at),
      status: row.status,
      outputText: row.output_text || "",
      deliveredChat: Boolean(row.delivered_chat),
      deliveredTelegram: Boolean(row.delivered_telegram),
      errorText: row.error_text || "",
    };
  }

  function normalizeRoutineFields(input, existing = null) {
    const name = input.name === undefined
      ? (existing?.name || "")
      : String(input.name || "").trim();
    if (!name) throw httpError(400, "กรุณาระบุชื่องานตั้งเวลา");
    if (name.length > 120) throw httpError(400, "ชื่องานตั้งเวลาต้องไม่เกิน 120 ตัวอักษร");

    const prompt = input.prompt === undefined
      ? (existing?.prompt || "")
      : String(input.prompt || "").trim();
    if (!prompt) throw httpError(400, "กรุณาระบุคำสั่งที่ต้องการให้ทำงาน");
    if (prompt.length > 4000) throw httpError(400, "คำสั่งต้องไม่เกิน 4,000 ตัวอักษร");

    const rawType = input.scheduleType ?? input.schedule_type ?? existing?.schedule_type;
    const scheduleType = String(rawType || "").trim().toLowerCase();
    if (!SCHEDULE_TYPES.includes(scheduleType)) {
      throw httpError(400, "รูปแบบตารางเวลาไม่ถูกต้อง");
    }

    const rawVal = input.scheduleValue ?? input.schedule_value ?? existing?.schedule_value;
    const scheduleValue = String(rawVal || "").trim();
    if (!scheduleValue || scheduleValue.length > 120) {
      throw httpError(400, "กรุณาระบุค่าเวลาให้ถูกต้อง");
    }

    const timezone = validateTimezone(
      input.timezone === undefined ? (existing?.timezone || DEFAULT_ROUTINE_TIMEZONE) : input.timezone,
    );

    const rawDeliver = input.deliverTo ?? input.deliver_to ?? existing?.deliver_to ?? "chat";
    const deliverTo = String(rawDeliver || "chat").trim().toLowerCase();
    if (!DELIVER_TARGETS.includes(deliverTo)) {
      throw httpError(400, "ช่องทางการส่งผลลัพธ์ไม่ถูกต้อง");
    }

    const enabled = input.enabled === undefined
      ? (existing ? Boolean(existing.enabled) : true)
      : Boolean(input.enabled);

    return { name, prompt, scheduleType, scheduleValue, timezone, deliverTo, enabled };
  }

  // Background jobs statements (strictly scoped by user_id)
  const ACTIVE_SQL = ACTIVE_JOB_STATUSES.map(v => "'" + v + "'").join(",");
  const listJobsStmt = db.prepare(
    "SELECT * FROM user_jobs WHERE user_id = ? ORDER BY created_at DESC, rowid DESC",
  );
  const getJobStmt = db.prepare("SELECT * FROM user_jobs WHERE user_id = ? AND id = ?");
  const countActiveJobsStmt = db.prepare(
    "SELECT COUNT(*) AS count FROM user_jobs WHERE user_id = ? AND status IN (" + ACTIVE_SQL + ")",
  );
  const insertJobStmt = db.prepare(`INSERT INTO user_jobs (
      user_id, id, title, prompt, status, result_text, error_text, session_id,
      created_at, started_at, finished_at, updated_at
    ) VALUES (?, ?, ?, ?, 'queued', '', '', ?, ?, NULL, NULL, ?)`);
  const markJobRunningStmt = db.prepare(`UPDATE user_jobs
    SET status = 'running', started_at = ?, updated_at = ?
    WHERE user_id = ? AND id = ? AND status = 'queued'`);
  const finishJobStmt = db.prepare(`UPDATE user_jobs
    SET status = ?, result_text = ?, error_text = ?, session_id = COALESCE(?, session_id),
        finished_at = ?, updated_at = ?
    WHERE user_id = ? AND id = ? AND status IN (${ACTIVE_SQL})`);
  const deleteJobStmt = db.prepare("DELETE FROM user_jobs WHERE user_id = ? AND id = ?");
  const pruneJobsStmt = db.prepare(`DELETE FROM user_jobs
    WHERE user_id = ? AND status NOT IN (${ACTIVE_SQL})
      AND id NOT IN (
        SELECT id FROM user_jobs WHERE user_id = ?
        ORDER BY created_at DESC, rowid DESC LIMIT ?
      )`);
  const failInterruptedJobsStmt = db.prepare(`UPDATE user_jobs
    SET status = 'error', error_text = ?, finished_at = ?, updated_at = ?
    WHERE status IN (${ACTIVE_SQL})`);

  // Connector + draft statements (strictly scoped by user_id)
  const listConnectorsStmt = db.prepare(
    "SELECT * FROM user_connectors WHERE user_id = ? ORDER BY created_at ASC, rowid ASC",
  );
  const getConnectorStmt = db.prepare("SELECT * FROM user_connectors WHERE user_id = ? AND id = ?");
  const countConnectorsStmt = db.prepare(
    "SELECT COUNT(*) AS count FROM user_connectors WHERE user_id = ?",
  );
  const insertConnectorStmt = db.prepare(`INSERT INTO user_connectors (
      user_id, id, type, name, config_json, hint, secret_enc, enabled, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const updateConnectorStmt = db.prepare(`UPDATE user_connectors
    SET name = ?, config_json = ?, hint = ?, secret_enc = ?, enabled = ?, updated_at = ?
    WHERE user_id = ? AND id = ?`);
  const deleteConnectorStmt = db.prepare("DELETE FROM user_connectors WHERE user_id = ? AND id = ?");
  const discardConnectorDraftsStmt = db.prepare(`UPDATE user_drafts
    SET status = 'discarded', error_text = ?, updated_at = ?
    WHERE user_id = ? AND connector_id = ? AND status IN ('pending', 'error')`);
  const listDraftsStmt = db.prepare(
    "SELECT * FROM user_drafts WHERE user_id = ? ORDER BY created_at DESC, rowid DESC",
  );
  const getDraftStmt = db.prepare("SELECT * FROM user_drafts WHERE user_id = ? AND id = ?");
  const insertDraftStmt = db.prepare(`INSERT INTO user_drafts (
      user_id, id, connector_id, connector_name, connector_type, action, title, recipient,
      body, status, result_text, error_text, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', '', '', ?, ?)`);
  const finishDraftStmt = db.prepare(`UPDATE user_drafts
    SET status = ?, result_text = ?, error_text = ?, updated_at = ?
    WHERE user_id = ? AND id = ? AND status IN ('pending', 'error')`);
  const pruneDraftsStmt = db.prepare(`DELETE FROM user_drafts
    WHERE user_id = ? AND id NOT IN (
      SELECT id FROM user_drafts WHERE user_id = ?
      ORDER BY created_at DESC, rowid DESC LIMIT ?
    )`);

  function readRow(userId) {
    return selectStmt.get(asUserId(userId)) || null;
  }

  function decryptField(row, column) {
    if (!row?.[column]) return "";
    try { return decryptSecret(row[column], masterKey); }
    catch { return ""; }
  }

  function rowToPrivate(row, userId) {
    const settings = row ? {
      model: row.model,
      computeProvider: row.compute_provider === "instabox" ? "instabox" : "none",
      instaboxMachineId: row.instabox_machine_id || "",
      instaboxMachineName: row.instabox_machine_name || "",
      telegramOwnerId: row.telegram_owner_id || "",
      telegramEnabled: Boolean(row.telegram_enabled),
      llmTimeoutMs: row.llm_timeout_ms,
      toolTimeoutMs: row.tool_timeout_ms,
      turnTimeoutMs: row.turn_timeout_ms,
      turnBudgetTokens: row.turn_budget_tokens == null ? DEFAULT_TURN_BUDGET_TOKENS : Number(row.turn_budget_tokens),
    } : { ...DEFAULT_CORE_SETTINGS };
    return {
      userId: asUserId(userId),
      ...settings,
      sydearApiKey: decryptField(row, "sydear_api_key_enc"),
      instaboxApiKey: decryptField(row, "instabox_api_key_enc"),
      telegramBotToken: decryptField(row, "telegram_bot_token_enc"),
    };
  }

  function persist(userId, record) {
    upsertStmt.run(
      asUserId(userId),
      record.model,
      record.computeProvider,
      record.instaboxMachineId,
      record.instaboxMachineName,
      record.telegramOwnerId,
      record.telegramEnabled ? 1 : 0,
      record.llmTimeoutMs,
      record.toolTimeoutMs,
      record.turnTimeoutMs,
      boundTurnBudgetTokens(record.turnBudgetTokens, DEFAULT_TURN_BUDGET_TOKENS),
      record.sydearApiKey ? encryptSecret(record.sydearApiKey, masterKey) : null,
      record.instaboxApiKey ? encryptSecret(record.instaboxApiKey, masterKey) : null,
      record.telegramBotToken ? encryptSecret(record.telegramBotToken, masterKey) : null,
      Date.now(),
    );
  }

  function publicView(priv) {
    return {
      userId: priv.userId,
      model: priv.model,
      computeProvider: priv.computeProvider,
      instaboxMachineId: priv.instaboxMachineId,
      instaboxMachineName: priv.instaboxMachineName,
      telegramOwnerId: priv.telegramOwnerId,
      telegramEnabled: priv.telegramEnabled,
      llmTimeoutMs: priv.llmTimeoutMs,
      toolTimeoutMs: priv.toolTimeoutMs,
      turnTimeoutMs: priv.turnTimeoutMs,
      turnBudgetTokens: priv.turnBudgetTokens ?? DEFAULT_TURN_BUDGET_TOKENS,
      hasSydearKey: Boolean(priv.sydearApiKey),
      sydearKeyMask: maskSecret(priv.sydearApiKey),
      hasInstaboxKey: Boolean(priv.instaboxApiKey),
      instaboxKeyMask: maskSecret(priv.instaboxApiKey),
      hasTelegramToken: Boolean(priv.telegramBotToken),
      telegramTokenMask: maskSecret(priv.telegramBotToken),
    };
  }

  function readSyncState(uid) {
    const row = getSyncStateStmt.get(uid);
    if (!row) return { activeSessionId: null, hasSyncState: false };
    return { activeSessionId: row.active_session_id || null, hasSyncState: true };
  }

  return {
    persistent,
    dbPath,
    getPrivate(userId) {
      return rowToPrivate(readRow(userId), userId);
    },
    getPublic(userId) {
      return publicView(rowToPrivate(readRow(userId), userId));
    },
    saveSettings(userId, patch = {}) {
      const current = rowToPrivate(readRow(userId), userId);
      const next = {
        ...current,
        ...normalizeSettings(patch, current),
      };
      if (patch.clearSydearKey) next.sydearApiKey = "";
      else if (typeof patch.sydearApiKey === "string" && patch.sydearApiKey.trim())
        next.sydearApiKey = patch.sydearApiKey.trim();
      if (patch.clearInstaboxKey) next.instaboxApiKey = "";
      else if (typeof patch.instaboxApiKey === "string" && patch.instaboxApiKey.trim())
        next.instaboxApiKey = patch.instaboxApiKey.trim();
      if (patch.clearTelegramToken) next.telegramBotToken = "";
      else if (typeof patch.telegramBotToken === "string" && patch.telegramBotToken.trim())
        next.telegramBotToken = patch.telegramBotToken.trim();
      persist(userId, next);
      return publicView(rowToPrivate(readRow(userId), userId));
    },
    saveSydearKey(userId, apiKey) {
      return this.saveSettings(userId, { sydearApiKey: apiKey });
    },
    // ---------- Agent identity (per user; defaults when never saved) ----------
    getIdentity(userId) {
      const row = selectIdentityStmt.get(asUserId(userId));
      return {
        agentName: row ? normalizeAgentName(row.agent_name) : DEFAULT_AGENT_NAME,
        agentPersona: row ? normalizeAgentPersona(row.agent_persona) : "",
      };
    },
    saveIdentity(userId, patch = {}) {
      const uid = asUserId(userId);
      const current = this.getIdentity(uid);
      const next = {
        agentName: patch.agentName == null ? current.agentName : normalizeAgentName(patch.agentName),
        agentPersona: patch.agentPersona == null ? current.agentPersona : normalizeAgentPersona(patch.agentPersona),
      };
      if (looksLikeSecret(next.agentName) || looksLikeSecret(next.agentPersona))
        throw httpError(400, "ข้อมูลอาจเป็นรหัสผ่านหรือข้อมูลลับ ระบบไม่บันทึก");
      upsertIdentityStmt.run(uid, next.agentName, next.agentPersona, Date.now());
      return next;
    },
    listTelegramEnabledUserIds() {
      return listTelegramStmt.all().map(row => row.user_id);
    },

    // ---------- Synced chat sessions ----------
    listSessions(userId) {
      const uid = asUserId(userId);
      const rows = listSessionsStmt.all(uid).map(rowToSession);
      const { activeSessionId, hasSyncState } = readSyncState(uid);
      const validActive = activeSessionId && rows.some(s => s.id === activeSessionId)
        ? activeSessionId : null;
      return { sessions: rows, activeSessionId: validActive, hasSyncState };
    },
    getSession(userId, sessionId) {
      const uid = asUserId(userId);
      const sid = asRecordId(sessionId, "session");
      return rowToSession(getSessionStmt.get(uid, sid));
    },
    upsertSession(userId, sessionId, input = {}) {
      const uid = asUserId(userId);
      const sid = asRecordId(sessionId, "session");
      const existing = getSessionStmt.get(uid, sid);
      const now = Date.now();
      const title = String(input.title ?? existing?.title ?? "แชทใหม่").trim().slice(0, 120) || "แชทใหม่";
      const messages = input.messages === undefined
        ? (existing ? parseMessagesJson(existing.messages_json) : [])
        : input.messages;
      if (!Array.isArray(messages)) throw httpError(400, "รูปแบบข้อความไม่ถูกต้อง");
      const createdAt = Number.isFinite(Number(input.createdAt)) && Number(input.createdAt) > 0
        ? Math.floor(Number(input.createdAt))
        : (existing?.created_at || now);
      const updatedAt = Number.isFinite(Number(input.updatedAt)) && Number(input.updatedAt) > 0
        ? Math.floor(Number(input.updatedAt))
        : now;
      upsertSessionStmt.run(uid, sid, title, JSON.stringify(messages), createdAt, updatedAt);
      if (input.setActive === true) {
        upsertSyncStateStmt.run(uid, sid, now);
      }
      const { activeSessionId } = readSyncState(uid);
      return {
        session: rowToSession(getSessionStmt.get(uid, sid)),
        activeSessionId,
      };
    },
    deleteSession(userId, sessionId) {
      const uid = asUserId(userId);
      const sid = asRecordId(sessionId, "session");
      const info = deleteSessionStmt.run(uid, sid);
      const state = readSyncState(uid);
      if (state.activeSessionId === sid) {
        upsertSyncStateStmt.run(uid, null, Date.now());
      }
      return {
        deleted: info.changes > 0,
        activeSessionId: readSyncState(uid).activeSessionId,
      };
    },
    clearSessions(userId) {
      const uid = asUserId(userId);
      const info = clearSessionsStmt.run(uid);
      upsertSyncStateStmt.run(uid, null, Date.now());
      return { deleted: info.changes };
    },
    setActiveSessionId(userId, sessionId) {
      const uid = asUserId(userId);
      const now = Date.now();
      if (sessionId == null || sessionId === "") {
        upsertSyncStateStmt.run(uid, null, now);
        return { activeSessionId: null };
      }
      const sid = asRecordId(sessionId, "session");
      const existing = getSessionStmt.get(uid, sid);
      if (!existing) throw httpError(404, "ไม่พบห้องสนทนา");
      upsertSyncStateStmt.run(uid, sid, now);
      return { activeSessionId: sid };
    },

    // ---------- Synced memories ----------
    listMemories(userId) {
      const uid = asUserId(userId);
      return listMemoriesStmt.all(uid).map(rowToMemory);
    },
    createMemory(userId, input = {}) {
      const uid = asUserId(userId);
      const category = typeof input.category === "string" ? input.category.trim().slice(0, 40) : "";
      const clean = normalizeMemoryText(input.text, category);
      const source = input.source === "auto" ? "auto" : "manual";
      const scope = typeof input.scope === "string" && input.scope.trim()
        ? input.scope.trim().slice(0, 40) : "personal";
      const enabled = input.enabled == null ? true : Boolean(input.enabled);
      const requestedId = input.id != null && String(input.id).trim()
        ? asRecordId(input.id, "memory") : null;

      const existingRows = listMemoriesStmt.all(uid);
      const existingById = requestedId ? existingRows.find(r => r.id === requestedId) : null;
      const key = normalizeFact(clean);
      const dup = existingRows.find(r => r.id !== requestedId && normalizeFact(r.text) === key);
      if (dup) {
        return { memory: rowToMemory(dup), duplicate: true, created: false };
      }
      if (!existingById && existingRows.length >= AUTO_MEMORY_MAX_ITEMS) {
        throw httpError(400, `ความจำครบ ${AUTO_MEMORY_MAX_ITEMS} รายการแล้ว กรุณาลบรายการเก่าในหน้าตั้งค่า`);
      }

      const id = requestedId || randomUUID();
      const now = Date.now();
      const createdAt = existingById
        ? existingById.created_at
        : (Number.isFinite(Number(input.createdAt)) && Number(input.createdAt) > 0
          ? Math.floor(Number(input.createdAt)) : now);
      const updatedAt = Number.isFinite(Number(input.updatedAt)) && Number(input.updatedAt) > 0
        ? Math.floor(Number(input.updatedAt)) : now;

      upsertMemoryStmt.run(uid, id, clean, source, category, scope, enabled ? 1 : 0, createdAt, updatedAt);
      return {
        memory: rowToMemory(getMemoryStmt.get(uid, id)),
        duplicate: false,
        created: !existingById,
      };
    },
    updateMemory(userId, memoryId, input = {}) {
      const uid = asUserId(userId);
      const mid = asRecordId(memoryId, "memory");
      const existing = getMemoryStmt.get(uid, mid);
      if (!existing) throw httpError(404, "ไม่พบความจำ");

      const category = input.category === undefined
        ? (existing.category || "")
        : String(input.category || "").trim().slice(0, 40);
      const nextText = input.text === undefined
        ? existing.text
        : normalizeMemoryText(input.text, category);
      if (input.text !== undefined) {
        const key = normalizeFact(nextText);
        const dup = listMemoriesStmt.all(uid).find(r => r.id !== mid && normalizeFact(r.text) === key);
        if (dup) throw httpError(409, "มีข้อมูลนี้อยู่ในความจำแล้ว");
      }
      const source = input.source === undefined
        ? (existing.source === "auto" ? "auto" : "manual")
        : (input.source === "auto" ? "auto" : "manual");
      const scope = input.scope === undefined
        ? (existing.scope || "personal")
        : (String(input.scope || "").trim().slice(0, 40) || "personal");
      const enabled = input.enabled === undefined ? Boolean(existing.enabled) : Boolean(input.enabled);
      const now = Date.now();

      upsertMemoryStmt.run(uid, mid, nextText, source, category, scope, enabled ? 1 : 0, existing.created_at, now);
      return { memory: rowToMemory(getMemoryStmt.get(uid, mid)) };
    },
    deleteMemory(userId, memoryId) {
      const uid = asUserId(userId);
      const mid = asRecordId(memoryId, "memory");
      const info = deleteMemoryStmt.run(uid, mid);
      return { deleted: info.changes > 0 };
    },
    clearMemories(userId) {
      const uid = asUserId(userId);
      const info = clearMemoriesStmt.run(uid);
      return { deleted: info.changes };
    },

    // ---------- Routines (multi-tenant per user_id) ----------
    listRoutines(userId) {
      const uid = asUserId(userId);
      return listRoutinesStmt.all(uid).map(rowToRoutine);
    },
    getRoutine(userId, routineId) {
      const uid = asUserId(userId);
      const rid = asRecordId(routineId, "routine");
      return rowToRoutine(getRoutineStmt.get(uid, rid));
    },
    createRoutine(userId, input = {}, { now = Date.now() } = {}) {
      const uid = asUserId(userId);
      const countRow = countRoutinesStmt.get(uid);
      if ((countRow?.count || 0) >= MAX_ROUTINES_PER_USER) {
        throw httpError(400, `สร้างงานตั้งเวลาได้สูงสุด ${MAX_ROUTINES_PER_USER} รายการ`);
      }
      const fields = normalizeRoutineFields(input);
      // Always validate schedule even if created disabled
      const computedNext = computeNextRunAt(fields, now);
      const nextRunAt = fields.enabled ? computedNext : null;
      const rid = randomUUID();
      insertRoutineStmt.run(
        rid, uid, fields.name, fields.prompt, fields.scheduleType, fields.scheduleValue,
        fields.timezone, fields.deliverTo, fields.enabled ? 1 : 0, nextRunAt,
        null, null, null, now, now,
      );
      return { routine: rowToRoutine(getRoutineStmt.get(uid, rid)) };
    },
    updateRoutine(userId, routineId, input = {}, { now = Date.now() } = {}) {
      const uid = asUserId(userId);
      const rid = asRecordId(routineId, "routine");
      const existing = getRoutineStmt.get(uid, rid);
      if (!existing) throw httpError(404, "ไม่พบงานตั้งเวลา");

      const fields = normalizeRoutineFields(input, existing);
      const scheduleChanged =
        fields.scheduleType !== existing.schedule_type ||
        fields.scheduleValue !== existing.schedule_value ||
        fields.timezone !== existing.timezone;
      const enabledChanged = fields.enabled !== Boolean(existing.enabled);

      // Always validate schedule expression
      const computedNext = computeNextRunAt(fields, now);
      let nextRunAt = existing.next_run_at == null ? null : Number(existing.next_run_at);
      if (!fields.enabled) {
        nextRunAt = null;
      } else if (scheduleChanged || enabledChanged || nextRunAt == null) {
        nextRunAt = computedNext;
      }

      updateRoutineStmt.run(
        fields.name, fields.prompt, fields.scheduleType, fields.scheduleValue,
        fields.timezone, fields.deliverTo, fields.enabled ? 1 : 0, nextRunAt,
        now, uid, rid,
      );
      return { routine: rowToRoutine(getRoutineStmt.get(uid, rid)) };
    },
    deleteRoutine(userId, routineId) {
      const uid = asUserId(userId);
      const rid = asRecordId(routineId, "routine");
      deleteRoutineRunsStmt.run(uid, rid);
      const info = deleteRoutineStmt.run(uid, rid);
      return { deleted: info.changes > 0 };
    },
    listDueRoutines(nowMs = Date.now()) {
      return listDueRoutinesStmt.all(Number(nowMs)).map(rowToRoutine);
    },
    markRoutineRunning(userId, routineId, nowMs = Date.now()) {
      const uid = asUserId(userId);
      const rid = asRecordId(routineId, "routine");
      markRoutineRunningStmt.run(Number(nowMs), uid, rid);
    },
    recordRoutineRun(userId, routineId, {
      startedAt,
      finishedAt = Date.now(),
      status = "ok",
      outputText = "",
      deliveredChat = false,
      deliveredTelegram = false,
      errorText = "",
      nextRunAt = null,
    } = {}) {
      const uid = asUserId(userId);
      const rid = asRecordId(routineId, "routine");
      const existing = getRoutineStmt.get(uid, rid);
      if (!existing) throw httpError(404, "ไม่พบงานตั้งเวลา");
      const runId = randomUUID();
      const sAt = Number(startedAt || finishedAt);
      const fAt = Number(finishedAt);
      const cleanOutput = String(outputText || "").slice(0, 16_000);
      const cleanError = String(errorText || "").slice(0, 1000);
      insertRoutineRunStmt.run(
        runId, rid, uid, sAt, fAt, status === "error" ? "error" : "ok",
        cleanOutput, deliveredChat ? 1 : 0, deliveredTelegram ? 1 : 0, cleanError,
      );
      pruneRoutineRunsStmt.run(uid, rid, uid, rid, MAX_ROUTINE_RUNS);
      updateRoutineAfterRunStmt.run(
        fAt, status === "error" ? "error" : "ok", cleanError || null,
        nextRunAt == null ? null : Number(nextRunAt), fAt, uid, rid,
      );
      return {
        routine: rowToRoutine(getRoutineStmt.get(uid, rid)),
        run: rowToRoutineRun(getRoutineRunStmt.get(uid, runId)),
      };
    },
    listRoutineRuns(userId, routineId, { limit = MAX_ROUTINE_RUNS } = {}) {
      const uid = asUserId(userId);
      const rid = asRecordId(routineId, "routine");
      const existing = getRoutineStmt.get(uid, rid);
      if (!existing) throw httpError(404, "ไม่พบงานตั้งเวลา");
      const cap = Math.max(1, Math.min(MAX_ROUTINE_RUNS, Number(limit) || MAX_ROUTINE_RUNS));
      return listRoutineRunsStmt.all(uid, rid, cap).map(rowToRoutineRun);
    },

    // ---------- Skills Library ----------
    listSkills(userId) {
      const uid = asUserId(userId);
      return listSkillsStmt.all(uid).map(rowToSkill);
    },
    getSkill(userId, skillId) {
      const uid = asUserId(userId);
      const sid = asRecordId(skillId, "skill");
      return rowToSkill(getSkillStmt.get(uid, sid));
    },
    createSkill(userId, input = {}) {
      const uid = asUserId(userId);
      const count = Number(countSkillsStmt.get(uid)?.count || 0);
      if (count >= MAX_SKILLS_PER_USER) {
        throw httpError(400, `จำนวนทักษะครบขีดจำกัดสูงสุด ${MAX_SKILLS_PER_USER} รายการแล้ว`);
      }
      const name = String(input.name ?? "").replace(/\s+/g, " ").trim();
      if (!name) throw httpError(400, "กรุณาระบุชื่อทักษะ");
      if (name.length > SKILL_NAME_MAX_CHARS) {
        throw httpError(400, `ชื่อทักษะยาวเกิน ${SKILL_NAME_MAX_CHARS} ตัวอักษร`);
      }
      const description = String(input.description ?? "").replace(/\s+/g, " ").trim();
      if (description.length > SKILL_DESC_MAX_CHARS) {
        throw httpError(400, `คำอธิบายทักษะยาวเกิน ${SKILL_DESC_MAX_CHARS} ตัวอักษร`);
      }
      const instructions = String(input.instructions ?? "").trim();
      if (!instructions) throw httpError(400, "กรุณาระบุคำสั่งหรือขั้นตอนการทำงานของทักษะ");
      if (instructions.length > SKILL_INSTRUCTIONS_MAX_CHARS) {
        throw httpError(400, `คำสั่งทักษะยาวเกิน ${SKILL_INSTRUCTIONS_MAX_CHARS} ตัวอักษร`);
      }

      const id = randomUUID();
      const explicitSlug = input.slug !== undefined && String(input.slug).trim() !== "";
      let slug;
      if (explicitSlug) {
        slug = normalizeSkillSlug(input.slug);
        if (!isValidSkillSlug(slug)) {
          throw httpError(400, "รหัสเรียกทักษะต้องใช้ตัวอักษรภาษาอังกฤษพิมพ์เล็ก ตัวเลข และเครื่องหมายขีด (-) เท่านั้น");
        }
        if (getSkillBySlugStmt.get(uid, slug)) {
          throw httpError(409, `รหัสเรียกทักษะ "/${slug}" ถูกใช้งานแล้ว`);
        }
      } else {
        const baseSlug = normalizeSkillSlug(name, "skill-" + id.slice(0, 8));
        slug = baseSlug;
        let suffix = 2;
        while (getSkillBySlugStmt.get(uid, slug)) {
          const tail = "-" + suffix++;
          slug = baseSlug.slice(0, Math.max(1, 48 - tail.length)).replace(/-+$/g, "") + tail;
        }
      }

      const enabled = input.enabled === undefined ? 1 : (input.enabled ? 1 : 0);
      const now = Date.now();
      insertSkillStmt.run(uid, id, slug, name, description, instructions, enabled, now, now);
      return { skill: rowToSkill(getSkillStmt.get(uid, id)) };
    },
    updateSkill(userId, skillId, patch = {}) {
      const uid = asUserId(userId);
      const sid = asRecordId(skillId, "skill");
      const existing = getSkillStmt.get(uid, sid);
      if (!existing) throw httpError(404, "ไม่พบทักษะที่ต้องการ");

      const name = patch.name !== undefined
        ? String(patch.name ?? "").replace(/\s+/g, " ").trim()
        : existing.name;
      if (!name) throw httpError(400, "กรุณาระบุชื่อทักษะ");
      if (name.length > SKILL_NAME_MAX_CHARS) {
        throw httpError(400, `ชื่อทักษะยาวเกิน ${SKILL_NAME_MAX_CHARS} ตัวอักษร`);
      }

      const description = patch.description !== undefined
        ? String(patch.description ?? "").replace(/\s+/g, " ").trim()
        : existing.description;
      if (description.length > SKILL_DESC_MAX_CHARS) {
        throw httpError(400, `คำอธิบายทักษะยาวเกิน ${SKILL_DESC_MAX_CHARS} ตัวอักษร`);
      }

      const instructions = patch.instructions !== undefined
        ? String(patch.instructions ?? "").trim()
        : existing.instructions;
      if (!instructions) throw httpError(400, "กรุณาระบุคำสั่งหรือขั้นตอนการทำงานของทักษะ");
      if (instructions.length > SKILL_INSTRUCTIONS_MAX_CHARS) {
        throw httpError(400, `คำสั่งทักษะยาวเกิน ${SKILL_INSTRUCTIONS_MAX_CHARS} ตัวอักษร`);
      }

      let slug = existing.slug;
      if (patch.slug !== undefined && String(patch.slug).trim() !== "") {
        slug = normalizeSkillSlug(patch.slug);
        if (!isValidSkillSlug(slug)) {
          throw httpError(400, "รหัสเรียกทักษะต้องใช้ตัวอักษรภาษาอังกฤษพิมพ์เล็ก ตัวเลข และเครื่องหมายขีด (-) เท่านั้น");
        }
        const clash = getSkillBySlugStmt.get(uid, slug);
        if (clash && clash.id !== sid) {
          throw httpError(409, `รหัสเรียกทักษะ "/${slug}" ถูกใช้งานแล้ว`);
        }
      }

      const enabled = patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : existing.enabled;
      const now = Date.now();
      updateSkillStmt.run(slug, name, description, instructions, enabled, now, uid, sid);
      return { skill: rowToSkill(getSkillStmt.get(uid, sid)) };
    },
    deleteSkill(userId, skillId) {
      const uid = asUserId(userId);
      const sid = asRecordId(skillId, "skill");
      const info = deleteSkillStmt.run(uid, sid);
      return { deleted: info.changes > 0 };
    },

    // ---------- Encrypted Vault ----------
    listVaultItems(userId) {
      const uid = asUserId(userId);
      return listVaultStmt.all(uid).map(rowToVaultMeta);
    },
    getVaultItem(userId, itemId) {
      const uid = asUserId(userId);
      const vid = asRecordId(itemId, "vault");
      return rowToVaultMeta(getVaultStmt.get(uid, vid));
    },
    createVaultItem(userId, input = {}) {
      const uid = asUserId(userId);
      const count = Number(countVaultStmt.get(uid)?.count || 0);
      if (count >= MAX_VAULT_ITEMS_PER_USER) {
        throw httpError(400, `จำนวนรายการในห้องนิรภัยครบขีดจำกัดสูงสุด ${MAX_VAULT_ITEMS_PER_USER} รายการแล้ว`);
      }
      const kind = String(input.kind ?? "").trim().toLowerCase();
      if (!isValidVaultKind(kind)) {
        throw httpError(400, "ประเภทข้อมูลในห้องนิรภัยไม่ถูกต้อง");
      }
      const label = String(input.label ?? "").replace(/\s+/g, " ").trim();
      if (!label) throw httpError(400, "กรุณาระบุชื่อรายการ");
      if (label.length > VAULT_LABEL_MAX_CHARS) {
        throw httpError(400, `ชื่อรายการยาวเกิน ${VAULT_LABEL_MAX_CHARS} ตัวอักษร`);
      }
      const normalized = normalizeVaultPayload(kind, input.payload);
      if (!normalized.ok) throw httpError(400, normalized.error);

      const id = randomUUID();
      const hint = computeVaultHint(kind, normalized.payload);
      const payloadEnc = encryptSecret(JSON.stringify(normalized.payload), masterKey);
      const now = Date.now();
      insertVaultStmt.run(uid, id, kind, label, hint, payloadEnc, now, now);
      return { item: rowToVaultMeta(getVaultStmt.get(uid, id)) };
    },
    updateVaultItem(userId, itemId, patch = {}) {
      const uid = asUserId(userId);
      const vid = asRecordId(itemId, "vault");
      const existing = getVaultStmt.get(uid, vid);
      if (!existing) throw httpError(404, "ไม่พบรายการในห้องนิรภัย");

      const kind = patch.kind !== undefined
        ? String(patch.kind ?? "").trim().toLowerCase()
        : existing.kind;
      if (!isValidVaultKind(kind)) {
        throw httpError(400, "ประเภทข้อมูลในห้องนิรภัยไม่ถูกต้อง");
      }
      const label = patch.label !== undefined
        ? String(patch.label ?? "").replace(/\s+/g, " ").trim()
        : existing.label;
      if (!label) throw httpError(400, "กรุณาระบุชื่อรายการ");
      if (label.length > VAULT_LABEL_MAX_CHARS) {
        throw httpError(400, `ชื่อรายการยาวเกิน ${VAULT_LABEL_MAX_CHARS} ตัวอักษร`);
      }

      let payloadEnc = existing.payload_enc;
      let hint = existing.hint;
      if (!isEmptyPayloadPatch(patch.payload)) {
        const normalized = normalizeVaultPayload(kind, patch.payload);
        if (!normalized.ok) throw httpError(400, normalized.error);
        hint = computeVaultHint(kind, normalized.payload);
        payloadEnc = encryptSecret(JSON.stringify(normalized.payload), masterKey);
      } else if (kind !== existing.kind) {
        try {
          const decrypted = JSON.parse(decryptSecret(existing.payload_enc, masterKey));
          hint = computeVaultHint(kind, decrypted);
        } catch {
          hint = computeVaultHint(kind, {});
        }
      }

      const now = Date.now();
      updateVaultStmt.run(kind, label, hint, payloadEnc, now, uid, vid);
      return { item: rowToVaultMeta(getVaultStmt.get(uid, vid)) };
    },
    revealVaultItem(userId, itemId) {
      const uid = asUserId(userId);
      const vid = asRecordId(itemId, "vault");
      const row = getVaultStmt.get(uid, vid);
      if (!row) throw httpError(404, "ไม่พบรายการในห้องนิรภัย");
      let payload;
      try {
        payload = JSON.parse(decryptSecret(row.payload_enc, masterKey));
      } catch {
        throw httpError(500, "ไม่สามารถถอดรหัสข้อมูลในห้องนิรภัยได้");
      }
      return { item: { ...rowToVaultMeta(row), payload } };
    },
    deleteVaultItem(userId, itemId) {
      const uid = asUserId(userId);
      const vid = asRecordId(itemId, "vault");
      const info = deleteVaultStmt.run(uid, vid);
      return { deleted: info.changes > 0 };
    },

    // ---------- Background jobs ----------
    listJobs(userId) {
      return listJobsStmt.all(asUserId(userId)).map(rowToJob);
    },
    getJob(userId, jobId) {
      return rowToJob(getJobStmt.get(asUserId(userId), asRecordId(jobId, "job")));
    },
    countActiveJobs(userId) {
      return Number(countActiveJobsStmt.get(asUserId(userId))?.count || 0);
    },
    createJob(userId, input = {}, { now = Date.now() } = {}) {
      const uid = asUserId(userId);
      if (Number(countActiveJobsStmt.get(uid)?.count || 0) >= MAX_ACTIVE_JOBS) {
        throw httpError(429, `มีงานเบื้องหลังที่กำลังทำงานครบ ${MAX_ACTIVE_JOBS} งานแล้ว กรุณารอให้งานเสร็จหรือยกเลิกก่อน`);
      }
      const id = randomUUID();
      insertJobStmt.run(uid, id, String(input.title), String(input.prompt), input.sessionId ?? null, now, now);
      pruneJobsStmt.run(uid, uid, MAX_JOBS_PER_USER);
      return rowToJob(getJobStmt.get(uid, id));
    },
    markJobRunning(userId, jobId, startedAt = Date.now()) {
      const info = markJobRunningStmt.run(startedAt, startedAt, asUserId(userId), asRecordId(jobId, "job"));
      return info.changes > 0;
    },
    // Only active jobs can be finished: a canceled job is never overwritten.
    finishJob(userId, jobId, {
      status, resultText = "", errorText = "", sessionId = null, finishedAt = Date.now(),
    } = {}) {
      if (!["done", "error", "canceled"].includes(status)) throw new Error("สถานะงานไม่ถูกต้อง");
      const info = finishJobStmt.run(
        status, String(resultText), String(errorText), sessionId, finishedAt, finishedAt,
        asUserId(userId), asRecordId(jobId, "job"),
      );
      return info.changes > 0;
    },
    deleteJob(userId, jobId) {
      const uid = asUserId(userId);
      const jid = asRecordId(jobId, "job");
      const row = getJobStmt.get(uid, jid);
      if (!row) return { deleted: false };
      if (ACTIVE_JOB_STATUSES.includes(row.status)) {
        throw httpError(409, "งานนี้ยังทำงานอยู่ กรุณายกเลิกก่อนลบ");
      }
      return { deleted: deleteJobStmt.run(uid, jid).changes > 0 };
    },
    // Called once at startup: jobs cannot survive a process restart.
    failInterruptedJobs(now = Date.now()) {
      return failInterruptedJobsStmt.run("งานถูกขัดจังหวะเพราะเซิร์ฟเวอร์รีสตาร์ท กรุณาส่งงานใหม่อีกครั้ง", now, now).changes;
    },

    // ---------- Connector Hub ----------
    connectorPresets() {
      return CONNECTOR_PRESETS;
    },
    listConnectors(userId) {
      return listConnectorsStmt.all(asUserId(userId)).map(rowToConnector);
    },
    getConnector(userId, connectorId) {
      return rowToConnector(getConnectorStmt.get(asUserId(userId), asRecordId(connectorId, "connector")));
    },
    // Internal use only (sending a confirmed draft). Never exposed over the API.
    getConnectorWithSecret(userId, connectorId) {
      const row = getConnectorStmt.get(asUserId(userId), asRecordId(connectorId, "connector"));
      if (!row) return null;
      let secret;
      try { secret = decryptSecret(row.secret_enc, masterKey); }
      catch { throw httpError(500, "ไม่สามารถถอดรหัสข้อมูลของตัวเชื่อมต่อได้"); }
      return { connector: rowToConnector(row), secret };
    },
    createConnector(userId, input = {}) {
      const uid = asUserId(userId);
      if (Number(countConnectorsStmt.get(uid)?.count || 0) >= MAX_CONNECTORS_PER_USER) {
        throw httpError(400, `สร้างตัวเชื่อมต่อได้สูงสุด ${MAX_CONNECTORS_PER_USER} รายการ`);
      }
      const norm = normalizeConnectorCreate(input);
      const id = randomUUID();
      const now = Date.now();
      insertConnectorStmt.run(
        uid, id, norm.type, norm.name, JSON.stringify(norm.config), norm.hint,
        encryptSecret(norm.secret, masterKey), 1, now, now,
      );
      return { connector: rowToConnector(getConnectorStmt.get(uid, id)) };
    },
    updateConnector(userId, connectorId, patch = {}) {
      const uid = asUserId(userId);
      const cid = asRecordId(connectorId, "connector");
      const existing = getConnectorStmt.get(uid, cid);
      if (!existing) throw httpError(404, "ไม่พบตัวเชื่อมต่อ");
      const norm = normalizeConnectorPatch(rowToConnector(existing), patch);
      updateConnectorStmt.run(
        norm.name ?? existing.name,
        norm.config !== undefined ? JSON.stringify(norm.config) : existing.config_json,
        norm.hint ?? existing.hint,
        norm.secret !== undefined ? encryptSecret(norm.secret, masterKey) : existing.secret_enc,
        norm.enabled !== undefined ? (norm.enabled ? 1 : 0) : existing.enabled,
        Date.now(), uid, cid,
      );
      return { connector: rowToConnector(getConnectorStmt.get(uid, cid)) };
    },
    deleteConnector(userId, connectorId) {
      const uid = asUserId(userId);
      const cid = asRecordId(connectorId, "connector");
      const info = deleteConnectorStmt.run(uid, cid);
      if (info.changes > 0) {
        discardConnectorDraftsStmt.run("ตัวเชื่อมต่อถูกลบแล้ว ฉบับร่างนี้จึงถูกยกเลิก", Date.now(), uid, cid);
      }
      return { deleted: info.changes > 0 };
    },

    // ---------- Draft-and-Confirm cards ----------
    listDrafts(userId) {
      return listDraftsStmt.all(asUserId(userId)).map(rowToDraft);
    },
    getDraft(userId, draftId) {
      return rowToDraft(getDraftStmt.get(asUserId(userId), asRecordId(draftId, "draft")));
    },
    // Creates a PENDING draft only. Sending is a separate, explicit step.
    createDraft(userId, input = {}) {
      const uid = asUserId(userId);
      const connectorId = String(input.connectorId ?? input.connector_id ?? "").trim();
      const connectorRow = connectorId ? getConnectorStmt.get(uid, asRecordId(connectorId, "connector")) : null;
      if (!connectorRow) throw httpError(404, "ไม่พบตัวเชื่อมต่อที่เลือก");
      const connector = rowToConnector(connectorRow);
      if (!connector.enabled) throw httpError(409, "ตัวเชื่อมต่อนี้ถูกปิดใช้งานอยู่");
      const norm = normalizeDraftInput(connector, input);
      const id = randomUUID();
      const now = Date.now();
      insertDraftStmt.run(
        uid, id, connector.id, connector.name, connector.type, norm.action,
        norm.title, norm.recipient, norm.body, now, now,
      );
      pruneDraftsStmt.run(uid, uid, MAX_DRAFTS_PER_USER);
      return { draft: rowToDraft(getDraftStmt.get(uid, id)) };
    },
    finishDraft(userId, draftId, { status, resultText = "", errorText = "", now = Date.now() } = {}) {
      if (!["sent", "error", "discarded"].includes(status)) throw new Error("สถานะฉบับร่างไม่ถูกต้อง");
      const uid = asUserId(userId);
      const did = asRecordId(draftId, "draft");
      finishDraftStmt.run(status, String(resultText), String(errorText), now, uid, did);
      return rowToDraft(getDraftStmt.get(uid, did));
    },
    discardDraft(userId, draftId) {
      const uid = asUserId(userId);
      const did = asRecordId(draftId, "draft");
      const row = getDraftStmt.get(uid, did);
      if (!row) throw httpError(404, "ไม่พบฉบับร่าง");
      if (row.status !== "pending" && row.status !== "error") {
        throw httpError(409, row.status === "sent"
          ? "ฉบับร่างนี้ถูกส่งไปแล้ว ไม่สามารถยกเลิกได้"
          : "ฉบับร่างนี้ถูกยกเลิกไปแล้ว");
      }
      finishDraftStmt.run("discarded", "", "", Date.now(), uid, did);
      return { draft: rowToDraft(getDraftStmt.get(uid, did)) };
    },


    // ---------- Per-User File Workspace (1-hour auto-TTL) ----------
    purgeExpiredFiles(at = now()) {
      const info = purgeExpiredFilesStmt.run(Number(at) || Date.now());
      return { purged: info.changes };
    },
    listFiles(userId, { now: at = now() } = {}) {
      const uid = asUserId(userId);
      const ts = Number(at) || Date.now();
      purgeUserExpiredFilesStmt.run(uid, ts);
      return listFilesStmt.all(uid, ts).map(rowToFileMeta);
    },
    saveFile(userId, input = {}, { now: at = now() } = {}) {
      const uid = asUserId(userId);
      const ts = Number(at) || Date.now();
      purgeUserExpiredFilesStmt.run(uid, ts);
      const name = sanitizeFileName(input?.name);
      const isBase64 = input?.encoding === "base64" || input?.base64 === true;
      let buf;
      if (Buffer.isBuffer(input?.content)) {
        buf = input.content;
      } else if (isBase64) {
        buf = Buffer.from(String(input?.content ?? ""), "base64");
      } else {
        buf = Buffer.from(String(input?.content ?? ""), "utf8");
      }
      if (buf.length > MAX_FILE_BYTES) {
        throw httpError(413, "ไฟล์มีขนาดเกิน 2 MB ไม่สามารถบันทึกได้");
      }
      const existing = getFileByNameStmt.get(uid, name);
      const existingBytes = Number(existing?.size_bytes || 0);
      const totalBytes = Number(sumUserFileBytesStmt.get(uid, ts)?.total || 0);
      if (totalBytes - existingBytes + buf.length > MAX_USER_FILES_BYTES) {
        throw httpError(413, "พื้นที่เก็บไฟล์ของท่านเต็มขีดจำกัด 25 MB แล้ว กรุณาลบไฟล์เก่าก่อน");
      }
      const mimeType = inferMimeType(name, input?.mime_type ?? input?.mimeType);
      const id = existing?.id || randomUUID();
      const createdAt = existing?.created_at || ts;
      const expiresAt = ts + fileTtlMs;
      const isBinary = isBase64 || Buffer.isBuffer(input?.content) ? 1 : 0;
      upsertFileStmt.run(id, uid, name, mimeType, buf.length, isBinary, buf, createdAt, ts, expiresAt);
      return rowToFileMeta(getFileByIdStmt.get(uid, id));
    },
    getFile(userId, fileId, { now: at = now() } = {}) {
      const uid = asUserId(userId);
      const fid = asRecordId(fileId, "file");
      const ts = Number(at) || Date.now();
      const row = getFileByIdStmt.get(uid, fid);
      if (!row) return null;
      if (Number(row.expires_at) <= ts) {
        deleteFileStmt.run(uid, fid);
        return null;
      }
      const meta = rowToFileMeta(row);
      const buf = Buffer.isBuffer(row.content) ? row.content : Buffer.from(row.content || "");
      const isBin = Boolean(row.is_binary);
      return {
        ...meta,
        base64: isBin,
        content: isBin ? buf.toString("base64") : buf.toString("utf8"),
      };
    },
    getFileRaw(userId, fileId, { now: at = now() } = {}) {
      const uid = asUserId(userId);
      const fid = asRecordId(fileId, "file");
      const ts = Number(at) || Date.now();
      const row = getFileByIdStmt.get(uid, fid);
      if (!row) return null;
      if (Number(row.expires_at) <= ts) {
        deleteFileStmt.run(uid, fid);
        return { expired: true };
      }
      const buf = Buffer.isBuffer(row.content) ? row.content : Buffer.from(row.content || "");
      return { ...rowToFileMeta(row), buffer: buf };
    },
    deleteFile(userId, fileId, { now: at = now() } = {}) {
      const uid = asUserId(userId);
      const fid = asRecordId(fileId, "file");
      const ts = Number(at) || Date.now();
      const row = getFileByIdStmt.get(uid, fid);
      if (!row) return { deleted: false };
      deleteFileStmt.run(uid, fid);
      if (Number(row.expires_at) <= ts) return { deleted: false, expired: true };
      return { deleted: true };
    },

    // ---------- Per-User Hosted Web Artifacts (3-day auto-TTL) ----------
    purgeExpiredArtifacts(at = now()) {
      const info = purgeExpiredArtifactsStmt.run(Number(at) || Date.now());
      return { purged: info.changes };
    },
    listArtifacts(userId, { now: at = now() } = {}) {
      const uid = asUserId(userId);
      const ts = Number(at) || Date.now();
      purgeUserExpiredArtifactsStmt.run(uid, ts);
      return listArtifactsStmt.all(uid, ts).map(rowToArtifactMeta);
    },
    createArtifact(userId, input = {}, { now: at = now() } = {}) {
      const uid = asUserId(userId);
      const ts = Number(at) || Date.now();
      purgeUserExpiredArtifactsStmt.run(uid, ts);
      const title = normalizeArtifactTitle(input?.title);
      const { html, sizeBytes } = validateArtifactHtml(input?.html ?? input?.html_content);
      const activeCount = Number(countUserArtifactsStmt.get(uid, ts)?.c || 0);
      if (activeCount >= MAX_ARTIFACTS_PER_USER) {
        throw httpError(409, `ท่านมีตัวอย่างเว็บครบขีดจำกัด ${MAX_ARTIFACTS_PER_USER} รายการแล้ว กรุณาลบรายการเก่าก่อน`);
      }
      const id = randomBytes(12).toString("base64url");
      const expiresAt = ts + artifactTtlMs;
      insertArtifactStmt.run(id, uid, title, html, sizeBytes, ts, ts, expiresAt);
      return rowToArtifactMeta({
        id, title, size_bytes: sizeBytes, created_at: ts, updated_at: ts, expires_at: expiresAt,
      });
    },
    deleteArtifact(userId, artifactId) {
      const uid = asUserId(userId);
      const aid = asRecordId(artifactId, "artifact");
      const info = deleteUserArtifactStmt.run(uid, aid);
      return { deleted: info.changes > 0 };
    },
    getPublicArtifact(artifactId, { now: at = now() } = {}) {
      const id = String(artifactId || "").trim();
      if (!/^[A-Za-z0-9_-]{8,64}$/.test(id)) return null;
      const ts = Number(at) || Date.now();
      const row = getArtifactByIdPublicStmt.get(id);
      if (!row) return null;
      if (Number(row.expires_at) <= ts) {
        deleteArtifactByIdPublicStmt.run(id);
        return null;
      }
      return {
        id: row.id,
        title: row.title,
        html_content: row.html_content,
        size_bytes: Number(row.size_bytes) || 0,
        created_at: Number(row.created_at) || 0,
        expires_at: Number(row.expires_at) || 0,
      };
    },

    // ---------- Per-User Notifications ----------
    createNotification(userId, { category = "system", title, body = "", refId = null, createdAt = Date.now() } = {}) {
      const uid = asUserId(userId);
      const cleanTitle = String(title || "การแจ้งเตือน").replace(/\s+/g, " ").trim().slice(0, 140);
      const cleanBody = String(body || "").replace(/\r\n?/g, "\n").trim().slice(0, 500);
      const cleanCat = String(category || "system").trim().slice(0, 40) || "system";
      const id = randomUUID();
      const ts = Number.isFinite(Number(createdAt)) ? Number(createdAt) : Date.now();
      insertNotifStmt.run(id, uid, cleanCat, cleanTitle, cleanBody, refId ? String(refId) : null, ts);
      pruneNotifsStmt.run(uid, uid, MAX_NOTIFICATIONS_PER_USER);
      return {
        id,
        user_id: uid,
        category: cleanCat,
        title: cleanTitle,
        body: cleanBody,
        ref_id: refId ? String(refId) : null,
        read_at: null,
        created_at: ts,
      };
    },
    countUnreadNotifications(userId) {
      return Number(countUnreadNotifsStmt.get(asUserId(userId))?.c || 0);
    },
    listNotifications(userId, { unreadOnly = false, limit = 50 } = {}) {
      const uid = asUserId(userId);
      const lim = Math.min(MAX_NOTIFICATIONS_PER_USER, Math.max(1, Math.floor(Number(limit) || 50)));
      const rows = unreadOnly ? listNotifsUnreadStmt.all(uid, lim) : listNotifsAllStmt.all(uid, lim);
      return {
        notifications: rows.map(rowToNotification),
        unread_count: Number(countUnreadNotifsStmt.get(uid)?.c || 0),
      };
    },
    markNotificationsRead(userId, { id = null, all = false, now = Date.now() } = {}) {
      const uid = asUserId(userId);
      const ts = Number.isFinite(Number(now)) ? Number(now) : Date.now();
      if (all) {
        markAllNotifsReadStmt.run(ts, uid);
      } else if (id) {
        markOneNotifReadStmt.run(ts, uid, asRecordId(id, "notification"));
      }
      return { ok: true, unread_count: Number(countUnreadNotifsStmt.get(uid)?.c || 0) };
    },
    deleteNotification(userId, notifId) {
      const uid = asUserId(userId);
      const nid = asRecordId(notifId, "notification");
      const info = deleteNotifStmt.run(uid, nid);
      return {
        deleted: info.changes > 0,
        unread_count: Number(countUnreadNotifsStmt.get(uid)?.c || 0),
      };
    },

    // ---------- Mobile app one-time codes and bearer tokens ----------
    saveMobileAuthCode({
      codeHash, userId, email = "", displayName = "", codeChallenge, redirectUri, state = "",
      gatewaySession = "", expiresAt,
    }) {
      const enc = gatewaySession ? encryptSecret(String(gatewaySession), masterKey) : null;
      db.prepare(`INSERT INTO mobile_auth_codes (
        code_hash, user_id, email, display_name, code_challenge, redirect_uri, state,
        gateway_session_enc, expires_at, used_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`).run(
        String(codeHash), asUserId(userId), String(email || ""), String(displayName || ""),
        String(codeChallenge), String(redirectUri), String(state || ""), enc, Number(expiresAt),
      );
    },
    consumeMobileAuthCode(codeHash, { now: at = now() } = {}) {
      const hash = String(codeHash || "");
      const row = db.prepare("SELECT * FROM mobile_auth_codes WHERE code_hash = ?").get(hash);
      if (!row) return null;
      if (row.used_at != null) return null;
      if (Number(row.expires_at) <= Number(at)) return null;
      const info = db.prepare(
        "UPDATE mobile_auth_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL",
      ).run(Number(at), hash);
      if (!info.changes) return null;
      let gatewaySession = "";
      if (row.gateway_session_enc) {
        try { gatewaySession = decryptSecret(row.gateway_session_enc, masterKey); }
        catch { gatewaySession = ""; }
      }
      return {
        userId: row.user_id,
        email: row.email || "",
        displayName: row.display_name || "",
        codeChallenge: row.code_challenge,
        redirectUri: row.redirect_uri,
        state: row.state || "",
        gatewaySession,
      };
    },
    saveMobileToken({
      tokenHash, tokenId, userId, email = "", displayName = "", gatewaySession = "",
      createdAt, expiresAt,
    }) {
      const enc = gatewaySession ? encryptSecret(String(gatewaySession), masterKey) : null;
      db.prepare(`INSERT INTO mobile_tokens (
        token_hash, token_id, user_id, email, display_name, gateway_session_enc,
        created_at, expires_at, revoked_at, last_used_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`).run(
        String(tokenHash), String(tokenId), asUserId(userId), String(email || ""),
        String(displayName || ""), enc, Number(createdAt), Number(expiresAt), Number(createdAt),
      );
    },
    getMobileTokenByHash(tokenHash, { now: at = now() } = {}) {
      const row = db.prepare("SELECT * FROM mobile_tokens WHERE token_hash = ?").get(String(tokenHash || ""));
      if (!row) return null;
      if (row.revoked_at != null) return null;
      if (Number(row.expires_at) <= Number(at)) return null;
      let gatewaySession = "";
      if (row.gateway_session_enc) {
        try { gatewaySession = decryptSecret(row.gateway_session_enc, masterKey); }
        catch { gatewaySession = ""; }
      }
      return {
        tokenId: row.token_id,
        userId: row.user_id,
        email: row.email || "",
        displayName: row.display_name || "",
        gatewaySession,
        createdAt: Number(row.created_at) || 0,
        expiresAt: Number(row.expires_at) || 0,
      };
    },
    touchMobileToken(tokenHash, { now: at = now() } = {}) {
      db.prepare("UPDATE mobile_tokens SET last_used_at = ? WHERE token_hash = ? AND revoked_at IS NULL")
        .run(Number(at), String(tokenHash || ""));
    },
    revokeMobileTokenByHash(tokenHash, { now: at = now() } = {}) {
      const info = db.prepare(
        "UPDATE mobile_tokens SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL",
      ).run(Number(at), String(tokenHash || ""));
      return { revoked: info.changes > 0 };
    },
    revokeMobileTokensForUser(userId, { now: at = now() } = {}) {
      const info = db.prepare(
        "UPDATE mobile_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL",
      ).run(Number(at), asUserId(userId));
      return { revoked: info.changes };
    },

    close() {
      try { db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); } catch { /* already closed */ }
      db.close();
    },
  };
}

export { SECRET_FIELDS };
