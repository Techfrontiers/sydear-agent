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

// P1-04 cross-tab legacy migration.
import { createMemoryManager } from "../src/memory.js";
import { migrateLegacyMemory } from "../src/legacy-migration.js";

function fakeLocalStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: k => data.get(k) ?? null,
    setItem: (k, v) => data.set(k, String(v)),
    removeItem: k => data.delete(k),
  };
}
const LEGACY_KEY = "sydear-agent.memory";
async function persistentMemories() {
  const inner = await createMemoryStorage().init();
  const store = { ...inner, persistent: true,
    get: inner.get, list: inner.list, put: inner.put,
    delete: inner.delete, transaction: inner.transaction, init: inner.init };
  return createMemoryManager(store, { owner: "web-user" });
}
function mutexLock() {
  let queue = Promise.resolve();
  return fn => {
    const run = queue.then(fn, fn);
    queue = run.then(() => {}, () => {});
    return run;
  };
}

test("P1-04 tab B edits legacy during tab A migration: B data survives", async () => {
  const memories = await persistentMemories();
  const storage = fakeLocalStorage({ [LEGACY_KEY]: "ชื่อไซเดียร์" });
  const realMigrate = memories.migrateLegacy.bind(memories);
  memories.migrateLegacy = async (text, opts) => {
    storage.setItem(LEGACY_KEY, "ชื่อไซเดียร์\nข้อมูลใหม่จากแท็บ B");
    return realMigrate(text, opts);
  };
  const result = await migrateLegacyMemory(
    { memories, storage, key: LEGACY_KEY, lock: mutexLock() });
  assert.equal(result.status, "conflict");
  assert.equal(storage.getItem(LEGACY_KEY), "ชื่อไซเดียร์\nข้อมูลใหม่จากแท็บ B",
    "source with tab B edit is kept, not deleted");
  // Retry migrates the new line too, without duplicating the first.
  memories.migrateLegacy = realMigrate;
  const retry = await migrateLegacyMemory(
    { memories, storage, key: LEGACY_KEY, lock: mutexLock() });
  assert.equal(retry.status, "migrated");
  assert.equal(storage.getItem(LEGACY_KEY), null);
  assert.equal((await memories.list()).length, 2);
});

test("P1-04 tab B deletes legacy during migration: no resurrection, retry safe", async () => {
  const memories = await persistentMemories();
  const storage = fakeLocalStorage({ [LEGACY_KEY]: "เวลาไทย" });
  const realMigrate = memories.migrateLegacy.bind(memories);
  memories.migrateLegacy = async (text, opts) => {
    storage.removeItem(LEGACY_KEY);
    return realMigrate(text, opts);
  };
  const result = await migrateLegacyMemory(
    { memories, storage, key: LEGACY_KEY, lock: mutexLock() });
  assert.equal(result.status, "conflict");
  assert.equal(storage.getItem(LEGACY_KEY), null, "deleted source not recreated");
  // P1-06: assertion tightened — the migrated copy must not stay
  // active either (previously length 1 was the resurrection bug).
  assert.equal((await memories.list()).length, 0,
    "deleted memory not resurrected as active record");
});

test("P1-04 two tabs migrate concurrently: one wins, no duplicates", async () => {
  const memories = await persistentMemories();
  const storage = fakeLocalStorage({ [LEGACY_KEY]: "หนึ่ง\nสอง" });
  const lock = mutexLock();
  const [a, b] = await Promise.all([
    migrateLegacyMemory({ memories, storage, key: LEGACY_KEY, lock }),
    migrateLegacyMemory({ memories, storage, key: LEGACY_KEY, lock }),
  ]);
  assert.deepEqual([a.status, b.status].sort(), ["empty", "migrated"]);
  assert.equal((await memories.list()).length, 2);
  assert.equal(storage.getItem(LEGACY_KEY), null);
});

test("P1-04 migration failure then retry: source intact, no duplicates", async () => {
  const memories = await persistentMemories();
  const storage = fakeLocalStorage({ [LEGACY_KEY]: "หนึ่ง\nสอง" });
  const realMigrate = memories.migrateLegacy.bind(memories);
  let fail = true;
  memories.migrateLegacy = async (text, opts) => {
    if (fail) { fail = false; throw new Error("injected migration failure"); }
    return realMigrate(text, opts);
  };
  await assert.rejects(migrateLegacyMemory(
    { memories, storage, key: LEGACY_KEY, lock: mutexLock() }), /injected/);
  assert.equal(storage.getItem(LEGACY_KEY), "หนึ่ง\nสอง", "source kept after failure");
  const retry = await migrateLegacyMemory(
    { memories, storage, key: LEGACY_KEY, lock: mutexLock() });
  assert.equal(retry.status, "migrated");
  assert.equal((await memories.list()).length, 2);
});

test("P1-04 reload during migration (crash before source delete): retry idempotent", async () => {
  const memories = await persistentMemories();
  const storage = fakeLocalStorage({ [LEGACY_KEY]: "หนึ่ง\nสอง" });
  // Crash window: records written, source not yet deleted.
  await memories.migrateLegacy("หนึ่ง\nสอง", { confirmed: true });
  const result = await migrateLegacyMemory(
    { memories, storage, key: LEGACY_KEY, lock: mutexLock() });
  assert.equal(result.status, "migrated");
  assert.equal((await memories.list()).length, 2, "no duplicates after reload retry");
  assert.equal(storage.getItem(LEGACY_KEY), null);
});

test("P1-04 migration never overwrites a memory the user edited", async () => {
  const memories = await persistentMemories();
  const storage = fakeLocalStorage({ [LEGACY_KEY]: "ชื่อเดิม" });
  await migrateLegacyMemory({ memories, storage, key: LEGACY_KEY, lock: mutexLock() });
  const [row] = await memories.list();
  await memories.update(row.id, "ชื่อที่ผู้ใช้แก้แล้ว");
  storage.setItem(LEGACY_KEY, "ชื่อเดิม"); // legacy reappears (other tab / restore)
  const result = await migrateLegacyMemory(
    { memories, storage, key: LEGACY_KEY, lock: mutexLock() });
  assert.equal(result.status, "conflict");
  assert.equal((await memories.list())[0].text, "ชื่อที่ผู้ใช้แก้แล้ว", "edited memory kept");
  assert.equal(storage.getItem(LEGACY_KEY), "ชื่อเดิม", "source kept on conflict");
});

// P2-03 cross-tab preview mismatch.
import { buildContext, previewSnapshot, needsMemoryConfirmation } from "../src/context.js";

test("P2-03 context revision tracks add/edit/delete/disable/scope/legacy", async () => {
  const store = await createMemoryStorage().init();
  const mm = createMemoryManager(store, { owner: "alice" });
  const query = "ฉันชื่ออะไร เวลาไทย";
  const build = (legacyText = "") => buildContext({ memories: mm, query, legacyText });

  const empty = await build();
  const snapEmpty = previewSnapshot(empty, query);
  assert.equal(needsMemoryConfirmation(snapEmpty, await build(), query), false,
    "unchanged state needs no confirmation");

  const row = await mm.add("ฉันชื่อไซเดียร์ ใช้เวลาไทย", { confirmed: true });
  const afterAdd = await build();
  assert.notEqual(afterAdd.stateRevision, empty.stateRevision);
  assert.equal(needsMemoryConfirmation(snapEmpty, afterAdd, query), true,
    "tab B added memory tab A has not seen");

  const snapAdd = previewSnapshot(afterAdd, query);
  await mm.update(row.id, "ฉันชื่อไซเดียร์ ใช้เวลาไทยเสมอ");
  assert.equal(needsMemoryConfirmation(snapAdd, await build(), query), true, "edit unseen");

  const snapEdit = previewSnapshot(await build(), query);
  await mm.setEnabled(row.id, false);
  const afterDisable = await build();
  assert.equal(needsMemoryConfirmation(snapEdit, afterDisable, query), true, "disable unseen");
  assert.doesNotMatch(afterDisable.system, /ไซเดียร์/, "disabled memory not sent");

  await mm.setEnabled(row.id, true);
  const snapOn = previewSnapshot(await build(), query);
  await mm.remove(row.id);
  const afterDelete = await build();
  assert.equal(needsMemoryConfirmation(snapOn, afterDelete, query), true, "delete unseen");
  assert.doesNotMatch(afterDelete.system, /ไซเดียร์/, "deleted memory not sent");

  // Legacy text change (storage event path) and scope change.
  const snapLegacy = previewSnapshot(await build("เวลาไทย"), query);
  assert.equal(needsMemoryConfirmation(snapLegacy, await build("เวลาไทยและชื่อไซเดียร์"), query),
    true, "legacy change unseen");
  const work = await mm.add("งานเวลาไทย", { confirmed: true, scope: "work" });
  const personal = await buildContext({ memories: mm, query, scopes: ["personal"] });
  const workCtx = await buildContext({ memories: mm, query, scopes: ["work"] });
  assert.notEqual(personal.sentRevision, workCtx.sentRevision, "scope changes sent set");
  assert.doesNotMatch(personal.system, /งานเวลาไทย/);
  assert.match(workCtx.system, /งานเวลาไทย/);
  void work;
});

// Final Verification changed this expectation: the preview for
// "สวัสดี" showed no memory, so a new query selecting unseen memory
// must confirm even though underlying state is unchanged.
test("P2-03 typing a new query selecting unseen memory needs confirmation", async () => {
  const store = await createMemoryStorage().init();
  const mm = createMemoryManager(store, { owner: "alice" });
  await mm.add("ฉันชื่อไซเดียร์", { confirmed: true });
  const snap = previewSnapshot(
    await buildContext({ memories: mm, query: "สวัสดี" }), "สวัสดี");
  const built = await buildContext({ memories: mm, query: "ฉันชื่ออะไร" });
  assert.equal(needsMemoryConfirmation(snap, built, "ฉันชื่ออะไร"), true,
    "sent set differs from the reviewed preview, state unchanged or not");
  assert.equal(needsMemoryConfirmation(null, built, "ฉันชื่ออะไร"), true,
    "no preview ever shown: confirm before sending memory");
});
