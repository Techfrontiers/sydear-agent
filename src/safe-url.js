// Destination checks for OpenAI-compatible providers.
// Remote URLs must be https, must not embed credentials, and self-host
// refuses private / link-local / metadata addresses unless a local
// provider was explicitly enabled.

const BLOCKED_HOSTS = new Set([
  "localhost", "localhost.", "metadata", "metadata.google.internal",
  "metadata.google.internal.", "instance-data", "instance-data.ec2.internal",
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

function isPrivateIpv4Parts(parts) {
  const [a, b, c] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && c === 0) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;
  return false;
}

function parseIpv6Words(text) {
  let host = String(text).toLowerCase();
  const zone = host.indexOf("%");
  if (zone >= 0) host = host.slice(0, zone);
  if (!host.includes(":")) return null;
  let tail = [];
  const lastColon = host.lastIndexOf(":");
  const maybeV4 = ipv4Parts(host.slice(lastColon + 1));
  if (maybeV4) {
    tail = [(maybeV4[0] << 8) | maybeV4[1], (maybeV4[2] << 8) | maybeV4[3]];
    host = host.slice(0, lastColon + 1) + "0:0";
  }
  const halves = host.split("::");
  if (halves.length > 2) return null;
  const parse = s => s === "" ? [] : s.split(":");
  const head = parse(halves[0]);
  const rest = halves.length === 2 ? parse(halves[1]) : [];
  const fill = 8 - head.length - rest.length;
  if (halves.length === 2 ? fill < 1 : fill !== 0) return null;
  const words = [...head, ...Array(halves.length === 2 ? fill : 0).fill("0"), ...rest];
  if (words.length !== 8) return null;
  const out = words.map(w => /^[0-9a-f]{1,4}$/.test(w) ? parseInt(w, 16) : NaN);
  if (out.some(Number.isNaN)) return null;
  if (maybeV4) { out[6] = tail[0]; out[7] = tail[1]; }
  return out;
}

const v4FromWords = (hi, lo) => [hi >> 8, hi & 255, lo >> 8, lo & 255];

export function isPrivateIp(ip) {
  const host = String(ip || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  const parts = ipv4Parts(host);
  if (parts) return isPrivateIpv4Parts(parts);
  const w = parseIpv6Words(host);
  if (!w) return false;
  if (w.every(x => x === 0)) return true;                                  // ::
  if (w.slice(0, 7).every(x => x === 0) && w[7] === 1) return true;        // ::1
  if ((w[0] & 0xfe00) === 0xfc00) return true;                             // fc00::/7 ULA
  if ((w[0] & 0xffc0) === 0xfe80) return true;                             // fe80::/10 link-local
  if ((w[0] & 0xffc0) === 0xfec0) return true;                             // fec0::/10 site-local
  if ((w[0] & 0xff00) === 0xff00) return true;                             // ff00::/8 multicast
  if (w.slice(0, 5).every(x => x === 0) && (w[5] === 0xffff || w[5] === 0))
    return isPrivateIpv4Parts(v4FromWords(w[6], w[7]));                     // ::ffff:a.b.c.d / ::a.b.c.d
  if (w[0] === 0x64 && w[1] === 0xff9b && w.slice(2, 6).every(x => x === 0))
    return isPrivateIpv4Parts(v4FromWords(w[6], w[7]));                     // 64:ff9b::/96 NAT64
  if (w[0] === 0x2002) return isPrivateIpv4Parts(v4FromWords(w[1], w[2])); // 6to4
  return false;
}

export function isBlockedHostname(hostname) {
  const host = String(hostname || "").trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (!host) return true;
  if (host.includes(":") || ipv4Parts(host)) return isPrivateIp(host);
  if (BLOCKED_HOSTS.has(host) || host.endsWith(".localhost") || host.endsWith(".local") ||
      host.endsWith(".internal") || host.endsWith(".lan") || host.endsWith(".home.arpa"))
    return true;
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
