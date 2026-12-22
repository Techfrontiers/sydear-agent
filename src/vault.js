// Pure Encrypted Vault helpers (validation & safe masked hints).
// Browser-safe (no Node built-ins). Never include raw secrets/passwords in hints.

export const VAULT_KINDS = ["secret", "login", "contact", "note"];
export const MAX_VAULT_ITEMS_PER_USER = 100;
export const VAULT_LABEL_MAX_CHARS = 120;
export const VAULT_PAYLOAD_MAX_CHARS = 16000;

export const VAULT_KIND_LABELS = {
  secret: "คีย์ลับ",
  login: "ข้อมูลเข้าสู่ระบบ",
  contact: "ข้อมูลติดต่อ",
  note: "บันทึกส่วนตัว",
};

function cleanStr(value, max = 4000) {
  return String(value ?? "").trim().slice(0, max);
}

export function isValidVaultKind(kind) {
  return VAULT_KINDS.includes(kind);
}

export function maskSecretTail(raw) {
  const s = String(raw ?? "").trim();
  if (!s) return "••••";
  if (s.length >= 8) return "••••" + s.slice(-4);
  return "••••";
}

function maskEmail(email) {
  const s = cleanStr(email, 200);
  const at = s.indexOf("@");
  if (at <= 0) return "";
  const local = s.slice(0, at);
  const domain = s.slice(at + 1);
  if (!domain) return "";
  const prefix = local.length <= 2 ? local[0] : local.slice(0, 2);
  return prefix + "•••@" + domain;
}

function maskPhone(phone) {
  const digits = String(phone ?? "").replace(/\s+/g, "").trim();
  if (!digits) return "";
  if (digits.length >= 8) return "••••" + digits.slice(-4);
  return "••••";
}

function safeHost(rawUrl) {
  const s = cleanStr(rawUrl, 300);
  if (!s) return "";
  try {
    const u = new URL(/^https?:\/\//i.test(s) ? s : "https://" + s);
    return u.hostname || "";
  } catch {
    return "";
  }
}

/**
 * Normalize and validate a vault payload object (or shorthand string).
 * Returns { ok: true, payload } or { ok: false, error }.
 */
export function normalizeVaultPayload(kind, rawPayload) {
  if (!isValidVaultKind(kind)) {
    return { ok: false, error: "ประเภทข้อมูลในห้องนิรภัยไม่ถูกต้อง" };
  }

  let obj = rawPayload;
  if (typeof rawPayload === "string") {
    const text = rawPayload.trim();
    if (kind === "secret") obj = { value: text };
    else if (kind === "note") obj = { text };
    else if (kind === "contact") obj = { name: text };
    else obj = { username: text };
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    return { ok: false, error: "รูปแบบข้อมูลลับไม่ถูกต้อง" };
  }

  let payload;
  if (kind === "secret") {
    const value = cleanStr(obj.value ?? obj.secret ?? "", 8000);
    const service = cleanStr(obj.service ?? "", 120);
    const notes = cleanStr(obj.notes ?? "", 2000);
    if (!value) return { ok: false, error: "กรุณาระบุค่าคีย์ลับ" };
    payload = { value };
    if (service) payload.service = service;
    if (notes) payload.notes = notes;
  } else if (kind === "login") {
    const username = cleanStr(obj.username ?? "", 200);
    const password = cleanStr(obj.password ?? "", 2000);
    const url = cleanStr(obj.url ?? obj.site ?? "", 300);
    const notes = cleanStr(obj.notes ?? "", 2000);
    if (!username && !password && !url && !notes) {
      return { ok: false, error: "กรุณาระบุข้อมูลเข้าสู่ระบบอย่างน้อย 1 ช่อง" };
    }
    payload = {};
    if (username) payload.username = username;
    if (password) payload.password = password;
    if (url) payload.url = url;
    if (notes) payload.notes = notes;
  } else if (kind === "contact") {
    const name = cleanStr(obj.name ?? "", 120);
    const email = cleanStr(obj.email ?? "", 200);
    const phone = cleanStr(obj.phone ?? "", 60);
    const address = cleanStr(obj.address ?? "", 600);
    const notes = cleanStr(obj.notes ?? "", 2000);
    if (!name && !email && !phone && !address && !notes) {
      return { ok: false, error: "กรุณาระบุข้อมูลติดต่ออย่างน้อย 1 ช่อง" };
    }
    payload = {};
    if (name) payload.name = name;
    if (email) payload.email = email;
    if (phone) payload.phone = phone;
    if (address) payload.address = address;
    if (notes) payload.notes = notes;
  } else {
    const text = cleanStr(obj.text ?? obj.value ?? "", 12000);
    if (!text) return { ok: false, error: "กรุณาระบุข้อความบันทึกส่วนตัว" };
    payload = { text };
  }

  const serialized = JSON.stringify(payload);
  if (serialized.length > VAULT_PAYLOAD_MAX_CHARS) {
    return { ok: false, error: "ขนาดข้อมูลลับเกินขีดจำกัดที่กำหนด" };
  }
  return { ok: true, payload };
}

/**
 * Compute a safe, non-sensitive display hint for list views.
 * NEVER includes raw secrets, passwords, or private note contents.
 */
export function computeVaultHint(kind, payload) {
  const p = payload && typeof payload === "object" ? payload : {};
  if (kind === "secret") {
    const tail = maskSecretTail(p.value);
    const svc = cleanStr(p.service, 40);
    return svc ? `${svc} · ${tail}` : tail;
  }
  if (kind === "login") {
    const parts = [];
    const user = cleanStr(p.username, 80);
    const host = safeHost(p.url);
    if (user) parts.push(user);
    if (host) parts.push(host);
    return parts.join(" · ") || "ข้อมูลเข้าสู่ระบบเข้ารหัส";
  }
  if (kind === "contact") {
    const parts = [];
    const name = cleanStr(p.name, 60);
    const email = maskEmail(p.email);
    const phone = maskPhone(p.phone);
    if (name) parts.push(name);
    if (email) parts.push(email);
    else if (phone) parts.push(phone);
    return parts.join(" · ") || "ข้อมูลติดต่อเข้ารหัส";
  }
  return "บันทึกเข้ารหัส";
}
