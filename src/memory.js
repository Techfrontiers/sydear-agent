// Long-term memory (Stage 2.3). User-confirmed only: nothing is saved
// autonomously. Memories are owner-scoped, can be toggled per item, and
// only relevant enabled memories are injected into model context.

const newId = () => globalThis.crypto?.randomUUID?.() ||
  `mem-${Date.now()}-${Math.random().toString(16).slice(2)}`;

const tokens = text => String(text).toLowerCase()
  .split(/[^a-z0-9\u0E00-\u0E7F]+/i).filter(t => t.length >= 2);

export function createMemoryManager(store, { owner }) {
  if (!owner) throw new Error("ต้องระบุเจ้าของความจำ");
  const manager = {
    async add(text, { scope = "personal", source = "user", confirmed = false } = {}) {
      if (!confirmed) throw new Error("ต้องให้ผู้ใช้ยืนยันก่อนบันทึกความจำ");
      const clean = String(text || "").trim().slice(0, 2000);
      if (!clean) throw new Error("ความจำว่างเปล่า");
      return store.put("memories", owner, newId(),
        { text: clean, scope, source, enabled: true, createdAt: Date.now() });
    },
    async list() {
      const rows = await store.list("memories", owner);
      return rows.filter(m => m.owner === owner)
        .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    },
    async update(id, text) {
      const row = await store.get("memories", owner, id);
      if (!row) throw new Error("ไม่พบความจำ");
      return store.put("memories", owner, id,
        { ...row, text: String(text).trim().slice(0, 2000), updatedAt: Date.now() });
    },
    async setEnabled(id, enabled) {
      const row = await store.get("memories", owner, id);
      if (!row) throw new Error("ไม่พบความจำ");
      return store.put("memories", owner, id, { ...row, enabled: Boolean(enabled), updatedAt: Date.now() });
    },
    async remove(id) { return store.delete("memories", owner, id); },
    async search(query) {
      const q = String(query || "").trim().toLowerCase();
      const rows = await manager.list();
      return q ? rows.filter(m => m.text.toLowerCase().includes(q)) : rows;
    },
    // Relevant = enabled memories sharing a token/substring with the query.
    // Identity-style questions ("ฉันชื่ออะไร") match name/timezone memories
    // via hint words so the acceptance flow works without embeddings.
    async relevant(query, limit = 10) {
      const rows = (await manager.list()).filter(m => m.enabled);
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
    async contextFor(query) {
      const memories = await manager.relevant(query);
      return {
        memories,
        text: memories.length
          ? "\nความจำผู้ใช้ที่เกี่ยวข้อง:\n" + memories.map(m => "- " + m.text).join("\n") : "",
      };
    },
    // Migrate legacy free-text memory (one item per non-empty line).
    // Caller deletes the legacy copy only after this resolves.
    async migrateLegacy(text, { confirmed = false } = {}) {
      if (!confirmed) throw new Error("ต้องให้ผู้ใช้ยืนยันก่อนย้ายความจำเดิม");
      const lines = String(text || "").split("\n").map(s => s.trim()).filter(Boolean);
      const created = [];
      for (const line of lines)
        created.push(await manager.add(line, { source: "legacy-migration", confirmed: true }));
      return created;
    },
  };
  return manager;
}

// Detect an explicit "จำไว้ว่า ..." request. Returns candidate text or null.
// The caller must still ask the user to confirm before saving.
export function memoryCandidate(text) {
  const match = String(text || "").match(/จำไว้ว่า\s*(.+)/s);
  return match ? match[1].trim().slice(0, 2000) : null;
}
