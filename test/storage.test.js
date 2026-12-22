import test from "node:test";
import assert from "node:assert/strict";
import { createMemoryStorage, SCHEMA_VERSION } from "../src/storage.js";
import { createSQLiteStorage } from "../src/storage-sqlite.js";

async function suite(make, label) {
  const store = await make().init();
  await store.put("sessions", "alice", "s1", { title: "ของอลิซ" });
  await store.put("sessions", "bob", "s1", { title: "ของบ๊อบ" });
  assert.equal((await store.get("sessions", "alice", "s1")).title, "ของอลิซ", label);
  assert.equal((await store.list("sessions", "alice")).length, 1, label + " isolation");
  assert.equal(await store.get("sessions", "alice", "nope"), null);
  await assert.rejects(store.put("sessions", "alice", "s2", { apiKey: "x" }), /ข้อมูลลับ/);
  await assert.rejects(store.put("sessions", "", "s2", {}), /เจ้าของ/);
  await assert.rejects(store.put("nope", "alice", "s2", {}), /คอลเลกชัน/);
  // transaction rollback
  await assert.rejects(store.transaction(async tx => {
    await tx.put("memories", "alice", "m1", { text: "ชั่วคราว" });
    throw new Error("boom");
  }), /boom/);
  assert.equal(await store.get("memories", "alice", "m1"), null, label + " rollback");
  assert.equal(await store.delete("sessions", "alice", "s1"), true);
  assert.equal((await store.get("sessions", "bob", "s1")).title, "ของบ๊อบ", label + " delete isolation");
  await store.close();
}

test("storage interface: in-memory adapter", () => suite(() => createMemoryStorage(), "memory"));
test("storage interface: SQLite adapter", () => suite(() => createSQLiteStorage(), "sqlite"));

test("migration v0/v1 data survives and gains updatedAt", async () => {
  const store = createMemoryStorage({
    sessions: [{ id: "old", owner: "alice", title: "เก่า" }],
  });
  await store.init();
  const row = await store.get("sessions", "alice", "old");
  assert.equal(row.title, "เก่า");
  assert.equal(row.updatedAt, 0);
  const again = createMemoryStorage({ sessions: [row] });
  await again.init(); // idempotent
  assert.equal((await again.get("sessions", "alice", "old")).title, "เก่า");
  assert.equal(SCHEMA_VERSION, 2);
});

test("SQLite persists across reopen (restart recovery)", async t => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const path = join(mkdtempSync(join(tmpdir(), "sydear-db-")), "agent.db");
  const first = await createSQLiteStorage(path).init();
  await first.put("memories", "alice", "m1", { text: "จำไว้" });
  await first.close();
  const second = await createSQLiteStorage(path).init();
  assert.equal((await second.get("memories", "alice", "m1")).text, "จำไว้");
  await second.close();
});
