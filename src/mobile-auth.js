// Mobile OAuth-style helpers for the native Android app.
// Browser-safe hashing is not required; this module runs on the Core Server.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

export const MOBILE_CLIENT_ID = "sydear-android";
export const MOBILE_REDIRECT_URI = "sydearagent://auth/callback";
export const MOBILE_CODE_TTL_MS = 5 * 60 * 1000;
export const MOBILE_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const MOBILE_TOKEN_PREFIX = "syd_mob_";

const PKCE_VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;
const STATE_RE = /^[A-Za-z0-9._~-]{8,128}$/;
const CHALLENGE_RE = /^[A-Za-z0-9_-]{43,128}$/;

export function sha256Base64Url(value) {
  return createHash("sha256").update(String(value), "utf8").digest("base64url");
}

export function hashSecret(value) {
  return createHash("sha256").update(String(value), "utf8").digest("hex");
}

export function randomUrlToken(bytes = 32) {
  return randomBytes(bytes).toString("base64url");
}

export function newMobileAccessToken() {
  return MOBILE_TOKEN_PREFIX + randomBytes(32).toString("base64url");
}

export function isAllowedRedirectUri(uri) {
  return String(uri || "") === MOBILE_REDIRECT_URI;
}

export function isValidPkceVerifier(value) {
  return PKCE_VERIFIER_RE.test(String(value || ""));
}

export function isValidPkceChallenge(value) {
  return CHALLENGE_RE.test(String(value || ""));
}

export function isValidState(value) {
  return STATE_RE.test(String(value || ""));
}

export function pkceChallengeS256(verifier) {
  return sha256Base64Url(verifier);
}

export function pkceMatches(verifier, challenge) {
  if (!isValidPkceVerifier(verifier) || !isValidPkceChallenge(challenge)) return false;
  const computed = pkceChallengeS256(verifier);
  const a = Buffer.from(computed);
  const b = Buffer.from(String(challenge));
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function parseBearerToken(header) {
  const raw = String(header || "");
  const match = /^Bearer\s+(\S+)$/i.exec(raw.trim());
  if (!match) return "";
  const token = match[1];
  if (!token.startsWith(MOBILE_TOKEN_PREFIX)) return "";
  if (token.length < MOBILE_TOKEN_PREFIX.length + 20) return "";
  return token;
}

export function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, ch => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[ch]));
}

export function mobileAuthorizePage({
  loginUrl,
  consoleUrl,
  authenticated,
  displayName,
  query,
  error = "",
} = {}) {
  const q = query || {};
  const hidden = ["client_id", "redirect_uri", "state", "code_challenge", "code_challenge_method", "response_type"]
    .map(key => `<input type="hidden" name="${key}" value="${escapeHtml(q[key] || "")}">`)
    .join("");
  const who = escapeHtml(displayName || "สมาชิก SYDEAR");
  const err = error ? `<p class="err">${escapeHtml(error)}</p>` : "";
  const body = authenticated
    ? `<p>แอป SYDEAR Agent บน Android ขอเข้าถึงบัญชีของท่านในนาม <strong>${who}</strong></p>
       <p class="muted">ระบบจะออกโทเคนสำหรับอุปกรณ์นี้โดยเฉพาะ ท่านเพิกถอนได้ทุกเมื่อด้วยการออกจากระบบในแอป</p>
       <form method="post" action="/mobile/authorize">
         ${hidden}
         <button type="submit" name="decision" value="allow">อนุญาตและกลับไปที่แอป</button>
         <button type="submit" name="decision" value="deny" class="ghost">ปฏิเสธ</button>
       </form>`
    : `<p>กรุณาเข้าสู่ระบบด้วยบัญชี SYDEAR ก่อนอนุญาตให้แอป Android เชื่อมต่อ</p>
       <p><a class="cta" href="${escapeHtml(loginUrl)}">เข้าสู่ระบบด้วย SYDEAR</a></p>
       <p class="muted">หลังเข้าสู่ระบบแล้ว ให้กลับมาที่หน้านี้ แล้วกดตรวจสอบอีกครั้ง</p>
       <p><a href="${escapeHtml(q.continueUrl || "/mobile/authorize")}">ตรวจสอบการเข้าสู่ระบบอีกครั้ง</a></p>
       <p class="muted">ยังไม่มีบัญชี SYDEAR? <a href="${escapeHtml(consoleUrl)}">สมัครสมาชิกหรือเข้าสู่ระบบที่ SYDEAR Console</a></p>`;

  return `<!doctype html>
<html lang="th">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>อนุญาตแอป SYDEAR Agent</title>
<style>
  body{margin:0;min-height:100vh;display:grid;place-items:center;font-family:system-ui,-apple-system,"Noto Sans Thai",sans-serif;background:#0D1117;color:#E6EDF3;padding:24px}
  .card{max-width:440px;width:100%;background:#161B22;border:1px solid #30363D;border-radius:20px;padding:28px}
  h1{margin:0 0 12px;font-size:22px}
  p{line-height:1.6;color:#C9D1D9}
  .muted{color:#8B949E;font-size:14px}
  .err{color:#FF7B72}
  a{color:#A78BFA}
  .cta,button{display:inline-block;margin:8px 8px 0 0;padding:10px 16px;border:0;border-radius:12px;background:#7C3AED;color:#fff;font-weight:600;text-decoration:none;cursor:pointer}
  button.ghost{background:#21262D;color:#E6EDF3}
</style>
</head>
<body>
  <div class="card">
    <h1>อนุญาตแอป SYDEAR Agent</h1>
    ${err}
    ${body}
  </div>
</body>
</html>`;
}
