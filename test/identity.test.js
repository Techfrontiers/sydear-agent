import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCoreRuntime } from "../src/core-server.js";
import { createCoreStore, loadMasterKey } from "../src/core-store.js";
import { ToolRegistry } from "../src/tools.js";
import { runTurn } from "../src/agent.js";
import { registerComputeTools } from "../src/compute.js";
import {
  ACCOUNT_STATUS_DESCRIPTION, AGENT_NAME_MAX_CHARS, AGENT_PERSONA_MAX_CHARS, DEFAULT_AGENT_NAME,
  approxThb, bangkokIso, identitySystemPrompt, normalizeAgentName, normalizeAgentPersona,
  normalizeIdentity, registerAccountStatusTool,
} from "../src/identity.js";

const MASTER = "44".repeat(32);
const KEY_A = "sk-syd-identity-usera-secret-0001";
const IBK_A = "ibk_identity_usera_secret_0001";
const TG_A = "333333:identity-telegram-token-a";
const COOKIE_A = "sess-identity-a-cookie-value";
const COOKIE_B = "sess-identity-b-cookie-value";

// ---------- pure helpers ----------

test("identity: name and persona are trimmed, capped, and default safely", () => {
  assert.equal(DEFAULT_AGENT_NAME, "SYDEAR Agent");
  assert.equal(normalizeAgentName(undefined), "SYDEAR Agent");
  assert.equal(normalizeAgentName("   "), "SYDEAR Agent");
  assert.equal(normalizeAgentName("  แพนด้า  "), "แพนด้า");
  assert.equal(normalizeAgentName("a\nb\t c"), "a b c");
  assert.equal(normalizeAgentName("x".repeat(100)).length, AGENT_NAME_MAX_CHARS);
  assert.equal(AGENT_NAME_MAX_CHARS, 40);
  assert.equal(normalizeAgentPersona(null), "");
  assert.equal(normalizeAgentPersona("  ตอบกระชับ  "), "ตอบกระชับ");
  assert.equal(normalizeAgentPersona("ก".repeat(900)).length, AGENT_PERSONA_MAX_CHARS);
  assert.equal(AGENT_PERSONA_MAX_CHARS, 500);
  assert.deepEqual(normalizeIdentity({ agent_name: " N ", agent_persona: " P " }), { agentName: "N", agentPersona: "P" });
  assert.deepEqual(normalizeIdentity({}), { agentName: "SYDEAR Agent", agentPersona: "" });
});

test("identity: SPU to baht approximation and Bangkok time", () => {
  assert.equal(approxThb(10000), 1);
  assert.equal(approxThb(12345), 1.23);
  assert.equal(approxThb(15000), 1.5);
  assert.equal(approxThb(0), 0);
  assert.equal(approxThb("25000"), 2.5);
  assert.equal(approxThb(null), null);
  assert.equal(approxThb(undefined), null);
  assert.equal(approxThb("abc"), null);
  assert.equal(bangkokIso(new Date("2026-12-22T22:32:10.456Z")), "2026-12-23T05:32:10+07:00");
});

test("identity: system prompt carries identity, persona, runtime context, capabilities and routing rule", () => {
  const now = new Date("2026-12-22T22:32:00Z");
  const full = identitySystemPrompt({
    agentName: "แพนด้า", agentPersona: "ตอบกระชับ เป็นกันเอง", email: "me@sydear.space",
    model: "qwen4-35b-a3b", now,
  });
  assert.match(full, /คุณคือ แพนด้า/);
  assert.ok(full.includes("https://agent.sydear.space"));
  assert.ok(full.includes("ตอบกระชับ เป็นกันเอง"));
  assert.ok(full.includes("me@sydear.space"));
  assert.ok(full.includes("qwen4-35b-a3b"));
  assert.ok(full.includes("2026-12-23 05:32 (Asia/Bangkok, UTC+7)"));
  for (const word of ["Auto-learning", "Skills Library", "Scheduled Routines", "Background Jobs",
    "Connector Hub", "Draft-and-Confirm", "InstaBox", "compute_*", "account_status"])
    assert.ok(full.includes(word), word);
  assert.match(full, /ห้ามเรียก compute_status เพื่อดูเครดิต/);

  const bare = identitySystemPrompt({ now });
  assert.match(bare, /คุณคือ SYDEAR Agent/);
  assert.ok(!bare.includes("บุคลิกและสไตล์"), "no persona line when empty");
  assert.ok(!bare.includes("ผู้ใช้ที่ล็อกอิน"), "no email when unknown");

  const server = identitySystemPrompt({ agentName: "A", model: "m", now, withTools: false });
  assert.ok(!server.includes("account_status"), "server-side runs have no tools");
});

test("account_status tool is local, read-only and runs through the agent loop without approval", async () => {
  const registry = new ToolRegistry();
  const descriptor = registerAccountStatusTool(registry, {
    getStatus: async () => ({ email: "a@b.c", credit_balance_spu: 20000, approx_thb: 2 }),
    getActiveModel: () => "qwen4-35b-a3b",
  });
  assert.equal(descriptor.kind, "local");
  assert.equal(descriptor.readOnly, true);
  assert.equal(descriptor.endpoint, null);
  const schema = registry.schemas().find(s => s.function.name === "account_status").function;
  assert.equal(schema.description, ACCOUNT_STATUS_DESCRIPTION);
  assert.match(schema.description, /เครดิตเหลือเท่าไหร่/);
  assert.match(schema.description, /compute_status/);

  const approvals = [];
  let round = 0;
  const result = await runTurn({
    registry, history: [], system: "s", text: "เครดิตเหลือเท่าไหร่",
    approve: async (name, _args, d) => { approvals.push([name, d.kind, d.readOnly]); return d.kind === "local"; },
    chat: async ({ messages }) => {
      if (round++ === 0) return { content: "", toolCalls: [{ id: "c1", name: "account_status", arguments: "{}" }] };
      const tool = messages.at(-1);
      assert.equal(tool.role, "tool");
      const data = JSON.parse(tool.content);
      assert.equal(data.credit_balance_spu, 20000);
      assert.equal(data.active_model, "qwen4-35b-a3b");
      return { content: "เหลือ 20,000 SPU" };
    },
  });
  assert.equal(result.content, "เหลือ 20,000 SPU");
  assert.deepEqual(approvals, [["account_status", "local", true]]);
});

test("account_status in static mode returns a clean fallback without any Gateway call", async () => {
  const registry = new ToolRegistry();
  registerAccountStatusTool(registry, { getStatus: null, getActiveModel: () => "glm-5.3-flash", getAgentName: () => "บอทของฉัน" });
  const out = JSON.parse(await registry.call("account_status", "{}"));
  assert.equal(out.mode, "static");
  assert.equal(out.agent_name, "บอทของฉัน");
  assert.equal(out.active_model, "glm-5.3-flash");
  assert.match(out.note, /agent\.sydear\.space/);
  assert.equal("credit_balance_spu" in out, false);
});

test("account_status failures surface as a tool error without leaking tokens", async () => {
  const registry = new ToolRegistry();
  registerAccountStatusTool(registry, { getStatus: async () => { throw new Error("ดูสถานะบัญชีไม่สำเร็จ Bearer sk-syd-leak-123456"); } });
  const out = await registry.call("account_status", "{}");
  assert.match(out, /ทำงานพลาด/);
  assert.ok(!out.includes("sk-syd-leak"));
});

test("compute_status description is scoped to InstaBox and points credits to account_status", () => {
  const registry = new ToolRegistry();
  registerComputeTools(registry, { id: "instabox", endpoint: "instabox", status: async () => ({}) });
  const desc = registry.schemas().find(s => s.function.name === "compute_status").function.description;
  assert.match(desc, /InstaBox/);
  assert.match(desc, /ไม่ใช่เครดิต/);
  assert.match(desc, /account_status/);
});

// ---------- store ----------

function makeStore(dir) {
  return createCoreStore({
    dbPath: join(dir, "core.db"),
    masterKey: loadMasterKey({ env: { SYDEAR_CORE_MASTER_KEY: MASTER }, authMode: "local", keyPath: join(dir, "k"), log: { warn() {} } }),
  });
}

test("store: identity defaults, partial updates, caps, per-user isolation and persistence", () => {
  const dir = mkdtempSync(join(tmpdir(), "sydear-identity-store-"));
  let store = makeStore(dir);
  try {
    assert.deepEqual(store.getIdentity("u1"), { agentName: "SYDEAR Agent", agentPersona: "" });
    store.saveIdentity("u1", { agentName: "  แพนด้า  ", agentPersona: "  ตอบสั้น  " });
    assert.deepEqual(store.getIdentity("u1"), { agentName: "แพนด้า", agentPersona: "ตอบสั้น" });
    // Partial update keeps the other field.
    store.saveIdentity("u1", { agentName: "มีนา" });
    assert.deepEqual(store.getIdentity("u1"), { agentName: "มีนา", agentPersona: "ตอบสั้น" });
    // Empty name resets to the default; empty persona clears.
    store.saveIdentity("u1", { agentName: "", agentPersona: "" });
    assert.deepEqual(store.getIdentity("u1"), { agentName: "SYDEAR Agent", agentPersona: "" });
    // Caps.
    store.saveIdentity("u1", { agentName: "n".repeat(90), agentPersona: "p".repeat(900) });
    assert.equal(store.getIdentity("u1").agentName.length, 40);
    assert.equal(store.getIdentity("u1").agentPersona.length, 500);
    // Isolation.
    store.saveIdentity("u2", { agentName: "ของยูสเซอร์สอง" });
    assert.equal(store.getIdentity("u2").agentName, "ของยูสเซอร์สอง");
    assert.equal(store.getIdentity("u1").agentName.length, 40);
    assert.equal(store.getIdentity("u3").agentName, "SYDEAR Agent");
    // Secret-looking persona is rejected and nothing changes.
    assert.throws(() => store.saveIdentity("u2", { agentPersona: "api key is sk-syd-abcdef1234567890" }),
      err => err.status === 400);
    assert.equal(store.getIdentity("u2").agentPersona, "");
    // Persistence across reopen.
    store.close();
    store = makeStore(dir);
    assert.equal(store.getIdentity("u2").agentName, "ของยูสเซอร์สอง");
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("store: an existing database without the identity table upgrades in place", () => {
  const dir = mkdtempSync(join(tmpdir(), "sydear-identity-upgrade-"));
  try {
    const first = makeStore(dir);
    first.saveSettings("old-user", { model: "glm-5.3-flash" });
    first.close();
    const again = makeStore(dir);
    assert.equal(again.getPublic("old-user").model, "glm-5.3-flash");
    assert.equal(again.getIdentity("old-user").agentName, "SYDEAR Agent");
    again.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---------- Core API ----------

const listen = server => new Promise(resolve => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
const json = (res, status, body) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)); };

// Mutable Gateway double: sessions -> user rows, plus a recorder for chat bodies.
async function startGateway(t, users) {
  const state = { users, chatBodies: [], meCalls: [] };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const cookie = /sydear_session=([^;]+)/.exec(req.headers.cookie || "")?.[1] || "";
    if (url.pathname === "/v1/auth/me") {
      state.meCalls.push(cookie);
      const row = state.users[cookie];
      return row ? json(res, 200, row) : json(res, 401, { error: "unauthorized" });
    }
    if (url.pathname === "/v1/chat/completions") {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      state.chatBodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write("data: " + JSON.stringify({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }) + "\n\n");
      return res.end("data: [DONE]\n\n");
    }
    json(res, 404, { error: "missing" });
  });
  const port = await listen(server);
  t.after(() => server.close());
  state.url = "http://127.0.0.1:" + port;
  return state;
}

async function startCore(t, { gateway, authMode = "gateway", ...extra } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "sydear-identity-core-"));
  const runtime = await createCoreRuntime({
    root: process.cwd(),
    dbPath: join(dir, "core.db"), keyPath: join(dir, "core.key"),
    env: {
      SYDEAR_CORE_AUTH_MODE: authMode, SYDEAR_CORE_MASTER_KEY: MASTER,
      ...(gateway ? { SYDEAR_GATEWAY_INTERNAL_URL: gateway.url } : {}),
    },
    startRoutines: false,
    log: { warn() {}, error() {}, log() {} },
    ...extra,
  });
  const port = await listen(runtime.server);
  t.after(async () => { await runtime.close(); rmSync(dir, { recursive: true, force: true }); });
  const origin = "http://127.0.0.1:" + port;
  const call = async (cookie, method, path, body, { origin: o = origin } = {}) => {
    const res = await fetch(origin + path, {
      method,
      headers: {
        ...(method === "GET" ? {} : { Origin: o, "Content-Type": "application/json" }),
        ...(cookie ? { Cookie: "sydear_session=" + cookie } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch { /* keep text */ }
    return { status: res.status, headers: res.headers, json: data, text };
  };
  return { runtime, origin, call, dir };
}

const USERS = () => ({
  [COOKIE_A]: { user_id: "user-a", email: "a@sydear.space", display_name: "เอ", credit_balance: 123456 },
  [COOKIE_B]: { user_id: "user-b", email: "b@sydear.space", display_name: "บี", credit_balance: 7 },
});

test("Core API: /api/identity requires login, enforces origin, caps lengths and isolates users", async t => {
  const gateway = await startGateway(t, USERS());
  const { call } = await startCore(t, { gateway });

  assert.equal((await call("", "GET", "/api/identity")).status, 401);
  assert.equal((await call("bogus", "GET", "/api/identity")).status, 401);
  assert.equal((await call("", "PUT", "/api/identity", { agent_name: "x" })).status, 401);
  assert.equal((await call(COOKIE_A, "PUT", "/api/identity", { agent_name: "x" }, { origin: "https://evil.example" })).status, 403);

  const initial = await call(COOKIE_A, "GET", "/api/identity");
  assert.equal(initial.status, 200);
  assert.equal(initial.headers.get("cache-control"), "no-store");
  assert.deepEqual(initial.json, { agent_name: "SYDEAR Agent", agent_persona: "" });

  const saved = await call(COOKIE_A, "PUT", "/api/identity", { agent_name: "  แพนด้า  ", agent_persona: "  ตอบกระชับ เป็นกันเอง  " });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.json, { agent_name: "แพนด้า", agent_persona: "ตอบกระชับ เป็นกันเอง" });
  assert.deepEqual((await call(COOKIE_A, "GET", "/api/identity")).json, saved.json);
  // Another user (another device cookie) is untouched.
  assert.deepEqual((await call(COOKIE_B, "GET", "/api/identity")).json, { agent_name: "SYDEAR Agent", agent_persona: "" });

  // Partial PUT keeps the other field; camelCase is accepted as an alias.
  assert.deepEqual((await call(COOKIE_A, "PUT", "/api/identity", { agentName: "มีนา" })).json,
    { agent_name: "มีนา", agent_persona: "ตอบกระชับ เป็นกันเอง" });
  // Caps.
  const capped = await call(COOKIE_B, "PUT", "/api/identity", { agent_name: "n".repeat(100), agent_persona: "ก".repeat(800) });
  assert.equal(capped.json.agent_name.length, 40);
  assert.equal(capped.json.agent_persona.length, 500);
  // null resets to defaults; wrong types and secrets are refused.
  assert.deepEqual((await call(COOKIE_B, "PUT", "/api/identity", { agent_name: null, agent_persona: null })).json,
    { agent_name: "SYDEAR Agent", agent_persona: "" });
  assert.equal((await call(COOKIE_B, "PUT", "/api/identity", { agent_name: 42 })).status, 400);
  assert.equal((await call(COOKIE_B, "PUT", "/api/identity", { agent_persona: { a: 1 } })).status, 400);
  const secret = await call(COOKIE_B, "PUT", "/api/identity", { agent_persona: "password: hunter2hunter2" });
  assert.equal(secret.status, 400);
  assert.equal((await call(COOKIE_A, "GET", "/api/identity")).json.agent_name, "มีนา");
});

test("Core API: /api/account-status is authenticated, live, derived and secret-free", async t => {
  const gateway = await startGateway(t, USERS());
  const { call, runtime } = await startCore(t, { gateway });

  for (const cookie of ["", "unknown-cookie"]) {
    const denied = await call(cookie, "GET", "/api/account-status");
    assert.equal(denied.status, 401);
    assert.equal(denied.json.error, "unauthorized");
  }

  const first = await call(COOKIE_A, "GET", "/api/account-status");
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("cache-control"), "no-store");
  const s = first.json;
  assert.equal(s.email, "a@sydear.space");
  assert.equal(s.user_id, "user-a");
  assert.equal(s.credit_balance_spu, 123456);
  assert.equal(s.approx_thb, 12.35);
  assert.equal(s.thb_note, "10,000 SPU ≈ 1 บาท");
  assert.equal(s.console_url, "https://sydear.space/console/");
  assert.equal(s.agent_name, "SYDEAR Agent");
  assert.equal(s.agent_persona, "");
  assert.deepEqual(s.features, {
    memories_count: 0, skills_count: 0, routines_enabled: 0, routines_total: 0, active_jobs_count: 0,
    connectors_count: 0, has_gateway_key: false, has_instabox_key: false, telegram_connected: false,
  });
  assert.match(s.server_time_bangkok, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+07:00$/);
  assert.ok(Math.abs(Date.parse(s.server_time_bangkok) - Date.now()) < 10_000);
  assert.ok(gateway.meCalls.includes(COOKIE_A), "balance read with the user's own session cookie");

  // Live: a changed Gateway balance is visible on the very next request.
  gateway.users[COOKIE_A].credit_balance = 5000;
  const live = (await call(COOKIE_A, "GET", "/api/account-status")).json;
  assert.equal(live.credit_balance_spu, 5000);
  assert.equal(live.approx_thb, 0.5);
  // String balances are coerced; unavailable balances are null, not zero.
  gateway.users[COOKIE_A].credit_balance = "25000";
  assert.equal((await call(COOKIE_A, "GET", "/api/account-status")).json.credit_balance_spu, 25000);
  delete gateway.users[COOKIE_A].credit_balance;
  const missing = (await call(COOKIE_A, "GET", "/api/account-status")).json;
  assert.equal(missing.credit_balance_spu, null);
  assert.equal(missing.approx_thb, null);
  gateway.users[COOKIE_A].credit_balance = 123456;

  // Each user only sees their own account.
  const b = (await call(COOKIE_B, "GET", "/api/account-status")).json;
  assert.equal(b.user_id, "user-b");
  assert.equal(b.credit_balance_spu, 7);
  assert.equal(b.approx_thb, 0);

  // Feature counts and identity reflect stored data.
  const store = runtime.store;
  await call(COOKIE_A, "PUT", "/api/identity", { agent_name: "แพนด้า", agent_persona: "ตอบสั้น" });
  store.createMemory("user-a", { text: "ผู้ใช้ชอบคำตอบสั้น" });
  store.createMemory("user-a", { text: "ผู้ใช้อยู่ที่กรุงเทพ" });
  store.createMemory("user-b", { text: "ของคนอื่น" });
  store.createSkill("user-a", { name: "สรุป", instructions: "สรุปให้สั้น" });
  store.createRoutine("user-a", { name: "r1", prompt: "p", scheduleType: "interval", scheduleValue: "1h" });
  const { routine: r2 } = store.createRoutine("user-a", { name: "r2", prompt: "p", scheduleType: "interval", scheduleValue: "1h" });
  store.updateRoutine("user-a", r2.id, { enabled: false });
  store.createJob("user-a", { title: "j", prompt: "p" });
  store.createConnector("user-a", { type: "webhook", name: "w", secret: "https://example.com/hook/1" });
  store.saveSettings("user-a", { sydearApiKey: KEY_A, instaboxApiKey: IBK_A, telegramBotToken: TG_A });
  const rich = await call(COOKIE_A, "GET", "/api/account-status");
  assert.equal(rich.json.agent_name, "แพนด้า");
  assert.equal(rich.json.agent_persona, "ตอบสั้น");
  assert.deepEqual(rich.json.features, {
    memories_count: 2, skills_count: 1, routines_enabled: 1, routines_total: 2, active_jobs_count: 1,
    connectors_count: 1, has_gateway_key: true, has_instabox_key: true, telegram_connected: false,
  });

  // Security invariant: no key, token, cookie, connector secret or master key in the payload.
  for (const forbidden of [KEY_A, IBK_A, TG_A, COOKIE_A, COOKIE_B, MASTER, "https://example.com/hook/1", "sydear_session"])
    assert.ok(!rich.text.includes(forbidden), "leaked: " + forbidden);
  assert.ok(!/api[_-]?key|token|password|secret|cookie/i.test(Object.keys(rich.json).concat(Object.keys(rich.json.features)).join(" ").replace(/has_gateway_key|has_instabox_key/g, "")));
});

test("Core API: local auth mode answers /api/account-status with a null balance", async t => {
  const { call } = await startCore(t, { authMode: "local" });
  const res = await call("", "GET", "/api/account-status");
  assert.equal(res.status, 200);
  assert.equal(res.json.credit_balance_spu, null);
  assert.equal(res.json.approx_thb, null);
  assert.equal(res.json.user_id, "local-owner");
});

test("server-side routine and background-job prompts carry the user's identity and persona", async t => {
  const gateway = await startGateway(t, USERS());
  const { call, runtime } = await startCore(t, { gateway });
  runtime.store.saveSydearKey("user-a", KEY_A);
  await call(COOKIE_A, "PUT", "/api/identity", { agent_name: "แพนด้า", agent_persona: "ตอบกระชับ" });

  const { routine } = runtime.store.createRoutine("user-a", { name: "สรุปเช้า", prompt: "สรุปข่าว", scheduleType: "interval", scheduleValue: "1h" });
  const ran = await call(COOKIE_A, "POST", "/api/routines/" + routine.id + "/run", {});
  assert.equal(ran.status, 200);
  const created = await call(COOKIE_A, "POST", "/api/jobs", { title: "งานยาว", prompt: "ค้นข้อมูล" });
  assert.equal(created.status, 202);
  await runtime.jobs.whenIdle();

  assert.equal(gateway.chatBodies.length, 2);
  for (const body of gateway.chatBodies) {
    const system = body.messages[0].content;
    assert.match(system, /คุณคือ แพนด้า/);
    assert.ok(system.includes("ตอบกระชับ"));
    assert.ok(!system.includes("account_status"), "no tool rules for tool-less server runs");
    assert.ok(system.includes("Asia/Bangkok"));
  }
  assert.match(gateway.chatBodies[0].messages[0].content, /สรุปเช้า/);
  assert.match(gateway.chatBodies[1].messages[0].content, /งานยาว/);
});

test("identity UI wiring: Thai section exists in the settings modal and app registers account_status", () => {
  const html = readFileSync("index.html", "utf8");
  for (const text of ["ตัวตนของผู้ช่วย", "ชื่อผู้ช่วย", "บุคลิกหรือสไตล์การตอบ (ไม่บังคับ)",
    "เช่น ตอบกระชับ เป็นกันเอง ใช้ภาษาไทยเป็นหลัก", "บันทึกตัวตนของผู้ช่วย"])
    assert.ok(html.includes(text), text);
  assert.match(html, /id="agentName"[^>]*placeholder="SYDEAR Agent"/);
  assert.match(html, /id="agentPersona"[^>]*maxlength="500"/);
  const app = readFileSync("src/app.js", "utf8");
  assert.match(app, /registerAccountStatusTool\(registry/);
  assert.match(app, /identitySystemPrompt\(/);
});

test("identity: default prompts speak like a sharp agent, not a canned assistant (web, tool-less runs, Telegram)", async () => {
  const { SMART_AGENT_STYLE_RULES, SMART_AGENT_TOOL_FIRST_RULE, telegramSystemPrompt } = await import("../src/identity.js");
  const { readFileSync } = await import("node:fs");
  const web = identitySystemPrompt({ agentName: "แพนด้า", email: "me@sydear.space", model: "m" });
  const server = identitySystemPrompt({ agentName: "แพนด้า", withTools: false });
  const telegram = telegramSystemPrompt({});
  for (const prompt of [web, server, telegram]) {
    assert.ok(prompt.includes(SMART_AGENT_STYLE_RULES), "smart-agent style rules present");
    assert.match(prompt, /AI Agent/);
    assert.match(prompt, /ไม่ใช่ผู้ช่วยแบบสคริปต์คอลเซ็นเตอร์/);
    assert.match(prompt, /ห้ามเปิดด้วยประโยคสำเร็จรูป/);
    assert.match(prompt, /ห้ามไล่รายการความสามารถหรือฟีเจอร์ของแพลตฟอร์มเป็นข้อๆ/);
    assert.match(prompt, /ห้ามแปะลิงก์ https:\/\/agent\.sydear\.space/);
    assert.match(prompt, /ห้ามปิดท้ายทุกคำตอบด้วยประโยคเติม เช่น "วันนี้ให้ช่วยอะไรดีครับ\?"/);
    assert.match(prompt, /😊/);
    assert.match(prompt, /"คุณคือใคร" ให้ตอบสั้น มั่นใจ ใน 1–2 ประโยค/);
    assert.match(prompt, /ลงมือทำก่อนเล่า/);
    assert.match(prompt, /ให้ทำตามบุคลิกนั้นเป็นอันดับแรก/);
    assert.doesNotMatch(prompt, /ผู้ช่วย AI บนแพลตฟอร์ม/, "old assistant framing removed");
  }
  // Tool-first only where tools exist.
  for (const prompt of [web, telegram]) assert.ok(prompt.includes(SMART_AGENT_TOOL_FIRST_RULE));
  assert.ok(!server.includes(SMART_AGENT_TOOL_FIRST_RULE));
  assert.match(web, /connector_draft\) ให้เรียกเครื่องมือนั้นทันที/);
  // Existing facts and routing rules survive.
  assert.match(web, /คุณคือ แพนด้า/);
  assert.ok(web.includes("me@sydear.space") && web.includes("Asia/Bangkok"));
  assert.match(web, /ให้เรียกเครื่องมือ account_status ห้ามเรียก compute_status เพื่อดูเครดิต/);
  // A saved persona is still injected and marked as the first priority.
  const custom = identitySystemPrompt({ agentPersona: "พูดกันเองแบบเพื่อน" });
  assert.match(custom, /ใช้เป็นแนวทางการตอบเป็นอันดับแรก[^\n]*พูดกันเองแบบเพื่อน/);
  assert.ok(custom.indexOf("พูดกันเองแบบเพื่อน") < custom.indexOf(SMART_AGENT_STYLE_RULES));
  // The default-on bundled greeting skill no longer asks for the canned closer.
  const hello = JSON.parse(readFileSync(new URL("../skills/hello-thai/skill.json", import.meta.url), "utf8"));
  assert.doesNotMatch(hello.systemPrompt, /แล้วถามว่าวันนี้ให้ช่วยอะไร/);
});
