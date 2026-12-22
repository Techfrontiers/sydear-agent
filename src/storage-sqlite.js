// SQLite adapter for self-host (Node >= 22 node:sqlite). Not imported by browser.
import { DatabaseSync } from "node:sqlite";
import { COLLECTIONS, withInterface } from "./storage.js";

export function createSQLiteStorage(path = ":memory:") {
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS records (
      collection TEXT NOT NULL, owner TEXT NOT NULL, id TEXT NOT NULL,
      data TEXT NOT NULL, updated_at INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (collection, owner, id));
    CREATE INDEX IF NOT EXISTS records_owner ON records (collection, owner);`);
  const get = db.prepare("SELECT data FROM records WHERE collection=? AND owner=? AND id=?");
  const put = db.prepare(`INSERT INTO records (collection, owner, id, data, updated_at)
    VALUES (?, ?, ?, ?, ?) ON CONFLICT(collection, owner, id)
    DO UPDATE SET data=excluded.data, updated_at=excluded.updated_at`);
  const del = db.prepare("DELETE FROM records WHERE collection=? AND owner=? AND id=?");
  const listOwner = db.prepare("SELECT data FROM records WHERE collection=? AND owner=?");
  const listAll = db.prepare("SELECT data FROM records WHERE collection=?");
  let depth = 0;
  const backend = {
    async rawGet(c, o, id) {
      const row = get.get(c, o, id);
      return row ? JSON.parse(row.data) : null;
    },
    async rawPut(c, o, id, record) {
      put.run(c, o, id, JSON.stringify(record), record.updatedAt ?? 0);
    },
    async rawDelete(c, o, id) { return del.run(c, o, id).changes > 0; },
    async rawList(c, owner) {
      const rows = owner === null ? listAll.all(c) : listOwner.all(c, owner);
      return rows.map(r => JSON.parse(r.data));
    },
    async transaction(fn) {
      if (depth > 0) return fn();
      db.exec("BEGIN"); depth++;
      try { const out = await fn(); db.exec("COMMIT"); return out; }
      catch (err) { db.exec("ROLLBACK"); throw err; }
      finally { depth--; }
    },
    async close() { db.close(); },
  };
  void COLLECTIONS;
  return withInterface(backend);
}
