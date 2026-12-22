// Encrypted per-user settings store for SYDEAR Agent Core Server.
// Secrets are AES-256-GCM at rest. Public APIs never return plaintext keys.

import { DatabaseSync } from "node:sqlite";
import {
  createCipheriv, createDecipheriv, createHash, randomBytes,
} from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { MODELS } from "./provider.js";
import {
  DEFAULT_LLM_TIMEOUT_MS, DEFAULT_TOOL_TIMEOUT_MS, DEFAULT_TURN_TIMEOUT_MS, boundTimeout,
} from "./timeouts.js";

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
};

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
  };
}

export function createCoreStore({
  dbPath = process.env.SYDEAR_CORE_DB_PATH || "./data/sydear-core.db",
  masterKey,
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
      sydear_api_key_enc TEXT,
      instabox_api_key_enc TEXT,
      telegram_bot_token_enc TEXT,
      updated_at INTEGER NOT NULL
    );`);

  const selectStmt = db.prepare("SELECT * FROM user_settings WHERE user_id = ?");
  const upsertStmt = db.prepare(`INSERT INTO user_settings (
      user_id, model, compute_provider, instabox_machine_id, instabox_machine_name,
      telegram_owner_id, telegram_enabled, llm_timeout_ms, tool_timeout_ms, turn_timeout_ms,
      sydear_api_key_enc, instabox_api_key_enc, telegram_bot_token_enc, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
      sydear_api_key_enc=excluded.sydear_api_key_enc,
      instabox_api_key_enc=excluded.instabox_api_key_enc,
      telegram_bot_token_enc=excluded.telegram_bot_token_enc,
      updated_at=excluded.updated_at`);
  const listTelegramStmt = db.prepare(
    "SELECT user_id FROM user_settings WHERE telegram_enabled = 1",
  );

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
      hasSydearKey: Boolean(priv.sydearApiKey),
      sydearKeyMask: maskSecret(priv.sydearApiKey),
      hasInstaboxKey: Boolean(priv.instaboxApiKey),
      instaboxKeyMask: maskSecret(priv.instaboxApiKey),
      hasTelegramToken: Boolean(priv.telegramBotToken),
      telegramTokenMask: maskSecret(priv.telegramBotToken),
    };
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
    listTelegramEnabledUserIds() {
      return listTelegramStmt.all().map(row => row.user_id);
    },
    close() {
      try { db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); } catch { /* already closed */ }
      db.close();
    },
  };
}

export { SECRET_FIELDS };
