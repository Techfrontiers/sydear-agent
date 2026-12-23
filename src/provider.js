// OpenAI-compatible LLM provider adapter. SYDEAR Gateway is the default.
// Custom base URLs are optional and stay off until the user enables them.

import { redactSecrets } from "./secrets.js";
import { classifyCreditError, errorBodyText } from "./credit-errors.js";
import { clampMaxTokens, DEFAULT_CHAT_MAX_TOKENS } from "./context-budget.js";
import { parseRetryAfterMs } from "./rate-queue.js";
import {
  DEFAULT_LLM_TIMEOUT_MS, anySignal, createTimeoutSignal, envTimeouts,
} from "./timeouts.js";
import {
  assertSafeDestination, chatCompletionsUrl, modelsUrl, originOf,
} from "./safe-url.js";

export const GATEWAY_BASE = "https://sydear.space/v1";
export const SYDEAR_ORIGIN = "https://sydear.space";

export const MODELS = [
  "glm-5.3-flash",
  "glm-5.2",
  "qwen4-35b-a3b",
  "qwen3.5-397b",
  "deepseek-v4.1-flash-1017",
  "gemma-4-31b-it",
  "gemma-4-26b-a4b-it",
  "nemotron-SEA-LION-v4.8-120b-a12b",
  "qwen-SEA-LION-v5-397b-a17b-plus",
];

export class ProviderError extends Error {
  constructor(kind, message) {
    super(message);
    this.name = "ProviderError";
    this.kind = kind;
  }
}

function classifyHttp(status, detail, retryAfter = null) {
  if (status === 401) return new ProviderError("auth", "คีย์ไม่ถูกต้องหรือหมดอายุ ลองตรวจคีย์ในตั้งค่าอีกครั้ง");
  const credit = classifyCreditError(status, detail);
  if (credit) {
    const err = new ProviderError(credit.kind || "quota", credit.message);
    err.code = credit.code;
    err.status = status;
    return err;
  }
  if (status === 403)
    return new ProviderError("quota", "คีย์ถูกจำกัดสิทธิ์การใช้งาน กรุณาตรวจสอบคีย์ในหน้าตั้งค่า");
  if (status === 429) {
    const err = new ProviderError("rate_limit", "เรียกถี่เกินเพดาน รอสักครู่แล้วลองใหม่");
    err.status = 429;
    if (retryAfter != null && retryAfter !== "") err.retryAfterMs = parseRetryAfterMs(retryAfter);
    return err;
  }
  if (status === 400) return new ProviderError("invalid_request", "คำขอไม่ถูกต้อง ตรวจโมเดลและข้อความแล้วลองใหม่");
  const extra = detail ? " " + detail : "";
  return new ProviderError("upstream", `เกตเวย์ตอบกลับผิดพลาด (${status})${extra}`.trim());
}

function thaiTimeout() {
  return new ProviderError("timeout", "เกตเวย์ตอบช้าเกินกำหนด ลองใหม่อีกครั้ง");
}

async function safeFetch(url, opts, guard) {
  await assertSafeDestination(url, guard);
  if (opts.signal?.aborted) throw opts.signal.reason || new ProviderError("cancelled", "ยกเลิกคำขอแล้ว");
  let res;
  try {
    res = await guard.fetchImpl(url, {
      ...opts,
      redirect: "error",
      credentials: "omit",
      referrerPolicy: "no-referrer",
    });
  } catch (err) {
    if (opts.signal?.aborted) throw err;
    throw new ProviderError("network", "เชื่อมต่อปลายทางไม่สำเร็จ ตรวจเน็ตหรือ CORS แล้วลองใหม่");
  }
  if (res.status >= 300 && res.status < 400)
    throw new ProviderError("network", "ปลายทางตอบเปลี่ยนเส้นทาง ซึ่งระบบไม่ส่งคีย์ต่อให้");
  return res;
}

export function createProvider({
  id = "sydear",
  baseUrl = GATEWAY_BASE,
  apiKey = "",
  models = MODELS,
  timeoutMs,
  fetchImpl = globalThis.fetch,
  lookup,
  allowPrivateLocal = false,
  allowDnsFailure,
} = {}) {
  const resolvedTimeout = timeoutMs ?? envTimeouts().llmMs ?? DEFAULT_LLM_TIMEOUT_MS;
  const guard = {
    fetchImpl, lookup, allowPrivateLocal,
    // Default SYDEAR host may skip DNS only when resolution itself fails,
    // so mocked unit tests stay offline. Custom URLs still fail closed.
    allowDnsFailure: allowDnsFailure ?? (id === "sydear" && normalizeEqualsSydear(baseUrl)),
  };
  const secrets = [apiKey].filter(Boolean);

  async function chat({ modelId, model, messages, tools, maxTokens, max_tokens, streamOptions, signal, onDelta } = {}) {
    const timer = createTimeoutSignal(resolvedTimeout, "เกตเวย์ตอบช้าเกินกำหนด ลองใหม่อีกครั้ง");
    const combined = anySignal([timer.signal, signal]);
    const url = chatCompletionsUrl(baseUrl);
    let res;
    try {
      res = await safeFetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: modelId || model,
          messages,
          stream: true,
          max_tokens: clampMaxTokens(maxTokens ?? max_tokens, DEFAULT_CHAT_MAX_TOKENS),
          stream_options: streamOptions ?? { include_usage: true },
          ...(tools && tools.length ? { tools } : {}),
        }),
        signal: combined,
      }, guard);
    } catch (err) {
      timer.clear();
      if (timer.signal.aborted && !signal?.aborted) throw thaiTimeout();
      if (signal?.aborted) {
        const cancelled = new ProviderError("cancelled", "ยกเลิกคำขอแล้ว");
        cancelled.name = "AbortError";
        throw signal.reason?.name === "AbortError" ? signal.reason : (err?.name === "AbortError" ? err : cancelled);
      }
      if (err instanceof ProviderError) throw err;
      throw new ProviderError("network", redactSecrets(err?.message || "เชื่อมต่อปลายทางไม่สำเร็จ", secrets));
    }

    if (!res.ok) {
      timer.clear();
      let detail = "";
      try {
        const body = await res.json();
        detail = redactSecrets(errorBodyText(body), secrets);
      } catch { /* non-JSON error body */ }
      const retryAfter = res.headers?.get?.("retry-after") ?? null;
      throw classifyHttp(res.status, res.status >= 500 || res.status === 402 || res.status === 429 || /insufficient|debt|credit|balance|spu|quota/i.test(detail) ? detail : "", retryAfter);
    }

    if (!res.body) {
      timer.clear();
      throw new ProviderError("upstream", "เกตเวย์ไม่ได้ส่งข้อมูลกลับมา ลองใหม่อีกครั้ง");
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let content = "";
    let usage = null;
    let finishReason = null;
    const toolCalls = new Map();
    let complete = false;
    try {
      stream: for (;;) {
        let done, value;
        try { ({ done, value } = await reader.read()); }
        catch (err) {
          if (timer.signal.aborted && !signal?.aborted) throw thaiTimeout();
          if (signal?.aborted) throw err;
          throw new ProviderError("network", "สตรีมขาดระหว่างทาง ลองใหม่อีกครั้ง");
        }
        if (done && !buffer) break;
        buffer += done ? "\n" : decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith("data:")) continue;
          const data = trimmed.slice(5).trim();
          if (data === "[DONE]") {
            complete = true;
            reader.cancel().catch(() => {});
            break stream;
          }
          if (!data) continue;
          let chunk;
          try { chunk = JSON.parse(data); }
          catch { throw new ProviderError("upstream", "ข้อมูลจากเกตเวย์ไม่ถูกต้อง ลองใหม่อีกครั้ง"); }
          if (chunk.error) throw new ProviderError("upstream", "Gateway stream error");
          const reason = chunk.choices?.[0]?.finish_reason;
          if (reason && !["stop", "tool_calls", "length"].includes(reason))
            throw new ProviderError("upstream", "คำตอบไม่สมบูรณ์");
          if (reason) { complete = true; finishReason = reason; }
          if (chunk.usage) usage = chunk.usage;
          const delta = chunk.choices?.[0]?.delta;
          if (!delta) continue;
          if (delta.content) {
            content += delta.content;
            onDelta?.(delta.content);
          }
          for (const tc of delta.tool_calls ?? []) {
            const cur = toolCalls.get(tc.index) ?? { id: "", name: "", arguments: "" };
            if (tc.id) cur.id = tc.id;
            if (tc.function?.name) cur.name += tc.function.name;
            if (tc.function?.arguments) cur.arguments += tc.function.arguments;
            toolCalls.set(tc.index, cur);
          }
        }
      }
    } finally {
      timer.clear();
    }

    if (!complete) throw new ProviderError("upstream", "สตรีมขาดก่อนจบ");
    return { content, toolCalls: [...toolCalls.values()], usage, finishReason };
  }

  async function listModels({ signal } = {}) {
    if (id === "sydear" && normalizeEqualsSydear(baseUrl))
      return models.map(modelId => ({ providerId: "sydear", modelId, toolCalling: "unknown", verified: "unverified" }));
    try {
      const res = await safeFetch(modelsUrl(baseUrl), {
        method: "GET",
        headers: { Authorization: `Bearer ${apiKey}` },
        signal,
      }, guard);
      if (!res.ok) return models.map(modelId => ({ providerId: id, modelId }));
      const body = await res.json();
      const rows = Array.isArray(body?.data) ? body.data : [];
      const ids = rows.map(row => row.id).filter(id => typeof id === "string");
      return (ids.length ? ids : models).map(modelId => ({ providerId: id, modelId }));
    } catch {
      return models.map(modelId => ({ providerId: id, modelId }));
    }
  }

  return {
    id,
    baseUrl: String(baseUrl).replace(/\/+$/, ""),
    origin: originOf(baseUrl),
    chat,
    listModels,
  };
}

function normalizeEqualsSydear(baseUrl) {
  return String(baseUrl).replace(/\/+$/, "") === GATEWAY_BASE;
}

export function createSydearProvider(opts = {}) {
  return createProvider({ id: "sydear", baseUrl: GATEWAY_BASE, models: MODELS, ...opts });
}

export function resolveProviderConfig(env = {}, overrides = {}) {
  const custom = overrides.baseUrl || env.SYDEAR_BASE_URL;
  const wantsCustom = (overrides.provider || env.SYDEAR_PROVIDER) === "custom" ||
    (custom && String(custom).replace(/\/+$/, "") !== GATEWAY_BASE);
  if (!wantsCustom) {
    return {
      id: "sydear",
      baseUrl: GATEWAY_BASE,
      apiKey: overrides.apiKey || env.SYDEAR_API_KEY || "",
      models: MODELS,
    };
  }
  const confirmed = overrides.confirmedOrigin || env.SYDEAR_CONFIRMED_ORIGIN;
  const baseUrl = custom;
  if (!baseUrl) throw new ProviderError("invalid_request", "ยังไม่ได้ตั้ง URL ปลายทางแบบกำหนดเอง");
  const origin = originOf(baseUrl);
  if (confirmed !== origin)
    throw new ProviderError("invalid_request", "ต้องยืนยันปลายทางก่อนใช้ครั้งแรก หรือเมื่อ origin เปลี่ยน");
  return {
    id: "custom",
    baseUrl,
    apiKey: overrides.apiKey || env.SYDEAR_CUSTOM_API_KEY || env.SYDEAR_API_KEY || "",
    models: String(overrides.models || env.SYDEAR_CUSTOM_MODELS || MODELS.join(","))
      .split(",").map(s => s.trim()).filter(Boolean),
  };
}
