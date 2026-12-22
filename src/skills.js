// Skills loader. A skill is a folder under skills/ with a skill.json:
// { name, title, description, version, systemPrompt, tools: [...] }
// Enabled skills contribute their systemPrompt to the agent and may declare
// tools. Registry/install-from-URL comes later; v0.1 ships bundled skills.

const BUNDLED = ["hello-thai", "clock"];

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

/** Combine enabled skills into one system prompt block. */
export function skillsSystemPrompt(skills) {
  const parts = skills.map((s) => s.systemPrompt).filter(Boolean);
  return parts.length ? `\n\n[สกิลที่เปิดใช้]\n${parts.join("\n")}` : "";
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
