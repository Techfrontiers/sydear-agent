// Skills loader. A skill is a folder under skills/ with a skill.json:
// { name, title, description, version, systemPrompt, tools: [...] }
// Enabled skills contribute their systemPrompt to the agent and may declare
// tools. Registry/install-from-URL comes later; v0.1 ships bundled skills.

const BUNDLED = ["hello-thai"];

export async function loadBundledSkills() {
  const skills = [];
  for (const name of BUNDLED) {
    try {
      const res = await fetch(`skills/${name}/skill.json`);
      if (res.ok) skills.push(await res.json());
    } catch { /* skill missing is not fatal */ }
  }
  return skills;
}

/** Combine enabled skills into one system prompt block. */
export function skillsSystemPrompt(skills) {
  const parts = skills.map((s) => s.systemPrompt).filter(Boolean);
  return parts.length ? `\n\n[สกิลที่เปิดใช้]\n${parts.join("\n")}` : "";
}
