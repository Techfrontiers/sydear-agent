// Scheduled Routines engine & background runner for SYDEAR Agent Core Server.
// Pure schedule math (interval, daily, weekly, 5-field cron) + multi-tenant runner.

export const MAX_ROUTINES_PER_USER = 30;
export const MAX_ROUTINE_RUNS = 20;
export const DEFAULT_ROUTINE_TIMEZONE = "Asia/Bangkok";
export const SCHEDULE_TYPES = ["interval", "daily", "weekly", "cron"];
export const DELIVER_TARGETS = ["chat", "telegram", "both"];

const MIN_INTERVAL_MINUTES = 5;
const MAX_INTERVAL_MINUTES = 30 * 24 * 60; // 30 days

const WEEKDAY_MAP = {
  sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6,
};
const MONTH_MAP = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};
const THAI_DAYS = ["อาทิตย์", "จันทร์", "อังคาร", "พุธ", "พฤหัสบดี", "ศุกร์", "เสาร์"];

const formatterCache = new Map();

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

export function validateTimezone(timezone = DEFAULT_ROUTINE_TIMEZONE) {
  const tz = String(timezone || DEFAULT_ROUTINE_TIMEZONE).trim() || DEFAULT_ROUTINE_TIMEZONE;
  if (tz.length > 80) throw httpError(400, "เขตเวลาไม่ถูกต้อง");
  try {
    getFormatter(tz);
  } catch {
    throw httpError(400, "เขตเวลาไม่ถูกต้อง");
  }
  return tz;
}

function getFormatter(timezone) {
  let fmt = formatterCache.get(timezone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      weekday: "short",
      hourCycle: "h23",
    });
    formatterCache.set(timezone, fmt);
  }
  return fmt;
}

export function getZonedParts(ms, timezone = DEFAULT_ROUTINE_TIMEZONE) {
  const fmt = getFormatter(timezone);
  const parts = fmt.formatToParts(new Date(ms));
  let year = 0, month = 0, day = 0, hour = 0, minute = 0, weekday = "";
  for (const p of parts) {
    if (p.type === "year") year = Number(p.value);
    else if (p.type === "month") month = Number(p.value);
    else if (p.type === "day") day = Number(p.value);
    else if (p.type === "hour") hour = Number(p.value) % 24;
    else if (p.type === "minute") minute = Number(p.value);
    else if (p.type === "weekday") weekday = p.value.toLowerCase().slice(0, 3);
  }
  return { year, month, day, hour, minute, dow: WEEKDAY_MAP[weekday] ?? 0 };
}

function zonedToEpoch(year, month, day, hour, minute, timezone) {
  let guess = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  const desiredAsUtc = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  for (let i = 0; i < 3; i++) {
    const p = getZonedParts(guess, timezone);
    const renderedAsUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, 0, 0);
    const diff = desiredAsUtc - renderedAsUtc;
    if (diff === 0) break;
    guess += diff;
  }
  return guess;
}

export function parseIntervalMinutes(value) {
  const text = String(value || "").trim().toLowerCase();
  const m = text.match(/^(\d+)\s*(m|min|mins|h|hr|hrs|d|day|days)$/);
  if (!m) {
    throw httpError(400, "รูปแบบช่วงเวลาไม่ถูกต้อง กรุณาระบุเช่น 15m, 1h หรือ 6h");
  }
  const n = Number(m[1]);
  const unit = m[2];
  let minutes = n;
  if (unit.startsWith("h")) minutes = n * 60;
  else if (unit.startsWith("d")) minutes = n * 1440;
  if (!Number.isFinite(minutes) || minutes < MIN_INTERVAL_MINUTES) {
    throw httpError(400, "ช่วงเวลาต้องไม่น้อยกว่า 5 นาที");
  }
  if (minutes > MAX_INTERVAL_MINUTES) {
    throw httpError(400, "ช่วงเวลาต้องไม่เกิน 30 วัน");
  }
  return minutes;
}

export function parseTimeHHMM(value) {
  const text = String(value || "").trim();
  const m = text.match(/^([01]?\d|2[0-3]):([0-5]\d)$/);
  if (!m) {
    throw httpError(400, "รูปแบบเวลาไม่ถูกต้อง กรุณาระบุเป็น HH:MM เช่น 09:00");
  }
  return { hour: Number(m[1]), minute: Number(m[2]) };
}

export function parseWeeklySpec(value) {
  const text = String(value || "").trim();
  const atIdx = text.indexOf("@");
  if (atIdx <= 0 || atIdx === text.length - 1) {
    throw httpError(400, "รูปแบบรายสัปดาห์ไม่ถูกต้อง กรุณาระบุเช่น mon,wed,fri@09:00");
  }
  const daysRaw = text.slice(0, atIdx).split(",").map(s => s.trim().toLowerCase()).filter(Boolean);
  if (!daysRaw.length) {
    throw httpError(400, "กรุณาระบุวันในสัปดาห์อย่างน้อย 1 วัน");
  }
  const days = new Set();
  for (const token of daysRaw) {
    if (token in WEEKDAY_MAP) {
      days.add(WEEKDAY_MAP[token]);
    } else if (/^[0-7]$/.test(token)) {
      days.add(Number(token) === 7 ? 0 : Number(token));
    } else {
      throw httpError(400, "วันในสัปดาห์ไม่ถูกต้อง กรุณาใช้ mon,tue,wed,thu,fri,sat,sun หรือ 0-6");
    }
  }
  const time = parseTimeHHMM(text.slice(atIdx + 1));
  return { days, ...time };
}

function parseCronField(field, min, max, { nameMap = null, mapSevenToZero = false } = {}) {
  const raw = String(field || "").trim().toLowerCase();
  if (!raw) throw httpError(400, "รูปแบบ Cron ไม่ถูกต้อง");
  const isWildcard = raw === "*";
  const values = new Set();

  const resolveNum = (token) => {
    if (nameMap && token in nameMap) return nameMap[token];
    if (!/^\d+$/.test(token)) throw httpError(400, "รูปแบบ Cron ไม่ถูกต้อง");
    let n = Number(token);
    if (mapSevenToZero && n === 7) n = 0;
    if (n < min || n > max) throw httpError(400, "ค่าในรูปแบบ Cron อยู่นอกช่วงที่กำหนด");
    return n;
  };

  for (const part of raw.split(",")) {
    if (!part) throw httpError(400, "รูปแบบ Cron ไม่ถูกต้อง");
    const slashParts = part.split("/");
    if (slashParts.length > 2) throw httpError(400, "รูปแบบ Cron ไม่ถูกต้อง");
    const rangePart = slashParts[0];
    let step = 1;
    if (slashParts.length === 2) {
      if (!/^\d+$/.test(slashParts[1])) throw httpError(400, "ค่าช่วงขั้นใน Cron ไม่ถูกต้อง");
      step = Number(slashParts[1]);
      if (step < 1) throw httpError(400, "ค่าช่วงขั้นใน Cron ต้องมากกว่า 0");
    }
    if (rangePart === "*") {
      for (let v = min; v <= max; v += step) values.add(v);
    } else if (rangePart.includes("-")) {
      const [aStr, bStr] = rangePart.split("-");
      if (aStr === undefined || bStr === undefined || rangePart.split("-").length !== 2) {
        throw httpError(400, "ช่วงค่าใน Cron ไม่ถูกต้อง");
      }
      const start = resolveNum(aStr);
      const end = resolveNum(bStr);
      if (end < start) throw httpError(400, "ช่วงค่าใน Cron ไม่ถูกต้อง");
      for (let v = start; v <= end; v += step) values.add(v);
    } else {
      const start = resolveNum(rangePart);
      if (slashParts.length === 2) {
        for (let v = start; v <= max; v += step) values.add(v);
      } else {
        values.add(start);
      }
    }
  }
  if (!values.size) throw httpError(400, "รูปแบบ Cron ไม่ถูกต้อง");
  return { values, isWildcard };
}

export function parseCronSpec(value) {
  const parts = String(value || "").trim().split(/\s+/).filter(Boolean);
  if (parts.length !== 5) {
    throw httpError(400, "รูปแบบ Cron ต้องมี 5 ช่อง (นาที ชั่วโมง วัน เดือน วันในสัปดาห์)");
  }
  const minutes = parseCronField(parts[0], 0, 59);
  const hours = parseCronField(parts[1], 0, 23);
  const dom = parseCronField(parts[2], 1, 31);
  const months = parseCronField(parts[3], 1, 12, { nameMap: MONTH_MAP });
  const dow = parseCronField(parts[4], 0, 6, { nameMap: WEEKDAY_MAP, mapSevenToZero: true });
  return { minutes, hours, dom, months, dow };
}

function cronDayMatches(spec, day, dow) {
  if (spec.dom.isWildcard && spec.dow.isWildcard) return true;
  if (spec.dom.isWildcard) return spec.dow.values.has(dow);
  if (spec.dow.isWildcard) return spec.dom.values.has(day);
  return spec.dom.values.has(day) || spec.dow.values.has(dow);
}

/**
 * Compute the next run timestamp (ms epoch) strictly after `fromMs`.
 */
export function computeNextRunAt(
  { scheduleType, scheduleValue, timezone = DEFAULT_ROUTINE_TIMEZONE } = {},
  fromMs = Date.now(),
) {
  const baseMs = Number(fromMs);
  if (!Number.isFinite(baseMs)) throw httpError(400, "เวลาเริ่มต้นไม่ถูกต้อง");
  const tz = validateTimezone(timezone);
  const type = String(scheduleType || "").trim().toLowerCase();

  if (type === "interval") {
    const minutes = parseIntervalMinutes(scheduleValue);
    return Math.floor(baseMs) + minutes * 60_000;
  }

  if (type === "daily") {
    const { hour, minute } = parseTimeHHMM(scheduleValue);
    const startParts = getZonedParts(baseMs, tz);
    for (let offset = 0; offset <= 3; offset++) {
      const d = new Date(Date.UTC(startParts.year, startParts.month - 1, startParts.day + offset));
      const candidate = zonedToEpoch(
        d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), hour, minute, tz,
      );
      if (candidate > baseMs) return candidate;
    }
    throw httpError(400, "ไม่สามารถคำนวณเวลารันถัดไปได้");
  }

  if (type === "weekly") {
    const { days, hour, minute } = parseWeeklySpec(scheduleValue);
    const startParts = getZonedParts(baseMs, tz);
    for (let offset = 0; offset <= 10; offset++) {
      const d = new Date(Date.UTC(startParts.year, startParts.month - 1, startParts.day + offset));
      const candidate = zonedToEpoch(
        d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), hour, minute, tz,
      );
      if (candidate <= baseMs) continue;
      const p = getZonedParts(candidate, tz);
      if (days.has(p.dow)) return candidate;
    }
    throw httpError(400, "ไม่สามารถคำนวณเวลารันถัดไปได้");
  }

  if (type === "cron") {
    const spec = parseCronSpec(scheduleValue);
    let candidate = Math.floor(baseMs / 60_000) * 60_000 + 60_000;
    const maxMs = baseMs + 5 * 366 * 86_400_000;
    let guard = 0;
    while (candidate <= maxMs && guard++ < 250_000) {
      const p = getZonedParts(candidate, tz);
      if (!spec.months.values.has(p.month)) {
        const nextMonth = new Date(Date.UTC(p.year, p.month, 1));
        const jumped = zonedToEpoch(
          nextMonth.getUTCFullYear(), nextMonth.getUTCMonth() + 1, 1, 0, 0, tz,
        );
        candidate = jumped > candidate ? jumped : candidate + 86_400_000;
        continue;
      }
      if (!cronDayMatches(spec, p.day, p.dow)) {
        const nextDay = new Date(Date.UTC(p.year, p.month - 1, p.day + 1));
        const jumped = zonedToEpoch(
          nextDay.getUTCFullYear(), nextDay.getUTCMonth() + 1, nextDay.getUTCDate(), 0, 0, tz,
        );
        candidate = jumped > candidate ? jumped : candidate + 3_600_000;
        continue;
      }
      if (!spec.hours.values.has(p.hour)) {
        candidate += (60 - p.minute) * 60_000;
        continue;
      }
      if (!spec.minutes.values.has(p.minute)) {
        candidate += 60_000;
        continue;
      }
      return candidate;
    }
    throw httpError(400, "ไม่พบเวลาที่ตรงกับรูปแบบ Cron นี้");
  }

  throw httpError(400, "รูปแบบตารางเวลาไม่ถูกต้อง");
}

export function formatScheduleThai({ scheduleType, scheduleValue } = {}) {
  const type = String(scheduleType || "").toLowerCase();
  const val = String(scheduleValue || "").trim();
  try {
    if (type === "interval") {
      const mins = parseIntervalMinutes(val);
      if (mins % 1440 === 0) return `ทุก ${mins / 1440} วัน`;
      if (mins % 60 === 0) return `ทุก ${mins / 60} ชั่วโมง`;
      return `ทุก ${mins} นาที`;
    }
    if (type === "daily") {
      const { hour, minute } = parseTimeHHMM(val);
      const hh = String(hour).padStart(2, "0");
      const mm = String(minute).padStart(2, "0");
      return `ทุกวัน เวลา ${hh}:${mm} น.`;
    }
    if (type === "weekly") {
      const { days, hour, minute } = parseWeeklySpec(val);
      const ordered = [1, 2, 3, 4, 5, 6, 0].filter(d => days.has(d));
      const dayText = ordered.map(d => THAI_DAYS[d]).join(", ");
      const hh = String(hour).padStart(2, "0");
      const mm = String(minute).padStart(2, "0");
      return `ทุกวัน${dayText} เวลา ${hh}:${mm} น.`;
    }
    if (type === "cron") {
      return `Cron: ${val}`;
    }
  } catch { /* fallback below */ }
  return val || "-";
}

/**
 * Background scheduler and manual executor for per-user routines.
 */
export function createRoutineScheduler({
  store,
  runPrompt,
  deliverTelegram,
  onNotification = null,
  now = () => Date.now(),
  intervalMs = 30_000,
  log = console,
} = {}) {
  if (!store) throw new Error("createRoutineScheduler requires store");
  const runningKeys = new Set();
  let timer = null;
  let stopped = false;


  function notifyRoutine(uid, routine, { status, outputText, errorText, finishedAt }) {
    if (typeof store.createNotification !== "function") return;
    try {
      const isErr = status === "error";
      const title = (isErr ? "งานตั้งเวลาล้มเหลว: " : "งานตั้งเวลาสำเร็จ: ") + String(routine?.name || "");
      const preview = String(isErr ? errorText : outputText).replace(/\s+/g, " ").trim().slice(0, 220);
      const notif = store.createNotification(uid, {
        category: "routine",
        title,
        body: preview,
        refId: routine?.id || null,
        createdAt: finishedAt,
      });
      onNotification?.(uid, notif);
    } catch (err) {
      log.error?.("routine notification error: " + (err?.message || err));
    }
  }

  async function executeRoutine(userId, routineId, { manual = false } = {}) {
    const uid = String(userId);
    const rid = String(routineId);
    const routine = store.getRoutine(uid, rid);
    if (!routine) throw httpError(404, "ไม่พบงานตั้งเวลา");

    const lockKey = `${uid}:${rid}`;
    if (runningKeys.has(lockKey)) {
      if (manual) throw httpError(409, "งานตั้งเวลานี้กำลังทำงานอยู่ กรุณารอสักครู่");
      return null;
    }

    runningKeys.add(lockKey);
    const startedAt = now();
    let status = "ok";
    let outputText = "";
    let deliveredChat = false;
    let deliveredTelegram = false;
    let errorText = "";

    try {
      store.markRoutineRunning(uid, rid, startedAt);
      const settings = store.getPrivate(uid);
      const memories = store.listMemories(uid).filter(m => m.enabled);

      const promptResult = await runPrompt({
        userId: uid,
        routine,
        settings,
        memories,
      });
      outputText = String(promptResult?.text ?? promptResult ?? "").trim();
      if (!outputText) outputText = "(ไม่มีข้อความตอบกลับ)";

      const finishedAt = now();

      // 1. Deliver to synced chat session
      if (routine.deliverTo === "chat" || routine.deliverTo === "both") {
        const sessionId = "routine-" + rid;
        const existing = store.getSession(uid, sessionId);
        const prevMessages = Array.isArray(existing?.messages) ? existing.messages : [];
        const nextMessages = [
          ...prevMessages,
          { role: "user", content: `[งานตั้งเวลา] ${routine.prompt}`, ts: startedAt },
          { role: "assistant", content: outputText, ts: finishedAt },
        ].slice(-100);
        store.upsertSession(uid, sessionId, {
          title: `งานตั้งเวลา: ${routine.name}`.slice(0, 120),
          messages: nextMessages,
          createdAt: existing?.createdAt || startedAt,
          updatedAt: finishedAt,
        });
        deliveredChat = true;
      }

      // 2. Deliver to Telegram bot (if requested)
      if (routine.deliverTo === "telegram" || routine.deliverTo === "both") {
        const tgText = `⏰ งานตั้งเวลา: ${routine.name}\n\n${outputText}`;
        try {
          const tgRes = deliverTelegram
            ? await deliverTelegram({ userId: uid, routine, settings, text: tgText })
            : { delivered: false, reason: "ยังไม่ได้เชื่อมต่อบอท Telegram" };
          if (tgRes?.delivered) {
            deliveredTelegram = true;
          } else {
            const reason = String(tgRes?.reason || "ไม่สามารถส่งข้อความไปยัง Telegram ได้");
            errorText = reason;
            if (routine.deliverTo === "telegram") status = "error";
          }
        } catch (err) {
          const reason = String(err?.message || "ไม่สามารถส่งข้อความไปยัง Telegram ได้");
          errorText = reason;
          if (routine.deliverTo === "telegram") status = "error";
        }
      }

      const latest = store.getRoutine(uid, rid) || routine;
      const nextRunAt = latest.enabled
        ? computeNextRunAt(latest, finishedAt)
        : null;

      const recorded = store.recordRoutineRun(uid, rid, {
        startedAt,
        finishedAt,
        status,
        outputText,
        deliveredChat,
        deliveredTelegram,
        errorText,
        nextRunAt,
      });
      notifyRoutine(uid, latest, { status, outputText, errorText, finishedAt });
      return recorded;
    } catch (err) {
      const finishedAt = now();
      status = "error";
      errorText = String(err?.message || "งานตั้งเวลาทำงานผิดพลาด");
      const latest = store.getRoutine(uid, rid) || routine;
      let nextRunAt = null;
      if (latest.enabled) {
        try { nextRunAt = computeNextRunAt(latest, finishedAt); }
        catch { nextRunAt = null; }
      }
      const recorded = store.recordRoutineRun(uid, rid, {
        startedAt,
        finishedAt,
        status,
        outputText,
        deliveredChat,
        deliveredTelegram,
        errorText,
        nextRunAt,
      });
      notifyRoutine(uid, latest, { status, outputText, errorText, finishedAt });
      return recorded;
    } finally {
      runningKeys.delete(lockKey);
    }
  }

  async function tick() {
    if (stopped) return [];
    const due = store.listDueRoutines(now());
    const results = [];
    for (const routine of due) {
      if (stopped) break;
      try {
        const res = await executeRoutine(routine.userId, routine.id, { manual: false });
        if (res) results.push(res);
      } catch (err) {
        log.error?.("routine tick error: " + (err?.message || err));
      }
    }
    return results;
  }

  function start() {
    if (timer || stopped) return;
    timer = setInterval(() => {
      tick().catch(err => log.error?.("routine scheduler error: " + (err?.message || err)));
    }, Math.max(100, Number(intervalMs) || 30_000));
    timer.unref?.();
  }

  function stop() {
    stopped = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  function isRunning(userId, routineId) {
    return runningKeys.has(`${userId}:${routineId}`);
  }

  return { executeRoutine, tick, start, stop, isRunning };
}
