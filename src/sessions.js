const OMITTED_STORED_IMAGE = "[รูปภาพจากประวัติเก่าถูกลบเพื่อคืนพื้นที่จัดเก็บ]";
// Persistent sessions (Stage 2.2, hardened in Stage 2.4) on top of the
// storage layer. History is opt-in at the channel level; this manager
// only stores what callers hand it after a turn completes, so cancelled
// turns never corrupt history and replayed turn IDs are deduplicated.
//
// Stage 2.4: appendTurn / remove / rename run inside ONE storage
// transaction covering the turn record and session metadata, so
// concurrent appends (including other browser tabs on IndexedDB)
// allocate unique sequences, keep turnCount exact, and duplicate turn
// IDs are idempotent even when submitted simultaneously.

const newId = () => globalThis.crypto?.randomUUID?.() ||
  `id-${Date.now()}-${Math.random().toString(16).slice(2)}`;

export function createSessionManager(store, { owner, channel }) {
  if (!owner || !channel) throw new Error("ต้องระบุเจ้าของและช่องทาง");
  const own = session => session && session.owner === owner && session.channel === channel;
  const getWith = async (s, id) => {
    const session = await s.get("sessions", owner, id);
    return own(session) ? session : null;
  };
  const manager = {
    async create(title = "แชทใหม่") {
      const session = { channel, title: String(title).slice(0, 120) || "แชทใหม่",
        createdAt: Date.now(), turnCount: 0 };
      return store.put("sessions", owner, newId(), session);
    },
    async list() {
      const rows = await store.list("sessions", owner);
      return rows.filter(own).sort((a, b) => b.updatedAt - a.updatedAt);
    },
    async get(id) { return getWith(store, id); },
    async rename(id, title) {
      return store.transaction(async tx => {
        const session = await getWith(tx, id);
        if (!session) throw new Error("ไม่พบห้องสนทนา");
        return tx.put("sessions", owner, id,
          { ...session, title: String(title).slice(0, 120) || session.title, updatedAt: Date.now() });
      });
    },
    // Deleting a session deletes its turns in the same transaction:
    // no orphan turn records, no half-deleted session on failure.
    async remove(id) {
      return store.transaction(async tx => {
        const session = await getWith(tx, id);
        if (!session) return false;
        for (const turn of await tx.list("turns", owner))
          if (turn.sessionId === id) await tx.delete("turns", owner, turn.id);
        return tx.delete("sessions", owner, id);
      });
    },
    // Atomic + idempotent: sequence allocation, turn record and
    // turnCount update commit together or not at all.
    async appendTurn(sessionId, turnId, messages) {
      return store.transaction(async tx => {
        const session = await getWith(tx, sessionId);
        if (!session) throw new Error("ไม่พบห้องสนทนา");
        const id = sessionId + ":" + turnId;
        const existing = await tx.get("turns", owner, id);
        if (existing) return { turn: existing, duplicate: true };
        const turn = await tx.put("turns", owner, id, {
          sessionId, channel, seq: session.turnCount, status: "complete",
          messages: structuredClone(messages),
        });
        await tx.put("sessions", owner, sessionId,
          { ...session, turnCount: session.turnCount + 1, updatedAt: Date.now() });
        return { turn, duplicate: false };
      });
    },
    async hasTurn(sessionId, turnId) {
      return Boolean(await store.get("turns", owner, sessionId + ":" + turnId));
    },
    async history(sessionId) {
      const session = await manager.get(sessionId);
      if (!session) return [];
      const turns = (await store.list("turns", owner))
        .filter(t => t.sessionId === sessionId && t.channel === channel)
        .sort((a, b) => a.seq - b.seq || (a.updatedAt || 0) - (b.updatedAt || 0));
      return turns.flatMap(t => structuredClone(t.messages));
    },
    // Storage hygiene: remove image blobs (screenshot previews on tool
    // messages, attached images in user messages) from the oldest stored
    // turns first, keeping all text. Returns true if something was freed.
    async pruneOldestMedia() {
      return store.transaction(async tx => {
        const turns = (await tx.list("turns", owner))
          .filter(t => t.channel === channel)
          .sort((a, b) => (a.updatedAt || 0) - (b.updatedAt || 0));
        const hasBlob = m => (Array.isArray(m?.media) && m.media.length) ||
          (Array.isArray(m?.content) && m.content.some(p => p?.type === "image_url"));
        for (const turn of turns) {
          if (!Array.isArray(turn.messages) || !turn.messages.some(hasBlob)) continue;
          const messages = turn.messages.map(m => {
            if (!hasBlob(m)) return m;
            const { media, ...rest } = m;
            if (Array.isArray(rest.content))
              rest.content = rest.content.map(p => p?.type === "image_url"
                ? { type: "text", text: OMITTED_STORED_IMAGE } : p);
            return rest;
          });
          await tx.put("turns", owner, turn.id, { ...turn, messages });
          return true;
        }
        return false;
      });
    },
    // Every session of this owner with its messages (one pass over the turns),
    // used by the chat-history search (title + message body).
    async corpus() {
      const list = await manager.list();
      const turns = (await store.list("turns", owner)).filter(t => t.channel === channel)
        .sort((a, b) => a.seq - b.seq || (a.updatedAt || 0) - (b.updatedAt || 0));
      const bySession = new Map();
      for (const t of turns) {
        if (!bySession.has(t.sessionId)) bySession.set(t.sessionId, []);
        bySession.get(t.sessionId).push(...(Array.isArray(t.messages) ? t.messages : []));
      }
      return list.map(session => ({ ...session, messages: bySession.get(session.id) || [] }));
    },
    async search(query) {
      const q = String(query || "").trim().toLowerCase();
      if (!q) return manager.list();
      const sessions = await manager.list();
      const turns = await store.list("turns", owner);
      const hit = new Set(turns
        .filter(t => t.channel === channel &&
          JSON.stringify(t.messages).toLowerCase().includes(q))
        .map(t => t.sessionId));
      return sessions.filter(s => s.title.toLowerCase().includes(q) || hit.has(s.id));
    },
  };
  return manager;
}
