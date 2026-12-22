// Unified timeout policy for Web UI and Telegram (Stage 3.1).
// AbortSignal.timeout() is unref'd on some Node 22 builds, so a hanging
// mock fetch can exit the process before the timer fires. Use ref'd timers.

export const DEFAULT_LLM_TIMEOUT_MS = 90_000;
export const DEFAULT_TOOL_TIMEOUT_MS = 180_000;
export const DEFAULT_TURN_TIMEOUT_MS = 600_000;

const BOUNDS = {
  llm: { min: 1_000, max: 300_000, fallback: DEFAULT_LLM_TIMEOUT_MS },
  tool: { min: 1_000, max: 600_000, fallback: DEFAULT_TOOL_TIMEOUT_MS },
  turn: { min: 5_000, max: 1_800_000, fallback: DEFAULT_TURN_TIMEOUT_MS },
};

export function boundTimeout(value, kind) {
  const spec = BOUNDS[kind];
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return spec.fallback;
  return Math.min(spec.max, Math.max(spec.min, Math.floor(n)));
}

export function readTimeouts(env = {}) {
  return {
    llmMs: boundTimeout(env.SYDEAR_LLM_TIMEOUT_MS, "llm"),
    toolMs: boundTimeout(env.SYDEAR_TOOL_TIMEOUT_MS, "tool"),
    turnMs: boundTimeout(env.SYDEAR_TURN_TIMEOUT_MS, "turn"),
  };
}

export function envTimeouts() {
  try {
    if (typeof process !== "undefined" && process.env) return readTimeouts(process.env);
  } catch { /* browser */ }
  return readTimeouts({});
}

export function createTimeoutSignal(ms, message = "หมดเวลารอ") {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    const err = new Error(message);
    err.name = "TimeoutError";
    err.kind = "timeout";
    controller.abort(err);
  }, ms);
  const clear = () => clearTimeout(timer);
  controller.signal.addEventListener("abort", clear, { once: true });
  return { signal: controller.signal, clear };
}

export function anySignal(signals) {
  const list = signals.filter(Boolean);
  if (!list.length) return undefined;
  if (list.length === 1) return list[0];
  return AbortSignal.any(list);
}

export function isTimeoutError(err) {
  return err?.kind === "timeout" || err?.name === "TimeoutError" ||
    /หมดเวลา|ตอบช้าเกินกำหนด|ใช้เวลานานเกินกำหนด/.test(String(err?.message || ""));
}
