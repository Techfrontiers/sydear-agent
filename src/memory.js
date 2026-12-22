// Long-term memory (Stage 2.3, hardened in Stage 2.4). User-confirmed
// only: nothing is saved autonomously. Memories are owner-scoped, can be
// toggled per item, and only relevant enabled memories in the requested
// scope are injected into model context.

const newId = () => globalThis.crypto?.randomUUID?.() ||
  `mem-${Date.now()}-${Math.random().toString(16).slice(2)}`;

const tokens = text => String(text).toLowerCase()
  .split(/[^a-z0-9\u0E00-\u0E7F]+/i).filter(t => t.length >= 2);

// Deterministic ID for migrated legacy lines: retrying a migration
// targets the same records instead of creating duplicates.
export function legacyMemoryId(owner, line, index) {
  let hash = 5381;
  const input = owner + "\0" + index + "\0" + line;
  for (let i = 0; i < input.length; i++)
    hash = ((hash << 5) + hash + input.charCodeAt(i)) >>> 0;
  return `legacy-${hash.toString(16)}-${index}`;
}

export function createMemoryManager(store, { owner }) {
  if (!owner) throw new Error("ต้องระบุเจ้าของความจำ");
  const manager = {
    // Whether records survive reload/restart. Callers must not delete a
    // migration source while this is false (RAM fallback).
    persistent: Boolean(store.persistent),
    async add(text, { scope = "personal", source = "user", confirmed = false, id } = {}) {
      if (!confirmed) throw new Error("ต้องให้ผู้ใช้ยืนยันก่อนบันทึกความจำ");
      const clean = String(text || "").trim().slice(0, 2000);
      if (!clean) throw new Error("ความจำว่างเปล่า");
      return store.put("memories", owner, id || newId(),
        { text: clean, scope, source, enabled: true, createdAt: Date.now() });
    },
    async list() {
      const rows = await store.list("memories", owner);
      return rows.filter(m => m.owner === owner)
        .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    },
    async update(id, text) {
      return store.transaction(async tx => {
        const row = await tx.get("memories", owner, id);
        if (!row) throw new Error("ไม่พบความจำ");
        return tx.put("memories", owner, id,
          { ...row, text: String(text).trim().slice(0, 2000), updatedAt: Date.now() });
      });
    },
    async setEnabled(id, enabled) {
      return store.transaction(async tx => {
        const row = await tx.get("memories", owner, id);
        if (!row) throw new Error("ไม่พบความจำ");
        return tx.put("memories", owner, id,
          { ...row, enabled: Boolean(enabled), updatedAt: Date.now() });
      });
    },
    async remove(id) { return store.delete("memories", owner, id); },
    async search(query) {
      const q = String(query || "").trim().toLowerCase();
      const rows = await manager.list();
      return q ? rows.filter(m => m.text.toLowerCase().includes(q)) : rows;
    },
    // Relevant = enabled memories IN SCOPE sharing a token/substring
    // with the query. Scope is enforced here, not just stored: a
    // "work" memory never enters a "personal" context and vice versa.
    async relevant(query, { limit = 10, scopes = ["personal"] } = {}) {
      const allowed = new Set(scopes);
      const rows = (await manager.list())
        .filter(m => m.enabled && allowed.has(m.scope || "personal"));
      const q = String(query || "").toLowerCase();
      if (!q) return rows.slice(0, limit);
      const hints = [];
      if (/ชื่อ|name/.test(q)) hints.push("ชื่อ", "name");
      if (/เวลา|โซน|timezone|time/.test(q)) hints.push("เวลา", "โซน", "timezone", "asia/bangkok", "ไทย");
      const queryTokens = [...tokens(q), ...hints];
      const scored = rows.map(memory => {
        const text = memory.text.toLowerCase();
        const score = queryTokens.reduce((sum, t) => sum + (text.includes(t) ? 1 : 0), 0);
        return { memory, score };
      }).filter(x => x.score > 0).sort((a, b) => b.score - a.score);
      return scored.slice(0, limit).map(x => x.memory);
    },
    async contextFor(query, options) {
      const memories = await manager.relevant(query, options);
      return {
        memories,
        text: memories.length
          ? "\nความจำผู้ใช้ที่เกี่ยวข้อง:\n" + memories.map(m => "- " + m.text).join("\n") : "",
      };
    },
    // Migrate legacy free-text memory (one item per non-empty line).
    // Stage 2.4 guarantees:
    // - all lines land in ONE transaction: partial failure rolls back,
    //   the source text is untouched and migration can be retried;
    // - deterministic IDs: retry after a crash creates no duplicates;
    // - destination records are re-read and verified before returning;
    // - result reports `persistent`; when false (RAM fallback) the
    //   caller MUST keep the source, because records die on reload.
    async migrateLegacy(text, { confirmed = false } = {}) {
      if (!confirmed) throw new Error("ต้องให้ผู้ใช้ยืนยันก่อนย้ายความจำเดิม");
      const lines = String(text || "").split("\n").map(s => s.trim()).filter(Boolean);
      const conflicts = [];
      const created = await store.transaction(async tx => {
        const out = [];
        for (const [index, line] of lines.entries()) {
          const id = legacyMemoryId(owner, line, index);
          const existing = await tx.get("memories", owner, id);
          if (existing && existing.text === line) { out.push(existing); continue; }
          if (existing) {
            // P1-04: user edited the migrated record; never overwrite it.
            conflicts.push(id);
            out.push(existing);
            continue;
          }
          out.push(await tx.put("memories", owner, id, {
            text: line.slice(0, 2000), scope: "personal",
            source: "legacy-migration", enabled: true,
            createdAt: Date.now(),
          }));
        }
        return out;
      });
      // Verify destination before the caller may delete the source.
      // Conflict rows verify as the user's edited text, not the line.
      for (const [index, line] of lines.entries()) {
        const id = legacyMemoryId(owner, line, index);
        const row = await store.get("memories", owner, id);
        if (!row || (row.text !== line && !conflicts.includes(id)))
          throw new Error("ย้ายความจำไม่สำเร็จ ข้อมูลปลายทางไม่ตรง ต้นฉบับยังอยู่ครบ ลองอีกครั้ง");
      }
      created.persistent = Boolean(store.persistent);
      created.verified = true;
      created.conflicts = conflicts;
      return created;
    },
  };
  return manager;
}

export function memoryCandidate(text) {
  const match = String(text || "").match(/จำไว้ว่า\s*(.+)/s);
  return match ? match[1].trim().slice(0, 2000) : null;
}
