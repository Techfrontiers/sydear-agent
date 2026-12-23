// SYDEAR dialogs: SweetAlert2 when loaded, native confirm/prompt fallback otherwise.
// Pure helpers (copy + allow-always store) are exported for unit tests.

export const ALLOW_ALWAYS_KEY = "sydear_tool_allow_always_v1";

const COMPUTE_TITLES = {
  compute_exec: "อนุญาตให้รันคำสั่งบนเครื่องทำงาน?",
  compute_write: "อนุญาตให้บันทึกไฟล์ลงเครื่องทำงาน?",
  compute_read: "อนุญาตให้อ่านไฟล์จากเครื่องทำงาน?",
  compute_screenshot: "อนุญาตให้จับภาพหน้าจอเครื่องทำงาน?",
};

const SELF_COPY = {
  routine_create: {
    title: "อนุญาตให้สร้างงานตั้งเวลา?",
    text: "ผู้ช่วย AI ต้องการสร้างงานตั้งเวลาอัตโนมัติในบัญชีของท่าน",
  },
  routine_toggle: {
    title: "อนุญาตให้เปลี่ยนสถานะงานตั้งเวลา?",
    text: "ผู้ช่วย AI ต้องการเปิดหรือปิดงานตั้งเวลาในบัญชีของท่าน",
  },
  routine_delete: {
    title: "อนุญาตให้ลบงานตั้งเวลา?",
    text: "ผู้ช่วย AI ต้องการลบงานตั้งเวลาออกจากบัญชีของท่าน",
  },
  skill_save: {
    title: "อนุญาตให้บันทึกทักษะ?",
    text: "ผู้ช่วย AI ต้องการบันทึกหรือปรับปรุงทักษะในคลังทักษะของท่าน",
  },
  file_delete: {
    title: "ลบไฟล์",
    lead: "ยืนยันการลบไฟล์นี้ออกจากพื้นที่เก็บไฟล์หรือไม่",
    confirm: "ลบไฟล์",
    tone: "danger",
  },
  artifact_delete: {
    title: "ลบตัวอย่างเว็บ",
    lead: "ยืนยันการลบตัวอย่างเว็บ (Artifact) นี้หรือไม่ ลิงก์ที่เผยแพร่จะไม่สามารถเข้าดูได้อีก",
    confirm: "ลบตัวอย่างเว็บ",
    tone: "danger",
  },
  skill_delete: {
    title: "อนุญาตให้ลบทักษะ?",
    text: "ผู้ช่วย AI ต้องการลบทักษะออกจากคลังทักษะของท่าน",
  },
  job_start: {
    title: "อนุญาตให้เริ่มงานเบื้องหลัง?",
    text: "ผู้ช่วย AI ต้องการเริ่มงานเบื้องหลังในบัญชีของท่าน",
  },
};

// Scope used for "อนุญาตตลอดไป": scoped per tool so approving a harmless
// action (e.g. pause) never silently approves a dangerous one (e.g. exec).
export function approvalScope(name, descriptor) {
  const tool = cleanName(name) || "tool";
  if (descriptor?.kind === "compute") return "compute:" + (descriptor.serverName || "instabox") + ":" + tool;
  if (descriptor?.kind === "self") return "self:" + tool;
  if (descriptor?.kind === "local") return "local:" + tool;
  const server = String(descriptor?.serverName || "");
  const endpoint = String(descriptor?.endpoint || "");
  return "mcp:" + server + "@" + endpoint + ":" + tool;
}

// Short, redacted summary of the real arguments so the user sees exactly
// what they are approving (command, path, URL, prompt...).
export function summarizeArgs(args) {
  if (!args || typeof args !== "object") return "";
  const parts = [];
  for (const [key, value] of Object.entries(args)) {
    if (/key|token|secret|password|credential/i.test(key)) {
      parts.push(key + ": [ซ่อนไว้]");
      continue;
    }
    let text = typeof value === "string" ? value : JSON.stringify(value);
    if (text == null) continue;
    text = text.replace(/\s+/g, " ").trim();
    if (!text) continue;
    if (text.length > 240) text = text.slice(0, 240) + "… (" + text.length + " ตัวอักษร)";
    parts.push(key + ": " + text);
    if (parts.join("\n").length > 700) break;
  }
  return parts.join("\n").slice(0, 800);
}

function cleanName(value) {
  return String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 80);
}

const OUTBOUND_COPY = {
  artifact_publish: {
    title: "อนุญาตให้เผยแพร่ตัวอย่างเว็บเป็นลิงก์สาธารณะ?",
    text: "เนื้อหาที่เผยแพร่จะเปิดดูได้จากลิงก์สาธารณะ ตรวจว่าไม่มีข้อมูลส่วนตัวก่อนอนุญาต",
  },
  web_fetch: {
    title: "อนุญาตให้เปิดเว็บไซต์ภายนอก?",
    text: "ผู้ช่วย AI ต้องการดึงเนื้อหาจาก URL ภายนอกด้านล่าง",
  },
  compute_screenshot: {
    title: "อนุญาตให้จับภาพหน้าจอเครื่องทำงาน?",
    text: "ภาพหน้าจออาจมีข้อมูลที่เปิดค้างอยู่บนเครื่องทำงาน",
  },
  identity_update: {
    title: "อนุญาตให้เปลี่ยนตัวตนของผู้ช่วย?",
    text: "ชื่อและบุคลิกใหม่จะมีผลกับทุกบทสนทนาต่อจากนี้",
  },
};

// Concise formal Thai copy, including a redacted summary of real arguments.
export function approvalCopy(name, descriptor, args) {
  const detail = summarizeArgs(args);
  const withDetail = copy => detail ? { ...copy, text: copy.text + "\n\n" + detail } : copy;
  if (OUTBOUND_COPY[name]) return withDetail(OUTBOUND_COPY[name]);
  if (descriptor?.kind === "compute") {
    return withDetail({
      title: COMPUTE_TITLES[name] || "อนุญาตให้ใช้งานเครื่องทำงาน?",
      text: "ผู้ช่วย AI ต้องการใช้งานเครื่องทำงาน (InstaBox) เพื่อดำเนินการตามคำขอของท่าน",
    });
  }
  if (descriptor?.kind === "self") {
    return withDetail(SELF_COPY[name] || {
      title: "อนุญาตให้จัดการการตั้งค่าบัญชี?",
      text: "ผู้ช่วย AI ต้องการจัดการข้อมูลในบัญชีของท่านเพื่อดำเนินการตามคำขอ",
    });
  }
  if (descriptor?.kind === "local") {
    return withDetail({
      title: "อนุญาตให้ใช้เครื่องมือนี้?",
      text: 'ผู้ช่วย AI ต้องการใช้เครื่องมือ "' + cleanName(name) + '"',
    });
  }
  return withDetail({
    title: "อนุญาตให้เรียกใช้เครื่องมือภายนอก?",
    text: 'ผู้ช่วย AI ต้องการเรียกใช้เครื่องมือ "' + cleanName(name) + '" จากเซิร์ฟเวอร์ภายนอก' +
      (descriptor?.endpoint ? "\nปลายทาง: " + String(descriptor.endpoint).slice(0, 200) : ""),
  });
}

function store(storage) {
  if (storage) return storage;
  try { return globalThis.localStorage; } catch { return null; }
}

export function readAllowAlways(storage) {
  try {
    const raw = store(storage)?.getItem(ALLOW_ALWAYS_KEY);
    const list = raw ? JSON.parse(raw) : [];
    return Array.isArray(list) ? list.filter(item => typeof item === "string") : [];
  } catch { return []; }
}

export function isAllowedAlways(scope, storage) {
  return readAllowAlways(storage).includes(scope);
}

export function addAllowAlways(scope, storage) {
  const list = readAllowAlways(storage);
  if (!list.includes(scope)) list.push(scope);
  try { store(storage)?.setItem(ALLOW_ALWAYS_KEY, JSON.stringify(list)); } catch {}
  return list;
}

export function resetAllowAlways(storage) {
  try { store(storage)?.removeItem(ALLOW_ALWAYS_KEY); } catch {}
}

function swal() {
  const lib = globalThis.Swal;
  return lib && typeof lib.fire === "function" ? lib : null;
}

export function swalAvailable() { return !!swal(); }

const BASE = {
  buttonsStyling: true,
  reverseButtons: false,
  focusCancel: false,
  heightAuto: false,
  customClass: { popup: "sydear-swal" },
};

// Two-button confirmation. Resolves true only when confirmed.
export async function confirmDialog({
  title, text = "", icon = "question", confirmText = "ยืนยัน", cancelText = "ยกเลิก", danger = false,
} = {}) {
  const lib = swal();
  if (!lib) return !!globalThis.confirm?.([title, text].filter(Boolean).join("\n"));
  const result = await lib.fire({
    ...BASE,
    icon,
    titleText: title,
    text,
    showCancelButton: true,
    confirmButtonText: confirmText,
    cancelButtonText: cancelText,
    customClass: { popup: "sydear-swal" + (danger ? " sydear-swal-danger" : "") },
  });
  return result?.isConfirmed === true;
}

// Confirmation whose body must show reviewed content (e.g. memory preview).
// Content is inserted as text, never HTML.
export async function confirmWithContent({ title, text = "", content = "", confirmText = "ยืนยัน", icon = "question" } = {}) {
  const lib = swal();
  if (!lib) return !!globalThis.confirm?.([title, text, content].filter(Boolean).join("\n"));
  const doc = globalThis.document;
  const wrap = doc.createElement("div");
  wrap.className = "sydear-swal-body";
  if (text) {
    const p = doc.createElement("p");
    p.textContent = text;
    wrap.append(p);
  }
  if (content) {
    const pre = doc.createElement("div");
    pre.className = "sydear-swal-content";
    pre.textContent = content;
    wrap.append(pre);
  }
  const result = await lib.fire({
    ...BASE,
    icon,
    titleText: title,
    html: wrap,
    showCancelButton: true,
    confirmButtonText: confirmText,
    cancelButtonText: "ยกเลิก",
  });
  return result?.isConfirmed === true;
}

// Text input dialog. Resolves the entered string, or null when cancelled.
export async function promptDialog({ title, value = "", confirmText = "บันทึก" } = {}) {
  const lib = swal();
  if (!lib) return globalThis.prompt?.(title, value) ?? null;
  const result = await lib.fire({
    ...BASE,
    titleText: title,
    input: "text",
    inputValue: value,
    showCancelButton: true,
    confirmButtonText: confirmText,
    cancelButtonText: "ยกเลิก",
  });
  if (!result?.isConfirmed) return null;
  return typeof result.value === "string" ? result.value : "";
}

// Tool approval with three choices:
//   "once"   -> อนุญาตครั้งเดียว
//   "always" -> อนุญาตตลอดไป (remembered for this scope)
//   "cancel" -> ยกเลิก
// Returns true when the call may proceed.
export async function approveTool(name, descriptor, { storage, args } = {}) {
  const scope = approvalScope(name, descriptor);
  if (isAllowedAlways(scope, storage)) return true;
  const copy = approvalCopy(name, descriptor, args);
  const lib = swal();
  if (!lib) {
    // Fallback keeps legacy confirm() mocks working (allowed = true).
    return !!globalThis.confirm?.(copy.title + "\n" + copy.text);
  }
  const result = await lib.fire({
    ...BASE,
    icon: "question",
    iconColor: "#6D28D9",
    titleText: copy.title,
    text: copy.text,
    showConfirmButton: true,
    showDenyButton: true,
    showCancelButton: true,
    confirmButtonText: "อนุญาตครั้งเดียว",
    denyButtonText: "อนุญาตตลอดไป",
    cancelButtonText: "ยกเลิก",
  });
  if (result?.isDenied) { addAllowAlways(scope, storage); return true; }
  return result?.isConfirmed === true;
}

// Informational modal dialog (accepts plain text or a safe DOM element in `html`).
export async function infoDialog({
  title, text = "", html = null, icon = undefined, confirmText = "ปิด",
} = {}) {
  const lib = swal();
  if (!lib) {
    globalThis.alert?.([title, text || html?.textContent || ""].filter(Boolean).join("\n"));
    return;
  }
  await lib.fire({
    ...BASE,
    ...(icon ? { icon } : {}),
    titleText: title,
    ...(html ? { html } : { text }),
    showCancelButton: false,
    confirmButtonText: confirmText,
  });
}

export async function confirmBudgetContinue({ usedTokens = 0, budgetTokens = 30000, baseBudget = 30000 } = {}) {
  const used = Number(usedTokens || 0).toLocaleString("en-US");
  const budget = Number(budgetTokens || 0).toLocaleString("en-US");
  const add = Number(baseBudget || budgetTokens || 30000).toLocaleString("en-US");
  return confirmDialog({
    title: "ถึงเพดานงบประมาณต่องานแล้ว",
    text: `ใช้โทเคนถึงเพดานที่ตั้งไว้แล้ว (${used} / ${budget} tokens) ต้องการทำต่อหรือไม่?`,
    confirmText: `ทำต่อ (+${add} tokens)`,
    cancelText: "หยุดและสรุปผลตอนนี้",
    icon: "warning",
  });
}
