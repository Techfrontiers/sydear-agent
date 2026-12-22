import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runTurn } from "../src/agent.js";
import { McpClient } from "../src/mcp.js";
import { ToolRegistry } from "../src/tools.js";
import { createWebServer, isWebPath } from "../scripts/serve-web.mjs";

const tool = { name: "now", inputSchema: { type: "object" } };

test("MCP approval target binds to registry descriptor (demo vs demo_)", async t => {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    const { id, method } = JSON.parse(opts.body);
    calls.push({url, method});
    if (!id) return new Response(null, { status: 202 });
    return Response.json({ id, result: method === "initialize"
      ? { protocolVersion: "2025-03-26" }
      : method === "tools/list" ? { tools: [tool] }
      : { content: [{ type: "text", text: "ok" }] } });
  });
  const demo = new McpClient({ name: "demo", url: "https://demo.invalid/mcp" });
  const demoUnderscore = new McpClient({ name: "demo_", url: "https://demo-underscore.invalid/mcp" });
  await demo.connect(); await demoUnderscore.connect();
  const registry = new ToolRegistry();
  demo.register(registry, [tool]);
  demoUnderscore.register(registry, [tool]);
  // demo_ + "__" + now would split back to "demo" — descriptor must not.
  assert.equal(registry.describe("demo___now").endpoint, "https://demo-underscore.invalid/mcp");
  assert.equal(registry.describe("demo___now").serverName, "demo_");
  assert.equal(registry.describe("demo__now").endpoint, "https://demo.invalid/mcp");

  const seen = [];
  const history = [];
  let round = 0;
  await runTurn({ registry, history, system: "s", text: "x",
    chat: () => ++round === 1
      ? { toolCalls: [{ id: "1", name: "demo___now", arguments: "{}" }] }
      : { content: "done" },
    approve: (name, args, descriptor) => { seen.push(descriptor); return true; } });
  assert.equal(seen[0].endpoint, "https://demo-underscore.invalid/mcp");
  const toolCalls = calls.filter(c => c.method === "tools/call");
  assert.deepEqual(toolCalls.map(c => c.url), ["https://demo-underscore.invalid/mcp"]);
});

test("approval invalidated when server disabled/removed after confirm", async () => {
  let active = true, executed = 0;
  const client = new McpClient({ name: "demo", url: "https://demo.invalid/mcp" });
  const registry = new ToolRegistry();
  client.register(registry, [tool], () => active);
  // Simulate endpoint execution counter by replacing fetch would be complex;
  // instead verify registry/agent gate with a local tool carrying metadata.
  const reg2 = new ToolRegistry();
  reg2.register("demo__now", { name: "demo__now", description: "", parameters: { type: "object" } },
    () => { executed++; return "ok"; },
    { kind: "mcp", serverName: "demo", endpoint: "https://demo.invalid/mcp", isActive: () => active });
  let round = 0;
  await assert.rejects(runTurn({ registry: reg2, history: [], system: "s", text: "x",
    chat: () => ++round === 1
      ? { toolCalls: [{ id: "1", name: "demo__now", arguments: "{}" }] } : { content: "done" },
    approve: () => { active = false; return true; } }), /ถูกปิด ลบ หรือเปลี่ยนปลายทาง/);
  assert.equal(executed, 0);
  assert.equal(registry.isCurrent("demo__now", registry.describe("demo__now")), false);
});

test("docker smoke checker: pass and fail cases", () => {
  const dir = mkdtempSync(join(tmpdir(), "smoke-"));
  const good = join(dir, "good.out"), bad = join(dir, "bad.out");
  writeFileSync(good, "Check TELEGRAM_BOT_TOKEN, ...\n");
  writeFileSync(bad, "something else\n");
  const run = (code, file) => execFileSync("sh", ["scripts/check-docker-smoke.sh", String(code), file],
    { encoding: "utf8" });
  assert.match(run(1, good), /ok/);
  assert.throws(() => run(0, good));   // exit 0 must fail even with right text
  assert.throws(() => run(1, bad));    // missing variable name must fail
  assert.throws(() => run(0, bad));
});

test("static web server serves only allowlisted web files", async t => {
  for (const blocked of ["/.env", "/.env.example", "/.git/config", "/test/agent.test.js",
    "/channels/telegram.js", "/docs/handoff.md", "/package.json", "/src/../.env",
    "/%2eenv", "/skills/clock/../../.env", "/README.md"])
    assert.equal(isWebPath(blocked), false, blocked);
  for (const ok of ["/", "/index.html", "/manifest.webmanifest", "/src/app.js",
    "/skills/clock/skill.json"]) assert.equal(isWebPath(ok), true, ok);

  const server = createWebServer(process.cwd());
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  assert.equal((await fetch(base + "/")).status, 200);
  assert.equal((await fetch(base + "/src/app.js")).status, 200);
  for (const blocked of ["/.env.example", "/.git/config", "/test/agent.test.js",
    "/channels/telegram.js", "/package.json"])
    assert.equal((await fetch(base + blocked)).status, 404, blocked);
});
