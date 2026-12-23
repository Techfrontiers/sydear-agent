import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCoreRuntime } from "../src/core-server.js";
import { ToolRegistry } from "../src/tools.js";
import { runTurn, toolStatusLabel } from "../src/agent.js";
import { createCoreClient } from "../src/core-client.js";
import { identitySystemPrompt } from "../src/identity.js";
import { LOCATION_MESSAGES, registerLocationTool, requestBrowserPosition } from "../src/location-tools.js";
import { GEOCODE_USER_AGENT, createReverseGeocoder, parseCoordinate, summarizeNominatim } from "../src/geocode.js";
import { isWebPath } from "../scripts/serve-web.mjs";

const THAI_RE = /[\u0E00-\u0E7F]/;
const pos = (latitude, longitude, accuracy = 23.4) => ({ coords: { latitude, longitude, accuracy } });
const geoOk = p => ({ getCurrentPosition: ok => ok(p) });
const geoErr = code => ({ getCurrentPosition: (_ok, bad) => bad({ code }) });

// ---------- get_location tool ----------

test("get_location is a compact read-only local tool (no extra approval) with a Thai status label", () => {
  const reg = new ToolRegistry();
  registerLocationTool(reg);
  const d = reg.describe("get_location");
  assert.equal(d.kind, "local");
  assert.equal(d.readOnly, true);
  const schema = reg.schemas().find(s => s.function.name === "get_location");
  assert.deepEqual(schema.function.parameters.properties.high_accuracy.type, "boolean");
  assert.equal(schema.function.parameters.required, undefined);
  assert.equal(toolStatusLabel("get_location"), "กำลังขอตำแหน่งปัจจุบัน…");
  assert.ok(JSON.stringify(schema).length < 700, "schema stays compact");
});

test("get_location success without reverse geocoding returns rounded lat/lng/accuracy and a privacy note", async () => {
  const reg = new ToolRegistry();
  registerLocationTool(reg, { getPosition: async () => pos(13.756331234, 100.501762999, 23.6) });
  const out = JSON.parse(await reg.call("get_location", "{}"));
  assert.equal(out.ok, true);
  assert.equal(out.lat, 13.75633);
  assert.equal(out.lng, 100.50176);
  assert.equal(out.accuracy_m, 24);
  assert.equal(out.label, undefined);
  assert.match(out.note, /ห้ามบันทึก/);
});

test("get_location success with reverse geocode enrichment; enrichment failure is swallowed", async () => {
  const calls = [];
  const reg = new ToolRegistry();
  registerLocationTool(reg, {
    getPosition: async opts => { calls.push(opts.highAccuracy); return pos(13.7563, 100.5018); },
    reverseGeocode: async (lat, lng) => ({ ok: true, lat, lng, label: "แขวงพระบรมมหาราชวัง, กรุงเทพมหานคร", area: "พระนคร", province: "กรุงเทพมหานคร", country: "ประเทศไทย", country_code: "TH", junk: "x" }),
  });
  const out = JSON.parse(await reg.call("get_location", JSON.stringify({ high_accuracy: true })));
  assert.deepEqual(calls, [true]);
  assert.equal(out.province, "กรุงเทพมหานคร");
  assert.equal(out.country_code, "TH");
  assert.equal(out.junk, undefined);

  const reg2 = new ToolRegistry();
  registerLocationTool(reg2, { getPosition: async () => pos(1, 2), reverseGeocode: async () => { throw new Error("boom"); } });
  const out2 = JSON.parse(await reg2.call("get_location", "{}"));
  assert.equal(out2.ok, true);
  assert.equal(out2.lat, 1);
  const reg3 = new ToolRegistry();
  registerLocationTool(reg3, { getPosition: async () => pos(1, 2), reverseGeocode: async () => ({ ok: true, label: null }) });
  assert.equal(JSON.parse(await reg3.call("get_location", "{}")).label, undefined);
});

test("get_location error states: denied / unavailable / timeout / unsupported / bad fix all return Thai guidance", async () => {
  const cases = [
    [{ geolocation: geoErr(1) }, "denied"],
    [{ geolocation: geoErr(2) }, "unavailable"],
    [{ geolocation: geoErr(3) }, "timeout"],
    [{ geolocation: geoErr(99) }, "unavailable"],
    [{ geolocation: undefined }, "unsupported"],
    [{ geolocation: {} }, "unsupported"],
    [{ geolocation: { getCurrentPosition() { throw new Error("SecurityError"); } } }, "unsupported"],
  ];
  for (const [opts, kind] of cases) {
    const reg = new ToolRegistry();
    registerLocationTool(reg, { getPosition: o => requestBrowserPosition({ ...o, ...opts }) });
    const out = JSON.parse(await reg.call("get_location", "{}"));
    assert.equal(out.ok, false, kind);
    assert.equal(out.code, kind);
    assert.equal(out.error, LOCATION_MESSAGES[kind]);
    assert.match(out.error, THAI_RE);
  }
  assert.match(LOCATION_MESSAGES.denied, /ไม่อนุญาต/);
  assert.match(LOCATION_MESSAGES.unsupported, /Telegram/);
  const reg = new ToolRegistry();
  registerLocationTool(reg, { getPosition: async () => ({ coords: { latitude: NaN, longitude: 1 } }) });
  assert.equal(JSON.parse(await reg.call("get_location", "{}")).ok, false);
  const reg2 = new ToolRegistry();
  registerLocationTool(reg2, { getPosition: async () => { throw new Error("weird"); } });
  assert.equal(JSON.parse(await reg2.call("get_location", "{}")).code, "unavailable");
});

test("requestBrowserPosition passes accuracy options, honours abort, and settles once", async () => {
  let seen;
  const p = await requestBrowserPosition({
    geolocation: { getCurrentPosition: (ok, _bad, o) => { seen = o; ok(pos(1, 2)); ok(pos(3, 4)); } }, highAccuracy: true,
  });
  assert.equal(p.coords.latitude, 1);
  assert.equal(seen.enableHighAccuracy, true);
  assert.equal(seen.timeout, 15000);
  const ac = new AbortController();
  const pending = requestBrowserPosition({ geolocation: { getCurrentPosition() {} }, signal: ac.signal });
  ac.abort();
  await assert.rejects(pending, e => e.locationCode === "aborted");
  const pre = new AbortController(); pre.abort();
  await assert.rejects(requestBrowserPosition({ geolocation: { getCurrentPosition() {} }, signal: pre.signal }), e => e.locationCode === "aborted");
});

test("get_location works end-to-end inside the agent loop: success and Thai denial reach the model", async () => {
  for (const [geolocation, expectText] of [[geoOk(pos(13.7563, 100.5018)), /"lat":13.7563/], [geoErr(1), /ไม่อนุญาต/]]) {
    const registry = new ToolRegistry();
    registerLocationTool(registry, { getPosition: o => requestBrowserPosition({ ...o, geolocation }) });
    const statuses = []; const toolMessages = []; let round = 0;
    const result = await runTurn({
      registry, history: [], system: "test", text: "อากาศแถวนี้เป็นไง", approve: async (_n, _a, d) => d.kind === "local" && d.readOnly, // same rule as app.js: local tools never show a dialog
      onStatus: s => statuses.push(s),
      chat: ({ messages }) => {
        round++;
        if (round === 1) return { toolCalls: [{ id: "c1", name: "get_location", arguments: "{}" }] };
        toolMessages.push(String(messages.at(-1).content));
        return { content: "รับทราบ" };
      },
    });
    assert.equal(result.content, "รับทราบ");
    assert.equal(result.calls, 1);
    assert.match(toolMessages[0], expectText);
    assert.ok(statuses.some(s => s.phase === "tool" && s.text === "กำลังขอตำแหน่งปัจจุบัน…"));
  }
});

test("system prompt mentions get_location and the tool token overhead stays small", () => {
  assert.match(identitySystemPrompt({ withTools: true }), /get_location/);
  const reg = new ToolRegistry();
  registerLocationTool(reg);
  const chars = JSON.stringify(reg.schemas()[0]).length;
  assert.ok(chars < 600, "schema JSON chars: " + chars);
});

test("location modules are browser-safe (no Node built-ins) and served by the web server", () => {
  const src = readFileSync("src/location-tools.js", "utf8");
  assert.ok(!/from\s+["']node:/.test(src) && !/\brequire\(|process\./.test(src));
  assert.ok(isWebPath("/src/location-tools.js"));
});

// ---------- geocode helpers ----------

test("parseCoordinate validates strictly", () => {
  assert.equal(parseCoordinate("13.7563", -90, 90), 13.7563);
  assert.equal(parseCoordinate("-90", -90, 90), -90);
  assert.equal(parseCoordinate("180", -180, 180), 180);
  for (const bad of ["", "abc", "91", "-90.1", "1e3", "NaN", "Infinity", "13.7,", " ", "0x10", "1.2.3", "9".repeat(20)])
    assert.equal(parseCoordinate(bad, -90, 90), null, bad);
  assert.equal(parseCoordinate("181", -180, 180), null);
  assert.equal(parseCoordinate(null, -90, 90), null);
});

test("summarizeNominatim extracts Thai suburb/district/province and falls back to display_name", () => {
  const bkk = summarizeNominatim({ address: { suburb: "แขวงพระบรมมหาราชวัง", city_district: "เขตพระนคร", state: "กรุงเทพมหานคร", country: "ประเทศไทย", country_code: "th" } }, 13.75, 100.5);
  assert.equal(bkk.area, "แขวงพระบรมมหาราชวัง เขตพระนคร");
  assert.equal(bkk.label, "แขวงพระบรมมหาราชวัง, เขตพระนคร, กรุงเทพมหานคร");
  assert.equal(bkk.province, "กรุงเทพมหานคร");
  assert.equal(bkk.country_code, "TH");
  const up = summarizeNominatim({ address: { village: "บ้านสวน", county: "อำเภอเมือง", state: "เชียงใหม่", country: "ประเทศไทย", country_code: "th" } }, 1, 2);
  assert.equal(up.label, "บ้านสวน, อำเภอเมือง, เชียงใหม่");
  const odd = summarizeNominatim({ display_name: "Somewhere far", address: {} }, 1, 2);
  assert.equal(odd.label, "Somewhere far");
  assert.equal(summarizeNominatim(null, 1, 2).label, null);
});

test("createReverseGeocoder: UA header, params, rounded cache, TTL, max entries, graceful failures", async () => {
  let t = 1_000_000; const urls = []; let headers;
  const g = createReverseGeocoder({
    now: () => t, ttlMs: 600_000, maxEntries: 3,
    fetchImpl: async (u, o) => { urls.push(String(u)); headers = o.headers; return Response.json({ address: { state: "X" + urls.length, country_code: "th" } }); },
  });
  const a = await g(13.75631, 100.50176);
  assert.equal(a.province, "X1");
  const u = new URL(urls[0]);
  assert.equal(u.origin + u.pathname, "https://nominatim.openstreetmap.org/reverse");
  assert.equal(u.searchParams.get("format"), "jsonv2");
  assert.equal(u.searchParams.get("accept-language"), "th,en");
  assert.equal(u.searchParams.get("lat"), "13.75631");
  assert.equal(headers["User-Agent"], GEOCODE_USER_AGENT);
  assert.equal(GEOCODE_USER_AGENT, "SYDEAR-Agent/1.0 (+https://agent.sydear.space)");
  const b = await g(13.75634, 100.50181); // same 3-dp cell
  assert.equal(urls.length, 1);
  assert.equal(b.province, "X1");
  assert.equal(b.lat, 13.75634);
  t += 600_001; // TTL expired
  assert.equal((await g(13.75631, 100.50176)).province, "X2");
  for (const lat of [1, 2, 3, 4]) await g(lat, 0);
  const n = urls.length;
  await g(1, 0); // evicted by max 3
  assert.equal(urls.length, n + 1);
  // failures never throw and are not cached
  for (const impl of [async () => { throw new Error("net"); }, async () => new Response("no", { status: 500 }), async () => Response.json({ error: "Unable to geocode" }), async () => new Response("<html>", { status: 200 })]) {
    const bad = createReverseGeocoder({ fetchImpl: impl });
    assert.deepEqual(await bad(5, 5), { ok: true, lat: 5, lng: 5, label: null });
  }
  const slow = createReverseGeocoder({ timeoutMs: 20, fetchImpl: (_u, o) => new Promise((_r, rej) => o.signal.addEventListener("abort", () => rej(o.signal.reason))) });
  assert.equal((await slow(5, 5)).label, null);
});

// ---------- Core API ----------

const MASTER = "66".repeat(32);
const COOKIE = "sess-geo-a";
const listen = server => new Promise(resolve => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));

async function startCore(t, extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), "sydear-geo-core-"));
  const gw = createServer((req, res) => {
    const cookie = /sydear_session=([^;]+)/.exec(req.headers.cookie || "")?.[1] || "";
    res.writeHead(cookie === COOKIE ? 200 : 401, { "Content-Type": "application/json" });
    res.end(JSON.stringify(cookie === COOKIE ? { user_id: "geo-a", email: "a@sydear.space", display_name: "เอ", credit_balance: 5 } : { error: "unauthorized" }));
  });
  const gport = await listen(gw);
  t.after(() => gw.close());
  const outbound = [];
  const runtime = await createCoreRuntime({
    root: process.cwd(), dbPath: join(dir, "core.db"), keyPath: join(dir, "core.key"),
    env: { SYDEAR_CORE_AUTH_MODE: "gateway", SYDEAR_CORE_MASTER_KEY: MASTER, SYDEAR_GATEWAY_INTERNAL_URL: "http://127.0.0.1:" + gport },
    startRoutines: false, log: { warn() {}, error() {}, log() {} },
    geocodeFetchImpl: async (url, opts) => {
      outbound.push({ url: String(url), headers: opts.headers });
      if (extra.upstream) return extra.upstream();
      return Response.json({ address: { suburb: "แขวงสีลม", city_district: "เขตบางรัก", state: "กรุงเทพมหานคร", country: "ประเทศไทย", country_code: "th" } });
    },
    ...(extra.runtime || {}),
  });
  const port = await listen(runtime.server);
  t.after(async () => { await runtime.close(); rmSync(dir, { recursive: true, force: true }); });
  const origin = "http://127.0.0.1:" + port;
  const get = async (path, { cookie = COOKIE } = {}) => {
    const res = await fetch(origin + path, { headers: cookie ? { Cookie: "sydear_session=" + cookie } : {} });
    const text = await res.text();
    let json = null; try { json = JSON.parse(text); } catch { /* text */ }
    return { status: res.status, headers: res.headers, json, text };
  };
  return { origin, get, outbound };
}

test("GET /api/geocode/reverse: 401 unauthenticated and nothing leaves the server", async t => {
  const { get, outbound } = await startCore(t);
  for (const cookie of ["", "bogus"]) {
    const r = await get("/api/geocode/reverse?lat=13.7&lng=100.5", { cookie });
    assert.equal(r.status, 401);
    assert.equal(r.json.error, "unauthorized");
  }
  assert.equal(outbound.length, 0);
});

test("GET /api/geocode/reverse validates lat/lng strictly with Thai 400 errors", async t => {
  const { get, outbound } = await startCore(t);
  for (const q of ["", "lat=13.7", "lng=100.5", "lat=abc&lng=1", "lat=91&lng=1", "lat=-91&lng=1", "lat=1&lng=181", "lat=1&lng=-180.5", "lat=1e2&lng=1", "lat=&lng=", "lat=NaN&lng=1"]) {
    const r = await get("/api/geocode/reverse?" + q);
    assert.equal(r.status, 400, q);
    assert.match(r.json.error, THAI_RE);
  }
  assert.equal(outbound.length, 0, "invalid input is never sent upstream");
});

test("GET /api/geocode/reverse maps Nominatim, caches by rounded coordinates, and sends the polite User-Agent", async t => {
  const { get, outbound } = await startCore(t);
  const r = await get("/api/geocode/reverse?lat=13.72831&lng=100.52446");
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("cache-control"), "no-store");
  assert.deepEqual(r.json, {
    ok: true, lat: 13.72831, lng: 100.52446, label: "แขวงสีลม, เขตบางรัก, กรุงเทพมหานคร",
    area: "แขวงสีลม เขตบางรัก", province: "กรุงเทพมหานคร", country: "ประเทศไทย", country_code: "TH",
  });
  assert.equal(outbound[0].headers["User-Agent"], "SYDEAR-Agent/1.0 (+https://agent.sydear.space)");
  assert.ok(outbound[0].url.startsWith("https://nominatim.openstreetmap.org/reverse?"));
  assert.ok(!JSON.stringify(outbound).includes(COOKIE), "session cookie never reaches Nominatim");
  const again = await get("/api/geocode/reverse?lat=13.72834&lng=100.52449");
  assert.equal(again.json.label, r.json.label);
  assert.equal(again.json.cached, undefined);
  assert.equal(again.json.lat, 13.72834);
  assert.equal(outbound.length, 1, "second call is a cache hit");
  await get("/api/geocode/reverse?lat=-33.8688&lng=151.2093");
  assert.equal(outbound.length, 2);
});

test("GET /api/geocode/reverse degrades gracefully when Nominatim fails or times out", async t => {
  for (const upstream of [
    () => { throw new Error("ECONNRESET"); },
    () => new Response("busy", { status: 429 }),
    () => Response.json({ error: "Unable to geocode" }),
  ]) {
    const { get } = await startCore(t, { upstream });
    const r = await get("/api/geocode/reverse?lat=13.7&lng=100.5");
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, { ok: true, lat: 13.7, lng: 100.5, label: null });
  }
});

test("GET /api/geocode/reverse is rate limited per user", async t => {
  const { get } = await startCore(t, { runtime: { webRateLimit: 2 } });
  assert.equal((await get("/api/geocode/reverse?lat=1&lng=1")).status, 200);
  assert.equal((await get("/api/geocode/reverse?lat=2&lng=2")).status, 200);
  assert.equal((await get("/api/geocode/reverse?lat=3&lng=3")).status, 429);
});

test("coreClient.reverseGeocode calls the Core route and surfaces Thai errors", async () => {
  const seen = [];
  const client = createCoreClient({ fetchImpl: async (path, opts) => {
    seen.push({ path, method: opts.method || "GET", credentials: opts.credentials });
    if (path.includes("lat=99")) return new Response(JSON.stringify({ error: "พิกัดไม่ถูกต้อง" }), { status: 400 });
    return new Response(JSON.stringify({ ok: true, lat: 13.7, lng: 100.5, label: "กรุงเทพมหานคร" }), { status: 200 });
  } });
  const ok = await client.reverseGeocode(13.7, 100.5);
  assert.equal(ok.label, "กรุงเทพมหานคร");
  assert.equal(seen[0].path, "/api/geocode/reverse?lat=13.7&lng=100.5");
  assert.equal(seen[0].method, "GET");
  await assert.rejects(client.reverseGeocode(99, 1), /พิกัดไม่ถูกต้อง/);
});
