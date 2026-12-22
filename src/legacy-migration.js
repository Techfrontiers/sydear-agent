// Cross-tab-safe legacy memory migration (P1-04, P1-06, Final
// Verification).
//
// Ordering is the safety property: copies are written PENDING
// (never listed, searched, or sent), the source is re-verified, a
// journal marker is recorded, the source is removed, and only then
// are copies activated. No tab can read or send a migrated copy
// before final source verification completes, because activation
// is the last step. If the source was edited/deleted at any
// checkpoint before removal, this attempt's pending copies are
// abandoned and nothing was ever usable.
//
// Crash windows:
// - before journal: pending + source present -> retry claims rows.
// - journal + source present: retry resumes the same attempt.
// - journal + source gone (crash after removal, before/during
//   activation): recovery finalizes the journal attempt once.
// - activation done, journal not yet cleared: recovery sees active
//   rows for the attempt and just clears the journal.
// - no journal + source gone: pending orphans are discarded, so a
//   user deletion after a crash cannot resurrect.
// Volatile storage (RAM fallback) never journals, activates, or
// deletes the source. The attempt ID is derived from the snapshot
// content, so concurrent tabs migrating the same source share one
// attempt instead of stealing each other's journal rows. The whole
// sequence runs under a cross-tab lock where Web Locks exist;
// legacy save/delete (saveLegacyMemory) takes the same lock, so a
// delete/edit intent queued during migration supersedes the copies
// afterwards instead of being lost. Without Web Locks the snapshot
// + journal checks still prevent resurrection through the UI save
// path (which cancels an in-flight journal), with a residual
// micro-window documented in docs/data-integrity.md.

export const LEGACY_LOCK_NAME = "sydear-agent.legacy-memory";

export function withLegacyLock(fn, lock) {
  if (lock) return lock(fn);
  const locks = globalThis.navigator?.locks;
  if (locks?.request) return locks.request(LEGACY_LOCK_NAME, fn);
  return fn(); // no Web Locks: snapshot + journal checks still apply
}

const journalKey = key => key + ".migration-journal";

function readJournal(storage, key) {
  try {
    const raw = storage.getItem(journalKey(key));
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed?.attempt ? parsed : null;
  } catch { return null; }
}

async function attemptFor(snapshot) {
  try {
    const digest = await globalThis.crypto.subtle.digest(
      "SHA-256", new TextEncoder().encode(snapshot));
    return "legacy-" + [...new Uint8Array(digest)]
      .map(b => b.toString(16).padStart(2, "0")).join("").slice(0, 32);
  } catch {
    let h = 5381;
    for (let i = 0; i < snapshot.length; i++)
      h = ((h << 5) + h + snapshot.charCodeAt(i)) >>> 0;
    return "legacy-" + h.toString(16) + "-" + snapshot.length;
  }
}

async function abandonAttempt(memories, attempt) {
  const rows = await memories.legacyAttemptRows?.(attempt) || [];
  if (!rows.length) return { removed: 0 };
  const created = rows.map(r => ({ id: r.id, text: r.text }));
  created.attempt = attempt;
  created.conflicts = [];
  return memories.abandonLegacy(created);
}

export async function migrateLegacyMemory({ memories, storage, key, lock } = {}) {
  return withLegacyLock(async () => {
    const snapshot = storage.getItem(key) || "";
    if (!snapshot.trim()) {
      const journal = readJournal(storage, key);
      if (!journal) {
        await memories.discardPendingLegacy?.();
        return { status: "empty", created: [] };
      }
      // Crash after source removal: finish the journal attempt.
      const rows = await memories.legacyAttemptRows?.(journal.attempt) || [];
      if (!rows.length) {
        storage.removeItem(journalKey(key));
        return { status: "empty", created: [] };
      }
      const created = rows.map(r => ({ id: r.id, text: r.text }));
      created.attempt = journal.attempt;
      created.conflicts = [];
      const finalized = await memories.finalizeLegacy(created);
      if (finalized.conflicts?.length) {
        // Keep the journal: data is pending and unsendable, not lost.
        return { status: "conflict", created,
          message: "การย้ายความจำรอบก่อนยังไม่สมบูรณ์ สำเนายังไม่ถูกเปิดใช้ ลองย้ายอีกครั้ง" };
      }
      storage.removeItem(journalKey(key));
      return { status: "migrated", created, recovered: true };
    }

    const attempt = await attemptFor(snapshot);
    const created = await memories.migrateLegacy(snapshot,
      { confirmed: true, attempt });
    const abandon = async () => { await memories.abandonLegacy?.(created); };
    const sourceChanged = () => (storage.getItem(key) || "") !== snapshot;

    if (sourceChanged()) {
      const journal = readJournal(storage, key);
      const rows = await memories.legacyAttemptRows?.(attempt) || [];
      if (!storage.getItem(key) &&
          rows.some(r => r.migrationState === "active")) {
        // Concurrent tab already finalized this snapshot.
        return { status: "migrated", created };
      }
      if (!storage.getItem(key) && journal?.attempt === attempt) {
        // Another tab is finalizing this same snapshot; do not
        // abandon its rows. Recovery on next call completes it.
        return { status: "in-progress", created,
          message: "อีกแท็บกำลังย้ายความจำชุดเดียวกันอยู่" };
      }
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
      return { status: "volatile", created,
        message: "ที่เก็บถาวรใช้ไม่ได้ จึงยังไม่เปิดใช้สำเนาที่ย้ายและเก็บต้นฉบับไว้ ไม่ลบ" };
    }

    // Journal first, re-verify, remove source, THEN activate.
    storage.setItem(journalKey(key),
      JSON.stringify({ attempt, snapshot }));
    if (sourceChanged()) {
      await abandon();
      if (readJournal(storage, key)?.attempt === attempt)
        storage.removeItem(journalKey(key));
      return { status: "conflict", created,
        message: "ความจำเดิมถูกแก้ไขหรือลบจากแท็บอื่นระหว่างย้าย จึงไม่เปิดใช้สำเนาที่ย้ายและเก็บต้นฉบับล่าสุดไว้" };
    }
    storage.removeItem(key);
    const finalized = await memories.finalizeLegacy(created);
    if (finalized.conflicts?.length) {
      // Source already removed by us; keep journal for recovery
      // instead of abandoning (which could lose the only copy).
      return { status: "conflict", created,
        message: "การย้ายความจำยังไม่สมบูรณ์ สำเนายังไม่ถูกเปิดใช้และต้นฉบับถูกลบแล้ว กดย้ายอีกครั้งเพื่อกู้คืน" };
    }
    storage.removeItem(journalKey(key));
    return { status: "migrated", created };
  }, lock);
}

// Legacy save/delete from the UI. Takes the migration lock so an
// intent queued while another tab migrates is applied afterwards
// and supersedes the migrated copies instead of being lost.
// intentSource is the source text when the user clicked save.
export async function saveLegacyMemory({
  memories, storage, key, value, intentSource = "", lock,
} = {}) {
  return withLegacyLock(async () => {
    const clean = String(value || "").trim();
    const journal = readJournal(storage, key);
    if (journal) {
      // Save/delete supersedes an in-flight migration (also the
      // no-Web-Locks path: cancelling the journal attempt prevents
      // the other tab from activating copies afterwards).
      await abandonAttempt(memories, journal.attempt);
      storage.removeItem(journalKey(key));
    } else if (intentSource && !(storage.getItem(key) || "") &&
        clean !== intentSource.trim()) {
      // Migration completed while this save waited for the lock:
      // the user's edit/delete intent supersedes migrated copies.
      await memories.removeLegacyCopies?.(intentSource);
    }
    if (clean) storage.setItem(key, clean);
    else storage.removeItem(key);
    return { status: clean ? "saved" : "cleared" };
  }, lock);
}
