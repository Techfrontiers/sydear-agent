// IndexedDB adapter for the browser. Same interface as memory/SQLite.
import { COLLECTIONS, withInterface } from "./storage.js";

export function createIndexedDBStorage({ indexedDB = globalThis.indexedDB, name = "sydear-agent" } = {}) {
  if (!indexedDB) throw new Error("เบราว์เซอร์นี้ไม่รองรับ IndexedDB");
  let dbPromise;
  const open = () => dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(name, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const collection of COLLECTIONS)
        if (!db.objectStoreNames.contains(collection))
          db.createObjectStore(collection, { keyPath: "key" })
            .createIndex("owner", "owner", { unique: false });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  const run = async (collection, mode, fn) => {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(collection, mode);
      const request = fn(tx.objectStore(collection));
      tx.oncomplete = () => resolve(request?.result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error("IndexedDB transaction aborted"));
    });
  };
  const key = (owner, id) => owner + "\0" + id;
  const backend = {
    async rawGet(c, o, id) {
      const row = await run(c, "readonly", s => s.get(key(o, id)));
      return row ? row.record : null;
    },
    async rawPut(c, o, id, record) {
      await run(c, "readwrite", s => s.put({ key: key(o, id), owner: o, record }));
    },
    async rawDelete(c, o, id) {
      const existed = await backend.rawGet(c, o, id);
      await run(c, "readwrite", s => s.delete(key(o, id)));
      return Boolean(existed);
    },
    async rawList(c, owner) {
      const rows = await run(c, "readonly", s => owner === null
        ? s.getAll() : s.index("owner").getAll(owner));
      return (rows || []).map(r => r.record);
    },
    // Cross-collection atomicity is provided by callers writing one record
    // per turn/memory; single-store writes are atomic in IndexedDB.
    async close() { (await open()).close(); dbPromise = undefined; },
  };
  return withInterface(backend);
}
