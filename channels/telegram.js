import { pathToFileURL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { runTurn } from "../src/agent.js";
import { MODELS, streamChat } from "../src/gateway.js";
import { registerClock } from "../src/skills.js";
import { ToolRegistry } from "../src/tools.js";
import { createSessionManager } from "../src/sessions.js";

export function createBot(env, request = fetch, chat = streamChat, store = null) {
  const { TELEGRAM_BOT_TOKEN: token, TELEGRAM_OWNER_ID: owner, SYDEAR_API_KEY: apiKey,
    SYDEAR_MODEL: model = MODELS[0] } = env;
  if (!token || !apiKey || !/^[1-9]\d*$/.test(owner) || !MODELS.includes(model))
    throw new Error("Check TELEGRAM_BOT_TOKEN, TELEGRAM_OWNER_ID, SYDEAR_API_KEY and SYDEAR_MODEL");
  const registry = new ToolRegistry();
  registerClock(registry);
  const history = [];
  let offset = 0;
  // Opt-in persistence: SYDEAR_PERSIST_HISTORY=1 with an injected store
  // (SQLite in production entry below). Default keeps RAM-only behaviour.
  const persist = env.SYDEAR_PERSIST_HISTORY === "1" && store;
  const sessions = persist
    ? createSessionManager(store, { owner: "telegram:" + owner, channel: "telegram" }) : null;
  let sessionId = null, loaded = false;
  async function ensureLoaded() {
    if (!persist || loaded) return;
    loaded = true;
    const rows = await sessions.list();
    const session = rows[0] || await sessions.create("Telegram");
    sessionId = session.id;
    history.push(...await sessions.history(sessionId));
    const saved = await store.get("meta", "telegram:" + owner, "offset");
    if (saved?.offset) offset = saved.offset;
  }
  async function api(method, body) {
    const response = await request("https://api.telegram.org/bot" + token + "/" + method, {
      method: "POST", headers: { "Content-Type": "application/json" }, redirect: "error",
      body: JSON.stringify(body), signal: AbortSignal.timeout(40000),
    });
    if (!response.ok) throw new Error("Telegram HTTP " + response.status);
    const data = await response.json();
    if (!data.ok) throw new Error("Telegram request failed");
    return data.result;
  }
  async function handle(message) {
    if (message?.chat?.type !== "private" || String(message.from?.id) !== owner ||
        String(message.chat.id) !== owner || !message.text?.trim()) return;
    const text = message.text.trim();
    const send = text => api("sendMessage", { chat_id: owner, text });
    await ensureLoaded();
    if (persist && sessionId && message.update_id !== undefined &&
        await sessions.hasTurn(sessionId, "update-" + message.update_id)) return;
    if (text === "/reset") {
      history.length = 0;
      if (persist && sessionId) {
        await sessions.remove(sessionId);
        sessionId = (await sessions.create("Telegram")).id;
      }
      return send("ล้างประวัติแล้ว");
    }
    if (text === "/start") return send("SYDEAR พร้อมแล้ว ลองถามเวลาโลก หรือใช้ /reset เพื่อล้างประวัติ");
    let answer;
    const historyBefore = history.length;
    try {
      const result = await runTurn({
        text, history, registry, system: "คุณคือ SYDEAR Agent ตอบภาษาของผู้ใช้ ใช้ local_clock เมื่อถามเวลา",
        signal: AbortSignal.timeout(90000), approve: name => name === "local_clock",
        chat: opts => chat({ ...opts, apiKey, model }),
      });
      answer = result.content;
      if (persist && sessionId)
        await sessions.appendTurn(sessionId, "update-" + (message.update_id ?? Date.now()),
          history.slice(historyBefore));
      while (history.length > 40) {
        const next = history.findIndex((m, i) => i > 0 && m.role === "user");
        if (next < 0) break;
        history.splice(0, next);
      }
    } catch {
      return send("ทำงานไม่สำเร็จ ลองตรวจคีย์ เครดิต หรือโมเดล");
    }
    const chars = Array.from(answer);
    for (let i = 0; i < chars.length; i += 3500) await send(chars.slice(i, i + 3500).join(""));
  }
  return async function poll() {
    const updates = await api("getUpdates", { offset, timeout: 25, allowed_updates: ["message"] });
    for (const update of updates) {
      offset = update.update_id + 1;
      if (persist) await store.put("meta", "telegram:" + owner, "offset", { offset });
      await handle(update.message ? { ...update.message, update_id: update.update_id } : update.message);
    }
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let store = null;
  if (process.env.SYDEAR_PERSIST_HISTORY === "1") {
    const { createSQLiteStorage } = await import("../src/storage-sqlite.js");
    store = await createSQLiteStorage(process.env.SYDEAR_DB_PATH || "sydear-agent.db").init();
  }
  const poll = createBot(process.env, fetch, streamChat, store);
  console.log("SYDEAR Telegram polling started");
  for (;;) {
    try { await poll(); }
    catch {
      console.error("Telegram polling or delivery failed. Check credentials and webhook settings.");
      await sleep(5000);
    }
  }
}
