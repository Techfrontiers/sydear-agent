import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  DEFAULT_CHAT_MAX_TOKENS,
  DEFAULT_TURN_BUDGET_TOKENS,
  LARGE_OUTPUT_MAX_TOKENS,
  MEMORY_EXTRACT_MAX_TOKENS,
  OLD_TOOL_TRUNCATION_NOTE,
  CURRENT_TOOL_TRUNCATION_NOTE,
  boundTurnBudgetTokens,
  chooseMaxTokens,
  clampMaxTokens,
  compactHistory,
  compactTurnMessages,
  selectToolsForContext,
} from "../src/context-budget.js";
import {
  CREDIT_DEBT_CAP_MESSAGE,
  INSUFFICIENT_CREDITS,
  classifyCreditError,
  isCreditError,
} from "../src/credit-errors.js";
import { createRateQueue, parseRetryAfterMs } from "../src/rate-queue.js";
import { DEFAULT_MAX_CALLS, DEFAULT_MAX_ROUNDS, runTurn } from "../src/agent.js";
import { ToolRegistry } from "../src/tools.js";
import { createProvider, MODELS } from "../src/provider.js";
import { streamInternalChat } from "../src/core-chat.js";
import { streamCoreChat } from "../src/core-client.js";
import { createCoreRuntime } from "../src/core-server.js";
import { MEMORY_EXTRACT_MAX_TOKENS as MEM_MAX } from "../src/memory.js";

function sseResponse(payloads, status = 200, headers = {}) {
  const chunks = payloads.map(p => "data: " + JSON.stringify(p) + "\n\n").join("") + "data: [DONE]\n\n";
  return new Response(chunks, { status, headers: { "Content-Type": "text/event-stream", ...headers } });
}

test("1. History compaction truncates old tool outputs and summarizes long histories without LLM calls", () => {
  const history = [];
  for (let i = 1; i <= 18; i++) {
    history.push({ role: "user", content: `คำถามรอบที่ ${i} เกี่ยวกับข้อมูลการขายประจำเดือน ${i}` });
    history.push({
      role: "assistant",
      content: null,
      tool_calls: [{ id: `tc_${i}`, type: "function", function: { name: "web_fetch", arguments: "{}" } }],
    });
    history.push({
      role: "tool",
      tool_call_id: `tc_${i}`,
      content: `ผลลัพธ์หน้าเว็บยาวมากรอบที่ ${i}: ` + "ข้อมูลเนื้อหาหน้าเว็บจำนวนมาก ".repeat(350),
    });
    history.push({ role: "assistant", content: `สรุปผลลัพธ์รอบที่ ${i} เรียบร้อยแล้ว` });
  }

  const res = compactHistory(history);
  assert.equal(res.compacted, true);
  assert.ok(res.droppedCount > 0, "older turns should be dropped into summary");
  assert.ok(res.finalChars < res.originalChars * 0.25, `expected >75% reduction, got ${res.finalChars}/${res.originalChars}`);
  assert.equal(res.messages[0].role, "system");
  assert.match(res.messages[0].content, /สรุปบทสนทนาก่อนหน้า/);

  // Every retained tool message from old turns must be truncated cleanly and paired with its assistant tool_call
  const toolMsgs = res.messages.filter(m => m.role === "tool");
  assert.ok(toolMsgs.length >= 1);
  for (const tm of toolMsgs) {
    assert.ok(tm.content.length <= 650);
    assert.ok(tm.content.includes(OLD_TOOL_TRUNCATION_NOTE));
  }
  // Ensure the most recent turn is preserved verbatim
  assert.equal(res.messages.at(-1).content, "สรุปผลลัพธ์รอบที่ 18 เรียบร้อยแล้ว");

  // Active turn tool outputs are capped cleanly at 6,000 chars
  const active = [{ role: "tool", tool_call_id: "now_1", content: "A".repeat(15_000) }];
  const compactedActive = compactTurnMessages(active);
  assert.ok(compactedActive[0].content.length <= 6_100);
  assert.ok(compactedActive[0].content.includes(CURRENT_TOOL_TRUNCATION_NOTE));
});

test("1b. Context-aware dynamic tool filtering keeps core + custom tools and activates domain groups on demand", () => {
  const mk = name => ({ type: "function", function: { name, description: name, parameters: { type: "object" } } });
  const all = [
    "account_status", "identity_update", "memory_save", "memory_forget", "web_search", "web_fetch",
    "file_list", "file_read", "file_write", "file_delete",
    "artifact_publish", "artifact_list", "artifact_delete",
    "routine_list", "routine_create", "routine_toggle", "routine_delete",
    "skill_list", "skill_save", "skill_delete",
    "job_list", "job_start",
    "get_location",
    "compute_exec", "compute_read",
    "connector_draft",
    "local_clock", "mcp_custom__lookup",
  ].map(mk);

  const casual = selectToolsForContext(all, { text: "สวัสดีครับ วันนี้เป็นอย่างไรบ้าง" }).map(t => t.function.name);
  assert.ok(casual.includes("web_search"));
  assert.ok(casual.includes("memory_save"));
  assert.ok(casual.includes("local_clock"), "custom/test tools must always pass through");
  assert.ok(casual.includes("mcp_custom__lookup"), "MCP tools must always pass through");
  assert.ok(!casual.includes("artifact_publish"));
  assert.ok(!casual.includes("file_write"));
  assert.ok(!casual.includes("get_location"));
  assert.ok(!casual.includes("routine_create"));
  assert.ok(!casual.includes("compute_exec"));

  const webArtifact = selectToolsForContext(all, { text: "ช่วยสร้างหน้าเว็บเครื่องคิดเลขขึ้นตัวอย่างให้ดูหน่อย" }).map(t => t.function.name);
  assert.ok(webArtifact.includes("artifact_publish"));
  assert.ok(!webArtifact.includes("routine_create"));

  const locQuery = selectToolsForContext(all, { text: "อากาศแถวนี้เป็นไงบ้าง" }).map(t => t.function.name);
  assert.ok(locQuery.includes("get_location"));

  const fileQuery = selectToolsForContext(all, { text: "สร้างไฟล์รายงาน CSV ให้หน่อย" }).map(t => t.function.name);
  assert.ok(fileQuery.includes("file_write"));

  const routineQuery = selectToolsForContext(all, { text: "ตั้งเวลาสรุปข่าวทุกเช้า 8 โมง" }).map(t => t.function.name);
  assert.ok(routineQuery.includes("routine_create"));

  const capabilities = selectToolsForContext(all, { text: "คุณทำอะไรได้บ้าง มีเครื่องมืออะไรบ้าง" });
  assert.equal(capabilities.length, all.length);

  const explicitAll = selectToolsForContext(all, { text: "hi", allTools: true });
  assert.equal(explicitAll.length, all.length);

  // Active turn continuity keeps tools already called in this turn
  const activeTurn = [{ role: "assistant", content: null, tool_calls: [{ id: "1", type: "function", function: { name: "file_read", arguments: "{}" } }] }];
  const cont = selectToolsForContext(all, { text: "สรุปต่อเลย", activeTurn }).map(t => t.function.name);
  assert.ok(cont.includes("file_read"));
});

test("2. max_tokens and stream_options are sent on every LLM call path and clamped on Core proxy", async t => {
  assert.equal(MEMORY_EXTRACT_MAX_TOKENS, 400);
  assert.equal(MEM_MAX, 400);
  assert.equal(chooseMaxTokens({ text: "สวัสดี" }), DEFAULT_CHAT_MAX_TOKENS);
  assert.equal(chooseMaxTokens({ text: "สร้างหน้าเว็บ HTML แดชบอร์ด" }), LARGE_OUTPUT_MAX_TOKENS);
  assert.equal(clampMaxTokens(undefined), DEFAULT_CHAT_MAX_TOKENS);
  assert.equal(clampMaxTokens(999999), 8192);

  // Provider path + finish_reason: "length" accepted without throwing
  let seenBody = null;
  const provider = createProvider({
    apiKey: "sk-syd-test",
    lookup: async () => ["1.1.1.1"],
    fetchImpl: async (_url, opts) => {
      seenBody = JSON.parse(opts.body);
      return sseResponse([
        { choices: [{ delta: { content: "คำตอบที่ตัดตาม max_tokens" }, finish_reason: "length" }], usage: { prompt_tokens: 100, completion_tokens: 2048, total_tokens: 2148 } },
      ]);
    },
  });
  const provRes = await provider.chat({ modelId: MODELS[0], messages: [{ role: "user", content: "hi" }] });
  assert.equal(seenBody.max_tokens, 2048);
  assert.deepEqual(seenBody.stream_options, { include_usage: true });
  assert.equal(provRes.finishReason, "length");
  assert.equal(provRes.usage.total_tokens, 2148);

  // Internal server-side chat path (Telegram / Routine / Job)
  let internalBody = null;
  await streamInternalChat({
    baseUrl: "http://127.0.0.1:28080",
    apiKey: "sk-syd-test",
    model: MODELS[0],
    messages: [{ role: "user", content: "hi" }],
    fetchImpl: async (_url, opts) => {
      internalBody = JSON.parse(opts.body);
      return sseResponse([{ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }]);
    },
  });
  assert.equal(internalBody.max_tokens, 2048);
  assert.deepEqual(internalBody.stream_options, { include_usage: true });

  // Core Server proxy injects default max_tokens and clamps absurd values
  const dir = mkdtempSync(join(tmpdir(), "sydear-ce-"));
  const forwardedBodies = [];
  const runtime = await createCoreRuntime({
    env: {
      SYDEAR_CORE_AUTH_MODE: "local",
      SYDEAR_CORE_MASTER_KEY: "55".repeat(32),
      SYDEAR_GATEWAY_INTERNAL_URL: "http://127.0.0.1:28080",
    },
    dbPath: join(dir, "core.db"),
    fetchImpl: async (_url, opts) => {
      forwardedBodies.push(JSON.parse(opts.body));
      return sseResponse([{ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }]);
    },
    log: { warn() {}, error() {} },
  });
  runtime.store.saveSydearKey("local-owner", "sk-syd-secret-key");
  const port = await new Promise(r => runtime.server.listen(0, "127.0.0.1", () => r(runtime.server.address().port)));
  t.after(async () => { await runtime.close(); rmSync(dir, { recursive: true, force: true }); });
  const base = "http://127.0.0.1:" + port;

  // Omit max_tokens -> server injects 2048
  await fetch(base + "/api/gateway/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: MODELS[0], messages: [{ role: "user", content: "hello" }] }),
  });
  assert.equal(forwardedBodies[0].max_tokens, 2048);
  assert.deepEqual(forwardedBodies[0].stream_options, { include_usage: true });

  // Absurd max_tokens -> clamped to 8192
  await fetch(base + "/api/gateway/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: MODELS[0], messages: [{ role: "user", content: "hello" }], max_tokens: 999999 }),
  });
  assert.equal(forwardedBodies[1].max_tokens, 8192);
});

test("3. Real usage accumulation across multi-round turns & per-turn budget cap (stop vs continue)", async () => {
  const registry = new ToolRegistry();
  registry.register("local_step", {
    name: "local_step",
    description: "step",
    parameters: { type: "object", properties: { n: { type: "number" } } },
  }, async ({ n }) => `done step ${n}`);

  // Case A: User declines continuing when turnBudgetTokens (1000) is exceeded after round 1
  const usageUpdates = [];
  let chatCalls = 0;
  const histA = [];
  const resA = await runTurn({
    registry,
    history: histA,
    system: "sys",
    text: "ทำงานหลายขั้น",
    turnBudgetTokens: 1000,
    approve: async () => true,
    onUsage: u => usageUpdates.push(u),
    onBudgetExceeded: async info => {
      assert.equal(info.usedTokens, 1200);
      assert.equal(info.budgetTokens, 1000);
      return false;
    },
    chat: async () => {
      chatCalls++;
      return {
        content: "",
        toolCalls: [{ id: "tc1", name: "local_step", arguments: JSON.stringify({ n: chatCalls }) }],
        usage: { prompt_tokens: 900, completion_tokens: 300, total_tokens: 1200 },
      };
    },
  });
  assert.equal(chatCalls, 1, "must NOT make a 2nd LLM call when user stops at budget");
  assert.equal(resA.stoppedByBudget, true);
  assert.equal(resA.usage.totalTokens, 1200);
  assert.equal(usageUpdates.length, 1);

  // Case B: User approves continuing (+1000 budget) -> completes round 2 with cumulative usage
  let callsB = 0;
  const histB = [];
  const resB = await runTurn({
    registry,
    history: histB,
    system: "sys",
    text: "ทำงาน 2 ขั้น",
    turnBudgetTokens: 1000,
    approve: async () => true,
    onBudgetExceeded: async () => true,
    chat: async () => {
      callsB++;
      if (callsB === 1) {
        return {
          content: "",
          toolCalls: [{ id: "tc1", name: "local_step", arguments: JSON.stringify({ n: 1 }) }],
          usage: { prompt_tokens: 900, completion_tokens: 300, total_tokens: 1200 },
        };
      }
      return {
        content: "เสร็จสมบูรณ์แล้ว",
        toolCalls: [],
        usage: { prompt_tokens: 600, completion_tokens: 150, total_tokens: 750 },
      };
    },
  });
  assert.equal(callsB, 2);
  assert.equal(resB.content, "เสร็จสมบูรณ์แล้ว");
  assert.equal(resB.usage.promptTokens, 1500);
  assert.equal(resB.usage.completionTokens, 450);
  assert.equal(resB.usage.totalTokens, 1950);
  assert.equal(resB.usage.rounds, 2);
  assert.equal(resB.usage.estimated, false);
});

test("3b. Core settings persist turnBudgetTokens (default 30000, 0 = unlimited, bounded)", async t => {
  assert.equal(boundTurnBudgetTokens(0), 0);
  assert.equal(boundTurnBudgetTokens(500), 1000);
  assert.equal(boundTurnBudgetTokens(999999), 500000);

  const dir = mkdtempSync(join(tmpdir(), "sydear-budget-"));
  const runtime = await createCoreRuntime({
    env: {
      SYDEAR_CORE_AUTH_MODE: "local",
      SYDEAR_CORE_MASTER_KEY: "66".repeat(32),
      SYDEAR_GATEWAY_INTERNAL_URL: "http://127.0.0.1:28080",
    },
    dbPath: join(dir, "core.db"),
    fetchImpl: async () => sseResponse([{ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }]),
    log: { warn() {}, error() {} },
  });
  const port = await new Promise(r => runtime.server.listen(0, "127.0.0.1", () => r(runtime.server.address().port)));
  t.after(async () => { await runtime.close(); rmSync(dir, { recursive: true, force: true }); });
  const base = "http://127.0.0.1:" + port;

  const initial = await (await fetch(base + "/api/settings")).json();
  assert.equal(initial.turnBudgetTokens, DEFAULT_TURN_BUDGET_TOKENS);

  const updated = await (await fetch(base + "/api/settings", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ turnBudgetTokens: 15000 }),
  })).json();
  assert.equal(updated.turnBudgetTokens, 15000);

  const unlimited = await (await fetch(base + "/api/settings", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ turnBudgetTokens: 0 }),
  })).json();
  assert.equal(unlimited.turnBudgetTokens, 0);
});

test("4. HTTP 429 debt cap is classified as insufficient_credits (not rate_limit) and checkpoints enable resume without re-running tools", async t => {
  // Classification checks
  const debt429 = classifyCreditError(429, { error: { code: "debt_cap_exceeded", message: "Account exceeded 50000 SPU debt cap" } });
  assert.ok(debt429);
  assert.equal(debt429.code, INSUFFICIENT_CREDITS);
  assert.equal(debt429.kind, INSUFFICIENT_CREDITS);
  assert.equal(debt429.message, CREDIT_DEBT_CAP_MESSAGE);

  const rate429 = classifyCreditError(429, { error: { code: "rate_limit_exceeded", message: "Too many requests: 20 per minute" } });
  assert.equal(rate429, null);

  // Core proxy distinguishes 429 debt cap vs 429 rate limit + forwards Retry-After
  const dir = mkdtempSync(join(tmpdir(), "sydear-429-"));
  let upstreamMode = "debt";
  const runtime = await createCoreRuntime({
    env: {
      SYDEAR_CORE_AUTH_MODE: "local",
      SYDEAR_CORE_MASTER_KEY: "77".repeat(32),
      SYDEAR_GATEWAY_INTERNAL_URL: "http://127.0.0.1:28080",
    },
    dbPath: join(dir, "core.db"),
    fetchImpl: async () => {
      if (upstreamMode === "debt") {
        return Response.json({ error: { message: "Account exceeded 50,000 SPU debt limit" } }, { status: 429 });
      }
      return Response.json({ error: { message: "Rate limit exceeded (20/min)" } }, {
        status: 429,
        headers: { "Retry-After": "4" },
      });
    },
    log: { warn() {}, error() {} },
  });
  runtime.store.saveSydearKey("local-owner", "sk-syd-secret");
  const port = await new Promise(r => runtime.server.listen(0, "127.0.0.1", () => r(runtime.server.address().port)));
  t.after(async () => { await runtime.close(); rmSync(dir, { recursive: true, force: true }); });
  const base = "http://127.0.0.1:" + port;
  const viaCore = (url, opts) => fetch(base + url, opts);

  await assert.rejects(
    streamCoreChat({ model: MODELS[0], messages: [], fetchImpl: viaCore }),
    err => err.kind === INSUFFICIENT_CREDITS && err.code === INSUFFICIENT_CREDITS && err.message === CREDIT_DEBT_CAP_MESSAGE,
  );

  upstreamMode = "rate";
  await assert.rejects(
    streamCoreChat({ model: MODELS[0], messages: [], fetchImpl: viaCore }),
    err => err.kind === "rate_limit" && err.retryAfterMs === 4000,
  );

  // Mid-turn checkpoint & resume without re-running completed tool calls
  const registry = new ToolRegistry();
  let toolExecCount = 0;
  registry.register("local_work", {
    name: "local_work",
    description: "work",
    parameters: { type: "object" },
  }, async () => {
    toolExecCount++;
    return "ผลลัพธ์งานขั้นที่ 1 สำเร็จ";
  });

  const history = [];
  const checkpoints = [];
  let roundCount = 0;
  let caughtErr = null;
  try {
    await runTurn({
      registry,
      history,
      system: "sys",
      text: "ช่วยทำงานนี้",
      approve: async () => true,
      onCheckpoint: cp => checkpoints.push(cp),
      chat: async () => {
        roundCount++;
        if (roundCount === 1) {
          return {
            content: "",
            toolCalls: [{ id: "tc_1", name: "local_work", arguments: "{}" }],
            usage: { prompt_tokens: 100, completion_tokens: 40, total_tokens: 140 },
          };
        }
        const err = new Error(CREDIT_DEBT_CAP_MESSAGE);
        err.kind = INSUFFICIENT_CREDITS;
        err.code = INSUFFICIENT_CREDITS;
        throw err;
      },
    });
  } catch (err) {
    caughtErr = err;
  }

  assert.ok(isCreditError(caughtErr));
  assert.ok(caughtErr.checkpoint?.resumable);
  assert.equal(toolExecCount, 1);
  assert.equal(history.at(-1).role, "tool");
  assert.ok(checkpoints.length >= 1);

  // Resume after user tops up -> tool is NOT re-executed; LLM receives saved tool output directly!
  let resumedMessages = null;
  const resumed = await runTurn({
    registry,
    history,
    system: "sys",
    text: "",
    resume: true,
    approve: async () => true,
    chat: async ({ messages }) => {
      resumedMessages = messages;
      return {
        content: "สรุปต่อจากงานขั้นที่ 1 เสร็จสมบูรณ์",
        toolCalls: [],
        usage: { prompt_tokens: 120, completion_tokens: 50, total_tokens: 170 },
      };
    },
  });
  assert.equal(toolExecCount, 1, "completed tool must NOT be re-run on resume");
  assert.equal(resumed.content, "สรุปต่อจากงานขั้นที่ 1 เสร็จสมบูรณ์");
  assert.ok(resumedMessages.some(m => m.role === "tool" && m.content.includes("ผลลัพธ์งานขั้นที่ 1 สำเร็จ")));
});

test("5. Rate-limit queue waits on 429 Retry-After, respects AbortSignal, and NEVER retries 5xx/4xx/credit/network errors", async () => {
  assert.equal(parseRetryAfterMs("5"), 5000);
  assert.equal(parseRetryAfterMs("999"), 35000);
  assert.equal(parseRetryAfterMs("0"), 1000);

  // Waits on 429 rate_limit and succeeds seamlessly
  const sleeps = [];
  const statuses = [];
  const queue = createRateQueue({
    sleepImpl: async (ms, signal) => {
      if (signal?.aborted) throw signal.reason || new Error("aborted");
      sleeps.push(ms);
    },
  });
  let attempts = 0;
  const ok = await queue.run(async () => {
    attempts++;
    if (attempts <= 2) {
      const err = new Error("เรียกถี่เกินเพดาน");
      err.kind = "rate_limit";
      err.retryAfterMs = attempts === 1 ? 2000 : undefined;
      throw err;
    }
    return "passed";
  }, { onStatus: s => statuses.push(s) });

  assert.equal(ok, "passed");
  assert.equal(attempts, 3);
  assert.deepEqual(sleeps, [2000, 6000]);
  assert.match(statuses[0].text, /ชนเพดานความเร็ว กำลังรอคิว 2 วินาทีแล้วส่งต่อ/);

  // AbortSignal cancels immediately during rate-limit wait
  const ac = new AbortController();
  const abortQueue = createRateQueue({
    sleepImpl: (_ms, signal) => new Promise((_res, rej) => {
      signal.addEventListener("abort", () => rej(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
      setTimeout(() => ac.abort(), 5);
    }),
  });
  await assert.rejects(
    abortQueue.run(async () => {
      const err = new Error("rate limit");
      err.kind = "rate_limit";
      err.retryAfterMs = 10_000;
      throw err;
    }, { signal: ac.signal }),
    err => err.name === "AbortError",
  );

  // NEVER retries generic 500, 400, 401, network, or insufficient_credits errors!
  for (const kind of ["upstream", "invalid_request", "auth", "network", "quota", INSUFFICIENT_CREDITS]) {
    let calls = 0;
    const q = createRateQueue({ sleepImpl: async () => { throw new Error("must not sleep"); } });
    await assert.rejects(q.run(async () => {
      calls++;
      const err = new Error("fail " + kind);
      err.kind = kind;
      if (kind === INSUFFICIENT_CREDITS) err.code = INSUFFICIENT_CREDITS;
      throw err;
    }));
    assert.equal(calls, 1, `must NOT retry kind=${kind}`);
  }

  // Safeguards intact
  assert.equal(DEFAULT_MAX_ROUNDS, 12);
  assert.equal(DEFAULT_MAX_CALLS, 12);
});
