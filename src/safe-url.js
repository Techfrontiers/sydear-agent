// Destination checks for OpenAI-compatible providers.
// Remote URLs must be https, must not embed credentials, and self-host
// refuses private / link-local / metadata addresses unless a local
// provider was explicitly enabled.

const BLOCKED_HOSTS = new Set([
  "localhost", "localhost.", "metadata", "metadata.google.internal",
  "metadata.google.internal.",
]);

export function parseProviderUrl(raw) {
  let url;
  try { url = new URL(String(raw || "")); }
  catch { throw Object.assign(new Error("URL ปลายทางไม่ถูกต้อง"), { kind: "invalid_request" }); }
  if (url.username || url.password)
    throw Object.assign(new Error("ห้ามใส่คีย์หรือรหัสผ่านใน URL ปลายทาง"), { kind: "invalid_request" });
  if (url.search || url.hash)
    throw Object.assign(new Error("URL ปลายทางต้องไม่มีพารามิเตอร์หรือส่วนท้าย"), { kind: "invalid_request" });
  return url;
}

export function normalizeBaseUrl(raw) {
  const url = parseProviderUrl(raw);
  return url.href.replace(/\/+$/, "");
}

export function originOf(raw) {
  return parseProviderUrl(raw).origin;
}

function ipv4Parts(host) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  return parts.every(n => n >= 0 && n <= 255) ? parts : null;
}

export function isPrivateIp(ip) {
  const host = String(ip || "").toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "::1" || host === "0:0:0:0:0:0:0:1") return true;
  if (host.startsWith("fe80:") || host.startsWith("fc") || host.startsWith("fd")) return true;
  const mapped = host.startsWith("::ffff:") ? host.slice(7) : host;
  const parts = ipv4Parts(mapped);
  if (!parts) return false;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;
  return false;
}

export function isBlockedHostname(hostname) {
  const host = String(hostname || "").toLowerCase().replace(/\.$/, "");
  if (!host) return true;
  if (BLOCKED_HOSTS.has(host) || host.endsWith(".localhost") || host.endsWith(".local"))
    return true;
  if (isPrivateIp(host)) return true;
  return false;
}

export function assertProviderUrl(raw, { allowPrivateLocal = false } = {}) {
  const url = parseProviderUrl(raw);
  const localHttp = allowPrivateLocal && url.protocol === "http:" &&
    (url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "::1");
  if (url.protocol !== "https:" && !localHttp)
    throw Object.assign(new Error("ปลายทางระยะไกลต้องใช้ HTTPS"), { kind: "invalid_request" });
  if (!allowPrivateLocal && isBlockedHostname(url.hostname))
    throw Object.assign(new Error("ปฏิเสธปลายทางที่เป็นเครือข่ายภายในหรือ metadata"), { kind: "invalid_request" });
  return url;
}

async function defaultLookup(hostname) {
  if (typeof process === "undefined" || !process.versions?.node) return [];
  const dns = await import("node:dns/promises");
  const records = await Promise.race([
    dns.lookup(hostname, { all: true, verbatim: true }),
    new Promise((_, reject) => setTimeout(() => reject(new Error("dns timeout")), 2000)),
  ]);
  return records.map(r => r.address);
}

export async function assertSafeDestination(raw, {
  allowPrivateLocal = false, lookup = defaultLookup, allowDnsFailure = false,
} = {}) {
  const url = assertProviderUrl(raw, { allowPrivateLocal });
  if (allowPrivateLocal) return url;
  if (isPrivateIp(url.hostname) || isBlockedHostname(url.hostname))
    throw Object.assign(new Error("ปฏิเสธปลายทางที่เป็นเครือข่ายภายในหรือ metadata"), { kind: "invalid_request" });
  let addresses = [];
  try { addresses = await lookup(url.hostname); }
  catch {
    if (allowDnsFailure) return url;
    throw Object.assign(new Error("ตรวจปลายทางไม่สำเร็จ ลองใหม่อีกครั้ง"), { kind: "network" });
  }
  for (const address of addresses) {
    if (isPrivateIp(address))
      throw Object.assign(new Error("ปฏิเสธปลายทางที่ชี้ไปยังเครือข่ายภายใน"), { kind: "invalid_request" });
  }
  return url;
}

export function chatCompletionsUrl(baseUrl) {
  return normalizeBaseUrl(baseUrl) + "/chat/completions";
}

export function modelsUrl(baseUrl) {
  return normalizeBaseUrl(baseUrl) + "/models";
}
