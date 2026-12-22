import test from "node:test";
import assert from "node:assert/strict";
import { createMemoryStorage } from "../src/storage.js";
import { createMemoryManager } from "../src/memory.js";
import { migrateLegacyMemory, saveLegacyMemory } from "../src/legacy-migration.js";
import {
  buildContext, createMemoryReviewState, needsMemoryConfirmation,
  previewSnapshot, resolveMemoryApproval,
} from "../src/context.js";

// Stage 2.4 Final Verification (Mangkud HOLD): P1-06 finalize race,
// P1-07/P1-08 approval integrity. Each test reproduced a failure on
// the reviewed commit before its fix.

const LEGACY_KEY = "sydear-agent.memory";
function fakeLocalStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: k => data.get(k) ?? null,
    setItem: (k, v) => data.set(k, String(v)),
    removeItem: k => data.delete(k),
  };
}
async function persistentSetup(owner = "web-user") {
  const inner = await createMemoryStorage().init();
  const store = { ...inner, persistent: true };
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

// P1-06: during finalizeLegacy, another tab builds context and sends
// BEFORE the final source check. The just-activated copy must not be
// readable/sendable until verification completes; if the source is
// then deleted, the sent body must not contain the deleted memory.
test("P1-06 finalize window: other tab cannot send copy before verification", async () => {
  const { memories } = await persistentSetup();
  const storage = fakeLocalStorage({ [LEGACY_KEY]: "ฉันชื่อไซเดียร์ ใช้เวลาไทย" });
  const realFinalize = memories.finalizeLegacy.bind(memories);
  let sentDuringFinalize = null;
  memories.finalizeLegacy = async created => {
    // Tab B sends while tab A is inside finalize, then deletes source.
    const built = await buildContext({
      memories, query: "ฉันชื่ออะไร เวลาไทย",
      legacyText: storage.getItem(LEGACY_KEY) || "",
    });
    sentDuringFinalize = gatewayBody(built);
    storage.removeItem(LEGACY_KEY);
    return realFinalize(created);
  };
  const result = await migrateLegacyMemory(
    { memories, storage, key: LEGACY_KEY, lock: mutexLock() });
  assert.doesNotMatch(sentDuringFinalize, /ไซเดียร์/,
    "copy not sendable before final source verification completes");
  void result;
});

// P1-06 crash after source removal, before activation: journal
// recovery must finalize exactly once, pending never in context.
test("P1-06 crash before activation recovers from journal, no loss/duplicates", async () => {
  const { memories } = await persistentSetup();
  const storage = fakeLocalStorage({ [LEGACY_KEY]: "หนึ่งเวลาไทย\nสองเวลาไทย" });
  const realFinalize = memories.finalizeLegacy.bind(memories);
  let crashed = false;
  memories.finalizeLegacy = async created => {
    if (!crashed) { crashed = true; throw new Error("crash"); }
    return realFinalize(created);
  };
  await assert.rejects(migrateLegacyMemory(
    { memories, storage, key: LEGACY_KEY, lock: mutexLock() }), /crash/);
  const during = await buildContext({
    memories, query: "หนึ่ง สอง เวลาไทย",
    legacyText: storage.getItem(LEGACY_KEY) || "" });
  assert.equal((await memories.list()).length, 0,
    "pending copies not active after crash");
  void during;
  memories.finalizeLegacy = realFinalize;
  const retry = await migrateLegacyMemory(
    { memories, storage, key: LEGACY_KEY, lock: mutexLock() });
  assert.equal(retry.status, "migrated");
  assert.equal((await memories.list()).length, 2, "recovery finalizes once");
  assert.equal(storage.getItem(LEGACY_KEY), null);
  const built = await buildContext({ memories, query: "หนึ่ง เวลาไทย", legacyText: "" });
  assert.match(gatewayBody(built), /หนึ่งเวลาไทย/);
});

// P1-06: user deletes/edits legacy in another tab while migration is
// in flight (save path). Intent must win over the migrated copies.
test("P1-06 delete intent during migration removes migrated copies", async () => {
  const { memories } = await persistentSetup();
  const storage = fakeLocalStorage({ [LEGACY_KEY]: "ฉันชื่อไซเดียร์ ใช้เวลาไทย" });
  const lock = mutexLock();
  const realFinalize = memories.finalizeLegacy.bind(memories);
  let release;
  const gate = new Promise(r => { release = r; });
  memories.finalizeLegacy = async created => { await gate; return realFinalize(created); };
  const migrating = migrateLegacyMemory(
    { memories, storage, key: LEGACY_KEY, lock });
  // Tab B user clears legacy and saves while migration holds the lock.
  const deleting = saveLegacyMemory({
    memories, storage, key: LEGACY_KEY, value: "",
    intentSource: "ฉันชื่อไซเดียร์ ใช้เวลาไทย", lock,
  });
  release();
  await migrating;
  await deleting;
  assert.equal((await memories.list()).length, 0,
    "delete intent supersedes copies migrated while waiting");
  const built = await buildContext({
    memories, query: "ฉันชื่ออะไร เวลาไทย", legacyText: "" });
  assert.doesNotMatch(gatewayBody(built), /ไซเดียร์/);
});

test("P1-06 edit intent during migration supersedes migrated copies", async () => {
  const { memories } = await persistentSetup();
  const storage = fakeLocalStorage({ [LEGACY_KEY]: "ชื่อเก่า เวลาไทย" });
  const lock = mutexLock();
  const realFinalize = memories.finalizeLegacy.bind(memories);
  let release;
  const gate = new Promise(r => { release = r; });
  memories.finalizeLegacy = async created => { await gate; return realFinalize(created); };
  const migrating = migrateLegacyMemory(
    { memories, storage, key: LEGACY_KEY, lock });
  const editing = saveLegacyMemory({
    memories, storage, key: LEGACY_KEY, value: "ชื่อใหม่ เวลาไทย",
    intentSource: "ชื่อเก่า เวลาไทย", lock,
  });
  release();
  await migrating;
  await editing;
  assert.equal(storage.getItem(LEGACY_KEY), "ชื่อใหม่ เวลาไทย");
  const built = await buildContext({
    memories, query: "ชื่อ เวลาไทย",
    legacyText: storage.getItem(LEGACY_KEY) });
  assert.match(gatewayBody(built), /ชื่อใหม่/);
  assert.doesNotMatch(gatewayBody(built), /ชื่อเก่า/,
    "superseded migrated copy not sent");
});

// P1-07: query/scope change selecting memory the user never reviewed
// must require confirmation even when underlying state is unchanged.
test("P1-07 query change selecting unseen memory requires confirmation", async () => {
  const store = await createMemoryStorage().init();
  const mm = createMemoryManager(store, { owner: "alice" });
  await mm.add("ฉันชื่อไซเดียร์", { confirmed: true });
  const review = createMemoryReviewState();
  const seen = await buildContext({ memories: mm, query: "สวัสดี" });
  review.markReviewed(seen, "สวัสดี"); // preview showed no memory
  const built = await buildContext({ memories: mm, query: "ฉันชื่ออะไร" });
  assert.match(built.memoryText, /ไซเดียร์/);
  assert.equal(review.needsConfirmation(built, "ฉันชื่ออะไร"), true,
    "unseen sent set cannot ride on approval for a different query");
});

test("P1-07 scope change selecting unseen memory requires confirmation", async () => {
  const store = await createMemoryStorage().init();
  const mm = createMemoryManager(store, { owner: "alice" });
  await mm.add("งานเวลาไทย", { confirmed: true, scope: "work" });
  const review = createMemoryReviewState();
  const seen = await buildContext({
    memories: mm, query: "เวลาไทย", scopes: ["personal"] });
  review.markReviewed(seen, "เวลาไทย");
  const built = await buildContext({
    memories: mm, query: "เวลาไทย", scopes: ["personal", "work"] });
  assert.equal(review.needsConfirmation(built, "เวลาไทย"), true);
});

// P1-08: approval binds to exact sent content, not a 32-bit hash.
// Identical revision hashes with different content must not approve.
test("P1-08 hash collision cannot approve different sent content", async () => {
  const a = { memoryText: "\nความจำผู้ใช้: A", previewText: "- A",
    stateRevision: "deadbeef", sentRevision: "deadbeef" };
  const b = { memoryText: "\nความจำผู้ใช้: B", previewText: "- B",
    stateRevision: "deadbeef", sentRevision: "deadbeef" };
  const snap = previewSnapshot(a, "q");
  assert.equal(needsMemoryConfirmation(snap, b, "q"), true,
    "exact content comparison, not 32-bit revision hash");
});

// P1-08: change after revalidation but before gateway dispatch voids
// approval; dispatch happens only with the final verified content.
test("P1-08 dispatch bound to final verified content", async () => {
  const store = await createMemoryStorage().init();
  const mm = createMemoryManager(store, { owner: "alice" });
  const row = await mm.add("ฉันชื่อไซเดียร์ ใช้เวลาไทย", { confirmed: true });
  const review = createMemoryReviewState();
  const query = "ฉันชื่ออะไร เวลาไทย";
  let builds = 0;
  const dispatched = [];
  const result = await resolveMemoryApproval({
    review, query,
    build: async () => {
      builds++;
      // Memory deleted after the post-confirmation revalidation
      // build, i.e. in the window before gateway dispatch.
      if (builds === 3) await mm.remove(row.id);
      return buildContext({ memories: mm, query });
    },
    confirm: async () => true,
    dispatch: built => { dispatched.push(gatewayBody(built)); return "sent"; },
  });
  assert.equal(result.approved, true);
  assert.equal(dispatched.length, 1, "dispatched exactly once");
  assert.doesNotMatch(dispatched[0], /ไซเดียร์/,
    "deleted-after-revalidation memory not dispatched");
});

test("P1-08 reject dispatches nothing", async () => {
  const store = await createMemoryStorage().init();
  const mm = createMemoryManager(store, { owner: "alice" });
  await mm.add("ฉันชื่อไซเดียร์ ใช้เวลาไทย", { confirmed: true });
  const review = createMemoryReviewState();
  let dispatched = 0;
  const result = await resolveMemoryApproval({
    review, query: "ฉันชื่ออะไร เวลาไทย",
    build: () => buildContext({ memories: mm, query: "ฉันชื่ออะไร เวลาไทย" }),
    confirm: async () => false,
    dispatch: () => { dispatched++; },
  });
  assert.equal(result.approved, false);
  assert.equal(dispatched, 0, "no gateway request on rejection");
});
