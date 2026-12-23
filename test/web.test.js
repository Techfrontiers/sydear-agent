import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// Run the real event handlers with a small DOM double and no network.
class Element {
  children = [];
  value = "";
  classList = { add() {}, remove() {}, toggle() {} };
  addEventListener(name, fn) { this["on" + name] = fn; }
  append(...children) { this.children.push(...children); }
  replaceChildren() { this.children = []; }
  remove() {}
  focus() {}
}

test("settings, memory, separate credentials and remote approval", async () => {
  const html = readFileSync("index.html", "utf8");
  const ui = Object.fromEntries([...html.matchAll(/id="([^"]+)"/g)].map(m => [m[1], new Element()]));
  globalThis.document = { getElementById: id => ui[id], createElement: () => new Element() };
  const storage = new Map();
  Object.defineProperty(globalThis, "localStorage", { value: {
    getItem: k => storage.get(k), setItem: (k,v) => storage.set(k,v), removeItem: k => storage.delete(k),
  }, configurable: true });
  const requests = [];
  globalThis.fetch = async (url, opts) => {
    if (String(url).startsWith("skills/")) return new Response(readFileSync(url));
    if (String(url) === "/api/me" || String(url).startsWith("/api/"))
      return new Response("ไม่พบไฟล์", { status: 404 });
    requests.push({ url, opts });
    const data = JSON.parse(opts.body);
    if (data.method) {
      if (!data.id) return new Response(null, { status: 202 });
      return Response.json({ id: data.id, result: { protocolVersion: "2025-03-26",
        tools: [{ name: "now", inputSchema: { type: "object" } }],
        content: [{ type: "text", text: "noon" }] } });
    }
    const delta = data.messages.at(-1).role === "tool" ? { content: "success" } :
      { tool_calls: [{ index: 0, id: "id", function: { name: "demo__now", arguments: "{}" } }] };
    return new Response("data: " + JSON.stringify({ choices: [{ delta }] }) + "\n\ndata: [DONE]\n");
  };
  await import("../src/app.js");
  await new Promise(resolve => setImmediate(resolve));
  ui.apiKey.value = "gateway-secret";
  ui.saveKey.onclick();
  ui.memory.value = "test memory";
  ui.saveMemory.onclick();
  const box = ui.skills.children.at(-1).children[0];
  box.checked = false;
  box.onchange();
  ui.serverName.value = "demo";
  ui.serverUrl.value = "https://demo.invalid/mcp";
  ui.serverToken.value = "mcp-secret";
  await ui.connect.onclick();
  for (const ok of [false, true]) {
    globalThis.confirm = () => ok;
    ui.input.value = "time";
    await ui.composer.onsubmit({ preventDefault() {} });
    assert.equal(requests.filter(r => JSON.parse(r.opts.body).method === "tools/call").length, Number(ok));
  }
  assert.equal(ui.chat.children.at(-1).textContent, "success");
  for (const { url, opts } of requests) {
    const remote = url.startsWith("https://demo.invalid/");
    assert.equal(opts.headers.Authorization, remote ? "Bearer mcp-secret" : "Bearer gateway-secret");
    assert.ok(!opts.body.includes("secret"));
    if (!remote) {
      const data = JSON.parse(opts.body);
      assert.match(data.messages[0].content, /test memory/);
      // Auto-learning is ON by default, so the local memory tools (and account_status) are offered too.
      assert.deepEqual(data.tools.map(t => t.function.name), ["demo__now", "memory_save", "memory_forget", "account_status", "web_search", "web_fetch", "file_list", "file_read", "file_write", "file_delete", "artifact_publish", "artifact_list", "artifact_delete", "get_location", "identity_update"]);
    }
  }
  assert.ok(![...storage.values()].includes("mcp-secret"));
});
