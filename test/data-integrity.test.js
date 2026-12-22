import test from "node:test";
import assert from "node:assert/strict";
import { createMemoryStorage, withInterface } from "../src/storage.js";
import { createSQLiteStorage } from "../src/storage-sqlite.js";
import { createSessionManager } from "../src/sessions.js";
import { createMemoryManager } from "../src/memory.js";
import { buildContext } from "../src/context.js";
import { createBot } from "../channels/telegram.js";

const tick = () => new Promise(r => setTimeout(r, 10));

// P1-01: before fix, B's committed write vanished when A's tx rolled back
// (memory snapshot restore / SQLite rollback over interleaved writes).
for (const [label, make] of [["memory", createMemoryStorage], ["sqlite", createSQLiteStorage]]) {
  test(`P1-01 transaction isolation (${label}): rollback never erases other owner`, async () => {
    const store = await make().init();
    let release;
    const gate = new Promise(r => { release = r; });
    const txA = store.transaction(async tx => {
      await tx.put("memories", "alice", "m1", { text: "ของอลิซ" });
      await gate;
      throw new Error("rollback A");
    }).catch(e => e.message);
    await tick();
    const writeB = store.put("memories", "bob", "m1", { text: "ของบ๊อบ" });
    const readDuring = store.get("memories", "alice", "m1");
    release();
    assert.equal(await txA, "rollback A");
    await writeB;
    assert.equal((await store.get("memories", "bob", "m1")).text, "ของบ๊อบ",
      "B commit survives A rollback");
    assert.equal(await store.get("memories", "alice", "m1"), null, "A rolled back");
    assert.equal(await readDuring, null, "uncommitted data never visible");
    await store.close();
  });

  test(`P1-01 concurrent transactions multi-owner (${label})`, async () => {
    const store = await make().init();
    const jobs = [];
    for (let i = 0; i < 20; i++) {
      jobs.push(store.transaction(async tx => {
        await tx.put("memories", "owner-" + (i % 4), "m" + i, { text: "v" + i });
        if (i % 5 === 4) throw new Error("fail " + i);
      }).catch(() => "rolled-back"));
      jobs.push(store.put("meta", "owner-" + (i % 4), "k" + i, { n: i }));
    }
    await Promise.all(jobs);
    for (let i = 0; i < 20; i++) {
      const row = await store.get("memories", "owner-" + (i % 4), "m" + i);
      if (i % 5 === 4) assert.equal(row, null, "rolled back " + i);
      else assert.equal(row.text, "v" + i, "committed " + i);
      assert.equal((await store.get("meta", "owner-" + (i % 4), "k" + i)).n, i);
    }
    await store.close();
  });
}

test("P1-01 backend without real transaction is refused, not faked", async () => {
  const data = new Map();
  const store = withInterface({
    kind: "fake", persistent: false,
    async rawGet() { return null; },
    async rawPut(c, o, id, r) { data.set(id, r); },
    async rawDelete() { return false; },
    async rawList() { return []; },
  });
  await assert.rejects(store.transaction(async () => {}), /ไม่รองรับ transaction จริง/);
});

// P2-01: before fix concurrent appends produced seq [0,0], turnCount 1,
// and duplicate turn IDs both reported duplicate:false.
test("P2-01 concurrent appendTurn: 100 turns unique seq, exact turnCount", async () => {
  const store = await createMemoryStorage().init();
  const sm = createSessionManager(store, { owner: "alice", channel: "web" });
  const s = await sm.create();
  const results = await Promise.all(Array.from({ length: 100 }, (_, i) =>
    sm.appendTurn(s.id, "t" + i, [{ role: "user", content: "msg " + i }])));
  assert.equal(new Set(results.map(r => r.turn.seq)).size, 100);
  assert.deepEqual(results.map(r => r.turn.seq).sort((a, b) => a - b),
    Array.from({ length: 100 }, (_, i) => i));
  assert.equal((await sm.get(s.id)).turnCount, 100);
  assert.equal((await sm.history(s.id)).length, 100);
});

test("P2-01 duplicate turn ID submitted concurrently is idempotent", async () => {
  const store = await createSQLiteStorage().init();
  const sm = createSessionManager(store, { owner: "alice", channel: "web" });
  const s = await sm.create();
  const [a, b] = await Promise.all([
    sm.appendTurn(s.id, "same", [{ role: "user", content: "x" }]),
    sm.appendTurn(s.id, "same", [{ role: "user", content: "x" }]),
  ]);
  assert.deepEqual([a.duplicate, b.duplicate].sort(), [false, true]);
  assert.equal((await sm.get(s.id)).turnCount, 1);
  assert.equal((await store.list("turns", "alice")).length, 1);
  await store.close();
});

test("P2-01 session delete is atomic: no orphan turns", async () => {
  const store = await createMemoryStorage().init();
  const sm = createSessionManager(store, { owner: "alice", channel: "web" });
  const s = await sm.create();
  await sm.appendTurn(s.id, "t1", [{ role: "user", content: "x" }]);
  assert.equal(await sm.remove(s.id), true);
  assert.equal((await store.list("turns", "alice")).length, 0);
  assert.equal(await sm.get(s.id), null);
});

// P1-02: before fix, RAM fallback migration claimed success and the UI
// deleted the source; reload lost everything.
test("P1-02 volatile storage is flagged; migration reports non-persistent", async () => {
  const store = await createMemoryStorage().init();
  assert.equal(store.persistent, false);
  const mm = createMemoryManager(store, { owner: "alice" });
  const created = await mm.migrateLegacy("ชื่อไซเดียร์\nเวลาไทย", { confirmed: true });
  assert.equal(created.length, 2);
  assert.equal(created.verified, true);
  assert.equal(created.persistent, false, "caller must keep source on RAM fallback");
});

test("P1-02 migration retry creates no duplicates; partial failure rolls back", async () => {
  const store = await createSQLiteStorage().init();
  assert.equal(store.persistent, false, ":memory: sqlite is volatile");
  const mm = createMemoryManager(store, { owner: "alice" });
  await mm.migrateLegacy("หนึ่ง\nสอง", { confirmed: true });
  const retry = await mm.migrateLegacy("หนึ่ง\nสอง", { confirmed: true });
  // P1-06: migrateLegacy writes pending journal rows only; they
  // become usable memories at finalize, still without duplicates.
  assert.equal((await mm.list()).length, 0, "pending rows not usable yet");
  await mm.finalizeLegacy(retry);
  assert.equal((await mm.list()).length, 2, "retry is idempotent");
  await store.close();

  // Failure injection: second put throws -> whole migration rolls back.
  const inner = createMemoryStorage();
  await inner.init();
  let puts = 0;
  const flaky = {
    ...inner, persistent: true, kind: "flaky",
    transaction: fn => inner.transaction(async tx => fn({
      ...tx,
      put: async (...args) => {
        if (++puts === 2) throw new Error("quota exceeded");
        return tx.put(...args);
      },
    })),
  };
  const mm2 = createMemoryManager(flaky, { owner: "alice" });
  await assert.rejects(mm2.migrateLegacy("หนึ่ง\nสอง\nสาม", { confirmed: true }), /พื้นที่เก็บข้อมูล.*เต็ม/);
  assert.equal((await createMemoryManager(inner, { owner: "alice" }).list()).length, 0,
    "partial migration left nothing behind");
});

test("P1-02 quota error becomes actionable Thai", async () => {
  const store = withInterface({
    kind: "quota", persistent: true,
    async rawGet() { return null; },
    async rawPut() { const e = new Error("exceeded"); e.name = "QuotaExceededError"; throw e; },
    async rawDelete() { return false; },
    async rawList() { return []; },
    async beginTransaction() { throw new Error("unused"); },
  });
  await assert.rejects(store.put("memories", "alice", "m", { text: "x" }), /พื้นที่เก็บข้อมูล.*เต็ม/);
});

// P1-03: preview and gateway request share one builder; legacy memory
// and scope are handled identically in both.
test("P1-03 preview matches request body; legacy shown; scope enforced", async () => {
  const store = await createMemoryStorage().init();
  const mm = createMemoryManager(store, { owner: "alice" });
  await mm.add("ฉันชื่อไซเดียร์", { confirmed: true });
  await mm.add("งานลับของบริษัท", { confirmed: true, scope: "work" });
  const query = "ฉันชื่ออะไร งานลับคืออะไร";
  const built = await buildContext({
    memories: mm, query, legacyText: "ใช้เวลาไทย",
    baseSystem: "BASE", scopes: ["personal"],
  });
  assert.match(built.previewText, /ไซเดียร์/);
  assert.match(built.previewText, /ใช้เวลาไทย \(ความจำเดิม\)/);
  assert.doesNotMatch(built.previewText, /งานลับ/, "work scope not in personal preview");
  assert.doesNotMatch(built.system, /งานลับ/, "work scope not in request");
  assert.match(built.system, /ใช้เวลาไทย/);
  // Every preview line is present in the system prompt actually sent.
  for (const line of built.previewText.split("\n"))
    assert.ok(built.system.includes(line.replace(" (ความจำเดิม)", "").replace(/^- /, "")),
      "preview line sent: " + line);
  // Migrated legacy is not duplicated.
  await mm.migrateLegacy("ใช้เวลาไทย", { confirmed: true });
  const after = await buildContext({ memories: mm, query: "เวลาไทย", legacyText: "ใช้เวลาไทย" });
  assert.equal(after.system.split("ใช้เวลาไทย").length - 1, 1);
});

// P2-02 Telegram.
const tgEnv = { TELEGRAM_BOT_TOKEN: "t", TELEGRAM_OWNER_ID: "123",
  SYDEAR_API_KEY: "k", SYDEAR_PERSIST_HISTORY: "1" };
const tgMsg = (update_id, text) => ({ update_id,
  message: { chat: { id: 123, type: "private" }, from: { id: 123 }, text } });

test("P2-02 restart loads offset before first getUpdates (42, not 0)", async () => {
  const store = await createMemoryStorage().init();
  await store.put("meta", "telegram:123", "offset", { offset: 42 });
  const offsets = [];
  const poll = createBot(tgEnv, async (url, options) => {
    if (url.endsWith("/sendMessage")) return Response.json({ ok: true });
    offsets.push(JSON.parse(options.body).offset);
    return Response.json({ ok: true, result: [] });
  }, () => ({ content: "ok" }), store);
  await poll();
  assert.deepEqual(offsets, [42]);
});

test("P2-02 offset advances only after handling; replay and reset dedupe", async () => {
  const store = await createMemoryStorage().init();
  const sent = [];
  let chatCalls = 0;
  const makePoll = updates => createBot(tgEnv, async (url) => {
    if (url.endsWith("/sendMessage")) { sent.push(1); return Response.json({ ok: true }); }
    return Response.json({ ok: true, result: updates });
  }, () => { chatCalls++; return { content: "ตอบ" }; }, store);
  await makePoll([tgMsg(10, "/reset")])();
  // Restart + replay the same /reset: dedupe survives session reset.
  await makePoll([tgMsg(10, "/reset"), tgMsg(11, "คำถาม")])();
  assert.equal(chatCalls, 1, "only the new question reached the model");
  assert.equal((await store.get("meta", "telegram:123", "offset")).offset, 12);
});

test("P2-02 send failure: no auto-retry of unconfirmed side effect", async () => {
  const store = await createMemoryStorage().init();
  let sends = 0, chatCalls = 0;
  const makePoll = () => createBot(tgEnv, async (url) => {
    if (url.endsWith("/sendMessage")) {
      sends++;
      return new Response("no", { status: 500 });
    }
    return Response.json({ ok: true, result: [tgMsg(20, "คำถาม")] });
  }, () => { chatCalls++; return { content: "ตอบ" }; }, store);
  await assert.rejects(makePoll()(), /Telegram HTTP 500/);
  assert.equal(sends, 1);
  // Redelivery after restart: claim is unconfirmed, so neither the model
  // nor the send is retried automatically; offset then advances past it.
  await makePoll()();
  assert.equal(sends, 1, "send not retried");
  assert.equal(chatCalls, 1, "model not re-called");
  assert.equal((await store.get("meta", "telegram:123", "offset")).offset, 21);
});

test("P2-02 context cap applies after restart", async () => {
  const store = await createMemoryStorage().init();
  const sm = createSessionManager(store, { owner: "telegram:123", channel: "telegram" });
  const s = await sm.create("Telegram");
  for (let i = 0; i < 30; i++)
    await sm.appendTurn(s.id, "old-" + i, [
      { role: "user", content: "เก่า " + i }, { role: "assistant", content: "ตอบ " + i }]);
  let seen = 0;
  const poll = createBot(tgEnv, async (url) => {
    if (url.endsWith("/sendMessage")) return Response.json({ ok: true });
    return Response.json({ ok: true, result: [tgMsg(99, "ใหม่")] });
  }, ({ messages }) => { seen = messages.length; return { content: "ok" }; }, store);
  await poll();
  assert.ok(seen <= 42, "history trimmed to cap after restart, saw " + seen);
});
