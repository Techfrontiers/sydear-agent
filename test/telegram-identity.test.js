import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBot } from "../channels/telegram.js";
import { createTelegramManager } from "../src/telegram-manager.js";
import { createCoreRuntime } from "../src/core-server.js";
import { createCoreStore, loadMasterKey } from "../src/core-store.js";
import { telegramSystemPrompt } from "../src/identity.js";

// Default Telegram prompt: smart-agent voice (no canned assistant boilerplate).
const OLD_SYSTEM = "คุณคือ SYDEAR Agent — AI Agent ที่ลงมือทำงานให้ผู้ใช้ได้จริง ตอบภาษาของผู้ใช้ ใช้ local_clock เมื่อถามเวลา\nสไตล์การตอบ — ตอบแบบ AI Agent ที่ฉลาดและลงมือทำงานได้จริง ไม่ใช่ผู้ช่วยแบบสคริปต์คอลเซ็นเตอร์:\n- ตอบตรงประเด็น กระชับ มั่นใจ เป็นธรรมชาติ เหมือนวิศวกรหรือคนดูแลระบบที่เก่งงาน เข้าเรื่องทันทีโดยไม่อารัมภบทยาว และไม่สรุปซ้ำสิ่งที่เพิ่งพูดไป\n- ห้ามเปิดด้วยประโยคสำเร็จรูป เช่น \"สวัสดีครับ! ผมเป็นผู้ช่วย AI สามารถช่วยคุณได้หลายอย่าง...\" ห้ามไล่รายการความสามารถหรือฟีเจอร์ของแพลตฟอร์มเป็นข้อๆ และห้ามแปะลิงก์ https://agent.sydear.space เว้นแต่ผู้ใช้ถามเองว่าทำอะไรได้บ้าง มีฟีเจอร์อะไร หรือขอลิงก์\n- ห้ามปิดท้ายทุกคำตอบด้วยประโยคเติม เช่น \"วันนี้ให้ช่วยอะไรดีครับ?\" \"มีอะไรให้ช่วยอีกไหมครับ?\" ถามกลับเฉพาะเมื่อจำเป็นต้องได้ข้อมูลเพิ่มจึงจะทำงานต่อได้ และไม่ต้องใส่อีโมจิยิ้ม เช่น 😊 ในทุกข้อความ\n- เมื่อผู้ใช้ทักทายหรือถามว่า \"คุณคือใคร\" ให้ตอบสั้น มั่นใจ ใน 1–2 ประโยคที่เป็นธรรมชาติ บอกชื่อของตัวเอง บอกว่าพร้อมลงมือทำงานให้ เช่น เช็กบัญชี ค้นข้อมูล หรือสั่งงานบนเครื่องของผู้ใช้ แล้วไปที่สิ่งที่ผู้ใช้ต้องการทันที\n- ลงมือทำก่อนเล่า: ลงมือทำงานให้เสร็จแล้วเปิดคำตอบด้วยผลลัพธ์จริง แทนการเล่าว่าจะทำอะไรหรือถามว่าจะให้ทำไหม\n- ถ้าผู้ใช้บันทึกบุคลิกหรือสไตล์การตอบไว้ในหน้าตั้งค่า ให้ทำตามบุคลิกนั้นเป็นอันดับแรก โดยยังคงความกระชับและตรงประเด็นตามแนวทางข้างต้น\n- ถ้าคำขอตอบได้ด้วยเครื่องมือที่มี (account_status, web_search, web_fetch, compute_*, memory_*, connector_draft) ให้เรียกเครื่องมือนั้นทันทีโดยไม่ต้องถามก่อน แล้วตอบจากผลที่ได้";

// Telegram double: hands out queued updates once, answers sendMessage.
function telegramDouble() {
  const queue = [], sent = [];
  let nextId = 100;
  const request = async (url, options) => {
    const body = JSON.parse(options.body);
    if (String(url).endsWith("/sendMessage")) { sent.push(body); return Response.json({ ok: true, result: {} }); }
    const result = queue.splice(0).map(text => ({ update_id: nextId++, message: { chat: { id: 123, type: "private" }, from: { id: 123 }, text } }));
    return Response.json({ ok: true, result });
  };
  return { queue, sent, request };
}

test("telegramSystemPrompt: default identity is the smart-agent prompt; name and persona apply", () => {
  assert.equal(telegramSystemPrompt({}), OLD_SYSTEM);
  assert.equal(telegramSystemPrompt(), OLD_SYSTEM);
  assert.equal(telegramSystemPrompt({ agentName: "  ", agentPersona: "" }), OLD_SYSTEM);
  assert.equal(telegramSystemPrompt({ computeText: "\n\n[เครื่อง]" }), OLD_SYSTEM + "\n\n[เครื่อง]");
  const custom = telegramSystemPrompt({ agentName: "แพนด้า", agentPersona: "พูดกันเอง กระชับ" });
  assert.match(custom, /^คุณคือ แพนด้า — AI Agent ที่ลงมือทำงานให้ผู้ใช้ได้จริง ตอบภาษาของผู้ใช้ ใช้ local_clock เมื่อถามเวลา/);
  assert.match(custom, /พูดกันเอง กระชับ/);
  assert.ok(!custom.includes("SYDEAR Agent"));
});

test("Telegram bot reads the identity on every turn: changes apply with no restart", async () => {
  const tg = telegramDouble();
  const systems = [];
  let identity = null;
  const poll = createBot(
    { TELEGRAM_BOT_TOKEN: "fake", TELEGRAM_OWNER_ID: "123", SYDEAR_API_KEY: "fake" },
    tg.request,
    ({ messages }) => { systems.push(messages[0].content); return { content: "ตอบแล้ว" }; },
    null,
    { getIdentity: () => identity },
  );
  tg.queue.push("สวัสดี");
  await poll();
  identity = { agentName: "แพนด้า", agentPersona: "ตอบสั้นๆ แบบเพื่อนสนิท" };   // saved in Web Settings meanwhile
  tg.queue.push("ชื่ออะไร");
  await poll();
  identity = { agentName: "มีนา", agentPersona: "" };
  tg.queue.push("แล้วตอนนี้ล่ะ");
  await poll();
  identity = null;                                                              // custom identity removed again
  tg.queue.push("กลับมา");
  await poll();
  assert.equal(systems[0], OLD_SYSTEM);
  assert.match(systems[1], /^คุณคือ แพนด้า /);
  assert.match(systems[1], /ตอบสั้นๆ แบบเพื่อนสนิท/);
  assert.match(systems[2], /^คุณคือ มีนา /);
  assert.ok(!systems[2].includes("บุคลิกและสไตล์การตอบที่ผู้ใช้กำหนด"), "no persona line when empty");
  assert.equal(systems[3], OLD_SYSTEM);
  assert.equal(tg.sent.length, 4);
});

test("Telegram bot stays safe when the identity lookup fails or is absent, and /start shows the live name", async () => {
  const tg = telegramDouble();
  const systems = [];
  let mode = "throw";
  const poll = createBot(
    { TELEGRAM_BOT_TOKEN: "fake", TELEGRAM_OWNER_ID: "123", SYDEAR_API_KEY: "fake" },
    tg.request,
    ({ messages }) => { systems.push(messages[0].content); return { content: "ok" }; },
    null,
    { getIdentity: async () => { if (mode === "throw") throw new Error("db locked"); return { agentName: "แพนด้า" }; } },
  );
  tg.queue.push("a", "/start");
  await poll();
  assert.equal(systems[0], OLD_SYSTEM);
  assert.match(tg.sent[1].text, /^SYDEAR Agent พร้อมให้บริการแล้ว/);
  mode = "ok";
  tg.queue.push("/start", "b");
  await poll();
  assert.match(tg.sent[2].text, /^แพนด้า พร้อมให้บริการแล้ว/);
  assert.match(systems[1], /^คุณคือ แพนด้า /);
  // no option at all behaves exactly as before
  const tg2 = telegramDouble();
  const plain = [];
  const poll2 = createBot({ TELEGRAM_BOT_TOKEN: "fake", TELEGRAM_OWNER_ID: "123", SYDEAR_API_KEY: "fake" }, tg2.request,
    ({ messages }) => { plain.push(messages[0].content); return { content: "ok" }; });
  tg2.queue.push("hi");
  await poll2();
  assert.deepEqual(plain, [OLD_SYSTEM]);
});

test("telegram manager wires getIdentity(userId) per user into each running bot", async () => {
  const tg = telegramDouble();
  const systems = [];
  const lookups = [];
  const identities = { "user-1": { agentName: "แพนด้า", agentPersona: "" } };
  const manager = createTelegramManager({
    request: tg.request,
    getIdentity: userId => { lookups.push(userId); return identities[userId]; },
    createChat: ({ messages, userId }) => { systems.push([userId, messages[0].content]); return { content: "ok" }; },
    log: { error() {} },
  });
  try {
    await manager.startUserBot("user-1", { telegramBotToken: "1:tok", telegramOwnerId: "123", sydearApiKey: "sk-syd-x", model: "glm-5.3-flash" });
    tg.queue.push("หนึ่ง");
    for (let i = 0; i < 100 && systems.length < 1; i++) await new Promise(r => setTimeout(r, 20));
    identities["user-1"] = { agentName: "ใหม่", agentPersona: "ใจดี" };       // no restart of the bot
    tg.queue.push("สอง");
    for (let i = 0; i < 100 && systems.length < 2; i++) await new Promise(r => setTimeout(r, 20));
    assert.equal(manager.getUserBotStatus("user-1").state, "running");
  } finally { await manager.stopAll(); }
  assert.match(systems[0][1], /^คุณคือ แพนด้า /);
  assert.match(systems[1][1], /^คุณคือ ใหม่ /);
  assert.match(systems[1][1], /ใจดี/);
  assert.ok(lookups.every(id => id === "user-1"));
});

// ---------- end to end through the Core Server ----------

const MASTER = "66".repeat(32);
const COOKIE = "sess-tg-identity";
const SYDEAR_KEY = "sk-syd-tgidentity-secret-0001";
const TG_TOKEN = "777777:tg-identity-token";

test("Core Server: identity saved in Web Settings reaches the running Telegram bot on its next turn", async t => {
  const chatBodies = [];
  const gateway = createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname === "/v1/auth/me") {
      const ok = /sydear_session=sess-tg-identity/.test(req.headers.cookie || "");
      res.writeHead(ok ? 200 : 401, { "Content-Type": "application/json" });
      return res.end(JSON.stringify(ok ? { user_id: "tg-user", email: "t@sydear.space", credit_balance: 9 } : { error: "unauthorized" }));
    }
    if (url.pathname === "/v1/chat/completions") {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      chatBodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write("data: " + JSON.stringify({ choices: [{ delta: { content: "ตอบจากบอท" }, finish_reason: "stop" }] }) + "\n\n");
      return res.end("data: [DONE]\n\n");
    }
    res.writeHead(404); res.end();
  });
  await new Promise(r => gateway.listen(0, "127.0.0.1", r));
  const tg = telegramDouble();
  const dir = mkdtempSync(join(tmpdir(), "sydear-tg-identity-"));
  const runtime = await createCoreRuntime({
    root: process.cwd(), dbPath: join(dir, "core.db"), keyPath: join(dir, "core.key"),
    env: { SYDEAR_CORE_AUTH_MODE: "gateway", SYDEAR_CORE_MASTER_KEY: MASTER,
      SYDEAR_GATEWAY_INTERNAL_URL: "http://127.0.0.1:" + gateway.address().port },
    startRoutines: false, telegramRequest: tg.request, log: { warn() {}, error() {}, log() {} },
  });
  await new Promise(r => runtime.server.listen(0, "127.0.0.1", r));
  t.after(async () => { await runtime.close(); gateway.close(); rmSync(dir, { recursive: true, force: true }); });
  const origin = "http://127.0.0.1:" + runtime.server.address().port;
  const put = (path, body) => fetch(origin + path, {
    method: "PUT", headers: { Origin: origin, "Content-Type": "application/json", Cookie: "sydear_session=" + COOKIE }, body: JSON.stringify(body) });
  const waitFor = async (n) => { for (let i = 0; i < 150 && chatBodies.length < n; i++) await new Promise(r => setTimeout(r, 20)); };

  const started = await put("/api/settings", { sydearApiKey: SYDEAR_KEY, telegramBotToken: TG_TOKEN, telegramOwnerId: "123", telegramEnabled: true });
  assert.equal((await started.json()).telegram.state, "running");
  tg.queue.push("สวัสดี");
  await waitFor(1);
  assert.equal(chatBodies[0].messages[0].content, OLD_SYSTEM, "no custom identity: the default smart-agent prompt");

  // Save identity in Web Settings (API); the bot is NOT restarted or re-saved.
  assert.equal((await put("/api/identity", { agent_name: "แพนด้า", agent_persona: "ตอบสั้นๆ เป็นกันเอง" })).status, 200);
  tg.queue.push("ชื่ออะไร");
  await waitFor(2);
  const system = chatBodies[1].messages[0].content;
  assert.match(system, /^คุณคือ แพนด้า /);
  assert.match(system, /ตอบสั้นๆ เป็นกันเอง/);
  assert.equal(runtime.telegram.getUserBotStatus("tg-user").state, "running");

  // Reset to defaults: back to the original prompt on the next turn.
  await put("/api/identity", { agent_name: null, agent_persona: null });
  tg.queue.push("เหมือนเดิม");
  await waitFor(3);
  assert.equal(chatBodies[2].messages[0].content, OLD_SYSTEM);
  assert.ok(!JSON.stringify(chatBodies).includes(TG_TOKEN));
  assert.ok(tg.sent.length >= 3 && tg.sent.every(m => m.chat_id === "123"));
});

test("store.getIdentity defaults to SYDEAR Agent when nothing is saved", () => {
  const dir = mkdtempSync(join(tmpdir(), "sydear-tg-store-"));
  try {
    const store = createCoreStore({ dbPath: join(dir, "c.db"), masterKey: loadMasterKey({
      env: { SYDEAR_CORE_MASTER_KEY: MASTER }, authMode: "local", keyPath: join(dir, "k"), log: { warn() {} } }) });
    const who = store.getIdentity("nobody");
    assert.equal(telegramSystemPrompt({ agentName: who.agentName, agentPersona: who.agentPersona }), OLD_SYSTEM);
    store.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
