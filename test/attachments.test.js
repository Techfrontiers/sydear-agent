import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  MAX_ATTACHMENTS, buildUserContent, classifyFile, contentImages, contentText, decodeTextBytes,
  fitImagesToBudget, friendlyVisionError, isSafeImageDataUrl, pngMedia, sanitizeMedia,
  stripUiFields, truncateTextFile, OMITTED_IMAGE_TEXT,
} from "../src/attachments.js";
import { ToolRegistry } from "../src/tools.js";
import { registerComputeTools } from "../src/compute.js";
import { runTurn } from "../src/agent.js";

const PNG_BYTES = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 73, 72, 68, 82]);
const PNG_URL = "data:image/png;base64," + Buffer.from(PNG_BYTES).toString("base64");

test("classifyFile accepts images and text/code files, rejects others", () => {
  assert.equal(classifyFile({ name: "a.png", type: "image/png" }), "image");
  assert.equal(classifyFile({ name: "a.jpg", type: "image/jpeg" }), "image");
  assert.equal(classifyFile({ name: "a.webp", type: "image/webp" }), "image");
  assert.equal(classifyFile({ name: "a.gif", type: "image/gif" }), "image");
  assert.equal(classifyFile({ name: "a.bmp", type: "image/bmp" }), null);
  for (const name of ["n.txt", "r.md", "d.json", "t.csv", "a.js", "a.ts", "a.py", "i.html", "s.css",
    "x.xml", "c.yaml", "c.yml", "l.log", "q.sql", "r.sh", ".env.example", "v.svg"])
    assert.equal(classifyFile({ name, type: "" }), "text", name);
  assert.equal(classifyFile({ name: "a.svg", type: "image/svg+xml" }), "text");
  assert.equal(classifyFile({ name: "doc.pdf", type: "application/pdf" }), null);
  assert.equal(classifyFile({ name: "app.exe", type: "application/octet-stream" }), null);
  assert.equal(MAX_ATTACHMENTS, 4);
});

test("data URL validation is strict (XSS safety)", () => {
  assert.equal(isSafeImageDataUrl(PNG_URL), true);
  assert.equal(isSafeImageDataUrl("data:image/svg+xml;base64,PHN2Zz4="), false);
  assert.equal(isSafeImageDataUrl("data:image/png;base64,AAAA\" onerror=\"alert(1)"), false);
  assert.equal(isSafeImageDataUrl("javascript:alert(1)"), false);
  assert.equal(isSafeImageDataUrl("https://evil.example/x.png"), false);
  assert.equal(isSafeImageDataUrl("data:text/html;base64,AAAA"), false);
  assert.deepEqual(sanitizeMedia([{ type: "image", dataUrl: "javascript:alert(1)" },
    { type: "image", dataUrl: PNG_URL, bytes: 16, label: "<b>x</b>" }]).map(m => m.dataUrl), [PNG_URL]);
});

test("text files decode strictly and truncate at 100 KB with a notice", () => {
  assert.equal(decodeTextBytes(new TextEncoder().encode("สวัสดี")), "สวัสดี");
  assert.equal(decodeTextBytes(Uint8Array.from([0x61, 0, 0x62])), null);
  assert.equal(decodeTextBytes(Uint8Array.from([0xff, 0xfe, 0xfd])), null);
  const big = "ก".repeat(60_000); // 180 KB
  const cut = truncateTextFile(big);
  assert.equal(cut.truncated, true);
  assert.ok(new TextEncoder().encode(cut.text).length <= 100 * 1024);
  const content = buildUserContent("อ่านไฟล์นี้", [{ kind: "text", name: "big.txt", bytes: cut.bytes,
    text: cut.text, truncated: true }]);
  assert.equal(typeof content, "string");
  assert.match(content, /ตัดเนื้อหาไฟล์/);
});

test("attachment payload: text files inline with delimiters, images as image_url parts", () => {
  const plain = buildUserContent("hello", []);
  assert.equal(plain, "hello");
  const withFile = buildUserContent("สรุปให้หน่อย", [{ kind: "text", name: "a.csv", bytes: 7, text: "a,b\n1,2\n" }]);
  assert.equal(typeof withFile, "string");
  assert.ok(withFile.startsWith("สรุปให้หน่อย\n\n[ไฟล์แนบ: a.csv · 7 B]\n"));
  assert.match(withFile, /a,b\n1,2/);
  assert.match(withFile, /\[จบไฟล์แนบ: a\.csv\]$/);
  // file with backticks gets a longer fence
  const fenced = buildUserContent("", [{ kind: "text", name: "r.md", bytes: 3, text: "\x60\x60\x60js\n" }]);
  assert.match(fenced, /\x60\x60\x60\x60\n/);
  // attachment-only image message
  const img = buildUserContent("", [{ kind: "image", name: "p.png", dataUrl: PNG_URL }]);
  assert.deepEqual(img, [{ type: "image_url", image_url: { url: PNG_URL } }]);
  const both = buildUserContent("ดูรูป", [{ kind: "image", name: "p.png", dataUrl: PNG_URL },
    { kind: "text", name: "n.txt", bytes: 2, text: "hi" }]);
  assert.equal(both[0].type, "text");
  assert.match(both[0].text, /^ดูรูป\n\n\[ไฟล์แนบ: n\.txt/);
  assert.deepEqual(both[1], { type: "image_url", image_url: { url: PNG_URL } });
  // unsafe image data is dropped
  assert.equal(buildUserContent("x", [{ kind: "image", dataUrl: "javascript:alert(1)" }]), "x");
  assert.equal(contentText(both).startsWith("ดูรูป"), true);
  assert.deepEqual(contentImages(both), [PNG_URL]);
});

test("image budget drops oldest images from the outgoing request only", () => {
  const big = "data:image/png;base64," + "A".repeat(400);
  const messages = [
    { role: "user", content: [{ type: "text", text: "1" }, { type: "image_url", image_url: { url: big } }] },
    { role: "assistant", content: "ok" },
    { role: "user", content: [{ type: "image_url", image_url: { url: big } }] },
  ];
  const out = fitImagesToBudget(messages, 500);
  assert.deepEqual(out[0].content[1], { type: "text", text: OMITTED_IMAGE_TEXT });
  assert.equal(out[2].content[0].type, "image_url");
  assert.equal(messages[0].content[1].type, "image_url", "input not mutated");
  assert.equal(fitImagesToBudget(messages, 10_000), messages);
});

test("stripUiFields removes persisted screenshot media before sending", () => {
  const out = stripUiFields([{ role: "tool", tool_call_id: "t", content: "x", media: [{ dataUrl: PNG_URL }], toolName: "compute_screenshot" }]);
  assert.deepEqual(out, [{ role: "tool", tool_call_id: "t", content: "x" }]);
});

test("vision errors map to a friendly Thai hint", () => {
  assert.match(friendlyVisionError("'glm-5.2' does not support image input. Use 'sydear-singularity'"), /ไม่รองรับการดูรูปภาพ/);
  assert.match(friendlyVisionError("input exceeds max 1000000 chars (got 1200000)", { hadImages: true }), /ใหญ่เกินเพดาน/);
  assert.equal(friendlyVisionError("หยุดแล้ว"), "หยุดแล้ว");
});

test("compute_screenshot returns compact text for the model and PNG media for the UI", async () => {
  const registry = new ToolRegistry();
  const png = new Uint8Array(20700);
  png.set(PNG_BYTES.subarray(0, 8));
  registerComputeTools(registry, { id: "instabox", screenshot: async () => png });
  const result = await registry.call("compute_screenshot", "{}");
  assert.equal(result.text, "Captured PNG screenshot (20,700 bytes). Displayed to the user in chat.");
  assert.equal(result.text.includes("base64"), false);
  assert.equal(result.media.length, 1);
  assert.equal(result.media[0].mimeType, "image/png");
  assert.equal(result.media[0].bytes, 20700);
  assert.equal(isSafeImageDataUrl(result.media[0].dataUrl), true);
  assert.equal(pngMedia(Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9])), null);
  const none = new ToolRegistry();
  registerComputeTools(none, { id: "instabox", screenshot: async () => null });
  assert.equal(await none.call("compute_screenshot", "{}"), "เครื่องนี้ไม่มีเดสก์ท็อปให้จับภาพ");
});

test("agent propagates screenshot media to onTool, keeps tool text compact, strips UI media", async () => {
  const registry = new ToolRegistry();
  const png = new Uint8Array(1234);
  png.set(PNG_BYTES.subarray(0, 8));
  registerComputeTools(registry, { id: "instabox", screenshot: async () => png });
  const seen = [];
  const requests = [];
  let round = 0;
  const history = [{ role: "tool", tool_call_id: "old", content: "Captured PNG screenshot (1 bytes). Displayed to the user in chat.",
    media: [{ type: "image", dataUrl: PNG_URL }], toolName: "compute_screenshot" }];
  await runTurn({
    history, system: "s", text: "จับภาพหน้าจอ", registry,
    chat: async ({ messages }) => {
      requests.push(messages);
      round++;
      if (round === 1) return { content: "", toolCalls: [{ id: "c1", name: "compute_screenshot", arguments: "{}" }] };
      return { content: "นี่คือภาพหน้าจอ", toolCalls: [] };
    },
    approve: async () => true,
    onTool: (name, info) => seen.push({ name, info }),
  });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].name, "compute_screenshot");
  assert.equal(seen[0].info.media.length, 1);
  assert.equal(isSafeImageDataUrl(seen[0].info.media[0].dataUrl), true);
  const toolMsg = history.find(m => m.tool_call_id === "c1");
  assert.equal(toolMsg.content, "Captured PNG screenshot (1,234 bytes). Displayed to the user in chat.");
  assert.equal(JSON.stringify(requests).includes("base64"), false, "no base64 in model requests");
  assert.equal(requests[0].some(m => "media" in m || "toolName" in m), false, "UI fields stripped");
});

test("multimodal user content reaches the chat request unchanged", async () => {
  const registry = new ToolRegistry();
  let sent;
  const content = buildUserContent("ดูรูปนี้", [{ kind: "image", name: "p.png", dataUrl: PNG_URL }]);
  await runTurn({
    history: [], system: "s", text: content, registry,
    chat: async ({ messages }) => { sent = messages; return { content: "เห็นแล้ว", toolCalls: [] }; },
  });
  assert.deepEqual(sent.at(-1), { role: "user", content });
});

// ---------- DOM-double checks for composer send state with attachments ----------
class Element {
  children = [];
  value = "";
  disabled = false;
  hidden = false;
  listeners = {};
  attrs = {};
  classList = { add() {}, remove() {}, toggle(c, v) { this[c] = v; }, contains() { return false; }, state: {} };
  addEventListener(name, fn) { (this.listeners[name] ||= []).push(fn); this["on" + name] = fn; }
  append(...children) { this.children.push(...children); }
  replaceChildren(...c) { this.children = [...c]; }
  remove() {}
  focus() {}
  click() { this.onclick?.({}); }
  setAttribute(k, v) { this.attrs[k] = v; }
}

test("syncSendState allows sending with an attachment and empty text", async () => {
  const html = readFileSync("index.html", "utf8");
  assert.match(html, /id="attachBtn"/);
  assert.match(html, /id="attachInput"[^>]*multiple/);
  assert.match(html, /id="lightbox"/);
  const ui = Object.fromEntries([...html.matchAll(/id="([^"]+)"/g)].map(m => [m[1], new Element()]));
  globalThis.document = { getElementById: id => ui[id] ?? null, createElement: () => new Element(),
    createDocumentFragment: () => new Element(), documentElement: new Element() };
  const storage = new Map();
  Object.defineProperty(globalThis, "localStorage", { value: {
    getItem: k => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, v), removeItem: k => storage.delete(k),
  }, configurable: true });
  const chats = [];
  globalThis.fetch = async (url, opts = {}) => {
    if (String(url).startsWith("skills/")) return new Response(readFileSync(url));
    if (String(url).startsWith("/api/")) return new Response("ไม่พบไฟล์", { status: 404 });
    chats.push(JSON.parse(opts.body));
    return new Response('data: {"choices":[{"delta":{"content":"อ่านแล้ว"}}]}\n\ndata: [DONE]\n');
  };
  await import("../src/app.js?attachments");
  await new Promise(resolve => setImmediate(resolve));
  ui.apiKey.value = "gateway-secret";
  ui.saveKey.onclick();
  ui.input.value = "";
  assert.equal(ui.send.classList.inactive, true, "empty text and no attachment: inactive");

  // Attach a text file through the hidden file input.
  const file = new File(["# หัวข้อ\nhello"], "notes.md", { type: "text/markdown" });
  ui.attachInput.files = [file];
  await ui.attachInput.onchange?.({});
  for (const fn of ui.attachInput.listeners.change || []) await fn({});
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(ui.send.classList.inactive, false, "attachment alone activates send");
  assert.equal(ui.attachTray.hidden, false);

  await ui.composer.onsubmit({ preventDefault() {} });
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(chats.length, 1, "attachment-only message sent");
  const user = chats[0].messages.find(m => m.role === "user");
  assert.match(user.content, /\[ไฟล์แนบ: notes\.md/);
  assert.match(user.content, /hello/);
  assert.equal(ui.attachTray.hidden, true, "tray cleared after send");
  assert.equal(ui.send.classList.inactive, true);
});
