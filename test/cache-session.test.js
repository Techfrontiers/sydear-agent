import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCoreRuntime, computeBuildVersion, injectBuildVersion } from "../src/core-server.js";
import { createCoreClient } from "../src/core-client.js";

const MASTER = "33".repeat(32);

async function startCore(extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), "sydear-cache-session-"));
  const runtime = await createCoreRuntime({
    env: { SYDEAR_CORE_AUTH_MODE: "local", SYDEAR_CORE_MASTER_KEY: MASTER },
    dbPath: join(dir, "core.db"),
    startRoutines: false,
    log: { warn() {}, error() {} },
    ...extra,
  });
  const port = await new Promise(resolve => runtime.server.listen(0, "127.0.0.1", () => resolve(runtime.server.address().port)));
  return {
    runtime, base: "http://127.0.0.1:" + port,
    async stop() { await runtime.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

test("GET /api/version returns the build version with no-store headers", async () => {
  const core = await startCore({ buildVersion: "abc123/ver 1" });
  try {
    const res = await fetch(core.base + "/api/version");
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { version: "abc123/ver 1" });
    assert.equal(res.headers.get("cache-control"), "no-store, no-cache, must-revalidate");
    assert.equal(res.headers.get("pragma"), "no-cache");
    assert.equal(res.headers.get("expires"), "0");
    assert.equal(core.runtime.buildVersion, "abc123/ver 1");
  } finally { await core.stop(); }
});

test("default build version is deterministic for a checkout", () => {
  const a = computeBuildVersion(process.cwd());
  assert.ok(a && typeof a === "string");
  assert.equal(computeBuildVersion(process.cwd()), a);
});

test("Core-served / injects ?v=<buildVersion> on scripts and the sydear-build meta; static files no-store", async () => {
  const core = await startCore({ buildVersion: "v 9/a&b" });
  try {
    for (const path of ["/", "/index.html"]) {
      const res = await fetch(core.base + path);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("cache-control"), "no-store, no-cache, must-revalidate");
      assert.equal(res.headers.get("pragma"), "no-cache");
      assert.equal(res.headers.get("expires"), "0");
      const html = await res.text();
      const v = encodeURIComponent("v 9/a&b");
      assert.ok(html.includes('<script type="module" src="src/app.js?v=' + v + '"></script>'), "app.js versioned");
      assert.ok(html.includes('<script src="src/vendor/sweetalert2.all.min.js?v=' + v + '"></script>'), "swal versioned");
      assert.ok(html.includes('<meta name="sydear-build" content="v 9/a&amp;b">'), "meta embedded");
      assert.equal((html.match(/name="sydear-build"/g) || []).length, 1);
    }
    const js = await fetch(core.base + "/src/app.js?v=whatever");
    assert.equal(js.status, 200);
    assert.equal(js.headers.get("cache-control"), "no-store, no-cache, must-revalidate");
    assert.equal(js.headers.get("expires"), "0");
  } finally { await core.stop(); }
});

test("injectBuildVersion leaves the on-disk static index.html untouched and is idempotent", async () => {
  const { readFileSync } = await import("node:fs");
  const raw = readFileSync("index.html", "utf8");
  assert.ok(!raw.includes("sydear-build"), "static index.html stays clean");
  assert.ok(raw.includes('src="src/app.js"'));
  const once = injectBuildVersion(raw, "x1");
  assert.equal(injectBuildVersion(once, "x1").match(/name="sydear-build"/g).length, 1);
});

function scripted(steps) {
  const calls = [];
  const fetchImpl = async path => {
    calls.push(path);
    const step = steps[Math.min(calls.length - 1, steps.length - 1)];
    if (step === "network") throw new TypeError("Failed to fetch");
    return new Response(JSON.stringify(step.body || {}), { status: step.status, headers: { "Content-Type": "application/json" } });
  };
  return { fetchImpl, calls };
}

test("coreClient.me() retries 502/503/504 and network errors until Core comes back", async () => {
  const s = scripted([{ status: 502 }, "network", { status: 503 }, { status: 200, body: { userId: "u1", email: "a@b.c" } }]);
  const client = createCoreClient({ fetchImpl: s.fetchImpl, retryDelaysMs: [0, 0, 0] });
  const me = await client.me();
  assert.equal(s.calls.length, 4);
  assert.equal(me.mode, "core");
  assert.equal(me.authenticated, true);
  assert.equal(me.userId, "u1");

  const s504 = scripted([{ status: 504 }, { status: 200, body: { userId: "u2" } }]);
  const me504 = await createCoreClient({ fetchImpl: s504.fetchImpl, retryDelaysMs: [0, 0, 0] }).me();
  assert.equal(s504.calls.length, 2);
  assert.equal(me504.authenticated, true);
});

test("coreClient.me() backs off with the configured delays", async () => {
  const s = scripted([{ status: 503 }]);
  const slept = [];
  const client = createCoreClient({ fetchImpl: s.fetchImpl, sleep: async ms => { slept.push(ms); } });
  const me = await client.me();
  assert.deepEqual(slept, [400, 800, 1500]);
  assert.equal(s.calls.length, 4);
  assert.deepEqual(me, { mode: "core", authenticated: false, transientError: true });
});

test("coreClient.me() never drops to static mode when retries keep failing", async () => {
  for (const status of [502, 503, 504, "network"]) {
    const s = scripted([status === "network" ? "network" : { status }]);
    const me = await createCoreClient({ fetchImpl: s.fetchImpl, retryDelaysMs: [0, 0, 0] }).me();
    assert.equal(s.calls.length, 4, String(status));
    assert.deepEqual(me, { mode: "core", authenticated: false, transientError: true }, String(status));
  }
});

test("coreClient.me(): 404 is static immediately, 401 is unauthenticated immediately (no retry)", async () => {
  const s404 = scripted([{ status: 404 }]);
  assert.deepEqual(await createCoreClient({ fetchImpl: s404.fetchImpl, retryDelaysMs: [0, 0, 0] }).me(), { mode: "static" });
  assert.equal(s404.calls.length, 1);

  const s401 = scripted([{ status: 401, body: { error: "unauthorized", loginUrl: "https://portal.example" } }]);
  const me = await createCoreClient({ fetchImpl: s401.fetchImpl, retryDelaysMs: [0, 0, 0] }).me();
  assert.equal(s401.calls.length, 1);
  assert.equal(me.mode, "core");
  assert.equal(me.authenticated, false);
  assert.equal(me.loginUrl, "https://portal.example");
  assert.equal(me.transientError, undefined);
});
