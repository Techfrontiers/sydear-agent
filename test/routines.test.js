import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeNextRunAt, formatScheduleThai } from "../src/routines.js";
import { createCoreRuntime } from "../src/core-server.js";

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });
}

// ---------- Unit tests: computeNextRunAt ----------

test("computeNextRunAt: interval schedules and validation", () => {
  const base = Date.UTC(2026, 11, 23, 2, 0, 0); // 2026-12-23 09:00 Asia/Bangkok
  assert.equal(computeNextRunAt({ scheduleType: "interval", scheduleValue: "5m" }, base), base + 5 * 60_000);
  assert.equal(computeNextRunAt({ scheduleType: "interval", scheduleValue: "15m" }, base), base + 15 * 60_000);
  assert.equal(computeNextRunAt({ scheduleType: "interval", scheduleValue: "1h" }, base), base + 60 * 60_000);
  assert.equal(computeNextRunAt({ scheduleType: "interval", scheduleValue: "6h" }, base), base + 360 * 60_000);
  assert.equal(computeNextRunAt({ scheduleType: "interval", scheduleValue: "1d" }, base), base + 1440 * 60_000);

  // Reject < 5m and invalid inputs
  assert.throws(() => computeNextRunAt({ scheduleType: "interval", scheduleValue: "4m" }, base), /5 นาที/);
  assert.throws(() => computeNextRunAt({ scheduleType: "interval", scheduleValue: "0m" }, base), /5 นาที/);
  assert.throws(() => computeNextRunAt({ scheduleType: "interval", scheduleValue: "31d" }, base), /30 วัน/);
  assert.throws(() => computeNextRunAt({ scheduleType: "interval", scheduleValue: "abc" }, base));
  assert.throws(() => computeNextRunAt({ scheduleType: "interval", scheduleValue: "30s" }, base));
});

test("computeNextRunAt: daily schedule respects timezone and rollover", () => {
  // 2026-12-23 08:30 Asia/Bangkok = 2026-12-23 01:30 UTC
  const before = Date.UTC(2026, 11, 23, 1, 30, 0);
  const nextSameDay = computeNextRunAt(
    { scheduleType: "daily", scheduleValue: "09:00", timezone: "Asia/Bangkok" },
    before,
  );
  // Expect 2026-12-23 09:00 Asia/Bangkok = 2026-12-23 02:00 UTC
  assert.equal(nextSameDay, Date.UTC(2026, 11, 23, 2, 0, 0));

  // Exactly at 09:00 -> must roll over to tomorrow 09:00
  const atNine = Date.UTC(2026, 11, 23, 2, 0, 0);
  const nextTomorrow = computeNextRunAt(
    { scheduleType: "daily", scheduleValue: "09:00", timezone: "Asia/Bangkok" },
    atNine,
  );
  assert.equal(nextTomorrow, Date.UTC(2026, 11, 24, 2, 0, 0));

  // UTC timezone check
  const nextUtc = computeNextRunAt(
    { scheduleType: "daily", scheduleValue: "09:00", timezone: "UTC" },
    before,
  );
  assert.equal(nextUtc, Date.UTC(2026, 11, 23, 9, 0, 0));

  assert.throws(() => computeNextRunAt({ scheduleType: "daily", scheduleValue: "25:00" }, before));
  assert.throws(() => computeNextRunAt({ scheduleType: "daily", scheduleValue: "09:60" }, before));
  assert.throws(() => computeNextRunAt({ scheduleType: "daily", scheduleValue: "09:00", timezone: "Mars/Phobos" }, before));
});

test("computeNextRunAt: weekly schedule with names and numbers", () => {
  // 2026-12-23 is Wednesday. 09:00 Asia/Bangkok = 02:00 UTC.
  const wedBefore = Date.UTC(2026, 11, 23, 1, 0, 0); // Wed 08:00 BKK
  const wedMatch = computeNextRunAt(
    { scheduleType: "weekly", scheduleValue: "mon,wed,fri@09:00", timezone: "Asia/Bangkok" },
    wedBefore,
  );
  assert.equal(wedMatch, Date.UTC(2026, 11, 23, 2, 0, 0)); // Wed 09:00 BKK

  const wedAfter = Date.UTC(2026, 11, 23, 3, 0, 0); // Wed 10:00 BKK
  const friMatch = computeNextRunAt(
    { scheduleType: "weekly", scheduleValue: "1,3,5@09:00", timezone: "Asia/Bangkok" },
    wedAfter,
  );
  assert.equal(friMatch, Date.UTC(2026, 11, 25, 2, 0, 0)); // Fri 09:00 BKK

  const sunMatch = computeNextRunAt(
    { scheduleType: "weekly", scheduleValue: "7@20:30", timezone: "Asia/Bangkok" },
    wedAfter,
  );
  assert.equal(sunMatch, Date.UTC(2026, 11, 27, 13, 30, 0)); // Sun 20:30 BKK

  assert.throws(() => computeNextRunAt({ scheduleType: "weekly", scheduleValue: "funday@09:00" }, wedAfter));
  assert.throws(() => computeNextRunAt({ scheduleType: "weekly", scheduleValue: "mon" }, wedAfter));
});

test("computeNextRunAt: 5-field cron schedule and validation", () => {
  // 2026-12-23 Wed 08:10 BKK = 01:10 UTC
  const base = Date.UTC(2026, 11, 23, 1, 10, 0);
  // Every 15 minutes -> 08:15 BKK = 01:15 UTC
  assert.equal(
    computeNextRunAt({ scheduleType: "cron", scheduleValue: "*/15 * * * *", timezone: "Asia/Bangkok" }, base),
    Date.UTC(2026, 11, 23, 1, 15, 0),
  );
  // Weekdays at 09:00 BKK -> same Wed 09:00 BKK = 02:00 UTC
  assert.equal(
    computeNextRunAt({ scheduleType: "cron", scheduleValue: "0 9 * * 1-5", timezone: "Asia/Bangkok" }, base),
    Date.UTC(2026, 11, 23, 2, 0, 0),
  );
  // First of January 00:00 BKK = 2026-12-31 17:00 UTC
  assert.equal(
    computeNextRunAt({ scheduleType: "cron", scheduleValue: "0 0 1 jan *", timezone: "Asia/Bangkok" }, base),
    Date.UTC(2026, 11, 31, 17, 0, 0),
  );

  assert.throws(() => computeNextRunAt({ scheduleType: "cron", scheduleValue: "* * *" }, base));
  assert.throws(() => computeNextRunAt({ scheduleType: "cron", scheduleValue: "60 * * * *" }, base));
  assert.throws(() => computeNextRunAt({ scheduleType: "cron", scheduleValue: "0 0 31 2 *" }, base));
});

test("formatScheduleThai produces clear Thai descriptions", () => {
  assert.equal(formatScheduleThai({ scheduleType: "interval", scheduleValue: "15m" }), "ทุก 15 นาที");
  assert.equal(formatScheduleThai({ scheduleType: "interval", scheduleValue: "2h" }), "ทุก 2 ชั่วโมง");
  assert.equal(formatScheduleThai({ scheduleType: "daily", scheduleValue: "09:00" }), "ทุกวัน เวลา 09:00 น.");
  assert.equal(formatScheduleThai({ scheduleType: "weekly", scheduleValue: "mon,fri@08:30" }), "ทุกวันจันทร์, ศุกร์ เวลา 08:30 น.");
  assert.equal(formatScheduleThai({ scheduleType: "cron", scheduleValue: "0 9 * * 1-5" }), "Cron: 0 9 * * 1-5");
});

// ---------- Integration tests: Core API + Scheduler + Multi-tenant isolation ----------

test("Core routines API: CRUD, pause/resume, run-now, due tick, pruning, and delivery", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sydear-routines-"));
  let fakeNow = Date.UTC(2026, 11, 23, 2, 0, 0);
  const promptCalls = [];
  const telegramCalls = [];
  let telegramConnected = true;

  const runtime = await createCoreRuntime({
    env: { SYDEAR_CORE_AUTH_MODE: "local" },
    dbPath: join(dir, "core.db"),
    keyPath: join(dir, "master.key"),
    startRoutines: false,
    routineNow: () => fakeNow,
    routineRunPrompt: async ({ userId, routine, memories }) => {
      promptCalls.push({ userId, name: routine.name, prompt: routine.prompt, memoriesCount: memories.length });
      return { text: `ผลลัพธ์ของ ${routine.name} รอบที่ ${promptCalls.length}` };
    },
    routineDeliverTelegram: async ({ userId, routine, text }) => {
      if (!telegramConnected) return { delivered: false, reason: "บอท Telegram ยังไม่ได้เชื่อมต่อ" };
      telegramCalls.push({ userId, routineId: routine.id, text });
      return { delivered: true };
    },
  });

  const base = await listen(runtime.server);
  try {
    // Seed a user memory to verify it is passed to runPrompt
    runtime.store.createMemory("local-owner", { text: "ผู้ใช้ชอบสรุปแบบสั้น", source: "manual" });

    // 1. Create routine
    const createRes = await fetch(base + "/api/routines", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "สรุปงานประจำชั่วโมง",
        prompt: "สรุปความคืบหน้าให้หน่อย",
        scheduleType: "interval",
        scheduleValue: "1h",
        timezone: "Asia/Bangkok",
        deliverTo: "both",
      }),
    });
    assert.equal(createRes.status, 201);
    const { routine: created } = await createRes.json();
    assert.equal(created.name, "สรุปงานประจำชั่วโมง");
    assert.equal(created.enabled, true);
    assert.equal(created.nextRunAt, fakeNow + 3_600_000);

    // 2. List routines
    const listRes = await fetch(base + "/api/routines");
    assert.equal(listRes.status, 200);
    const { routines: listed } = await listRes.json();
    assert.equal(listed.length, 1);
    assert.equal(listed[0].id, created.id);

    // 3. Pause and resume
    const pauseRes = await fetch(base + `/api/routines/${created.id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(pauseRes.status, 200);
    const { routine: paused } = await pauseRes.json();
    assert.equal(paused.enabled, false);
    assert.equal(paused.nextRunAt, null);

    // Due tick must NOT execute paused routine
    fakeNow += 4_000_000;
    const skipped = await runtime.routines.tick();
    assert.equal(skipped.length, 0);

    // Resume -> nextRunAt recomputed from current fakeNow
    const resumeRes = await fetch(base + `/api/routines/${created.id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: true }),
    });
    const { routine: resumed } = await resumeRes.json();
    assert.equal(resumed.enabled, true);
    assert.equal(resumed.nextRunAt, fakeNow + 3_600_000);

    // 4. Manual run-now -> delivers to chat session AND Telegram
    const runRes = await fetch(base + `/api/routines/${created.id}/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(runRes.status, 200);
    const runData = await runRes.json();
    assert.equal(runData.run.status, "ok");
    assert.equal(runData.run.deliveredChat, true);
    assert.equal(runData.run.deliveredTelegram, true);
    assert.equal(promptCalls.length, 1);
    assert.equal(promptCalls[0].memoriesCount, 1);
    assert.equal(telegramCalls.length, 1);

    // Verify synced chat session created
    const session = runtime.store.getSession("local-owner", "routine-" + created.id);
    assert.ok(session, "dedicated routine session created");
    assert.equal(session.title, "งานตั้งเวลา: สรุปงานประจำชั่วโมง");
    assert.equal(session.messages.length, 2);
    assert.match(session.messages[1].content, /ผลลัพธ์ของ สรุปงานประจำชั่วโมง/);

    // 5. Due tick execution when Telegram is disconnected (deliverTo='both' still succeeds!)
    telegramConnected = false;
    fakeNow = runData.routine.nextRunAt + 1000;
    const dueResults = await runtime.routines.tick();
    assert.equal(dueResults.length, 1);
    assert.equal(dueResults[0].run.status, "ok");
    assert.equal(dueResults[0].run.deliveredChat, true);
    assert.equal(dueResults[0].run.deliveredTelegram, false);
    assert.match(dueResults[0].run.errorText, /Telegram/);
    assert.equal(dueResults[0].routine.nextRunAt, fakeNow + 3_600_000);

    // 6. Run pruning: execute 22 more times -> keep only newest 20
    for (let i = 0; i < 22; i++) {
      fakeNow += 1000;
      await runtime.routines.executeRoutine("local-owner", created.id, { manual: true });
    }
    const runsRes = await fetch(base + `/api/routines/${created.id}/runs`);
    assert.equal(runsRes.status, 200);
    const { runs } = await runsRes.json();
    assert.equal(runs.length, 20);
    assert.ok(runs[0].startedAt >= runs[1].startedAt, "newest first");

    // 7. Delete routine -> removes routine and runs
    const delRes = await fetch(base + `/api/routines/${created.id}`, { method: "DELETE" });
    assert.equal(delRes.status, 200);
    const afterRuns = await fetch(base + `/api/routines/${created.id}/runs`);
    assert.equal(afterRuns.status, 404);
  } finally {
    await runtime.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Core routines: overlap guard and graceful missing Gateway key error", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sydear-routines-guard-"));
  let releaseFirst;
  const firstPending = new Promise(resolve => { releaseFirst = resolve; });
  let startedFirst;
  const firstStarted = new Promise(resolve => { startedFirst = resolve; });

  const runtime = await createCoreRuntime({
    env: { SYDEAR_CORE_AUTH_MODE: "local" },
    dbPath: join(dir, "core.db"),
    keyPath: join(dir, "master.key"),
    startRoutines: false,
    routineRunPrompt: async () => {
      startedFirst();
      await firstPending;
      return { text: "เสร็จสิ้น" };
    },
  });
  const base = await listen(runtime.server);
  try {
    const { routine } = runtime.store.createRoutine("local-owner", {
      name: "งานช้า",
      prompt: "ทดสอบซ้อนทับ",
      scheduleType: "interval",
      scheduleValue: "10m",
    });

    const p1 = fetch(base + `/api/routines/${routine.id}/run`, { method: "POST" });
    await firstStarted;
    // Concurrent manual run must return 409
    const p2 = await fetch(base + `/api/routines/${routine.id}/run`, { method: "POST" });
    assert.equal(p2.status, 409);

    releaseFirst();
    const r1 = await p1;
    assert.equal(r1.status, 200);
  } finally {
    await runtime.close();
    rmSync(dir, { recursive: true, force: true });
  }

  // Test default prompt runner with no SYDEAR key -> fails gracefully with Thai error in routine_runs
  const dir2 = mkdtempSync(join(tmpdir(), "sydear-routines-nokey-"));
  const runtime2 = await createCoreRuntime({
    env: { SYDEAR_CORE_AUTH_MODE: "local" },
    dbPath: join(dir2, "core.db"),
    keyPath: join(dir2, "master.key"),
    startRoutines: false,
  });
  try {
    const { routine } = runtime2.store.createRoutine("local-owner", {
      name: "ไม่มีคีย์",
      prompt: "ทดสอบไม่มีคีย์",
      scheduleType: "interval",
      scheduleValue: "10m",
    });
    const res = await runtime2.routines.executeRoutine("local-owner", routine.id, { manual: true });
    assert.equal(res.run.status, "error");
    assert.match(res.run.errorText, /คีย์ SYDEAR Gateway/);
  } finally {
    await runtime2.close();
    rmSync(dir2, { recursive: true, force: true });
  }
});

test("Core routines: strict multi-tenant isolation and unauthenticated 401 in gateway mode", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sydear-routines-mt-"));
  const runtime = await createCoreRuntime({
    env: {
      SYDEAR_CORE_AUTH_MODE: "gateway",
      SYDEAR_CORE_MASTER_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      SYDEAR_GATEWAY_INTERNAL_URL: "http://gateway.local",
    },
    dbPath: join(dir, "core.db"),
    startRoutines: false,
    fetchImpl: async (url, init) => {
      if (String(url).includes("/v1/auth/me")) {
        const cookie = String(init?.headers?.Cookie || "");
        if (cookie.includes("sydear_session=tok-a")) {
          return new Response(JSON.stringify({ user: { user_id: "user-a", email: "a@example.com" } }), { status: 200 });
        }
        if (cookie.includes("sydear_session=tok-b")) {
          return new Response(JSON.stringify({ user: { user_id: "user-b", email: "b@example.com" } }), { status: 200 });
        }
        return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
      }
      return new Response("not found", { status: 404 });
    },
    routineRunPrompt: async ({ routine }) => ({ text: "ok:" + routine.name }),
  });

  const base = await listen(runtime.server);
  const headersA = { Cookie: "sydear_session=tok-a", Origin: base, "Content-Type": "application/json" };
  const headersB = { Cookie: "sydear_session=tok-b", Origin: base, "Content-Type": "application/json" };
  try {
    // Unauthenticated -> 401
    const unauth = await fetch(base + "/api/routines");
    assert.equal(unauth.status, 401);

    // User A creates a routine & runs it
    const createA = await fetch(base + "/api/routines", {
      method: "POST",
      headers: headersA,
      body: JSON.stringify({
        name: "งานลับของเอ",
        prompt: "สรุปงานเอ",
        scheduleType: "daily",
        scheduleValue: "09:00",
      }),
    });
    assert.equal(createA.status, 201);
    const { routine: routineA } = await createA.json();

    const runA = await fetch(base + `/api/routines/${routineA.id}/run`, {
      method: "POST",
      headers: headersA,
      body: JSON.stringify({}),
    });
    assert.equal(runA.status, 200);

    // User B cannot list, read, update, run, view runs, or delete User A's routine
    const listB = await fetch(base + "/api/routines", { headers: headersB });
    assert.equal(listB.status, 200);
    assert.equal((await listB.json()).routines.length, 0);

    assert.equal((await fetch(base + `/api/routines/${routineA.id}`, { headers: headersB })).status, 404);
    assert.equal((await fetch(base + `/api/routines/${routineA.id}`, {
      method: "PUT", headers: headersB, body: JSON.stringify({ name: "แฮก" }),
    })).status, 404);
    assert.equal((await fetch(base + `/api/routines/${routineA.id}/run`, {
      method: "POST", headers: headersB, body: JSON.stringify({}),
    })).status, 404);
    assert.equal((await fetch(base + `/api/routines/${routineA.id}/runs`, { headers: headersB })).status, 404);
    assert.equal((await fetch(base + `/api/routines/${routineA.id}`, {
      method: "DELETE", headers: headersB,
    })).status, 404);

    // User A still sees their routine intact
    const stillA = await fetch(base + `/api/routines/${routineA.id}`, { headers: headersA });
    assert.equal(stillA.status, 200);
    assert.equal((await stillA.json()).routine.name, "งานลับของเอ");
  } finally {
    await runtime.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
