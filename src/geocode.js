// Reverse geocoding via OpenStreetMap Nominatim (server-side, polite + cached).
// Never throws for upstream problems: callers always get { ok: true, lat, lng, label }.

export const NOMINATIM_URL = "https://nominatim.openstreetmap.org/reverse";
export const GEOCODE_USER_AGENT = "SYDEAR-Agent/1.0 (+https://agent.sydear.space)";

export function parseCoordinate(value, min, max) {
  if (typeof value !== "string" || !/^[+-]?\d{1,3}(\.\d{1,12})?$/.test(value.trim())) return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= min && n <= max ? n : null;
}

const pick = (obj, keys) => {
  for (const k of keys) {
    const v = obj?.[k];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return null;
};

// Turn a Nominatim jsonv2 payload into a compact Thai-friendly summary.
export function summarizeNominatim(data, lat, lng) {
  const a = data && typeof data === "object" ? (data.address || {}) : {};
  const sub = pick(a, ["suburb", "neighbourhood", "quarter", "village", "hamlet"]);
  const district = pick(a, ["city_district", "district", "county", "town", "municipality"]);
  const city = pick(a, ["city"]);
  const province = pick(a, ["state", "province", "region", "state_district"]) || city;
  const parts = [];
  for (const p of [sub, district, city]) if (p && !parts.includes(p)) parts.push(p);
  const area = parts.slice(0, 2).join(" ") || null;
  const labelParts = [...parts.slice(0, 2)];
  if (province && !labelParts.includes(province)) labelParts.push(province);
  let label = labelParts.join(", ");
  if (!label && typeof data?.display_name === "string") label = data.display_name.trim().slice(0, 160);
  return {
    ok: true, lat, lng, label: label || null, area,
    province: province || null,
    country: pick(a, ["country"]),
    country_code: typeof a.country_code === "string" ? a.country_code.toUpperCase() : null,
  };
}

export function createReverseGeocoder({
  fetchImpl = globalThis.fetch, now = () => Date.now(),
  ttlMs = 10 * 60_000, maxEntries = 200, timeoutMs = 5000, url = NOMINATIM_URL,
} = {}) {
  const cache = new Map();
  return async function reverse(lat, lng) {
    const key = lat.toFixed(3) + "," + lng.toFixed(3);
    const hit = cache.get(key);
    if (hit && hit.expires > now()) {
      cache.delete(key); cache.set(key, hit); // refresh LRU position
      return { ...hit.value, lat, lng, cached: true };
    }
    if (hit) cache.delete(key);
    const empty = { ok: true, lat, lng, label: null };
    let value;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const target = new URL(url);
      target.search = new URLSearchParams({
        format: "jsonv2", lat: String(lat), lon: String(lng), "accept-language": "th,en", zoom: "16", addressdetails: "1",
      }).toString();
      const res = await fetchImpl(target.toString(), {
        headers: { "User-Agent": GEOCODE_USER_AGENT, Accept: "application/json" },
        signal: ac.signal,
      });
      if (!res.ok) return empty;
      const data = await res.json();
      if (!data || data.error) return empty;
      value = summarizeNominatim(data, lat, lng);
    } catch { return empty; }
    finally { clearTimeout(timer); }
    cache.set(key, { value, expires: now() + ttlMs });
    while (cache.size > maxEntries) cache.delete(cache.keys().next().value);
    return value;
  };
}
