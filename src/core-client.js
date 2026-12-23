import { classifyCreditError } from "./credit-errors.js";
import { clampMaxTokens, DEFAULT_CHAT_MAX_TOKENS } from "./context-budget.js";
import { parseRetryAfterMs } from "./rate-queue.js";
// Browser helper for Core Server mode. No Node built-ins.

import { ComputeError } from "./compute.js";

export function createCoreClient({
  fetchImpl = globalThis.fetch,
  retryDelaysMs = [400, 800, 1500],
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
} = {}) {
  async function request(path, { method = "GET", body, signal } = {}) {
    const res = await fetchImpl(path, {
      method,
      credentials: "include",
      headers: body == null ? { Accept: "application/json" } : {
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: body == null ? undefined : JSON.stringify(body),
      signal,
    });
    const text = await res.text();
    let data = {};
    if (text) {
      try { data = JSON.parse(text); }
      catch { data = { error: text }; }
    }
    return { res, data };
  }

  return {
    async me() {
      // 404 = standalone static mode, 401 = genuinely signed out (no retry).
      // 502/503/504 or a network error is a transient restart/gateway blip: retry
      // with backoff and never fall back to static mode.
      const TRANSIENT = new Set([502, 503, 504]);
      let transient = false;
      for (let attempt = 0; attempt <= retryDelaysMs.length; attempt++) {
        if (attempt > 0) await sleep(retryDelaysMs[attempt - 1]);
        try {
          const { res, data } = await request("/api/me");
          if (res.status === 404) return { mode: "static" };
          if (res.status === 401) return { mode: "core", authenticated: false, ...data };
          if (TRANSIENT.has(res.status)) { transient = true; continue; }
          if (!res.ok) return { mode: "static" };
          return { mode: "core", authenticated: true, ...data };
        } catch {
          transient = true;
        }
      }
      return transient ? { mode: "core", authenticated: false, transientError: true } : { mode: "static" };
    },
    async settings() {
      const { res, data } = await request("/api/settings");
      if (!res.ok) throw new Error(data.error || "โหลดการตั้งค่าไม่สำเร็จ");
      return data;
    },
    async saveSettings(patch) {
      const { res, data } = await request("/api/settings", { method: "PUT", body: patch });
      if (!res.ok) throw new Error(data.error || "บันทึกการตั้งค่าไม่สำเร็จ");
      return data;
    },
    async identity() {
      const { res, data } = await request("/api/identity");
      if (!res.ok) throw new Error(data.error || "โหลดตัวตนของผู้ช่วยไม่สำเร็จ");
      return data;
    },
    async saveIdentity(patch) {
      const { res, data } = await request("/api/identity", { method: "PUT", body: patch });
      if (!res.ok) throw new Error(data.error || "บันทึกตัวตนของผู้ช่วยไม่สำเร็จ");
      return data;
    },
    async accountStatus() {
      const { res, data } = await request("/api/account-status");
      if (!res.ok) throw new Error(data.error || "ดูสถานะบัญชีไม่สำเร็จ");
      return data;
    },
    async webSearch(query, limit) {
      const { res, data } = await request("/api/web/search", { method: "POST", body: { query, limit } });
      if (!res.ok) throw new Error(data.error || "ค้นหาข้อมูลบนเว็บไม่สำเร็จ");
      return data;
    },
    async webFetch(url, maxChars) {
      const { res, data } = await request("/api/web/fetch", { method: "POST", body: { url, maxChars } });
      if (!res.ok) throw new Error(data.error || "เปิดอ่านหน้าเว็บไม่สำเร็จ");
      return data;
    },
    async reverseGeocode(lat, lng, signal) {
      const q = new URLSearchParams({ lat: String(lat), lng: String(lng) });
      const { res, data } = await request("/api/geocode/reverse?" + q.toString(), { signal });
      if (!res.ok) throw new Error(data.error || "แปลงพิกัดเป็นชื่อพื้นที่ไม่สำเร็จ");
      return data;
    },
    async issueKey() {
      const { res, data } = await request("/api/gateway/issue-key", { method: "POST", body: {} });
      if (!res.ok) throw new Error(data.error || "ออกคีย์ไม่สำเร็จ");
      return data;
    },
    async compute(path, body, signal) {
      const { res, data } = await request("/api/compute/" + path, {
        method: path === "status" ? "GET" : "POST",
        body: path === "status" ? undefined : (body || {}),
        signal,
      });
      if (!res.ok) {
        const err = new ComputeError(data.kind || "network", data.error || "เรียกเครื่องไม่สำเร็จ");
        throw err;
      }
      return data;
    },
    async listSessions() {
      const { res, data } = await request("/api/sessions");
      if (!res.ok) throw new Error(data.error || "โหลดประวัติการสนทนาไม่สำเร็จ");
      return data;
    },
    async saveSession(id, payload) {
      const { res, data } = await request("/api/sessions/" + encodeURIComponent(id), {
        method: "PUT",
        body: payload,
      });
      if (!res.ok) throw new Error(data.error || "บันทึกห้องสนทนาไม่สำเร็จ");
      return data;
    },
    async deleteSession(id) {
      const { res, data } = await request("/api/sessions/" + encodeURIComponent(id), {
        method: "DELETE",
      });
      if (!res.ok && res.status !== 404) throw new Error(data.error || "ลบห้องสนทนาไม่สำเร็จ");
      return data;
    },
    async clearSessions() {
      const { res, data } = await request("/api/sessions", { method: "DELETE" });
      if (!res.ok) throw new Error(data.error || "ล้างประวัติการสนทนาไม่สำเร็จ");
      return data;
    },
    async setActiveSession(sessionId) {
      const { res, data } = await request("/api/sessions/active", {
        method: "PUT",
        body: { activeSessionId: sessionId ?? null },
      });
      if (!res.ok) throw new Error(data.error || "บันทึกห้องสนทนาปัจจุบันไม่สำเร็จ");
      return data;
    },
    async listMemories() {
      const { res, data } = await request("/api/memories");
      if (!res.ok) throw new Error(data.error || "โหลดความจำไม่สำเร็จ");
      return data;
    },
    async createMemory(payload) {
      const { res, data } = await request("/api/memories", {
        method: "POST",
        body: payload,
      });
      if (!res.ok) throw new Error(data.error || "บันทึกความจำไม่สำเร็จ");
      return data;
    },
    async updateMemory(id, payload) {
      const { res, data } = await request("/api/memories/" + encodeURIComponent(id), {
        method: "PUT",
        body: payload,
      });
      if (!res.ok) throw new Error(data.error || "แก้ไขความจำไม่สำเร็จ");
      return data;
    },
    async deleteMemory(id) {
      const { res, data } = await request("/api/memories/" + encodeURIComponent(id), {
        method: "DELETE",
      });
      if (!res.ok && res.status !== 404) throw new Error(data.error || "ลบความจำไม่สำเร็จ");
      return data;
    },
    async clearMemories() {
      const { res, data } = await request("/api/memories", { method: "DELETE" });
      if (!res.ok) throw new Error(data.error || "ล้างความจำไม่สำเร็จ");
      return data;
    },
    async listRoutines() {
      const { res, data } = await request("/api/routines");
      if (!res.ok) throw new Error(data.error || "โหลดรายการงานตั้งเวลาไม่สำเร็จ");
      return data;
    },
    async createRoutine(payload) {
      const { res, data } = await request("/api/routines", {
        method: "POST",
        body: payload,
      });
      if (!res.ok) throw new Error(data.error || "สร้างงานตั้งเวลาไม่สำเร็จ");
      return data;
    },
    async updateRoutine(id, payload) {
      const { res, data } = await request("/api/routines/" + encodeURIComponent(id), {
        method: "PUT",
        body: payload,
      });
      if (!res.ok) throw new Error(data.error || "แก้ไขงานตั้งเวลาไม่สำเร็จ");
      return data;
    },
    async deleteRoutine(id) {
      const { res, data } = await request("/api/routines/" + encodeURIComponent(id), {
        method: "DELETE",
      });
      if (!res.ok && res.status !== 404) throw new Error(data.error || "ลบงานตั้งเวลาไม่สำเร็จ");
      return data;
    },
    async runRoutine(id) {
      const { res, data } = await request("/api/routines/" + encodeURIComponent(id) + "/run", {
        method: "POST",
        body: {},
      });
      if (!res.ok) throw new Error(data.error || "สั่งรันงานตั้งเวลาไม่สำเร็จ");
      return data;
    },
    async listSkills() {
      const { res, data } = await request("/api/skills");
      if (!res.ok) throw new Error(data.error || "โหลดคลังทักษะไม่สำเร็จ");
      return data;
    },
    async createSkill(payload) {
      const { res, data } = await request("/api/skills", { method: "POST", body: payload });
      if (!res.ok) throw new Error(data.error || "สร้างทักษะไม่สำเร็จ");
      return data;
    },
    async updateSkill(id, patch) {
      const { res, data } = await request("/api/skills/" + encodeURIComponent(id), {
        method: "PUT",
        body: patch,
      });
      if (!res.ok) throw new Error(data.error || "แก้ไขทักษะไม่สำเร็จ");
      return data;
    },
    async deleteSkill(id) {
      const { res, data } = await request("/api/skills/" + encodeURIComponent(id), {
        method: "DELETE",
      });
      if (!res.ok && res.status !== 404) throw new Error(data.error || "ลบทักษะไม่สำเร็จ");
      return data;
    },
    async listVaultItems() {
      const { res, data } = await request("/api/vault");
      if (!res.ok) throw new Error(data.error || "โหลดรายการห้องนิรภัยไม่สำเร็จ");
      return data;
    },
    async createVaultItem(payload) {
      const { res, data } = await request("/api/vault", { method: "POST", body: payload });
      if (!res.ok) throw new Error(data.error || "บันทึกรายการห้องนิรภัยไม่สำเร็จ");
      return data;
    },
    async updateVaultItem(id, patch) {
      const { res, data } = await request("/api/vault/" + encodeURIComponent(id), {
        method: "PUT",
        body: patch,
      });
      if (!res.ok) throw new Error(data.error || "แก้ไขรายการห้องนิรภัยไม่สำเร็จ");
      return data;
    },
    async deleteVaultItem(id) {
      const { res, data } = await request("/api/vault/" + encodeURIComponent(id), {
        method: "DELETE",
      });
      if (!res.ok && res.status !== 404) throw new Error(data.error || "ลบรายการห้องนิรภัยไม่สำเร็จ");
      return data;
    },
    async revealVaultItem(id) {
      const { res, data } = await request("/api/vault/" + encodeURIComponent(id) + "/reveal", {
        method: "POST",
        body: {},
      });
      if (!res.ok) throw new Error(data.error || "ไม่สามารถเปิดดูข้อมูลลับได้");
      return data;
    },
    async listJobs() {
      const { res, data } = await request("/api/jobs");
      if (!res.ok) throw new Error(data.error || "โหลดรายการงานเบื้องหลังไม่สำเร็จ");
      return data;
    },
    async createJob(payload) {
      const { res, data } = await request("/api/jobs", { method: "POST", body: payload });
      if (!res.ok) throw new Error(data.error || "ส่งงานเบื้องหลังไม่สำเร็จ");
      return data;
    },
    async getJob(id) {
      const { res, data } = await request("/api/jobs/" + encodeURIComponent(id));
      if (!res.ok) throw new Error(data.error || "โหลดงานเบื้องหลังไม่สำเร็จ");
      return data;
    },
    async cancelJob(id) {
      const { res, data } = await request("/api/jobs/" + encodeURIComponent(id) + "/cancel", {
        method: "POST", body: {},
      });
      if (!res.ok) throw new Error(data.error || "ยกเลิกงานไม่สำเร็จ");
      return data;
    },
    async deleteJob(id) {
      const { res, data } = await request("/api/jobs/" + encodeURIComponent(id), { method: "DELETE" });
      if (!res.ok && res.status !== 404) throw new Error(data.error || "ลบงานไม่สำเร็จ");
      return data;
    },
    async listConnectors() {
      const { res, data } = await request("/api/connectors");
      if (!res.ok) throw new Error(data.error || "โหลดรายการตัวเชื่อมต่อไม่สำเร็จ");
      return data;
    },
    async createConnector(payload) {
      const { res, data } = await request("/api/connectors", { method: "POST", body: payload });
      if (!res.ok) throw new Error(data.error || "สร้างตัวเชื่อมต่อไม่สำเร็จ");
      return data;
    },
    async updateConnector(id, patch) {
      const { res, data } = await request("/api/connectors/" + encodeURIComponent(id), {
        method: "PUT", body: patch,
      });
      if (!res.ok) throw new Error(data.error || "แก้ไขตัวเชื่อมต่อไม่สำเร็จ");
      return data;
    },
    async deleteConnector(id) {
      const { res, data } = await request("/api/connectors/" + encodeURIComponent(id), { method: "DELETE" });
      if (!res.ok && res.status !== 404) throw new Error(data.error || "ลบตัวเชื่อมต่อไม่สำเร็จ");
      return data;
    },
    async listDrafts() {
      const { res, data } = await request("/api/drafts");
      if (!res.ok) throw new Error(data.error || "โหลดรายการฉบับร่างไม่สำเร็จ");
      return data;
    },
    // Creates a PENDING draft only. Never sends.
    async createDraft(payload) {
      const { res, data } = await request("/api/drafts", { method: "POST", body: payload });
      if (!res.ok) throw new Error(data.error || "สร้างฉบับร่างไม่สำเร็จ");
      return data;
    },
    // Only the explicit "ยืนยันส่งจริง" button calls this.
    async sendDraft(id) {
      const { res, data } = await request("/api/drafts/" + encodeURIComponent(id) + "/send", {
        method: "POST", body: {},
      });
      if (!res.ok) {
        const err = new Error(data.error || "ส่งไม่สำเร็จ");
        err.draft = data.draft;
        throw err;
      }
      return data;
    },
    async discardDraft(id) {
      const { res, data } = await request("/api/drafts/" + encodeURIComponent(id) + "/discard", {
        method: "POST", body: {},
      });
      if (!res.ok) throw new Error(data.error || "ยกเลิกฉบับร่างไม่สำเร็จ");
      return data;
    },
    async listRoutineRuns(id) {
      const { res, data } = await request("/api/routines/" + encodeURIComponent(id) + "/runs");
      if (!res.ok) throw new Error(data.error || "โหลดประวัติการทำงานไม่สำเร็จ");
      return data;
    },
    async listFiles() {
      const { res, data } = await request("/api/files");
      if (!res.ok) throw new Error(data.error || "โหลดรายการไฟล์ไม่สำเร็จ");
      return data;
    },
    async saveFile(payload) {
      const { res, data } = await request("/api/files", { method: "POST", body: payload });
      if (!res.ok) throw new Error(data.error || "บันทึกไฟล์ไม่สำเร็จ");
      return data;
    },
    async getFile(id) {
      const { res, data } = await request("/api/files/" + encodeURIComponent(id));
      if (!res.ok) throw new Error(data.error || "อ่านไฟล์ไม่สำเร็จ");
      return data;
    },
    async deleteFile(id) {
      const { res, data } = await request("/api/files/" + encodeURIComponent(id), { method: "DELETE" });
      if (!res.ok && res.status !== 404) throw new Error(data.error || "ลบไฟล์ไม่สำเร็จ");
      return data;
    },
    async listArtifacts() {
      const { res, data } = await request("/api/artifacts");
      if (!res.ok) throw new Error(data.error || "โหลดรายการตัวอย่างเว็บไม่สำเร็จ");
      return data;
    },
    async createArtifact(payload) {
      const { res, data } = await request("/api/artifacts", { method: "POST", body: payload });
      if (!res.ok) throw new Error(data.error || "เผยแพร่ตัวอย่างเว็บไม่สำเร็จ");
      return data;
    },
    async deleteArtifact(id) {
      const { res, data } = await request("/api/artifacts/" + encodeURIComponent(id), { method: "DELETE" });
      if (!res.ok && res.status !== 404) throw new Error(data.error || "ลบตัวอย่างเว็บไม่สำเร็จ");
      return data;
    },
    async listNotifications({ unreadOnly = false, limit = 50 } = {}) {
      const qs = new URLSearchParams();
      if (unreadOnly) qs.set("unread_only", "1");
      if (limit) qs.set("limit", String(limit));
      const { res, data } = await request("/api/notifications?" + qs.toString());
      if (!res.ok) throw new Error(data.error || "โหลดการแจ้งเตือนไม่สำเร็จ");
      return data;
    },
    async markNotificationsRead({ id = null, all = false } = {}) {
      const { res, data } = await request("/api/notifications/read", {
        method: "POST", body: all ? { all: true } : { id },
      });
      if (!res.ok) throw new Error(data.error || "อัปเดตสถานะการแจ้งเตือนไม่สำเร็จ");
      return data;
    },
    async deleteNotification(id) {
      const { res, data } = await request("/api/notifications/" + encodeURIComponent(id), { method: "DELETE" });
      if (!res.ok && res.status !== 404) throw new Error(data.error || "ลบการแจ้งเตือนไม่สำเร็จ");
      return data;
    },
  };
}

function bytesToBase64(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = "";
  for (const b of arr) binary += String.fromCharCode(b);
  return btoa(binary);
}

function base64ToBytes(text) {
  const binary = atob(String(text || ""));
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

export function createRemoteComputeProvider({
  client = createCoreClient(),
  providerId = "instabox",
} = {}) {
  return {
    id: providerId,
    endpoint: "/api/compute",
    status: (signal) => client.compute("status", null, signal),
    wake: (signal) => client.compute("wake", {}, signal),
    exec: (command, { cwd, timeoutMs, signal } = {}) =>
      client.compute("exec", { command, cwd, timeoutMs }, signal),
    readFile: async (path, signal) => {
      const data = await client.compute("read-file", { path }, signal);
      return base64ToBytes(data.bytes || "");
    },
    writeFile: async (path, data, signal) => {
      const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
      await client.compute("write-file", { path, contentBase64: bytesToBase64(bytes) }, signal);
    },
    screenshot: async (signal) => {
      const data = await client.compute("screenshot", {}, signal);
      if (!data?.bytes) return null;
      return base64ToBytes(data.bytes);
    },
    pause: (signal) => client.compute("pause", {}, signal),
  };
}

export async function streamCoreChat({
  model, messages, tools, maxTokens, max_tokens, streamOptions, onDelta, signal, fetchImpl = globalThis.fetch,
} = {}) {
  const res = await fetchImpl("/api/gateway/chat", {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
    body: JSON.stringify({
      model,
      messages,
      stream: true,
      max_tokens: clampMaxTokens(maxTokens ?? max_tokens, DEFAULT_CHAT_MAX_TOKENS),
      stream_options: streamOptions ?? { include_usage: true },
      ...(tools && tools.length ? { tools } : {}),
    }),
    signal,
  });
  if (!res.ok) {
    let message = "เกตเวย์ตอบกลับผิดพลาด";
    let bodyCode;
    try {
      const body = await res.json();
      message = (typeof body.error === "string" ? body.error : body.error?.message) || body.message || message;
      bodyCode = body.code;
    } catch { /* keep default */ }
    const err = new Error(message);
    err.status = res.status;
    const credit = bodyCode === "insufficient_credits"
      ? { code: "insufficient_credits", kind: res.status === 429 ? "insufficient_credits" : "quota" }
      : classifyCreditError(res.status, message);
    if (credit) {
      err.code = "insufficient_credits";
      err.kind = credit.kind || "insufficient_credits";
      // Localize raw upstream text if an older server passed it through.
      if (!/[ก-๙]/.test(message)) err.message = classifyCreditError(res.status === 429 ? 429 : 402, message)?.message || message;
    } else if (res.status === 429 || bodyCode === "rate_limit") {
      err.kind = "rate_limit";
      const ra = res.headers?.get?.("retry-after");
      if (ra != null && ra !== "") err.retryAfterMs = parseRetryAfterMs(ra);
    }
    throw err;
  }
  if (!res.body) throw new Error("เกตเวย์ไม่ได้ส่งข้อมูลกลับมา ลองใหม่อีกครั้ง");

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let content = "";
  let usage = null;
  let finishReason = null;
  const toolCalls = new Map();
  let complete = false;
  stream: for (;;) {
    const { done, value } = await reader.read();
    if (done && !buffer) break;
    buffer += done ? "\n" : decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) continue;
      const data = trimmed.slice(5).trim();
      if (data === "[DONE]") {
        complete = true;
        reader.cancel().catch(() => {});
        break stream;
      }
      if (!data) continue;
      const chunk = JSON.parse(data);
      if (chunk.error) throw new Error("Gateway stream error");
      const reason = chunk.choices?.[0]?.finish_reason;
      if (reason && !["stop", "tool_calls", "length"].includes(reason)) throw new Error("คำตอบไม่สมบูรณ์");
      if (reason) { complete = true; finishReason = reason; }
      if (chunk.usage) usage = chunk.usage;
      const delta = chunk.choices?.[0]?.delta;
      if (!delta) continue;
      if (delta.content) {
        content += delta.content;
        onDelta?.(delta.content);
      }
      for (const tc of delta.tool_calls ?? []) {
        const cur = toolCalls.get(tc.index) ?? { id: "", name: "", arguments: "" };
        if (tc.id) cur.id = tc.id;
        if (tc.function?.name) cur.name += tc.function.name;
        if (tc.function?.arguments) cur.arguments += tc.function.arguments;
        toolCalls.set(tc.index, cur);
      }
    }
  }
  if (!complete) throw new Error("สตรีมขาดก่อนจบ");
  return { content, toolCalls: [...toolCalls.values()], usage, finishReason };
}
