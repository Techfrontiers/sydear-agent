import test from "node:test";
import assert from "node:assert/strict";
import { runTurn } from "../src/agent.js";
import { ToolRegistry } from "../src/tools.js";
import { registerClock } from "../src/skills.js";
import { streamChat } from "../src/gateway.js";
import { McpClient } from "../src/mcp.js";

const req = { id: "a", name: "local_clock", arguments: "{}" };
const request = { toolCalls: [req] };
function setup() {
  const registry = new ToolRegistry();
  registerClock(registry);
  return { registry, history: [], system: "test", text: "time", approve: () => true };
}

test("multiple calls preserve assistant requests and IDs", async () => {
  const opts = setup();
  await runTurn({ ...opts, chat: ({ messages }) => {
    if (messages.length === 2) return { toolCalls: [req, { ...req, id: "b" }] };
    assert.deepEqual(messages[2].tool_calls.map(t => t.id), ["a", "b"]);
    assert.deepEqual(messages.slice(3).map(t => t.tool_call_id), ["a", "b"]);
    return { content: "ok" };
  } });
  assert.equal(opts.history.length, 5);
});

test("eight requests maximum, no final orphan tool", async () => {
  let rounds = 0, calls = 0;
  const opts = setup();
  await assert.rejects(runTurn({ ...opts, maxCalls: 8, maxRounds: 8, chat: () => { rounds++; return request; },
    onTool: () => calls++ }), /เพดาน/);
  assert.equal(rounds, 8);
  assert.equal(calls, 7);
  assert.deepEqual(opts.history, []);
});

test("batch over budget fails before execution", async () => {
  await assert.rejects(runTurn({ ...setup(), maxCalls: 1, chat: () => ({
    toolCalls: [req, { ...req, id: "b" }],
  }), approve: () => assert.fail() }), /เพดาน/);
});

test("denial, abort, disabled tool and malformed arguments never execute", async () => {
  let calls = 0;
  for (const override of [{ approve: undefined }, { signal: AbortSignal.abort() },
    { registry: new ToolRegistry() }, { chat: () => ({ toolCalls: [{ ...req, arguments: "{" }] }) }]) {
    await assert.rejects(runTurn({ ...setup(), chat: () => request, onTool: () => calls++, ...override }));
  }
  assert.equal(calls, 0);
});

test("streamed arguments reassemble, incomplete stream rejected", async t => {
  const parts = ['{"time', 'zone":"UTC"}'].map((args, i) => "data: " + JSON.stringify({
    choices: [{ delta: { tool_calls: [{ index: 0, id: i ? undefined : "a",
      function: { name: i ? "" : "local_clock", arguments: args } }] } }],
  }) + "\n\n").join("");
  const mock = t.mock.method(globalThis, "fetch", () => new Response(parts + "data: [DONE]"));
  assert.equal((await streamChat({})).toolCalls[0].arguments, '{"timezone":"UTC"}');
  mock.mock.mockImplementation(() => new Response(parts));
  await assert.rejects(streamChat({}), /สตรีม/);
});

test("MCP JSON handshake, pagination, session, SSE events and namespacing", async t => {
  const client = new McpClient({ name: "demo", url: "https://demo.invalid/mcp", token: "demo" });
  t.mock.method(globalThis, "fetch", (_, opts) => {
    const { id, method, params } = JSON.parse(opts.body);
    assert.equal(opts.headers.Authorization, "Bearer demo");
    if (method === "initialize") return Response.json({ id, result: { protocolVersion: params.protocolVersion } },
      { headers: { "Mcp-Session-Id": "abc" } });
    assert.equal(opts.headers["Mcp-Session-Id"], "abc");
    if (!id) return new Response(null, { status: 202 });
    if (method === "tools/list") return Response.json({ id, result: params.cursor ?
      { tools: [{ name: "time", inputSchema: { type: "object" } }] } : { tools: [], nextCursor: "2" } });
    assert.equal(params.name, "time");
    const data = JSON.stringify({ id, result: { content: [{ type: "text", text: "noon" }] } });
    return new Response("data: {}\n\ndata: " + data + "\r\n\r\n", { headers: { "Content-Type": "text/event-stream" } });
  });
  const registry = new ToolRegistry();
  client.register(registry, await client.connect());
  assert.equal(await registry.call("demo__time", "{}"), "noon");
});
