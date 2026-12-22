// Cross-tab-safe legacy memory migration (P1-04, P1-06).
//
// Flow: snapshot source -> write PENDING journal copies (not usable,
// never in model context) -> re-read source -> finalize copies active
// -> re-read source again -> delete source. If the source was edited
// or deleted at any checkpoint, this attempt's copies are abandoned
// (exact-text + attempt match only), so deleted memory cannot
// resurrect and user edits / other tabs' records are never touched.
// The sequence runs under a cross-tab lock where Web Locks exist;
// without them the snapshot checks + attempt ownership still hold.
// Volatile storage (RAM fallback) never finalizes or deletes source:
// the legacy text itself remains the usable copy until a persistent
// store is available. Empty source triggers orphan-pending recovery
// (crash before finalize, then source deleted in another tab).

export const LEGACY_LOCK_NAME = "sydear-agent.legacy-memory";

export function withLegacyLock(fn, lock) {
  if (lock) return lock(fn);
  const locks = globalThis.navigator?.locks;
  if (locks?.request) return locks.request(LEGACY_LOCK_NAME, fn);
  return fn(); // no Web Locks: snapshot + attempt checks still apply
}

export async function migrateLegacyMemory({ memories, storage, key, lock } = {}) {
  return withLegacyLock(async () => {
    const snapshot = storage.getItem(key) || "";
    if (!snapshot.trim()) {
      await memories.discardPendingLegacy?.();
      return { status: "empty", created: [] };
    }
    const created = await memories.migrateLegacy(snapshot, { confirmed: true });
    const abandon = async () => { await memories.abandonLegacy?.(created); };
    if ((storage.getItem(key) || "") !== snapshot) {
      await abandon();
      return { status: "conflict", created,
        message: "ความจำเดิมถูกแก้ไขหรือลบจากแท็บอื่นระหว่างย้าย จึงไม่เปิดใช้สำเนาที่ย้ายและเก็บต้นฉบับล่าสุดไว้ กดย้ายอีกครั้งเพื่อรวมข้อมูลล่าสุด" };
    }
    if (created.conflicts?.length) {
      await abandon();
      return { status: "conflict", created,
        message: "มีความจำที่ผู้ใช้แก้ไขไปแล้ว จึงไม่เขียนทับและเก็บต้นฉบับไว้ ตรวจรายการความจำก่อนย้ายอีกครั้ง" };
    }
    if (!created.persistent || !created.verified) {
      // Pending copies stay invisible; legacy text remains usable.
      return { status: "volatile", created,
        message: "ที่เก็บถาวรใช้ไม่ได้ จึงยังไม่เปิดใช้สำเนาที่ย้ายและเก็บต้นฉบับไว้ ไม่ลบ" };
    }
    const finalized = await memories.finalizeLegacy(created);
    if (finalized.conflicts?.length) {
      await abandon();
      return { status: "conflict", created,
        message: "ความจำปลายทางเปลี่ยนไประหว่างย้าย จึงไม่เปิดใช้สำเนารอบนี้และเก็บต้นฉบับไว้ ลองย้ายอีกครั้ง" };
    }
    if ((storage.getItem(key) || "") !== snapshot) {
      // Deleted/edited during finalize: withdraw this attempt's
      // just-finalized copies before they can be sent anywhere.
      await abandon();
      return { status: "conflict", created,
        message: "ความจำเดิมถูกแก้ไขหรือลบจากแท็บอื่นระหว่างย้าย จึงถอนสำเนารอบนี้ออกและเก็บต้นฉบับล่าสุดไว้" };
    }
    storage.removeItem(key);
    return { status: "migrated", created };
  }, lock);
}
