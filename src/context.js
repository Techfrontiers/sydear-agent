// Shared context builder (Stage 2.4, P1-03). The memory preview in the
// UI and the actual gateway request MUST be built by this one function
// with the same query, so what the user sees is exactly what is sent.
// Legacy free-text memory is included through the same path (and shown
// in the preview), deduplicated against migrated memory records.

export async function buildContext({
  memories, query, legacyText = "", scopes = ["personal"],
  baseSystem = "", skillsPrompt = "",
}) {
  const ctx = await memories.contextFor(query, { scopes });
  const known = new Set(ctx.memories.map(m => m.text.trim()));
  const legacyLines = String(legacyText || "").split("\n")
    .map(s => s.trim()).filter(line => line && !known.has(line));
  const legacy = legacyLines.join("\n");
  const memoryText = (legacy ? "\nความจำผู้ใช้: " + legacy : "") + ctx.text;
  const previewLines = [
    ...legacyLines.map(line => "- " + line + " (ความจำเดิม)"),
    ...ctx.memories.map(m => "- " + m.text),
  ];
  return {
    memories: ctx.memories,
    legacyLines,
    memoryText,
    system: baseSystem + skillsPrompt + memoryText,
    previewText: previewLines.length ? previewLines.join("\n") : "ไม่มี",
  };
}
