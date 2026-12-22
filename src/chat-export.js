// Chat history search and Markdown export. Pure and browser-safe.
import { contentImages, contentText } from "./attachments.js";
import { DEFAULT_AGENT_NAME, bangkokLabel } from "./identity.js";

const SNIPPET_RADIUS = 32;

const visibleMessages = session =>
  (Array.isArray(session?.messages) ? session.messages : [])
    .filter(m => m && (m.role === "user" || m.role === "assistant"));

function countOccurrences(haystack, needle) {
  let count = 0, at = 0;
  for (;;) {
    at = haystack.indexOf(needle, at);
    if (at < 0) return count;
    count++;
    at += needle.length;
  }
}

function snippetAround(text, index, length) {
  const start = Math.max(0, index - SNIPPET_RADIUS);
  const end = Math.min(text.length, index + length + SNIPPET_RADIUS);
  const body = text.slice(start, end).replace(/\s+/g, " ").trim();
  return (start > 0 ? "…" : "") + body + (end < text.length ? "…" : "");
}

/**
 * Case-insensitive search over session titles and message bodies (string or
 * multimodal array content). Returns [{ session, snippet, matchCount }];
 * an empty query returns every session unchanged with no snippet.
 */
export function filterSessions(sessions, query) {
  const list = Array.isArray(sessions) ? sessions : [];
  const q = String(query ?? "").trim().toLowerCase();
  if (!q) return list.map(session => ({ session, snippet: "", matchCount: 0 }));
  const out = [];
  for (const session of list) {
    let matchCount = countOccurrences(String(session?.title ?? "").toLowerCase(), q);
    let snippet = "";
    for (const message of visibleMessages(session)) {
      const text = contentText(message.content);
      const lower = text.toLowerCase();
      const found = lower.indexOf(q);
      if (found < 0) continue;
      matchCount += countOccurrences(lower, q);
      if (!snippet) snippet = snippetAround(text, found, q.length);
    }
    if (matchCount > 0) out.push({ session, snippet, matchCount });
  }
  return out;
}

/** A filesystem-safe .md filename that keeps Thai and other Unicode letters. */
export function safeExportFilename(title) {
  let base = String(title ?? "")
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .replace(/[\\/:*?"<>|#%&{}$!'@+\`=]/g, " ")
    .replace(/\s+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "");
  base = Array.from(base).slice(0, 80).join("").replace(/[-.]+$/g, "");
  if (!base || /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(base)) base = "sydear-chat";
  return base + ".md";
}

function attachmentNote(content) {
  const images = contentImages(content).length;
  const parts = Array.isArray(content) ? content.filter(p => p && p.type === "image_url").length : 0;
  const n = Math.max(images, parts);
  return n ? "> แนบรูปภาพ " + n + " รูป (ไม่รวมอยู่ในไฟล์นี้)" : "";
}

/** Clean UTF-8 Markdown of one conversation (Bangkok timestamp). */
export function formatSessionMarkdown(session, { agentName = DEFAULT_AGENT_NAME, exportedAt = new Date() } = {}) {
  const title = String(session?.title ?? "").replace(/\s+/g, " ").trim() || "แชทใหม่";
  const name = String(agentName || DEFAULT_AGENT_NAME).replace(/\s+/g, " ").trim() || DEFAULT_AGENT_NAME;
  const blocks = [];
  for (const message of visibleMessages(session)) {
    const text = contentText(message.content).trim();
    const note = message.role === "user" ? attachmentNote(message.content) : "";
    if (!text && !note) continue;
    const parts = ["## " + (message.role === "user" ? "ผู้ใช้" : name)];
    if (text) parts.push(text);
    if (note) parts.push(note);
    blocks.push(parts.join("\n\n"));
  }
  const header = [
    "# " + title,
    "",
    "- ส่งออกเมื่อ: " + bangkokLabel(exportedAt instanceof Date ? exportedAt : new Date(exportedAt)),
    "- จำนวนข้อความ: " + blocks.length,
    "",
    "---",
  ].join("\n");
  return header + "\n\n" + (blocks.length ? blocks.join("\n\n") : "_ยังไม่มีข้อความในห้องสนทนานี้_") + "\n";
}
