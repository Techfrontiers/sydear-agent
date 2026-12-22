// IndexedDB adapter for the browser. Same interface as memory/SQLite.
// Transactions span every collection in ONE native IndexedDB readwrite
// transaction, so multi-record writes are atomic across tabs too:
// other tabs' transactions on these stores serialize behind it.
import { COLLECTIONS, withInterface } from "./storage.js";

export function createIndexedDBStorage({ indexedDB = globalThis.indexedDB, name = "sydear-agent" } = {}) {
  if (!indexedDB) throw new Error("เบราว์เซอร์นี้ไม่รองรับ IndexedDB ข้อมูลจะอยู่แค่ในหน่วยความจำและหายเมื่อปิดหน้า");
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
    req.onblocked = () => reject(new Error(
      "IndexedDB ถูกแท็บอื่นล็อกอยู่ ปิดแท็บ SYDEAR Agent อื่นแล้วลองอีกครั้ง"));
  });
  const key = (owner, id) => owner + "\0" + id;
  const request = req => new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  // Single-store operation in its own transaction.
  const run = async (collection, mode, fn) => {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(collection, mode);
      const req = fn(tx.objectStore(collection));
      tx.oncomplete = () => resolve(req?.result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error("IndexedDB transaction ถูกยกเลิก"));
    });
  };
  const ops = storeFor => ({
    async rawGet(c, o, id) {
      const row = await request(storeFor(c).get(key(o, id)));
      return row ? row.record : null;
    },
    async rawPut(c, o, id, record) {
      await request(storeFor(c).put({ key: key(o, id), owner: o, record }));
    },
    async rawDelete(c, o, id) {
      const existed = await ops(storeFor).rawGet(c, o, id);
      await request(storeFor(c).delete(key(o, id)));
      return Boolean(existed);
    },
    async rawList(c, owner) {
      const store = storeFor(c);
      const rows = await request(owner === null
        ? store.getAll() : store.index("owner").getAll(owner));
      return (rows || []).map(r => r.record);
    },
  });
  const backend = {
    kind: "indexeddb",
    persistent: true,
    rawGet: (c, o, id) => run(c, "readonly", s => s.get(key(o, id)))
      .then(row => row ? row.record : null),
    rawPut: (c, o, id, record) =>
      run(c, "readwrite", s => s.put({ key: key(o, id), owner: o, record })).then(() => {}),
    async rawDelete(c, o, id) {
      const existed = await backend.rawGet(c, o, id);
      await run(c, "readwrite", s => s.delete(key(o, id)));
      return Boolean(existed);
    },
    rawList: (c, owner) => run(c, "readonly", s => owner === null
      ? s.getAll() : s.index("owner").getAll(owner))
      .then(rows => (rows || []).map(r => r.record)),
    async beginTransaction() {
      const db = await open();
      const tx = db.transaction(COLLECTIONS, "readwrite");
      const finished = new Promise((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error("IndexedDB transaction ถูกยกเลิก"));
      });
      finished.catch(() => {}); // handled by commit/rollback below
      let settled = false;
      return {
        ...ops(c => tx.objectStore(c)),
        async commit() {
          if (settled) return;
          settled = true;
          // Requests already issued keep the transaction alive until it
          // commits on its own; wait for the real completion event.
          await finished;
        },
        async rollback() {
          if (settled) return;
          settled = true;
          try { tx.abort(); } catch { /* already finished */ }
          await finished.catch(() => {});
        },
      };
    },
    async close() { (await open()).close(); dbPromise = undefined; },
  };
  return withInterface(backend);
}
