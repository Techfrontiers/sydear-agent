import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runTurn } from "../src/agent.js";
import { MODELS, streamChat } from "../src/gateway.js";
import { McpClient } from "../src/mcp.js";
import { loadBundledSkills } from "../src/skills.js";
import { ToolRegistry } from "../src/tools.js";
import { createBot } from "../channels/telegram.js";

test("nine unique gateway models, default first", () => {
  assert.equal(MODELS.length, 9);
  assert.equal(new Set(MODELS).size, 9);
  assert.equal(MODELS[0], "glm-5.3-flash");
});

test("gateway HTTP errors map to Thai next steps", async t => {
  const cases = [[401, /คีย์ไม่ถูกต้อง/], [402, /เครดิตคงเหลือไม่เพียงพอ/], [403, /คีย์ถูกจำกัด/],
    [429, /เรียกถี่เกินเพดาน/], [500, /เกตเวย์ตอบกลับผิดพลาด \(500\)/]];
  for (const [status, pattern] of cases) {
    t.mock.method(globalThis, "fetch", () =>
      Response.json({ error: { message: "upstream detail" } }, { status }));
    await assert.rejects(streamChat({ apiKey: "mock", model: MODELS[0], messages: [] }), pattern);
  }
});

test("gateway timeout and caller cancellation are distinct", async t => {
  t.mock.method(globalThis, "fetch", (_url, opts) => new Promise((_resolve, reject) => {
    opts.signal.addEventListener("abort", () => reject(opts.signal.reason), { once: true });
  }));
  await assert.rejects(
    streamChat({ apiKey: "mock", model: MODELS[0], messages: [], timeoutMs: 10 }),
    /ตอบช้าเกินกำหนด/);
  const controller = new AbortController();
  const pending = streamChat({ apiKey: "mock", model: MODELS[0], messages: [],
    signal: controller.signal, timeoutMs: 60000 });
  controller.abort();
  await assert.rejects(pending, err => err?.name === "AbortError");
});

test("malformed SSE chunk gives Thai error, not raw SyntaxError", async t => {
  t.mock.method(globalThis, "fetch", () => new Response("data: {broken\n\n"));
  await assert.rejects(streamChat({ apiKey: "mock", model: MODELS[0], messages: [] }),
    /ข้อมูลจากเกตเวย์ไม่ถูกต้อง/);
});

test("agent rejects malformed tool JSON in Thai and stringifies tool output", async () => {
  const registry = new ToolRegistry();
  registry.register("num", { name: "num", description: "", parameters: { type: "object" } }, () => 42);
  const base = { registry, history: [], system: "s", text: "x", approve: () => true };
  await assert.rejects(runTurn({ ...base, chat: () => ({
    toolCalls: [{ id: "1", name: "num", arguments: "{" }] }) }), /ข้อมูลเครื่องมือไม่ถูกต้อง/);
  let rounds = 0;
  const result = await runTurn({ ...base, chat: ({ messages }) => {
    rounds++;
    if (rounds === 1) return { toolCalls: [{ id: "1", name: "num", arguments: "{}" }] };
    assert.equal(messages.at(-1).content, "42");
    return { content: "done" };
  } });
  assert.equal(result.content, "done");
});

test("MCP rejects bad endpoints and malformed tool lists", async t => {
  assert.throws(() => new McpClient({ name: "ok", url: "http://example.org/mcp" }), /HTTPS/);
  assert.throws(() => new McpClient({ name: "bad__name", url: "https://example.org/mcp" }), /ชื่อ/);
  assert.throws(() => new McpClient({ name: "ok", url: "https://example.org/mcp?key=x" }), /HTTPS/);
  const client = new McpClient({ name: "demo", url: "https://demo.invalid/mcp" });
  t.mock.method(globalThis, "fetch", (_url, opts) => {
    const { id, method } = JSON.parse(opts.body);
    if (!id) return new Response(null, { status: 202 });
    return Response.json({ id, result: method === "initialize"
      ? { protocolVersion: "2025-03-26" } : { tools: "not-a-list" } });
  });
  await assert.rejects(client.connect(), /รายการเครื่องมือไม่ถูกต้อง/);
  assert.throws(() => client.register(new ToolRegistry(), [{ name: "x" }]),
    /ข้อมูลเครื่องมือไม่ถูกต้อง/);
});

test("bundled skills load only well-formed definitions", async t => {
  t.mock.method(globalThis, "fetch", url => url.includes("hello-thai")
    ? Response.json({ name: "hello-thai", title: "ทักทาย", description: "x" })
    : Response.json({ name: "wrong", title: 1 }));
  const skills = await loadBundledSkills();
  assert.deepEqual(skills.map(s => s.name), ["hello-thai"]);
});

test("telegram config validation rejects bad model and owner", () => {
  const env = { TELEGRAM_BOT_TOKEN: "mock", TELEGRAM_OWNER_ID: "123",
    SYDEAR_API_KEY: "mock", SYDEAR_MODEL: MODELS[0] };
  assert.throws(() => createBot({ ...env, SYDEAR_MODEL: "not-a-model" }), /SYDEAR_MODEL/);
  assert.throws(() => createBot({ ...env, TELEGRAM_OWNER_ID: "abc" }), /TELEGRAM_OWNER_ID/);
  assert.throws(() => createBot({ ...env, SYDEAR_API_KEY: "" }), /SYDEAR_API_KEY/);
});

test("web shell keeps light pastel theme and mobile viewport", () => {
  const html = readFileSync("index.html", "utf8");
  assert.match(html, /name="viewport" content="width=device-width, initial-scale=1[, "]/);
  assert.match(html, /--bg:#F7F6FB/);
  assert.match(html, /--accent:#7C3AED/);
  assert.match(html, /@media ?\(max-width:640px\)/);
  assert.match(html, /lang="th"/);
});
