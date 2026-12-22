import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runTurn } from "../src/agent.js";
import { MODELS, streamChat, GATEWAY_BASE } from "../src/gateway.js";
import { createProvider, resolveProviderConfig } from "../src/provider.js";
import { assertProviderUrl, assertSafeDestination } from "../src/safe-url.js";
import { readTimeouts, DEFAULT_LLM_TIMEOUT_MS, DEFAULT_TOOL_TIMEOUT_MS, DEFAULT_TURN_TIMEOUT_MS } from "../src/timeouts.js";
import { redactSecrets } from "../src/secrets.js";
import {
  createComputeProvider, createNoneProvider, normalizeWorkspacePath,
  registerComputeTools,
} from "../src/compute.js";
import { createInstaboxProvider, INSTABOX_BASE } from "../src/compute-instabox.js";
import { ToolRegistry } from "../src/tools.js";
import { createBot } from "../channels/telegram.js";

const KEY = "ibk_test_secret_key_value";
const MACHINE = { id: "m_sydearagent00000000000001", name: "sydear-agent", state: "running" };

function sse(delta) {
  return new Response("data: " + JSON.stringify({ choices: [{ delta, finish_reason: "stop" }] }) +
    "\n\ndata: [DONE]\n");
}

test("provider adapter keeps SYDEAR default, streams, classifies errors, redacts keys", async t => {
  assert.equal(GATEWAY_BASE, "https://sydear.space/v1");
  const provider = createProvider({
    apiKey: "gateway-secret", timeoutMs: 1000,
    lookup: async () => ["1.1.1.1"],
    fetchImpl: async (url, opts) => {
      assert.equal(url, "https://sydear.space/v1/chat/completions");
      assert.equal(opts.headers.Authorization, "Bearer gateway-secret");
      assert.equal(opts.redirect, "error");
      return sse({ content: "สวัสดี" });
    },
  });
  const result = await provider.chat({ modelId: MODELS[0], messages: [] });
  assert.equal(result.content, "สวัสดี");
  assert.equal((await provider.listModels())[0].modelId, MODELS[0]);

  const cases = [
    [401, "auth", /คีย์ไม่ถูกต้อง/],
    [402, "quota", /เครดิตคงเหลือไม่เพียงพอ/],
    [429, "rate_limit", /เรียกถี่เกินเพดาน/],
    [500, "upstream", /เกตเวย์ตอบกลับผิดพลาด \(500\)/],
  ];
  for (const [status, kind, pattern] of cases) {
    const failing = createProvider({
      apiKey: "gateway-secret", lookup: async () => ["1.1.1.1"],
      fetchImpl: async () => Response.json({ error: { message: "gateway-secret leaked" } }, { status }),
    });
    await assert.rejects(failing.chat({ modelId: MODELS[0], messages: [] }), err => {
      assert.equal(err.kind, kind);
      assert.match(err.message, pattern);
      assert.equal(err.message.includes("gateway-secret"), false);
      return true;
    });
  }
});

test("custom base URL validation, SSRF, redirect, and origin confirm", async () => {
  assert.throws(() => assertProviderUrl("http://example.com/v1"), /HTTPS/);
  assert.throws(() => assertProviderUrl("https://user:pass@example.com/v1"), /คีย์/);
  assert.throws(() => assertProviderUrl("https://127.0.0.1/v1"), /ภายใน|metadata/);
  assert.throws(() => resolveProviderConfig({
    SYDEAR_PROVIDER: "custom", SYDEAR_BASE_URL: "https://llm.example/v1",
  }), /ยืนยันปลายทาง/);
  const cfg = resolveProviderConfig({
    SYDEAR_PROVIDER: "custom",
    SYDEAR_BASE_URL: "https://llm.example/v1",
    SYDEAR_CONFIRMED_ORIGIN: "https://llm.example",
    SYDEAR_CUSTOM_API_KEY: "custom-secret",
  });
  assert.equal(cfg.id, "custom");
  await assert.rejects(assertSafeDestination("https://llm.example/v1", {
    lookup: async () => ["10.0.0.8"],
  }), /ภายใน/);

  const redirected = createProvider({
    id: "custom", baseUrl: "https://llm.example/v1", apiKey: "custom-secret",
    lookup: async () => ["1.1.1.1"],
    fetchImpl: async () => new Response(null, { status: 302, headers: { Location: "https://evil.example/" } }),
  });
  await assert.rejects(redirected.chat({ modelId: "x", messages: [] }), /เปลี่ยนเส้นทาง|เชื่อมต่อปลายทางไม่สำเร็จ/);
});

test("unified timeouts: LLM, tool, turn, env bounds, web and telegram defaults", async () => {
  assert.deepEqual(readTimeouts({}), {
    llmMs: DEFAULT_LLM_TIMEOUT_MS, toolMs: DEFAULT_TOOL_TIMEOUT_MS, turnMs: DEFAULT_TURN_TIMEOUT_MS,
  });
  assert.equal(DEFAULT_LLM_TIMEOUT_MS, 90_000);
  assert.equal(DEFAULT_TOOL_TIMEOUT_MS, 180_000);
  assert.equal(DEFAULT_TURN_TIMEOUT_MS, 600_000);
  assert.equal(readTimeouts({ SYDEAR_LLM_TIMEOUT_MS: "-1" }).llmMs, 90_000);
  assert.equal(readTimeouts({ SYDEAR_TOOL_TIMEOUT_MS: "0" }).toolMs, 180_000);
  assert.equal(readTimeouts({ SYDEAR_TURN_TIMEOUT_MS: "99999999" }).turnMs, 1_800_000);
  assert.equal(readTimeouts({ SYDEAR_LLM_TIMEOUT_MS: "15000" }).llmMs, 15_000);

  await assert.rejects(streamChat({
    apiKey: "mock", model: MODELS[0], messages: [], timeoutMs: 20,
    lookup: async () => ["1.1.1.1"],
    fetchImpl: (_url, opts) => new Promise((_resolve, reject) => {
      opts.signal.addEventListener("abort", () => reject(opts.signal.reason), { once: true });
    }),
  }), /ตอบช้าเกินกำหนด/);

  const registry = new ToolRegistry();
  registry.register("hang", { name: "hang", description: "", parameters: { type: "object" } },
    (_args, signal) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }));
  await assert.rejects(runTurn({
    registry, history: [], system: "s", text: "x", approve: () => true,
    timeouts: { llmMs: 1000, toolMs: 20, turnMs: 5000 },
    chat: ({ messages }) => messages.at(-1).role === "tool" ? { content: "done" } :
      { toolCalls: [{ id: "1", name: "hang", arguments: "{}" }] },
  }), /เครื่องมือหรือเครื่องใช้เวลานานเกินกำหนด/);

  await assert.rejects(runTurn({
    registry: new ToolRegistry(), history: [], system: "s", text: "x",
    timeouts: { llmMs: 5000, toolMs: 1000, turnMs: 30 },
    chat: ({ signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }),
  }), /งานนี้ใช้เวลานานเกินกำหนด/);
});

test("ComputeProvider none is default, Thai status, no compute tools", async () => {
  const none = createComputeProvider({ provider: "none" });
  assert.equal(none.id, "none");
  assert.deepEqual(await none.status(), {
    provider: "none", state: "unavailable", hasDesktop: false, detail: "ยังไม่ได้เชื่อมต่อเครื่อง",
  });
  await assert.rejects(none.exec("uname"), err => err.kind === "not_configured");
  await assert.rejects(none.readFile("/data/home/a"), err => err.kind === "not_configured");
  await assert.rejects(none.writeFile("/data/home/a", "x"), err => err.kind === "not_configured");
  await assert.rejects(none.wake(), err => err.kind === "not_configured");
  await assert.rejects(none.pause(), err => err.kind === "not_configured");
  assert.equal(await none.screenshot(), null);
  const registry = new ToolRegistry();
  assert.deepEqual(registerComputeTools(registry, none), []);
  assert.equal(registry.schemas().length, 0);
  assert.equal(createNoneProvider().id, "none");
});

function instaboxMock() {
  const calls = [];
  let machine = null;
  const fetchImpl = async (url, opts = {}) => {
    calls.push({ url, opts });
    assert.equal(opts.headers["X-API-Key"], KEY);
    assert.equal(opts.headers.Authorization, undefined);
    assert.equal(String(opts.headers["X-API-Key"]).startsWith("ibk_"), true);
    const path = url.slice(INSTABOX_BASE.length);
    if (opts.signal?.aborted) throw opts.signal.reason;
    if (path.startsWith("/v1/machines?") && (!opts.method || opts.method === "GET"))
      return Response.json({ machines: machine ? [machine] : [], nextCursor: null });
    if (path === "/v1/machines" && opts.method === "POST") {
      machine = { ...MACHINE, state: "running" };
      return Response.json({ id: "op_create", machineId: machine.id, state: "queued" }, { status: 202 });
    }
    if (path.startsWith("/v1/operations/"))
      return Response.json({ id: "op_create", machineId: MACHINE.id, state: "succeeded" });
    if (path === "/v1/machines/" + MACHINE.id && (!opts.method || opts.method === "GET"))
      return machine ? Response.json(machine) : Response.json({ error: { code: "not_found" } }, { status: 404 });
    if (path.endsWith("/wake") || path.endsWith("/resume") || path.endsWith("/start")) {
      machine = { ...MACHINE, state: "running" };
      return path.endsWith("/wake") ? Response.json(machine) :
        Response.json({ id: "op_life", machineId: MACHINE.id, state: "queued" }, { status: 202 });
    }
    if (path.endsWith("/suspend")) {
      machine = { ...MACHINE, state: "suspended" };
      return Response.json({ id: "op_pause", machineId: MACHINE.id, state: "queued" }, { status: 202 });
    }
    if (path.endsWith("/exec")) {
      const body = JSON.parse(opts.body);
      if (body.cmd.includes("sleep")) {
        return new Promise((_resolve, reject) => {
          opts.signal.addEventListener("abort", () => reject(opts.signal.reason), { once: true });
        });
      }
      const stdout = body.cmd.includes("LONG") ? "x".repeat(20_000) : "ok\n";
      return Response.json({ stdout, stderr: "", exitCode: 0, timedOut: false, truncated: body.cmd.includes("LONG") });
    }
    if (path.includes("/files/content"))
      return new Response(Uint8Array.from([137, 80, 78, 71]));
    if (path.includes("/files?"))
      return Response.json({ path: "/data/home/a.txt", size: 2, sha256: "00", mode: "0644", created: true });
    if (path.endsWith("/desktop"))
      return Response.json({ installed: true, running: true, width: 1280, height: 800 });
    return Response.json({ error: { code: "not_found" } }, { status: 404 });
  };
  return { calls, fetchImpl, setMachine: value => { machine = value; } };
}

test("instabox mock: X-API-Key only, lifecycle, files, screenshot, redaction, path jail", async () => {
  const mock = instaboxMock();
  const box = createInstaboxProvider({
    apiKey: KEY, fetchImpl: mock.fetchImpl, timeoutMs: 1000, autoPauseMinutes: 0, pollMs: 1,
  });
  assert.equal((await box.status()).state, "stopped");
  const woke = await box.wake();
  assert.equal(woke.state, "running");
  const execed = await box.exec("uname -a", { cwd: "/data/home" });
  assert.equal(execed.stdout, "ok\n");
  const long = await box.exec("LONG");
  assert.equal(long.truncated, true);
  await box.writeFile("/data/home/a.txt", "hi");
  const bytes = await box.readFile("/data/home/a.txt");
  assert.equal(bytes.byteLength, 4);
  const shot = await box.screenshot();
  assert.equal(shot.byteLength, 4);
  assert.equal((await box.pause()).state, "paused");
  assert.ok(mock.calls.every(c => c.opts.headers["X-API-Key"] === KEY));
  assert.ok(mock.calls.every(c => !JSON.stringify(c.opts.headers).includes("Bearer")));
  assert.throws(() => normalizeWorkspacePath("/etc/passwd"), /หลุดออกนอก/);
  await assert.rejects(box.writeFile("../secret", "x"), /หลุดออกนอก/);

  const bad = createInstaboxProvider({
    apiKey: KEY, autoPauseMinutes: 0,
    fetchImpl: async () => Response.json({ error: { code: "invalid_key", message: KEY } }, { status: 401 }),
  });
  await assert.rejects(bad.status(), err => {
    assert.equal(err.kind, "auth");
    assert.match(err.message, /คีย์ InstaBox/);
    assert.equal(err.message.includes(KEY), false);
    return true;
  });
  const quota = createInstaboxProvider({
    apiKey: KEY, autoPauseMinutes: 0,
    fetchImpl: async () => Response.json({ error: { code: "quota_exceeded" } }, { status: 429 }),
  });
  await assert.rejects(quota.wake(), err => err.kind === "quota" && !err.message.includes(KEY));
});

test("compute approval: mutating tools ask first, deny makes no machine call, read-only allowed", async () => {
  const mock = instaboxMock();
  mock.setMachine({ ...MACHINE, state: "running" });
  const box = createInstaboxProvider({
    apiKey: KEY, machineId: MACHINE.id, fetchImpl: mock.fetchImpl, autoPauseMinutes: 0, timeoutMs: 1000,
  });
  const registry = new ToolRegistry();
  registerComputeTools(registry, box, { timeoutMs: 1000 });
  assert.ok(registry.has("compute_exec"));
  const before = mock.calls.length;
  await assert.rejects(runTurn({
    registry, history: [], system: "s", text: "run",
    approve: (name, _args, descriptor) => descriptor?.readOnly === true,
    chat: () => ({ toolCalls: [{ id: "1", name: "compute_exec", arguments: "{\"command\":\"uname\"}" }] }),
  }), /ยกเลิกงานก่อนเรียก compute_exec/);
  assert.equal(mock.calls.length, before);

  let rounds = 0;
  const history = [];
  await runTurn({
    registry, history, system: "s", text: "status",
    approve: (name, _args, descriptor) => descriptor?.readOnly === true,
    chat: () => ++rounds === 1
      ? { toolCalls: [{ id: "1", name: "compute_status", arguments: "{}" }] }
      : { content: "พร้อม" },
  });
  assert.equal(history.at(-1).content, "พร้อม");
  assert.ok(mock.calls.length > before);
});

test("secrets stay out of example env, setup docs name X-API-Key, telegram still defaults to gateway", async () => {
  const example = readFileSync(".env.example", "utf8");
  assert.match(example, /INSTABOX_API_KEY=/);
  assert.doesNotMatch(example, /ibk_[A-Za-z0-9]{8,}/);
  const guide = readFileSync("docs/instabox-setup-th.md", "utf8");
  assert.match(guide, /X-API-Key/);
  assert.match(guide, /INSTABOX_API_KEY/);
  assert.match(guide, /INSTABOX_MACHINE_ID/);
  assert.match(example, /INSTABOX_MACHINE_ID=/);
  assert.match(guide, /ibk_/);
  assert.equal(redactSecrets("key " + KEY + " Bearer abc.def", [KEY]).includes(KEY), false);

  const env = { TELEGRAM_BOT_TOKEN: "mock", TELEGRAM_OWNER_ID: "123", SYDEAR_API_KEY: "mock" };
  const bot = createBot(env, async () => Response.json({ ok: true, result: [] }), async () => ({ content: "ok" }));
  await bot();
});
