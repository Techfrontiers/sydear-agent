// Shared classification of SYDEAR Gateway credit errors (HTTP 402 /
// insufficient_credits). Used by the browser provider, the Core chat proxy,
// the internal chat client (routines, background jobs, Telegram) and the UI.
// Messages are fixed formal Thai copy and never include upstream detail,
// so no key or account data can leak through them.

export const INSUFFICIENT_CREDITS = "insufficient_credits";
export const CREDIT_TOPUP_URL = "https://sydear.space/console/";
export const CREDIT_TOPUP_LABEL = "เติมเครดิตที่ SYDEAR Console";
export const CREDIT_RESERVATION_MESSAGE =
  "เครดิตคงเหลือไม่เพียงพอสำหรับยอดกันไว้ล่วงหน้าของคำขอนี้ กรุณาเติมเครดิตหรือสลับไปใช้โมเดลที่ประหยัดกว่า";
export const CREDIT_GENERAL_MESSAGE =
  "เครดิตคงเหลือไม่เพียงพอสำหรับการใช้งาน กรุณาเติมเครดิตที่ SYDEAR Console";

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

/**
 * @returns {{code:string, message:string, reservation:boolean}|null}
 */
export function classifyCreditError(status, detail) {
  const text = typeof detail === "object" && detail !== null ? errorBodyText(detail) : String(detail || "");
  const flagged = /insufficient[_ -]?credits/i.test(text);
  if (Number(status) !== 402 && !flagged) return null;
  const reservation = isReservation(text);
  return {
    code: INSUFFICIENT_CREDITS,
    message: reservation ? CREDIT_RESERVATION_MESSAGE : CREDIT_GENERAL_MESSAGE,
    reservation,
  };
}

/** True when an already-localized message is one of the credit messages. */
export function isCreditMessage(message) {
  const text = String(message || "");
  return text.includes(CREDIT_RESERVATION_MESSAGE) || text.includes(CREDIT_GENERAL_MESSAGE) ||
    /insufficient[_ -]?credits/i.test(text);
}
