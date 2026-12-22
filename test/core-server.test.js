import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCoreRuntime } from "../src/core-server.js";
import { createCoreStore, loadMasterKey, maskSecret } from "../src/core-store.js";
import { createTelegramManager } from "../src/telegram-manager.js";
import { extractIssuedKey } from "../src/core-chat.js";
import { createWebServer } from "../scripts/serve-web.mjs";

const MASTER = "11".repeat(32);
const SYDEAR_A = "sk-syd-usera-secret-key-aaaa";
const SYDEAR_B = "sk-syd-userb-secret-key-bbbb";
const INSTABOX_A = "ibk_usera_secret_key_a1b2";
const INSTABOX_B = "ibk_userb_secret_key_c3d4";
const TG_A = "111111:telegram-token-user-a";
const TG_B = "222222:telegram-token-user-b";

function listen(server) {
  return new Promise(resolve => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
}

function json(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

async function readJson(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

function cookieUser(req) {
  const raw = String(req.headers.cookie || "");
  const match = raw.match(/(?:^|;\s*)sydear_session=([^;]+)/);
  return match ? decodeURIComponent(match[1]) : "";
}

async function startGatewayMock() {
  const calls = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const session = cookieUser(req);
    calls.push({ path: url.pathname, method: req.method, session, auth: req.headers.authorization || "" });
    if (url.pathname === "/v1/auth/me") {
      if (session === "sess-a") return json(res, 200, {
        user_id: "user-a", email: "a@sydear.space", display_name: "ผู้ใช้เอ", credit_balance: 42,
      });
      if (session === "sess-b") return json(res, 200, {
        user_id: "user-b", email: "b@sydear.space", display_name: "ผู้ใช้บี", credit_balance: 7,
      });
      if (session === "sess-banned") return json(res, 200, {
        user_id: "user-banned", banned: true, credit_balance: 0,
      });
      return json(res, 401, { error: "unauthorized" });
    }
    if (url.pathname === "/v1/portal/keys/issue" && req.method === "POST") {
      if (session === "sess-a") return json(res, 200, { key: SYDEAR_A, prefix: "sk-syd-" });
      if (session === "sess-b") return json(res, 200, { api_key: SYDEAR_B });
      return json(res, 401, { error: "unauthorized" });
    }
    if (url.pathname === "/v1/chat/completions" && req.method === "POST") {
      const body = await readJson(req);
      const auth = String(req.headers.authorization || "");
      if (auth !== "Bearer " + SYDEAR_A && auth !== "Bearer " + SYDEAR_B)
        return json(res, 401, { error: { message: "bad key " + auth } });
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write("data: " + JSON.stringify({
        choices: [{ delta: { content: "สวัสดีจาก " + (body.model || "model") }, finish_reason: "stop" }],
      }) + "\n\n");
      res.end("data: [DONE]\n\n");
      return;
    }
    json(res, 404, { error: "missing" });
  });
  const port = await listen(server);
  return { server, port, calls, url: `http://127.0.0.1:${port}` };
}

async function startInstaboxMock() {
  const calls = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const key = req.headers["x-api-key"] || "";
    calls.push({ path: url.pathname, method: req.method, key, auth: req.headers.authorization || "" });
    if (key !== INSTABOX_A && key !== INSTABOX_B)
      return json(res, 401, { error: { code: "unauthenticated" } });
    const machine = {
      id: key === INSTABOX_A ? "m_usera0000000000000000001" : "m_userb0000000000000000001",
      name: "sydear-agent",
      state: "running",
      metadata: { sydear: "agent" },
    };
    if (url.pathname.startsWith("/v1/machines") && req.method === "GET" && !url.pathname.includes("/files")) {
      if (url.pathname === "/v1/machines" || url.pathname.startsWith("/v1/machines?"))
        return json(res, 200, { machines: [machine] });
      return json(res, 200, machine);
    }
    if (url.pathname.endsWith("/exec") && req.method === "POST")
      return json(res, 200, { exitCode: 0, stdout: "ok", stderr: "", timedOut: false });
    if (url.pathname.includes("/files/content"))
      return res.end("file-bytes");
    if (url.pathname.includes("/files") && req.method === "PUT")
      return json(res, 200, { ok: true });
    if (url.pathname.endsWith("/suspend") || url.pathname.endsWith("/wake") ||
        url.pathname.endsWith("/resume") || url.pathname.endsWith("/start"))
      return json(res, 200, { state: "succeeded" });
    if (url.pathname.endsWith("/desktop"))
      return json(res, 200, { installed: false, running: false });
    json(res, 404, { error: { code: "not_found" } });
  });
  const port = await listen(server);
  return { server, port, calls, url: `http://127.0.0.1:${port}` };
}

async function startTelegramMock() {
  const calls = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    calls.push({ path: url.pathname, method: req.method });
    json(res, 200, { ok: true, result: url.pathname.endsWith("/getUpdates") ? [] : true });
  });
  const port = await listen(server);
  return { server, port, calls, url: `http://127.0.0.1:${port}` };
}

async function startCore(t, extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), "sydear-core-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const gateway = extra.gateway || await startGatewayMock();
  const instabox = extra.instabox || await startInstaboxMock();
  const telegram = extra.telegram || await startTelegramMock();
  if (!extra.gateway) t.after(() => gateway.server.close());
  if (!extra.instabox) t.after(() => instabox.server.close());
  if (!extra.telegram) t.after(() => telegram.server.close());

  const runtime = await createCoreRuntime({
    root: process.cwd(),
    dbPath: join(dir, "core.db"),
    keyPath: join(dir, "core.key"),
    env: {
      SYDEAR_CORE_AUTH_MODE: extra.authMode || "gateway",
      SYDEAR_CORE_MASTER_KEY: MASTER,
      SYDEAR_GATEWAY_INTERNAL_URL: gateway.url,
      SYDEAR_INSTABOX_BASE_URL: instabox.url,
      SYDEAR_LOGIN_URL: "https://portal.sydear.space",
      ...extra.env,
    },
    telegramRequest: (url, opts) => fetch(String(url).replace("https://api.telegram.org", telegram.url), opts),
    log: { warn() {}, error() {}, log() {} },
  });
  const port = await listen(runtime.server);
  t.after(() => runtime.close());
  return {
    runtime, port, dir, gateway, instabox, telegram,
    origin: `http://127.0.0.1:${port}`,
    dbPath: join(dir, "core.db"),
  };
}

function headers(origin, cookie, extra = {}) {
  return {
    Origin: origin,
    ...(cookie ? { Cookie: "sydear_session=" + cookie } : {}),
    ...extra,
  };
}

test("maskSecret hides the middle of stored keys", () => {
  assert.equal(maskSecret(INSTABOX_A), "ibk_...a1b2");
  assert.equal(maskSecret(SYDEAR_A).startsWith("sk-syd-..."), true);
  assert.equal(maskSecret(SYDEAR_A).includes("secret"), false);
});

test("extractIssuedKey finds sk-syd keys in common gateway payloads", () => {
  assert.equal(extractIssuedKey({ key: SYDEAR_A }), SYDEAR_A);
  assert.equal(extractIssuedKey({ data: { api_key: SYDEAR_B } }), SYDEAR_B);
});

test("encrypted store isolates users and never writes plaintext secrets", () => {
  const dir = mkdtempSync(join(tmpdir(), "sydear-store-"));
  const dbPath = join(dir, "core.db");
  const store = createCoreStore({ dbPath, masterKey: loadMasterKey({
    env: { SYDEAR_CORE_MASTER_KEY: MASTER }, authMode: "local", keyPath: join(dir, "k"),
    log: { warn() {} },
  }) });
  store.saveSettings("user-a", {
    sydearApiKey: SYDEAR_A, instaboxApiKey: INSTABOX_A, telegramBotToken: TG_A,
    computeProvider: "instabox", model: "glm-5.3-flash",
  });
  store.saveSettings("user-b", { sydearApiKey: SYDEAR_B, instaboxApiKey: INSTABOX_B });
  const pubA = store.getPublic("user-a");
  const pubB = store.getPublic("user-b");
  assert.equal(pubA.hasSydearKey, true);
  assert.equal(pubA.sydearKeyMask.includes("secret"), false);
  assert.equal(JSON.stringify(pubA).includes(SYDEAR_A), false);
  assert.equal(pubB.sydearKeyMask.includes(SYDEAR_A), false);
  assert.equal(store.getPrivate("user-a").sydearApiKey, SYDEAR_A);
  assert.equal(store.getPrivate("user-b").sydearApiKey, SYDEAR_B);
  store.saveSettings("user-a", { sydearApiKey: "" });
  assert.equal(store.getPrivate("user-a").sydearApiKey, SYDEAR_A);
  store.saveSettings("user-a", { clearSydearKey: true });
  assert.equal(store.getPublic("user-a").hasSydearKey, false);
  store.close();
  const dumped = readFileSync(dbPath);
  assert.equal(dumped.includes(SYDEAR_A), false);
  assert.equal(dumped.includes(SYDEAR_B), false);
  assert.equal(dumped.includes(INSTABOX_A), false);
  assert.equal(dumped.includes(TG_A), false);
  rmSync(dir, { recursive: true, force: true });
});

test("static serve:web still returns 404 for /api/me", async t => {
  const server = createWebServer(process.cwd());
  const port = await listen(server);
  t.after(() => server.close());
  assert.equal((await fetch(`http://127.0.0.1:${port}/api/me`)).status, 404);
  assert.equal((await fetch(`http://127.0.0.1:${port}/`)).status, 200);
});

test("core health is public and static allowlist still hides private files", async t => {
  const ctx = await startCore(t, { authMode: "local" });
  const health = await fetch(ctx.origin + "/api/health");
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true, mode: "local" });
  assert.equal((await fetch(ctx.origin + "/")).status, 200);
  assert.equal((await fetch(ctx.origin + "/src/app.js")).status, 200);
  for (const blocked of ["/.env", "/.git/config", "/test/core-server.test.js", "/package.json",
    "/data/sydear-core.db", "/channels/telegram.js"])
    assert.equal((await fetch(ctx.origin + blocked)).status, 404, blocked);
});

test("local auth mode works without cookie and scopes the local owner", async t => {
  const ctx = await startCore(t, { authMode: "local" });
  const me = await fetch(ctx.origin + "/api/me");
  assert.equal(me.status, 200);
  const body = await me.json();
  assert.equal(body.authenticated, true);
  assert.equal(body.userId, "local-owner");
  assert.equal(body.authMode, "local");
});

test("gateway auth maps cookie to user and rejects missing, invalid, banned", async t => {
  const ctx = await startCore(t, { authMode: "gateway" });
  const missing = await fetch(ctx.origin + "/api/me");
  assert.equal(missing.status, 401);
  assert.deepEqual(await missing.json(), {
    error: "unauthorized", loginUrl: "https://portal.sydear.space",
  });
  const invalid = await fetch(ctx.origin + "/api/me", { headers: { Cookie: "sydear_session=nope" } });
  assert.equal(invalid.status, 401);
  const banned = await fetch(ctx.origin + "/api/me", { headers: { Cookie: "sydear_session=sess-banned" } });
  assert.equal(banned.status, 401);
  const ok = await fetch(ctx.origin + "/api/me", { headers: { Cookie: "sydear_session=sess-a" } });
  assert.equal(ok.status, 200);
  const me = await ok.json();
  assert.equal(me.userId, "user-a");
  assert.equal(me.creditBalance, 42);
  assert.equal(me.displayName, "ผู้ใช้เอ");
});

test("CSRF origin check blocks cross-site setting writes", async t => {
  const ctx = await startCore(t, { authMode: "local" });
  const res = await fetch(ctx.origin + "/api/settings", {
    method: "PUT",
    headers: { "Content-Type": "application/json", Origin: "https://evil.example" },
    body: JSON.stringify({ model: "glm-5.2" }),
  });
  assert.equal(res.status, 403);
});

test("users cannot read or overwrite each other's settings or secrets", async t => {
  const ctx = await startCore(t, { authMode: "gateway" });
  const saveA = await fetch(ctx.origin + "/api/settings", {
    method: "PUT",
    headers: headers(ctx.origin, "sess-a", { "Content-Type": "application/json" }),
    body: JSON.stringify({
      sydearApiKey: SYDEAR_A, instaboxApiKey: INSTABOX_A, computeProvider: "instabox",
      instaboxMachineId: "m_usera0000000000000000001",
    }),
  });
  assert.equal(saveA.status, 200);
  const savedA = await saveA.json();
  assert.equal(savedA.hasSydearKey, true);
  assert.equal(JSON.stringify(savedA).includes(SYDEAR_A), false);
  assert.equal(JSON.stringify(savedA).includes(INSTABOX_A), false);

  const settingsB = await fetch(ctx.origin + "/api/settings", {
    headers: { Cookie: "sydear_session=sess-b" },
  });
  const bodyB = await settingsB.json();
  assert.equal(bodyB.hasSydearKey, false);
  assert.equal(bodyB.hasInstaboxKey, false);
  assert.equal(JSON.stringify(bodyB).includes(SYDEAR_A), false);

  await fetch(ctx.origin + "/api/settings", {
    method: "PUT",
    headers: headers(ctx.origin, "sess-b", { "Content-Type": "application/json" }),
    body: JSON.stringify({ sydearApiKey: SYDEAR_B }),
  });
  const againA = await (await fetch(ctx.origin + "/api/settings", {
    headers: { Cookie: "sydear_session=sess-a" },
  })).json();
  assert.equal(againA.sydearKeyMask, savedA.sydearKeyMask);
  assert.equal(ctx.runtime.store.getPrivate("user-a").sydearApiKey, SYDEAR_A);
  assert.equal(ctx.runtime.store.getPrivate("user-b").sydearApiKey, SYDEAR_B);

  const dumped = readFileSync(ctx.dbPath);
  assert.equal(dumped.includes(SYDEAR_A), false);
  assert.equal(dumped.includes(INSTABOX_A), false);
});

test("issue-key stores the gateway key encrypted and returns only a mask", async t => {
  const ctx = await startCore(t, { authMode: "gateway" });
  const res = await fetch(ctx.origin + "/api/gateway/issue-key", {
    method: "POST",
    headers: headers(ctx.origin, "sess-a", { "Content-Type": "application/json" }),
    body: "{}",
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.sydearKeyMask.includes("secret"), false);
  assert.equal(JSON.stringify(body).includes(SYDEAR_A), false);
  assert.equal(ctx.runtime.store.getPrivate("user-a").sydearApiKey, SYDEAR_A);
  assert.equal(ctx.gateway.calls.some(c => c.path === "/v1/portal/keys/issue" && c.session === "sess-a"), true);
});

test("chat proxy streams SSE with the stored user key and redacts failures", async t => {
  const ctx = await startCore(t, { authMode: "gateway" });
  await fetch(ctx.origin + "/api/settings", {
    method: "PUT",
    headers: headers(ctx.origin, "sess-a", { "Content-Type": "application/json" }),
    body: JSON.stringify({ sydearApiKey: SYDEAR_A, model: "glm-5.2" }),
  });
  const res = await fetch(ctx.origin + "/api/gateway/chat", {
    method: "POST",
    headers: headers(ctx.origin, "sess-a", {
      "Content-Type": "application/json",
      Authorization: "Bearer client-should-not-be-used",
    }),
    body: JSON.stringify({ model: "glm-5.2", messages: [{ role: "user", content: "hi" }], stream: true }),
  });
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.match(text, /สวัสดีจาก glm-5.2/);
  assert.match(text, /\[DONE\]/);
  assert.equal(text.includes(SYDEAR_A), false);
  const chatCall = ctx.gateway.calls.find(c => c.path === "/v1/chat/completions");
  assert.equal(chatCall.auth, "Bearer " + SYDEAR_A);

  const other = await fetch(ctx.origin + "/api/gateway/chat", {
    method: "POST",
    headers: headers(ctx.origin, "sess-b", { "Content-Type": "application/json" }),
    body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }),
  });
  assert.equal(other.status, 400);
  const err = await other.json();
  assert.equal(JSON.stringify(err).includes(SYDEAR_A), false);
});

test("compute routes call mocked InstaBox with X-API-Key and never leak the key", async t => {
  const ctx = await startCore(t, { authMode: "gateway" });
  await fetch(ctx.origin + "/api/settings", {
    method: "PUT",
    headers: headers(ctx.origin, "sess-a", { "Content-Type": "application/json" }),
    body: JSON.stringify({
      computeProvider: "instabox", instaboxApiKey: INSTABOX_A,
      instaboxMachineId: "m_usera0000000000000000001",
    }),
  });
  const status = await fetch(ctx.origin + "/api/compute/status", {
    headers: { Cookie: "sydear_session=sess-a" },
  });
  assert.equal(status.status, 200);
  const snap = await status.json();
  assert.equal(snap.provider, "instabox");
  assert.equal(snap.state, "running");
  assert.equal(JSON.stringify(snap).includes(INSTABOX_A), false);

  const exec = await fetch(ctx.origin + "/api/compute/exec", {
    method: "POST",
    headers: headers(ctx.origin, "sess-a", { "Content-Type": "application/json" }),
    body: JSON.stringify({ command: "uname -a" }),
  });
  assert.equal(exec.status, 200);
  assert.equal((await exec.json()).stdout, "ok");

  const write = await fetch(ctx.origin + "/api/compute/write-file", {
    method: "POST",
    headers: headers(ctx.origin, "sess-a", { "Content-Type": "application/json" }),
    body: JSON.stringify({ path: "note.txt", content: "hello" }),
  });
  assert.equal(write.status, 200);

  assert.ok(ctx.instabox.calls.length > 0);
  for (const call of ctx.instabox.calls) {
    assert.equal(call.key, INSTABOX_A);
    assert.equal(call.auth, "");
  }

  const stolen = await fetch(ctx.origin + "/api/compute/status", {
    headers: { Cookie: "sydear_session=sess-b" },
  });
  const stolenBody = await stolen.json();
  assert.notEqual(stolenBody.state, "running");
  assert.equal(JSON.stringify(stolenBody).includes(INSTABOX_A), false);
});

test("telegram manager starts and stops per user without sharing tokens", async t => {
  const telegram = await startTelegramMock();
  t.after(() => telegram.server.close());
  const manager = createTelegramManager({
    request: (url, opts) => fetch(String(url).replace("https://api.telegram.org", telegram.url), opts),
    createChat: async () => ({ content: "ok", toolCalls: [] }),
    log: { error() {} },
  });
  t.after(() => manager.stopAll());

  const a = await manager.startUserBot("user-a", {
    telegramBotToken: TG_A, telegramOwnerId: "101", sydearApiKey: SYDEAR_A, model: "glm-5.3-flash",
  });
  const b = await manager.startUserBot("user-b", {
    telegramBotToken: TG_B, telegramOwnerId: "202", sydearApiKey: SYDEAR_B, model: "glm-5.3-flash",
  });
  assert.equal(a.state, "running");
  assert.equal(b.state, "running");
  await assert.rejects(() => manager.startUserBot("user-c", {
    telegramBotToken: TG_A, telegramOwnerId: "303", sydearApiKey: SYDEAR_A, model: "glm-5.3-flash",
  }), /โทเคน/);
  assert.equal(manager.getUserBotStatus("user-a").state, "running");
  await manager.stopUserBot("user-a");
  assert.equal(manager.getUserBotStatus("user-a").state, "stopped");
  assert.equal(manager.getUserBotStatus("user-b").state, "running");
  const dumped = JSON.stringify(manager.getUserBotStatus("user-b"));
  assert.equal(dumped.includes(TG_B), false);
  assert.equal(dumped.includes(SYDEAR_B), false);
});

test("settings toggle starts and stops that user's telegram bot", async t => {
  const ctx = await startCore(t, { authMode: "gateway" });
  const started = await fetch(ctx.origin + "/api/settings", {
    method: "PUT",
    headers: headers(ctx.origin, "sess-a", { "Content-Type": "application/json" }),
    body: JSON.stringify({
      sydearApiKey: SYDEAR_A,
      telegramBotToken: TG_A,
      telegramOwnerId: "101",
      telegramEnabled: true,
    }),
  });
  assert.equal(started.status, 200);
  const body = await started.json();
  assert.equal(body.telegram.state, "running");
  assert.equal(JSON.stringify(body).includes(TG_A), false);

  const stopped = await fetch(ctx.origin + "/api/settings", {
    method: "PUT",
    headers: headers(ctx.origin, "sess-a", { "Content-Type": "application/json" }),
    body: JSON.stringify({ telegramEnabled: false }),
  });
  assert.equal((await stopped.json()).telegram.state, "stopped");
});

test("chat proxy accepts large multimodal image bodies (over the old 1 MB limit)", async t => {
  const ctx = await startCore(t, { authMode: "gateway" });
  await fetch(ctx.origin + "/api/settings", {
    method: "PUT",
    headers: headers(ctx.origin, "sess-a", { "Content-Type": "application/json" }),
    body: JSON.stringify({ sydearApiKey: SYDEAR_A, model: "glm-5.2" }),
  });
  const dataUrl = "data:image/png;base64," + "A".repeat(2_000_000);
  const res = await fetch(ctx.origin + "/api/gateway/chat", {
    method: "POST",
    headers: headers(ctx.origin, "sess-a", { "Content-Type": "application/json" }),
    body: JSON.stringify({ model: "glm-5.2", stream: true, messages: [{ role: "user", content: [
      { type: "text", text: "ดูรูป" }, { type: "image_url", image_url: { url: dataUrl } }] }] }),
  });
  assert.equal(res.status, 200);
  assert.match(await res.text(), /\[DONE\]/);
  const tooBig = await fetch(ctx.origin + "/api/gateway/chat", {
    method: "POST",
    headers: headers(ctx.origin, "sess-a", { "Content-Type": "application/json" }),
    body: JSON.stringify({ messages: [{ role: "user", content: "x".repeat(8_100_000) }] }),
  });
  assert.equal(tooBig.status, 413);
});
