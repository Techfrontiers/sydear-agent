// Storage layer (Stage 2.1, hardened in Stage 2.4). One interface for
// browser (IndexedDB), self-host (SQLite) and tests (in-memory).
// Every record is scoped by owner; there is no cross-owner read path.
// Secrets must never enter storage: secret-looking fields are rejected.
//
// Transaction model (Stage 2.4):
// - Writes and transactions are serialized per store instance through a
//   FIFO queue, so a rollback can never erase another writer's commit.
// - Reads wait while a transaction is in flight on this instance, so
//   uncommitted data is never visible; reads otherwise run concurrently.
// - Backends provide real atomicity: SQLite BEGIN IMMEDIATE, IndexedDB
//   multi-store transaction, in-memory snapshot taken only after the
//   write queue is held (no other writer can commit in between).
// - Cross-tab/process safety comes from the backend itself (IndexedDB
//   transaction locks, SQLite database lock + busy_timeout).

export const COLLECTIONS = ["sessions", "turns", "memories", "meta"];
export const SCHEMA_VERSION = 2;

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

export function storageError(err) {
  const name = err?.name || "";
  const message = String(err?.message || err || "");
  if (name === "QuotaExceededError" || /quota/i.test(message))
    return new Error("พื้นที่เก็บข้อมูลในเบราว์เซอร์เต็ม ลบห้องสนทนาหรือความจำเก่าก่อนลองอีกครั้ง");
  if (/readonly|read-only|permission|EACCES/i.test(message))
    return new Error("เขียนที่เก็บข้อมูลไม่ได้ ตรวจสิทธิ์โฟลเดอร์หรือ volume ของฐานข้อมูล");
  return err instanceof Error ? err : new Error(message);
}

// Backend contract: rawGet/rawPut/rawDelete/rawList(collection, owner),
// plus beginTransaction() returning raw ops bound to one real backend
// transaction with commit()/rollback(). No fake atomicity fallback.
export function withInterface(backend) {
  let writeQueue = Promise.resolve();
  let txActive = null;
  const enqueueWrite = job => {
    const run = writeQueue.then(job, job);
    writeQueue = run.then(() => {}, () => {});
    return run;
  };
  const waitForTx = async () => { while (txActive) await txActive.catch(() => {}); };

  function makeStore(raw, { inTransaction = false } = {}) {
    const store = {
      persistent: Boolean(backend.persistent),
      kind: backend.kind || "unknown",
      async init() {
        if (inTransaction) return store;
        return enqueueWrite(async () => {
          try {
            const meta = await backend.rawGet("meta", "system", "schema");
            const from = meta?.version ?? 0;
            if (from > SCHEMA_VERSION) throw new Error("ข้อมูลรุ่นใหม่กว่าที่โปรแกรมรองรับ");
            if (from < SCHEMA_VERSION) {
              const migrate = async ops => {
                for (const collection of COLLECTIONS) {
                  if (collection === "meta") continue;
                  for (const record of await ops.rawList(collection, null))
                    await ops.rawPut(collection, record.owner, record.id,
                      migrateRecord(record, from));
                }
                await ops.rawPut("meta", "system", "schema", { version: SCHEMA_VERSION });
              };
              if (backend.beginTransaction) {
                const tx = await backend.beginTransaction();
                try { await migrate(tx); await tx.commit(); }
                catch (err) { await tx.rollback().catch(() => {}); throw err; }
              } else if (backend.transaction) {
                await backend.transaction(() => migrate(backend));
              } else await migrate(backend);
            }
            return store;
          } catch (err) { throw storageError(err); }
        });
      },
      async put(collection, owner, id, record) {
        const prepared = prepareRecord(collection, owner, id, record);
        const write = async () => {
          try { await raw.rawPut(collection, owner, id, prepared); }
          catch (err) { throw storageError(err); }
          return structuredClone(prepared);
        };
        return inTransaction ? write() : enqueueWrite(write);
      },
      async get(collection, owner, id) {
        validateScope(collection, owner, id);
        if (!inTransaction) await waitForTx();
        const record = await raw.rawGet(collection, owner, id);
        return record && record.owner === owner ? structuredClone(record) : null;
      },
      async list(collection, owner) {
        validateScope(collection, owner);
        if (!inTransaction) await waitForTx();
        const rows = await raw.rawList(collection, owner);
        return rows.filter(r => r.owner === owner).map(r => structuredClone(r));
      },
      async delete(collection, owner, id) {
        validateScope(collection, owner, id);
        const write = async () => {
          try { return await raw.rawDelete(collection, owner, id); }
          catch (err) { throw storageError(err); }
        };
        return inTransaction ? write() : enqueueWrite(write);
      },
      async transaction(fn) {
        if (inTransaction) return fn(store);
        return enqueueWrite(async () => {
          let settle;
          txActive = new Promise(resolve => { settle = resolve; });
          try {
            if (backend.beginTransaction) {
              const tx = await backend.beginTransaction();
              try {
                const out = await fn(makeStore(tx, { inTransaction: true }));
                await tx.commit();
                return out;
              } catch (err) {
                await tx.rollback().catch(() => {});
                throw storageError(err);
              }
            }
            if (backend.transaction)
              return await backend.transaction(() =>
                fn(makeStore(backend, { inTransaction: true })));
            throw new Error("ที่เก็บข้อมูลนี้ไม่รองรับ transaction จริง");
          } finally {
            txActive = null;
            settle();
          }
        });
      },
      async close() { await backend.close?.(); },
    };
    return store;
  }
  return makeStore(backend);
}

export function createMemoryStorage(seed = {}) {
  const data = new Map();
  const key = (c, o, id) => [c, o, id].join("\0");
  for (const [collection, rows] of Object.entries(seed))
    for (const record of rows) data.set(key(collection, record.owner, record.id), structuredClone(record));
  const backend = {
    kind: "memory",
    persistent: false,
    async rawGet(c, o, id) { return data.get(key(c, o, id)) ?? null; },
    async rawPut(c, o, id, record) { data.set(key(c, o, id), structuredClone(record)); },
    async rawDelete(c, o, id) { return data.delete(key(c, o, id)); },
    async rawList(c, owner) {
      return [...data.entries()]
        .filter(([k]) => k.startsWith(c + "\0") && (owner === null || k.startsWith(c + "\0" + owner + "\0")))
        .map(([, v]) => structuredClone(v));
    },
    // Snapshot rollback is safe only because withInterface holds the
    // write queue for the whole transaction.
    async beginTransaction() {
      const snapshot = new Map([...data].map(([k, v]) => [k, structuredClone(v)]));
      return {
        rawGet: backend.rawGet, rawPut: backend.rawPut,
        rawDelete: backend.rawDelete, rawList: backend.rawList,
        async commit() {},
        async rollback() {
          data.clear();
          for (const [k, v] of snapshot) data.set(k, v);
        },
      };
    },
  };
  return withInterface(backend);
}
