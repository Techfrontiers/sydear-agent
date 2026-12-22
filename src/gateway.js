// SYDEAR Gateway client — OpenAI-compatible chat completions with SSE streaming.
// The user's API key is read from localStorage by the caller and only ever
// sent to the gateway. Never embed a real key in code.

export const GATEWAY_BASE = "https://sydear.space/v1";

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

/**
 * Stream a chat completion.
 * @param {object} opts
 * @param {string} opts.apiKey   user's SYDEAR Gateway key
 * @param {string} opts.model
 * @param {Array}  opts.messages OpenAI-style messages
 * @param {Array}  [opts.tools]  OpenAI function tool schemas (skills + MCP)
 * @param {(text:string)=>void} opts.onDelta  called with each text chunk
 * @param {AbortSignal} [opts.signal]
 * @returns {Promise<{content:string, toolCalls:Array, usage:object|null}>}
 */
export async function streamChat({ apiKey, model, messages, tools, onDelta, signal }) {
  const res = await fetch(`${GATEWAY_BASE}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      messages,
      stream: true,
      ...(tools && tools.length ? { tools } : {}),
    }),
    signal,
  });

  if (!res.ok) {
    let detail = "";
    try {
      const body = await res.json();
      detail = body?.error?.message || body?.message || "";
    } catch { /* non-JSON error body */ }
    throw new Error(
      res.status === 401
        ? "คีย์ไม่ถูกต้องหรือหมดอายุ ลองตรวจคีย์ในตั้งค่าอีกครั้ง"
        : res.status === 402 || res.status === 403
          ? "เครดิตไม่พอหรือคีย์ถูกจำกัด เติมเครดิตที่ sydear.space แล้วลองใหม่"
          : res.status === 429
            ? "เรียกถี่เกินเพดาน รอสักครู่แล้วลองใหม่"
            : `เกตเวย์ตอบกลับผิดพลาด (${res.status}) ${detail}`.trim()
    );
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let content = "";
  let usage = null;
  const toolCalls = new Map(); // index -> {id, name, arguments}

  let complete = false;
  stream: for (;;) {
    const { done, value } = await reader.read();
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
      const chunk = JSON.parse(data);
      if (chunk.error) throw new Error("Gateway stream error");
      const reason = chunk.choices?.[0]?.finish_reason;
      if (reason && !["stop", "tool_calls"].includes(reason)) throw new Error("คำตอบไม่สมบูรณ์");
      if (reason) complete = true;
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

  if (!complete) throw new Error("สตรีมขาดก่อนจบ");
  return { content, toolCalls: [...toolCalls.values()], usage };
}
