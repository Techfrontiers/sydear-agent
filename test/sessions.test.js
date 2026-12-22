import test from "node:test";
import assert from "node:assert/strict";
import { createMemoryStorage } from "../src/storage.js";
import { createSessionManager } from "../src/sessions.js";

test("sessions: create, append, dedupe, rename, search, delete, isolation", async () => {
  const store = await createMemoryStorage().init();
  const alice = createSessionManager(store, { owner: "alice", channel: "web" });
  const bob = createSessionManager(store, { owner: "bob", channel: "web" });
  const aliceTg = createSessionManager(store, { owner: "alice", channel: "telegram" });
  const s = await alice.create("รายงานเวลาไทย");
  await alice.appendTurn(s.id, "t1", [{ role: "user", content: "สวัสดี" },
    { role: "assistant", content: "สวัสดีครับ" }]);
  const dup = await alice.appendTurn(s.id, "t1", [{ role: "user", content: "ซ้ำ" }]);
  assert.equal(dup.duplicate, true);
  assert.equal((await alice.history(s.id)).length, 2);
  await alice.rename(s.id, "ชื่อใหม่");
  assert.equal((await alice.get(s.id)).title, "ชื่อใหม่");
  assert.equal((await alice.search("สวัสดี")).length, 1);
  assert.equal((await alice.search("ไม่มีคำนี้")).length, 0);
  // isolation: other owner and other channel see nothing
  assert.equal(await bob.get(s.id), null);
  assert.equal((await bob.list()).length, 0);
  assert.equal(await aliceTg.get(s.id), null);
  assert.deepEqual(await aliceTg.history(s.id), []);
  // restart recovery: new manager over same store
  const again = createSessionManager(store, { owner: "alice", channel: "web" });
  assert.equal((await again.history(s.id)).length, 2);
  assert.equal(await alice.remove(s.id), true);
  assert.deepEqual(await alice.history(s.id), []);
  assert.equal((await store.list("turns", "alice")).length, 0);
});

test("Telegram persistence opt-in: restart recovers history and offset, replay deduped", async () => {
  const { createBot } = await import("../channels/telegram.js");
  const env = { TELEGRAM_BOT_TOKEN: "mock", TELEGRAM_OWNER_ID: "123",
    SYDEAR_API_KEY: "mock", SYDEAR_PERSIST_HISTORY: "1" };
  const store = await createMemoryStorage().init();
  const contexts = [];
  const makePoll = updates => createBot(env, async (url, options) => {
    if (url.endsWith("/sendMessage")) return Response.json({ ok: true });
    return Response.json({ ok: true, result: updates });
  }, ({ messages }) => {
    contexts.push(messages.map(m => m.content));
    return { content: "ตอบแล้ว" };
  }, store);
  const msg = (update_id, text) => ({ update_id,
    message: { chat: { id: 123, type: "private" }, from: { id: 123 }, text } });
  await makePoll([msg(1, "คำถามแรก")])();
  // restart: new bot, same store; replay update 1 then ask follow-up
  await makePoll([msg(1, "คำถามแรก"), msg(2, "คำถามต่อ")])();
  const last = contexts.at(-1);
  assert.ok(last.includes("คำถามแรก"), "history recovered after restart");
  assert.equal(last.filter(c => c === "คำถามแรก").length, 1, "replay not duplicated in history");
  const saved = await store.get("meta", "telegram:123", "offset");
  assert.equal(saved.offset, 3);
});
