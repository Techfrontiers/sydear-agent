import test from "node:test";
import assert from "node:assert/strict";
import { createMemoryStorage } from "../src/storage.js";
import { createMemoryManager, memoryCandidate } from "../src/memory.js";

test("memory: confirm gate, CRUD, toggle, scope, relevance, isolation, migration", async () => {
  const store = await createMemoryStorage().init();
  const alice = createMemoryManager(store, { owner: "alice" });
  const bob = createMemoryManager(store, { owner: "bob" });
  await assert.rejects(alice.add("ไม่ยืนยัน"), /ยืนยัน/);
  const m = await alice.add("ฉันชื่อไซเดียร์ และใช้เวลาไทยในการทำรายงาน", { confirmed: true });
  await alice.add("ชอบกาแฟไม่ใส่น้ำตาล", { confirmed: true, scope: "preference" });
  assert.equal((await alice.list()).length, 2);
  assert.equal((await bob.list()).length, 0);
  const ctx = await alice.contextFor("ฉันชื่ออะไร และใช้เวลาโซนไหน");
  assert.match(ctx.text, /ไซเดียร์/);
  assert.doesNotMatch(ctx.text, /กาแฟ/);
  await alice.setEnabled(m.id, false);
  assert.doesNotMatch((await alice.contextFor("ฉันชื่ออะไร")).text, /ไซเดียร์/);
  await alice.setEnabled(m.id, true);
  await alice.update(m.id, "ฉันชื่อไซเดียร์ ใช้เขตเวลา Asia/Bangkok");
  assert.match((await alice.contextFor("เวลาโซนไหน")).text, /Asia\/Bangkok/);
  assert.equal((await alice.search("กาแฟ")).length, 1);
  await alice.remove(m.id);
  assert.doesNotMatch((await alice.contextFor("ฉันชื่ออะไร")).text, /ไซเดียร์/);
  const migrated = await alice.migrateLegacy("บรรทัดหนึ่ง\n\nบรรทัดสอง", { confirmed: true });
  assert.equal(migrated.length, 2);
  await assert.rejects(alice.migrateLegacy("x"), /ยืนยัน/);
  assert.equal(memoryCandidate("จำไว้ว่าฉันชื่อไซเดียร์"), "ฉันชื่อไซเดียร์");
  assert.equal(memoryCandidate("สวัสดี"), null);
  await assert.rejects(alice.add("x", { confirmed: true, scope: "s" }).then(() =>
    store.put("memories", "alice", "bad", { apiKey: "secret" })), /ข้อมูลลับ/);
});
