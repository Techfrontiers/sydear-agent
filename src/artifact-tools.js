// Per-user Hosted Web Artifacts helpers and agent tools (browser-safe, no Node built-ins).

export const ARTIFACT_TTL_MS = 3 * 24 * 60 * 60 * 1000; // 3 days
export const MAX_ARTIFACT_BYTES = 512 * 1024; // 512 KB per artifact
export const MAX_ARTIFACTS_PER_USER = 20;
export const MAX_ARTIFACT_TITLE_CHARS = 120;

const CONTROL_CHARS = /[\u0000-\u001F\u007F]/g;

function httpErr(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

export function normalizeArtifactTitle(raw) {
  if (typeof raw !== "string") throw httpErr(400, "กรุณาระบุชื่อตัวอย่างเว็บ");
  const clean = raw.replace(CONTROL_CHARS, "").replace(/\s+/g, " ").trim();
  if (!clean) throw httpErr(400, "กรุณาระบุชื่อตัวอย่างเว็บ");
  return Array.from(clean).slice(0, MAX_ARTIFACT_TITLE_CHARS).join("");
}

export function validateArtifactHtml(raw) {
  if (typeof raw !== "string" || !raw.trim()) {
    throw httpErr(400, "กรุณาระบุโค้ด HTML ของตัวอย่างเว็บ");
  }
  const bytes = new TextEncoder().encode(raw).length;
  if (bytes > MAX_ARTIFACT_BYTES) {
    throw httpErr(413, "ตัวอย่างเว็บมีขนาดเกิน 512 KB ไม่สามารถเผยแพร่ได้");
  }
  return { html: raw, sizeBytes: bytes };
}

export function formatRemainingTtl(expiresAt, now = Date.now()) {
  const exp = Number(expiresAt) || 0;
  if (!exp) return "";
  const diff = exp - now;
  if (diff <= 0) return "หมดอายุแล้ว";
  const mins = Math.ceil(diff / 60_000);
  if (mins < 60) return `เหลือ ${mins} นาที`;
  const hours = Math.ceil(diff / 3_600_000);
  if (hours < 24) return `เหลือ ${hours} ชม.`;
  const days = Math.ceil(diff / 86_400_000);
  return `เหลือ ${days} วัน`;
}

/**
 * Registers 3 hosted Web Artifact tools on a ToolRegistry:
 *   - artifact_publish (local, auto-approved)
 *   - artifact_list    (local, readOnly)
 *   - artifact_delete  (self, requires user confirmation)
 */
export function registerArtifactTools(registry, options = {}) {
  const {
    listArtifacts = null,
    publishArtifact = null,
    deleteArtifact = null,
    onArtifactCreated = null,
    onArtifactDeleted = null,
  } = options;

  const configured = typeof publishArtifact === "function";

  function notConfigured() {
    return JSON.stringify({
      ok: false,
      error: "ฟีเจอร์ตัวอย่างเว็บ (Artifact) ต้องเข้าสู่ระบบ SYDEAR Agent Core ก่อนใช้งาน",
    });
  }

  registry.register("artifact_publish", {
    name: "artifact_publish",
    description: "Publish standalone HTML/CSS/JS web preview (3-day link)",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: "Short page title" },
        html: { type: "string", description: "Complete standalone HTML document" },
      },
      required: ["title", "html"],
      additionalProperties: false,
    },
  }, async (args = {}) => {
    if (!configured) return notConfigured();
    try {
      const title = normalizeArtifactTitle(args.title);
      const { html } = validateArtifactHtml(args.html);
      const res = await publishArtifact({ title, html });
      const artifact = res?.artifact || res;
      if (typeof onArtifactCreated === "function" && artifact) {
        try { onArtifactCreated(artifact); } catch { /* non-fatal */ }
      }
      return JSON.stringify({
        ok: true,
        id: artifact.id,
        title: artifact.title,
        url: artifact.url || "",
        size_bytes: artifact.size_bytes,
        expires_at: artifact.expires_at,
        ttl_note: "ตัวอย่างเว็บนี้มีอายุ 3 วัน และจะถูกลบอัตโนมัติเมื่อครบกำหนด",
      });
    } catch (err) {
      return JSON.stringify({ ok: false, error: err?.message || "เผยแพร่ตัวอย่างเว็บไม่สำเร็จ" });
    }
  }, { kind: "local" });

  registry.register("artifact_list", {
    name: "artifact_list",
    description: "List active hosted web previews",
    parameters: { type: "object", properties: {}, additionalProperties: false },
  }, async () => {
    if (typeof listArtifacts !== "function") return notConfigured();
    try {
      const res = await listArtifacts();
      const artifacts = Array.isArray(res) ? res : (Array.isArray(res?.artifacts) ? res.artifacts : []);
      return JSON.stringify({
        ok: true,
        count: artifacts.length,
        artifacts: artifacts.map(a => ({
          id: a.id,
          title: a.title,
          url: a.url || "",
          size_bytes: a.size_bytes,
          expires_at: a.expires_at,
        })),
      });
    } catch (err) {
      return JSON.stringify({ ok: false, error: err?.message || "ไม่สามารถดูรายการตัวอย่างเว็บได้" });
    }
  }, { kind: "local", readOnly: true });

  registry.register("artifact_delete", {
    name: "artifact_delete",
    description: "Delete a hosted web preview by id",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "Artifact id" },
      },
      required: ["id"],
      additionalProperties: false,
    },
  }, async (args = {}) => {
    if (typeof deleteArtifact !== "function") return notConfigured();
    const id = String(args.id || "").trim();
    if (!id) return JSON.stringify({ ok: false, error: "กรุณาระบุรหัสตัวอย่างเว็บที่ต้องการลบ" });
    try {
      const res = await deleteArtifact(id);
      if (res && res.deleted === false) {
        return JSON.stringify({ ok: false, error: "ไม่พบตัวอย่างเว็บที่ต้องการลบ" });
      }
      if (typeof onArtifactDeleted === "function") {
        try { onArtifactDeleted({ id }); } catch { /* non-fatal */ }
      }
      return JSON.stringify({ ok: true, deleted: true, id });
    } catch (err) {
      return JSON.stringify({ ok: false, error: err?.message || "ลบตัวอย่างเว็บไม่สำเร็จ" });
    }
  }, { kind: "self" });
}
