// Shared classification for SYDEAR Gateway credit-exhaustion errors (HTTP 402,
// HTTP 429 debt/credit cap, or insufficient_credits). Used by the browser
// provider, the Core chat proxy, the Core browser client, and the agent loop.
// Browser-safe (no Node built-ins).

export const INSUFFICIENT_CREDITS = "insufficient_credits";
export const CREDIT_TOPUP_URL = "https://sydear.space/console/";
export const CREDIT_TOPUP_LABEL = "เติมเครดิตที่ SYDEAR Console";
export const CREDIT_TOPUP_BUTTON_LABEL = "ไปที่หน้าเติมเครดิต";
export const CREDIT_RESERVATION_MESSAGE =
  "เครดิตคงเหลือไม่เพียงพอสำหรับสำรองการใช้งานของโมเดลนี้ กรุณาเติมเครดิตที่ SYDEAR Console หรือเลือกโมเดลที่ประหยัดกว่า";
export const CREDIT_GENERAL_MESSAGE =
  "เครดิตคงเหลือไม่เพียงพอสำหรับการใช้งาน กรุณาเติมเครดิตที่ SYDEAR Console";
export const CREDIT_DEBT_CAP_MESSAGE =
  "เครดิตคงเหลือไม่เพียงพอ (ถึงเพดานใช้งานแล้ว)";

/** Flatten an upstream error body (object or string) into searchable text. */
export function errorBodyText(body) {
  if (body == null) return "";
  if (typeof body === "string") return body;
  if (typeof body !== "object") return String(body);
  const parts = [];
  const err = body.error;
  if (typeof err === "string") parts.push(err);
  else if (err && typeof err === "object") {
    for (const k of ["code", "type", "message"]) if (typeof err[k] === "string") parts.push(err[k]);
  }
  for (const k of ["code", "type", "message", "detail"]) if (typeof body[k] === "string") parts.push(body[k]);
  return parts.join(" ");
}

function isReservation(text) {
  return /balance below estimated|estimated spu|reserv/i.test(text);
}

const CREDIT_OR_DEBT_RE =
  /insufficient[_ -]?credits|debt|credit|balance|spu|quota[_ -]?exceeded|เครดิต|ยอดคงเหลือ|เพดานหนี้/i;
const RATE_LIMIT_RE =
  /rate[_ -]?limit|too[_ -]?many[_ -]?requests|per[_ -]?minute|rpm|tpm|retry[_ -]?after/i;

/**
 * Classify credit/debt exhaustion errors (HTTP 402 OR HTTP 429 debt/credit cap).
 * Distinct from HTTP 429 rate-limit errors which return null here.
 * @returns {{code:string, kind:string, message:string, reservation:boolean, debtCap:boolean}|null}
 */
export function classifyCreditError(status, detail) {
  const codeNum = Number(status);
  const text = typeof detail === "object" && detail !== null ? errorBodyText(detail) : String(detail || "");
  const explicitInsufficient = /insufficient[_ -]?credits/i.test(text);
  const reservation = isReservation(text);

  if (codeNum === 402 || explicitInsufficient) {
    const debtCap = codeNum === 429;
    return {
      code: INSUFFICIENT_CREDITS,
      kind: debtCap ? INSUFFICIENT_CREDITS : "quota",
      message: reservation
        ? CREDIT_RESERVATION_MESSAGE
        : (debtCap ? CREDIT_DEBT_CAP_MESSAGE : CREDIT_GENERAL_MESSAGE),
      reservation,
      debtCap,
    };
  }

  if (codeNum === 429 && CREDIT_OR_DEBT_RE.test(text) && !RATE_LIMIT_RE.test(text)) {
    return {
      code: INSUFFICIENT_CREDITS,
      kind: INSUFFICIENT_CREDITS,
      message: CREDIT_DEBT_CAP_MESSAGE,
      reservation: false,
      debtCap: true,
    };
  }

  return null;
}

/** True when an already-localized message is one of the credit messages. */
export function isCreditMessage(message) {
  const text = String(message || "");
  return text.includes(CREDIT_RESERVATION_MESSAGE) ||
    text.includes(CREDIT_GENERAL_MESSAGE) ||
    text.includes(CREDIT_DEBT_CAP_MESSAGE) ||
    /insufficient[_ -]?credits/i.test(text);
}

/** True when an Error object represents credit/debt exhaustion (402 or 429 debt cap). */
export function isCreditError(err) {
  if (!err) return false;
  return err.kind === INSUFFICIENT_CREDITS ||
    err.code === INSUFFICIENT_CREDITS ||
    isCreditMessage(err.message);
}
