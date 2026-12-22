import test from "node:test";
import assert from "node:assert/strict";
import { createMemoryStorage } from "../src/storage.js";
import { createSessionManager } from "../src/sessions.js";
import { createBot } from "../channels/telegram.js";

// Stage 2.4 review fixes (Mangkud): P1-04, P1-05, P2-03.
// Each test encodes the reproduced failure: it failed before the fix.

const tgEnv = { TELEGRAM_BOT_TOKEN: "t", TELEGRAM_OWNER_ID: "123",
  SYDEAR_API_KEY: "k", SYDEAR_PERSIST_HISTORY: "1" };
const tgMsg = (update_id, text) => ({ update_id,
  message: { chat: { id: 123, type: "private" }, from: { id: 123 }, text } });

// Wrap a store, failing chosen operations a set number of times.
function flakyStore(inner, rules) {
  const counts = new Map();
  const maybeFail = (op, collection) => {
    for (const rule of rules) {
      if (rule.op !== op || (rule.collection && rule.collection !== collection)) continue;
      const n = (counts.get(rule) || 0) + 1;
      counts.set(rule, n);
      if (n <= (rule.times ?? 1)) throw new Error("injected db failure " + op + " " + collection);
    }
  };
  return {
    persistent: inner.persistent, kind: inner.kind,
    init: () => inner.init(),
    get: async (c, o, id) => { maybeFail("get", c); return inner.get(c, o, id); },
    list: async (c, o) => { maybeFail("list", c); return inner.list(c, o); },
    put: async (c, o, id, r) => {
      for (const rule of rules)
        if (rule.op === "put" && rule.id === id) maybeFail("put", c);
      if (!rules.some(rule => rule.op === "put" && rule.id)) maybeFail("put", c);
      return inner.put(c, o, id, r);
    },
    delete: async (c, o, id) => { maybeFail("delete", c); return inner.delete(c, o, id); },
    transaction: async fn => { maybeFail("transaction"); return inner.transaction(fn); },
    close: () => inner.close(),
  };
}

async function seededTelegramStore() {
  const store = await createMemoryStorage().init();
  await store.put("meta", "telegram:123", "offset", { offset: 42 });
  const sm = createSessionManager(store, { owner: "telegram:123", channel: "telegram" });
  const s = await sm.create("Telegram");
  await sm.appendTurn(s.id, "old-1", [
    { role: "user", content: "คำถามเก่า" }, { role: "assistant", content: "คำตอบเก่า" }]);
  return { store, sessionId: s.id };
}

// P1-05: loaded=true was set before DB load finished; a first-load
// failure made the next poll use offset 0 and lose history.
for (const [label, rule] of [
  ["session list", { op: "list", collection: "sessions" }],
  ["history turns", { op: "list", collection: "turns" }],
  ["offset read", { op: "get", collection: "meta" }],
]) {
  test(`P1-05 telegram init failure (${label}): no poll, retry loads offset 42 + history`, async () => {
    const { store, sessionId } = await seededTelegramStore();
    const flaky = flakyStore(store, [rule]);
    const offsets = [], sent = [];
    let chatMessages = null;
    const poll = createBot(tgEnv, async (url, options) => {
      if (url.endsWith("/sendMessage")) { sent.push(JSON.parse(options.body).text); return Response.json({ ok: true }); }
      offsets.push(JSON.parse(options.body).offset);
      return Response.json({ ok: true, result: offsets.length === 1 ? [tgMsg(42, "คำถามใหม่")] : [] });
    }, ({ messages }) => { chatMessages = messages; return { content: "ตอบใหม่" }; }, flaky);

    await assert.rejects(poll(), /injected db failure/, "first poll fails during init");
    assert.deepEqual(offsets, [], "never polled before persistent state loaded");

    await poll(); // retry must reload everything, not reuse partial state
    assert.deepEqual(offsets, [42], "stored offset 42 is the first poll offset");
    assert.ok(chatMessages.some(m => m.content === "คำถามเก่า"), "history loaded on retry");
    assert.deepEqual(sent, ["ตอบใหม่"]);
    const sm = createSessionManager(store, { owner: "telegram:123", channel: "telegram" });
    const history = await sm.history(sessionId);
    assert.equal(history.filter(m => m.content === "คำถามเก่า").length, 1, "history not duplicated");
    assert.equal(history.filter(m => m.content === "คำถามใหม่").length, 1, "new turn saved once");
    assert.equal((await store.get("meta", "telegram:123", "offset")).offset, 43);
    assert.equal((await store.get("meta", "telegram:123", "processed-42")).status, "done");
  });
}

test("P1-05 concurrent polls share one initialization", async () => {
  const { store } = await seededTelegramStore();
  let sessionLists = 0;
  const counting = flakyStore(store, []);
  const origList = counting.list;
  counting.list = async (c, o) => {
    if (c === "sessions") { sessionLists++; await new Promise(r => setTimeout(r, 20)); }
    return origList(c, o);
  };
  const offsets = [];
  const poll = createBot(tgEnv, async (url, options) => {
    if (url.endsWith("/sendMessage")) return Response.json({ ok: true });
    offsets.push(JSON.parse(options.body).offset);
    return Response.json({ ok: true, result: [] });
  }, () => ({ content: "ok" }), counting);
  await Promise.all([poll(), poll()]);
  assert.equal(sessionLists, 1, "initialization ran once");
  assert.deepEqual(offsets, [42, 42]);
});

test("P1-05 history save failure: no send, no done, offset not advanced", async () => {
  const { store } = await seededTelegramStore();
  // Fail the appendTurn transaction (the claim transaction is first).
  let txCount = 0;
  const flaky = flakyStore(store, []);
  const origTx = flaky.transaction;
  flaky.transaction = async fn => {
    if (++txCount === 2) throw new Error("injected db failure transaction");
    return origTx(fn);
  };
  const sent = [];
  let polls = 0;
  const poll = createBot(tgEnv, async (url) => {
    if (url.endsWith("/sendMessage")) { sent.push(1); return Response.json({ ok: true }); }
    polls++;
    return Response.json({ ok: true, result: polls === 1 ? [tgMsg(42, "คำถาม")] : [tgMsg(42, "คำถาม")] });
  }, () => ({ content: "ตอบ" }), flaky);
  await assert.rejects(poll(), /injected db failure/);
  assert.equal(sent.length, 0, "answer not sent when history could not be saved");
  assert.equal((await store.get("meta", "telegram:123", "processed-42")).status, "processing",
    "never marked done when required save failed");
  assert.equal((await store.get("meta", "telegram:123", "offset")).offset, 42,
    "offset not advanced past unsaved update");
  // Replay: unconfirmed claim, no automatic retry of model/send.
  await poll();
  assert.equal(sent.length, 0);
  assert.equal((await store.get("meta", "telegram:123", "offset")).offset, 43);
});

test("P1-05 offset save failure does not advance in-memory offset", async () => {
  const { store } = await seededTelegramStore();
  const flaky = flakyStore(store, [{ op: "put", collection: "meta", id: "offset", times: 1 }]);
  const offsets = [];
  let polls = 0;
  const poll = createBot(tgEnv, async (url, options) => {
    if (url.endsWith("/sendMessage")) return Response.json({ ok: true });
    offsets.push(JSON.parse(options.body).offset);
    polls++;
    return Response.json({ ok: true, result: polls === 1 ? [tgMsg(42, "คำถาม")] : [] });
  }, () => ({ content: "ตอบ" }), flaky);
  await assert.rejects(poll(), /injected db failure/);
  assert.equal((await store.get("meta", "telegram:123", "processed-42")).status, "done");
  assert.equal((await store.get("meta", "telegram:123", "offset")).offset, 42);
  await poll();
  assert.deepEqual(offsets, [42, 42], "retry still starts from stored offset");
});
