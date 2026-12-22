import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// Real app.js event handlers with a small DOM double (static mode, no network).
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

test("static mode: identity saved to localStorage, system prompt carries it, account_status runs without approval", async () => {
  const html = readFileSync("index.html", "utf8");
  const ui = Object.fromEntries([...html.matchAll(/id="([^"]+)"/g)].map(m => [m[1], new Element()]));
  globalThis.document = { getElementById: id => ui[id], createElement: () => new Element() };
  const storage = new Map();
  Object.defineProperty(globalThis, "localStorage", { value: {
    getItem: k => storage.get(k), setItem: (k, v) => storage.set(k, v), removeItem: k => storage.delete(k),
  }, configurable: true });
  let confirms = 0;
  globalThis.confirm = () => { confirms++; return false; };
  const bodies = [];
  globalThis.fetch = async (url, opts) => {
    if (String(url).startsWith("skills/")) return new Response(readFileSync(url));
    if (String(url).startsWith("/api/")) return new Response("ไม่พบไฟล์", { status: 404 });
    const data = JSON.parse(opts.body);
    bodies.push(data);
    const delta = data.messages.at(-1).role === "tool"
      ? { content: "ตอบแล้ว" }
      : { tool_calls: [{ index: 0, id: "acct1", function: { name: "account_status", arguments: "{}" } }] };
    return new Response("data: " + JSON.stringify({ choices: [{ delta }] }) + "\n\ndata: [DONE]\n");
  };
  await import("../src/app.js");
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(ui.agentName.maxLength, 40);
  assert.equal(ui.agentPersona.maxLength, 500);
  ui.apiKey.value = "gateway-secret";
  ui.saveKey.onclick();
  ui.agentName.value = "  แพนด้า  ";
  ui.agentPersona.value = "ตอบกระชับ เป็นกันเอง";
  await ui.saveIdentity.onclick();
  assert.equal(storage.get("sydear-agent.agent-name"), "แพนด้า");
  assert.equal(storage.get("sydear-agent.agent-persona"), "ตอบกระชับ เป็นกันเอง");
  assert.equal(ui.identityState.textContent, "บันทึกตัวตนของผู้ช่วยแล้ว");

  ui.model.value = "glm-5.3-flash";
  ui.input.value = "เครดิตเหลือเท่าไหร่";
  await ui.composer.onsubmit({ preventDefault() {} });

  assert.equal(confirms, 0, "account_status needs no confirmation");
  assert.equal(bodies.length, 2);
  const system = bodies[0].messages[0].content;
  assert.match(system, /คุณคือ แพนด้า/);
  assert.ok(system.includes("ตอบกระชับ เป็นกันเอง"));
  assert.ok(system.includes("glm-5.3-flash"));
  assert.ok(system.includes("Asia/Bangkok"));
  assert.match(system, /ห้ามเรียก compute_status เพื่อดูเครดิต/);
  assert.ok(bodies[0].tools.some(t => t.function.name === "account_status"));
  const tool = bodies[1].messages.at(-1);
  assert.equal(tool.role, "tool");
  const out = JSON.parse(tool.content);
  assert.equal(out.mode, "static");
  assert.equal(out.agent_name, "แพนด้า");
  assert.equal(out.active_model, "glm-5.3-flash");
  assert.match(out.note, /agent\.sydear\.space/);
  assert.equal(ui.chat.children.at(-1).textContent.includes("ตอบแล้ว"), true);
});
