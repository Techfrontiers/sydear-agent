// Pluggable ComputeProvider registry. Default is `none` ($0 compute).
// Mutating actions stay behind per-call approval at the agent boundary.

import { redactSecrets } from "./secrets.js";
import { pngMedia } from "./attachments.js";
import { envTimeouts } from "./timeouts.js";

export const COMPUTE_WORKSPACE = "/data/home";

export class ComputeError extends Error {
  constructor(kind, message) {
    super(message);
    this.name = "ComputeError";
    this.kind = kind;
  }
}

export function computeError(kind, message, extras = []) {
  return new ComputeError(kind, redactSecrets(message, extras));
}

export function normalizeWorkspacePath(input, workspace = COMPUTE_WORKSPACE) {
  const raw = String(input || "").trim();
  if (!raw) throw computeError("unsupported", "ต้องระบุพาธไฟล์");
  if (raw.includes("\0")) throw computeError("unsupported", "พาธไฟล์ไม่ถูกต้อง");
  const base = workspace.replace(/\/+$/, "") || "/";
  const joined = raw.startsWith("/") ? raw : `${base}/${raw}`;
  const parts = [];
  for (const part of joined.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (!parts.length) throw computeError("unsupported", "พาธไฟล์หลุดออกนอกพื้นที่ทำงานของเครื่อง");
      parts.pop();
      continue;
    }
    parts.push(part);
  }
  const resolved = "/" + parts.join("/");
  if (resolved !== base && !resolved.startsWith(base + "/"))
    throw computeError("unsupported", "พาธไฟล์หลุดออกนอกพื้นที่ทำงานของเครื่อง");
  return resolved;
}

export function createNoneProvider() {
  const status = async () => ({
    provider: "none",
    state: "unavailable",
    hasDesktop: false,
    detail: "ยังไม่ได้เชื่อมต่อเครื่อง",
  });
  const missing = async () => {
    throw computeError("not_configured", "ยังไม่ได้เชื่อมต่อเครื่อง เลือกผู้ให้บริการเครื่องก่อนใช้งาน");
  };
  return {
    id: "none",
    endpoint: null,
    status,
    wake: missing,
    exec: missing,
    readFile: missing,
    writeFile: missing,
    screenshot: async () => null,
    pause: missing,
  };
}

const registry = new Map();

export function registerComputeProvider(id, create) {
  registry.set(id, create);
}

export function listComputeProviders() {
  return [...registry.keys()];
}

registerComputeProvider("none", () => createNoneProvider());

export function createComputeProvider(config = {}) {
  const id = config.provider || config.id || "none";
  const factory = registry.get(id);
  if (!factory) throw computeError("unsupported", "ไม่รู้จักผู้ให้บริการเครื่องนี้");
  return factory(config);
}

export function readComputeConfig(env = {}) {
  const provider = env.SYDEAR_COMPUTE_PROVIDER || "none";
  return {
    provider: provider === "instabox" || provider === "local" ? provider : "none",
    apiKey: env.INSTABOX_API_KEY || "",
    machineId: env.INSTABOX_MACHINE_ID || "",
    machineName: env.INSTABOX_MACHINE_NAME || "",
    autoPauseMinutes: env.SYDEAR_COMPUTE_AUTO_PAUSE_MINUTES == null || env.SYDEAR_COMPUTE_AUTO_PAUSE_MINUTES === ""
      ? 0
      : (Number(env.SYDEAR_COMPUTE_AUTO_PAUSE_MINUTES) || 0),
  };
}

function formatExec(result) {
  const lines = [
    `exit ${result.exitCode ?? "null"}`,
    result.timedOut ? "หมดเวลา" : "",
    result.truncated ? "ผลลัพธ์ถูกตัด" : "",
    result.stdout ? "stdout:\n" + result.stdout : "",
    result.stderr ? "stderr:\n" + result.stderr : "",
  ].filter(Boolean);
  return lines.join("\n");
}

export function registerComputeTools(toolRegistry, provider, {
  timeoutMs = envTimeouts().toolMs, workspace = COMPUTE_WORKSPACE,
} = {}) {
  if (!provider || provider.id === "none") return [];
  const endpoint = provider.endpoint || provider.id;
  const meta = (readOnly) => ({
    kind: "compute",
    serverName: provider.id,
    endpoint,
    readOnly,
  });
  const names = [];
  const add = (name, schema, run, readOnly) => {
    toolRegistry.register(name, schema, run, meta(readOnly));
    names.push(name);
  };

  add("compute_status", {
    name: "compute_status", description: "ดูสถานะของเครื่อง InstaBox (คอมพิวเตอร์ Linux ระยะไกล) ที่เชื่อมต่อเท่านั้น ไม่ใช่เครดิตหรือบัญชี SYDEAR Gateway ถ้าผู้ใช้ถามเครดิตคงเหลือหรือข้อมูลบัญชี ให้ใช้ account_status",
    parameters: { type: "object", properties: {}, additionalProperties: false },
  }, async () => JSON.stringify(await provider.status()), true);

  add("compute_wake", {
    name: "compute_wake", description: "ปลุกหรือสร้างเครื่องเมื่อจำเป็น ต้องได้รับอนุญาตก่อน",
    parameters: { type: "object", properties: {}, additionalProperties: false },
  }, async () => JSON.stringify(await provider.wake()), false);

  add("compute_exec", {
    name: "compute_exec", description: "รันคำสั่งบนเครื่อง ต้องได้รับอนุญาตก่อน",
    parameters: { type: "object", properties: {
      command: { type: "string" }, cwd: { type: "string" },
    }, required: ["command"], additionalProperties: false },
  }, async ({ command, cwd }, signal) => formatExec(await provider.exec(command, {
    cwd, timeoutMs, signal,
  })), false);

  add("compute_read_file", {
    name: "compute_read_file", description: "อ่านไฟล์ในพื้นที่ทำงานของเครื่อง",
    parameters: { type: "object", properties: {
      path: { type: "string" },
    }, required: ["path"], additionalProperties: false },
  }, async ({ path }) => {
    const bytes = await provider.readFile(normalizeWorkspacePath(path, workspace));
    return new TextDecoder().decode(bytes);
  }, true);

  add("compute_write_file", {
    name: "compute_write_file", description: "เขียนไฟล์ในพื้นที่ทำงานของเครื่อง ต้องได้รับอนุญาตก่อน",
    parameters: { type: "object", properties: {
      path: { type: "string" }, content: { type: "string" },
    }, required: ["path", "content"], additionalProperties: false },
  }, async ({ path, content }) => {
    await provider.writeFile(normalizeWorkspacePath(path, workspace), content);
    return "เขียนไฟล์แล้ว";
  }, false);

  add("compute_screenshot", {
    name: "compute_screenshot", description: "จับภาพหน้าจอเครื่อง ถ้ามีเดสก์ท็อป",
    parameters: { type: "object", properties: {}, additionalProperties: false },
  }, async () => {
    const png = await provider.screenshot();
    if (!png) return "เครื่องนี้ไม่มีเดสก์ท็อปให้จับภาพ";
    // The image goes to the UI through `media`; the model only sees this short
    // text (never the base64, which would waste thousands of tokens).
    const media = pngMedia(png);
    if (!media) return `ได้ภาพหน้าจอ ${png.byteLength} ไบต์ แต่ไม่ใช่ไฟล์ PNG ที่แสดงได้`;
    return {
      text: `Captured PNG screenshot (${png.byteLength.toLocaleString("en-US")} bytes). Displayed to the user in chat.`,
      media: [media],
    };
  }, true);

  add("compute_pause", {
    name: "compute_pause", description: "พักเครื่องเพื่อไม่ให้เปลืองโควตา ต้องได้รับอนุญาตก่อน",
    parameters: { type: "object", properties: {}, additionalProperties: false },
  }, async () => JSON.stringify(await provider.pause()), false);

  return names;
}

export function computeSystemPrompt(provider) {
  if (!provider || provider.id === "none") return "";
  return "\n\n[เครื่องที่เชื่อมต่อ]\nมีเครื่องให้ใช้งาน ใช้ compute_status ดูก่อน งานที่เปลี่ยนเครื่องหรือไฟล์ต้องรอผู้ใช้อนุมัติ ห้ามขอหรือส่งคีย์ใดๆ";
}
