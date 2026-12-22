// Storage layer (Stage 2.1). One interface for browser (IndexedDB),
// self-host (SQLite, src/storage-sqlite.js) and tests (in-memory).
// Every record is scoped by owner; there is no cross-owner read path.
// Secrets must never enter storage: secret-looking fields are rejected.

export const COLLECTIONS = ["sessions", "turns", "memories", "meta"];
export const SCHEMA_VERSION = 2;

// v1: records as stored. v2: every record carries updatedAt (ms epoch).
export const MIGRATIONS = [
  { to: 1, migrate: record => record },
  { to: 2, migrate: record => ({ updatedAt: 0, ...record }) },
];

const SECRET_FIELD = /^(api_?key|access_?token|refresh_?token|password|secret|authorization)$/i;

export function assertNoSecrets(value, path = "") {
  if (!value || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value)) {
    if (SECRET_FIELD.test(key))
      throw new Error(`ห้ามเก็บข้อมูลลับลงที่เก็บข้อมูล (${path}${key})`);
    assertNoSecrets(child, path + key + ".");
  }
}

export function validateScope(collection, owner, id) {
  if (!COLLECTIONS.includes(collection)) throw new Error("คอลเลกชันไม่ถูกต้อง: " + collection);
  if (typeof owner !== "string" || !owner) throw new Error("ต้องระบุเจ้าของข้อมูล");
  if (id !== undefined && (typeof id !== "string" || !id)) throw new Error("ต้องระบุรหัสข้อมูล");
}

export function prepareRecord(collection, owner, id, record, now = Date.now()) {
  validateScope(collection, owner, id);
  if (!record || typeof record !== "object" || Array.isArray(record))
    throw new Error("ข้อมูลต้องเป็นออบเจ็กต์");
  assertNoSecrets(record);
  return { ...structuredClone(record), id, owner, updatedAt: record.updatedAt ?? now };
}

export function migrateRecord(record, fromVersion) {
  let out = record;
  for (const step of MIGRATIONS)
    if (step.to > fromVersion) out = step.migrate(out);
  return out;
}

// Shared behaviour on top of a tiny backend: get/put/delete/listRaw by key.
// Backends implement rawGet/rawPut/rawDelete/rawList(collection, owner).
export function withInterface(backend) {
  const store = {
    async init() {
      const meta = await backend.rawGet("meta", "system", "schema");
      const from = meta?.version ?? 0;
      if (from > SCHEMA_VERSION) throw new Error("ข้อมูลรุ่นใหม่กว่าที่โปรแกรมรองรับ");
      if (from < SCHEMA_VERSION) {
        for (const collection of COLLECTIONS) {
          if (collection === "meta") continue;
          for (const record of await backend.rawList(collection, null))
            await backend.rawPut(collection, record.owner, record.id,
              migrateRecord(record, from));
        }
        await backend.rawPut("meta", "system", "schema", { version: SCHEMA_VERSION });
      }
      return store;
    },
    async put(collection, owner, id, record) {
      const prepared = prepareRecord(collection, owner, id, record);
      await backend.rawPut(collection, owner, id, prepared);
      return structuredClone(prepared);
    },
    async get(collection, owner, id) {
      validateScope(collection, owner, id);
      const record = await backend.rawGet(collection, owner, id);
      return record && record.owner === owner ? structuredClone(record) : null;
    },
    async list(collection, owner) {
      validateScope(collection, owner);
      const rows = await backend.rawList(collection, owner);
      return rows.filter(r => r.owner === owner).map(r => structuredClone(r));
    },
    async delete(collection, owner, id) {
      validateScope(collection, owner, id);
      return backend.rawDelete(collection, owner, id);
    },
    async transaction(fn) {
      if (backend.transaction) return backend.transaction(() => fn(store));
      return fn(store);
    },
    async close() { await backend.close?.(); },
  };
  return store;
}

export function createMemoryStorage(seed = {}) {
  const data = new Map(); // collection\0owner\0id -> record
  const key = (c, o, id) => [c, o, id].join("\0");
  for (const [collection, rows] of Object.entries(seed))
    for (const record of rows) data.set(key(collection, record.owner, record.id), structuredClone(record));
  const backend = {
    async rawGet(c, o, id) { return data.get(key(c, o, id)) ?? null; },
    async rawPut(c, o, id, record) { data.set(key(c, o, id), structuredClone(record)); },
    async rawDelete(c, o, id) { return data.delete(key(c, o, id)); },
    async rawList(c, owner) {
      return [...data.entries()]
        .filter(([k]) => k.startsWith(c + "\0") && (owner === null || k.startsWith(c + "\0" + owner + "\0")))
        .map(([, v]) => structuredClone(v));
    },
    async transaction(fn) {
      const snapshot = new Map([...data].map(([k, v]) => [k, structuredClone(v)]));
      try { return await fn(); }
      catch (err) { data.clear(); for (const [k, v] of snapshot) data.set(k, v); throw err; }
    },
  };
  return withInterface(backend);
}
