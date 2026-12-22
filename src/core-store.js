// Encrypted per-user settings, synced chat sessions, and memories store for SYDEAR Agent Core Server.
// Secrets are AES-256-GCM at rest. Public APIs never return plaintext keys.

import { DatabaseSync } from "node:sqlite";
import {
  createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID,
} from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { MODELS } from "./provider.js";
import {
  AUTO_MEMORY_MAX_CHARS, AUTO_MEMORY_MAX_ITEMS, looksLikeSecret, normalizeFact,
} from "./memory.js";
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
      ON user_memories(user_id, created_at ASC);`);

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

    close() {
      try { db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); } catch { /* already closed */ }
      db.close();
    },
  };
}

export { SECRET_FIELDS };
