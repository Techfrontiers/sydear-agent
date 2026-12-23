// Background Tasks (multitasking) for SYDEAR Agent Core Server.
// Non-blocking per-user job runner: each running job owns an AbortController so
// it can be cancelled cleanly. At most MAX_ACTIVE_JOBS jobs per user run at once.

import { redactSecrets } from "./secrets.js";

export const MAX_JOBS_PER_USER = 30;
export const MAX_ACTIVE_JOBS = 3;
export const JOB_STATUSES = ["queued", "running", "done", "error", "canceled"];
export const ACTIVE_JOB_STATUSES = ["queued", "running"];
export const JOB_TITLE_MAX_CHARS = 120;
export const JOB_PROMPT_MAX_CHARS = 8000;
export const JOB_RESULT_MAX_CHARS = 60000;
export const JOB_ERROR_MAX_CHARS = 1000;
export const DEFAULT_JOB_TIMEOUT_MS = 10 * 60_000;

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

export function isActiveJobStatus(status) {
  return ACTIVE_JOB_STATUSES.includes(status);
}

export function jobSessionId(jobId) {
  return "job-" + String(jobId);
}

export const JOB_STATUS_LABELS = {
  queued: "รอคิว",
  running: "กำลังทำงาน",
  done: "เสร็จแล้ว",
  error: "ผิดพลาด",
  canceled: "ยกเลิกแล้ว",
};

// Validate + normalize user input for a new job. Title falls back to the
// first words of the prompt so the list is never blank.
export function normalizeJobInput(input = {}) {
  const prompt = String(input?.prompt ?? "").replace(/\r\n/g, "\n").trim();
  if (!prompt) throw httpError(400, "กรุณาระบุคำสั่งที่ต้องการให้ทำเบื้องหลัง");
  if (prompt.length > JOB_PROMPT_MAX_CHARS) {
    throw httpError(400, `คำสั่งยาวเกิน ${JOB_PROMPT_MAX_CHARS} ตัวอักษร`);
  }
  let title = String(input?.title ?? "").replace(/\s+/g, " ").trim();
  if (!title) title = prompt.replace(/\s+/g, " ").slice(0, 40);
  if (title.length > JOB_TITLE_MAX_CHARS) {
    throw httpError(400, `ชื่องานยาวเกิน ${JOB_TITLE_MAX_CHARS} ตัวอักษร`);
  }
  return { title, prompt };
}

/**
 * Background job runner. `runPrompt` is injectable so tests never spend LLM credits:
 *   runPrompt({ userId, job, settings, memories, signal }) -> { text } | string
 */
export function createJobRunner({
  store,
  runPrompt,
  onNotification = null,
  now = () => Date.now(),
  timeoutMs = DEFAULT_JOB_TIMEOUT_MS,
  log = console,
} = {}) {
  if (!store) throw new Error("createJobRunner requires store");
  if (typeof runPrompt !== "function") throw new Error("createJobRunner requires runPrompt");
  const controllers = new Map(); // "uid:id" -> { controller, promise }
  let stopped = false;

  const keyOf = (uid, id) => uid + ":" + id;


  function notifyJob(uid, job, { isError, bodyText, finishedAt }) {
    if (typeof store.createNotification !== "function") return;
    try {
      const title = (isError ? "งานเบื้องหลังล้มเหลว: " : "งานเบื้องหลังเสร็จสิ้น: ") + String(job?.title || "");
      const body = String(bodyText || "").replace(/\s+/g, " ").trim().slice(0, 220);
      const notif = store.createNotification(uid, {
        category: "job",
        title,
        body,
        refId: job?.id || null,
        createdAt: finishedAt,
      });
      onNotification?.(uid, notif);
    } catch (err) {
      log.error?.("job notification error: " + (err?.message || err));
    }
  }

  async function execute(uid, job, controller) {
    // Yield once so POST /api/jobs can answer 202 before any work starts.
    await Promise.resolve();
    if (stopped || controller.signal.aborted) return;
    const startedAt = now();
    if (!store.markJobRunning(uid, job.id, startedAt)) return; // canceled while queued
    let timedOut = false;
    let extras = [];
    let lastCheckpoint = null;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, Math.max(50, Number(timeoutMs) || DEFAULT_JOB_TIMEOUT_MS));
    timer.unref?.();
    try {
      const settings = store.getPrivate(uid);
      extras = [settings.sydearApiKey, settings.instaboxApiKey, settings.telegramBotToken].filter(Boolean);
      const memories = store.listMemories(uid).filter(m => m.enabled);
      // Race against abort so a runner that ignores the signal can't hang the job.
      const abortedPromise = new Promise((_, reject) => {
        controller.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
      abortedPromise.catch(() => {});
      const res = await Promise.race([
        Promise.resolve(runPrompt({
          userId: uid, job, settings, memories, signal: controller.signal,
          onCheckpoint: cp => { lastCheckpoint = cp; },
        })),
        abortedPromise,
      ]);
      if (controller.signal.aborted && !timedOut) return;
      if (timedOut) throw new Error("งานเบื้องหลังใช้เวลานานเกินกำหนด จึงถูกหยุดอัตโนมัติ");
      let text = String(res?.text ?? res ?? "").trim();
      if (!text) text = "(ไม่มีข้อความตอบกลับ)";
      if (text.length > JOB_RESULT_MAX_CHARS) text = text.slice(0, JOB_RESULT_MAX_CHARS) + "\n…(ตัดข้อความส่วนที่เกิน)";
      const finishedAt = now();
      const finished = store.finishJob(uid, job.id, {
        status: "done", resultText: text, sessionId: jobSessionId(job.id), finishedAt,
      });
      if (!finished) return; // canceled in the meantime: never overwrite
      const sessionId = jobSessionId(job.id);
      const existing = store.getSession(uid, sessionId);
      const prev = Array.isArray(existing?.messages) ? existing.messages : [];
      store.upsertSession(uid, sessionId, {
        title: `งานเบื้องหลัง: ${job.title}`.slice(0, 120),
        messages: [
          ...prev,
          { role: "user", content: `[งานเบื้องหลัง] ${job.prompt}`, ts: startedAt },
          { role: "assistant", content: text, ts: finishedAt },
        ].slice(-100),
        createdAt: existing?.createdAt || startedAt,
        updatedAt: finishedAt,
      });
      notifyJob(uid, job, { isError: false, bodyText: text, finishedAt });
    } catch (err) {
      if (controller.signal.aborted && !timedOut) return; // user cancel / shutdown
      if (stopped) return;
      try {
        const finishedAt = now();
        const errMsg = redactSecrets(err?.message || "งานเบื้องหลังทำงานผิดพลาด", extras).slice(0, JOB_ERROR_MAX_CHARS);
        const cp = err?.checkpoint || lastCheckpoint;
        const partialText = cp
          ? `[บันทึกความคืบหน้าไว้แล้ว: ทำไปแล้ว ${cp.rounds || 0} รอบ, ใช้ ${cp.usage?.totalTokens || 0} tokens]`
          : "";
        const failed = store.finishJob(uid, job.id, {
          status: "error",
          ...(partialText ? { resultText: partialText } : {}),
          errorText: errMsg,
          finishedAt,
        });
        if (failed) notifyJob(uid, job, { isError: true, bodyText: errMsg, finishedAt });
      } catch (storeErr) {
        log.error?.("job finish error: " + (storeErr?.message || storeErr));
      }
    } finally {
      clearTimeout(timer);
    }
  }

  function start(userId, input) {
    if (stopped) throw httpError(503, "เซิร์ฟเวอร์กำลังปิดตัว");
    const uid = String(userId);
    const { title, prompt } = normalizeJobInput(input);
    const job = store.createJob(uid, { title, prompt, sessionId: null }, { now: now() });
    const controller = new AbortController();
    const key = keyOf(uid, job.id);
    const promise = execute(uid, job, controller)
      .catch(err => log.error?.("job runner error: " + (err?.message || err)))
      .finally(() => controllers.delete(key));
    controllers.set(key, { controller, promise });
    return job;
  }

  function cancel(userId, jobId) {
    const uid = String(userId);
    const job = store.getJob(uid, String(jobId));
    if (!job) throw httpError(404, "ไม่พบงานเบื้องหลัง");
    if (!isActiveJobStatus(job.status)) {
      throw httpError(409, "งานนี้สิ้นสุดแล้ว ไม่สามารถยกเลิกได้");
    }
    store.finishJob(uid, job.id, { status: "canceled", finishedAt: now() });
    controllers.get(keyOf(uid, job.id))?.controller.abort();
    return store.getJob(uid, job.id);
  }

  function isRunning(userId, jobId) {
    return controllers.has(keyOf(String(userId), String(jobId)));
  }

  async function whenIdle() {
    while (controllers.size) {
      await Promise.allSettled([...controllers.values()].map(c => c.promise));
    }
  }

  async function shutdown() {
    stopped = true;
    for (const { controller } of controllers.values()) controller.abort();
    await whenIdle();
  }

  return { start, cancel, isRunning, whenIdle, shutdown };
}
