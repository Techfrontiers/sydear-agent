// Multi-user Telegram long-polling manager for Core Server.
// Reuses the existing single-owner bot loop. Never logs tokens or API keys.

import { createHash } from "node:crypto";
import { createBot } from "../channels/telegram.js";
import { redactSecrets } from "./secrets.js";

function tokenHash(token) {
  return createHash("sha256").update(String(token || "")).digest("hex");
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export function createTelegramManager({
  request = globalThis.fetch,
  createChat,
  fetchImpl = globalThis.fetch,
  instaboxBaseUrl,
  getIdentity = null,
  getSelfTools = null,
  getFileTools = null,
  getArtifactTools = null,
  log = console,
} = {}) {
  const bots = new Map();
  const tokens = new Map();

  function publicStatus(entry) {
    if (!entry) return { state: "stopped", lastError: "" };
    return {
      state: entry.state,
      lastError: entry.lastError || "",
    };
  }

  async function stopUserBot(userId) {
    const id = String(userId);
    const entry = bots.get(id);
    if (!entry) return publicStatus(null);
    entry.stopped = true;
    entry.controller.abort();
    try { await entry.loop; } catch { /* loop records its own error */ }
    if (entry.tokenHash && tokens.get(entry.tokenHash) === id) tokens.delete(entry.tokenHash);
    bots.delete(id);
    return { state: "stopped", lastError: "" };
  }

  async function startUserBot(userId, config = {}) {
    const id = String(userId);
    const token = String(config.telegramBotToken || config.token || "").trim();
    const owner = String(config.telegramOwnerId || config.ownerId || "").trim();
    const apiKey = String(config.sydearApiKey || config.apiKey || "").trim();
    const extras = [token, apiKey, config.instaboxApiKey].filter(Boolean);

    if (!token || !owner || !apiKey) {
      const lastError = redactSecrets("ยังตั้งค่า Telegram ไม่ครบ ต้องมีโทเคน รหัสเจ้าของ และคีย์ SYDEAR", extras);
      await stopUserBot(id);
      bots.set(id, {
        state: "error", lastError, stopped: true, tokenHash: "",
        controller: new AbortController(), loop: Promise.resolve(),
      });
      return getUserBotStatus(id);
    }

    const hash = tokenHash(token);
    const ownerOfToken = tokens.get(hash);
    if (ownerOfToken && ownerOfToken !== id) {
      throw Object.assign(new Error("โทเคนบอทนี้ถูกใช้อยู่แล้ว"), { kind: "conflict" });
    }

    const existing = bots.get(id);
    if (existing && existing.state === "running" && existing.tokenHash === hash &&
        existing.owner === owner && existing.apiKeyHash === tokenHash(apiKey) &&
        existing.model === (config.model || "") &&
        existing.computeProvider === (config.computeProvider || "none")) {
      return getUserBotStatus(id);
    }

    await stopUserBot(id);

    const controller = new AbortController();
    const env = {
      TELEGRAM_BOT_TOKEN: token,
      TELEGRAM_OWNER_ID: owner,
      SYDEAR_API_KEY: apiKey,
      SYDEAR_MODEL: config.model,
      SYDEAR_COMPUTE_PROVIDER: config.computeProvider || "none",
      INSTABOX_API_KEY: config.instaboxApiKey || "",
      INSTABOX_MACHINE_ID: config.instaboxMachineId || "",
      INSTABOX_MACHINE_NAME: config.instaboxMachineName || "",
      SYDEAR_LLM_TIMEOUT_MS: config.llmTimeoutMs,
      SYDEAR_TOOL_TIMEOUT_MS: config.toolTimeoutMs,
      SYDEAR_TURN_TIMEOUT_MS: config.turnTimeoutMs,
    };

    const chat = createChat
      ? (opts) => createChat({ ...opts, userId: id, apiKey, model: config.model, timeoutMs: config.llmTimeoutMs })
      : undefined;

    let poll;
    try {
      poll = createBot(env, request, chat, null, {
        signal: controller.signal,
        fetchImpl,
        instaboxBaseUrl,
        // Looked up on every Telegram turn: no bot restart needed for identity changes.
        getIdentity: getIdentity ? () => getIdentity(id) : undefined,
        selfTools: getSelfTools ? getSelfTools(id) : undefined,
        fileTools: getFileTools ? getFileTools(id) : undefined,
        artifactTools: getArtifactTools ? getArtifactTools(id) : undefined,
      });
    } catch (err) {
      const lastError = redactSecrets(err?.message || "เริ่มบอท Telegram ไม่สำเร็จ", extras);
      bots.set(id, {
        state: "error", lastError, stopped: true, tokenHash: hash,
        controller, loop: Promise.resolve(),
      });
      return getUserBotStatus(id);
    }

    const entry = {
      state: "running",
      lastError: "",
      stopped: false,
      tokenHash: hash,
      owner,
      apiKeyHash: tokenHash(apiKey),
      model: config.model || "",
      computeProvider: config.computeProvider || "none",
      controller,
      loop: null,
    };
    tokens.set(hash, id);
    bots.set(id, entry);

    entry.loop = (async () => {
      while (!entry.stopped && !controller.signal.aborted) {
        try {
          const startedAt = Date.now();
          await poll();
          entry.state = "running";
          entry.lastError = "";
          // Mocked getUpdates can return immediately; never busy-loop.
          if (!entry.stopped && Date.now() - startedAt < 25) await sleep(25);
        } catch (err) {
          if (entry.stopped || controller.signal.aborted) break;
          entry.state = "error";
          entry.lastError = redactSecrets(
            err?.message || "บอท Telegram ทำงานผิดพลาด",
            extras,
          );
          log.error?.("Telegram bot error for user " + id + ": " + entry.lastError);
          await sleep(50);
        }
      }
      if (entry.stopped || controller.signal.aborted) {
        entry.state = "stopped";
      }
    })();

    return getUserBotStatus(id);
  }

  function getUserBotStatus(userId) {
    return publicStatus(bots.get(String(userId)));
  }

  async function stopAll() {
    const ids = [...bots.keys()];
    for (const id of ids) await stopUserBot(id);
  }

  function runningCount() {
    return [...bots.values()].filter(entry => entry.state === "running").length;
  }

  return { startUserBot, stopUserBot, getUserBotStatus, stopAll, runningCount };
}
