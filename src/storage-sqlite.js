// SQLite adapter for self-host (Node >= 22 node:sqlite). Not imported by browser.
import { DatabaseSync } from "node:sqlite";
import { withInterface } from "./storage.js";

export function createSQLiteStorage(path = ":memory:") {
  const db = new DatabaseSync(path);
  // busy_timeout lets a second process/tab-equivalent wait for the write
  // lock instead of failing or interleaving; WAL keeps readers concurrent.
  db.exec(`PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    PRAGMA synchronous = FULL;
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
  const backend = {
    kind: "sqlite",
    persistent: path !== ":memory:",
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
    // BEGIN IMMEDIATE takes the reserved lock up front: other writers
    // (including other processes) wait on busy_timeout, so this
    // transaction's rollback can only undo its own writes. The interface
    // write queue additionally serializes writers on this connection.
    async beginTransaction() {
      db.exec("BEGIN IMMEDIATE");
      let done = false;
      return {
        rawGet: backend.rawGet, rawPut: backend.rawPut,
        rawDelete: backend.rawDelete, rawList: backend.rawList,
        async commit() { if (!done) { done = true; db.exec("COMMIT"); } },
        async rollback() { if (!done) { done = true; db.exec("ROLLBACK"); } },
      };
    },
    async close() { db.close(); },
  };
  return withInterface(backend);
}
