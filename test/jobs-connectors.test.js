import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createCoreRuntime } from "../src/core-server.js";
import {
  MAX_ACTIVE_JOBS, MAX_JOBS_PER_USER, jobSessionId, normalizeJobInput,
} from "../src/jobs.js";
import {
  MAX_CONNECTORS_PER_USER, MAX_DRAFTS_PER_USER, connectorsSystemPrompt, parseWebhookUrl,
  registerConnectorDraftTool, resolveGithubTarget,
} from "../src/connectors.js";
import { ToolRegistry } from "../src/tools.js";

function listen(server) {
  return new Promise(resolve => {
    server.listen(0, "127.0.0.1", () => resolve("http://127.0.0.1:" + server.address().port));
  });
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(check, label, timeoutMs = 4000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await check()) return;
    await sleep(10);
  }
  throw new Error("timeout: " + label);
}

// Gateway-mode runtime with two tenants (tok-a / tok-b). ZERO real network:
// auth is mocked, connectors use an injected fetch + DNS lookup, jobs use an
// injected runPrompt (no LLM credits).
async function makeRuntime(t, { jobRunPrompt, connectorFetchImpl, connectorLookup, keyHex = "9a" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "sydear-jobs-connectors-"));
  const dbPath = join(dir, "core.db");
  const runtime = await createCoreRuntime({
    env: { SYDEAR_CORE_AUTH_MODE: "gateway", SYDEAR_CORE_MASTER_KEY: keyHex.repeat(32) },
    dbPath,
    startRoutines: false,
    log: { warn() {}, error() {} },
    jobRunPrompt,
    connectorFetchImpl,
    connectorLookup: connectorLookup || (async () => ["93.184.216.34"]),
    fetchImpl: async (url, init) => {
      if (String(url).includes("/v1/auth/me")) {
        const cookie = String(init?.headers?.Cookie || init?.headers?.cookie || "");
        if (cookie.includes("sydear_session=tok-a"))
          return new Response(JSON.stringify({ user: { user_id: "user-a", email: "a@example.com" } }), { status: 200 });
        if (cookie.includes("sydear_session=tok-b"))
          return new Response(JSON.stringify({ user: { user_id: "user-b", email: "b@example.com" } }), { status: 200 });
        return new Response("{}", { status: 401 });
      }
      throw new Error("unexpected live network call: " + url);
    },
  });
  const baseUrl = await listen(runtime.server);
  t.after(async () => {
    await runtime.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const mk = tok => ({ Cookie: "sydear_session=" + tok, Origin: baseUrl, "Content-Type": "application/json" });
  const asA = mk("tok-a");
  const asB = mk("tok-b");
  const call = async (headers, method, path, body) => {
    const res = await fetch(baseUrl + path, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json = {};
    try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }
    return { status: res.status, json, text };
  };
  return { runtime, baseUrl, dir, dbPath, asA, asB, call };
}

// ---------- Unit tests ----------

test("jobs helpers: input normalization and session id", () => {
  assert.deepEqual(normalizeJobInput({ prompt: "  สรุปข่าววันนี้  " }), {
    title: "สรุปข่าววันนี้", prompt: "สรุปข่าววันนี้",
  });
  assert.equal(normalizeJobInput({ title: "  ชื่อ   งาน ", prompt: "x" }).title, "ชื่อ งาน");
  assert.throws(() => normalizeJobInput({ prompt: "   " }), err => err.status === 400);
  assert.throws(() => normalizeJobInput({ prompt: "x".repeat(8001) }), err => err.status === 400);
  assert.equal(jobSessionId("abc"), "job-abc");
});

test("connectors helpers: SSRF webhook URL validation blocks internal and non-HTTPS targets", () => {
  assert.equal(parseWebhookUrl("https://hooks.slack.com/services/T000/B000/XXXX").hostname, "hooks.slack.com");
  for (const bad of [
    "http://hooks.slack.com/services/x",
    "https://127.0.0.1/hook",
    "https://localhost/hook",
    "https://localhost./hook",
    "https://169.254.169.254/latest/meta-data",
    "https://metadata.google.internal/x",
    "https://10.0.0.5/x",
    "https://192.168.1.10/x",
    "https://172.16.0.1/x",
    "https://[::1]/x",
    "https://[::ffff:127.0.0.1]/x",
    "https://0.0.0.0/x",
    "https://2130706433/x",
    "https://printer.local/x",
    "https://user:pass@example.com/x",
    "ftp://example.com/x",
    "not a url",
    "https://intranet/x",
  ]) {
    assert.throws(() => parseWebhookUrl(bad), err => err.status === 400, bad);
  }
});

test("connectors helpers: GitHub target resolution", () => {
  assert.deepEqual(resolveGithubTarget("github_issue", "octo/repo", {}), { repo: "octo/repo" });
  assert.deepEqual(resolveGithubTarget("github_issue", "", { defaultRepo: "octo/default" }), { repo: "octo/default" });
  assert.deepEqual(resolveGithubTarget("github_comment", "octo/repo#12", {}), { repo: "octo/repo", number: 12 });
  assert.deepEqual(resolveGithubTarget("github_comment", "#7", { defaultRepo: "octo/default" }), { repo: "octo/default", number: 7 });
  assert.deepEqual(resolveGithubTarget("github_comment", "9", { defaultRepo: "octo/default" }), { repo: "octo/default", number: 9 });
  assert.throws(() => resolveGithubTarget("github_issue", "", {}), err => err.status === 400);
  assert.throws(() => resolveGithubTarget("github_issue", "../etc/passwd", {}), err => err.status === 400);
  assert.throws(() => resolveGithubTarget("github_comment", "octo/repo", {}), err => err.status === 400);
});

test("connector_draft chat tool only creates a pending draft and has no way to send", async () => {
  const registry = new ToolRegistry();
  const created = [];
  const connectors = [
    { id: "c1", name: "ทีม Slack", type: "slack_webhook", enabled: true },
    { id: "c2", name: "ปิดอยู่", type: "webhook", enabled: false },
  ];
  registerConnectorDraftTool(registry, {
    getConnectors: async () => connectors,
    createDraft: async payload => { created.push(payload); return { draft: { id: "d1", status: "pending" } }; },
  });
  assert.ok(registry.has("connector_draft"));
  assert.equal(registry.describe("connector_draft").kind, "local");
  const out = await registry.call("connector_draft", JSON.stringify({ connector: "ทีม slack", body: "สวัสดี" }));
  assert.equal(created.length, 1);
  assert.equal(created[0].connectorId, "c1");
  assert.equal(created[0].body, "สวัสดี");
  assert.match(String(out), /รอการยืนยัน/);
  assert.match(String(out), /ยังไม่ได้ส่ง/);
  const miss = await registry.call("connector_draft", JSON.stringify({ connector: "ปิดอยู่", body: "x" }));
  assert.match(String(miss), /ไม่พบตัวเชื่อมต่อ/);
  assert.equal(created.length, 1);
  assert.ok(!registry.has("connector_send"));
  const prompt = connectorsSystemPrompt(connectors);
  assert.ok(prompt.includes("ทีม Slack") && !prompt.includes("ปิดอยู่"));
  assert.equal(connectorsSystemPrompt([]), "");
});

// ---------- Core API: Background Tasks ----------

test("Core API: background job returns 202 immediately, completes, and syncs a chat session", async (t) => {
  const gate = deferred();
  const seen = [];
  const env = await makeRuntime(t, {
    jobRunPrompt: async ctx => {
      seen.push({ userId: ctx.userId, prompt: ctx.job.prompt, model: ctx.settings.model, hasSignal: !!ctx.signal });
      await gate.promise;
      return { text: "ผลลัพธ์ทดสอบ: สรุปเสร็จแล้ว" };
    },
  });
  const { call, asA, runtime } = env;

  assert.equal((await fetch(env.baseUrl + "/api/jobs")).status, 401);
  assert.equal((await fetch(env.baseUrl + "/api/jobs", { method: "POST", headers: { Origin: env.baseUrl } })).status, 401);

  runtime.store.createMemory("user-a", { text: "ผู้ใช้ชอบคำตอบสั้น" });
  const created = await call(asA, "POST", "/api/jobs", { title: "สรุปข่าว", prompt: "ช่วยสรุปข่าวเทคโนโลยี" });
  assert.equal(created.status, 202);
  const job = created.json.job;
  assert.equal(job.title, "สรุปข่าว");
  assert.ok(["queued", "running"].includes(job.status));
  assert.equal(job.resultText, "");

  await until(() => seen.length === 1, "runPrompt started");
  assert.equal(seen[0].userId, "user-a");
  assert.equal(seen[0].hasSignal, true);
  const running = await call(asA, "GET", "/api/jobs/" + job.id);
  assert.equal(running.json.job.status, "running");
  assert.ok(running.json.job.startedAt > 0);
  const listing = await call(asA, "GET", "/api/jobs");
  assert.equal(listing.json.active, 1);
  assert.equal(listing.json.maxActive, MAX_ACTIVE_JOBS);
  // The chat endpoints stay responsive while a job runs.
  assert.equal((await call(asA, "GET", "/api/sessions")).status, 200);

  // A running job cannot be deleted.
  assert.equal((await call(asA, "DELETE", "/api/jobs/" + job.id)).status, 409);

  gate.resolve();
  await runtime.jobs.whenIdle();
  const done = (await call(asA, "GET", "/api/jobs/" + job.id)).json.job;
  assert.equal(done.status, "done");
  assert.equal(done.resultText, "ผลลัพธ์ทดสอบ: สรุปเสร็จแล้ว");
  assert.equal(done.sessionId, "job-" + job.id);
  assert.ok(done.finishedAt >= done.startedAt);

  const session = runtime.store.getSession("user-a", "job-" + job.id);
  assert.equal(session.title, "งานเบื้องหลัง: สรุปข่าว");
  assert.equal(session.messages.at(-1).role, "assistant");
  assert.equal(session.messages.at(-1).content, "ผลลัพธ์ทดสอบ: สรุปเสร็จแล้ว");
  const synced = await call(asA, "GET", "/api/sessions");
  assert.ok(JSON.stringify(synced.json).includes("job-" + job.id));

  // Finished jobs can be deleted; unknown id is 404.
  assert.equal((await call(asA, "DELETE", "/api/jobs/" + job.id)).status, 200);
  assert.equal((await call(asA, "GET", "/api/jobs/" + job.id)).status, 404);
  assert.equal((await call(asA, "DELETE", "/api/jobs/" + job.id)).status, 404);
  assert.equal((await call(asA, "POST", "/api/jobs", { prompt: "   " })).status, 400);
});

test("Core API: max 3 concurrent jobs (429), cancellation aborts the running job, runner errors are recorded", async (t) => {
  const gates = new Map();
  const signals = new Map();
  const env = await makeRuntime(t, {
    jobRunPrompt: async ctx => {
      const g = deferred();
      gates.set(ctx.job.prompt, g);
      signals.set(ctx.job.prompt, ctx.signal);
      if (ctx.job.prompt === "boom") throw new Error("รันไม่สำเร็จ: key sk-live-SECRETSECRET");
      return g.promise;
    },
  });
  const { call, asA, asB, runtime } = env;

  const ids = [];
  for (const p of ["one", "two", "three"]) {
    const r = await call(asA, "POST", "/api/jobs", { title: p, prompt: p });
    assert.equal(r.status, 202);
    ids.push(r.json.job.id);
  }
  await until(() => gates.size === 3, "three jobs running in parallel");
  const over = await call(asA, "POST", "/api/jobs", { prompt: "four" });
  assert.equal(over.status, 429);
  assert.ok(over.json.error.includes("3"));
  // Another tenant is not affected by A's limit.
  assert.equal((await call(asB, "POST", "/api/jobs", { prompt: "b-job" })).status, 202);
  await until(() => gates.has("b-job"), "tenant B job started");

  // Cancel the second job: its AbortSignal fires, status becomes canceled.
  const cancelRes = await call(asA, "POST", "/api/jobs/" + ids[1] + "/cancel", {});
  assert.equal(cancelRes.status, 200);
  assert.equal(cancelRes.json.job.status, "canceled");
  assert.equal(signals.get("two").aborted, true);
  assert.equal(signals.get("one").aborted, false);
  // Cancelling frees a slot and cannot be repeated.
  assert.equal((await call(asA, "POST", "/api/jobs/" + ids[1] + "/cancel", {})).status, 409);
  const fourth = await call(asA, "POST", "/api/jobs", { prompt: "boom" });
  assert.equal(fourth.status, 202);

  // A late result from a canceled job never overwrites it.
  gates.get("two").resolve("ผลที่มาช้า");
  gates.get("one").resolve("ผลงานหนึ่ง");
  await until(() => runtime.store.getJob("user-a", ids[0]).status === "done", "job one done");
  await until(() => runtime.store.getJob("user-a", fourth.json.job.id).status === "error", "job boom error");
  const canceled = runtime.store.getJob("user-a", ids[1]);
  assert.equal(canceled.status, "canceled");
  assert.equal(canceled.resultText, "");
  assert.equal(runtime.store.getSession("user-a", "job-" + ids[1]), null);
  const failed = runtime.store.getJob("user-a", fourth.json.job.id);
  assert.match(failed.errorText, /รันไม่สำเร็จ/);
  // Job errors are redacted when read through the API.
  const failedApi = await call(asA, "GET", "/api/jobs/" + failed.id);
  assert.equal(failedApi.json.job.status, "error");
  assert.ok(!failedApi.text.includes("SECRETSECRET"));

  gates.get("three").resolve("x");
  gates.get("b-job").resolve("y");
  await runtime.jobs.whenIdle();
});

test("Core API: cancelling a job that ignores its AbortSignal still finishes promptly", async (t) => {
  const env = await makeRuntime(t, { jobRunPrompt: () => new Promise(() => {}) });
  const { call, asA, runtime } = env;
  const { json } = await call(asA, "POST", "/api/jobs", { prompt: "hang" });
  await until(() => runtime.store.getJob("user-a", json.job.id).status === "running", "running");
  const cancelled = await call(asA, "POST", "/api/jobs/" + json.job.id + "/cancel", {});
  assert.equal(cancelled.json.job.status, "canceled");
  await runtime.jobs.whenIdle();
  assert.equal(runtime.jobs.isRunning("user-a", json.job.id), false);
});

test("Core API: jobs are strictly isolated per user, pruned to newest 30, and interrupted jobs are failed on restart", async (t) => {
  const gate = deferred();
  const env = await makeRuntime(t, { jobRunPrompt: async () => gate.promise });
  const { call, asA, asB, runtime } = env;

  const a = (await call(asA, "POST", "/api/jobs", { title: "ของ A", prompt: "secret-a-prompt" })).json.job;
  const listB = await call(asB, "GET", "/api/jobs");
  assert.deepEqual(listB.json.jobs, []);
  assert.equal((await call(asB, "GET", "/api/jobs/" + a.id)).status, 404);
  assert.equal((await call(asB, "POST", "/api/jobs/" + a.id + "/cancel", {})).status, 404);
  assert.equal((await call(asB, "DELETE", "/api/jobs/" + a.id)).status, 404);
  assert.equal(runtime.store.getJob("user-a", a.id).status !== "canceled", true);

  gate.resolve("ok");
  await runtime.jobs.whenIdle();

  // Prune: keep newest MAX_JOBS_PER_USER per user.
  for (let i = 0; i < 40; i++) {
    const job = runtime.store.createJob("user-a", { title: "j" + i, prompt: "p" + i });
    runtime.store.finishJob("user-a", job.id, { status: "done", resultText: "r" });
  }
  const jobsA = runtime.store.listJobs("user-a");
  assert.equal(jobsA.length, MAX_JOBS_PER_USER);
  assert.equal(jobsA[0].title, "j39");
  assert.ok(!jobsA.some(j => j.title === "ของ A"));
  assert.equal(runtime.store.listJobs("user-b").length, 0);

  // Restart recovery: queued/running jobs from a dead process become errors.
  const stuck = runtime.store.createJob("user-b", { title: "ค้าง", prompt: "p" });
  assert.equal(runtime.store.markJobRunning("user-b", stuck.id), true);
  assert.equal(runtime.store.failInterruptedJobs(), 1);
  const after = runtime.store.getJob("user-b", stuck.id);
  assert.equal(after.status, "error");
  assert.match(after.errorText, /รีสตาร์ท/);
});

// ---------- Core API: Connector Hub ----------

test("Core API: connectors CRUD, AES-256-GCM at rest, masked hints only, SSRF protection, isolation", async (t) => {
  const env = await makeRuntime(t);
  const { call, asA, asB, runtime, dbPath } = env;

  for (const p of ["/api/connectors", "/api/drafts"]) {
    assert.equal((await fetch(env.baseUrl + p)).status, 401);
  }

  const slackUrl = "https://hooks.slack.com/services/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34";
  const ghToken = "ghp_PLAINTEXTGITHUBTOKEN0987654321";

  const empty = await call(asA, "GET", "/api/connectors");
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.json.connectors, []);
  assert.deepEqual(empty.json.presets.map(p => p.type), ["github", "slack_webhook", "discord_webhook", "webhook"]);

  const slack = await call(asA, "POST", "/api/connectors", { type: "slack_webhook", name: "ทีมขาย", secret: slackUrl });
  assert.equal(slack.status, 201);
  assert.equal(slack.json.connector.type, "slack_webhook");
  assert.equal(slack.json.connector.enabled, true);
  assert.match(slack.json.connector.hint, /hooks\.slack\.com/);
  assert.match(slack.json.connector.hint, /1234$/);
  const gh = await call(asA, "POST", "/api/connectors", {
    type: "github", name: "GitHub หลัก", secret: ghToken, config: { defaultRepo: "https://github.com/octo/demo.git" },
  });
  assert.equal(gh.status, 201);
  assert.equal(gh.json.connector.config.defaultRepo, "octo/demo");
  assert.equal(gh.json.connector.hint, "PAT ••••4321");

  // The API never returns a secret (neither plaintext nor ciphertext).
  const listed = await call(asA, "GET", "/api/connectors");
  assert.equal(listed.json.connectors.length, 2);
  for (const secret of [slackUrl, ghToken, "PLAINTEXTWEBHOOKSECRET1234", "PLAINTEXTGITHUBTOKEN"]) {
    assert.ok(!listed.text.includes(secret), "list leaks secret");
    assert.ok(!slack.text.includes(secret) && !gh.text.includes(secret), "create leaks secret");
  }
  assert.ok(!listed.text.includes("secret_enc") && !listed.text.includes("secretEnc"));

  // Encrypted at rest: plaintext absent from SQLite rows AND from the raw db/WAL files.
  const raw = new DatabaseSync(dbPath, { readOnly: true });
  const rows = raw.prepare("SELECT * FROM user_connectors ORDER BY created_at").all();
  raw.close();
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.ok(row.secret_enc && !row.secret_enc.includes("PLAINTEXT"));
    assert.ok(!JSON.stringify(row).includes("PLAINTEXT"));
    assert.ok(Buffer.from(row.secret_enc, "base64").length >= 29, "iv+tag+ciphertext");
  }
  for (const file of [dbPath, dbPath + "-wal"]) {
    if (!existsSync(file)) continue;
    const bytes = readFileSync(file).toString("latin1");
    assert.ok(!bytes.includes("PLAINTEXTWEBHOOKSECRET1234"), file + " has plaintext webhook");
    assert.ok(!bytes.includes("PLAINTEXTGITHUBTOKEN"), file + " has plaintext token");
  }
  // ...but the server can decrypt it internally for a confirmed send.
  assert.equal(runtime.store.getConnectorWithSecret("user-a", slack.json.connector.id).secret, slackUrl);

  // SSRF protection at creation time.
  for (const url of [
    "https://127.0.0.1/hook", "https://localhost/hook", "https://169.254.169.254/latest/meta-data/",
    "https://10.1.2.3/hook", "https://192.168.0.9/hook", "https://[::1]/hook", "http://example.com/hook",
  ]) {
    for (const type of ["slack_webhook", "discord_webhook", "webhook"]) {
      const r = await call(asA, "POST", "/api/connectors", { type, name: "bad", secret: url });
      assert.equal(r.status, 400, type + " " + url);
    }
  }
  assert.equal((await call(asA, "POST", "/api/connectors", { type: "ftp", secret: "x" })).status, 400);
  assert.equal((await call(asA, "POST", "/api/connectors", { type: "github", secret: "" })).status, 400);
  assert.equal((await call(asA, "POST", "/api/connectors", { type: "github", secret: "ghp_validtoken123", config: { defaultRepo: "not a repo" } })).status, 400);
  assert.equal((await call(asA, "GET", "/api/connectors")).json.connectors.length, 2);

  // Update: omitting the secret preserves the encrypted one; a new secret re-hints.
  const id = slack.json.connector.id;
  const rename = await call(asA, "PUT", "/api/connectors/" + id, { name: "ทีมขาย 2", enabled: false });
  assert.equal(rename.status, 200);
  assert.equal(rename.json.connector.name, "ทีมขาย 2");
  assert.equal(rename.json.connector.enabled, false);
  assert.equal(rename.json.connector.hint, slack.json.connector.hint);
  assert.equal(runtime.store.getConnectorWithSecret("user-a", id).secret, slackUrl);
  const newUrl = "https://hooks.slack.com/services/T1/B1/NEWSECRETVALUE5678";
  const rotated = await call(asA, "PUT", "/api/connectors/" + id, { secret: newUrl });
  assert.match(rotated.json.connector.hint, /5678$/);
  assert.equal(runtime.store.getConnectorWithSecret("user-a", id).secret, newUrl);
  assert.equal((await call(asA, "PUT", "/api/connectors/" + id, { secret: "http://127.0.0.1/x" })).status, 400);
  assert.equal((await call(asA, "PUT", "/api/connectors/" + id, { type: "github" })).status, 400);
  assert.equal((await call(asA, "PUT", "/api/connectors/nope", { name: "x" })).status, 404);

  // Multi-tenant isolation.
  assert.deepEqual((await call(asB, "GET", "/api/connectors")).json.connectors, []);
  assert.equal((await call(asB, "PUT", "/api/connectors/" + id, { name: "hacked" })).status, 404);
  assert.equal((await call(asB, "DELETE", "/api/connectors/" + id)).status, 404);
  assert.equal(runtime.store.getConnector("user-a", id).name, "ทีมขาย 2");
  assert.equal(runtime.store.getConnectorWithSecret("user-b", id), null);

  // Delete.
  assert.equal((await call(asA, "DELETE", "/api/connectors/" + id)).status, 200);
  assert.equal((await call(asA, "DELETE", "/api/connectors/" + id)).status, 404);

  // Max connectors per user.
  for (let i = 0; runtime.store.listConnectors("user-b").length < MAX_CONNECTORS_PER_USER; i++) {
    runtime.store.createConnector("user-b", { type: "webhook", name: "w" + i, secret: "https://example.com/h/" + i });
  }
  const tooMany = await call(asB, "POST", "/api/connectors", { type: "webhook", name: "extra", secret: "https://example.com/extra" });
  assert.equal(tooMany.status, 400);
});

// ---------- Core API: Draft-and-Confirm ----------

test("Core API: drafts are pending until explicitly sent; send/discard are final; isolation", async (t) => {
  const calls = [];
  let nextResponse = () => new Response("ok", { status: 200 });
  const env = await makeRuntime(t, {
    connectorFetchImpl: async (url, init) => {
      calls.push({ url: String(url), init });
      return nextResponse(url, init);
    },
  });
  const { call, asA, asB, runtime } = env;

  const slackUrl = "https://hooks.slack.com/services/T0/B0/SLACKSECRETTOKEN9999";
  const connector = (await call(asA, "POST", "/api/connectors", { type: "slack_webhook", name: "Slack ทีม", secret: slackUrl })).json.connector;

  // Creating a draft NEVER sends.
  const created = await call(asA, "POST", "/api/drafts", {
    connectorId: connector.id, title: "ประกาศ", recipient: "#general", body: "ประชุมวันพรุ่งนี้ 10:00 น.",
  });
  assert.equal(created.status, 201);
  const draft = created.json.draft;
  assert.equal(draft.status, "pending");
  assert.equal(draft.connectorName, "Slack ทีม");
  assert.equal(draft.connectorType, "slack_webhook");
  assert.equal(draft.action, "message");
  assert.equal(draft.body, "ประชุมวันพรุ่งนี้ 10:00 น.");
  assert.equal(calls.length, 0, "no outgoing request when drafting");
  assert.ok(!created.text.includes("SLACKSECRETTOKEN9999"));

  const list = await call(asA, "GET", "/api/drafts");
  assert.equal(list.json.drafts.length, 1);
  assert.equal(list.json.drafts[0].id, draft.id);

  // Validation.
  assert.equal((await call(asA, "POST", "/api/drafts", { connectorId: connector.id, body: "  " })).status, 400);
  assert.equal((await call(asA, "POST", "/api/drafts", { connectorId: "nope", body: "x" })).status, 404);
  assert.equal((await call(asA, "POST", "/api/drafts", { connectorId: connector.id, action: "github_issue", body: "x" })).status, 400);
  // Another tenant cannot draft through, read, send, or discard A's items.
  assert.equal((await call(asB, "POST", "/api/drafts", { connectorId: connector.id, body: "x" })).status, 404);
  assert.deepEqual((await call(asB, "GET", "/api/drafts")).json.drafts, []);
  assert.equal((await call(asB, "GET", "/api/drafts/" + draft.id)).status, 404);
  assert.equal((await call(asB, "POST", "/api/drafts/" + draft.id + "/send", {})).status, 404);
  assert.equal((await call(asB, "POST", "/api/drafts/" + draft.id + "/discard", {})).status, 404);
  assert.equal(calls.length, 0);

  // Explicit send -> exactly one Slack JSON { text } request.
  const sent = await call(asA, "POST", "/api/drafts/" + draft.id + "/send", {});
  assert.equal(sent.status, 200);
  assert.equal(sent.json.draft.status, "sent");
  assert.match(sent.json.draft.resultText, /ส่งข้อความเรียบร้อย/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, slackUrl);
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.redirect, "error");
  assert.deepEqual(JSON.parse(calls[0].init.body), { text: "ประกาศ\nประชุมวันพรุ่งนี้ 10:00 น." });
  assert.ok(!sent.text.includes("SLACKSECRETTOKEN9999"));

  // A sent draft can be neither re-sent nor discarded.
  assert.equal((await call(asA, "POST", "/api/drafts/" + draft.id + "/send", {})).status, 409);
  assert.equal((await call(asA, "POST", "/api/drafts/" + draft.id + "/discard", {})).status, 409);
  assert.equal(calls.length, 1);

  // Discard is final: no send afterwards.
  const second = (await call(asA, "POST", "/api/drafts", { connectorId: connector.id, body: "ร่างที่สอง" })).json.draft;
  const discarded = await call(asA, "POST", "/api/drafts/" + second.id + "/discard", {});
  assert.equal(discarded.status, 200);
  assert.equal(discarded.json.draft.status, "discarded");
  assert.equal((await call(asA, "POST", "/api/drafts/" + second.id + "/send", {})).status, 409);
  assert.equal((await call(asA, "POST", "/api/drafts/" + second.id + "/discard", {})).status, 409);
  assert.equal(calls.length, 1);
  assert.equal((await call(asA, "POST", "/api/drafts/unknown/send", {})).status, 404);
  assert.equal((await call(asA, "GET", "/api/drafts")).json.drafts[0].id, second.id, "newest first");

  // Disabled connector: cannot draft or send; the pending draft survives.
  const third = (await call(asA, "POST", "/api/drafts", { connectorId: connector.id, body: "ร่างที่สาม" })).json.draft;
  await call(asA, "PUT", "/api/connectors/" + connector.id, { enabled: false });
  const blocked = await call(asA, "POST", "/api/drafts/" + third.id + "/send", {});
  assert.equal(blocked.status, 409);
  assert.equal(runtime.store.getDraft("user-a", third.id).status, "pending");
  assert.equal((await call(asA, "POST", "/api/drafts", { connectorId: connector.id, body: "x" })).status, 409);
  assert.equal(calls.length, 1);
  await call(asA, "PUT", "/api/connectors/" + connector.id, { enabled: true });

  // Upstream failure -> status error, secret redacted, retry allowed.
  nextResponse = () => new Response("nope", { status: 500 });
  const failed = await call(asA, "POST", "/api/drafts/" + third.id + "/send", {});
  assert.equal(failed.status, 502);
  assert.equal(failed.json.draft.status, "error");
  assert.match(failed.json.draft.errorText, /500/);
  assert.ok(!failed.text.includes("SLACKSECRETTOKEN9999"));
  nextResponse = () => { throw new Error("connect ECONNREFUSED " + slackUrl); };
  const failed2 = await call(asA, "POST", "/api/drafts/" + third.id + "/send", {});
  assert.equal(failed2.status, 502);
  assert.ok(!failed2.text.includes("SLACKSECRETTOKEN9999"));
  nextResponse = () => new Response("ok", { status: 200 });
  const retried = await call(asA, "POST", "/api/drafts/" + third.id + "/send", {});
  assert.equal(retried.json.draft.status, "sent");
  assert.equal(calls.length, 4);

  // Deleting a connector discards its still-pending drafts.
  const fourth = (await call(asA, "POST", "/api/drafts", { connectorId: connector.id, body: "ร่างที่สี่" })).json.draft;
  await call(asA, "DELETE", "/api/connectors/" + connector.id);
  assert.equal(runtime.store.getDraft("user-a", fourth.id).status, "discarded");
  assert.equal((await call(asA, "POST", "/api/drafts/" + fourth.id + "/send", {})).status, 409);
});

test("Core API: draft delivery per connector type (GitHub issue/comment, Discord, generic webhook) and DNS SSRF guard", async (t) => {
  const calls = [];
  const lookupAnswers = new Map();
  const env = await makeRuntime(t, {
    connectorFetchImpl: async (url, init) => {
      calls.push({ url: String(url), init });
      if (String(url).includes("api.github.com") && String(url).endsWith("/issues"))
        return new Response(JSON.stringify({ number: 42, html_url: "https://github.com/octo/demo/issues/42" }), { status: 201 });
      if (String(url).includes("api.github.com"))
        return new Response(JSON.stringify({ html_url: "https://github.com/octo/demo/issues/7#c1" }), { status: 201 });
      if (String(url).includes("discord.com")) return new Response(null, { status: 204 });
      return new Response("{}", { status: 200 });
    },
    connectorLookup: async host => lookupAnswers.get(host) || ["93.184.216.34"],
  });
  const { call, asA } = env;

  const token = "ghp_GITHUBTOKENFORSENDING0000";
  const gh = (await call(asA, "POST", "/api/connectors", {
    type: "github", name: "GH", secret: token, config: { defaultRepo: "octo/demo" },
  })).json.connector;
  const dc = (await call(asA, "POST", "/api/connectors", {
    type: "discord_webhook", name: "DC", secret: "https://discord.com/api/webhooks/123/DISCORDTOKEN",
  })).json.connector;
  const wh = (await call(asA, "POST", "/api/connectors", {
    type: "webhook", name: "WH", secret: "https://example.com/hook?key=abc",
  })).json.connector;

  // GitHub issue (default repo) — title required.
  assert.equal((await call(asA, "POST", "/api/drafts", { connectorId: gh.id, body: "ไม่มีหัวข้อ" })).status, 400);
  const issue = (await call(asA, "POST", "/api/drafts", {
    connectorId: gh.id, title: "แก้บั๊กหน้าแรก", body: "รายละเอียดบั๊ก",
  })).json.draft;
  assert.equal(issue.action, "github_issue");
  assert.equal(issue.recipient, "octo/demo");
  const sentIssue = await call(asA, "POST", "/api/drafts/" + issue.id + "/send", {});
  assert.equal(sentIssue.status, 200);
  assert.match(sentIssue.json.draft.resultText, /#42/);
  assert.equal(calls[0].url, "https://api.github.com/repos/octo/demo/issues");
  assert.equal(calls[0].init.headers.Authorization, "Bearer " + token);
  assert.deepEqual(JSON.parse(calls[0].init.body), { title: "แก้บั๊กหน้าแรก", body: "รายละเอียดบั๊ก" });
  assert.ok(!sentIssue.text.includes(token));

  // GitHub comment.
  const comment = (await call(asA, "POST", "/api/drafts", {
    connectorId: gh.id, action: "github_comment", recipient: "octo/demo#7", body: "ขอบคุณครับ",
  })).json.draft;
  assert.equal(comment.recipient, "octo/demo#7");
  assert.equal((await call(asA, "POST", "/api/drafts/" + comment.id + "/send", {})).status, 200);
  assert.equal(calls[1].url, "https://api.github.com/repos/octo/demo/issues/7/comments");
  assert.deepEqual(JSON.parse(calls[1].init.body), { body: "ขอบคุณครับ" });
  assert.equal((await call(asA, "POST", "/api/drafts", { connectorId: gh.id, action: "github_comment", body: "x" })).status, 400);

  // Discord -> { content }.
  const dd = (await call(asA, "POST", "/api/drafts", { connectorId: dc.id, body: "สวัสดี Discord" })).json.draft;
  assert.equal((await call(asA, "POST", "/api/drafts/" + dd.id + "/send", {})).json.draft.status, "sent");
  assert.deepEqual(JSON.parse(calls[2].init.body), { content: "สวัสดี Discord" });

  // Generic webhook -> { title, recipient, body }.
  const wd = (await call(asA, "POST", "/api/drafts", {
    connectorId: wh.id, title: "หัวข้อ", recipient: "ทีมบัญชี", body: "เนื้อหา",
  })).json.draft;
  assert.equal((await call(asA, "POST", "/api/drafts/" + wd.id + "/send", {})).json.draft.status, "sent");
  assert.equal(calls[3].url, "https://example.com/hook?key=abc");
  assert.deepEqual(JSON.parse(calls[3].init.body), { title: "หัวข้อ", recipient: "ทีมบัญชี", body: "เนื้อหา" });

  // DNS rebinding: a hostname that resolves to a private address is refused at send time.
  lookupAnswers.set("example.com", ["10.0.0.7"]);
  const rebind = (await call(asA, "POST", "/api/drafts", { connectorId: wh.id, body: "x" })).json.draft;
  const refused = await call(asA, "POST", "/api/drafts/" + rebind.id + "/send", {});
  assert.equal(refused.status, 400);
  assert.equal(refused.json.draft.status, "error");
  assert.equal(calls.length, 4, "no request leaves when DNS points inside");

  // Draft retention: newest MAX_DRAFTS_PER_USER only.
  for (let i = 0; i < MAX_DRAFTS_PER_USER + 5; i++) {
    env.runtime.store.createDraft("user-a", { connectorId: dc.id, body: "bulk " + i });
  }
  const all = env.runtime.store.listDrafts("user-a");
  assert.equal(all.length, MAX_DRAFTS_PER_USER);
  assert.equal(all[0].body, "bulk " + (MAX_DRAFTS_PER_USER + 4));
});
