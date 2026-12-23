// Server-side OpenAI-compatible SSE client for the internal SYDEAR Gateway.
// Used by Core Server and hosted Telegram bots. Never logs API keys.

import { redactSecrets } from "./secrets.js";
import { classifyCreditError, errorBodyText } from "./credit-errors.js";
import { clampMaxTokens, DEFAULT_CHAT_MAX_TOKENS } from "./context-budget.js";
import { parseRetryAfterMs } from "./rate-queue.js";
import { anySignal, createTimeoutSignal, envTimeouts } from "./timeouts.js";

export function gatewayEndpoint(baseUrl, path) {
  const base = String(baseUrl || "http://127.0.0.1:28080").replace(/\/+$/, "");
  const suffix = path.startsWith("/") ? path : "/" + path;
  if (base.endsWith("/v1") && suffix.startsWith("/v1/")) return base + suffix.slice(3);
  if (base.endsWith("/v1")) return base + suffix.replace(/^\/v1/, "");
  return base + (suffix.startsWith("/v1") ? suffix : "/v1" + suffix);
}

export async function streamInternalChat({
  baseUrl,
  apiKey,
  model,
  messages,
  tools,
  maxTokens,
  max_tokens,
  streamOptions,
  onDelta,
  signal,
  timeoutMs = envTimeouts().llmMs,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!apiKey) {
    const err = new Error("ยังไม่ได้ตั้งคีย์ SYDEAR Gateway");
    err.kind = "auth";
    throw err;
  }
  const extras = [apiKey];
  const timer = createTimeoutSignal(timeoutMs, "เกตเวย์ตอบช้าเกินกำหนด ลองใหม่อีกครั้ง");
  const combined = anySignal([timer.signal, signal]);
  let res;
  try {
    res = await fetchImpl(gatewayEndpoint(baseUrl, "/v1/chat/completions"), {
      method: "POST",
      redirect: "error",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + apiKey,
      },
      body: JSON.stringify({
        model,
        messages,
        stream: true,
        max_tokens: clampMaxTokens(maxTokens ?? max_tokens, DEFAULT_CHAT_MAX_TOKENS),
        stream_options: streamOptions ?? { include_usage: true },
        ...(tools && tools.length ? { tools } : {}),
      }),
      signal: combined,
    });
  } catch (err) {
    timer.clear();
    if (signal?.aborted) throw err;
    if (timer.signal.aborted) {
      const timeout = new Error("เกตเวย์ตอบช้าเกินกำหนด ลองใหม่อีกครั้ง");
      timeout.kind = "timeout";
      throw timeout;
    }
    const wrapped = new Error(redactSecrets(err?.message || "เชื่อมต่อเกตเวย์ไม่สำเร็จ", extras));
    wrapped.kind = "network";
    throw wrapped;
  }

  if (!res.ok) {
    timer.clear();
    let detail = "";
    try {
      const body = await res.json();
      detail = redactSecrets(errorBodyText(body), extras);
    } catch { /* ignore non-json */ }
    const credit = classifyCreditError(res.status, detail);
    if (credit) {
      const err = Object.assign(new Error(credit.message), {
        kind: credit.kind || "quota",
        code: credit.code,
        status: res.status,
      });
      throw err;
    }
    const err = new Error(
      res.status === 401 ? "คีย์ไม่ถูกต้องหรือหมดอายุ ลองตรวจคีย์ในตั้งค่าอีกครั้ง" :
      res.status === 403 ? "คีย์ถูกจำกัดสิทธิ์การใช้งาน กรุณาตรวจสอบคีย์ในหน้าตั้งค่า" :
      res.status === 429 ? "เรียกถี่เกินเพดาน รอสักครู่แล้วลองใหม่" :
      `เกตเวย์ตอบกลับผิดพลาด (${res.status})${detail ? " " + detail : ""}`,
    );
    err.status = res.status;
    if (res.status === 429) {
      err.kind = "rate_limit";
      const ra = res.headers?.get?.("retry-after");
      if (ra != null && ra !== "") err.retryAfterMs = parseRetryAfterMs(ra);
    } else {
      err.kind = res.status === 401 ? "auth" : "upstream";
    }
    throw err;
  }

  if (!res.body) {
    timer.clear();
    throw Object.assign(new Error("เกตเวย์ไม่ได้ส่งข้อมูลกลับมา ลองใหม่อีกครั้ง"), { kind: "upstream" });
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
        if (timer.signal.aborted && !signal?.aborted) {
          throw Object.assign(new Error("เกตเวย์ตอบช้าเกินกำหนด ลองใหม่อีกครั้ง"), { kind: "timeout" });
        }
        if (signal?.aborted) throw err;
        throw Object.assign(new Error("สตรีมขาดระหว่างทาง ลองใหม่อีกครั้ง"), { kind: "network" });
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
        catch { throw Object.assign(new Error("ข้อมูลจากเกตเวย์ไม่ถูกต้อง ลองใหม่อีกครั้ง"), { kind: "upstream" }); }
        if (chunk.error) throw Object.assign(new Error("Gateway stream error"), { kind: "upstream" });
        const reason = chunk.choices?.[0]?.finish_reason;
        if (reason && !["stop", "tool_calls", "length"].includes(reason))
          throw Object.assign(new Error("คำตอบไม่สมบูรณ์"), { kind: "upstream" });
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

  if (!complete) throw Object.assign(new Error("สตรีมขาดก่อนจบ"), { kind: "upstream" });
  return { content, toolCalls: [...toolCalls.values()], usage, finishReason };
}

export function extractIssuedKey(payload) {
  const seen = new Set();
  const walk = (value) => {
    if (!value || seen.has(value)) return "";
    if (typeof value === "string") {
      const match = value.match(/\bsk-syd-[A-Za-z0-9_\-]+/);
      return match ? match[0] : "";
    }
    if (typeof value !== "object") return "";
    seen.add(value);
    if (Array.isArray(value)) {
      for (const item of value) {
        const found = walk(item);
        if (found) return found;
      }
      return "";
    }
    for (const key of ["key", "api_key", "apiKey", "token", "secret", "plaintext"]) {
      const found = walk(value[key]);
      if (found) return found;
    }
    for (const child of Object.values(value)) {
      const found = walk(child);
      if (found) return found;
    }
    return "";
  };
  return walk(payload);
}
