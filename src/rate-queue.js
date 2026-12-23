// Browser-safe abort-aware Rate-Limit Queue & Pacer for SYDEAR Gateway (20 req/min).
// ONLY waits and retries on HTTP 429 rate-limit responses (err.kind === "rate_limit").
// NEVER retries generic 5xx, 4xx, network, timeout, or insufficient_credits errors!

export const DEFAULT_MAX_PER_MINUTE = 20;
export const DEFAULT_MAX_RATE_LIMIT_WAITS = 3;
export const DEFAULT_BASE_BACKOFF_MS = 3_000;
export const MIN_WAIT_MS = 1_000;
export const MAX_WAIT_MS = 35_000;

export function parseRetryAfterMs(headerValue, fallbackMs = DEFAULT_BASE_BACKOFF_MS, nowMs = Date.now()) {
  if (headerValue != null && headerValue !== "") {
    const str = String(headerValue).trim();
    if (/^\d+(?:\.\d+)?$/.test(str)) {
      const ms = Math.ceil(Number(str) * 1000);
      return Math.max(MIN_WAIT_MS, Math.min(MAX_WAIT_MS, ms));
    }
    const parsedDate = Date.parse(str);
    if (Number.isFinite(parsedDate)) {
      const delta = parsedDate - nowMs;
      return Math.max(MIN_WAIT_MS, Math.min(MAX_WAIT_MS, delta));
    }
  }
  return Math.max(MIN_WAIT_MS, Math.min(MAX_WAIT_MS, Number(fallbackMs) || DEFAULT_BASE_BACKOFF_MS));
}

export function abortableSleep(ms, signal) {
  if (signal?.aborted) {
    return Promise.reject(signal.reason || Object.assign(new Error("ยกเลิกคำขอแล้ว"), { name: "AbortError", kind: "cancelled" }));
  }
  const wait = Math.max(0, Number(ms) || 0);
  if (wait === 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason || Object.assign(new Error("ยกเลิกคำขอแล้ว"), { name: "AbortError", kind: "cancelled" }));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener?.("abort", onAbort);
      resolve();
    }, wait);
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

export function rateLimitStatusText(waitMs) {
  const secs = Math.max(1, Math.ceil((Number(waitMs) || 1000) / 1000));
  return `ชนเพดานความเร็ว กำลังรอคิว ${secs} วินาทีแล้วส่งต่อ…`;
}

export function createRateQueue({
  maxPerMinute = DEFAULT_MAX_PER_MINUTE,
  maxRateLimitWaits = DEFAULT_MAX_RATE_LIMIT_WAITS,
  baseBackoffMs = DEFAULT_BASE_BACKOFF_MS,
  sleepImpl = abortableSleep,
  nowImpl = () => Date.now(),
} = {}) {
  const timestamps = [];

  function pruneOld(now) {
    const cutoff = now - 60_000;
    while (timestamps.length && timestamps[0] <= cutoff) timestamps.shift();
  }

  async function paceWindow(signal, onStatus) {
    if (!maxPerMinute || maxPerMinute <= 0) return;
    const now = nowImpl();
    pruneOld(now);
    if (timestamps.length >= maxPerMinute) {
      const oldest = timestamps[0];
      const waitMs = Math.max(MIN_WAIT_MS, Math.min(MAX_WAIT_MS, (oldest + 60_000) - now + 100));
      onStatus?.({
        phase: "rate_limit",
        waitMs,
        waitSeconds: Math.max(1, Math.ceil(waitMs / 1000)),
        text: rateLimitStatusText(waitMs),
      });
      await sleepImpl(waitMs, signal);
      pruneOld(nowImpl());
    }
    timestamps.push(nowImpl());
  }

  async function run(fn, { signal, onStatus } = {}) {
    let waits = 0;
    for (;;) {
      if (signal?.aborted) {
        throw signal.reason || Object.assign(new Error("ยกเลิกคำขอแล้ว"), { name: "AbortError", kind: "cancelled" });
      }
      await paceWindow(signal, onStatus);
      try {
        return await fn();
      } catch (err) {
        if (signal?.aborted) throw err;
        // ONLY queue/wait on HTTP 429 rate-limit errors (never insufficient_credits, 5xx, 4xx, network).
        if (err?.kind !== "rate_limit" || err?.code === "insufficient_credits") throw err;
        if (waits >= maxRateLimitWaits) throw err;
        waits++;
        const expBackoff = baseBackoffMs * Math.pow(2, waits - 1);
        const waitMs = Number.isFinite(err.retryAfterMs) && err.retryAfterMs > 0
          ? Math.max(MIN_WAIT_MS, Math.min(MAX_WAIT_MS, err.retryAfterMs))
          : Math.max(MIN_WAIT_MS, Math.min(MAX_WAIT_MS, expBackoff));
        onStatus?.({
          phase: "rate_limit",
          attempt: waits,
          maxAttempts: maxRateLimitWaits,
          waitMs,
          waitSeconds: Math.max(1, Math.ceil(waitMs / 1000)),
          text: rateLimitStatusText(waitMs),
        });
        await sleepImpl(waitMs, signal);
      }
    }
  }

  return {
    run,
    pendingWindowCount() {
      pruneOld(nowImpl());
      return timestamps.length;
    },
    reset() {
      timestamps.length = 0;
    },
  };
}
