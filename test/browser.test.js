import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWebServer } from "../scripts/serve-web.mjs";

// Real Chromium via CDP, no extra dependencies. Skipped where no browser exists
// (CI unit job); run locally with CHROME_BIN set or Playwright's chromium cache.
const candidates = [process.env.CHROME_BIN,
  `${process.env.HOME}/.cache/ms-playwright/chromium_headless_shell-1248/chrome-headless-shell-linux64/chrome-headless-shell`,
  `${process.env.HOME}/.cache/ms-playwright/chromium-1248/chrome-linux64/chrome`,
  "/usr/bin/chromium", "/usr/bin/google-chrome"].filter(Boolean);
// Opt-in: SYDEAR_BROWSER_TEST=1 npm test (real Chromium + mock services).
// CI runners may have a browser binary but no display/sandbox setup, so the
// default suite must not depend on it.
const chromeBin = process.env.SYDEAR_BROWSER_TEST === "1"
  ? candidates.find(p => existsSync(p)) : null;

const MOCK = `
window.__confirmTexts = []; window.__confirmResult = false; window.__gatewayBodies = [];
window.confirm = text => { window.__confirmTexts.push(text); return window.__confirmResult; };
// SweetAlert2 auto-answer for legacy flows: mirrors the old confirm() mock.
// Set window.__swalReal = true to use the real SweetAlert2 popup instead.
window.__swalShown = [];
(() => {
  let real;
  const wrapped = function (opts = {}) {
    const text = [opts.title, opts.text, opts.html && opts.html.textContent].filter(Boolean).join(String.fromCharCode(10));
    window.__confirmTexts.push(text);
    window.__swalShown.push({ title: opts.title, text: opts.text, deny: !!opts.showDenyButton });
    if (opts.input) return Promise.resolve({ isConfirmed: !!window.__confirmResult, value: window.__promptResult ?? opts.inputValue });
    if (opts.showDenyButton && window.__swalChoice) {
      const c = window.__swalChoice; window.__swalChoice = null;
      return Promise.resolve({ isConfirmed: c === 'once', isDenied: c === 'always', isDismissed: c === 'cancel' });
    }
    return Promise.resolve({ isConfirmed: !!window.__confirmResult, isDenied: false });
  };
  Object.defineProperty(window, 'Swal', {
    configurable: true,
    get() { return real; },
    set(v) {
      real = v;
      if (v && typeof v.fire === 'function' && !v.__testWrapped) {
        const orig = v.fire;
        v.fire = function (...args) { return window.__swalReal ? orig.apply(this, args) : wrapped(args[0] || {}); };
        v.__testWrapped = true;
      }
    },
  });
})();
window.__marker = 'mock-installed';
const realFetch = window.fetch.bind(window);
window.fetch = async (url, opts = {}) => {
  const u = String(url);
  if (u.includes("demo-underscore.invalid")) {
    const data = JSON.parse(opts.body);
    if (!data.id) return new Response(null, { status: 202 });
    const result = data.method === "initialize" ? { protocolVersion: "2025-03-26" }
      : data.method === "tools/list"
        ? { tools: [{ name: "now", inputSchema: { type: "object" } }] }
        : { content: [{ type: "text", text: "noon" }] };
    return Response.json({ id: data.id, result });
  }
  if (u.includes("sydear.space/v1/chat/completions")) {
    const data = JSON.parse(opts.body);
    window.__gatewayBodies.push(data);
    const last = data.messages.at(-1);
    if (last.content?.includes("STALL")) {
      const stream = new ReadableStream({ start(c) {
        c.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"partial"}}]}\\n\\n'));
        opts.signal?.addEventListener("abort", () => c.error(new DOMException("aborted", "AbortError")));
      }});
      return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
    }
    const system = data.messages[0].content;
    const userText = typeof last.content === "string" ? last.content : "";
    const offered = (data.tools || []).map(t => t.function?.name);
    window.__lastTools = offered;
    const call = (name, args) => ({ tool_calls: [{ index: 0, id: "m" + window.__gatewayBodies.length,
      function: { name, arguments: JSON.stringify(args) } }] });
    let delta2 = null;
    if (last.role === "tool" && data.messages.some(m => m.role === "tool" &&
        String(m.content).match(/ความจำ/))) delta2 = { content: "รับทราบข้อมูลแล้ว" };
    else if (userText.includes("AUTOLEARN_SAVE"))
      delta2 = offered.includes("memory_save")
        ? call("memory_save", { fact: "ผู้ใช้ชื่อไซเดียร์ และชอบให้ตอบเป็นภาษาไทย", category: "profile" })
        : { content: "ไม่มีเครื่องมือความจำ" };
    else if (userText.includes("AUTOLEARN_FORGET"))
      delta2 = offered.includes("memory_forget") ? call("memory_forget", { query_or_id: "ไซเดียร์" })
        : { content: "ไม่มีเครื่องมือความจำ" };
    else if (userText.includes("AUTOLEARN_SECRET"))
      delta2 = call("memory_save", { fact: "API key ของฉันคือ abc123XYZ789" });
    const delta = delta2 ? delta2 : last.content?.includes("จำไว้ว่า") ? { content: "จำแล้ว" }
      : last.content?.includes("ฉันชื่ออะไร")
        ? { content: system.includes("ไซเดียร์") && system.includes("เวลาไทย")
            ? "คุณชื่อไซเดียร์ ใช้เวลาไทย" : "ไม่ทราบ" }
      : last.role === "tool" ? { content: "mock success" }
      : { tool_calls: [{ index: 0, id: "t1", function: { name: "demo___now", arguments: "{}" } }] };
    return new Response("data: " + JSON.stringify({ choices: [{ delta }] }) +
      "\\n\\ndata: [DONE]\\n", { headers: { "Content-Type": "text/event-stream" } });
  }
  return realFetch(url, opts);
};`;

async function launch() {
  const dir = mkdtempSync(join(tmpdir(), "sydear-chrome-"));
  const proc = spawn(chromeBin, ["--headless", "--no-sandbox", "--disable-gpu",
    `--user-data-dir=${dir}`, "--remote-debugging-port=0", "about:blank"],
    { stdio: ["ignore", "ignore", "pipe"] });
  let port;
  for (let i = 0; i < 100 && !port; i++) {
    try { port = readFileSync(join(dir, "DevToolsActivePort"), "utf8").split("\n")[0]; }
    catch { await new Promise(r => setTimeout(r, 100)); }
  }
  assert.ok(port, "chromium DevTools port");
  const target = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`,
    { method: "PUT" })).json();
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0; const pending = new Map();
  ws.onmessage = e => {
    const msg = JSON.parse(e.data);
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
  };
  const send = (method, params = {}) => new Promise(resolve => {
    const mid = ++id; pending.set(mid, resolve);
    ws.send(JSON.stringify({ id: mid, method, params }));
  });
  const evaluate = async expression => {
    const msg = await send("Runtime.evaluate",
      { expression, awaitPromise: true, returnByValue: true });
    if (msg.result?.exceptionDetails)
      throw new Error(msg.result.exceptionDetails.exception?.description || "evaluate failed");
    return msg.result?.result?.value;
  };
  const waitFor = async (expression, label) => {
    for (let i = 0; i < 100; i++) {
      if (await evaluate(expression)) return;
      await new Promise(r => setTimeout(r, 100));
    }
    throw new Error("timeout waiting: " + label + " page=" +
      await evaluate("document.body.innerText.slice(0,500)"));
  };
  return { proc, send, evaluate, waitFor, port };
}

test("real browser desktop+mobile, mock gateway/MCP, approve/reject/stop/reload",
  { skip: !chromeBin && "no chromium binary" }, async t => {
  const server = createWebServer(process.cwd());
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}/`;
  const { proc, send, evaluate, waitFor } = await launch();
  t.after(() => proc.kill());
  await send("Page.enable"); await send("Runtime.enable");
  await send("Page.addScriptToEvaluateOnNewDocument", { source: MOCK });

  for (const width of [1280, 360]) {
    await send("Emulation.setDeviceMetricsOverride",
      { width, height: 800, deviceScaleFactor: 1, mobile: width < 640 });
    await send("Page.navigate", { url: base });
    await waitFor(`document.querySelectorAll('#model option').length === 9`, "models " + width);
    assert.equal(await evaluate("document.documentElement.scrollWidth <= innerWidth + 1"), true,
      "no horizontal overflow at " + width);
    // key + MCP demo_ connect
    await evaluate(`(() => {
      document.getElementById('toggleSettings').click();
      const key = document.getElementById('apiKey'); key.value = 'mock-key';
      document.getElementById('saveKey').click();
      document.getElementById('serverName').value = 'demo_';
      document.getElementById('serverUrl').value = 'https://demo-underscore.invalid/mcp';
      document.querySelectorAll('details')[2].open = true;
      document.getElementById('connect').click();
    })()`);
    await waitFor(`document.getElementById('status').textContent.includes('พบ 1')`, "mcp connect");
    // reject approval
    await evaluate(`window.__confirmResult = false;
      document.getElementById('input').value = 'time';
      document.getElementById('composer').requestSubmit();`);
    await waitFor(`document.body.innerText.includes('ยกเลิกงานก่อนเรียก')`, "reject");
    assert.match(await evaluate("window.__confirmTexts.at(-1)"),
      /อนุญาตให้เรียกใช้เครื่องมือภายนอก\?/);
    // approve
    await evaluate(`window.__confirmResult = true;
      document.getElementById('input').value = 'time again';
      document.getElementById('composer').requestSubmit();`);
    await waitFor(`document.body.innerText.includes('mock success')`, "approve success");
    // streaming stall + stop
    await evaluate(`document.getElementById('input').value = 'STALL please';
      document.getElementById('composer').requestSubmit();`);
    await waitFor(`document.body.innerText.includes('partial')`, "partial stream");
    await evaluate("document.getElementById('stop').click()");
    await waitFor(`document.body.innerText.includes('หยุดแล้ว')`, "stopped");
    // reload keeps key + model + chat history (history is saved by default)
    await send("Page.reload");
    await waitFor(`document.querySelectorAll('#model option').length === 9`, "reload");
    assert.equal(await evaluate(
      "localStorage.getItem('sydear-agent.gateway-key')"), "mock-key");
    await waitFor(`document.querySelectorAll('#chat .msg').length > 0`, "history restored " + width);
    assert.equal(await evaluate("document.body.innerText.includes('mock success')"), true);
    // start fresh for the next viewport pass
    await evaluate("document.getElementById('reset').click()");
  }
});

test("acceptance: confirmed memory survives reload/new room, deleted memory not attached",
  { skip: !chromeBin && "no chromium binary" }, async t => {
  const server = createWebServer(process.cwd());
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}/`;
  const { proc, send, evaluate, waitFor } = await launch();
  t.after(() => proc.kill());
  await send("Page.enable"); await send("Runtime.enable");
  await send("Page.addScriptToEvaluateOnNewDocument", { source: MOCK });
  await send("Emulation.setDeviceMetricsOverride",
    { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  await send("Page.navigate", { url: base });
  await waitFor(`document.querySelectorAll('#model option').length === 9`, "load");
  await evaluate(`(() => {
    document.getElementById('toggleSettings').click();
    document.getElementById('apiKey').value = 'mock-key';
    document.getElementById('saveKey').click();
    const persist = document.getElementById('persistHistory');
    persist.checked = true; persist.onchange();
    window.__confirmResult = true;
  })()`);
  await evaluate(`document.getElementById('input').value =
      'จำไว้ว่าฉันชื่อไซเดียร์ และใช้เวลาไทยในการทำรายงาน';
    document.getElementById('composer').requestSubmit();`);
  await waitFor(`document.body.innerText.includes('จำแล้ว')`, "memory saved");
  // Auto-learning is ON by default: "จำไว้ว่า" is saved without a confirmation popup.
  assert.equal(await evaluate("window.__confirmTexts.some(t => t.includes('บันทึกความจำนี้ไหม'))"), false);
  await waitFor(`document.getElementById('memoryList').textContent.includes('เรียนรู้อัตโนมัติ')`, "auto badge");
  // close/reopen (reload) + new room
  await send("Page.reload");
  await waitFor(`document.querySelectorAll('#model option').length === 9`, "reload");
  await evaluate(`window.__confirmResult = true;
    document.getElementById('toggleSettings').click();
    document.getElementById('newSession').click();`);
  await new Promise(r => setTimeout(r, 500));
  await evaluate(`document.getElementById('input').value = 'ฉันชื่ออะไร และใช้เวลาโซนไหน';
    document.getElementById('composer').requestSubmit();`);
  await waitFor(`document.body.innerText.includes('คุณชื่อไซเดียร์ ใช้เวลาไทย')`, "recall");
  // delete memory, new room, must not attach again
  await evaluate(`document.getElementById('toggleSettings').click();
    [...document.querySelectorAll('#memoryList button')]
      .find(b => b.textContent === 'ลบความจำ').click();`);
  await waitFor(`!document.getElementById('memoryList').textContent.includes('ไซเดียร์')`, "deleted");
  await evaluate(`document.getElementById('newSession').click();`);
  await new Promise(r => setTimeout(r, 500));
  await evaluate(`document.getElementById('input').value = 'ฉันชื่ออะไร และใช้เวลาโซนไหน';
    document.getElementById('composer').requestSubmit();`);
  await waitFor(`document.body.innerText.includes('ไม่ทราบ')`, "no deleted memory");
  const lastSystem = await evaluate(
    "window.__gatewayBodies.at(-1).messages[0].content");
  assert.doesNotMatch(lastSystem, /ไซเดียร์/);
});

test("stage 2.4 browser: multi-tab IndexedDB appends + preview equals request",
  { skip: !chromeBin && "no chromium binary" }, async t => {
  const server = createWebServer(process.cwd());
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}/`;
  const { proc, send, evaluate, waitFor, port } = await launch();
  t.after(() => proc.kill());
  await send("Page.enable"); await send("Runtime.enable");
  await send("Page.addScriptToEvaluateOnNewDocument", { source: MOCK });
  await send("Page.navigate", { url: base });
  await waitFor(`document.querySelectorAll('#model option').length === 9`, "load");

  // Legacy memory: preview must show exactly what the request sends.
  await evaluate(`(() => {
    localStorage.setItem('sydear-agent.memory', 'ใช้เวลาไทยในการทำรายงาน');
    localStorage.setItem('sydear-agent.gateway-key', 'mock-key');
    const input = document.getElementById('input');
    input.value = 'ฉันชื่ออะไร และใช้เวลาโซนไหน';
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await waitFor(`document.getElementById('memoryPreview').textContent.includes('ใช้เวลาไทย')`,
    "preview shows legacy");
  const preview = await evaluate("document.getElementById('memoryPreview').textContent");
  // P1-07: preview rendered while settings are closed is hidden, so
  // it is not consent; the send must ask first.
  await evaluate(`window.__confirmResult = true;
    document.getElementById('composer').requestSubmit();`);
  await waitFor(`window.__gatewayBodies.length >= 1`, "gateway called");
  const system = await evaluate("window.__gatewayBodies.at(-1).messages[0].content");
  assert.ok(system.includes("ใช้เวลาไทยในการทำรายงาน"), "legacy in request body");
  assert.ok(preview.includes("ใช้เวลาไทยในการทำรายงาน"), "legacy in preview");

  // Multi-tab: second tab, same origin/profile, concurrent appends to
  // one session through real IndexedDB transactions.
  const sessionId = await evaluate(`(async () => {
    const { createIndexedDBStorage } = await import('/src/storage-indexeddb.js');
    const { createSessionManager } = await import('/src/sessions.js');
    const store = await createIndexedDBStorage().init();
    window.__sm = createSessionManager(store, { owner: 'tab-test', channel: 'web' });
    const s = await window.__sm.create('multi-tab');
    return s.id;
  })()`);
  const target2 = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`,
    { method: "PUT" })).json();
  const ws2 = new WebSocket(target2.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws2.onopen = res; ws2.onerror = rej; });
  t.after(() => ws2.close());
  let id2 = 0; const pending2 = new Map();
  ws2.onmessage = e => {
    const msg = JSON.parse(e.data);
    if (msg.id && pending2.has(msg.id)) { pending2.get(msg.id)(msg); pending2.delete(msg.id); }
  };
  const send2 = (method, params = {}) => new Promise(resolve => {
    const mid = ++id2; pending2.set(mid, resolve);
    ws2.send(JSON.stringify({ id: mid, method, params }));
  });
  const evaluate2 = async expression => {
    const msg = await send2("Runtime.evaluate",
      { expression, awaitPromise: true, returnByValue: true });
    if (msg.result?.exceptionDetails)
      throw new Error(msg.result.exceptionDetails.exception?.description || "evaluate2 failed");
    return msg.result?.result?.value;
  };
  await send2("Page.enable"); await send2("Runtime.enable");
  await send2("Page.navigate", { url: base });
  for (let i = 0; i < 100; i++) {
    if (await evaluate2("document.querySelectorAll('#model option').length === 9")) break;
    await new Promise(r => setTimeout(r, 100));
  }
  const appendExpr = prefix => `(async () => {
    if (!window.__sm) {
      const { createIndexedDBStorage } = await import('/src/storage-indexeddb.js');
      const { createSessionManager } = await import('/src/sessions.js');
      const store = await createIndexedDBStorage().init();
      window.__sm = createSessionManager(store, { owner: 'tab-test', channel: 'web' });
    }
    const out = [];
    await Promise.all(Array.from({ length: 20 }, (_, i) =>
      window.__sm.appendTurn(${JSON.stringify(sessionId)}, '${prefix}-' + i,
        [{ role: 'user', content: '${prefix} ' + i }])
        .then(r => out.push(r.turn.seq))));
    return out;
  })()`;
  const [seqA, seqB] = await Promise.all([evaluate(appendExpr("a")), evaluate2(appendExpr("b"))]);
  const all = [...seqA, ...seqB];
  assert.equal(new Set(all).size, 40, "multi-tab sequences unique");
  const turnCount = await evaluate(
    `window.__sm.get(${JSON.stringify(sessionId)}).then(s => s.turnCount)`);
  assert.equal(turnCount, 40);
});

test("stage 2.4 review: cross-tab memory sync, unseen-memory confirm, migration",
  { skip: !chromeBin && "no chromium binary" }, async t => {
  const server = createWebServer(process.cwd());
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}/`;
  const { proc, send, evaluate, waitFor, port } = await launch();
  t.after(() => proc.kill());
  await send("Page.enable"); await send("Runtime.enable");
  await send("Page.addScriptToEvaluateOnNewDocument", { source: MOCK });
  await send("Page.navigate", { url: base });
  await waitFor(`document.querySelectorAll('#model option').length === 9`, "tab A load");

  const target2 = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`,
    { method: "PUT" })).json();
  const ws2 = new WebSocket(target2.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws2.onopen = res; ws2.onerror = rej; });
  t.after(() => ws2.close());
  let id2 = 0; const pending2 = new Map();
  ws2.onmessage = e => {
    const msg = JSON.parse(e.data);
    if (msg.id && pending2.has(msg.id)) { pending2.get(msg.id)(msg); pending2.delete(msg.id); }
  };
  const send2 = (method, params = {}) => new Promise(resolve => {
    const mid = ++id2; pending2.set(mid, resolve);
    ws2.send(JSON.stringify({ id: mid, method, params }));
  });
  const evaluate2 = async expression => {
    const msg = await send2("Runtime.evaluate",
      { expression, awaitPromise: true, returnByValue: true });
    if (msg.result?.exceptionDetails)
      throw new Error(msg.result.exceptionDetails.exception?.description || "evaluate2 failed");
    return msg.result?.result?.value;
  };
  const waitFor2 = async (expression, label) => {
    for (let i = 0; i < 100; i++) {
      if (await evaluate2(expression)) return;
      await new Promise(r => setTimeout(r, 100));
    }
    throw new Error("timeout waiting tab B: " + label);
  };
  await send2("Page.enable"); await send2("Runtime.enable");
  await send2("Page.addScriptToEvaluateOnNewDocument", { source: MOCK });
  await send2("Page.navigate", { url: base });
  await waitFor2(`document.querySelectorAll('#model option').length === 9`, "tab B load");

  // Tab A: key + query, preview empty.
  await evaluate(`(() => {
    localStorage.setItem('sydear-agent.gateway-key', 'mock-key');
    const input = document.getElementById('input');
    input.value = 'ฉันชื่ออะไร และใช้เวลาโซนไหน';
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await waitFor(`document.getElementById('memoryPreview').textContent === 'ไม่มี'`, "A preview empty");

  // Tab B adds memory through the UI: BroadcastChannel syncs A's preview.
  await evaluate2(`(() => {
    document.getElementById('toggleSettings').click();
    document.getElementById('newMemory').value = 'ฉันชื่อไซเดียร์ ใช้เวลาไทย';
    document.getElementById('addMemory').click();
  })()`);
  await waitFor(`document.getElementById('memoryPreview').textContent.includes('ไซเดียร์')`,
    "A preview synced from B");
  // P1-07: assertion changed with the requirement — BroadcastChannel
  // updating hidden DOM no longer counts as the user seeing it.
  // Indicator must flag unreviewed, declining sends nothing and
  // restores the typed text, accepting sends exactly that memory.
  await waitFor(`document.getElementById('memoryIndicator').textContent.includes('ยังไม่ได้ตรวจ')`,
    "indicator flags unreviewed cross-tab memory");
  await evaluate(`window.__confirmResult = false;
    document.getElementById('composer').requestSubmit();`);
  await waitFor(`document.body.innerText.includes('ยังไม่ส่งข้อความ')`,
    "declined hidden-preview memory");
  assert.equal(await evaluate("window.__gatewayBodies.length"), 0,
    "no request sent on hidden-preview consent");
  assert.equal(await evaluate("document.getElementById('input').value"),
    "ฉันชื่ออะไร และใช้เวลาโซนไหน", "typed text restored after decline");
  await evaluate(`window.__confirmResult = true;
    document.getElementById('composer').requestSubmit();`);
  await waitFor(`window.__gatewayBodies.length >= 1`, "A sent after explicit confirm");
  assert.ok((await evaluate("window.__gatewayBodies.at(-1).messages[0].content"))
    .includes("ไซเดียร์"), "confirmed memory in request body");
  assert.equal(await evaluate(
    "window.__confirmTexts.some(t => t.includes('ยังไม่ได้ตรวจ'))"), true,
    "confirmation was required for cross-tab memory");

  // Unseen change: B writes IndexedDB directly, bypassing the sync
  // channel. A must ask before sending it; declining sends nothing.
  await evaluate2(`(async () => {
    const { createIndexedDBStorage } = await import('/src/storage-indexeddb.js');
    const { createMemoryManager } = await import('/src/memory.js');
    const store = await createIndexedDBStorage().init();
    const mm = createMemoryManager(store, { owner: 'web-user' });
    await mm.add('เวลาไทยเป็นโซนหลักของฉัน', { confirmed: true });
  })()`);
  const bodiesBefore = await evaluate("window.__gatewayBodies.length");
  await evaluate(`window.__confirmResult = false;
    document.getElementById('input').value = 'ฉันชื่ออะไร และใช้เวลาโซนไหน';
    document.getElementById('composer').requestSubmit();`);
  await waitFor(`document.body.innerText.includes('ยังไม่ส่งข้อความ')`, "declined unseen memory");
  assert.equal(await evaluate("window.__gatewayBodies.length"), bodiesBefore,
    "nothing sent with unseen memory");
  assert.match(await evaluate("window.__confirmTexts.at(-1)"), /ยังไม่ได้ตรวจ/);
  assert.equal(await evaluate("document.getElementById('input').value"),
    "ฉันชื่ออะไร และใช้เวลาโซนไหน", "input restored after decline");
  // Confirming sends exactly the refreshed preview.
  await evaluate(`window.__confirmResult = true;
    document.getElementById('composer').requestSubmit();`);
  await waitFor(`window.__gatewayBodies.length > ${bodiesBefore}`, "sent after confirm");
  assert.ok((await evaluate("window.__gatewayBodies.at(-1).messages[0].content"))
    .includes("เวลาไทยเป็นโซนหลัก"), "confirmed memory in request body");

  // Cross-tab legacy migration: B sets legacy text, A migrates it.
  await evaluate2(`localStorage.setItem('sydear-agent.memory', 'ความจำเดิมข้ามแท็บ')`);
  await waitFor(`document.getElementById('memory').value.includes('ข้ามแท็บ')`,
    "A legacy textarea synced via storage event");
  await evaluate(`window.__confirmResult = true;
    document.getElementById('toggleSettings').click();
    document.getElementById('migrateMemory').click();`);
  await waitFor(`document.getElementById('saved').textContent.includes('ย้ายแล้ว')`, "migrated");
  assert.equal(await evaluate("localStorage.getItem('sydear-agent.memory')"), null);
  assert.equal(await evaluate2("localStorage.getItem('sydear-agent.memory')"), null);
  await waitFor(`document.getElementById('memoryList').textContent.includes('ข้ามแท็บ')`,
    "migrated memory listed");
});

test("regression: send button click sends a second message; user bubble right, avatar visible",
  { skip: !chromeBin && "no chromium binary" }, async t => {
  const server = createWebServer(process.cwd());
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const base = "http://127.0.0.1:" + server.address().port + "/";
  const { proc, send, evaluate, waitFor } = await launch();
  t.after(() => proc.kill());
  await send("Page.enable"); await send("Runtime.enable");
  await send("Page.addScriptToEvaluateOnNewDocument", { source: MOCK });
  await send("Emulation.setDeviceMetricsOverride",
    { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await send("Page.navigate", { url: base });
  await waitFor("document.querySelectorAll('#model option').length === 9", "load");
  await evaluate("document.getElementById('toggleSettings').click();" +
    "document.getElementById('apiKey').value = 'mock-key';" +
    "document.getElementById('saveKey').click();" +
    "window.__confirmResult = true;");
  const userMessages = "[...document.querySelectorAll('#chat .msg.user')].map(e => e.textContent)";
  const clickSend = text => "(() => { const i = document.getElementById('input'); i.value = '" + text + "';" +
    "i.dispatchEvent(new Event('input', { bubbles: true })); document.getElementById('send').click(); })()";
  await evaluate(clickSend("STALL first"));
  await waitFor("document.body.innerText.includes('partial')", "first stream");
  await evaluate("document.getElementById('stop').click()");
  await waitFor("document.body.innerText.includes('หยุดแล้ว')", "stopped");
  await waitFor("document.getElementById('send').hidden === false", "send visible again");
  assert.equal(await evaluate("document.getElementById('send').disabled"), false,
    "send button not disabled after the first message");
  await evaluate(clickSend("STALL second"));
  await waitFor(userMessages + ".includes('STALL second')", "second message sent by clicking send");
  await evaluate("document.getElementById('stop').click()");
  await waitFor("document.getElementById('send').hidden === false", "send visible after second");
  assert.equal(await evaluate("document.getElementById('send').disabled"), false);

  const layout = JSON.parse(await evaluate("JSON.stringify((() => {" +
    "const chat = document.getElementById('chat').getBoundingClientRect();" +
    "const user = document.querySelector('#chat .msg.user').getBoundingClientRect();" +
    "const avatar = getComputedStyle(document.querySelector('#chat .msg.assistant:not(.tool)'), '::before');" +
    "return { rightGap: chat.right - user.right, leftGap: user.left - chat.left," +
    " bgColor: avatar.backgroundColor, bgImage: avatar.backgroundImage.slice(0, 40) };" +
    "})())"));
  assert.ok(layout.rightGap < 24, "user bubble hugs the right edge: " + JSON.stringify(layout));
  assert.ok(layout.leftGap > layout.rightGap, "user bubble is right aligned: " + JSON.stringify(layout));
  assert.notEqual(layout.bgColor, "rgba(0, 0, 0, 0)", "assistant avatar has a background");
  assert.match(layout.bgImage, /svg/);
});

test("browser: attach image + text file, send, previews, lightbox; mobile layout",
  { skip: !chromeBin && "no chromium binary" }, async t => {
  const server = createWebServer(process.cwd());
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}/`;
  const dir = mkdtempSync(join(tmpdir(), "sydear-attach-"));
  const pngPath = join(dir, "photo.png");
  const { writeFileSync } = await import("node:fs");
  writeFileSync(pngPath, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"));
  const txtPath = join(dir, "<img src=x onerror=alert(1)>.txt");
  writeFileSync(txtPath, "hello from file\n");
  const { proc, send, evaluate, waitFor } = await launch();
  t.after(() => proc.kill());
  await send("Page.enable"); await send("Runtime.enable"); await send("DOM.enable");
  await send("Page.addScriptToEvaluateOnNewDocument", { source: MOCK.replace(
    'last.content?.includes("STALL")',
    '(typeof last.content === "string" ? last.content : JSON.stringify(last.content)).includes("STALL")')
    .replace('last.role === "tool" ? { content: "mock success" }',
      'Array.isArray(last.content) || String(last.content).includes("ไฟล์แนบ") ? { content: "เห็นไฟล์แนบแล้ว" } : last.role === "tool" ? { content: "mock success" }') });

  for (const width of [1280, 360]) {
    await send("Emulation.setDeviceMetricsOverride", { width, height: 800, deviceScaleFactor: 1, mobile: width < 640 });
    await send("Page.navigate", { url: base });
    await waitFor(`document.querySelectorAll('#model option').length === 9`, "load " + width);
    await evaluate("document.getElementById('reset').click()"); // fresh chat (history persists by default)
    await evaluate(`(() => { document.getElementById('toggleSettings').click();
      document.getElementById('apiKey').value = 'mock-key'; document.getElementById('saveKey').click();
      document.getElementById('toggleSettings').click(); })()`);
    assert.equal(await evaluate("Boolean(document.getElementById('attachBtn'))"), true);
    const doc = await send("DOM.getDocument");
    const node = await send("DOM.querySelector", { nodeId: doc.result.root.nodeId, selector: "#attachInput" });
    await send("DOM.setFileInputFiles", { nodeId: node.result.nodeId, files: [pngPath, txtPath] });
    await waitFor(`document.querySelectorAll('#attachTray .attach-chip').length === 2`, "chips " + width);
    assert.equal(await evaluate("document.getElementById('attachTray').hidden"), false);
    assert.equal(await evaluate("document.querySelectorAll('#attachTray img[onerror], #attachTray script').length"), 0);
    assert.equal(await evaluate("document.getElementById('send').classList.contains('inactive')"), false,
      "send active with attachments and empty text");
    assert.equal(await evaluate("document.documentElement.scrollWidth <= innerWidth + 1"), true, "no overflow " + width);
    const btnBox = await evaluate("JSON.stringify(document.getElementById('attachBtn').getBoundingClientRect())");
    assert.ok(JSON.parse(btnBox).width >= 36, "attach button visible " + width);
    await evaluate("document.getElementById('composer').requestSubmit()");
    await waitFor(`document.body.innerText.includes('เห็นไฟล์แนบแล้ว')`, "reply " + width);
    const body = await evaluate("JSON.stringify(window.__gatewayBodies.at(-1).messages.filter(m => m.role === 'user').at(-1).content)");
    const content = JSON.parse(body);
    assert.equal(Array.isArray(content), true);
    assert.match(content[0].text, /hello from file/);
    assert.equal(content[1].type, "image_url");
    assert.match(content[1].image_url.url, /^data:image\/(png|jpeg);base64,/);
    assert.equal(await evaluate("document.querySelectorAll('.msg.user .msg-attachments img').length"), 1);
    assert.equal(await evaluate("document.querySelectorAll('.msg.user .msg-file').length"), 1);
    assert.equal(await evaluate("document.querySelector('.msg.user .msg-file span:last-child').textContent.startsWith('<img src=x')"), true,
      "filename rendered as text");
    assert.equal(await evaluate("document.querySelectorAll('.msg.user img[src=x]').length"), 0);
    assert.equal(await evaluate("document.getElementById('attachTray').hidden"), true);
    // lightbox
    await evaluate("document.querySelector('.msg.user .msg-attachments img').click()");
    assert.equal(await evaluate("document.getElementById('lightbox').hidden"), false);
    assert.match(await evaluate("document.getElementById('lightboxImg').src"), /^data:image\//);
    assert.match(await evaluate("document.getElementById('lightboxDownload').getAttribute('download')"), /^sydear-image-/);
    await evaluate("document.getElementById('lightboxClose').click()");
    assert.equal(await evaluate("document.getElementById('lightbox').hidden"), true);
    // remove chip
    await send("DOM.setFileInputFiles", { nodeId: (await send("DOM.querySelector", { nodeId: (await send("DOM.getDocument")).result.root.nodeId, selector: "#attachInput" })).result.nodeId, files: [txtPath] });
    await waitFor(`document.querySelectorAll('#attachTray .attach-chip').length === 1`, "chip again");
    await evaluate("document.querySelector('#attachTray .chip-x').click()");
    assert.equal(await evaluate("document.querySelectorAll('#attachTray .attach-chip').length"), 0);
  }
});

test("sweetalert2: real popup for tool approval — once / always / cancel on mobile 390px",
  { skip: !chromeBin && "no chromium binary" }, async t => {
  const server = createWebServer(process.cwd());
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}/`;
  const { proc, send, evaluate, waitFor } = await launch();
  t.after(() => proc.kill());
  await send("Page.enable"); await send("Runtime.enable");
  await send("Page.addScriptToEvaluateOnNewDocument", { source: MOCK + "\nwindow.__swalReal = true;" });
  await send("Emulation.setDeviceMetricsOverride",
    { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await send("Page.navigate", { url: base });
  await waitFor(`document.querySelectorAll('#model option').length === 9`, "load");
  assert.equal(await evaluate("typeof window.Swal === 'function' && typeof window.Swal.fire === 'function'"), true,
    "SweetAlert2 served locally");
  assert.equal((await fetch(base + "src/vendor/sweetalert2.all.min.js")).status, 200);
  await evaluate(`(() => {
    document.getElementById('toggleSettings').click();
    document.getElementById('apiKey').value = 'mock-key';
    document.getElementById('saveKey').click();
    document.getElementById('serverName').value = 'demo_';
    document.getElementById('serverUrl').value = 'https://demo-underscore.invalid/mcp';
    document.getElementById('connect').click();
  })()`);
  await waitFor(`document.getElementById('status').textContent.includes('พบ 1')`, "mcp connect");
  await evaluate(`document.getElementById('toggleSettings').click()`);
  const ask = text => evaluate(`document.getElementById('input').value = '${text}';
    document.getElementById('composer').requestSubmit();`);
  const popupOpen = `!!document.querySelector('.swal2-popup.swal2-show') || !!document.querySelector('.swal2-popup')`;
  const successes = `window.__gatewayBodies.filter(b => b.messages.at(-1).role === 'tool').length`;

  // cancel
  await ask("time one");
  await waitFor(popupOpen, "approval popup");
  assert.equal(await evaluate("window.__confirmTexts.length"), 0, "no native confirm() used");
  assert.equal(await evaluate("document.querySelector('.swal2-title').textContent"), "อนุญาตให้เรียกใช้เครื่องมือภายนอก?");
  const popupText = await evaluate("document.querySelector('.swal2-popup').innerText");
  assert.doesNotMatch(popupText, /\{"|":|ผลลัพธ์จะส่งกลับ/);
  assert.deepEqual(JSON.parse(await evaluate(
    "JSON.stringify(['.swal2-confirm', '.swal2-deny', '.swal2-cancel'].map(s => document.querySelector(s).textContent))") ),
    ["อนุญาตครั้งเดียว", "อนุญาตตลอดไป", "ยกเลิก"]);
  const box = JSON.parse(await evaluate("JSON.stringify(document.querySelector('.swal2-popup').getBoundingClientRect())"));
  assert.ok(box.left >= 0 && box.right <= 390 + 1, "popup fits mobile width " + JSON.stringify(box));
  assert.match(await evaluate("getComputedStyle(document.querySelector('.swal2-popup')).borderRadius"), /20px/);
  assert.match(await evaluate("getComputedStyle(document.querySelector('.swal2-popup')).fontFamily"), /Noto Sans Thai/);
  const denyBg = await evaluate("getComputedStyle(document.querySelector('.swal2-deny')).backgroundColor");
  assert.equal(denyBg, "rgb(237, 233, 254)", "deny button is soft purple, not red");
  await waitFor(`!document.querySelector('.swal2-cancel').disabled`, '.swal2-cancel enabled');
  await evaluate("document.querySelector('.swal2-cancel').click()");
  await waitFor(`document.body.innerText.includes('ยกเลิกงานก่อนเรียก')`, "cancel denies");
  await waitFor(`!document.querySelector('.swal2-popup')`, "popup closed after cancel");
  assert.equal(await evaluate(successes), 0);

  // allow once: approved, but not remembered
  await ask("time two");
  await waitFor(popupOpen, "approval popup again");
  await waitFor(`!document.querySelector('.swal2-confirm').disabled`, '.swal2-confirm enabled');
  await evaluate("document.querySelector('.swal2-confirm').click()");
  await waitFor(`document.body.innerText.includes('mock success')`, "once approved");
  assert.equal(await evaluate("localStorage.getItem('sydear_tool_allow_always_v1')"), null);

  // allow always: remembered for this MCP server
  await ask("time three");
  await waitFor(popupOpen, "approval popup third");
  await waitFor(`!document.querySelector('.swal2-deny').disabled`, '.swal2-deny enabled');
  await evaluate("document.querySelector('.swal2-deny').click()");
  await waitFor(`${successes} >= 2`, "always approved");
  assert.match(await evaluate("localStorage.getItem('sydear_tool_allow_always_v1')"), /mcp:demo_/);

  // next call skips the popup
  await ask("time four");
  await waitFor(`${successes} >= 3`, "auto-approved after always");
  await new Promise(r => setTimeout(r, 400));
  assert.equal(await evaluate("!!document.querySelector('.swal2-popup')"), false, "no popup after allow always");

  // settings: permission count + reset
  await evaluate("document.getElementById('toggleSettings').click()");
  assert.equal(await evaluate("document.getElementById('resetToolPermissions').disabled"), false);
  assert.match(await evaluate("document.getElementById('toolPermissionState').textContent"), /1 รายการ/);
  await evaluate("document.getElementById('resetToolPermissions').click()");
  await waitFor(popupOpen, "reset confirm popup");
  assert.equal(await evaluate("document.querySelector('.swal2-confirm').textContent"), "รีเซ็ต");
  await waitFor(`!document.querySelector('.swal2-confirm').disabled`, '.swal2-confirm enabled');
  await evaluate("document.querySelector('.swal2-confirm').click()");
  await waitFor(`document.getElementById('resetToolPermissions').disabled`, "reset done");
  assert.equal(await evaluate("localStorage.getItem('sydear_tool_allow_always_v1')"), null);
  await evaluate("document.getElementById('toggleSettings').click()");

  // after reset it asks again; a normal delete confirmation also uses SweetAlert2
  await ask("time five");
  await waitFor(popupOpen, "asks again after reset");
  await waitFor(`!document.querySelector('.swal2-cancel').disabled`, '.swal2-cancel enabled');
  await evaluate("document.querySelector('.swal2-cancel').click()");
  await waitFor(`!document.querySelector('.swal2-popup')`, "closed");
});

test("sweetalert2: destructive delete confirmation uses SweetAlert2 warning popup",
  { skip: !chromeBin && "no chromium binary" }, async t => {
  const server = createWebServer(process.cwd());
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}/`;
  const { proc, send, evaluate, waitFor } = await launch();
  t.after(() => proc.kill());
  await send("Page.enable"); await send("Runtime.enable");
  await send("Page.addScriptToEvaluateOnNewDocument", { source: MOCK + "\nwindow.__swalReal = true;" });
  await send("Emulation.setDeviceMetricsOverride",
    { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await send("Page.navigate", { url: base });
  await waitFor(`document.querySelectorAll('#model option').length === 9`, "load");
  await evaluate(`localStorage.setItem('sydear-agent.instabox-key', 'ibk_test')`);
  await evaluate(`document.getElementById('toggleSettings').click();
    document.getElementById('clearInstaboxKey').click();`);
  await waitFor(`!!document.querySelector('.swal2-popup')`, "delete confirm popup");
  assert.equal(await evaluate("window.__confirmTexts.length"), 0, "no native confirm");
  assert.equal(await evaluate("document.querySelector('.swal2-title').textContent"), "ลบคีย์เครื่องทำงานที่บันทึกไว้?");
  assert.equal(await evaluate("document.querySelector('.swal2-confirm').textContent"), "ลบ");
  assert.equal(await evaluate("getComputedStyle(document.querySelector('.swal2-confirm')).backgroundColor"), "rgb(190, 18, 60)");
  await evaluate("document.querySelector('.swal2-cancel').click()");
  await waitFor(`!document.querySelector('.swal2-popup')`, "closed");
  assert.equal(await evaluate("localStorage.getItem('sydear-agent.instabox-key')"), "ibk_test", "cancel keeps key");
});

test("chat history persists across page reload by default; new chat + opt-out respected",
  { skip: !chromeBin && "no chromium binary" }, async t => {
  const server = createWebServer(process.cwd());
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}/`;
  const { proc, send, evaluate, waitFor } = await launch();
  t.after(() => proc.kill());
  await send("Page.enable"); await send("Runtime.enable");
  await send("Page.addScriptToEvaluateOnNewDocument", { source: MOCK });
  await send("Emulation.setDeviceMetricsOverride",
    { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await send("Page.navigate", { url: base });
  await waitFor(`document.querySelectorAll('#model option').length === 9`, "load");
  assert.equal(await evaluate("localStorage.getItem('sydear-agent.persist-history')"), null);
  const connectMcp = `(() => {
    document.getElementById('toggleSettings').click();
    document.getElementById('apiKey').value = 'mock-key';
    document.getElementById('saveKey').click();
    document.getElementById('serverName').value = 'demo_';
    document.getElementById('serverUrl').value = 'https://demo-underscore.invalid/mcp';
    document.getElementById('connect').click();
  })()`;
  await evaluate(connectMcp);
  await waitFor(`document.getElementById('status').textContent.includes('พบ 1')`, "mcp connect");
  assert.equal(await evaluate("document.getElementById('persistHistory').checked"), true, "toggle on by default");
  await evaluate(`window.__confirmResult = true;
    document.getElementById('toggleSettings').click();
    document.getElementById('input').value = 'ช่วยดูเวลาให้ที';
    document.getElementById('composer').requestSubmit();`);
  await waitFor(`document.body.innerText.includes('mock success')`, "reply");
  await waitFor(`document.querySelectorAll('#chat .tool-pill.done').length === 1`, "tool done");
  await new Promise(r => setTimeout(r, 400)); // queued IndexedDB save

  // 1) reload: user bubble, tool pill and assistant reply are back, no Settings needed
  await send("Page.reload");
  await waitFor(`document.querySelectorAll('#chat .msg').length >= 3`, "restored after reload");
  assert.equal(await evaluate("document.getElementById('settings').classList.contains('open')"), false);
  assert.equal(await evaluate("[...document.querySelectorAll('#chat .msg.user')].some(e => e.innerText.includes('ช่วยดูเวลาให้ที'))"), true);
  assert.equal(await evaluate("[...document.querySelectorAll('#chat .msg.assistant')].some(e => (e.rawText || '').includes('mock success'))"), true);
  assert.equal(await evaluate("document.querySelectorAll('#chat .tool-pill.done').length"), 1, "tool pill restored as done");
  assert.equal(await evaluate("document.querySelectorAll('#chat .tool-pill.running').length"), 0);
  assert.equal(await evaluate("document.getElementById('empty').hidden"), true, "welcome card hidden");
  // restored history is sent back to the model as context on the next turn
  await evaluate(connectMcp);
  await waitFor(`document.getElementById('status').textContent.includes('พบ 1')`, "mcp reconnect");
  await evaluate(`window.__confirmResult = true;
    document.getElementById('toggleSettings').click();
    document.getElementById('input').value = 'time again';
    document.getElementById('composer').requestSubmit();`);
  await waitFor(`document.querySelectorAll('#chat .msg.user').length === 2 &&
    [...document.querySelectorAll('#chat .msg.assistant')].filter(e => (e.rawText || '').includes('mock success')).length === 2`, "second turn");
  assert.equal(await evaluate("window.__gatewayBodies.at(-1).messages.some(m => m.role === 'user' && m.content === 'ช่วยดูเวลาให้ที')"), true,
    "restored history is part of the model context");
  await new Promise(r => setTimeout(r, 400));

  // 2) แชทใหม่ starts fresh and stays fresh after reload
  await evaluate("document.getElementById('reset').click()");
  assert.equal(await evaluate("document.querySelectorAll('#chat .msg').length"), 0);
  await send("Page.reload");
  await waitFor(`document.querySelectorAll('#model option').length === 9`, "reload after new chat");
  await new Promise(r => setTimeout(r, 600));
  assert.equal(await evaluate("document.querySelectorAll('#chat .msg').length"), 0, "new chat stays fresh");
  // older room still listed in Settings
  await evaluate("document.getElementById('toggleSettings').click()");
  await waitFor(`document.querySelectorAll('#sessions .row').length >= 1`, "older room listed");
  await evaluate("document.querySelector('#sessions .row button').click()");
  await waitFor(`document.querySelectorAll('#chat .msg.user').length === 2`, "older room reopened");

  // 3) opt-out in Settings: nothing restored after reload
  await evaluate(`(() => { document.getElementById('toggleSettings').click();
    const p = document.getElementById('persistHistory'); p.checked = false; p.onchange(); })()`);
  await send("Page.reload");
  await waitFor(`document.querySelectorAll('#model option').length === 9`, "reload opted out");
  await new Promise(r => setTimeout(r, 600));
  assert.equal(await evaluate("document.getElementById('persistHistory').checked"), false);
  assert.equal(await evaluate("document.querySelectorAll('#chat .msg').length"), 0, "opt-out is respected");
  await evaluate(connectMcp);
  await waitFor(`document.getElementById('status').textContent.includes('พบ 1')`, "mcp reconnect 2");
  await evaluate(`window.__confirmResult = true;
    document.getElementById('toggleSettings').click();
    document.getElementById('input').value = 'time opted out';
    document.getElementById('composer').requestSubmit();`);
  await waitFor(`[...document.querySelectorAll('#chat .msg.assistant')].some(e => (e.rawText || '').includes('mock success'))`, "reply opted out");
  await new Promise(r => setTimeout(r, 400));
  await send("Page.reload");
  await waitFor(`document.querySelectorAll('#model option').length === 9`, "reload opted out 2");
  await new Promise(r => setTimeout(r, 600));
  assert.equal(await evaluate("document.querySelectorAll('#chat .msg').length"), 0, "opt-out: new messages not kept");
});

test("auto-learning memory: tool save without popup, live indicator, badge, next-turn prompt, toggle off",
  { skip: !chromeBin && "no chromium binary" }, async t => {
  const server = createWebServer(process.cwd());
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}/`;
  const { proc, send, evaluate, waitFor } = await launch();
  t.after(() => proc.kill());
  await send("Page.enable"); await send("Runtime.enable");
  await send("Page.addScriptToEvaluateOnNewDocument", { source: MOCK });
  await send("Emulation.setDeviceMetricsOverride",
    { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await send("Page.navigate", { url: base });
  await waitFor(`document.querySelectorAll('#model option').length === 9`, "load");
  await evaluate(`(() => {
    localStorage.setItem('sydear-agent.gateway-key', 'mock-key');
    window.__confirmResult = false;
  })()`);
  await send("Page.reload");
  await waitFor(`document.querySelectorAll('#model option').length === 9`, "reload");
  await evaluate(`window.__confirmResult = false;`);
  // Toggle exists and is ON by default.
  assert.equal(await evaluate("document.getElementById('autoLearnMemory').checked"), true);

  const sendMsg = async text => evaluate(`document.getElementById('input').value = ${JSON.stringify(text)};
    document.getElementById('composer').requestSubmit();`);
  await sendMsg("AUTOLEARN_SAVE ฉันชื่อไซเดียร์");
  await waitFor(`document.body.innerText.includes('รับทราบข้อมูลแล้ว')`, "auto save reply");
  assert.equal(await evaluate("window.__lastTools.includes('memory_save')"), true, "memory_save offered");
  assert.equal(await evaluate("window.__swalShown.length"), 0, "no blocking popup for auto-learned memory");
  await waitFor(`document.getElementById('memoryIndicator').textContent.includes('1 รายการ')`, "indicator live");
  await evaluate("document.getElementById('toggleSettings').click()");
  await waitFor(`document.getElementById('memoryList').textContent.includes('ผู้ใช้ชื่อไซเดียร์')`, "listed");
  assert.equal(await evaluate(
    "[...document.querySelectorAll('#memoryList .mem-source')].map(e => e.textContent).join(',')"),
    "เรียนรู้อัตโนมัติ");
  await evaluate("document.getElementById('toggleSettings').click()");

  // Next turn includes the auto-learned memory without a confirmation popup.
  await sendMsg("ฉันชื่ออะไร");
  await waitFor(`window.__gatewayBodies.length >= 3`, "next turn sent");
  await new Promise(r => setTimeout(r, 400));
  assert.equal(await evaluate("window.__swalShown.length"), 0, "no unseen-memory popup next turn");
  const systems = await evaluate("window.__gatewayBodies.map(b => b.messages[0].content)");
  assert.ok(systems.at(-1).includes("ผู้ใช้ชื่อไซเดียร์"), "auto memory in next prompt");
  assert.ok(systems[0].includes("Auto-learning"), "auto-learning instructions in system prompt");

  // Secret rejected by the tool.
  const before = await evaluate("window.__gatewayBodies.length");
  await sendMsg("AUTOLEARN_SECRET");
  await waitFor(`window.__gatewayBodies.length >= ${before + 2}`, "secret turn done");
  assert.equal(await evaluate("document.getElementById('memoryList').textContent.includes('abc123XYZ789')"), false);

  // Forget via tool.
  await sendMsg("AUTOLEARN_FORGET ลืมชื่อฉัน");
  await waitFor(`!document.getElementById('memoryList').textContent.includes('ผู้ใช้ชื่อไซเดียร์')`, "forgotten");

  // Turn OFF auto-learning: tools not offered.
  await evaluate(`(() => { document.getElementById('toggleSettings').click();
    const t = document.getElementById('autoLearnMemory'); t.checked = false; t.onchange(); })()`);
  assert.equal(await evaluate("localStorage.getItem('sydear-agent.auto-learn-memory')"), "off");
  await send("Page.reload");
  await waitFor(`document.querySelectorAll('#model option').length === 9`, "reload off");
  assert.equal(await evaluate("document.getElementById('autoLearnMemory').checked"), false, "toggle persists off");
  await evaluate("window.__confirmResult = false");
  await sendMsg("AUTOLEARN_SAVE อีกครั้ง");
  await waitFor(`document.body.innerText.includes('ไม่มีเครื่องมือความจำ')`, "tools hidden when off");
  assert.equal(await evaluate("window.__lastTools.includes('memory_save') || window.__lastTools.includes('memory_forget')"), false);

  // Manual add / delete still works with auto-learning off.
  await evaluate(`(() => { document.getElementById('toggleSettings').click();
    document.getElementById('newMemory').value = 'ชอบกาแฟดำ';
    document.getElementById('addMemory').click(); })()`);
  await waitFor(`document.getElementById('memoryList').textContent.includes('ชอบกาแฟดำ')`, "manual added");
  assert.equal(await evaluate(
    "[...document.querySelectorAll('#memoryList .mem-source')].map(e => e.textContent).join(',')"), "ตั้งค่าเอง");
  await evaluate(`window.__confirmResult = true;
    [...document.querySelectorAll('#memoryList button')].find(b => b.textContent === 'ลบความจำ').click();`);
  await waitFor(`!document.getElementById('memoryList').textContent.includes('ชอบกาแฟดำ')`, "manual deleted");
});

test("browser E2E: Core mode syncs chat history & memories across devices after clearing localStorage + IndexedDB", { skip: !chromeBin }, async t => {
  const { createCoreRuntime } = await import("../src/core-server.js");
  const { createServer } = await import("node:http");
  const { rmSync } = await import("node:fs");

  const dir = mkdtempSync(join(tmpdir(), "sydear-browser-core-sync-"));
  const gwServer = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write("data: " + JSON.stringify({
      choices: [{ delta: { content: "คำตอบซิงค์ข้ามเครื่องสำเร็จ" }, finish_reason: "stop" }],
    }) + "\n\n");
    res.end("data: [DONE]\n\n");
  });
  const gwPort = await new Promise(resolve => gwServer.listen(0, "127.0.0.1", () => resolve(gwServer.address().port)));

  const runtime = await createCoreRuntime({
    env: {
      SYDEAR_CORE_AUTH_MODE: "local",
      SYDEAR_CORE_MASTER_KEY: "33".repeat(32),
      SYDEAR_GATEWAY_INTERNAL_URL: `http://127.0.0.1:${gwPort}`,
    },
    dbPath: join(dir, "core.db"),
    log: { warn() {}, error() {} },
  });
  runtime.store.saveSydearKey("local-owner", "sk-syd-browser-sync-mock-key-0001");
  const corePort = await new Promise(resolve => runtime.server.listen(0, "127.0.0.1", () => resolve(runtime.server.address().port)));
  const coreBase = `http://127.0.0.1:${corePort}`;

  const profile = mkdtempSync(join(tmpdir(), "sydear-chrome-sync-"));
  const chrome = spawn(chromeBin, [
    "--headless=new", "--no-sandbox", "--disable-gpu", "--remote-debugging-port=0",
    `--user-data-dir=${profile}`, "about:blank",
  ], { stdio: ["ignore", "ignore", "pipe"] });

  t.after(async () => {
    chrome.kill("SIGKILL");
    await runtime.close();
    await new Promise(resolve => gwServer.close(resolve));
    rmSync(dir, { recursive: true, force: true });
    rmSync(profile, { recursive: true, force: true });
  });

  const wsUrl = await new Promise((resolve, reject) => {
    let err = "";
    const timer = setTimeout(() => reject(new Error("chrome timeout: " + err)), 15_000);
    chrome.stderr.on("data", chunk => {
      err += chunk;
      const m = err.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) { clearTimeout(timer); resolve(m[1]); }
    });
  });
  const listUrl = wsUrl.replace(/^ws:/, "http:").replace(/\/devtools\/browser\/.*$/, "/json/list");
  let pageWs = "";
  for (let i = 0; i < 50 && !pageWs; i++) {
    const pages = await (await fetch(listUrl)).json();
    pageWs = pages.find(x => x.type === "page")?.webSocketDebuggerUrl || "";
    if (!pageWs) await new Promise(r => setTimeout(r, 50));
  }
  assert.ok(pageWs, "page target available");
  const ws = new WebSocket(pageWs);
  await new Promise(resolve => ws.addEventListener("open", resolve));
  let seq = 0;
  const pending = new Map();
  ws.addEventListener("message", ev => {
    const msg = JSON.parse(ev.data);
    if (pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
    }
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async expression => {
    const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text + " " + JSON.stringify(r.exceptionDetails.exception));
    return r.result.value;
  };
  const waitFor = async (expr, label, ms = 10_000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (await evaluate(`Boolean(${expr})`)) return;
      await new Promise(r => setTimeout(r, 50));
    }
    const diag = await evaluate("JSON.stringify({ chat: document.getElementById('chat')?.innerText, swal: document.querySelector('.swal2-popup')?.innerText, settingsOpen: document.getElementById('settings')?.classList.contains('open'), keyState: document.getElementById('keyState')?.textContent })");
    throw new Error("timeout waiting for: " + label + " | diag=" + diag);
  };

  await send("Page.enable");
  await send("Runtime.enable");
  await send("Page.navigate", { url: coreBase });
  await waitFor("document.body?.classList?.contains('core-mode') && document.body?.dataset?.appReady === '1'", "core-mode loaded");
  await waitFor("document.getElementById('sessionSyncNote').textContent.includes('ซิงค์ประวัติการสนทนากับเซิร์ฟเวอร์แล้ว')", "initial core sync finished");

  // 1. Add a manual memory in Settings (with memory panel open, like a real user)
  await evaluate(`(() => {
    document.getElementById('toggleSettings').click();
    document.getElementById('memoryDetails').open = true;
    document.getElementById('newMemory').value = 'ชอบทำงานตอนกลางคืน';
    document.getElementById('addMemory').click();
  })()`);
  await waitFor("document.getElementById('memoryList').textContent.includes('ชอบทำงานตอนกลางคืน')", "memory saved");
  await evaluate("document.getElementById('toggleSettings').click()");

  // 2. Send a chat message so a session is created & synced to Core
  await evaluate(`(() => {
    document.getElementById('input').value = 'สวัสดีจากเครื่องที่หนึ่ง';
    document.getElementById('composer').requestSubmit();
  })()`);
  await new Promise(r => setTimeout(r, 300));
  await evaluate("document.querySelector('.swal2-confirm')?.click()");
  await waitFor("document.getElementById('chat').innerText.includes('คำตอบซิงค์ข้ามเครื่องสำเร็จ')", "reply rendered");
  // Wait for server to have the synced session
  const serverDeadline = Date.now() + 8000;
  while (Date.now() < serverDeadline) {
    const listed = runtime.store.listSessions("local-owner");
    if (listed.sessions.length >= 1 && listed.sessions[0].messages.length >= 2) break;
    await new Promise(r => setTimeout(r, 50));
  }
  assert.equal(runtime.store.listSessions("local-owner").sessions.length, 1);
  assert.equal(runtime.store.listMemories("local-owner").length, 1);

  // 3. Simulate a brand-new device: wipe localStorage AND IndexedDB completely!
  await evaluate(`(async () => {
    localStorage.clear();
    await new Promise((resolve) => {
      const req = indexedDB.deleteDatabase('sydear-agent');
      req.onsuccess = req.onerror = req.onblocked = () => resolve();
    });
  })()`);

  // 4. Reload page — both chat history & memory must come back from Core server!
  await send("Page.reload");
  await waitFor("document.getElementById('chat')?.innerText?.includes('คำตอบซิงค์ข้ามเครื่องสำเร็จ')", "chat restored from Core");
  assert.ok(await evaluate("document.getElementById('chat').innerText.includes('สวัสดีจากเครื่องที่หนึ่ง')"), "user message restored");
  await waitFor("document.getElementById('memoryList')?.textContent?.includes('ชอบทำงานตอนกลางคืน')", "memory restored from Core");
  await waitFor("document.getElementById('sessions')?.innerText?.includes('สวัสดีจากเครื่องที่หนึ่ง')", "session list restored from Core");
});

test("browser E2E: Core mode routines create, pause/resume, run-now, view runs, and delete", { skip: !chromeBin }, async t => {
  const { createCoreRuntime } = await import("../src/core-server.js");
  const { createServer } = await import("node:http");
  const { rmSync } = await import("node:fs");

  const dir = mkdtempSync(join(tmpdir(), "sydear-browser-routines-"));
  const gwServer = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write("data: " + JSON.stringify({
      choices: [{ delta: { content: "รายงานข่าวเช้าทดสอบสำเร็จ" }, finish_reason: "stop" }],
    }) + "\n\n");
    res.end("data: [DONE]\n\n");
  });
  const gwPort = await new Promise(resolve => gwServer.listen(0, "127.0.0.1", () => resolve(gwServer.address().port)));

  const runtime = await createCoreRuntime({
    env: {
      SYDEAR_CORE_AUTH_MODE: "local",
      SYDEAR_CORE_MASTER_KEY: "44".repeat(32),
      SYDEAR_GATEWAY_INTERNAL_URL: `http://127.0.0.1:${gwPort}`,
    },
    dbPath: join(dir, "core.db"),
    startRoutines: false,
    log: { warn() {}, error() {} },
  });
  runtime.store.saveSydearKey("local-owner", "sk-syd-browser-routine-mock-key-0001");
  const corePort = await new Promise(resolve => runtime.server.listen(0, "127.0.0.1", () => resolve(runtime.server.address().port)));
  const coreBase = `http://127.0.0.1:${corePort}`;

  const profile = mkdtempSync(join(tmpdir(), "sydear-chrome-routines-"));
  const chrome = spawn(chromeBin, [
    "--headless=new", "--no-sandbox", "--disable-gpu", "--remote-debugging-port=0",
    `--user-data-dir=${profile}`, "about:blank",
  ], { stdio: ["ignore", "ignore", "pipe"] });

  t.after(async () => {
    chrome.kill("SIGKILL");
    await runtime.close();
    await new Promise(resolve => gwServer.close(resolve));
    rmSync(dir, { recursive: true, force: true });
    rmSync(profile, { recursive: true, force: true });
  });

  const wsUrl = await new Promise((resolve, reject) => {
    let err = "";
    const timer = setTimeout(() => reject(new Error("chrome timeout: " + err)), 15_000);
    chrome.stderr.on("data", chunk => {
      err += chunk;
      const m = err.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) { clearTimeout(timer); resolve(m[1]); }
    });
  });
  const listUrl = wsUrl.replace(/^ws:/, "http:").replace(/\/devtools\/browser\/.*$/, "/json/list");
  let pageWs = "";
  for (let i = 0; i < 50 && !pageWs; i++) {
    const pages = await (await fetch(listUrl)).json();
    pageWs = pages.find(x => x.type === "page")?.webSocketDebuggerUrl || "";
    if (!pageWs) await new Promise(r => setTimeout(r, 50));
  }
  assert.ok(pageWs, "page target available");
  const ws = new WebSocket(pageWs);
  await new Promise(resolve => ws.addEventListener("open", resolve));
  let seq = 0;
  const pending = new Map();
  ws.addEventListener("message", ev => {
    const msg = JSON.parse(ev.data);
    if (pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
    }
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async expression => {
    const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text + " " + JSON.stringify(r.exceptionDetails.exception));
    return r.result.value;
  };
  const waitFor = async (expr, label, ms = 10_000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (await evaluate(`Boolean(${expr})`)) return;
      await new Promise(r => setTimeout(r, 50));
    }
    const diag = await evaluate("JSON.stringify({ status: document.getElementById('routineStatus')?.textContent, list: document.getElementById('routineList')?.innerText, swal: document.querySelector('.swal2-popup')?.innerText })");
    throw new Error("timeout waiting for: " + label + " | diag=" + diag);
  };

  await send("Page.enable");
  await send("Runtime.enable");
  await send("Page.navigate", { url: coreBase });
  await waitFor("document.body?.classList?.contains('core-mode') && document.body?.dataset?.appReady === '1'", "core-mode loaded");

  // 1. Open Settings -> Routines and create a routine
  await evaluate(`(() => {
    document.getElementById('toggleSettings').click();
    document.getElementById('routinesPanel').open = true;
    document.getElementById('routineName').value = 'สรุปข่าวเช้า';
    document.getElementById('routinePrompt').value = 'สรุปข่าวเทคโนโลยีวันนี้ 3 ข้อ';
    document.getElementById('routineScheduleType').value = 'daily';
    document.getElementById('routineScheduleValue').value = '09:00';
    document.getElementById('routineDeliverTo').value = 'chat';
    document.getElementById('saveRoutineBtn').click();
  })()`);
  await waitFor("document.getElementById('routineList').innerText.includes('สรุปข่าวเช้า')", "routine created");
  assert.ok(await evaluate("document.getElementById('routineList').innerText.includes('ทุกวัน เวลา 09:00 น.')"));
  assert.ok(await evaluate("document.getElementById('routineList').innerText.includes('เปิดใช้งาน')"));

  // 2. Toggle pause -> verify paused badge -> toggle resume
  await evaluate(`[...document.querySelectorAll('#routineList button')].find(b => b.textContent === 'หยุดชั่วคราว').click()`);
  await waitFor("document.querySelector('#routineList .routine-badge.paused')?.textContent === 'หยุดชั่วคราว'", "routine paused");
  await evaluate(`[...document.querySelectorAll('#routineList button')].find(b => b.textContent === 'เปิดใช้งาน').click()`);
  await waitFor("document.querySelector('#routineList .routine-badge.on')?.textContent === 'เปิดใช้งาน'", "routine resumed");

  // 3. Run immediately -> verify output & view run history in SweetAlert2 modal
  await evaluate(`[...document.querySelectorAll('#routineList button')].find(b => b.textContent === 'รันทันที').click()`);
  await waitFor("document.getElementById('routineStatus').textContent.includes('รันงานสำเร็จ')", "manual run finished");
  assert.equal(runtime.store.listSessions("local-owner").sessions.length, 1, "routine session created");

  await evaluate(`[...document.querySelectorAll('#routineList button')].find(b => b.textContent === 'ประวัติ').click()`);
  await waitFor("document.querySelector('.swal2-popup')?.innerText?.includes('รายงานข่าวเช้าทดสอบสำเร็จ')", "runs modal shown");
  await evaluate("document.querySelector('.swal2-confirm').click()");
  await waitFor("!document.querySelector('.swal2-popup')", "runs modal closed");

  // 4. Delete routine via SweetAlert2 confirmation
  await evaluate(`[...document.querySelectorAll('#routineList button')].find(b => b.textContent === 'ลบ').click()`);
  await waitFor("document.querySelector('.swal2-popup')?.innerText?.includes('ลบงานตั้งเวลานี้?')", "delete confirm shown");
  await evaluate("document.querySelector('.swal2-confirm').click()");
  await waitFor("!document.getElementById('routineList').innerText.includes('สรุปข่าวเช้า')", "routine deleted");
  assert.equal(runtime.store.listRoutines("local-owner").length, 0);
});


test("browser E2E: Core mode Skills Library (/slug chat injection, toggle, delete) and Encrypted Vault (mask, reveal, delete)", { skip: !chromeBin }, async t => {
  const { createCoreRuntime } = await import("../src/core-server.js");
  const { createServer } = await import("node:http");
  const { rmSync } = await import("node:fs");

  const dir = mkdtempSync(join(tmpdir(), "sydear-browser-skills-vault-"));
  let lastGatewayRequest = null;
  const gwServer = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    try { lastGatewayRequest = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch {}
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write("data: " + JSON.stringify({
      choices: [{ delta: { content: "สรุปตามทักษะเรียบร้อยแล้ว" }, finish_reason: "stop" }],
    }) + "\n\n");
    res.end("data: [DONE]\n\n");
  });
  const gwPort = await new Promise(resolve => gwServer.listen(0, "127.0.0.1", () => resolve(gwServer.address().port)));

  const runtime = await createCoreRuntime({
    env: {
      SYDEAR_CORE_AUTH_MODE: "local",
      SYDEAR_CORE_MASTER_KEY: "77".repeat(32),
      SYDEAR_GATEWAY_INTERNAL_URL: `http://127.0.0.1:${gwPort}`,
    },
    dbPath: join(dir, "core.db"),
    startRoutines: false,
    log: { warn() {}, error() {} },
  });
  runtime.store.saveSydearKey("local-owner", "sk-syd-browser-phase3-mock-key-0001");
  const corePort = await new Promise(resolve => runtime.server.listen(0, "127.0.0.1", () => resolve(runtime.server.address().port)));
  const coreBase = `http://127.0.0.1:${corePort}`;

  const profile = mkdtempSync(join(tmpdir(), "sydear-chrome-phase3-"));
  const chrome = spawn(chromeBin, [
    "--headless=new", "--no-sandbox", "--disable-gpu", "--remote-debugging-port=0",
    `--user-data-dir=${profile}`, "about:blank",
  ], { stdio: ["ignore", "ignore", "pipe"] });

  t.after(async () => {
    chrome.kill("SIGKILL");
    await runtime.close();
    await new Promise(resolve => gwServer.close(resolve));
    rmSync(dir, { recursive: true, force: true });
    rmSync(profile, { recursive: true, force: true });
  });

  const wsUrl = await new Promise((resolve, reject) => {
    let err = "";
    const timer = setTimeout(() => reject(new Error("chrome timeout: " + err)), 15_000);
    chrome.stderr.on("data", chunk => {
      err += chunk;
      const m = err.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) { clearTimeout(timer); resolve(m[1]); }
    });
  });
  const listUrl = wsUrl.replace(/^ws:/, "http:").replace(/\/devtools\/browser\/.*$/, "/json/list");
  let pageWs = "";
  for (let i = 0; i < 50 && !pageWs; i++) {
    const pages = await (await fetch(listUrl)).json();
    pageWs = pages.find(x => x.type === "page")?.webSocketDebuggerUrl || "";
    if (!pageWs) await new Promise(r => setTimeout(r, 50));
  }
  assert.ok(pageWs, "page target available");
  const ws = new WebSocket(pageWs);
  await new Promise(resolve => ws.addEventListener("open", resolve));
  let seq = 0;
  const pending = new Map();
  ws.addEventListener("message", ev => {
    const msg = JSON.parse(ev.data);
    if (pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
    }
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async expression => {
    const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text + " " + JSON.stringify(r.exceptionDetails.exception));
    return r.result.value;
  };
  const waitFor = async (expression, label, timeoutMs = 10_000) => {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      if (await evaluate(expression)) return;
      await new Promise(r => setTimeout(r, 80));
    }
    throw new Error("timeout waiting for: " + label);
  };

  await send("Page.enable");
  await send("Page.navigate", { url: coreBase + "/" });
  await waitFor("document.body?.classList?.contains('core-mode') && document.body?.dataset?.appReady === '1'", "core mode active");

  // Open Settings -> Skills Library & Vault panels
  await evaluate(`(() => {
    document.getElementById('toggleSettings').click();
    document.getElementById('skillsPanel').open = true;
    document.getElementById('vaultPanel').open = true;
  })()`);

  // 1. Create a Vault entry first and verify raw secret never appears in DOM or localStorage
  const secretToken = "sk-e2e-VAULT-TOP-SECRET-7788";
  await evaluate(`(() => {
    document.getElementById('vaultKind').value = 'secret';
    document.getElementById('vaultKind').dispatchEvent(new Event('change'));
    document.getElementById('vaultLabel').value = 'คีย์บริการทดสอบ';
    document.getElementById('vaultSecretValue').value = '${secretToken}';
    document.getElementById('vaultSecretService').value = 'TestSvc';
    document.getElementById('saveVaultBtn').click();
  })()`);
  await waitFor("document.getElementById('vaultList')?.innerText?.includes('คีย์บริการทดสอบ')", "vault item rendered");
  assert.ok(await evaluate("document.getElementById('vaultList').innerText.includes('TestSvc · ••••7788')"), "masked hint rendered");
  assert.ok(!(await evaluate(`document.body.innerText.includes('${secretToken}')`)), "raw secret not in DOM");
  assert.ok(!(await evaluate(`JSON.stringify(localStorage).includes('${secretToken}')`)), "raw secret not in localStorage");

  // 2. Reveal vault entry via SweetAlert2 modal and verify copy button
  await evaluate(`[...document.querySelectorAll('#vaultList button')].find(b => b.textContent === 'ดูข้อมูล').click()`);
  await waitFor(`document.querySelector('.swal2-popup')?.innerText?.includes('${secretToken}')`, "reveal modal shows secret");
  assert.ok(await evaluate("document.querySelector('.swal2-popup .vault-copy-btn')?.textContent === 'คัดลอก'"), "copy button shown");
  await evaluate("document.querySelector('.swal2-confirm').click()");
  await waitFor("!document.querySelector('.swal2-popup')", "reveal modal closed");

  // 3. Create a Skill, toggle it off and back on
  await evaluate(`(() => {
    document.getElementById('skillName').value = 'สรุปงานด่วน';
    document.getElementById('skillSlug').value = 'quick-brief';
    document.getElementById('skillDescription').value = 'สรุปสั้น 3 ข้อ';
    document.getElementById('skillInstructions').value = 'SKILL_DIRECTIVE_BRIEF_3_BULLETS';
    document.getElementById('saveSkillBtn').click();
  })()`);
  await waitFor("document.getElementById('skillList')?.innerText?.includes('/quick-brief')", "skill rendered");

  await evaluate(`[...document.querySelectorAll('#skillList button')].find(b => b.textContent === 'ปิดใช้งาน').click()`);
  await waitFor("document.querySelector('#skillList .routine-badge.paused')?.textContent === 'ปิดใช้งาน'", "skill disabled");
  await evaluate(`[...document.querySelectorAll('#skillList button')].find(b => b.textContent === 'เปิดใช้งาน').click()`);
  await waitFor("document.querySelector('#skillList .routine-badge.on')?.textContent === 'เปิดใช้งาน'", "skill re-enabled");

  // 4. Close settings and send a /quick-brief chat message; verify system prompt has skill directive & NO vault secret
  await evaluate(`(() => {
    document.getElementById('toggleSettings').click();
    document.getElementById('input').value = '/quick-brief สรุปงานวันนี้';
    document.getElementById('composer').requestSubmit();
  })()`);
  await waitFor("document.getElementById('chat')?.innerText?.includes('สรุปตามทักษะเรียบร้อยแล้ว')", "chat reply received");
  assert.ok(lastGatewayRequest, "gateway received chat request");
  const systemMsg = lastGatewayRequest.messages.find(m => m.role === "system")?.content || "";
  assert.ok(systemMsg.includes("SKILL_DIRECTIVE_BRIEF_3_BULLETS"), "skill instructions injected into system prompt");
  assert.ok(!systemMsg.includes(secretToken), "vault secret must NEVER be injected into system prompt");

  // 5. Delete Skill and Vault item via SweetAlert2 confirmations
  await evaluate("document.getElementById('toggleSettings').click()");
  await evaluate(`[...document.querySelectorAll('#skillList button')].find(b => b.textContent === 'ลบ').click()`);
  await waitFor("document.querySelector('.swal2-popup')?.innerText?.includes('ลบทักษะนี้?')", "skill delete confirm");
  await evaluate("document.querySelector('.swal2-confirm').click()");
  await waitFor("!document.getElementById('skillList').innerText.includes('/quick-brief')", "skill deleted");

  await evaluate(`[...document.querySelectorAll('#vaultList button')].find(b => b.textContent === 'ลบ').click()`);
  await waitFor("document.querySelector('.swal2-popup')?.innerText?.includes('ลบรายการในห้องนิรภัย?')", "vault delete confirm");
  await evaluate("document.querySelector('.swal2-confirm').click()");
  await waitFor("!document.getElementById('vaultList').innerText.includes('คีย์บริการทดสอบ')", "vault item deleted");
  assert.equal(runtime.store.listSkills("local-owner").length, 0);
  assert.equal(runtime.store.listVaultItems("local-owner").length, 0);
});


test("browser E2E: Core mode background jobs (dispatch, badge, complete, cancel, delete) and Connector Hub with Draft-and-Confirm cards", { skip: !chromeBin }, async t => {
  const { createCoreRuntime } = await import("../src/core-server.js");
  const { createServer } = await import("node:http");
  const { rmSync } = await import("node:fs");

  const dir = mkdtempSync(join(tmpdir(), "sydear-browser-jobs-connectors-"));
  const gateRelease = [];
  const jobSignals = [];
  const outgoing = [];
  const gatewayBodies = [];
  const SLACK_SECRET = "https://hooks.slack.com/services/T0E2E/B0E2E/E2ESECRETWEBHOOKTOKEN77";

  const gwServer = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    let body = {};
    try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch {}
    gatewayBodies.push(body);
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const sawTool = (body.messages || []).some(m => m.role === "tool");
    const hasDraftTool = (body.tools || []).some(x => x.function?.name === "connector_draft");
    if (!sawTool && hasDraftTool) {
      res.write("data: " + JSON.stringify({ choices: [{ delta: { tool_calls: [{
        index: 0, id: "call_draft_1", function: {
          name: "connector_draft",
          arguments: JSON.stringify({ connector: "ช่อง Slack ทดสอบ", title: "ร่างโดยผู้ช่วย", body: "ข้อความที่ผู้ช่วยเตรียมให้" }),
        },
      }] }, finish_reason: "tool_calls" }] }) + "\n\n");
    } else {
      res.write("data: " + JSON.stringify({ choices: [{ delta: { content: "เตรียมฉบับร่างให้แล้ว กรุณาตรวจสอบก่อนส่ง" }, finish_reason: "stop" }] }) + "\n\n");
    }
    res.end("data: [DONE]\n\n");
  });
  const gwPort = await new Promise(resolve => gwServer.listen(0, "127.0.0.1", () => resolve(gwServer.address().port)));

  const runtime = await createCoreRuntime({
    env: {
      SYDEAR_CORE_AUTH_MODE: "local",
      SYDEAR_CORE_MASTER_KEY: "66".repeat(32),
      SYDEAR_GATEWAY_INTERNAL_URL: `http://127.0.0.1:${gwPort}`,
    },
    dbPath: join(dir, "core.db"),
    startRoutines: false,
    log: { warn() {}, error() {} },
    // ZERO LLM credits / ZERO live network: jobs and connector sends are mocked.
    jobRunPrompt: ({ job, signal }) => new Promise((resolve, reject) => {
      jobSignals.push({ prompt: job.prompt, signal });
      signal.addEventListener("abort", () => reject(new Error("aborted")));
      if (job.prompt.startsWith("ค้าง")) return; // only cancel ends it
      gateRelease.push(() => resolve({ text: "ผลลัพธ์งานเบื้องหลัง: " + job.prompt }));
    }),
    connectorFetchImpl: async (url, init) => {
      outgoing.push({ url: String(url), body: JSON.parse(init.body) });
      return new Response("ok", { status: 200 });
    },
    connectorLookup: async () => ["93.184.216.34"],
  });
  runtime.store.saveSydearKey("local-owner", "sk-syd-browser-phase4-mock-key-0001");
  const corePort = await new Promise(resolve => runtime.server.listen(0, "127.0.0.1", () => resolve(runtime.server.address().port)));
  const coreBase = `http://127.0.0.1:${corePort}`;

  const profile = mkdtempSync(join(tmpdir(), "sydear-chrome-phase4-"));
  const chrome = spawn(chromeBin, [
    "--headless=new", "--no-sandbox", "--disable-gpu", "--remote-debugging-port=0",
    `--user-data-dir=${profile}`, "about:blank",
  ], { stdio: ["ignore", "ignore", "pipe"] });

  t.after(async () => {
    chrome.kill("SIGKILL");
    await runtime.close();
    await new Promise(resolve => gwServer.close(resolve));
    rmSync(dir, { recursive: true, force: true });
    rmSync(profile, { recursive: true, force: true });
  });

  const wsUrl = await new Promise((resolve, reject) => {
    let err = "";
    const timer = setTimeout(() => reject(new Error("chrome timeout: " + err)), 15_000);
    chrome.stderr.on("data", chunk => {
      err += chunk;
      const m = err.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) { clearTimeout(timer); resolve(m[1]); }
    });
  });
  const listUrl = wsUrl.replace(/^ws:/, "http:").replace(/\/devtools\/browser\/.*$/, "/json/list");
  let pageWs = "";
  for (let i = 0; i < 50 && !pageWs; i++) {
    const pages = await (await fetch(listUrl)).json();
    pageWs = pages.find(x => x.type === "page")?.webSocketDebuggerUrl || "";
    if (!pageWs) await new Promise(r => setTimeout(r, 50));
  }
  assert.ok(pageWs, "page target available");
  const ws = new WebSocket(pageWs);
  await new Promise(resolve => ws.addEventListener("open", resolve));
  let seq = 0;
  const pending = new Map();
  ws.addEventListener("message", ev => {
    const msg = JSON.parse(ev.data);
    if (pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
    }
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async expression => {
    const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text + " " + JSON.stringify(r.exceptionDetails.exception));
    return r.result.value;
  };
  const waitFor = async (expression, label, timeoutMs = 12_000) => {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      if (await evaluate(expression)) return;
      await new Promise(r => setTimeout(r, 80));
    }
    throw new Error("timeout waiting for: " + label);
  };
  const clickButton = (selector, text) =>
    evaluate(`[...document.querySelectorAll(${JSON.stringify(selector)})].find(b => b.textContent.trim() === ${JSON.stringify(text)}).click()`);

  await send("Page.enable");
  await send("Page.navigate", { url: coreBase + "/" });
  await waitFor("document.body?.classList?.contains('core-mode') && document.body?.dataset?.appReady === '1'", "core mode active");
  assert.ok(await evaluate("document.getElementById('jobsBadge').hidden"), "no active jobs -> header badge hidden");

  // ---- Background jobs ----
  await evaluate(`(() => {
    document.getElementById('toggleSettings').click();
    document.getElementById('jobsPanel').open = true;
    document.getElementById('connectorsPanel').open = true;
    document.getElementById('draftsPanel').open = true;
    document.getElementById('jobTitle').value = 'สรุปข่าวเบื้องหลัง';
    document.getElementById('jobPrompt').value = 'ช่วยสรุปข่าววันนี้';
    document.getElementById('startJobBtn').click();
  })()`);
  await waitFor("document.getElementById('jobList')?.innerText?.includes('สรุปข่าวเบื้องหลัง')", "job listed");
  await waitFor("document.querySelector('#jobList [data-job-status=running], #jobList [data-job-status=queued]')", "job active");
  await waitFor("!document.getElementById('jobsBadge').hidden && document.getElementById('jobsBadgeCount').textContent === '1'", "header badge counts 1 active job");
  assert.ok(await evaluate("document.getElementById('jobList').innerText.includes('กำลังทำงาน')"));
  // The chat stays usable: the composer is not locked while the job runs.
  assert.equal(await evaluate("document.getElementById('input').disabled"), false);

  const gateEnd = Date.now() + 5000;
  while (!gateRelease.length && Date.now() < gateEnd) await new Promise(r => setTimeout(r, 50));
  assert.equal(gateRelease.length, 1, "job started on the server");
  gateRelease[0]();
  await waitFor("document.querySelector('#jobList [data-job-status=done]')", "job finished (polling)", 15_000);
  assert.ok(await evaluate("document.getElementById('jobList').innerText.includes('เสร็จแล้ว')"));
  await waitFor("document.getElementById('jobsBadge').hidden", "badge hides when 0 active");
  const doneJob = runtime.store.listJobs("local-owner")[0];
  assert.equal(doneJob.status, "done");
  assert.equal(runtime.store.getSession("local-owner", "job-" + doneJob.id).title, "งานเบื้องหลัง: สรุปข่าวเบื้องหลัง");

  // View result in a SweetAlert2 modal.
  await clickButton("#jobList button", "ดูผลลัพธ์");
  await waitFor("document.querySelector('.swal2-popup')?.innerText?.includes('ผลลัพธ์งานเบื้องหลัง: ช่วยสรุปข่าววันนี้')", "result modal");
  await evaluate("document.querySelector('.swal2-confirm').click()");
  await waitFor("!document.querySelector('.swal2-popup')", "result modal closed");

  // Cancel a running job.
  await evaluate(`(() => {
    document.getElementById('jobTitle').value = 'งานที่ต้องยกเลิก';
    document.getElementById('jobPrompt').value = 'ค้างไว้ก่อน';
    document.getElementById('startJobBtn').click();
  })()`);
  await waitFor("document.querySelector('#jobList [data-job-status=running]')", "second job running");
  await clickButton("#jobList [data-job-status=running] button", "ยกเลิก");
  await waitFor("document.querySelector('#jobList [data-job-status=canceled]')", "job canceled");
  assert.equal(jobSignals.find(s => s.prompt.startsWith("ค้าง")).signal.aborted, true, "AbortController fired");
  assert.ok(await evaluate("document.getElementById('jobList').innerText.includes('ยกเลิกแล้ว')"));
  // Delete the canceled job through a SweetAlert2 confirmation.
  await clickButton("#jobList [data-job-status=canceled] button", "ลบ");
  await waitFor("document.querySelector('.swal2-popup')?.innerText?.includes('ลบงานเบื้องหลังนี้?')", "job delete confirm");
  await evaluate("document.querySelector('.swal2-confirm').click()");
  await waitFor("!document.querySelector('#jobList [data-job-status=canceled]')", "canceled job deleted");

  // ---- Connector Hub ----
  await evaluate(`(() => {
    document.getElementById('connectorType').value = 'slack_webhook';
    document.getElementById('connectorType').dispatchEvent(new Event('change'));
    document.getElementById('connectorName').value = 'ช่อง Slack ทดสอบ';
    document.getElementById('connectorSecret').value = '${SLACK_SECRET}';
    document.getElementById('saveConnectorBtn').click();
  })()`);
  await waitFor("document.getElementById('connectorList')?.innerText?.includes('ช่อง Slack ทดสอบ')", "connector listed");
  assert.ok(await evaluate("document.getElementById('connectorList').innerText.includes('hooks.slack.com')"), "masked hint shows host");
  assert.ok(!(await evaluate("document.body.innerText.includes('E2ESECRETWEBHOOKTOKEN77')")), "secret not in DOM");
  assert.ok(!(await evaluate("JSON.stringify(localStorage).includes('E2ESECRETWEBHOOKTOKEN77')")), "secret not in localStorage");
  assert.equal(await evaluate("document.getElementById('connectorSecret').value"), "", "secret input cleared");
  await waitFor("[...document.querySelectorAll('#draftConnector option')].some(o => o.value)", "draft connector option available");

  // ---- Draft-and-Confirm ----
  await evaluate(`(() => {
    document.getElementById('draftTitle').value = 'ประกาศถึงทีม';
    document.getElementById('draftRecipient').value = '#general';
    document.getElementById('draftBody').value = 'ประชุมพรุ่งนี้ 10:00 น. ห้องใหญ่';
    document.getElementById('createDraftBtn').click();
  })()`);
  await waitFor("document.querySelector('#draftList [data-draft-status=pending]')", "pending draft card");
  const cardText = await evaluate("document.querySelector('#draftList [data-draft-status=pending]').innerText");
  for (const need of ["ช่อง Slack ทดสอบ", "#general", "ประกาศถึงทีม", "ประชุมพรุ่งนี้ 10:00 น. ห้องใหญ่", "ยืนยันส่งจริง", "ยกเลิกฉบับร่าง"])
    assert.ok(cardText.includes(need), "draft card shows " + need);
  assert.equal(outgoing.length, 0, "creating a draft must NOT send anything");
  assert.ok(await evaluate("!document.getElementById('draftsBadge').hidden && document.getElementById('draftsBadgeCount').textContent === '1'"));

  // Confirm via SweetAlert2 -> exactly one outgoing Slack request.
  await clickButton("#draftList button", "ยืนยันส่งจริง");
  await waitFor("document.querySelector('.swal2-popup')?.innerText?.includes('ยืนยันส่งจริงหรือไม่?') && document.querySelector('.swal2-popup').innerText.includes('ประชุมพรุ่งนี้ 10:00 น. ห้องใหญ่')", "send confirmation shows full body");
  assert.equal(outgoing.length, 0, "still nothing sent before the confirm click");
  await evaluate("document.querySelector('.swal2-confirm').click()");
  await waitFor("document.querySelector('#draftList [data-draft-status=sent]')", "draft sent");
  assert.equal(outgoing.length, 1);
  assert.equal(outgoing[0].url, SLACK_SECRET);
  assert.deepEqual(outgoing[0].body, { text: "ประกาศถึงทีม\nประชุมพรุ่งนี้ 10:00 น. ห้องใหญ่" });
  assert.ok(await evaluate("document.getElementById('draftsBadge').hidden"), "no pending drafts left");

  // Discard a second draft: never sent.
  await evaluate(`(() => {
    document.getElementById('draftBody').value = 'ร่างที่จะยกเลิก';
    document.getElementById('createDraftBtn').click();
  })()`);
  await waitFor("document.querySelector('#draftList [data-draft-status=pending]')", "second pending draft");
  await clickButton("#draftList button", "ยกเลิกฉบับร่าง");
  await waitFor("document.querySelector('#draftList [data-draft-status=discarded]')", "draft discarded");
  assert.equal(outgoing.length, 1, "discard sends nothing");

  // ---- Assistant-drafted card: the chat tool only prepares a pending draft ----
  await evaluate("document.getElementById('toggleSettings').click()");
  await evaluate(`(() => {
    document.getElementById('input').value = 'ช่วยร่างข้อความประกาศไปที่ Slack หน่อย';
    document.getElementById('composer').requestSubmit();
  })()`);
  await waitFor("document.getElementById('chat')?.innerText?.includes('เตรียมฉบับร่างให้แล้ว กรุณาตรวจสอบก่อนส่ง')", "assistant replied after tool call");
  assert.ok(gatewayBodies.some(b => (b.tools || []).some(x => x.function?.name === "connector_draft")), "connector_draft tool offered");
  const assistantDrafts = runtime.store.listDrafts("local-owner").filter(d => d.body === "ข้อความที่ผู้ช่วยเตรียมให้");
  assert.equal(assistantDrafts.length, 1);
  assert.equal(assistantDrafts[0].status, "pending", "assistant draft awaits the user");
  assert.equal(outgoing.length, 1, "assistant can never send on its own");
  await waitFor("!document.getElementById('draftsBadge').hidden", "pending draft badge for assistant draft");
});

test("browser E2E: 402 insufficient_credits shows formal Thai error bubble with SYDEAR Console top-up link",
  { skip: !chromeBin && "no chromium binary" }, async t => {
  const server = createWebServer(process.cwd());
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const base = "http://127.0.0.1:" + server.address().port + "/";
  const { proc, send, evaluate, waitFor } = await launch();
  t.after(() => proc.kill());
  await send("Page.enable"); await send("Runtime.enable");
  const creditMock = MOCK.replace(
    'if (u.includes("sydear.space/v1/chat/completions")) {',
    'if (u.includes("sydear.space/v1/chat/completions")) { return Response.json({ error: { message: "insufficient_credits: balance below estimated SPU for this request.", code: "insufficient_credits" } }, { status: 402 });');
  assert.notEqual(creditMock, MOCK);
  await send("Page.addScriptToEvaluateOnNewDocument", { source: creditMock });
  await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await send("Page.navigate", { url: base });
  await waitFor("document.querySelectorAll('#model option').length === 9", "load");
  await evaluate("document.getElementById('toggleSettings').click();" +
    "document.getElementById('apiKey').value = 'mock-key';" +
    "document.getElementById('saveKey').click();");
  await evaluate("(() => { const i = document.getElementById('input'); i.value = 'สวัสดี';" +
    "i.dispatchEvent(new Event('input', { bubbles: true })); document.getElementById('send').click(); })()");
  await waitFor("document.querySelector('#chat .msg.error')", "error bubble");
  const info = await evaluate("(() => {" +
    "const b = document.querySelector('#chat .msg.error');" +
    "const a = b && b.querySelector('a.credit-topup-link');" +
    "return { text: b ? b.textContent : '', href: a ? a.getAttribute('href') : null," +
    "target: a ? a.getAttribute('target') : null, rel: a ? a.getAttribute('rel') : null," +
    "label: a ? a.textContent : null, visible: a ? a.getBoundingClientRect().width > 0 : false };" +
    "})()");
  assert.ok(info.text.includes("เครดิตคงเหลือไม่เพียงพอสำหรับยอดกันไว้ล่วงหน้าของคำขอนี้ กรุณาเติมเครดิตหรือสลับไปใช้โมเดลที่ประหยัดกว่า"), info.text);
  assert.ok(!info.text.includes("insufficient_credits"), "no raw upstream code");
  assert.equal(info.href, "https://sydear.space/console/");
  assert.equal(info.target, "_blank");
  assert.match(info.rel || "", /noopener/);
  assert.equal(info.label, "เติมเครดิตที่ SYDEAR Console");
  assert.equal(info.visible, true);
});


test("browser E2E: Core-served index.html carries versioned src/app.js?v=... and meta[name=sydear-build]",
  { skip: !chromeBin && "no chromium binary" }, async t => {
  const { createCoreRuntime } = await import("../src/core-server.js");
  const { rmSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "sydear-browser-build-"));
  const runtime = await createCoreRuntime({
    env: { SYDEAR_CORE_AUTH_MODE: "local", SYDEAR_CORE_MASTER_KEY: "88".repeat(32) },
    dbPath: join(dir, "core.db"), startRoutines: false, buildVersion: "e2e-build-1",
    log: { warn() {}, error() {} },
  });
  const port = await new Promise(resolve => runtime.server.listen(0, "127.0.0.1", () => resolve(runtime.server.address().port)));
  const { proc, send, evaluate, waitFor } = await launch();
  t.after(async () => { proc.kill(); await runtime.close(); rmSync(dir, { recursive: true, force: true }); });
  await send("Page.enable"); await send("Runtime.enable");
  await send("Page.navigate", { url: "http://127.0.0.1:" + port + "/" });
  await waitFor("document.body?.classList?.contains('core-mode') && document.body?.dataset?.appReady === '1'", "core-mode loaded");
  assert.equal(await evaluate("document.querySelector('meta[name=sydear-build]')?.content"), "e2e-build-1");
  assert.equal(await evaluate("document.querySelector('script[type=module]').getAttribute('src')"), "src/app.js?v=e2e-build-1");
  assert.equal(await evaluate("document.querySelector('script[src*=sweetalert2]').getAttribute('src')"),
    "src/vendor/sweetalert2.all.min.js?v=e2e-build-1");
  assert.equal(await evaluate("fetch('/api/version', { cache: 'no-store' }).then(r => r.json()).then(j => j.version)"), "e2e-build-1");
});

test("browser E2E: newer /api/version reloads the page once (no loop); same version does not",
  { skip: !chromeBin && "no chromium binary" }, async t => {
  const { createCoreRuntime } = await import("../src/core-server.js");
  const { createServer } = await import("node:http");
  const { rmSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "sydear-browser-update-"));
  const runtime = await createCoreRuntime({
    env: { SYDEAR_CORE_AUTH_MODE: "local", SYDEAR_CORE_MASTER_KEY: "99".repeat(32) },
    dbPath: join(dir, "core.db"), startRoutines: false, buildVersion: "v1",
    log: { warn() {}, error() {} },
  });
  const corePort = await new Promise(resolve => runtime.server.listen(0, "127.0.0.1", () => resolve(runtime.server.address().port)));
  // Thin proxy so the test can "deploy" a new version without restarting Core.
  let advertised = "v1";
  let versionHits = 0;
  const proxy = createServer(async (req, res) => {
    if (req.url === "/api/version") {
      versionHits++;
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      return res.end(JSON.stringify({ version: advertised }));
    }
    const up = await fetch("http://127.0.0.1:" + corePort + req.url);
    res.writeHead(up.status, Object.fromEntries(up.headers));
    res.end(Buffer.from(await up.arrayBuffer()));
  });
  const proxyPort = await new Promise(resolve => proxy.listen(0, "127.0.0.1", () => resolve(proxy.address().port)));
  const { proc, send, evaluate, waitFor } = await launch();
  t.after(async () => { proc.kill(); proxy.close(); await runtime.close(); rmSync(dir, { recursive: true, force: true }); });
  await send("Page.enable"); await send("Runtime.enable");
  await send("Page.navigate", { url: "http://127.0.0.1:" + proxyPort + "/" });
  await waitFor("document.body?.dataset?.appReady === '1' && typeof window.__sydearCheckForUpdate === 'function'", "loaded");
  await evaluate("window.__marker = 'old-page'");

  assert.equal(await evaluate("window.__sydearCheckForUpdate({ force: true })"), false, "same version: no reload");
  assert.equal(await evaluate("window.__marker"), "old-page");

  // Never reload mid-stream: simulate an unsent draft keeping the page alive.
  advertised = "v2";
  await evaluate("document.getElementById('input').value = 'ร่างข้อความที่ยังไม่ส่ง'");
  assert.equal(await evaluate("window.__sydearCheckForUpdate({ force: true })"), false, "draft defers reload");
  assert.equal(await evaluate("window.__marker"), "old-page");
  await evaluate("document.getElementById('input').value = ''");

  await evaluate("window.__sydearCheckForUpdate({ force: true })");
  await waitFor("window.__marker === undefined && document.body?.dataset?.appReady === '1' && typeof window.__sydearCheckForUpdate === 'function'", "reloaded");
  assert.equal(await evaluate("sessionStorage.getItem('sydear-agent.reloaded-for-build')"), "v2");
  // Page still stamped v1 by Core, server says v2: guard prevents a reload loop.
  await evaluate("window.__marker2 = 'after-reload'");
  assert.equal(await evaluate("window.__sydearCheckForUpdate({ force: true })"), false, "at most one reload per version");
  await new Promise(r => setTimeout(r, 300));
  assert.equal(await evaluate("window.__marker2"), "after-reload");
  assert.ok(versionHits >= 3);
});

test("browser E2E: Core mode agent identity syncs across devices, prompt carries it, account_status runs without a popup",
  { skip: !chromeBin && "no chromium binary" }, async t => {
  const { createCoreRuntime } = await import("../src/core-server.js");
  const { createServer } = await import("node:http");
  const { rmSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "sydear-browser-identity-"));
  const bodies = [];
  const gw = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    bodies.push(data);
    const last = data.messages.at(-1);
    const delta = last.role === "tool" ? { content: "ตรวจบัญชีแล้ว" }
      : { tool_calls: [{ index: 0, id: "acct1", function: { name: "account_status", arguments: "{}" } }] };
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write("data: " + JSON.stringify({ choices: [{ delta, finish_reason: "stop" }] }) + "\n\n");
    res.end("data: [DONE]\n\n");
  });
  const gwPort = await new Promise(resolve => gw.listen(0, "127.0.0.1", () => resolve(gw.address().port)));
  const runtime = await createCoreRuntime({
    env: { SYDEAR_CORE_AUTH_MODE: "local", SYDEAR_CORE_MASTER_KEY: "55".repeat(32),
      SYDEAR_GATEWAY_INTERNAL_URL: "http://127.0.0.1:" + gwPort },
    dbPath: join(dir, "core.db"), startRoutines: false, log: { warn() {}, error() {} },
  });
  runtime.store.saveSydearKey("local-owner", "sk-syd-browser-identity-mock-0001");
  runtime.store.createMemory("local-owner", { text: "ผู้ใช้ชอบคำตอบสั้น" });
  const corePort = await new Promise(resolve => runtime.server.listen(0, "127.0.0.1", () => resolve(runtime.server.address().port)));
  const { proc, send, evaluate, waitFor } = await launch();
  t.after(async () => { proc.kill(); gw.close(); await runtime.close(); rmSync(dir, { recursive: true, force: true }); });
  await send("Page.enable"); await send("Runtime.enable");
  const ready = "document.body?.dataset?.appReady === '1' && document.querySelectorAll('#model option').length > 1";
  await send("Page.navigate", { url: "http://127.0.0.1:" + corePort + "/" });
  await waitFor(ready, "loaded");

  // Formal Thai section with the required labels.
  const labels = await evaluate("(() => ({ title: document.querySelector('#identityPanel .ttl').textContent," +
    "name: document.querySelector('label[for=agentName]').textContent," +
    "persona: document.querySelector('label[for=agentPersona]').textContent," +
    "ph: document.getElementById('agentName').placeholder," +
    "ph2: document.getElementById('agentPersona').placeholder }))()");
  assert.match(labels.title, /^ตัวตนของผู้ช่วย/);
  assert.equal(labels.name, "ชื่อผู้ช่วย");
  assert.equal(labels.persona, "บุคลิกหรือสไตล์การตอบ (ไม่บังคับ)");
  assert.equal(labels.ph, "SYDEAR Agent");
  assert.equal(labels.ph2, "เช่น ตอบกระชับ เป็นกันเอง ใช้ภาษาไทยเป็นหลัก");

  await evaluate("document.getElementById('toggleSettings').click();" +
    "document.getElementById('agentName').value = 'แพนด้า';" +
    "document.getElementById('agentPersona').value = 'ตอบกระชับ เป็นกันเอง';" +
    "document.getElementById('saveIdentity').click();");
  await waitFor("document.getElementById('identityState').textContent === 'บันทึกตัวตนของผู้ช่วยแล้ว'", "identity saved");
  assert.deepEqual(runtime.store.getIdentity("local-owner"), { agentName: "แพนด้า", agentPersona: "ตอบกระชับ เป็นกันเอง" });

  // "Another device": empty localStorage, identity comes back from the server.
  await evaluate("localStorage.clear()");
  await send("Page.navigate", { url: "http://127.0.0.1:" + corePort + "/" });
  await waitFor(ready + " && document.getElementById('agentName').value === 'แพนด้า'", "identity synced");
  assert.equal(await evaluate("document.getElementById('agentPersona').value"), "ตอบกระชับ เป็นกันเอง");

  await evaluate("document.getElementById('model').value = 'glm-5.3-flash';" +
    "document.getElementById('model').dispatchEvent(new Event('change'));" +
    "const i = document.getElementById('input'); i.value = 'เครดิตเหลือเท่าไหร่';" +
    "i.dispatchEvent(new Event('input', { bubbles: true })); document.getElementById('send').click();");
  await waitFor("document.querySelector('#chat .msg.assistant:last-child')?.textContent.includes('ตรวจบัญชีแล้ว')", "final answer");
  assert.equal(await evaluate("!!document.querySelector('.swal2-popup')"), false, "no permission popup for account_status");

  assert.equal(bodies.length, 2);
  const system = bodies[0].messages[0].content;
  assert.match(system, /คุณคือ แพนด้า/);
  assert.ok(system.includes("ตอบกระชับ เป็นกันเอง"));
  assert.ok(system.includes("glm-5.3-flash"));
  assert.match(system, /ห้ามเรียก compute_status เพื่อดูเครดิต/);
  assert.ok(bodies[0].tools.some(x => x.function.name === "account_status"));
  const status = JSON.parse(bodies[1].messages.at(-1).content);
  assert.equal(status.agent_name, "แพนด้า");
  assert.equal(status.active_model, "glm-5.3-flash");
  assert.equal(status.credit_balance_spu, null);
  assert.equal(status.features.memories_count, 1);
  assert.equal(status.features.has_gateway_key, true);
  assert.ok(!JSON.stringify(status).includes("sk-syd-browser-identity-mock"));
});



// ---------- Web tools, voice input / read-aloud, chat search + export (real Chromium, Core mode) ----------

const VOICE_MOCK = `
window.__rec = []; window.__spoken = []; window.__cancels = 0; window.__downloads = []; window.__blobs = []; window.__revoked = [];
class FakeRec { start() { window.__rec.push(this); } stop() { if (this.onend) this.onend(); } }
window.SpeechRecognition = FakeRec;
window.SpeechSynthesisUtterance = class { constructor(text) { this.text = text; } };
Object.defineProperty(window, "speechSynthesis", { configurable: true, value: {
  speak(u) { window.__spoken.push(u); }, cancel() { window.__cancels++; }, getVoices() { return []; } } });
const realCreate = URL.createObjectURL.bind(URL), realRevoke = URL.revokeObjectURL.bind(URL);
URL.createObjectURL = blob => { window.__blobs.push(blob); return realCreate(blob); };
URL.revokeObjectURL = href => { window.__revoked.push(href); return realRevoke(href); };
HTMLAnchorElement.prototype.click = function () { if (this.download) window.__downloads.push({ name: this.download, href: this.href }); };
`;

async function startWebCore(t) {
  const { createCoreRuntime } = await import("../src/core-server.js");
  const { createServer } = await import("node:http");
  const { rmSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "sydear-browser-web-"));
  const bodies = [];
  let counter = 0;
  const gw = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    bodies.push(data);
    const lastUserIndex = data.messages.map(m => m.role).lastIndexOf("user");
    const userText = typeof data.messages[lastUserIndex]?.content === "string" ? data.messages[lastUserIndex].content : "";
    const toolCount = data.messages.slice(lastUserIndex + 1).filter(m => m.role === "tool").length;
    const call = (name, args) => ({ tool_calls: [{ index: 0, id: "w" + bodies.length + name, function: { name, arguments: JSON.stringify(args) } }] });
    let delta;
    if (userText.includes("WEB_OK")) {
      delta = toolCount === 0 ? call("web_search", { query: "ข่าว SYDEAR", limit: 2 })
        : toolCount === 1 ? call("web_fetch", { url: "https://example.com/a?x=1&y=2", max_chars: 300 })
        : { content: "สรุปจากเว็บแล้ว **ตัวหนา** ดูที่ https://example.com/a" };
    } else if (userText.includes("WEB_BLOCKED")) {
      delta = toolCount === 0 ? call("web_fetch", { url: "http://127.0.0.1:22/" }) : { content: "ปฏิเสธแล้ว" };
    } else {
      delta = { content: "คำตอบหมายเลข-" + (++counter) + " : " + userText };
    }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write("data: " + JSON.stringify({ choices: [{ delta, finish_reason: "stop" }] }) + "\n\n");
    res.end("data: [DONE]\n\n");
  });
  const gwPort = await new Promise(resolve => gw.listen(0, "127.0.0.1", () => resolve(gw.address().port)));
  const outbound = [];
  const runtime = await createCoreRuntime({
    env: { SYDEAR_CORE_AUTH_MODE: "local", SYDEAR_CORE_MASTER_KEY: "77".repeat(32),
      SYDEAR_GATEWAY_INTERNAL_URL: "http://127.0.0.1:" + gwPort },
    dbPath: join(dir, "core.db"), startRoutines: false, log: { warn() {}, error() {} },
    webLookup: async () => ["93.184.216.34"],
    webFetchImpl: async (url, opts) => {
      outbound.push(String(url));
      if (String(url).startsWith("https://html.duckduckgo.com/"))
        return new Response('<a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fa%3Fx%3D1%26y%3D2">ข่าว SYDEAR วันนี้</a>' +
          '<a class="result__snippet">สรุปข่าวล่าสุด</a>', { headers: { "content-type": "text/html" } });
      return new Response("<html><head><title>หน้าทดสอบ</title></head><body><p>เนื้อหาจากหน้าเว็บ</p><script>x()<\/script></body></html>",
        { headers: { "content-type": "text/html" } });
    },
  });
  runtime.store.saveSydearKey("local-owner", "sk-syd-browser-web-mock-0001");
  const corePort = await new Promise(resolve => runtime.server.listen(0, "127.0.0.1", () => resolve(runtime.server.address().port)));
  const page = await launch();
  t.after(async () => { page.proc.kill(); gw.close(); await runtime.close(); rmSync(dir, { recursive: true, force: true }); });
  await page.send("Page.enable"); await page.send("Runtime.enable");
  await page.send("Page.addScriptToEvaluateOnNewDocument", { source: VOICE_MOCK });
  const ready = "document.body?.dataset?.appReady === '1' && document.querySelectorAll('#model option').length > 1";
  await page.send("Page.navigate", { url: "http://127.0.0.1:" + corePort + "/" });
  await page.waitFor(ready, "loaded");
  const sendText = async text => {
    await page.evaluate("(() => { const i = document.getElementById('input'); i.value = " + JSON.stringify(text) +
      "; i.dispatchEvent(new Event('input', { bubbles: true })); document.getElementById('send').click(); })()");
    await page.waitFor("!document.getElementById('send').hidden", "turn done: " + text);
  };
  return { ...page, runtime, bodies, outbound, sendText, corePort, base: "http://127.0.0.1:" + corePort + "/", ready };
}

test("browser E2E: web_search + web_fetch run without a popup, SSRF target is refused, prompt advertises the tools",
  { skip: !chromeBin && "no chromium binary" }, async t => {
  const ctx = await startWebCore(t);
  const { evaluate, waitFor, bodies, outbound, sendText } = ctx;
  await evaluate("document.getElementById('model').value = 'glm-5.3-flash';document.getElementById('model').dispatchEvent(new Event('change'))");
  await sendText("WEB_OK ช่วยหาข่าวให้หน่อย");
  assert.equal(await evaluate("!!document.querySelector('.swal2-popup')"), false, "no confirmation popup for web tools");
  assert.equal(await evaluate("window.__confirmTexts === undefined || window.__confirmTexts.length === 0"), true);
  const first = bodies[0];
  assert.ok(first.tools.some(x => x.function.name === "web_search"));
  assert.ok(first.tools.some(x => x.function.name === "web_fetch"));
  assert.match(first.messages[0].content, /web_search/);
  assert.match(first.messages[0].content, /web_fetch/);
  assert.equal(bodies.length, 3);
  const searchResult = JSON.parse(bodies[1].messages.at(-1).content);
  assert.equal(searchResult.results[0].url, "https://example.com/a?x=1&y=2");
  assert.equal(searchResult.results[0].title, "ข่าว SYDEAR วันนี้");
  const fetchResult = JSON.parse(bodies[2].messages.at(-1).content);
  assert.equal(fetchResult.title, "หน้าทดสอบ");
  assert.equal(fetchResult.content, "เนื้อหาจากหน้าเว็บ");
  assert.equal(outbound.length, 2);
  assert.match(await evaluate("document.querySelector('#chat .msg.assistant:not(.tool):last-child').textContent"), /สรุปจากเว็บแล้ว/);

  // SSRF: the model asks for a private address, the server refuses and nothing leaves.
  await sendText("WEB_BLOCKED ลองเปิดเครื่องภายใน");
  const refused = bodies.at(-1).messages.at(-1).content;
  assert.match(refused, /ปฏิเสธการเข้าถึง URL นี้/);
  assert.equal(outbound.length, 2, "the private URL was never requested");
  assert.equal(await evaluate("!!document.querySelector('.swal2-popup')"), false);
});

test("browser E2E: microphone button, recording pulse, transcript into the input, and read-aloud toggle",
  { skip: !chromeBin && "no chromium binary" }, async t => {
  const ctx = await startWebCore(t);
  const { evaluate, waitFor, send, sendText } = ctx;
  const mic = await evaluate("(() => { const b = document.getElementById('micBtn'); return { label: b.getAttribute('aria-label'), title: b.title, inForm: b.closest('#composer') === document.getElementById('composer'), recording: b.classList.contains('recording') }; })()");
  assert.deepEqual(mic, { label: "พูดเพื่อพิมพ์ข้อความ", title: "พูดเพื่อพิมพ์ข้อความ", inForm: true, recording: false });

  await evaluate("document.getElementById('input').value = 'ก่อนหน้า'; document.getElementById('micBtn').click()");
  await waitFor("window.__rec.length === 1", "recognition started");
  assert.equal(await evaluate("window.__rec[0].lang + '|' + window.__rec[0].interimResults + '|' + window.__rec[0].continuous"), "th-TH|true|false");
  assert.equal(await evaluate("document.getElementById('micBtn').classList.contains('recording')"), true);
  assert.equal(await evaluate("document.getElementById('micBtn').getAttribute('aria-pressed')"), "true");
  assert.equal(await evaluate("getComputedStyle(document.getElementById('micBtn')).animationName"), "micPulse");
  await evaluate("window.__rec[0].onresult({ results: [Object.assign([{ transcript: 'สวัสดีครับ' }], { isFinal: false })] })");
  assert.equal(await evaluate("document.getElementById('input').value"), "ก่อนหน้า สวัสดีครับ");
  await evaluate("window.__rec[0].onresult({ results: [Object.assign([{ transcript: 'สวัสดีครับ ทดสอบเสียง' }], { isFinal: true })] }); window.__rec[0].onend()");
  assert.equal(await evaluate("document.getElementById('input').value"), "ก่อนหน้า สวัสดีครับ ทดสอบเสียง");
  assert.equal(await evaluate("document.getElementById('micBtn').classList.contains('recording')"), false);
  // permission denied -> formal Thai toast
  await evaluate("document.getElementById('micBtn').click()");
  await waitFor("window.__rec.length === 2", "second recognition");
  await evaluate("window.__rec[1].onerror({ error: 'not-allowed' })");
  await waitFor("document.getElementById('toast').textContent.includes('ไมโครโฟน')", "denied toast");
  assert.equal(await evaluate("document.getElementById('micBtn').classList.contains('recording')"), false);

  // read-aloud button beside "คัดลอก" on assistant answers
  await evaluate("document.getElementById('input').value = ''");
  await sendText("WEB_OK ขอสรุป");
  const row = await evaluate("[...document.querySelectorAll('#chat .msg.assistant:not(.tool):last-child .meta-row button')].map(b => b.textContent)");
  assert.deepEqual(row, ["ฟังคำตอบ", "คัดลอก"]);
  await evaluate("document.querySelector('#chat .msg.assistant:not(.tool):last-child .speak-btn').click()");
  assert.equal(await evaluate("document.querySelector('.speak-btn').textContent"), "หยุดอ่าน");
  const spoken = await evaluate("window.__spoken.map(u => u.text + '|' + u.lang)");
  assert.deepEqual(spoken, ["สรุปจากเว็บแล้ว ตัวหนา ดูที่|th-TH"]);
  await evaluate("document.querySelector('.speak-btn').click()");
  assert.equal(await evaluate("document.querySelector('.speak-btn').textContent"), "ฟังคำตอบ");
  assert.ok(await evaluate("window.__cancels") >= 1);

  // mobile: the extra button must not break the composer
  await send("Emulation.setDeviceMetricsOverride", { width: 360, height: 800, deviceScaleFactor: 1, mobile: true });
  assert.equal(await evaluate("document.documentElement.scrollWidth <= innerWidth + 1"), true);
  assert.ok(await evaluate("document.getElementById('input').getBoundingClientRect().width") > 90);
});

test("browser E2E: chat history search (title + message body + snippet) and Markdown export",
  { skip: !chromeBin && "no chromium binary" }, async t => {
  const ctx = await startWebCore(t);
  const { evaluate, waitFor, sendText } = ctx;
  const ui = await evaluate("(() => ({ ph: document.getElementById('sessionSearch').placeholder, exp: document.getElementById('exportChat').textContent, inPanel: !!document.getElementById('sessionSearch').closest('details').querySelector('#exportChat') }))()");
  assert.deepEqual(ui, { ph: "ค้นหาประวัติแชท...", exp: "ส่งออกแชท (.md)", inPanel: true });
  await evaluate("document.getElementById('model').value = 'glm-5.3-flash';document.getElementById('model').dispatchEvent(new Event('change'))");

  // nothing to export yet
  await evaluate("document.getElementById('exportChat').click()");
  await waitFor("document.getElementById('toast').textContent.includes('ยังไม่มีข้อความ')", "empty export notice");
  assert.equal(await evaluate("window.__downloads.length"), 0);

  await sendText("เรื่องแรก alpha-unique");
  await evaluate("document.getElementById('newSession').click()");
  await waitFor("document.querySelectorAll('#chat .msg').length === 0", "new room");
  await sendText("เรื่องที่สอง beta-unique");
  await waitFor("document.querySelectorAll('#sessions .row').length === 2", "two rooms");

  const search = async q => {
    await evaluate("(() => { const s = document.getElementById('sessionSearch'); s.value = " + JSON.stringify(q) + "; s.dispatchEvent(new Event('input', { bubbles: true })); })()");
    await new Promise(r => setTimeout(r, 300));
  };
  await search("ALPHA-UNIQUE");   // case-insensitive, matches title and message
  await waitFor("document.querySelectorAll('#sessions .row').length === 1", "title/body match");
  assert.match(await evaluate("document.querySelector('#sessions .row .session-snippet').textContent"), /alpha-unique.*ตรงกัน \d+ รายการ/);
  await search("หมายเลข-2");       // only in the assistant answer of room 2, not in any title
  await waitFor("document.querySelectorAll('#sessions .row').length === 1", "body-only match");
  assert.match(await evaluate("document.querySelector('#sessions .row button').textContent"), /^● /, "the open room is the match");
  assert.match(await evaluate("document.querySelector('#sessions .row .session-snippet').textContent"), /คำตอบหมายเลข-2/);
  assert.match(await evaluate("document.getElementById('sessionState').textContent"), /พบ 1 ห้องสนทนา/);
  await search("ไม่มีคำนี้แน่นอน");
  await waitFor("document.querySelectorAll('#sessions .row').length === 0", "no match");
  assert.equal(await evaluate("document.getElementById('sessionState').textContent"), "ไม่พบห้องสนทนาที่ตรงกับคำค้นหา");
  await search("");
  await waitFor("document.querySelectorAll('#sessions .row').length === 2", "cleared search");
  assert.equal(await evaluate("document.querySelectorAll('#sessions .session-snippet').length"), 0);

  // export the open conversation (room 2) as Markdown through Blob + object URL
  await evaluate("document.getElementById('exportChat').click()");
  await waitFor("window.__downloads.length === 1", "download started");
  const file = await evaluate("window.__downloads[0].name");
  assert.match(file, /^เรื่องที่สอง-beta-unique\.md$/);
  const md = await evaluate("window.__blobs.at(-1).text()");
  assert.equal(await evaluate("window.__blobs.at(-1).type"), "text/markdown;charset=utf-8");
  assert.match(md, /^# เรื่องที่สอง beta-unique\n/);
  assert.match(md, /ส่งออกเมื่อ: \d{4}-\d{2}-\d{2} \d{2}:\d{2} \(Asia\/Bangkok, UTC\+7\)/);
  assert.match(md, /## ผู้ใช้\n\nเรื่องที่สอง beta-unique/);
  assert.match(md, /## SYDEAR Agent\n\nคำตอบหมายเลข-2/);
  assert.ok(!md.includes("เรื่องแรก"), "only the active conversation is exported");
  await waitFor("window.__revoked.length === 1", "object URL revoked");
  assert.equal(await evaluate("window.__revoked[0] === window.__downloads[0].href"), true);
});
