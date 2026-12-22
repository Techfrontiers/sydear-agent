// Skills loader & per-user Skills Library helpers.
// Browser-safe (no Node built-ins).

const BUNDLED = ["hello-thai", "clock"];

export const MAX_SKILLS_PER_USER = 50;
export const SKILL_NAME_MAX_CHARS = 80;
export const SKILL_SLUG_MAX_CHARS = 48;
export const SKILL_DESC_MAX_CHARS = 240;
export const SKILL_INSTRUCTIONS_MAX_CHARS = 8000;
export const USER_SKILLS_PROMPT_MAX_CHARS = 4000;

export async function loadBundledSkills() {
  const skills = [];
  for (const name of BUNDLED) {
    try {
      const res = await fetch(`skills/${name}/skill.json`);
      if (!res.ok) continue;
      const skill = await res.json();
      if (skill?.name === name && typeof skill.title === "string" &&
          typeof skill.description === "string" &&
          (skill.systemPrompt === undefined || typeof skill.systemPrompt === "string"))
        skills.push(skill);
    } catch { /* skill missing is not fatal */ }
  }
  return skills;
}

/** Combine enabled bundled skills into one system prompt block. */
export function skillsSystemPrompt(skills) {
  const parts = skills.map((s) => s.systemPrompt).filter(Boolean);
  return parts.length ? `\n\n[สกิลที่เปิดใช้]\n${parts.join("\n")}` : "";
}

/** Normalize an arbitrary string into a kebab-case skill slug (a-z0-9-). */
export function normalizeSkillSlug(raw, fallback = "") {
  const clean = String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/^\/+/, "")
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, SKILL_SLUG_MAX_CHARS)
    .replace(/-+$/g, "");
  if (clean) return clean;
  if (fallback) {
    const fb = String(fallback)
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, SKILL_SLUG_MAX_CHARS)
      .replace(/-+$/g, "");
    if (fb) return fb;
  }
  return "";
}

export function isValidSkillSlug(slug) {
  return typeof slug === "string" &&
    slug.length >= 1 &&
    slug.length <= SKILL_SLUG_MAX_CHARS &&
    /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug);
}

/** Parse an explicit /slug prefix from a chat message, e.g. "/daily-report สรุปยอดวันนี้". */
export function extractSkillSlashCommand(text) {
  const trimmed = String(text ?? "").trim();
  const match = trimmed.match(/^\/([a-z0-9][a-z0-9-]{0,47})(?:\s+([\s\S]*))?$/i);
  if (!match) return null;
  const slug = match[1].toLowerCase();
  if (!isValidSkillSlug(slug)) return null;
  return { slug, rest: String(match[2] || "").trim() };
}

/**
 * Build a concise system-prompt section for user-defined skills.
 * - If activeSlug matches an enabled skill, its full instructions are prioritized.
 * - General enabled skills are included concisely within maxChars.
 */
export function userSkillsSystemPrompt(
  userSkills,
  { activeSlug = null, maxChars = USER_SKILLS_PROMPT_MAX_CHARS } = {},
) {
  const enabled = Array.isArray(userSkills)
    ? userSkills.filter((s) => s && s.enabled !== false && typeof s.instructions === "string" && s.instructions.trim())
    : [];
  if (!enabled.length) return "";

  const normalizedActive = activeSlug ? String(activeSlug).trim().toLowerCase() : "";
  const active = normalizedActive
    ? enabled.find((s) => String(s.slug || "").toLowerCase() === normalizedActive)
    : null;

  const sections = [];

  if (active) {
    const header = `[ทักษะที่ผู้ใช้เรียกใช้: /${active.slug} — ${active.name}]`;
    const desc = active.description ? `คำอธิบาย: ${active.description}\n` : "";
    const body = `กรุณาปฏิบัติตามขั้นตอนและแนวทางของทักษะนี้เป็นหลักสำหรับคำตอบรอบนี้:\n${active.instructions.trim()}`;
    sections.push(`${header}\n${desc}${body}`);
  }

  const others = active ? enabled.filter((s) => s !== active) : enabled;
  if (others.length) {
    const header = "[คลังทักษะของผู้ใช้]\nผู้ใช้มีทักษะที่บันทึกไว้และเปิดใช้งานอยู่ สามารถนำแนวทางไปใช้เมื่อตรงกับคำขอ หรือเมื่อผู้ใช้พิมพ์ /slug นำหน้า:";
    let used = header.length;
    const lines = [header];
    const perSkillSnippet = others.length > 6 ? 260 : 500;
    for (const s of others) {
      const descPart = s.description ? ` — ${s.description.trim()}` : "";
      const rawInstr = s.instructions.replace(/\s+/g, " ").trim();
      const snippet = rawInstr.length > perSkillSnippet
        ? rawInstr.slice(0, perSkillSnippet - 1) + "…"
        : rawInstr;
      const line = `- /${s.slug} (${s.name})${descPart}: ${snippet}`;
      if (used + line.length + 1 > maxChars) {
        const shortLine = `- /${s.slug} (${s.name})${descPart}`;
        if (used + shortLine.length + 1 <= maxChars) {
          lines.push(shortLine);
          used += shortLine.length + 1;
        }
        break;
      }
      lines.push(line);
      used += line.length + 1;
    }
    if (lines.length > 1) sections.push(lines.join("\n"));
  }

  return sections.length ? `\n\n${sections.join("\n\n")}` : "";
}

// Only trusted, bundled implementations may execute in the browser.
export function registerClock(registry) {
  registry.register("local_clock", {
    name: "local_clock", description: "Current date and time, default Asia/Bangkok",
    parameters: { type: "object", properties: {
      timezone: { type: "string", description: "IANA time zone" },
    }, additionalProperties: false },
  }, ({ timezone = "Asia/Bangkok" }) => new Intl.DateTimeFormat("en-GB", {
    dateStyle: "full", timeStyle: "long", timeZone: timezone,
  }).format(new Date()));
}
