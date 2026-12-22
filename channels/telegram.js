import { pathToFileURL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { runTurn } from "../src/agent.js";
import { MODELS, streamChat } from "../src/gateway.js";
import { registerClock } from "../src/skills.js";
import { ToolRegistry } from "../src/tools.js";
import { createSessionManager } from "../src/sessions.js";

export function createBot(env, request = fetch, chat = streamChat, store = null) {
  const { TELEGRAM_BOT_TOKEN: token, TELEGRAM_OWNER_ID: owner,
    SYDEAR_API_KEY: apiKey, SYDEAR_MODEL: model = MODELS[0] } = env;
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
  const metaOwner = "telegram:" + owner;
  let sessionId = null, loaded = false, loading = null;
  // Deduplication lives outside the session: /reset must never make an
  // old update processable again (Stage 2.4 P2-02).
  const processedRam = new Set();
  const trimHistory = () => {
    while (history.length > 40) {
      const next = history.findIndex((m, i) => i > 0 && m.role === "user");
      if (next < 0) break;
      history.splice(0, next);
    }
  };
  // P1-05: load into temporary state and commit it only when session,
  // history AND offset all loaded. loaded flips last; a failure leaves
  // the bot unloaded so the next poll retries initialization instead of
  // polling from offset 0 with empty history. Concurrent callers share
  // one initialization attempt.
  async function ensureLoaded() {
    if (loaded) return;
    if (!persist) { loaded = true; return; }
    loading ??= (async () => {
      const rows = await sessions.list();
      const session = rows[0] || await sessions.create("Telegram");
      const loadedHistory = await sessions.history(session.id);
      const saved = await store.get("meta", metaOwner, "offset");
      // All reads succeeded: commit temp state atomically (single thread).
      sessionId = session.id;
      history.length = 0;
      history.push(...loadedHistory);
      trimHistory(); // same context cap after restart as during runtime
      if (saved?.offset) offset = saved.offset;
      loaded = true;
    })();
    try { await loading; }
    catch (err) { loading = null; throw err; }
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
  // Claim an update BEFORE any side effect. States: processing -> done.
  // A replay that finds "processing" means a previous attempt crashed or
  // its send result is unconfirmed: never auto-retry the side effect.
  async function claim(updateId) {
    if (updateId === undefined) return "claimed";
    if (!persist) {
      if (processedRam.has(updateId)) return "duplicate";
      processedRam.add(updateId);
      return "claimed";
    }
    return store.transaction(async tx => {
      const id = "processed-" + updateId;
      const existing = await tx.get("meta", metaOwner, id);
      if (existing) return existing.status === "done" ? "duplicate" : "unconfirmed";
      await tx.put("meta", metaOwner, id, { status: "processing", at: Date.now() });
      return "claimed";
    });
  }
  async function markDone(updateId) {
    if (updateId === undefined || !persist) return;
    await store.put("meta", metaOwner, "processed-" + updateId,
      { status: "done", at: Date.now() });
  }
  async function handle(update) {
    const message = update?.message;
    const updateId = update?.update_id;
    await ensureLoaded();
    const state = await claim(updateId);
    if (state !== "claimed") return; // duplicate or unconfirmed: no retry
    if (message?.chat?.type !== "private" || String(message.from?.id) !== owner ||
        String(message.chat.id) !== owner || !message.text?.trim()) {
      await markDone(updateId);
      return;
    }
    const text = message.text.trim();
    const send = text => api("sendMessage", { chat_id: owner, text });
    if (text === "/reset") {
      history.length = 0;
      if (persist && sessionId) {
        await sessions.remove(sessionId);
        sessionId = (await sessions.create("Telegram")).id;
      }
      await send("ล้างประวัติแล้ว");
      await markDone(updateId);
      return;
    }
    if (text === "/start") {
      await send("SYDEAR พร้อมแล้ว ลองถามเวลาโลก หรือใช้ /reset เพื่อล้างประวัติ");
      await markDone(updateId);
      return;
    }
    let answer;
    const historyBefore = history.length;
    try {
      const result = await runTurn({
        text, history, registry, system: "คุณคือ SYDEAR Agent ตอบภาษาของผู้ใช้ ใช้ local_clock เมื่อถามเวลา",
        signal: AbortSignal.timeout(90000), approve: name => name === "local_clock",
        chat: opts => chat({ ...opts, apiKey, model }),
      });
      answer = result.content;
    } catch {
      // Model/tool failure: no answer was sent yet, error notice is the
      // only side effect. If even that send fails, the claim stays
      // "processing" and a replay will not retry it automatically.
      await send("ทำงานไม่สำเร็จ ลองตรวจคีย์ เครดิต หรือโมเดล");
      await markDone(updateId);
      return;
    }
    // P1-05: persist the turn BEFORE sending the answer. If the save
    // fails, nothing is sent, the claim stays "processing" (never
    // done), offset does not advance, and in-memory history rolls back
    // so it cannot diverge from the database.
    if (persist && sessionId) {
      try {
        await sessions.appendTurn(sessionId, "update-" + (updateId ?? Date.now()),
          history.slice(historyBefore));
      } catch (err) {
        history.length = historyBefore;
        throw err;
      }
    }
    trimHistory();
    const chars = Array.from(answer);
    for (let i = 0; i < chars.length; i += 3500)
      await send(chars.slice(i, i + 3500).join(""));
    await markDone(updateId);
  }
  return async function poll() {
    // Persistent state (offset/history/session) loads BEFORE the first
    // getUpdates, so a restart never re-requests from offset 0.
    await ensureLoaded();
    const updates = await api("getUpdates", { offset, timeout: 25, allowed_updates: ["message"] });
    for (const update of updates) {
      await handle(update);
      // Offset advances only AFTER the update is fully handled (or
      // safely claimed as unconfirmed), never before processing.
      const nextOffset = update.update_id + 1;
      // Persist first: if the write fails, in-memory offset must not
      // advance past what is stored (P1-05).
      if (persist) await store.put("meta", metaOwner, "offset", { offset: nextOffset });
      offset = nextOffset;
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
