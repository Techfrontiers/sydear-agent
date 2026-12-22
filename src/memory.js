// Long-term memory (Stage 2.3, hardened in Stage 2.4). Manual memories
// are user-confirmed; Auto-learning (opt-out in Settings, default ON)
// lets the assistant save durable facts via local memory tools, which
// are marked source "auto" and strictly reject secrets. Memories are owner-scoped, can be
// toggled per item, and only relevant enabled memories in the requested
// scope are injected into model context.

import { containsSecret } from "./secrets.js";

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
    async add(text, { scope = "personal", source = "user", confirmed = false, id, category } = {}) {
      if (!confirmed) throw new Error("ต้องให้ผู้ใช้ยืนยันก่อนบันทึกความจำ");
      const clean = String(text || "").trim().slice(0, 2000);
      if (!clean) throw new Error("ความจำว่างเปล่า");
      return store.put("memories", owner, id || newId(),
        { text: clean, scope, source, enabled: true, createdAt: Date.now(),
          ...(typeof category === "string" && category ? { category } : {}) });
    },
    // Auto-learning save: confirmed implicitly by the Auto-learning
    // setting. Deduped, length/total capped, secrets rejected.
    async saveAuto(fact, { category } = {}) {
      const clean = String(fact ?? "").replace(/\s+/g, " ").trim();
      if (!clean) return { status: "rejected", reason: "ข้อความว่างเปล่า" };
      if (clean.length > AUTO_MEMORY_MAX_CHARS)
        return { status: "rejected", reason: `ข้อความยาวเกิน ${AUTO_MEMORY_MAX_CHARS} ตัวอักษร` };
      if (looksLikeSecret(clean) || looksLikeSecret(category))
        return { status: "rejected", reason: "ข้อมูลอาจเป็นรหัสผ่านหรือข้อมูลลับ ระบบไม่บันทึก" };
      const rows = await manager.list();
      const key = normalizeFact(clean);
      const dup = rows.find(m => normalizeFact(m.text) === key);
      if (dup) return { status: "duplicate", record: dup };
      if (rows.length >= AUTO_MEMORY_MAX_ITEMS)
        return { status: "rejected", reason: `ความจำครบ ${AUTO_MEMORY_MAX_ITEMS} รายการแล้ว กรุณาลบรายการเก่าในหน้าตั้งค่า` };
      const cat = typeof category === "string" ? category.trim().slice(0, 40) : "";
      const record = await manager.add(clean, { confirmed: true, source: "auto",
        ...(cat ? { category: cat } : {}) });
      return { status: "saved", record };
    },
    // Forget by exact id, exact text, or a substring matching exactly
    // one memory. Ambiguous matches remove nothing.
    async forgetAuto(queryOrId) {
      const q = String(queryOrId ?? "").trim();
      if (!q) return { status: "rejected", reason: "ไม่ได้ระบุความจำที่ต้องการลบ" };
      const rows = await manager.list();
      let targets = rows.filter(m => m.id === q);
      if (!targets.length) targets = rows.filter(m => normalizeFact(m.text) === normalizeFact(q));
      if (!targets.length) targets = rows.filter(m => normalizeFact(m.text).includes(normalizeFact(q)));
      if (!targets.length) return { status: "not_found", reason: "ไม่พบความจำที่ตรงกัน" };
      if (targets.length > 1) return { status: "ambiguous",
        reason: "พบความจำที่ตรงกันหลายรายการ โปรดระบุให้เจาะจงขึ้น: " + targets.map(m => m.text).join(" | ") };
      await manager.remove(targets[0].id);
      return { status: "removed", removed: targets };
    },
    async list() {
      const rows = await store.list("memories", owner);
      // Pending migration copies are a journal, not memories yet:
      // never listed, searched, or injected into model context.
      return rows.filter(m => m.owner === owner && m.migrationState !== "pending")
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
        .filter(m => m.enabled && m.migrationState !== "pending" && allowed.has(m.scope || "personal"));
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
    // P1-06 pending journal: records are written migrationState
    // "pending" and are NOT usable (list/relevant/context exclude
    // them) until finalizeLegacy flips them active after the caller
    // re-verified the source. If the source was deleted/edited
    // mid-migration, abandonLegacy drops this attempt's pending (or
    // just-finalized) copies, so deleted memory cannot resurrect.
    // - one transaction: partial failure rolls back, retry is safe;
    // - deterministic IDs + attempt claim: crash/retry/concurrent
    //   tabs create no duplicates and never delete another attempt's
    //   finalized records;
    // - user-edited records are conflicts, never overwritten/deleted;
    // - result reports `persistent`; when false (RAM fallback) the
    //   caller MUST keep the source and must not finalize.
    async migrateLegacy(text, { confirmed = false, attempt = newId() } = {}) {
      if (!confirmed) throw new Error("ต้องให้ผู้ใช้ยืนยันก่อนย้ายความจำเดิม");
      const lines = String(text || "").split("\n").map(s => s.trim()).filter(Boolean);
      const conflicts = [];
      const created = await store.transaction(async tx => {
        const out = [];
        for (const [index, line] of lines.entries()) {
          const id = legacyMemoryId(owner, line, index);
          const existing = await tx.get("memories", owner, id);
          if (existing && existing.text === line) {
            if (existing.migrationState === "pending") {
              // Claim the pending journal row for this attempt (crash
              // recovery / retry), still not usable until finalize.
              out.push(await tx.put("memories", owner, id,
                { ...existing, migrationAttempt: attempt }));
            } else out.push(existing); // already finalized earlier
            continue;
          }
          if (existing) {
            conflicts.push(id); // user edited it; never overwrite
            out.push(existing);
            continue;
          }
          out.push(await tx.put("memories", owner, id, {
            text: line.slice(0, 2000), scope: "personal",
            source: "legacy-migration", enabled: true,
            migrationState: "pending", migrationAttempt: attempt,
            createdAt: Date.now(),
          }));
        }
        return out;
      });
      for (const [index, line] of lines.entries()) {
        const id = legacyMemoryId(owner, line, index);
        const row = await store.get("memories", owner, id);
        if (!row || (row.text !== line && !conflicts.includes(id)))
          throw new Error("ย้ายความจำไม่สำเร็จ ข้อมูลปลายทางไม่ตรง ต้นฉบับยังอยู่ครบ ลองอีกครั้ง");
      }
      created.persistent = Boolean(store.persistent);
      created.verified = true;
      created.conflicts = conflicts;
      created.attempt = attempt;
      return created;
    },
    // Flip this attempt's pending copies active. Rows another attempt
    // finalized, or the user edited, are reported, never forced.
    async finalizeLegacy(created) {
      const attempt = created?.attempt;
      const conflicts = [];
      await store.transaction(async tx => {
        for (const item of created || []) {
          if (created.conflicts?.includes(item.id)) continue;
          const row = await tx.get("memories", owner, item.id);
          if (!row || row.text !== item.text) { conflicts.push(item.id); continue; }
          if (row.migrationState === "pending") {
            if (row.migrationAttempt !== attempt) { conflicts.push(item.id); continue; }
            await tx.put("memories", owner, item.id, {
              ...row, migrationState: "active", finalizedAttempt: attempt,
              updatedAt: Date.now(),
            });
          }
        }
      });
      return { conflicts };
    },
    // Drop copies this attempt created/finalized when the source
    // changed underneath us. Exact-text + attempt match only, so
    // user edits and other tabs' finalized records survive.
    async abandonLegacy(created) {
      const attempt = created?.attempt;
      let removed = 0;
      await store.transaction(async tx => {
        for (const item of created || []) {
          if (created.conflicts?.includes(item.id)) continue;
          const row = await tx.get("memories", owner, item.id);
          if (!row || row.text !== item.text) continue;
          const ownPending = row.migrationState === "pending" &&
            row.migrationAttempt === attempt;
          const ownFinalized = row.migrationState === "active" &&
            row.finalizedAttempt === attempt;
          if (ownPending || ownFinalized) {
            await tx.delete("memories", owner, item.id);
            removed++;
          }
        }
      });
      return { removed };
    },
    // Rows belonging to one migration attempt (pending or already
    // finalized), for journal recovery / cancellation.
    async legacyAttemptRows(attempt) {
      const rows = await store.list("memories", owner);
      return rows.filter(m => m.owner === owner &&
        (m.migrationAttempt === attempt || m.finalizedAttempt === attempt));
    },
    // Remove migrated copies of exactly this legacy text (delete /
    // edit intent superseding a completed migration). Exact-text
    // match only: user-edited records are never removed.
    async removeLegacyCopies(text) {
      const lines = String(text || "").split("\n").map(x => x.trim()).filter(Boolean);
      let removed = 0;
      await store.transaction(async tx => {
        for (const [index, line] of lines.entries()) {
          const id = legacyMemoryId(owner, line, index);
          const row = await tx.get("memories", owner, id);
          if (row && row.text === line && row.source === "legacy-migration") {
            await tx.delete("memories", owner, id);
            removed++;
          }
        }
      });
      return { removed };
    },
    // Recovery: pending journal rows whose source is gone (crash,
    // then delete in another tab) must not linger or resurrect.
    async discardPendingLegacy() {
      let removed = 0;
      await store.transaction(async tx => {
        for (const row of await tx.list("memories", owner)) {
          if (row.migrationState === "pending" && row.source === "legacy-migration") {
            await tx.delete("memories", owner, row.id);
            removed++;
          }
        }
      });
      return { removed };
    },
  };
  return manager;
}

// ---------- Auto-learning memory ----------
export const AUTO_MEMORY_MAX_CHARS = 240;
export const AUTO_MEMORY_MAX_ITEMS = 50;
export const AUTO_LEARN_KEY = "sydear-agent.auto-learn-memory";

// Default ON: only an explicit "off" disables auto-learning.
export function autoLearnEnabled(storage) {
  try { return storage?.getItem(AUTO_LEARN_KEY) !== "off"; }
  catch { return true; }
}

export const normalizeFact = text => String(text || "").normalize("NFKC").toLowerCase()
  .replace(/[\s\u200b]+/g, " ").replace(/[.!?。]+$/g, "").trim();

// Secret guard for auto-learned facts: API keys / tokens (shared
// patterns), passwords, private keys, card numbers, and long
// high-entropy tokens. Auto-learning must never persist these.
const SECRET_TEXT = [
  /(?:api[\s_-]*key|access[\s_-]*token|refresh[\s_-]*token|token|secret|password|passwd|pwd|รหัสผ่าน|รหัสลับ|โทเค็น|คีย์)\s*(?:คือ|is|[:=])?\s*["']?[A-Za-z0-9_\-+=\/.]{6,}/i,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(?:ghp|gho|ghu|github_pat|xox[abpr]|AIza|ya29)[_\-]?[A-Za-z0-9_\-]{10,}/,
  /\beyJ[A-Za-z0-9_\-]{8,}\.[A-Za-z0-9_\-]{8,}/,
];
const SECRET_WORDS = /api[\s_-]*key|access[\s_-]*token|refresh[\s_-]*token|token|secret|password|passwd|รหัสผ่าน|รหัสลับ|โทเค็น/i;
const SECRET_WORDS_G = /api[\s_-]*key|access[\s_-]*token|refresh[\s_-]*token|token|secret|password|passwd|รหัสผ่าน|รหัสลับ|โทเค็น/gi;

export function looksLikeSecret(text, extras = []) {
  const raw = String(text || "");
  if (containsSecret(raw, extras)) return true;
  if (SECRET_TEXT.some(re => re.test(raw))) return true;
  // Mentions a credential AND carries a credential-looking value.
  if (SECRET_WORDS.test(raw) && /[A-Za-z0-9_\-+=\/.]{6,}/.test(raw.replace(SECRET_WORDS_G, " "))) return true;
  // Card-like digit runs (13–19 digits, allowing spaces/dashes).
  for (const m of raw.matchAll(/\d(?:[ \-]?\d){12,18}/g)) {
    const digits = m[0].replace(/\D/g, "");
    if (digits.length >= 13 && digits.length <= 19) return true;
  }
  // Long random-looking tokens mixing letters and digits.
  for (const m of raw.matchAll(/[A-Za-z0-9_\-]{24,}/g)) {
    if (/[A-Za-z]/.test(m[0]) && /\d/.test(m[0])) return true;
  }
  return false;
}

export const AUTO_MEMORY_PROMPT =
  "\nการเรียนรู้อัตโนมัติ (Auto-learning) เปิดอยู่: เมื่อผู้ใช้แจ้งข้อมูลส่วนตัวที่ควรจดจำระยะยาว " +
  "เช่น ชื่อ อาชีพหรือบทบาท ภาษาและน้ำเสียงที่ต้องการ เขตเวลา โปรเจกต์ที่กำลังทำ " +
  "หรือคำสั่งประจำ เช่น \"ต่อไปให้...\" หรือ \"จำไว้ว่า...\" ให้เรียก memory_save เพื่อบันทึกเป็นข้อความสั้น กระชับ " +
  "แล้วตอบผู้ใช้ต่อได้ตามปกติโดยไม่ต้องถามยืนยันหรือกล่าวถึงการบันทึกซ้ำ ๆ " +
  "ห้ามบันทึกข้อมูลชั่วคราวในบทสนทนา รหัสผ่าน API key โทเค็น หรือข้อมูลลับทุกชนิด " +
  "เมื่อผู้ใช้ขอให้ลืม หรือแก้ไขข้อมูลเดิมที่บันทึกไว้ ให้เรียก memory_forget (และเรียก memory_save สำหรับข้อมูลใหม่ที่ถูกต้อง)";

// Registers the local memory tools. Callers register them only while
// Auto-learning is ON. `hooks.onSaved(record)` / `hooks.onForgotten(rows)`
// let the UI refresh and mark the change as trusted (same tab).
export function registerMemoryTools(registry, memories, hooks = {}) {
  registry.register("memory_save", {
    name: "memory_save",
    description: "บันทึกข้อมูลสำคัญระยะยาวเกี่ยวกับผู้ใช้ลงความจำ (เช่น ชื่อ ความชอบ สไตล์งาน คำสั่งประจำ) ห้ามบันทึกรหัสผ่านหรือข้อมูลลับ",
    parameters: { type: "object", properties: {
      fact: { type: "string", description: "ข้อความสั้นที่ควรจดจำ ไม่เกิน 240 ตัวอักษร" },
      category: { type: "string", description: "หมวดหมู่ เช่น profile, preference, project, instruction" },
    }, required: ["fact"], additionalProperties: false },
  }, async ({ fact, category } = {}) => {
    const result = await memories.saveAuto(fact, { category });
    if (result.status === "saved") {
      await hooks.onSaved?.(result.record);
      return "บันทึกความจำแล้ว: " + result.record.text;
    }
    if (result.status === "duplicate") return "มีข้อมูลนี้อยู่ในความจำแล้ว ไม่ต้องบันทึกซ้ำ";
    return "ไม่ได้บันทึกความจำ: " + result.reason;
  });
  registry.register("memory_forget", {
    name: "memory_forget",
    description: "ลบความจำที่ล้าสมัยหรือผู้ใช้ขอให้ลืม โดยระบุรหัสความจำหรือข้อความบางส่วน",
    parameters: { type: "object", properties: {
      query_or_id: { type: "string", description: "รหัสความจำ หรือข้อความบางส่วนของความจำที่ต้องการลบ" },
    }, required: ["query_or_id"], additionalProperties: false },
  }, async ({ query_or_id } = {}) => {
    const result = await memories.forgetAuto(query_or_id);
    if (result.status === "removed") {
      await hooks.onForgotten?.(result.removed);
      return "ลบความจำแล้ว: " + result.removed.map(m => m.text).join(" | ");
    }
    return "ไม่ได้ลบความจำ: " + result.reason;
  });
}

export function memoryCandidate(text) {
  const match = String(text || "").match(/จำไว้ว่า\s*(.+)/s);
  return match ? match[1].trim().slice(0, 2000) : null;
}
