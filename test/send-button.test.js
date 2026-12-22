import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// Minimal DOM double, same shape as test/web.test.js.
class Element {
  children = [];
  value = "";
  disabled = false;
  listeners = {};
  classList = { add() {}, remove() {}, toggle() {}, contains() { return false; } };
  addEventListener(name, fn) { (this.listeners[name] ||= []).push(fn); this["on" + name] = fn; }
  append(...children) { this.children.push(...children); }
  replaceChildren() { this.children = []; }
  remove() {}
  focus() {}
  setAttribute() {}
}

test("send button stays usable after the first message and sends the second", async () => {
  const html = readFileSync("index.html", "utf8");
  const ui = Object.fromEntries([...html.matchAll(/id="([^"]+)"/g)].map(m => [m[1], new Element()]));
  globalThis.document = { getElementById: id => ui[id] ?? null, createElement: () => new Element(),
    documentElement: new Element() };
  const storage = new Map();
  Object.defineProperty(globalThis, "localStorage", { value: {
    getItem: k => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, v), removeItem: k => storage.delete(k),
  }, configurable: true });
  const chats = [];
  globalThis.fetch = async (url, opts = {}) => {
    if (String(url).startsWith("skills/")) return new Response(readFileSync(url));
    if (String(url).startsWith("/api/")) return new Response("ไม่พบไฟล์", { status: 404 });
    chats.push(JSON.parse(opts.body));
    return new Response('data: {"choices":[{"delta":{"content":"ตอบแล้ว"}}]}\n\ndata: [DONE]\n');
  };
  await import("../src/app.js?send-button-regression");
  await new Promise(resolve => setImmediate(resolve));
  ui.apiKey.value = "gateway-secret";
  ui.saveKey.onclick();

  const submit = async text => {
    ui.input.value = text;
    for (const fn of ui.input.listeners.input || []) fn({ target: ui.input });
    // Clicking the submit button submits the form.
    await ui.composer.onsubmit({ preventDefault() {} });
    await new Promise(resolve => setTimeout(resolve, 20));
  };

  await submit("ข้อความแรก");
  assert.equal(chats.length, 1, "first message sent");
  assert.equal(ui.send.disabled, false, "send button must not stay disabled after the first turn");

  ui.input.value = "ข้อความที่สอง";
  for (const fn of ui.input.listeners.keyup || []) fn({ target: ui.input });
  assert.equal(ui.send.disabled, false, "send button enabled for the second message");
  assert.equal(ui.send.hidden, false, "send button visible after the turn");
  await ui.composer.onsubmit({ preventDefault() {} });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(chats.length, 2, "second message sent by clicking send");
  assert.equal(ui.send.disabled, false, "send button still enabled after the second turn");
});

test("mobile keyboard and chat layout rules are present", () => {
  const html = readFileSync("index.html", "utf8");
  assert.match(html, /interactive-widget=resizes-content/);
  assert.match(html, /html,body\{height:100%;overflow:hidden;overscroll-behavior:none\}/);
  assert.match(html, /\.msg\.user\{align-self:flex-end;margin-left:auto/);
  assert.match(html, /\.msg\.assistant:not\(\.tool\)::before\{[^}]*background-color:#6D28D9;background-image:url\(/);
  assert.doesNotMatch(html, /background:var\(--grad\) url\(/);
  const app = readFileSync("src/app.js", "utf8");
  assert.match(app, /visualViewport/);
  assert.doesNotMatch(app, /sendBtn\.disabled = true;\n\s*try/);
});
