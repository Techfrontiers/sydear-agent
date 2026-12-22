// Persistent sessions (Stage 2.2) on top of the storage layer.
// History is opt-in at the channel level; this manager only stores what
// callers hand it after a turn completes, so cancelled turns never corrupt
// history and replayed turn IDs are deduplicated.

const newId = () => globalThis.crypto?.randomUUID?.() ||
  `id-${Date.now()}-${Math.random().toString(16).slice(2)}`;

export function createSessionManager(store, { owner, channel }) {
  if (!owner || !channel) throw new Error("ต้องระบุเจ้าของและช่องทาง");
  const own = session => session && session.owner === owner && session.channel === channel;
  return {
    async create(title = "แชทใหม่") {
      const session = { channel, title: String(title).slice(0, 120) || "แชทใหม่",
        createdAt: Date.now(), turnCount: 0 };
      return store.put("sessions", owner, newId(), session);
    },
    async list() {
      const rows = await store.list("sessions", owner);
      return rows.filter(own).sort((a, b) => b.updatedAt - a.updatedAt);
    },
    async get(id) {
      const session = await store.get("sessions", owner, id);
      return own(session) ? session : null;
    },
    async rename(id, title) {
      const session = await this.get(id);
      if (!session) throw new Error("ไม่พบห้องสนทนา");
      return store.put("sessions", owner, id,
        { ...session, title: String(title).slice(0, 120) || session.title, updatedAt: Date.now() });
    },
    async remove(id) {
      const session = await this.get(id);
      if (!session) return false;
      for (const turn of await store.list("turns", owner))
        if (turn.sessionId === id) await store.delete("turns", owner, turn.id);
      return store.delete("sessions", owner, id);
    },
    // Idempotent: same turnId twice stores once (Telegram replay, retries).
    async appendTurn(sessionId, turnId, messages) {
      const session = await this.get(sessionId);
      if (!session) throw new Error("ไม่พบห้องสนทนา");
      const id = sessionId + ":" + turnId;
      const existing = await store.get("turns", owner, id);
      if (existing) return { turn: existing, duplicate: true };
      const turn = await store.put("turns", owner, id, {
        sessionId, channel, seq: session.turnCount, status: "complete",
        messages: structuredClone(messages),
      });
      await store.put("sessions", owner, sessionId,
        { ...session, turnCount: session.turnCount + 1, updatedAt: Date.now() });
      return { turn, duplicate: false };
    },
    async hasTurn(sessionId, turnId) {
      return Boolean(await store.get("turns", owner, sessionId + ":" + turnId));
    },
    async history(sessionId) {
      const session = await this.get(sessionId);
      if (!session) return [];
      const turns = (await store.list("turns", owner))
        .filter(t => t.sessionId === sessionId && t.channel === channel)
        .sort((a, b) => a.seq - b.seq);
      return turns.flatMap(t => structuredClone(t.messages));
    },
    async search(query) {
      const q = String(query || "").trim().toLowerCase();
      if (!q) return this.list();
      const sessions = await this.list();
      const turns = await store.list("turns", owner);
      const hit = new Set(turns
        .filter(t => t.channel === channel &&
          JSON.stringify(t.messages).toLowerCase().includes(q))
        .map(t => t.sessionId));
      return sessions.filter(s => s.title.toLowerCase().includes(q) || hit.has(s.id));
    },
  };
}
