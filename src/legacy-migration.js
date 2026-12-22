// Cross-tab-safe legacy memory migration (Stage 2.4 review P1-04).
//
// Before: tab A read the legacy text, migrated it, then deleted the
// source unconditionally — edits tab B made in between were deleted
// with it. Now:
// - the whole read -> migrate -> verify -> delete sequence runs under a
//   cross-tab lock (Web Locks where available), and legacy saves in
//   the UI take the same lock, so a cooperating tab cannot edit midway;
// - the source snapshot is re-read before deletion (version check): if
//   it changed or vanished during migration, the source is KEPT and a
//   conflict is reported in Thai instead of deleting tab B's data;
// - deterministic record IDs make retry after failure/reload create no
//   duplicates, and user-edited migrated records are never overwritten
//   (see memory.js migrateLegacy conflicts);
// - volatile storage (RAM fallback) never deletes the source.

export const LEGACY_LOCK_NAME = "sydear-agent.legacy-memory";

export function withLegacyLock(fn, lock) {
  if (lock) return lock(fn);
  const locks = globalThis.navigator?.locks;
  if (locks?.request) return locks.request(LEGACY_LOCK_NAME, fn);
  return fn(); // no Web Locks: snapshot version check below still applies
}

export async function migrateLegacyMemory({ memories, storage, key, lock } = {}) {
  return withLegacyLock(async () => {
    const snapshot = storage.getItem(key) || "";
    if (!snapshot.trim()) return { status: "empty", created: [] };
    const created = await memories.migrateLegacy(snapshot, { confirmed: true });
    const current = storage.getItem(key) || "";
    if (current !== snapshot) {
      // Another tab edited or deleted the source while we migrated.
      // Keep whatever is there now; retry will pick up the new text.
      return { status: "conflict", created,
        message: "ความจำเดิมถูกแก้ไขจากแท็บอื่นระหว่างย้าย เก็บต้นฉบับไว้ให้แล้ว กดย้ายอีกครั้งเพื่อรวมข้อมูลล่าสุด" };
    }
    if (created.conflicts?.length) {
      return { status: "conflict", created,
        message: "มีความจำที่ผู้ใช้แก้ไขไปแล้ว จึงไม่เขียนทับและเก็บต้นฉบับไว้ ตรวจรายการความจำก่อนย้ายอีกครั้ง" };
    }
    if (!created.persistent || !created.verified) {
      return { status: "volatile", created,
        message: "ย้ายเข้าหน่วยความจำชั่วคราวแล้ว แต่ที่เก็บถาวรใช้ไม่ได้ จึงเก็บต้นฉบับไว้ ไม่ลบ" };
    }
    storage.removeItem(key);
    return { status: "migrated", created };
  }, lock);
}
