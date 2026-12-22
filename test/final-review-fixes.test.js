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

// P1-07: hidden preview is not consent. Background DOM updates
// (BroadcastChannel / storage event while settings are closed, the
// memory section is collapsed, or the tab is in the background) must
// not mark memory as user-reviewed.
import { createMemoryReviewState } from "../src/context.js";

test("P1-07 background preview update does not count as reviewed", async () => {
  const store = await createMemoryStorage().init();
  const mm = createMemoryManager(store, { owner: "alice" });
  const query = "ฉันชื่ออะไร เวลาไทย";
  const review = createMemoryReviewState();

  const empty = await buildContext({ memories: mm, query });
  review.noteLatest(empty); // rendered into hidden DOM
  review.markReviewed(empty); // user explicitly inspected empty state
  assert.equal(review.needsConfirmation(empty), false);

  // Tab B adds memory; tab A preview DOM syncs in the background.
  await mm.add("ฉันชื่อไซเดียร์ ใช้เวลาไทย", { confirmed: true });
  const synced = await buildContext({ memories: mm, query });
  review.noteLatest(synced); // BroadcastChannel/storage render only
  assert.equal(review.needsConfirmation(synced), true,
    "hidden synced preview is not user consent");
  assert.equal(review.isUnreviewed(synced), true);

  // Explicit inspection (opening the memory section / indicator)
  // is what marks the latest state reviewed.
  review.markReviewed();
  assert.equal(review.needsConfirmation(synced), false,
    "explicitly inspected state needs no redundant confirmation");

  // A further cross-tab edit is unreviewed again.
  const [row] = await mm.list();
  await mm.update(row.id, "ฉันชื่อไซเดียร์ ใช้เวลาไทยเสมอ");
  const edited = await buildContext({ memories: mm, query });
  review.noteLatest(edited);
  assert.equal(review.needsConfirmation(edited), true);

  // Deleting reviewed memory also requires confirmation before the
  // changed sent set goes out, and the deleted text is absent.
  review.markReviewed(edited);
  await mm.remove(row.id);
  const deleted = await buildContext({ memories: mm, query });
  review.noteLatest(deleted);
  assert.equal(review.needsConfirmation(deleted), true);
  assert.doesNotMatch(gatewayBody(deleted), /ไซเดียร์/);
});

test("P1-07 never-reviewed memory requires confirmation; empty does not", async () => {
  const store = await createMemoryStorage().init();
  const mm = createMemoryManager(store, { owner: "alice" });
  const review = createMemoryReviewState();
  const empty = await buildContext({ memories: mm, query: "สวัสดี" });
  review.noteLatest(empty);
  assert.equal(review.needsConfirmation(empty), false, "no memory, no prompt");
  await mm.add("เวลาไทย", { confirmed: true });
  const built = await buildContext({ memories: mm, query: "เวลาไทย" });
  review.noteLatest(built);
  assert.equal(review.needsConfirmation(built), true,
    "memory the user never inspected must be confirmed");
});

// P1-08: stale confirmation snapshot. Memory changing while the
// confirmation dialog is open must void that approval; the final
// outbound body is rebuilt from the latest state and re-confirmed
// when it would send anything the user has not approved.
import { resolveMemoryApproval } from "../src/context.js";

async function approvalSetup() {
  const store = await createMemoryStorage().init();
  const mm = createMemoryManager(store, { owner: "alice" });
  const row = await mm.add("ฉันชื่อไซเดียร์ ใช้เวลาไทย", { confirmed: true });
  const review = createMemoryReviewState();
  const query = "ฉันชื่ออะไร เวลาไทย";
  const build = () => buildContext({ memories: mm, query });
  return { mm, row, review, query, build };
}

for (const [label, mutate, absent] of [
  ["delete", async ({ mm, row }) => mm.remove(row.id), /ไซเดียร์/],
  ["disable", async ({ mm, row }) => mm.setEnabled(row.id, false), /ไซเดียร์/],
  ["edit", async ({ mm, row }) => mm.update(row.id, "ฉันชื่อใหม่ ใช้เวลาไทย"), /ไซเดียร์/],
  ["add", async ({ mm }) => mm.add("เวลาไทยเป็นโซนหลัก", { confirmed: true }), null],
]) {
  test(`P1-08 ${label} while confirmation open voids stale approval`, async () => {
    const ctx = await approvalSetup();
    const prompts = [];
    let first = true;
    const result = await resolveMemoryApproval({
      review: ctx.review, build: ctx.build, query: ctx.query,
      confirm: async built => {
        prompts.push(built.previewText);
        if (first) { first = false; await mutate(ctx); }
        return true;
      },
    });
    assert.equal(result.approved, true);
    assert.equal(prompts.length, 2,
      "changed revision requires a fresh confirmation");
    const body = gatewayBody(result.built);
    if (absent) assert.doesNotMatch(body, absent,
      "stale snapshot memory not in final outbound body");
    if (label === "edit") assert.match(body, /ชื่อใหม่/);
    if (label === "add") assert.match(body, /โซนหลัก/);
    assert.equal(ctx.review.needsConfirmation(result.built), false,
      "final approved state becomes reviewed");
  });
}

test("P1-08 scope change during confirmation rebuilds and re-asks", async () => {
  const store = await createMemoryStorage().init();
  const mm = createMemoryManager(store, { owner: "alice" });
  await mm.add("งานเวลาไทย", { confirmed: true, scope: "work" });
  await mm.add("ชื่อไซเดียร์ เวลาไทย", { confirmed: true });
  const review = createMemoryReviewState();
  let scopes = ["personal"];
  let prompts = 0;
  const result = await resolveMemoryApproval({
    review, query: "เวลาไทย",
    build: () => buildContext({ memories: mm, query: "เวลาไทย", scopes }),
    confirm: async () => { prompts++; scopes = ["personal", "work"]; return true; },
  });
  assert.equal(result.approved, true);
  assert.equal(prompts, 2, "scope-widened sent set needs fresh approval");
  assert.match(gatewayBody(result.built), /งานเวลาไทย/);
});

test("P1-08 multiple consecutive revisions eventually settle, no infinite loop", async () => {
  const ctx = await approvalSetup();
  let prompts = 0;
  const result = await resolveMemoryApproval({
    review: ctx.review, build: ctx.build, query: ctx.query,
    confirm: async () => {
      prompts++;
      if (prompts <= 3)
        await ctx.mm.add(`เวลาไทยรอบ ${prompts}`, { confirmed: true });
      return true;
    },
  });
  assert.equal(result.approved, true);
  assert.equal(prompts, 4);
  assert.match(gatewayBody(result.built), /รอบ 3/);
});

test("P1-08 endless changes stop at cap and send nothing", async () => {
  const ctx = await approvalSetup();
  let prompts = 0;
  const result = await resolveMemoryApproval({
    review: ctx.review, build: ctx.build, query: ctx.query, maxRounds: 3,
    confirm: async () => {
      prompts++;
      await ctx.mm.add(`เวลาไทยไม่หยุด ${prompts}`, { confirmed: true });
      return true;
    },
  });
  assert.equal(result.approved, false, "cap prevents infinite confirmation loop");
  assert.equal(prompts, 3);
});

test("P1-08 user cancellation during revalidation sends nothing", async () => {
  const ctx = await approvalSetup();
  let prompts = 0;
  const result = await resolveMemoryApproval({
    review: ctx.review, build: ctx.build, query: ctx.query,
    confirm: async () => {
      prompts++;
      if (prompts === 1) await ctx.mm.remove(ctx.row.id);
      return prompts === 1; // approve stale, reject rebuilt
    },
  });
  assert.equal(result.approved, false);
  assert.equal(prompts, 2);
  assert.doesNotMatch(gatewayBody(result.built), /ไซเดียร์/);
});

test("P1-08 unchanged reviewed state sends without any prompt", async () => {
  const ctx = await approvalSetup();
  ctx.review.markReviewed(await ctx.build(), ctx.query);
  let prompts = 0;
  const result = await resolveMemoryApproval({
    review: ctx.review, build: ctx.build, query: ctx.query,
    confirm: async () => { prompts++; return true; },
  });
  assert.equal(result.approved, true);
  assert.equal(prompts, 0, "no redundant confirmation");
});
