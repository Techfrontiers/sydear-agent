// Browser-safe context windowing, history compaction, tool filtering, and token budget helpers.
// Zero Node built-ins; used by src/agent.js, Web UI, Core Server, Telegram, Routines, and Jobs.

export const DEFAULT_HISTORY_CHAR_BUDGET = 24_000;
export const DEFAULT_RECENT_TURNS = 8;
export const OLD_TOOL_MAX_CHARS = 600;
export const CURRENT_TOOL_MAX_CHARS = 6_000;
export const SUMMARY_MAX_CHARS = 2_400;

export const DEFAULT_CHAT_MAX_TOKENS = 2048;
export const LARGE_OUTPUT_MAX_TOKENS = 4096;
export const MEMORY_EXTRACT_MAX_TOKENS = 400;
export const MAX_ALLOWED_TOKENS = 8192;
export const MIN_ALLOWED_TOKENS = 64;

export const DEFAULT_TURN_BUDGET_TOKENS = 30_000;
export const MIN_TURN_BUDGET_TOKENS = 1_000;
export const MAX_TURN_BUDGET_TOKENS = 500_000;

export const OLD_TOOL_TRUNCATION_NOTE = "[ตัดทอนผลลัพธ์เก่าเพื่อประหยัดเครดิต]";
export const CURRENT_TOOL_TRUNCATION_NOTE = "[ตัดทอนผลลัพธ์ที่ยาวเกินไปเพื่อประหยัดเครดิต]";

const CORE_ALWAYS_TOOLS = new Set([
  "account_status",
  "identity_update",
  "memory_save",
  "memory_forget",
  "web_search",
  "web_fetch",
]);

const DOMAIN_TOOL_GROUPS = [
  {
    id: "files",
    names: new Set(["file_list", "file_read", "file_write", "file_delete"]),
    pattern: /ไฟล์|ดาวน์โหลด|บันทึกเป็น|ส่งออก|สร้างเอกสาร|รายงาน|file|download|export|report|csv|markdown|json|txt|xml|yaml|โค้ด|code/i,
  },
  {
    id: "artifacts",
    names: new Set(["artifact_publish", "artifact_list", "artifact_delete"]),
    pattern: /เว็บ|หน้าเว็บ|ตัวอย่าง|artifact|preview|html|css|landing|dashboard|แดชบอร์ด|เครื่องคิดเลข|calculator|เกม|game|แอป|app|ui|808989/i,
  },
  {
    id: "routines",
    names: new Set(["routine_list", "routine_create", "routine_toggle", "routine_delete"]),
    pattern: /ตั้งเวลา|งานประจำ|ทุกวัน|ทุกเช้า|ทุกสัปดาห์|ทุกชั่วโมง|เตือนความจำ|อัตโนมัติ|routine|schedule|cron|daily|weekly|hourly/i,
  },
  {
    id: "skills",
    names: new Set(["skill_list", "skill_save", "skill_delete"]),
    pattern: /สกิล|ทักษะ|สูตรงาน|คำสั่งลัด|skill|slash|(?:^|\s)\/[a-z0-9_-]{2,}/i,
  },
  {
    id: "jobs",
    names: new Set(["job_list", "job_start"]),
    pattern: /เบื้องหลัง|งานยาว|รันยาว|ทำทิ้งไว้|background|job/i,
  },
  {
    id: "location",
    names: new Set(["get_location"]),
    pattern: /พิกัด|ตำแหน่ง|อยู่ไหน|อยู่แถวไหน|แถวนี้|ใกล้ฉัน|ใกล้ๆ|อากาศ|สภาพอากาศ|ฝน|ร้านใกล้|นำทาง|แผนที่|location|gps|weather|nearby|map/i,
  },
  {
    id: "compute",
    prefix: "compute_",
    names: new Set(),
    pattern: /เครื่องทำงาน|รันโค้ด|คำสั่ง|สคริปต์|จับภาพ|หน้าจอเครื่อง|instabox|sandbox|python|node|bash|shell|terminal|script|screenshot|compute/i,
  },
  {
    id: "connectors",
    names: new Set(["connector_draft"]),
    pattern: /slack|discord|github|webhook|ฉบับร่าง|เชื่อมต่อ|connector|draft|ส่งข้อความ|โพสต์|issue|pull request|\bpr\b/i,
  },
];

const CAPABILITY_INQUIRY_RE =
  /ทำอะไรได้|มีเครื่องมือ|ความสามารถ|ช่วยอะไรได้|ฟีเจอร์|what can you do|capabilities|available tools|list.*tools|features/i;

const LARGE_OUTPUT_RE =
  /เว็บ|หน้าเว็บ|ตัวอย่าง|artifact|html|สร้างหน้า|โค้ด|code|script|สคริปต์|รายงาน|report|dashboard|แดชบอร์ด|โปรแกรม|สร้างไฟล์|csv|json|markdown|เครื่องคิดเลข|เกม/i;

export function clampMaxTokens(value, fallback = DEFAULT_CHAT_MAX_TOKENS) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.max(MIN_ALLOWED_TOKENS, Math.min(MAX_ALLOWED_TOKENS, Math.floor(n)));
}

export function boundTurnBudgetTokens(value, fallback = DEFAULT_TURN_BUDGET_TOKENS) {
  if (value === "" || value === null || value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return fallback;
  if (n === 0) return 0; // 0 = unlimited
  return Math.max(MIN_TURN_BUDGET_TOKENS, Math.min(MAX_TURN_BUDGET_TOKENS, Math.floor(n)));
}

export function extractPlainText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const part of content) {
    if (!part) continue;
    if (typeof part === "string") parts.push(part);
    else if (part.type === "text" && typeof part.text === "string") parts.push(part.text);
  }
  return parts.join(" ");
}

export function messageCharSize(msg) {
  if (!msg || typeof msg !== "object") return 0;
  let size = 16;
  if (typeof msg.content === "string") size += msg.content.length;
  else if (Array.isArray(msg.content)) {
    for (const p of msg.content) {
      if (p?.type === "text" && typeof p.text === "string") size += p.text.length;
      else if (p?.type === "image_url") size += 120;
    }
  }
  if (Array.isArray(msg.tool_calls)) {
    for (const tc of msg.tool_calls) {
      size += (tc?.function?.name?.length || 0) + (tc?.function?.arguments?.length || 0) + 24;
    }
  }
  return size;
}

export function estimateTokens(value) {
  if (value == null) return 0;
  if (typeof value === "string") return Math.ceil(value.length / 3);
  if (Array.isArray(value)) {
    let chars = 0;
    for (const item of value) {
      chars += typeof item === "object" && item !== null && "role" in item
        ? messageCharSize(item)
        : JSON.stringify(item).length;
    }
    return Math.ceil(chars / 3);
  }
  return Math.ceil(JSON.stringify(value).length / 3.5);
}

export function chooseMaxTokens({
  text = "",
  defaultMax = DEFAULT_CHAT_MAX_TOKENS,
  largeMax = LARGE_OUTPUT_MAX_TOKENS,
} = {}) {
  const plain = extractPlainText(text);
  if (LARGE_OUTPUT_RE.test(plain)) return clampMaxTokens(largeMax, LARGE_OUTPUT_MAX_TOKENS);
  return clampMaxTokens(defaultMax, DEFAULT_CHAT_MAX_TOKENS);
}

export function pruneToolOutput(content, maxChars = OLD_TOOL_MAX_CHARS, isOld = true) {
  const str = typeof content === "string" ? content : String(content ?? "");
  if (str.length <= maxChars) return str;
  const note = isOld ? OLD_TOOL_TRUNCATION_NOTE : CURRENT_TOOL_TRUNCATION_NOTE;
  const keep = Math.max(80, maxChars - note.length - 4);
  return str.slice(0, keep).trimEnd() + "\n" + note;
}

function summarizeDroppedMessages(dropped) {
  const lines = [];
  let used = 0;
  for (const m of dropped) {
    if (!m || (m.role !== "user" && m.role !== "assistant")) continue;
    const raw = extractPlainText(m.content).replace(/\s+/g, " ").trim();
    if (!raw) continue;
    const prefix = m.role === "user" ? "- ผู้ใช้: " : "- ผู้ช่วย: ";
    const snippet = raw.length > 140 ? raw.slice(0, 137) + "…" : raw;
    const line = prefix + snippet;
    if (used + line.length + 1 > SUMMARY_MAX_CHARS) {
      lines.push("… (ยังมีข้อความก่อนหน้าเพิ่มเติมที่ถูกย่อ)");
      break;
    }
    lines.push(line);
    used += line.length + 1;
  }
  const header = `[สรุปบทสนทนาก่อนหน้า (ตัดทอน ${dropped.length} ข้อความเพื่อประหยัดเครดิต)]`;
  return {
    role: "system",
    content: lines.length ? header + "\n" + lines.join("\n") : header,
  };
}

/**
 * Compact historical messages before sending to the LLM:
 * 1) Truncate oversized tool outputs from earlier completed turns.
 * 2) If total size still exceeds charBudget, keep the most recent user turns
 *    verbatim (never splitting an assistant tool_call from its tool result)
 *    and deterministically summarize older turns in one compact system block.
 */
export function compactHistory(history = [], {
  charBudget = DEFAULT_HISTORY_CHAR_BUDGET,
  recentTurns = DEFAULT_RECENT_TURNS,
  oldToolMaxChars = OLD_TOOL_MAX_CHARS,
} = {}) {
  const list = Array.isArray(history) ? history : [];
  let originalChars = 0;
  const pruned = list.map(msg => {
    originalChars += messageCharSize(msg);
    if (msg?.role === "tool" && typeof msg.content === "string" && msg.content.length > oldToolMaxChars) {
      return { ...msg, content: pruneToolOutput(msg.content, oldToolMaxChars, true) };
    }
    return msg;
  });

  // Group into clean turn boundaries starting at each user message so we never
  // orphan a tool result from its preceding assistant tool_calls message.
  const groups = [];
  for (const msg of pruned) {
    if (msg?.role === "user" || groups.length === 0) groups.push([msg]);
    else groups[groups.length - 1].push(msg);
  }

  let prunedChars = 0;
  for (const m of pruned) prunedChars += messageCharSize(m);
  if (prunedChars <= charBudget && groups.length <= recentTurns) {
    return {
      messages: pruned,
      compacted: prunedChars < originalChars,
      droppedCount: 0,
      originalChars,
      finalChars: prunedChars,
    };
  }

  const keptGroups = [];
  let keptChars = 0;
  const reserveForSummary = Math.min(SUMMARY_MAX_CHARS + 120, Math.floor(charBudget * 0.25));
  const recentBudget = Math.max(1000, charBudget - reserveForSummary);
  for (let i = groups.length - 1; i >= 0; i--) {
    const grp = groups[i];
    const grpChars = grp.reduce((sum, m) => sum + messageCharSize(m), 0);
    if (keptGroups.length >= recentTurns) break;
    if (keptGroups.length > 0 && keptChars + grpChars > recentBudget) break;
    keptGroups.unshift(grp);
    keptChars += grpChars;
  }

  const dropGroupCount = groups.length - keptGroups.length;
  if (dropGroupCount <= 0) {
    return {
      messages: pruned,
      compacted: prunedChars < originalChars,
      droppedCount: 0,
      originalChars,
      finalChars: prunedChars,
    };
  }

  const dropped = groups.slice(0, dropGroupCount).flat();
  const kept = keptGroups.flat();
  const summaryMsg = summarizeDroppedMessages(dropped);
  const finalMessages = [summaryMsg, ...kept];
  const finalChars = finalMessages.reduce((sum, m) => sum + messageCharSize(m), 0);
  return {
    messages: finalMessages,
    compacted: true,
    droppedCount: dropped.length,
    originalChars,
    finalChars,
  };
}

/**
 * Cap oversized tool outputs within the active turn so one giant webpage or
 * command output cannot blow up subsequent rounds of a 12-round loop.
 */
export function compactTurnMessages(turn = [], { currentToolMaxChars = CURRENT_TOOL_MAX_CHARS } = {}) {
  return (Array.isArray(turn) ? turn : []).map(msg => {
    if (msg?.role === "tool" && typeof msg.content === "string" && msg.content.length > currentToolMaxChars) {
      return { ...msg, content: pruneToolOutput(msg.content, currentToolMaxChars, false) };
    }
    return msg;
  });
}

function schemaToolName(schema) {
  return String(schema?.function?.name || schema?.name || "");
}

function isKnownOptionalTool(name) {
  for (const g of DOMAIN_TOOL_GROUPS) {
    if (g.names.has(name)) return true;
    if (g.prefix && name.startsWith(g.prefix)) return true;
  }
  return false;
}

/**
 * Dynamically filter built-in optional domain tool schemas based on user intent
 * and active turn continuity while ALWAYS preserving:
 * - Core lightweight tools
 * - Tools already called in the active turn or recent history
 * - Any unknown / custom / MCP tools (e.g. local_clock, user MCP tools)
 * - All tools when the user asks about capabilities or allTools is true
 */
export function selectToolsForContext(schemas = [], {
  text = "",
  history = [],
  activeTurn = [],
  allTools = false,
} = {}) {
  if (allTools || !Array.isArray(schemas) || !schemas.length) return schemas;

  const recentParts = [extractPlainText(text)];
  const histTail = Array.isArray(history) ? history.slice(-4) : [];
  for (const m of histTail) {
    if (m?.role === "user" || m?.role === "assistant") {
      const t = extractPlainText(m.content);
      if (t) recentParts.push(t.slice(0, 400));
    }
  }
  const combinedText = recentParts.join("\n");
  if (CAPABILITY_INQUIRY_RE.test(combinedText)) return schemas;

  const usedInContext = new Set();
  for (const m of [...histTail, ...(Array.isArray(activeTurn) ? activeTurn : [])]) {
    if (Array.isArray(m?.tool_calls)) {
      for (const tc of m.tool_calls) {
        if (tc?.function?.name) usedInContext.add(tc.function.name);
      }
    }
  }

  const activeGroups = new Set();
  for (const g of DOMAIN_TOOL_GROUPS) {
    if (g.pattern.test(combinedText)) activeGroups.add(g.id);
  }

  return schemas.filter(schema => {
    const name = schemaToolName(schema);
    if (!name) return true;
    if (CORE_ALWAYS_TOOLS.has(name)) return true;
    if (usedInContext.has(name)) return true;
    if (!isKnownOptionalTool(name)) return true; // Custom / MCP / test tools always pass through
    for (const g of DOMAIN_TOOL_GROUPS) {
      if (!activeGroups.has(g.id)) continue;
      if (g.names.has(name) || (g.prefix && name.startsWith(g.prefix))) return true;
    }
    return false;
  });
}
