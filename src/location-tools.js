// get_location: ask the user's browser for the current position (browser-safe, no Node built-ins).
// The browser's native Location permission prompt is the consent step, so the tool is
// registered as read-only "local" (no extra approval dialog). Coordinates are never
// stored by this module; they only travel back to the model as the tool result.

const fail = (message, code) => JSON.stringify({ ok: false, ...(code ? { code } : {}), error: message });
const round = (n, d) => Math.round(n * 10 ** d) / 10 ** d;

export const LOCATION_MESSAGES = {
  unsupported: "ใช้งานตำแหน่งไม่ได้ในช่องทางนี้ ต้องเปิดผ่านเว็บเบราว์เซอร์แบบ HTTPS (หรือส่งตำแหน่งผ่านปุ่มแชร์ตำแหน่งของ Telegram) กรุณาให้ผู้ใช้พิมพ์ชื่อพื้นที่แทน",
  denied: "ผู้ใช้ไม่อนุญาตให้เข้าถึงตำแหน่งในเบราว์เซอร์ กรุณาขอให้ผู้ใช้พิมพ์ชื่อพื้นที่ หรืออนุญาตสิทธิ์ตำแหน่งในการตั้งค่าเบราว์เซอร์แล้วลองใหม่",
  unavailable: "เบราว์เซอร์ไม่สามารถระบุตำแหน่งได้ในขณะนี้ (สัญญาณหรือบริการตำแหน่งไม่พร้อม) กรุณาให้ผู้ใช้พิมพ์ชื่อพื้นที่แทน",
  timeout: "การขอตำแหน่งใช้เวลานานเกินกำหนด กรุณาลองใหม่อีกครั้ง หรือให้ผู้ใช้พิมพ์ชื่อพื้นที่แทน",
  aborted: "ยกเลิกการขอตำแหน่งแล้ว",
};
const PRIVACY_NOTE = "ข้อมูลอ่อนไหว ห้ามบันทึกลงความจำเว้นแต่ผู้ใช้สั่งให้จำ";

// Promise wrapper around navigator.geolocation.getCurrentPosition.
export function requestBrowserPosition({ geolocation = globalThis.navigator?.geolocation, highAccuracy = false, timeoutMs = 15000, signal } = {}) {
  return new Promise((resolve, reject) => {
    if (!geolocation || typeof geolocation.getCurrentPosition !== "function")
      return reject(Object.assign(new Error(LOCATION_MESSAGES.unsupported), { locationCode: "unsupported" }));
    if (signal?.aborted) return reject(Object.assign(new Error(LOCATION_MESSAGES.aborted), { locationCode: "aborted" }));
    let done = false;
    const finish = (fn, v) => { if (done) return; done = true; signal?.removeEventListener?.("abort", onAbort); fn(v); };
    const onAbort = () => finish(reject, Object.assign(new Error(LOCATION_MESSAGES.aborted), { locationCode: "aborted" }));
    signal?.addEventListener?.("abort", onAbort, { once: true });
    try {
      geolocation.getCurrentPosition(
        pos => finish(resolve, pos),
        err => {
          const map = { 1: "denied", 2: "unavailable", 3: "timeout" };
          const kind = map[err?.code] || "unavailable";
          finish(reject, Object.assign(new Error(LOCATION_MESSAGES[kind]), { locationCode: kind }));
        },
        { enableHighAccuracy: Boolean(highAccuracy), timeout: timeoutMs, maximumAge: 60_000 },
      );
    } catch { finish(reject, Object.assign(new Error(LOCATION_MESSAGES.unsupported), { locationCode: "unsupported" })); }
  });
}

export function registerLocationTool(registry, { getPosition = requestBrowserPosition, reverseGeocode = null } = {}) {
  registry.register("get_location", {
    name: "get_location",
    description: "ขอพิกัดและชื่อพื้นที่ปัจจุบันของผู้ใช้จากเบราว์เซอร์ ใช้เมื่อถามอากาศ ร้านใกล้เคียง เส้นทาง หรือตำแหน่ง",
    parameters: {
      type: "object",
      properties: { high_accuracy: { type: "boolean", description: "ความแม่นยำสูง (GPS)" } },
    },
  }, async (args = {}, signal) => {
    let pos;
    try {
      pos = await getPosition({ highAccuracy: args?.high_accuracy === true, signal });
    } catch (err) {
      const code = err?.locationCode;
      return fail(code && LOCATION_MESSAGES[code] ? LOCATION_MESSAGES[code] : LOCATION_MESSAGES.unavailable, code || "unavailable");
    }
    const c = pos?.coords;
    if (!c || !Number.isFinite(c.latitude) || !Number.isFinite(c.longitude))
      return fail(LOCATION_MESSAGES.unavailable, "unavailable");
    const out = {
      ok: true, lat: round(c.latitude, 5), lng: round(c.longitude, 5),
      accuracy_m: Number.isFinite(c.accuracy) ? Math.round(c.accuracy) : null,
    };
    if (typeof reverseGeocode === "function") {
      try {
        const geo = await reverseGeocode(out.lat, out.lng, signal);
        if (geo && typeof geo === "object") {
          for (const k of ["label", "area", "province", "country", "country_code"])
            if (typeof geo[k] === "string" && geo[k]) out[k] = geo[k];
        }
      } catch { /* enrichment is best-effort */ }
    }
    out.note = PRIVACY_NOTE;
    return JSON.stringify(out);
  }, { kind: "local", readOnly: true });
}
