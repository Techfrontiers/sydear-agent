import test from "node:test";
import assert from "node:assert/strict";
import { createMemoryStorage } from "../src/storage.js";
import { createMemoryManager } from "../src/memory.js";
import { migrateLegacyMemory } from "../src/legacy-migration.js";
import { buildContext } from "../src/context.js";

// Stage 2.4 final review fixes (Mangkud): P1-06, P1-07, P1-08.
// Tests encode reproduced failures; each failed before its fix.

const LEGACY_KEY = "sydear-agent.memory";
function fakeLocalStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: k => data.get(k) ?? null,
    setItem: (k, v) => data.set(k, String(v)),
    removeItem: k => data.delete(k),
  };
}
async function persistentSetup(owner = "web-user") {
  const inner = await createMemoryStorage().init();
  const store = { ...inner, persistent: true,
    get: inner.get, list: inner.list, put: inner.put,
    delete: inner.delete, transaction: inner.transaction, init: inner.init };
  return { store, memories: createMemoryManager(store, { owner }) };
}
function mutexLock() {
  let queue = Promise.resolve();
  return fn => {
    const run = queue.then(fn, fn);
    queue = run.then(() => {}, () => {});
    return run;
  };
}
const gatewayBody = built => JSON.stringify({
  messages: [{ role: "system", content: built.system }],
});

// P1-06: tab B deletes the legacy source during tab A migration. The
// migrated copy must not stay active or enter the gateway request.
test("P1-06 delete during migration: copy never reaches gateway body", async () => {
  const { memories } = await persistentSetup();
  const storage = fakeLocalStorage({ [LEGACY_KEY]: "ฉันชื่อไซเดียร์ ใช้เวลาไทย" });
  const realMigrate = memories.migrateLegacy.bind(memories);
  memories.migrateLegacy = async (text, opts) => {
    storage.removeItem(LEGACY_KEY); // tab B deletes mid-migration
    return realMigrate(text, opts);
  };
  const result = await migrateLegacyMemory(
    { memories, storage, key: LEGACY_KEY, lock: mutexLock() });
  assert.equal(result.status, "conflict");
  assert.equal(storage.getItem(LEGACY_KEY), null);
  assert.equal((await memories.list()).length, 0,
    "deleted memory not resurrected as an active record");
  const built = await buildContext({
    memories, query: "ฉันชื่ออะไร เวลาไทย", legacyText: "" });
  assert.doesNotMatch(gatewayBody(built), /ไซเดียร์/,
    "deleted memory absent from outbound request body");
});

test("P1-06 edit during migration: pending copy excluded, retry finalizes new text", async () => {
  const { memories } = await persistentSetup();
  const storage = fakeLocalStorage({ [LEGACY_KEY]: "ชื่อเก่า เวลาไทย" });
  const realMigrate = memories.migrateLegacy.bind(memories);
  memories.migrateLegacy = async (text, opts) => {
    storage.setItem(LEGACY_KEY, "ชื่อใหม่ เวลาไทย");
    return realMigrate(text, opts);
  };
  const result = await migrateLegacyMemory(
    { memories, storage, key: LEGACY_KEY, lock: mutexLock() });
  assert.equal(result.status, "conflict");
  assert.equal((await memories.list()).length, 0, "old pending copy not active");
  let built = await buildContext({
    memories, query: "ชื่อ เวลาไทย", legacyText: storage.getItem(LEGACY_KEY) });
  assert.doesNotMatch(gatewayBody(built), /ชื่อเก่า/, "stale copy not sent");
  assert.match(gatewayBody(built), /ชื่อใหม่/, "kept source still sent as legacy");

  memories.migrateLegacy = realMigrate;
  const retry = await migrateLegacyMemory(
    { memories, storage, key: LEGACY_KEY, lock: mutexLock() });
  assert.equal(retry.status, "migrated");
  assert.deepEqual((await memories.list()).map(m => m.text), ["ชื่อใหม่ เวลาไทย"]);
  built = await buildContext({ memories, query: "ชื่อ เวลาไทย", legacyText: "" });
  assert.match(gatewayBody(built), /ชื่อใหม่/);
  assert.doesNotMatch(gatewayBody(built), /ชื่อเก่า/);
});

test("P1-06 crash before finalization: pending excluded, retry finalizes once", async () => {
  const { store, memories } = await persistentSetup();
  const storage = fakeLocalStorage({ [LEGACY_KEY]: "หนึ่ง\nสอง" });
  // Crash window: pending records written, process died before finalize.
  const pending = await memories.migrateLegacy("หนึ่ง\nสอง", { confirmed: true });
  assert.equal(pending.length, 2);
  assert.equal((await memories.list()).length, 0,
    "pending migration records are not usable memories yet");
  const built = await buildContext({ memories, query: "หนึ่ง สอง", legacyText: "" });
  assert.doesNotMatch(gatewayBody(built), /หนึ่ง|สอง/,
    "pending migration never enters model context");
  // Raw rows exist (journal), scoped to the owner only.
  assert.equal((await store.list("memories", "web-user")).length, 2);
  assert.equal((await store.list("memories", "other-owner")).length, 0);

  const result = await migrateLegacyMemory(
    { memories, storage, key: LEGACY_KEY, lock: mutexLock() });
  assert.equal(result.status, "migrated");
  assert.equal((await memories.list()).length, 2, "retry finalizes, no duplicates");
  assert.equal(storage.getItem(LEGACY_KEY), null);
});

test("P1-06 crash then source deleted: orphan pending discarded on recovery", async () => {
  const { store, memories } = await persistentSetup();
  const storage = fakeLocalStorage({});
  await memories.migrateLegacy("ความจำที่ถูกลบ", { confirmed: true });
  // Source is gone (deleted in another tab after the crash). Recovery
  // through the migration entry point must drop the pending orphan.
  const result = await migrateLegacyMemory(
    { memories, storage, key: LEGACY_KEY, lock: mutexLock() });
  assert.equal(result.status, "empty");
  assert.equal((await store.list("memories", "web-user")).length, 0,
    "orphan pending copy removed, not left to resurrect");
  const built = await buildContext({ memories, query: "ความจำที่ถูกลบ", legacyText: "" });
  assert.doesNotMatch(gatewayBody(built), /ความจำที่ถูกลบ/);
});

test("P1-06 concurrent migration without Web Locks: no duplicates, one source delete", async () => {
  const { memories } = await persistentSetup();
  const storage = fakeLocalStorage({ [LEGACY_KEY]: "หนึ่ง\nสอง" });
  const noLock = fn => fn(); // browser without Web Locks
  const results = await Promise.all([
    migrateLegacyMemory({ memories, storage, key: LEGACY_KEY, lock: noLock }),
    migrateLegacyMemory({ memories, storage, key: LEGACY_KEY, lock: noLock }),
  ]);
  assert.ok(results.some(r => r.status === "migrated"));
  assert.equal((await memories.list()).length, 2, "exactly one active copy per line");
  assert.equal(storage.getItem(LEGACY_KEY), null);
});

test("P1-06 user-edited migrated record is never overwritten or deleted", async () => {
  const { memories } = await persistentSetup();
  const storage = fakeLocalStorage({ [LEGACY_KEY]: "ชื่อเดิม" });
  await migrateLegacyMemory({ memories, storage, key: LEGACY_KEY, lock: mutexLock() });
  const [row] = await memories.list();
  await memories.update(row.id, "ชื่อที่ผู้ใช้แก้แล้ว");
  storage.setItem(LEGACY_KEY, "ชื่อเดิม");
  const result = await migrateLegacyMemory(
    { memories, storage, key: LEGACY_KEY, lock: mutexLock() });
  assert.equal(result.status, "conflict");
  assert.equal((await memories.list())[0].text, "ชื่อที่ผู้ใช้แก้แล้ว");
  assert.equal(storage.getItem(LEGACY_KEY), "ชื่อเดิม", "source kept on conflict");
});
