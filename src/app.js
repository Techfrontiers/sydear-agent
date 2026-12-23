import { runTurn } from "./agent.js";
import { McpClient } from "./mcp.js";
import { registerClock } from "./skills.js";
import { MODELS, streamChat } from "./gateway.js";
import { GATEWAY_BASE } from "./provider.js";
import { CREDIT_TOPUP_BUTTON_LABEL, CREDIT_TOPUP_LABEL, CREDIT_TOPUP_URL, INSUFFICIENT_CREDITS, isCreditError, isCreditMessage } from "./credit-errors.js";
import { DEFAULT_TURN_BUDGET_TOKENS, boundTurnBudgetTokens } from "./context-budget.js";
import { createRateQueue } from "./rate-queue.js";
import { originOf } from "./safe-url.js";
import { envTimeouts } from "./timeouts.js";
import {
  computeSystemPrompt, createComputeProvider, registerComputeTools,
} from "./compute.js";
import "./compute-instabox.js";
import { ToolRegistry } from "./tools.js";
import { extractSkillSlashCommand, loadBundledSkills, skillsSystemPrompt, userSkillsSystemPrompt } from "./skills.js";
import { VAULT_KIND_LABELS } from "./vault.js";
import { connectorsSystemPrompt, registerConnectorDraftTool } from "./connectors.js";
import { createMemoryStorage } from "./storage.js";
import { createIndexedDBStorage } from "./storage-indexeddb.js";
import { createSessionManager } from "./sessions.js";
import { AUTO_LEARN_KEY, AUTO_MEMORY_PROMPT, autoLearnEnabled, createMemoryManager, memoryCandidate, registerMemoryTools } from "./memory.js";
import { buildContext, createMemoryReviewState, resolveMemoryApproval } from "./context.js";
import { migrateLegacyMemory, saveLegacyMemory } from "./legacy-migration.js";
import { createCoreClient, createRemoteComputeProvider, streamCoreChat } from "./core-client.js";
import { syncMemoriesFromCore, syncSessionsFromCore } from "./core-sync.js";
import { renderMarkdownInto, copyButton } from "./markdown.js";
import {
  approveTool, confirmBudgetContinue, confirmDialog, confirmWithContent, infoDialog, promptDialog, readAllowAlways, resetAllowAlways,
} from "./dialogs.js";
import { formatScheduleThai } from "./routines.js";
import { registerWebTools } from "./web-tools.js";
import { registerSelfManagementTools } from "./self-tools.js";
import { registerLocationTool } from "./location-tools.js";
import { formatFileSize, registerFileTools } from "./file-tools.js";
import { formatRemainingTtl, registerArtifactTools } from "./artifact-tools.js";
import { createVoiceController, SPEAK_LABEL } from "./voice.js";
import { filterSessions, formatSessionMarkdown, safeExportFilename } from "./chat-export.js";
import {
  AGENT_NAME_MAX_CHARS, AGENT_PERSONA_MAX_CHARS, DEFAULT_AGENT_NAME,
  identitySystemPrompt, normalizeAgentName, normalizeAgentPersona, registerAccountStatusTool,
} from "./identity.js";
import {
  MAX_ATTACHMENTS, MAX_IMAGE_DIMENSION, MAX_IMAGE_SOURCE_BYTES, MAX_TEXT_FILE_BYTES, IMAGE_TARGET_CHARS,
  buildUserContent, classifyFile, contentHasImages, contentImages, contentText, decodeTextBytes,
  bytesToBase64, formatBytes, friendlyVisionError, isSafeImageDataUrl, safeFileName, sanitizeMedia, truncateTextFile,
} from "./attachments.js";

const $ = (id) => document.getElementById(id);
const chatEl = $("chat"), inputEl = $("input"), sendBtn = $("send");
const modelEl = $("model"), keyEl = $("apiKey"), keyStateEl = $("keyState");

const KEY_STORAGE = "sydear-agent.gateway-key";
const MODEL_STORAGE = "sydear-agent.model";
const AGENT_NAME_STORAGE = "sydear-agent.agent-name";
const AGENT_PERSONA_STORAGE = "sydear-agent.agent-persona";
const CUSTOM_URL_STORAGE = "sydear-agent.custom-base-url";
const CUSTOM_KEY_STORAGE = "sydear-agent.custom-key";
const CUSTOM_ORIGIN_STORAGE = "sydear-agent.confirmed-origin";
const COMPUTE_PROVIDER_STORAGE = "sydear-agent.compute-provider";
const INSTABOX_KEY_STORAGE = "sydear-agent.instabox-key";
const INSTABOX_MACHINE_STORAGE = "sydear-agent.instabox-machine";
const history = []; // {role, content} — ไม่รวม system prompt
const pendingAttachments = []; // { id, kind, name, bytes, dataUrl?, text?, truncated? }
const coreClient = createCoreClient();
const appRateQueue = createRateQueue();
const TURN_BUDGET_KEY = "sydear-agent.turn-budget";
function getTurnBudgetTokens() {
  if (coreMode && coreSettings && coreSettings.turnBudgetTokens != null) {
    return boundTurnBudgetTokens(coreSettings.turnBudgetTokens, DEFAULT_TURN_BUDGET_TOKENS);
  }
  const raw = localStorage.getItem(TURN_BUDGET_KEY);
  return raw == null ? DEFAULT_TURN_BUDGET_TOKENS : boundTurnBudgetTokens(raw, DEFAULT_TURN_BUDGET_TOKENS);
}
function renderTurnBudgetInput() {
  const el = $("turnBudgetTokens");
  if (el) el.value = String(getTurnBudgetTokens());
}
const coreBoot = await coreClient.me();
const coreMode = coreBoot.mode === "core";
const coreSyncActive = () => coreMode && coreBoot.authenticated;
let coreSettings = null;
if (coreMode) document.body?.classList?.add("core-mode");
if (coreMode && !coreBoot.authenticated) {
  document.body?.classList?.add("core-unauth");
  if (inputEl) inputEl.disabled = true;
  if (sendBtn) sendBtn.disabled = true;
  if ($("toggleSettings")) $("toggleSettings").disabled = true;
  if ($("settings")) $("settings").inert = true;
  if (modelEl) modelEl.disabled = true;
}
if (coreMode && $("loginLink") && coreBoot.loginUrl) $("loginLink").href = coreBoot.loginUrl;

// Build version stamped into index.html by Core (absent in standalone static mode).
const initialBuild = document.querySelector?.('meta[name="sydear-build"]')?.getAttribute("content") || "";
const RECONNECT_KEY = "sydear-agent.reconnect-attempts";
const UPDATE_RELOAD_KEY = "sydear-agent.reloaded-for-build";
const RECONNECT_MAX_ATTEMPTS = 20;
const RECONNECT_DELAY_MS = 3000;
// Server restarting (502/503/504 from the proxy): show a gentle notice and retry
// instead of kicking the user to the login gate or static mode.
if (coreMode && coreBoot.transientError) {
  let attempts = 0;
  try { attempts = Number(sessionStorage.getItem(RECONNECT_KEY)) || 0; } catch { /* ignore */ }
  const banner = document.createElement("div");
  banner.id = "reconnectBanner";
  banner.setAttribute("role", "status");
  banner.style.cssText = "position:fixed;left:0;right:0;top:0;z-index:9999;padding:10px 14px;text-align:center;" +
    "background:#7c3aed;color:#fff;font:14px system-ui,sans-serif";
  banner.textContent = attempts < RECONNECT_MAX_ATTEMPTS
    ? "กำลังเชื่อมต่อเซิร์ฟเวอร์อีกครั้ง… (กำลังอัปเดตระบบ กรุณารอสักครู่)"
    : "เชื่อมต่อเซิร์ฟเวอร์ไม่ได้ชั่วคราว กรุณาลองรีเฟรชหน้านี้อีกครั้ง";
  document.body?.append(banner);
  if (inputEl) inputEl.disabled = true;
  if (sendBtn) sendBtn.disabled = true;
  if (attempts < RECONNECT_MAX_ATTEMPTS) {
    try { sessionStorage.setItem(RECONNECT_KEY, String(attempts + 1)); } catch { /* ignore */ }
    setTimeout(() => location.reload(), RECONNECT_DELAY_MS);
  }
} else {
  try { sessionStorage.removeItem(RECONNECT_KEY); } catch { /* ignore */ }
}

for (const model of MODELS) {
  const opt = document.createElement("option");
  opt.value = opt.textContent = model;
  modelEl.append(opt);
}
const storedModel = localStorage.getItem(MODEL_STORAGE);
modelEl.value = MODELS.includes(storedModel) ? storedModel : MODELS[0];
modelEl.addEventListener("change", () => localStorage.setItem(MODEL_STORAGE, modelEl.value));

keyEl.value = coreMode ? "" : (localStorage.getItem(KEY_STORAGE) || "");
renderKeyState();
$("toggleSettings").addEventListener("click", async () => {
  $("settings").classList.toggle("open");
  if ($("settings").classList.contains("open")) {
    await inspectMemoryPreview();
    if (coreSyncActive()) {
      loadFiles().catch(() => {});
      loadArtifacts().catch(() => {});
    }
  }
});
renderTurnBudgetInput();
$("saveTurnBudget")?.addEventListener?.("click", async () => {
  const val = boundTurnBudgetTokens($("turnBudgetTokens")?.value, DEFAULT_TURN_BUDGET_TOKENS);
  if ($("turnBudgetTokens")) $("turnBudgetTokens").value = String(val);
  localStorage.setItem(TURN_BUDGET_KEY, String(val));
  if (coreMode && coreBoot.authenticated) {
    try {
      coreSettings = await coreClient.saveSettings({ turnBudgetTokens: val });
      renderCoreSettings();
    } catch (err) {
      showToast(err?.message || "บันทึกเพดานงบไม่สำเร็จ");
      return;
    }
  }
  showToast(val === 0 ? "ตั้งค่าไม่จำกัดงบต่องานแล้ว" : `บันทึกเพดานงบต่องาน ${val.toLocaleString("en-US")} tokens แล้ว`);
});
$("saveKey").addEventListener("click", async () => {
  const key = keyEl.value.trim();
  if (coreMode) {
    try {
      coreSettings = await coreClient.saveSettings(key ? { sydearApiKey: key } : {});
      keyEl.value = "";
      renderCoreSettings();
      showToast(key ? "บันทึกคีย์แล้ว" : "ใช้คีย์ที่บันทึกไว้ต่อไป");
    } catch (err) { keyStateEl.textContent = err.message; }
    return;
  }
  if (key) localStorage.setItem(KEY_STORAGE, key);
  else localStorage.removeItem(KEY_STORAGE);
  renderKeyState();
  showToast(key ? "บันทึกคีย์แล้ว" : "ล้างคีย์แล้ว");
});
function renderKeyState() {
  if (coreMode) {
    keyStateEl.textContent = coreSettings?.hasSydearKey
      ? "บันทึกคีย์บนเซิร์ฟเวอร์แล้ว · " + (coreSettings.sydearKeyMask || "")
      : "ยังไม่มีคีย์ กรุณากรอกคีย์หรือกดออกคีย์อัตโนมัติ";
    return;
  }
  keyStateEl.textContent = localStorage.getItem(KEY_STORAGE)
    ? "บันทึกคีย์แล้ว (เก็บในเบราว์เซอร์นี้เท่านั้น)"
    : "ยังไม่มีคีย์ กรุณากรอกคีย์ก่อนเริ่มสนทนา";
}

function currentProviderSettings() {
  if (coreMode) {
    return { provider: "sydear", baseUrl: "/api/gateway/chat", apiKey: coreSettings?.hasSydearKey ? "core" : "" };
  }
  const customUrl = ($("customBaseUrl")?.value || localStorage.getItem(CUSTOM_URL_STORAGE) || "").trim();
  const customOn = $("customProvider")?.checked || Boolean(localStorage.getItem(CUSTOM_URL_STORAGE));
  if (!customOn || !customUrl) {
    return { provider: "sydear", baseUrl: GATEWAY_BASE, apiKey: localStorage.getItem(KEY_STORAGE) || "" };
  }
  return {
    provider: "custom",
    baseUrl: customUrl,
    apiKey: localStorage.getItem(CUSTOM_KEY_STORAGE) || "",
    confirmedOrigin: localStorage.getItem(CUSTOM_ORIGIN_STORAGE) || "",
  };
}

function currentCompute() {
  if (coreMode) {
    const provider = coreSettings?.computeProvider || $("computeProvider")?.value || "none";
    if (provider !== "instabox") return createComputeProvider({ provider: "none" });
    return createRemoteComputeProvider({ client: coreClient, providerId: "instabox" });
  }
  const provider = localStorage.getItem(COMPUTE_PROVIDER_STORAGE) || "none";
  return createComputeProvider({
    provider,
    apiKey: localStorage.getItem(INSTABOX_KEY_STORAGE) || "",
    machineId: localStorage.getItem(INSTABOX_MACHINE_STORAGE) || "",
    timeoutMs: envTimeouts().toolMs,
  });
}

function renderComputeState(text) {
  if ($("computeState")) $("computeState").textContent = text;
}

if ($("customBaseUrl")) $("customBaseUrl").value = localStorage.getItem(CUSTOM_URL_STORAGE) || "";
if ($("customProvider")) $("customProvider").checked = Boolean(localStorage.getItem(CUSTOM_URL_STORAGE));
if ($("computeProvider")) $("computeProvider").value = localStorage.getItem(COMPUTE_PROVIDER_STORAGE) || "none";
if ($("instaboxMachine")) $("instaboxMachine").value = localStorage.getItem(INSTABOX_MACHINE_STORAGE) || "";
renderComputeState((localStorage.getItem(COMPUTE_PROVIDER_STORAGE) || "none") === "none"
  ? "ยังไม่ได้เชื่อมต่อเครื่อง · ไม่มีค่าใช้จ่ายด้านเครื่อง"
  : "เลือก InstaBox แล้ว กรุณากรอกคีย์ InstaBox ของท่าน");

// Header user chip: small avatar initial + ellipsized name/credits.
function renderMemberBadge(text, who) {
  const badge = $("memberBadge");
  if (!badge) return;
  badge.title = text;
  if (typeof document.createElement !== "function" || typeof badge.replaceChildren !== "function") {
    badge.textContent = text;
    return;
  }
  const avatar = document.createElement("span");
  avatar.className = "avatar";
  avatar.setAttribute?.("aria-hidden", "true");
  avatar.textContent = String(who || "S").trim().charAt(0) || "S";
  const label = document.createElement("span");
  label.className = "who";
  label.textContent = text;
  badge.replaceChildren(avatar, label);
  const whoEl = $("settingsWho");
  if (whoEl) whoEl.textContent = String(who || "สมาชิก SYDEAR");
  fetch("/app/update.json").then(r => r.ok ? r.json() : null).then(info => {
    const note = $("appVersionNote");
    if (note && info) note.textContent = "เวอร์ชันล่าสุด " + info.versionName + " (รุ่น " + info.versionCode + ")";
    else if (note) note.textContent = "ยังไม่มีไฟล์ให้ดาวน์โหลด";
  }).catch(() => {});
  const creditEl = $("welcomeCredit");
  if (creditEl && coreBoot.creditBalance != null)
    creditEl.textContent = "เครดิต " + Number(coreBoot.creditBalance).toLocaleString("th-TH");
  const summary = $("settingsSummary");
  if (summary && coreBoot.creditBalance != null)
    summary.textContent = "เครดิตคงเหลือ " + Number(coreBoot.creditBalance).toLocaleString("th-TH") + " · ใช้เครดิต SYDEAR Gateway";
}

function syncStatusPills() {
  for (const id of ["keyState", "computeState", "telegramState", "advancedState", "saved", "identityState"]) {
    const el = $(id);
    if (!el?.classList?.toggle) continue;
    const text = el.textContent || "";
    const ok = /บันทึกคีย์|ออกคีย์|กำลังทำงาน|เชื่อมต่อแล้ว|พร้อม|บันทึกคีย์เครื่องแล้ว|ใช้ปลายทางกำหนดเอง|บันทึกแล้ว|ย้ายแล้ว/.test(text) &&
      !/ยังไม่|ผิดพลาด|หยุดอยู่/.test(text);
    el.classList.toggle("ok", ok);
  }
}

function telegramLabel(status) {
  if (!status || status.state === "stopped") return "หยุดอยู่";
  if (status.state === "running") return "กำลังทำงาน";
  return "ผิดพลาด" + (status.lastError ? " · " + status.lastError : "");
}

function renderCoreSettings() {
  if (!coreMode || !coreSettings) return;
  if (MODELS.includes(coreSettings.model)) modelEl.value = coreSettings.model;
  if ($("computeProvider")) $("computeProvider").value = coreSettings.computeProvider || "none";
  if ($("instaboxMachine")) $("instaboxMachine").value = coreSettings.instaboxMachineId || "";
  if ($("instaboxMachineName")) $("instaboxMachineName").value = coreSettings.instaboxMachineName || "";
  if ($("telegramOwnerId")) $("telegramOwnerId").value = coreSettings.telegramOwnerId || "";
  if ($("telegramEnabled")) $("telegramEnabled").checked = Boolean(coreSettings.telegramEnabled);
  renderTurnBudgetInput();
  if ($("memberBadge")) {
    const credit = coreBoot.creditBalance == null ? "" : " · เครดิต " + coreBoot.creditBalance;
    renderMemberBadge((coreBoot.displayName || coreBoot.email || coreBoot.userId || "สมาชิก SYDEAR") + credit,
      coreBoot.displayName || coreBoot.email || coreBoot.userId || "S");
  }
  renderKeyState();
  renderComputeState(coreSettings.computeProvider === "instabox"
    ? (coreSettings.hasInstaboxKey
      ? "บันทึกคีย์เครื่องแล้ว · " + (coreSettings.instaboxKeyMask || "")
      : "เลือก InstaBox แล้ว กรุณากรอกคีย์ InstaBox ของท่าน")
    : "ยังไม่ได้เชื่อมต่อเครื่อง · ไม่มีค่าใช้จ่ายด้านเครื่อง");
  if ($("telegramState")) $("telegramState").textContent = telegramLabel(coreSettings.telegram);
  if ($("apiKey")) $("apiKey").placeholder = "กรอกคีย์ใหม่ หรือเว้นว่างไว้เพื่อใช้คีย์ที่บันทึกไว้";
  if ($("instaboxKey")) $("instaboxKey").placeholder = coreSettings.hasInstaboxKey
    ? "คีย์ที่บันทึกไว้ " + coreSettings.instaboxKeyMask + " (วางคีย์ใหม่เพื่อเปลี่ยน)"
    : "ibk_... เก็บเข้ารหัสบนเซิร์ฟเวอร์";
}

if (coreMode && coreBoot.authenticated) {
  try {
    coreSettings = await coreClient.settings();
    renderCoreSettings();
  } catch (err) {
    keyStateEl.textContent = err.message;
  }
}

// ตัวตนของผู้ช่วย: ซิงค์กับเซิร์ฟเวอร์เมื่อเข้าสู่ระบบ และใช้ localStorage เป็นค่าสำรอง/โหมดสแตนด์อโลน
const agentIdentity = {
  agentName: normalizeAgentName(localStorage.getItem(AGENT_NAME_STORAGE)),
  agentPersona: normalizeAgentPersona(localStorage.getItem(AGENT_PERSONA_STORAGE)),
};
function renderIdentity() {
  if ($("agentName")) $("agentName").value = agentIdentity.agentName === DEFAULT_AGENT_NAME ? "" : agentIdentity.agentName;
  if ($("agentPersona")) $("agentPersona").value = agentIdentity.agentPersona;
  if ($("brandTitle")) $("brandTitle").textContent = agentIdentity.agentName;
  if ($("welcomeTitle")) $("welcomeTitle").textContent = "ยินดีต้อนรับสู่ " + agentIdentity.agentName;
  if (typeof document !== "undefined") document.title = agentIdentity.agentName;
}
function rememberIdentity() {
  localStorage.setItem(AGENT_NAME_STORAGE, agentIdentity.agentName);
  localStorage.setItem(AGENT_PERSONA_STORAGE, agentIdentity.agentPersona);
}
if ($("agentName")) $("agentName").maxLength = AGENT_NAME_MAX_CHARS;
if ($("agentPersona")) $("agentPersona").maxLength = AGENT_PERSONA_MAX_CHARS;
renderIdentity();
if (coreSyncActive()) {
  try {
    const remote = await coreClient.identity();
    agentIdentity.agentName = normalizeAgentName(remote.agent_name);
    agentIdentity.agentPersona = normalizeAgentPersona(remote.agent_persona);
    rememberIdentity();
    renderIdentity();
  } catch { /* ใช้ค่าที่เก็บไว้ในเครื่องนี้ต่อไป */ }
}
$("saveIdentity")?.addEventListener("click", async () => {
  const next = {
    agentName: normalizeAgentName($("agentName")?.value),
    agentPersona: normalizeAgentPersona($("agentPersona")?.value),
  };
  const stateEl = $("identityState");
  try {
    if (coreSyncActive()) {
      const saved = await coreClient.saveIdentity({ agent_name: next.agentName, agent_persona: next.agentPersona });
      next.agentName = normalizeAgentName(saved.agent_name);
      next.agentPersona = normalizeAgentPersona(saved.agent_persona);
    }
    agentIdentity.agentName = next.agentName;
    agentIdentity.agentPersona = next.agentPersona;
    rememberIdentity();
    renderIdentity();
    if (stateEl) stateEl.textContent = "บันทึกตัวตนของผู้ช่วยแล้ว";
    showToast("บันทึกตัวตนของผู้ช่วยแล้ว");
  } catch (err) {
    if (stateEl) stateEl.textContent = "บันทึกตัวตนของผู้ช่วยไม่สำเร็จ: " + (err?.message || "ข้อผิดพลาด");
  }
});

$("saveAdvanced")?.addEventListener("click", async () => {
  const enabled = $("customProvider").checked;
  const url = $("customBaseUrl").value.trim();
  const key = $("customKey").value.trim();
  $("customKey").value = "";
  if (!enabled || !url) {
    localStorage.removeItem(CUSTOM_URL_STORAGE);
    localStorage.removeItem(CUSTOM_KEY_STORAGE);
    localStorage.removeItem(CUSTOM_ORIGIN_STORAGE);
    $("advancedState").textContent = "ใช้ SYDEAR Gateway ตามค่าเริ่มต้น";
    return;
  }
  try {
    const origin = originOf(url);
    if (!await confirmDialog({ title: "ยืนยันการใช้ปลายทางนี้?", text: origin })) return;
    localStorage.setItem(CUSTOM_URL_STORAGE, url);
    if (key) localStorage.setItem(CUSTOM_KEY_STORAGE, key);
    localStorage.setItem(CUSTOM_ORIGIN_STORAGE, origin);
    $("advancedState").textContent = "ใช้ปลายทางกำหนดเอง: " + origin;
    showToast("บันทึกปลายทางแล้ว");
  } catch (err) {
    $("advancedState").textContent = err.message;
  }
});
$("saveCompute")?.addEventListener("click", async () => {
  const provider = $("computeProvider").value === "instabox" ? "instabox" : "none";
  const key = $("instaboxKey").value.trim();
  $("instaboxKey").value = "";
  if (coreMode) {
    try {
      coreSettings = await coreClient.saveSettings({
        computeProvider: provider,
        instaboxApiKey: key,
        instaboxMachineId: $("instaboxMachine").value.trim(),
        instaboxMachineName: $("instaboxMachineName")?.value.trim() || "",
      });
      renderCoreSettings();
      if (provider === "none") return;
      const status = await currentCompute().status();
      renderComputeState(status.detail || status.state);
      showToast("บันทึกการตั้งค่าเครื่องแล้ว");
    } catch (err) { renderComputeState(err.message); }
    return;
  }
  localStorage.setItem(COMPUTE_PROVIDER_STORAGE, provider);
  if (key) localStorage.setItem(INSTABOX_KEY_STORAGE, key);
  const machine = $("instaboxMachine").value.trim();
  if (machine) localStorage.setItem(INSTABOX_MACHINE_STORAGE, machine);
  else localStorage.removeItem(INSTABOX_MACHINE_STORAGE);
  if (provider === "none") {
    renderComputeState("ยังไม่ได้เชื่อมต่อเครื่อง · ไม่มีค่าใช้จ่ายด้านเครื่อง");
    return;
  }
  try {
    const status = await currentCompute().status();
    renderComputeState(status.detail || status.state);
  } catch (err) {
    renderComputeState(err.message + " · หากเบราว์เซอร์ไม่สามารถเชื่อมต่อ InstaBox ได้โดยตรง กรุณาใช้งานผ่านระบบเซิร์ฟเวอร์");
  }
});
$("checkCompute")?.addEventListener("click", async () => {
  try {
    const status = await currentCompute().status();
    const name = status.machineId ? " · " + status.machineId : "";
    renderComputeState((status.detail || status.state) + name);
  } catch (err) { renderComputeState(err.message); }
});
$("pauseCompute")?.addEventListener("click", async () => {
  const provider = coreMode
    ? (coreSettings?.computeProvider || "none")
    : (localStorage.getItem(COMPUTE_PROVIDER_STORAGE) || "none");
  if (provider === "none") {
    renderComputeState("ยังไม่ได้เชื่อมต่อเครื่อง");
    return;
  }
  if (!await confirmDialog({ title: "ยืนยันการพักการทำงานเครื่อง InstaBox?", icon: "warning", confirmText: "ยืนยัน" })) return;
  try { renderComputeState((await currentCompute().pause()).detail || "พักแล้ว"); }
  catch (err) { renderComputeState(err.message); }
});
$("issueKey")?.addEventListener("click", async () => {
  if (!coreMode) return;
  try {
    const issued = await coreClient.issueKey();
    coreSettings = await coreClient.settings();
    renderCoreSettings();
    keyStateEl.textContent = "ออกคีย์แล้ว · " + (issued.sydearKeyMask || coreSettings.sydearKeyMask || "");
    showToast("ออกคีย์ SYDEAR แล้ว");
  } catch (err) { keyStateEl.textContent = err.message; }
});
$("clearSydearKey")?.addEventListener("click", async () => {
  if (!coreMode) return;
  if (!await confirmDialog({ title: "ลบคีย์ SYDEAR ที่บันทึกไว้?", text: "ท่านจะต้องกรอกหรือออกคีย์ใหม่ก่อนใช้งานครั้งถัดไป", icon: "warning", confirmText: "ลบ", danger: true })) return;
  try {
    coreSettings = await coreClient.saveSettings({ clearSydearKey: true });
    renderCoreSettings();
  } catch (err) { keyStateEl.textContent = err.message; }
});
$("clearInstaboxKey")?.addEventListener("click", async () => {
  if (!await confirmDialog({ title: "ลบคีย์เครื่องทำงานที่บันทึกไว้?", text: "เครื่องทำงานจะถูกตัดการเชื่อมต่อจนกว่าจะบันทึกคีย์ใหม่", icon: "warning", confirmText: "ลบ", danger: true })) return;
  if (coreMode) {
    try {
      coreSettings = await coreClient.saveSettings({ clearInstaboxKey: true });
      renderCoreSettings();
    } catch (err) { renderComputeState(err.message); }
    return;
  }
  localStorage.removeItem(INSTABOX_KEY_STORAGE);
  renderComputeState("ลบคีย์เครื่องในเบราว์เซอร์แล้ว");
});
$("saveTelegram")?.addEventListener("click", async () => {
  if (!coreMode) return;
  try {
    coreSettings = await coreClient.saveSettings({
      telegramBotToken: $("telegramToken").value.trim(),
      telegramOwnerId: $("telegramOwnerId").value.trim(),
      telegramEnabled: $("telegramEnabled").checked,
    });
    $("telegramToken").value = "";
    renderCoreSettings();
    showToast("บันทึก Telegram แล้ว");
  } catch (err) { $("telegramState").textContent = err.message; }
});
$("clearTelegramToken")?.addEventListener("click", async () => {
  if (!coreMode) return;
  if (!await confirmDialog({ title: "ลบโทเคนบอท Telegram?", text: "บอท Telegram จะหยุดทำงานจนกว่าจะบันทึกโทเคนใหม่", icon: "warning", confirmText: "ลบ", danger: true })) return;
  try {
    coreSettings = await coreClient.saveSettings({ clearTelegramToken: true, telegramEnabled: false });
    renderCoreSettings();
  } catch (err) { $("telegramState").textContent = err.message; }
});
modelEl.addEventListener("change", async () => {
  if (!coreMode) return;
  try { coreSettings = await coreClient.saveSettings({ model: modelEl.value }); }
  catch (err) { keyStateEl.textContent = err.message; }
});

const emptyEl = $("empty");
function setEmptyVisible(visible) {
  if (!emptyEl) return;
  emptyEl.hidden = !visible;
  if (visible && typeof chatEl.append === "function" && !(chatEl.children || []).includes?.(emptyEl)) {
    // Put the welcome card back after the feed was cleared with replaceChildren().
    if (typeof chatEl.prepend === "function") chatEl.prepend(emptyEl);
    else chatEl.append(emptyEl);
  }
}
function clearChat() {
  chatEl.replaceChildren();
  setEmptyVisible(true);
}

const TOOL_PREFIX = "เรียกเครื่องมือ · ";
const ICON_TOOL_RUNNING = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M12 3a9 9 0 1 0 9 9"/></svg>';
const ICON_TOOL_DONE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>';
const richDom = () => typeof document.createDocumentFragment === "function" && typeof document.createElement === "function";
let pendingTools = [];

function decorateTool(el, name) {
  el.classList?.add?.("tool");
  const pill = document.createElement("span");
  pill.className = "tool-pill running";
  const ico = document.createElement("span");
  ico.className = "tool-ico";
  ico.innerHTML = ICON_TOOL_RUNNING; // static icon markup, no user data
  const label = document.createElement("span");
  label.className = "tool-label";
  label.textContent = TOOL_PREFIX + name;
  pill.append(ico, label);
  el.replaceChildren(pill);
  el.rawText = TOOL_PREFIX + name;
  pendingTools.push({ pill, ico });
}
function finishTools() {
  for (const { pill, ico } of pendingTools) {
    pill.className = "tool-pill done";
    ico.innerHTML = ICON_TOOL_DONE;
  }
  pendingTools = [];
}

function showThinking(el, label = "กำลังคิด…") {
  if (!el) return;
  if (!richDom() || typeof el.replaceChildren !== "function") {
    el.textContent = label;
    return;
  }
  const wrap = document.createElement("span");
  wrap.className = "thinking";
  wrap.setAttribute?.("aria-hidden", "true");
  for (let i = 0; i < 3; i++) wrap.append(document.createElement("i"));
  const txt = document.createElement("span");
  txt.className = label === "กำลังคิด…" ? "sr-only" : "thinking-step";
  txt.textContent = label;
  el.replaceChildren(wrap, txt);
}

// Render an assistant reply as safe Markdown, keeping the plain source text in
// rawText (used by copy and by tests that run against a minimal DOM double).
function renderAssistant(el, text) {
  el.rawText = text;
  if (!richDom() || typeof el.replaceChildren !== "function") {
    el.textContent = text;
    return;
  }
  const body = document.createElement("div");
  body.className = "md";
  el.replaceChildren(body);
  renderMarkdownInto(body, text);
  el.classList?.add?.("rendered");
}

function addAssistantFooter(el, metaText) {
  const meta = document.createElement("span");
  meta.className = "meta";
  meta.textContent = metaText || "";
  if (!richDom()) { el.append(meta); return; }
  const row = document.createElement("div");
  row.className = "meta-row";
  row.append(meta);
  if (voice.speechSupported) {
    const speakBtn = document.createElement("button");
    speakBtn.type = "button";
    speakBtn.className = "copy-btn speak-btn";
    speakBtn.textContent = SPEAK_LABEL;
    speakBtn.setAttribute?.("aria-label", SPEAK_LABEL);
    speakBtn.setAttribute?.("aria-pressed", "false");
    speakBtn.onclick = e => { e?.stopPropagation?.(); voice.speak(el.rawText || "", speakBtn); };
    row.append(speakBtn);
  }
  row.append(copyButton("คัดลอก", () => el.rawText || ""));
  el.append(row);
}

// Tools that send data out or change persistent identity always need an
// explicit approval, even though they are registered as local/read-only.
// This breaks the prompt-injection chain read -> publish/fetch.
const ALWAYS_APPROVE_TOOLS = new Set([
  "artifact_publish", "web_fetch", "compute_screenshot", "identity_update",
]);
function needsApproval(name, descriptor) {
  return ALWAYS_APPROVE_TOOLS.has(name);
}

function formatUsageFooter(modelName, usage) {
  if (!usage || !Number.isFinite(usage.totalTokens) || usage.totalTokens <= 0) return modelName;
  const prefix = usage.estimated ? "~" : "";
  const total = usage.totalTokens.toLocaleString("en-US");
  const prompt = Number(usage.promptTokens || 0).toLocaleString("en-US");
  const comp = Number(usage.completionTokens || 0).toLocaleString("en-US");
  const roundsPart = usage.rounds > 1 ? ` • ${usage.rounds} รอบ` : "";
  const creditPart = coreBoot.creditBalance != null
    ? ` • เครดิตคงเหลือ ${Number(coreBoot.creditBalance).toLocaleString("th-TH")}` : "";
  return `${modelName} • ${prefix}${total} tokens (เข้า ${prompt} / ออก ${comp})${roundsPart}${creditPart}`;
}

function addCreditTopupLink(bubble, { onResume = null } = {}) {
  if (!bubble || typeof bubble.append !== "function") return;
  const wrap = document.createElement("div");
  wrap.className = "credit-actions";
  const link = document.createElement("a");
  link.className = "credit-topup-link";
  link.href = CREDIT_TOPUP_URL;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  link.textContent = onResume ? CREDIT_TOPUP_BUTTON_LABEL : CREDIT_TOPUP_LABEL;
  wrap.append(link);
  if (typeof onResume === "function") {
    const resumeBtn = document.createElement("button");
    resumeBtn.type = "button";
    resumeBtn.className = "resume-checkpoint-btn";
    resumeBtn.textContent = "ทำต่อจากจุดเดิม";
    resumeBtn.onclick = () => {
      resumeBtn.disabled = true;
      onResume();
    };
    wrap.append(resumeBtn);
  }
  bubble.append(wrap);
}

function addMessage(role, text = "") {
  setEmptyVisible(false);
  const el = document.createElement("div");
  el.className = "msg " + role;
  el.rawText = text;
  el.textContent = text;
  if (role === "user" && richDom()) renderUserMessage(el, text);
  if (role === "assistant" && richDom() && typeof el.replaceChildren === "function") {
    if (text.startsWith(TOOL_PREFIX)) decorateTool(el, text.slice(TOOL_PREFIX.length));
    else if (text && text !== "กำลังคิด…") renderAssistant(el, text);
  }
  chatEl.append(el);
  chatEl.scrollTop = chatEl.scrollHeight;
  return el;
}

const servers = new Map();
const memoryKey = "sydear-agent.memory";
// Cross-tab memory sync (P2-03): IndexedDB changes do not fire storage
// events, so announce them; legacy localStorage changes arrive via the
// storage event below. Either way the preview refreshes before send.
const memoryChannel = typeof BroadcastChannel !== "undefined"
  ? new BroadcastChannel("sydear-agent.memory-sync") : null;
memoryChannel?.unref?.(); // Node test env: do not hold the event loop open
const announceMemoryChange = () => memoryChannel?.postMessage({ type: "memory-changed" });
$("memory").value = localStorage.getItem(memoryKey) || "";
$("saveMemory").onclick = async () => {
  // Same cross-tab lock as migration. intentSource is captured at
  // click time: an edit/delete queued while another tab migrates
  // supersedes the migrated copies instead of being lost.
  const value = $("memory").value;
  const intentSource = localStorage.getItem(memoryKey) || "";
  const result = await saveLegacyMemory({
    memories, storage: localStorage, key: memoryKey, value, intentSource });
  $("saved").textContent = result.status === "saved" ? "บันทึกแล้ว" : "ล้างแล้ว";
  showToast($("saved").textContent === "บันทึกแล้ว" ? "บันทึกความจำแล้ว" : "ล้างความจำแล้ว");
  announceMemoryChange();
  await renderMemoryPreview();
  memoryReview.markReviewed(); // user's own save in this tab
};
$("memory").oninput = () => { $("saved").textContent = ""; };

function toggle(parent, label, checked, change) {
  const row = document.createElement("label");
  row.className = "row";
  const box = document.createElement("input");
  box.type = "checkbox";
  box.checked = checked;
  box.onchange = () => change(box.checked);
  row.append(box, label);
  parent.append(row);
  return row;
}
const skillKey = s => "sydear-agent.skill." + s.name;
const enabled = s => localStorage.getItem(skillKey(s)) !== "off";
const ready = loadBundledSkills().then(skills => {
  for (const skill of skills) {
    toggle($("skills"), skill.title + " · " + skill.description, enabled(skill),
      on => localStorage.setItem(skillKey(skill), on ? "on" : "off"));
  }
  if (!skills.length) $("skills").textContent = "ไม่สามารถโหลดสกิลได้ กรุณาเปิดเว็บไซต์ผ่านการเชื่อมต่อ HTTP/HTTPS";
  return skills;
});

function renderServers() {
  $("servers").replaceChildren();
  for (const [name, server] of servers) {
    const label = document.createElement("span");
    label.textContent = name + " · " + server.client.url + " · " + server.tools.map(t => t.name).join(", ");
    const row = toggle($("servers"), label, server.active, on => { server.active = on; });
    const remove = document.createElement("button");
    remove.textContent = "ลบ";
    remove.onclick = () => { servers.delete(name); renderServers(); };
    row.append(remove);
  }
}
$("connect").onclick = async () => {
  $("connect").disabled = true;
  $("status").textContent = "กำลังค้นหาเครื่องมือ…";
  try {
    const name = $("serverName").value.trim();
    if (servers.has(name)) throw new Error("ชื่อซ้ำ");
    const client = new McpClient({ name, url: $("serverUrl").value.trim(), token: $("serverToken").value.trim() });
    $("serverToken").value = "";
    const tools = await client.connect();
    client.register(new ToolRegistry(), tools);
    servers.set(name, { client, tools, active: true });
    renderServers();
    $("serverName").value = $("serverUrl").value = "";
    $("status").textContent = "พบ " + tools.length + " เครื่องมือ";
  } catch (e) {
    $("status").textContent = e.message + " · กรุณาตรวจสอบ URL การอนุญาตการเชื่อมต่อ และสิทธิ์การเข้าถึง";
  } finally { $("connect").disabled = false; }
};

// Persistent sessions (on by default; users can opt out in Settings).
// IndexedDB in real browsers, memory fallback.
const persistKey = "sydear-agent.persist-history";
const store = await (async () => {
  try { return await createIndexedDBStorage().init(); }
  catch { return createMemoryStorage().init(); }
})();
if (!store.persistent) {
  // RAM fallback: never pretend data is durable (Stage 2.4 P1-02).
  $("storageWarning").textContent =
    "คำเตือน: เบราว์เซอร์นี้ใช้ที่เก็บข้อมูลถาวรไม่ได้ ห้องสนทนาและความจำรายการจะหายเมื่อปิดหรือโหลดหน้าใหม่ ความจำเดิมจะไม่ถูกลบ";
}
const sessions = createSessionManager(store, { owner: "web-user", channel: "web" });
const memories = createMemoryManager(store, { owner: "web-user" });
async function pushSessionToCore(sessionId, { setActive = false } = {}) {
  if (!coreSyncActive() || !sessionId) return;
  const session = await sessions.get(sessionId);
  if (!session) return;
  const messages = await sessions.history(sessionId);
  await coreClient.saveSession(sessionId, {
    title: session.title,
    messages,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    setActive,
  });
}
async function pushMemoryToCore(record) {
  if (!coreSyncActive() || !record) return record;
  const res = await coreClient.createMemory({
    id: record.id,
    text: record.text,
    source: record.source === "auto" ? "auto" : "manual",
    category: record.category || "",
    scope: record.scope || "personal",
    enabled: record.enabled !== false,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  });
  return res.memory;
}
let memoriesSeq = 0;
async function renderMemories({ ownAction = false } = {}) {
  const seq = ++memoriesSeq;
  const rows = await memories.list();
  if (seq !== memoriesSeq) return;
  const box = $("memoryList");
  box.replaceChildren();
  for (const memory of rows) {
    const row = document.createElement("div");
    row.className = "row";
    const label = document.createElement("span");
    label.textContent = memory.text;
    const sourceBadge = document.createElement("span");
    const isAuto = memory.source === "auto";
    sourceBadge.className = "mem-source" + (isAuto ? " auto" : "");
    sourceBadge.textContent = isAuto ? "เรียนรู้อัตโนมัติ" : "ตั้งค่าเอง";
    const toggleBox = document.createElement("input");
    toggleBox.type = "checkbox"; toggleBox.checked = memory.enabled;
    toggleBox.onchange = async () => {
      try {
        if (coreSyncActive()) await coreClient.updateMemory(memory.id, { enabled: toggleBox.checked });
        await memories.setEnabled(memory.id, toggleBox.checked);
        announceMemoryChange();
        await renderMemoryPreview();
        memoryReview.markReviewed();
      } catch (e) {
        toggleBox.checked = !toggleBox.checked;
        $("saved").textContent = e.message;
      }
    };
    const editBtn = document.createElement("button");
    editBtn.type = "button"; editBtn.textContent = "แก้ไข";
    editBtn.onclick = async () => {
      const text = await promptDialog({ title: "แก้ไขความจำ", value: memory.text });
      if (!text) return;
      try {
        let nextText = text;
        if (coreSyncActive()) {
          const res = await coreClient.updateMemory(memory.id, { text });
          nextText = res.memory.text;
        }
        await memories.update(memory.id, nextText);
        announceMemoryChange();
        await renderMemories({ ownAction: true });
      } catch (e) { $("saved").textContent = e.message; }
    };
    const removeBtn = document.createElement("button");
    removeBtn.type = "button"; removeBtn.textContent = "ลบความจำ";
    removeBtn.onclick = async () => {
      if (!await confirmDialog({ title: "ลบความจำนี้?", text: "ลบเฉพาะความจำระยะยาว ประวัติแชทจะยังคงอยู่", icon: "warning", confirmText: "ลบ", danger: true })) return;
      try {
        if (coreSyncActive()) await coreClient.deleteMemory(memory.id);
        await memories.remove(memory.id);
        announceMemoryChange();
        await renderMemories({ ownAction: true });
      } catch (e) { $("saved").textContent = e.message; }
    };
    row.append(toggleBox, label, sourceBadge, editBtn, removeBtn);
    box.append(row);
  }
  await renderMemoryPreview();
  if (ownAction) memoryReview.markReviewed(); // own UI action in this tab
}
let previewSeq = 0;
// P1-07: latest rendered preview != user-reviewed preview. Only
// explicit inspection (opening the memory section, tapping the
// composer indicator, own edit while visible, accepting the send
// confirmation) marks memory reviewed. Cross-tab sync renders into
// possibly-hidden DOM and never counts as consent.
const memoryReview = createMemoryReviewState();
function previewVisible() {
  const el = $("memoryPreview");
  return $("settings").classList.contains?.("open") &&
    $("memoryDetails").open &&
    document.visibilityState === "visible" &&
    el.checkVisibility?.() !== false;
}
async function inspectMemoryPreview() {
  await renderMemoryPreview();
  if (previewVisible()) memoryReview.markReviewed();
  renderMemoryIndicator();
}
function renderMemoryIndicator(built = null) {
  const el = $("memoryIndicator");
  if (!el) return;
  const count = built ? built.memories.length + built.legacyLines.length : 0;
  const unreviewed = built ? memoryReview.isUnreviewed(built) : false;
  el.textContent = count
    ? `ความจำที่จะส่ง ${count} รายการ${unreviewed ? " · ยังไม่ได้ตรวจ" : ""}`
    : "ความจำ: ไม่มี";
  el.classList.toggle("unreviewed", unreviewed);
  el.title = "กดเพื่อตรวจความจำที่จะส่งให้โมเดล";
}
async function renderMemoryPreview() {
  const seq = ++previewSeq;
  const query = inputEl.value || "";
  const built = await buildContext({
    memories, query, legacyText: localStorage.getItem(memoryKey) || "",
  });
  if (seq !== previewSeq) return; // a newer render superseded this one
  $("memoryPreview").textContent = built.previewText;
  memoryReview.noteLatest(built, query); // DOM update is not consent
  renderMemoryIndicator(built);
  return built;
}
if (memoryChannel) memoryChannel.onmessage = () => renderMemories();
globalThis.addEventListener?.("storage", event => {
  if (event.key !== memoryKey) return;
  if (document.activeElement !== $("memory"))
    $("memory").value = event.newValue || "";
  renderMemoryPreview();
});
$("addMemory").onclick = async () => {
  const text = $("newMemory").value.trim();
  if (!text) return;
  try {
    if (coreSyncActive()) {
      const res = await coreClient.createMemory({ text, source: "manual" });
      await store.put("memories", "web-user", res.memory.id, {
        text: res.memory.text,
        scope: res.memory.scope || "personal",
        source: res.memory.source,
        category: res.memory.category || "",
        enabled: res.memory.enabled !== false,
        createdAt: res.memory.createdAt,
        updatedAt: res.memory.updatedAt,
      });
    } else {
      await memories.add(text, { confirmed: true, source: "settings" });
    }
    announceMemoryChange();
    $("newMemory").value = "";
    await renderMemories({ ownAction: true });
  } catch (e) { $("saved").textContent = e.message; }
};
$("migrateMemory").onclick = async () => {
  const legacy = localStorage.getItem(memoryKey) || "";
  if (!legacy) { $("saved").textContent = "ไม่มีความจำเดิมให้ย้าย"; return; }
  if (!await confirmDialog({ title: "ย้ายความจำเดิมเข้ารายการความจำ?", text: "ต้นฉบับของความจำเดิมจะถูกลบหลังย้ายเสร็จ", confirmText: "ยืนยัน" })) return;
  try {
    // Locked, snapshot-checked migration: a concurrent tab edit is
    // never deleted with the source (P1-04).
    const result = await migrateLegacyMemory(
      { memories, storage: localStorage, key: memoryKey });
    if (result.status === "migrated") {
      if (coreSyncActive()) {
        for (const item of result.created) await pushMemoryToCore(item).catch(() => {});
      }
      $("memory").value = "";
      $("saved").textContent = "ย้ายแล้ว " + result.created.length + " รายการ";
    } else if (result.status === "empty") {
      $("saved").textContent = "ไม่มีความจำเดิมให้ย้าย";
    } else {
      $("saved").textContent = result.message;
      $("memory").value = localStorage.getItem(memoryKey) || "";
    }
  } catch (e) {
    $("saved").textContent = e.message;
  }
  announceMemoryChange();
  await renderMemories({ ownAction: true });
};
$("memoryIndicator").onclick = async () => {
  $("settings").classList.add("open");
  $("memoryDetails").open = true;
  await inspectMemoryPreview();
  $("memoryPreview").scrollIntoView({ block: "nearest" });
};
$("memoryDetails").addEventListener("toggle", async () => {
  if ($("memoryDetails").open && $("settings").classList.contains("open"))
    await inspectMemoryPreview();
});
inputEl.addEventListener("input", () => renderMemoryPreview());
renderMemories();
// Auto-learning memory: default ON, only an explicit "off" disables it.
const autoLearnOn = () => autoLearnEnabled(localStorage);
$("autoLearnMemory").checked = autoLearnOn();
$("autoLearnMemory").onchange = () => {
  localStorage.setItem(AUTO_LEARN_KEY, $("autoLearnMemory").checked ? "on" : "off");
  showToast($("autoLearnMemory").checked ? "เปิดการเรียนรู้อัตโนมัติแล้ว" : "ปิดการเรียนรู้อัตโนมัติแล้ว");
};
// Memory lines the assistant auto-learned / auto-forgot in THIS tab.
// They are opted in through the Auto-learning setting, so they do not
// trigger the unseen-memory confirmation. Lines changed elsewhere
// (other tabs, direct writes) still require confirmation.
const autoTrustedLines = new Set();
const memoryLinesOf = text => String(text || "").split(/\n/).map(line => line.trim())
  .filter(line => line && line !== "ความจำผู้ใช้ที่เกี่ยวข้อง:")
  .map(line => line.replace(/^- /, "").replace(/ \(ความจำเดิม\)$/, "").replace(/^ความจำผู้ใช้:\s*/, ""));
function trustAutoMemoryChanges(built) {
  if (!autoTrustedLines.size) return;
  const reviewed = memoryReview.reviewed;
  const before = new Set(memoryLinesOf(reviewed?.sentText));
  const after = new Set(memoryLinesOf(built.memoryText));
  for (const line of after) if (!before.has(line) && !autoTrustedLines.has(line)) return;
  for (const line of before) if (!after.has(line) && !autoTrustedLines.has(line)) return;
  memoryReview.markReviewed(built);
}
async function onAutoMemoryChanged() {
  announceMemoryChange();
  await renderMemories();
  const built = await renderMemoryPreview();
  if (built) trustAutoMemoryChanges(built);
  renderMemoryIndicator(built || null);
}
let activeSessionId = null;
// Default ON: only an explicit "off" disables saving, so chats survive reload.
const persistOn = () => localStorage.getItem(persistKey) !== "off";
const activeKey = "sydear-agent.active-session";
const NEW_CHAT = "__new__";
let roomEpoch = 0; // bumped whenever the user switches/starts/deletes the open room
function rememberActive(id, { sync = true } = {}) {
  activeSessionId = id;
  try {
    // "" sentinel = user explicitly started a fresh chat; reload stays fresh.
    localStorage.setItem(activeKey, id || NEW_CHAT);
  } catch { /* storage unavailable: keep in-memory only */ }
  if (sync && coreSyncActive()) {
    coreClient.setActiveSession(id || null).catch(() => {});
  }
}
const isQuotaError = err =>
  err?.name === "QuotaExceededError" || /quota|พื้นที่เก็บข้อมูล/i.test(String(err?.message || err || ""));
$("persistHistory").checked = persistOn();
$("persistHistory").onchange = async () => {
  localStorage.setItem(persistKey, $("persistHistory").checked ? "on" : "off");
  await renderSessions();
};
let renderSessionsSeq = 0;
async function renderSessions() {
  const box = $("sessions");
  const seq = ++renderSessionsSeq;
  box.replaceChildren();
  if (!persistOn()) {
    $("sessionState").textContent = "ประวัติถาวรปิดอยู่ เปิดสวิตช์ด้านบนเพื่อบันทึกห้องสนทนา";
    return;
  }
  const query = String($("sessionSearch").value || "").trim();
  const hits = new Map();
  let rows;
  if (query) {
    // ค้นทั้งชื่อห้องและเนื้อหาข้อความ แล้วแสดงตัวอย่างข้อความที่ตรง
    const found = filterSessions(await sessions.corpus(), query);
    for (const f of found) hits.set(f.session.id, f);
    rows = found.map(f => f.session);
  } else rows = await sessions.list();
  if (seq !== renderSessionsSeq) return; // a newer render superseded this one
  $("sessionState").textContent = rows.length ? (query ? "พบ " + rows.length + " ห้องสนทนาที่ตรงกับคำค้นหา" : "")
    : (query ? "ไม่พบห้องสนทนาที่ตรงกับคำค้นหา" : "ยังไม่มีห้องสนทนาที่บันทึกไว้");
  for (const session of rows) {
    const row = document.createElement("div");
    row.className = "row";
    const open = document.createElement("button");
    open.type = "button";
    open.textContent = (session.id === activeSessionId ? "● " : "") + session.title;
    open.onclick = () => openSession(session.id);
    const rename = document.createElement("button");
    rename.type = "button"; rename.textContent = "เปลี่ยนชื่อ";
    rename.onclick = async () => {
      const title = await promptDialog({ title: "ชื่อห้องสนทนา", value: session.title });
      if (title) {
        await sessions.rename(session.id, title);
        await pushSessionToCore(session.id).catch(() => {});
        renderSessions();
      }
    };
    const remove = document.createElement("button");
    remove.type = "button"; remove.textContent = "ลบห้อง";
    remove.onclick = async () => {
      if (!await confirmDialog({ title: "ลบห้องสนทนานี้และประวัติทั้งหมด?", text: "ลบเฉพาะประวัติแชท ความจำระยะยาวจะยังคงอยู่", icon: "warning", confirmText: "ลบ", danger: true })) return;
      await sessions.remove(session.id);
      if (coreSyncActive()) await coreClient.deleteSession(session.id).catch(() => {});
      if (activeSessionId === session.id) { roomEpoch++; rememberActive(null, { sync: false }); history.length = 0; clearChat(); }
      renderSessions();
    };
    row.append(open, rename, remove);
    const hit = hits.get(session.id);
    if (hit) {
      const note = document.createElement("small");
      note.className = "session-snippet";
      note.textContent = (hit.snippet ? hit.snippet + " · " : "") + "ตรงกัน " + hit.matchCount + " รายการ";
      row.append(note);
    }
    box.append(row);
  }
}
function renderStoredHistory(messages) {
  clearChat();
  const toolCards = [];
  for (const message of messages) {
    if (message.role === "user") addMessage("user", message.content);
    else if (message.role === "assistant") {
      if (message.content) {
        const el = addMessage("assistant", message.content);
        if (Array.isArray(message.files) && message.files.length) attachDownloadFilesToBubble(el, message.files);
        if (Array.isArray(message.artifacts) && message.artifacts.length) attachArtifactsToBubble(el, message.artifacts);
      }
      for (const call of Array.isArray(message.tool_calls) ? message.tool_calls : [])
        toolCards.push({ callId: call?.id, el: addMessage("assistant", TOOL_PREFIX + (call?.function?.name || "tool")) });
    } else if (message.role === "tool" && Array.isArray(message.media) && message.media.length) {
      let slot = toolCards.find(c => c.callId && c.callId === message.tool_call_id && !c.media);
      if (!slot) slot = toolCards.find(c => !c.media);
      if (!slot) {
        slot = { el: addMessage("assistant", TOOL_PREFIX + (message.toolName || "compute_screenshot")) };
        toolCards.push(slot);
      }
      slot.media = true;
      attachMediaToTool(slot.el, message.media);
    }
  }
  finishTools(); // restored tool pills are completed, not spinning
  chatEl.scrollTop = chatEl.scrollHeight;
}
async function openSession(id, { syncActive = true } = {}) {
  roomEpoch++;
  rememberActive(id, { sync: syncActive });
  history.length = 0;
  history.push(...await sessions.history(id));
  renderStoredHistory(history);
  $("settings").classList.remove("open");
  renderSessions();
}
// Reload / reopen: sync from Core server (when signed in) and bring back the active conversation.
async function restoreActiveSession() {
  if (coreSyncActive()) {
    try {
      await syncMemoriesFromCore({ client: coreClient, memories, store, owner: "web-user" });
      await renderMemories();
      if ($("memorySyncNote"))
        $("memorySyncNote").textContent = "ซิงค์ความจำกับเซิร์ฟเวอร์แล้ว — ข้อมูลชุดเดียวกันพร้อมใช้งานทุกอุปกรณ์";
    } catch { /* fallback to local cache */ }
  }
  if (coreSyncActive()) {
    loadRoutines().catch(() => {});
    loadSkills().catch(() => {});
    loadVaultItems().catch(() => {});
    loadJobs().catch(() => {});
    loadConnectors().catch(() => {});
    loadDrafts().catch(() => {});
    loadFiles().catch(() => {});
    loadArtifacts().catch(() => {});
    initNotifications();
  }
  if (!persistOn()) return;
  try {
    if (coreSyncActive()) {
      try {
        await syncSessionsFromCore({
          client: coreClient,
          sessions,
          store,
          owner: "web-user",
          channel: "web",
          storage: localStorage,
          activeKey,
          NEW_CHAT,
        });
        if ($("sessionSyncNote"))
          $("sessionSyncNote").textContent = "ซิงค์ประวัติการสนทนากับเซิร์ฟเวอร์แล้ว — เปิดดูและสนทนาต่อได้จากทุกอุปกรณ์";
      } catch { /* fallback to local cache */ }
    }
    const saved = localStorage.getItem(activeKey);
    if (saved === NEW_CHAT) return;
    let id = saved;
    if (!id || !(await sessions.get(id))) {
      // No pointer yet (upgrade from opt-in era) or room deleted: latest room.
      const rows = await sessions.list();
      id = rows.find(r => r.turnCount > 0)?.id || null;
    }
    if (!id) return;
    activeSessionId = id;
    history.length = 0;
    history.push(...await sessions.history(id));
    renderStoredHistory(history);
    try { localStorage.setItem(activeKey, id); } catch { /* ignore */ }
    renderSessions();
  } catch { /* never block the app on restore */ }
}
let restored = Promise.resolve();
let saveQueue = Promise.resolve();
// Append with quota recovery: free oldest stored image blobs first, then
// drop image blobs from the turn being saved, so text is never lost.
async function appendTurnWithQuotaRecovery(sessionId, messages) {
  let payload = messages;
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      await sessions.appendTurn(sessionId,
        globalThis.crypto?.randomUUID?.() || String(Date.now()) + "-" + attempt, payload);
      return true;
    } catch (err) {
      if (!isQuotaError(err)) throw err;
      if (await sessions.pruneOldestMedia()) continue;
      const stripped = stripStoredImages(payload);
      if (JSON.stringify(stripped) === JSON.stringify(payload)) return false;
      payload = stripped;
    }
  }
  return false;
}
function stripStoredImages(messages) {
  return messages.map(m => {
    const { media, ...rest } = m;
    if (Array.isArray(rest.content))
      rest.content = rest.content.map(p => p?.type === "image_url"
        ? { type: "text", text: "[รูปภาพไม่ได้บันทึกไว้ในประวัติเพราะพื้นที่จัดเก็บเต็ม]" } : p);
    return rest;
  });
}
$("newSession").onclick = async () => {
  if (!persistOn()) { $("sessionState").textContent = "เปิดบันทึกประวัติถาวรก่อนสร้างห้อง"; return; }
  const session = await sessions.create();
  await pushSessionToCore(session.id, { setActive: true }).catch(() => {});
  await openSession(session.id, { syncActive: false });
};
$("sessionSearch").oninput = () => renderSessions();
// ส่งออกห้องสนทนาที่เปิดอยู่เป็นไฟล์ Markdown (.md) ด้วย Blob + object URL
$("exportChat").onclick = async () => {
  const messages = history.filter(m => m && (m.role === "user" || m.role === "assistant"));
  if (!messages.length) { showToast("ยังไม่มีข้อความในห้องสนทนานี้ให้ส่งออก"); return; }
  const saved = activeSessionId ? await sessions.get(activeSessionId).catch(() => null) : null;
  const firstUser = messages.find(m => m.role === "user");
  const firstText = firstUser ? contentText(firstUser.content).replace(/\s+/g, " ").trim().slice(0, 60) : "";
  const title = (saved?.title && saved.title !== "แชทใหม่" ? saved.title : "") || firstText || "แชทใหม่";
  const markdown = formatSessionMarkdown({ title, messages: history },
    { agentName: agentIdentity.agentName, exportedAt: new Date() });
  const blob = new Blob([markdown], { type: "text/markdown;charset=utf-8" });
  const href = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = href;
  link.download = safeExportFilename(title);
  link.rel = "noopener";
  link.hidden = true;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(href), 1000);
  showToast("ส่งออกแชทเป็นไฟล์ Markdown แล้ว");
};
renderSessions();
restored = restoreActiveSession();

let current;
$("stop").onclick = () => current?.abort();
$("reset").onclick = () => {
  roomEpoch++;
  history.length = 0;
  rememberActive(null);
  clearChat();
  $("settings").classList.remove("open");
  inputEl.focus();
};
$("composer").onsubmit = async e => {
  e.preventDefault();
  const text = inputEl.value.trim();
  if ((!text && !pendingAttachments.length) || current) return;
  await restored; // never race the reload restore
  const attachments = pendingAttachments.slice();
  const providerSettings = currentProviderSettings();
  const apiKey = providerSettings.apiKey;
  if (!apiKey) {
    $("settings").classList.add("open");
    keyEl.focus();
    return;
  }
  if (providerSettings.provider === "custom") {
    let origin;
    try { origin = originOf(providerSettings.baseUrl); }
    catch (err) { addMessage("error", err.message); return; }
    if (providerSettings.confirmedOrigin !== origin) {
      if (!await confirmDialog({ title: "ยืนยันการส่งข้อมูลไปยังปลายทางนี้?", text: origin })) return;
      localStorage.setItem(CUSTOM_ORIGIN_STORAGE, origin);
    }
  }
  voice.stopListening();
  voice.stopSpeaking();
  current = new AbortController();
  const model = modelEl.value;
  const timeouts = envTimeouts();
  sendBtn.hidden = modelEl.disabled = $("reset").disabled = true;
  $("stop").hidden = false;
  $("settings").classList.remove("open");
  $("settings").inert = $("toggleSettings").disabled = true;
  inputEl.value = "";
  pendingAttachments.length = 0;
  renderAttachTray();
  const userContent = buildUserContent(text, attachments);
  const hadImages = contentImages(userContent).length > 0;
  addMessage("user", userContent);
  const turnMedia = [];
  let bubble;
  let lastSystemPrompt = "";
  try {
    const skills = (await ready).filter(enabled);
    const registry = new ToolRegistry();
    if (skills.some(s => s.name === "clock")) registerClock(registry);
    for (const server of servers.values()) {
      if (server.active) server.client.register(registry, server.tools,
        () => servers.get(server.client.name) === server && server.active);
    }
    const compute = currentCompute();
    registerComputeTools(registry, compute, { timeoutMs: timeouts.toolMs });
    const autoLearn = autoLearnOn();
    if (autoLearn) registerMemoryTools(registry, memories, {
      onSaved: async record => {
        await pushMemoryToCore(record).catch(() => {});
        autoTrustedLines.add(String(record.text).trim());
        await onAutoMemoryChanged();
        showToast("บันทึกความจำใหม่อัตโนมัติแล้ว");
      },
      onForgotten: async rows => {
        if (coreSyncActive()) {
          for (const row of rows) await coreClient.deleteMemory(row.id).catch(() => {});
        }
        for (const row of rows) autoTrustedLines.add(String(row.text).trim());
        await onAutoMemoryChanged();
      },
    });
    // Connector Hub: the assistant may only PREPARE a pending draft card.
    // Sending always requires the user's explicit "ยืนยันส่งจริง" click.
    const connectorToolOn = coreSyncActive() && userConnectors.some(c => c.enabled);
    if (connectorToolOn) registerConnectorDraftTool(registry, {
      getConnectors: async () => userConnectors,
      createDraft: payload => coreClient.createDraft(payload),
      onCreated: async () => {
        await loadDrafts();
        showToast("สร้างฉบับร่างแล้ว รอการยืนยันก่อนส่ง");
      },
    });
    // account_status: อ่านอย่างเดียว อนุมัติอัตโนมัติ (kind "local") ใช้ตอบเรื่องเครดิตและบัญชี
    registerAccountStatusTool(registry, {
      getStatus: coreSyncActive() ? () => coreClient.accountStatus() : null,
      getActiveModel: () => model,
      getAgentName: () => agentIdentity.agentName,
    });
    // web_search / web_fetch: อ่านอย่างเดียว อนุมัติอัตโนมัติ (kind "local") ทำงานผ่าน Core Server เมื่อเข้าสู่ระบบ
    registerWebTools(registry, coreSyncActive() ? {
      search: (query, limit) => coreClient.webSearch(query, limit),
      fetchPage: (url, maxChars) => coreClient.webFetch(url, maxChars),
    } : {});
    const turnFiles = [];
    // File Workspace: file_list, file_read, file_write (auto-approved), file_delete (confirmation)
    registerFileTools(registry, coreSyncActive() ? {
      listFiles: () => coreClient.listFiles(),
      readFile: id => coreClient.getFile(id),
      writeFile: payload => coreClient.saveFile(payload),
      deleteFile: id => coreClient.deleteFile(id),
      onFileCreated: file => {
        if (file && file.id) {
          const idx = turnFiles.findIndex(f => f.id === file.id);
          if (idx >= 0) turnFiles[idx] = file;
          else turnFiles.push(file);
        }
        loadFiles().catch(() => {});
      },
      onFileDeleted: () => { loadFiles().catch(() => {}); },
    } : {});
    const turnArtifacts = [];
    // Hosted Web Artifacts: artifact_publish (auto-approved), artifact_list (readOnly), artifact_delete (confirmation)
    registerArtifactTools(registry, coreSyncActive() ? {
      listArtifacts: () => coreClient.listArtifacts(),
      publishArtifact: payload => coreClient.createArtifact(payload),
      deleteArtifact: id => coreClient.deleteArtifact(id),
      onArtifactCreated: artifact => {
        if (artifact && artifact.id) {
          const idx = turnArtifacts.findIndex(a => a.id === artifact.id);
          if (idx >= 0) turnArtifacts[idx] = artifact;
          else turnArtifacts.push(artifact);
        }
        loadArtifacts().catch(() => {});
      },
      onArtifactDeleted: () => { loadArtifacts().catch(() => {}); },
    } : {});
    // get_location: ขอตำแหน่งจากเบราว์เซอร์ (เบราว์เซอร์ถามสิทธิ์เอง) แล้วแปลงเป็นชื่อพื้นที่ผ่าน Core เมื่อเข้าสู่ระบบ
    registerLocationTool(registry, coreSyncActive() ? {
      reverseGeocode: (lat, lng, signal) => coreClient.reverseGeocode(lat, lng, signal),
    } : {});
    // Self-management tools: identity_update, routine_*, skill_*, job_*
    registerSelfManagementTools(registry, {
      getIdentity: () => ({ ...agentIdentity }),
      saveIdentity: coreSyncActive() ? (patch => coreClient.saveIdentity(patch)) : null,
      onIdentityUpdated: async ({ agent_name, agent_persona }) => {
        agentIdentity.agentName = normalizeAgentName(agent_name);
        agentIdentity.agentPersona = normalizeAgentPersona(agent_persona);
        rememberIdentity();
        renderIdentity();
        if (typeof globalThis.dispatchEvent === "function" && typeof CustomEvent === "function") {
          globalThis.dispatchEvent(new CustomEvent("sydear:identity_updated", {
            detail: { agent_name: agentIdentity.agentName, agent_persona: agentIdentity.agentPersona },
          }));
        }
        showToast("อัปเดตตัวตนเป็น " + agentIdentity.agentName + " แล้ว");
      },
      ...(coreSyncActive() ? {
        listRoutines: () => coreClient.listRoutines(),
        createRoutine: payload => coreClient.createRoutine(payload),
        updateRoutine: (id, payload) => coreClient.updateRoutine(id, payload),
        deleteRoutine: id => coreClient.deleteRoutine(id),
        onRoutinesChanged: () => loadRoutines().catch(() => {}),
        listSkills: () => coreClient.listSkills(),
        createSkill: payload => coreClient.createSkill(payload),
        updateSkill: (id, patch) => coreClient.updateSkill(id, patch),
        deleteSkill: id => coreClient.deleteSkill(id),
        onSkillsChanged: () => loadSkills().catch(() => {}),
        listJobs: () => coreClient.listJobs(),
        startJob: payload => coreClient.createJob(payload),
        onJobsChanged: () => loadJobs().catch(() => {}),
      } : {}),
    });
    const candidate = memoryCandidate(text);
    if (candidate && autoLearn) {
      // Auto-learning ON: save the explicit "จำไว้ว่า" fact without a popup.
      const before = await buildContext({
        memories, query: text, legacyText: localStorage.getItem(memoryKey) || "" });
      const hadUnseen = memoryReview.needsConfirmation(before, text);
      const saved = await memories.saveAuto(candidate);
      if (saved.status === "saved") {
        await pushMemoryToCore(saved.record).catch(() => {});
        autoTrustedLines.add(String(saved.record.text).trim());
        await onAutoMemoryChanged();
        showToast("บันทึกความจำใหม่อัตโนมัติแล้ว");
        if (!hadUnseen) trustAutoMemoryChanges(await buildContext({
          memories, query: text, legacyText: localStorage.getItem(memoryKey) || "" }));
      } else if (saved.status === "rejected") showToast(saved.reason);
    } else if (candidate && await confirmWithContent({ title: "บันทึกความจำนี้ไหม?", content: candidate, confirmText: "บันทึก" })) {
      const before = await buildContext({
        memories, query: text, legacyText: localStorage.getItem(memoryKey) || "" });
      const hadUnseen = memoryReview.needsConfirmation(before, text);
      const created = await memories.add(candidate, { confirmed: true, source: "chat" });
      await pushMemoryToCore(created).catch(() => {});
      announceMemoryChange();
      await renderMemories();
      // The user just confirmed this exact memory; only mark the
      // whole state reviewed if nothing else was unseen before it.
      if (!hadUnseen) memoryReview.markReviewed();
    }
    // P1-07/P1-08: hidden preview is not consent, and approval is
    // bound to the memory revision. Context is rebuilt and
    // revalidated after confirmation, immediately before the
    // gateway request; changes during the dialog void the approval
    // and the fresh sent set is confirmed again. Rejecting (or
    // endless churn) sends no request and restores the typed text.
    const historyBefore = history.length;
    trustAutoMemoryChanges(await buildContext({
      memories, query: text, legacyText: localStorage.getItem(memoryKey) || "" }));
    const approval = await resolveMemoryApproval({
      review: memoryReview, query: text,
      build: () => buildContext({
        memories, query: text,
        legacyText: localStorage.getItem(memoryKey) || "",
        baseSystem: identitySystemPrompt({
          agentName: agentIdentity.agentName, agentPersona: agentIdentity.agentPersona,
          email: coreBoot.email || "", model, now: new Date(),
          stateSummary: {
            skills: Array.isArray(userSkills) ? userSkills.length : 0,
            routines: Array.isArray(routineItems) ? routineItems.length : 0,
            jobs: Array.isArray(jobItems) ? jobItems.length : 0,
          },
        }),
        skillsPrompt: skillsSystemPrompt(skills) +
          userSkillsSystemPrompt(userSkills, { activeSlug: extractSkillSlashCommand(text)?.slug || null }) +
          computeSystemPrompt(compute) + (autoLearn ? AUTO_MEMORY_PROMPT : "") +
          (connectorToolOn ? connectorsSystemPrompt(userConnectors) : ""),
      }),
      confirm: async built => {
        $("memoryPreview").textContent = built.previewText;
        renderMemoryIndicator(built);
        return confirmWithContent({
          title: "ยืนยันความจำที่จะส่งให้โมเดล?",
          text: "ความจำที่จะส่งให้โมเดลยังไม่ได้ตรวจ หรือเปลี่ยนไปจากที่ตรวจไว้ (อาจแก้จากแท็บอื่น)",
          content: built.previewText,
          confirmText: "ส่งข้อความ",
        });
      },
      // Invoked synchronously after the final exact-content
      // revalidation, so the gateway request that leaves carries
      // exactly the verified memory text.
      dispatch: built => {
        lastSystemPrompt = built.system;
        let lastUsage = null;
        let lastBubble = null;
        return runTurn({
          history, system: built.system, text: userContent, registry,
          signal: current.signal,
          timeouts,
          turnBudgetTokens: getTurnBudgetTokens(),
          rateQueue: appRateQueue,
          onUsage: u => {
            lastUsage = u;
            if (bubble && !bubble.rawText) {
              const tok = u.totalTokens.toLocaleString("en-US");
              showThinking(bubble, `ใช้ไปแล้ว ${u.estimated ? "~" : ""}${tok} tokens • รอบที่ ${u.rounds}`);
            }
          },
          onBudgetExceeded: info => confirmBudgetContinue(info),
          onCheckpoint: () => {},
          chat: async opts => {
            bubble = addMessage("assistant", "กำลังคิด…");
            lastBubble = bubble;
            showThinking(bubble);
            let answer = "";
            const onDelta = chunk => {
              answer += chunk;
              bubble.rawText = answer;
              if (richDom() && typeof bubble.replaceChildren === "function") renderAssistant(bubble, answer);
              else bubble.textContent = answer;
              chatEl.scrollTop = chatEl.scrollHeight;
            };
            const result = coreMode
              ? await streamCoreChat({ ...opts, model, onDelta })
              : await streamChat({ ...opts, model, apiKey, timeoutMs: timeouts.llmMs,
                baseUrl: providerSettings.baseUrl, onDelta });
            finishTools();
            if (!answer) bubble.remove();
            else {
              renderAssistant(bubble, answer);
              if (turnFiles.length) attachDownloadFilesToBubble(bubble, turnFiles);
              if (turnArtifacts.length) attachArtifactsToBubble(bubble, turnArtifacts);
            }
            return result;
          },
          approve: async (name, args, descriptor) => {
            if (needsApproval(name, descriptor)) {
              const ok = await approveTool(name, descriptor, { args }); renderToolPermissions(); return ok;
            }
            if (descriptor?.kind === "local" || descriptor?.readOnly) return true;
            if (!descriptor?.endpoint && descriptor?.kind !== "compute" && descriptor?.kind !== "self") return false;
            const ok = await approveTool(name, descriptor, { args }); renderToolPermissions(); return ok;
          },
          onStatus: status => {
            if (bubble && !bubble.rawText && status?.text) {
              const suffix = lastUsage && lastUsage.totalTokens > 0
                ? ` (ใช้ไปแล้ว ${lastUsage.estimated ? "~" : ""}${lastUsage.totalTokens.toLocaleString("en-US")} tokens • รอบที่ ${lastUsage.rounds})`
                : "";
              showThinking(bubble, status.text + suffix);
            }
          },
          onTool: (name, info) => {
            const card = addMessage("assistant", "เรียกเครื่องมือ · " + name);
            if (info?.media?.length) {
              attachMediaToTool(card, info.media);
              turnMedia.push({ name, media: sanitizeMedia(info.media) });
            }
          },
        }).then(turnRes => {
          if (turnRes?.stoppedByBudget && (!lastBubble || !lastBubble.rawText)) {
            const stopBubble = addMessage("assistant", turnRes.content);
            addAssistantFooter(stopBubble, formatUsageFooter(model, turnRes.usage));
          } else if (lastBubble && lastBubble.rawText) {
            addAssistantFooter(lastBubble, formatUsageFooter(model, turnRes?.usage || lastUsage));
          }
          return turnRes;
        });
      },
    });
    const built = approval.built;
    renderMemoryIndicator(built);
    if (!approval.approved) {
      inputEl.value = text;
      pendingAttachments.push(...attachments);
      renderAttachTray();
      addMessage("error", approval.exhausted
        ? "ยังไม่ส่งข้อความ เพราะความจำเปลี่ยนต่อเนื่องระหว่างยืนยัน ตรวจตัวอย่างความจำแล้วกดส่งอีกครั้ง"
        : "ยังไม่ส่งข้อความ เพราะความจำเปลี่ยนไป ตรวจตัวอย่างความจำแล้วกดส่งอีกครั้ง");
      return;
    }
    const result = await approval.dispatched;
    void result;
    if (turnFiles.length || turnArtifacts.length) {
      for (let i = history.length - 1; i >= historyBefore; i--) {
        if (history[i]?.role === "assistant" && history[i]?.content) {
          if (turnFiles.length) {
            history[i].files = turnFiles.map(f => ({
              id: f.id, name: f.name, size_bytes: f.size_bytes, expires_at: f.expires_at, download_url: f.download_url,
            }));
          }
          if (turnArtifacts.length) {
            history[i].artifacts = turnArtifacts.map(a => ({
              id: a.id, title: a.title, url: a.url, size_bytes: a.size_bytes, expires_at: a.expires_at,
            }));
          }
          break;
        }
      }
    }
    if (persistOn()) {
      // Saving must never turn a successful reply into an error bubble.
      // Queued in order and NOT awaited: the composer unlocks right away so a
      // quick next message is never dropped while IndexedDB writes.
      const turnSessionId = activeSessionId;
      const turnEpoch = roomEpoch;
      // Snapshot now: a quick next message may extend history before this runs.
      const completedTurn = history.slice(historyBefore).map(m => ({ ...m }));
      const saveTurn = async () => {
      try {
        await restored;
        // Same room still open: follow activeSessionId, which an earlier queued
        // save of this room may have just created. Otherwise keep the room the
        // turn belonged to, without switching the user back.
        const sameRoom = roomEpoch === turnEpoch;
        let targetId = sameRoom ? activeSessionId : turnSessionId;
        if (!targetId || !(await sessions.get(targetId))) {
          targetId = (await sessions.create((text || contentText(userContent) || "ไฟล์แนบ").slice(0, 60))).id;
          if (sameRoom) rememberActive(targetId, { sync: false });
        }
        const turnMessages = completedTurn;
        // Persist screenshot previews on their tool messages (UI only; stripped
        // from outgoing requests because only role/content/tool fields are sent...
        // the model never receives media).
        for (const { name, media } of turnMedia) {
          const slot = turnMessages.find(m => m.role === "tool" && !m.media &&
            typeof m.content === "string" && (name !== "compute_screenshot" || m.content.startsWith("Captured PNG screenshot")));
          if (slot) { slot.media = media; slot.toolName = name; }
        }
        if (!await appendTurnWithQuotaRecovery(targetId, turnMessages))
          $("sessionState").textContent = "พื้นที่เก็บข้อมูลในเบราว์เซอร์เต็ม จึงบันทึกข้อความล่าสุดไม่ได้ กรุณาลบห้องสนทนาเก่า";
        if (coreSyncActive()) {
          await pushSessionToCore(targetId, { setActive: sameRoom });
        }
        renderSessions();
      } catch {
        $("sessionState").textContent = "บันทึกประวัติการสนทนาไม่สำเร็จ ประวัติอาจหายเมื่อโหลดหน้าใหม่";
      }
      };
      saveQueue = saveQueue.then(saveTurn, saveTurn);
    }
  } catch (err) {
    finishTools();
    if (bubble && (bubble.rawText ?? bubble.textContent) === "กำลังคิด…") bubble.remove();
    const shown = current.signal.aborted ? "หยุดแล้ว" : friendlyVisionError(err.message, { hadImages });
    const errBubble = addMessage("error", shown);
    if (!current.signal.aborted && (isCreditError(err) || err?.code === INSUFFICIENT_CREDITS || isCreditMessage(shown))) {
      const hasCheckpoint = Boolean(err?.checkpoint?.resumable);
      if (hasCheckpoint && persistOn() && history.length > historyBefore) {
        const turnSessionId = activeSessionId;
        const turnEpoch = roomEpoch;
        const checkpointSlice = history.slice(historyBefore).map(m => ({ ...m }));
        const saveCp = async () => {
          try {
            await restored;
            const sameRoom = roomEpoch === turnEpoch;
            let targetId = sameRoom ? activeSessionId : turnSessionId;
            if (!targetId || !(await sessions.get(targetId))) {
              targetId = (await sessions.create((text || contentText(userContent) || "ไฟล์แนบ").slice(0, 60))).id;
              if (sameRoom) rememberActive(targetId, { sync: false });
            }
            await appendTurnWithQuotaRecovery(targetId, checkpointSlice);
            if (coreSyncActive()) await pushSessionToCore(targetId, { setActive: sameRoom });
            renderSessions();
          } catch { /* non-fatal */ }
        };
        saveQueue = saveQueue.then(saveCp, saveCp);
      }
      addCreditTopupLink(errBubble, {
        onResume: hasCheckpoint ? async () => {
          if (current) return;
          current = new AbortController();
          sendBtn.hidden = modelEl.disabled = $("reset").disabled = true;
          $("settings").inert = $("toggleSettings").disabled = true;
          $("stop").hidden = false;
          let resumeBubble = null;
          let resumeUsage = null;
          const beforeResume = history.length;
          try {
            const resumeRes = await runTurn({
              history,
              system: lastSystemPrompt || identitySystemPrompt({
                agentName: currentIdentity.agentName, agentPersona: currentIdentity.agentPersona,
                model, now: new Date(), withTools: true,
              }),
              text: "",
              resume: true,
              registry,
              signal: current.signal,
              timeouts,
              turnBudgetTokens: getTurnBudgetTokens(),
              rateQueue: appRateQueue,
              onUsage: u => {
                resumeUsage = u;
                if (resumeBubble && !resumeBubble.rawText) {
                  showThinking(resumeBubble, `ใช้ไปแล้ว ${u.estimated ? "~" : ""}${u.totalTokens.toLocaleString("en-US")} tokens • รอบที่ ${u.rounds}`);
                }
              },
              onBudgetExceeded: info => confirmBudgetContinue(info),
              onStatus: st => {
                if (resumeBubble && !resumeBubble.rawText && st?.text) showThinking(resumeBubble, st.text);
              },
              onTool: (name, info) => {
                const card = addMessage("assistant", "เรียกเครื่องมือ · " + name);
                if (info?.media?.length) attachMediaToTool(card, info.media);
              },
              chat: async opts => {
                resumeBubble = addMessage("assistant", "กำลังดำเนินการต่อจากจุดเดิม…");
                showThinking(resumeBubble, "กำลังดำเนินการต่อจากจุดเดิม…");
                let answer = "";
                const onDelta = chunk => {
                  answer += chunk;
                  resumeBubble.rawText = answer;
                  if (richDom() && typeof resumeBubble.replaceChildren === "function") renderAssistant(resumeBubble, answer);
                  else resumeBubble.textContent = answer;
                  chatEl.scrollTop = chatEl.scrollHeight;
                };
                const res = coreMode
                  ? await streamCoreChat({ ...opts, model, onDelta })
                  : await streamChat({ ...opts, model, apiKey, timeoutMs: timeouts.llmMs,
                    baseUrl: providerSettings.baseUrl, onDelta });
                if (!answer) resumeBubble.remove();
                else renderAssistant(resumeBubble, answer);
                return res;
              },
              approve: async (name, args, descriptor) => {
                if (needsApproval(name, descriptor)) {
                  const ok = await approveTool(name, descriptor, { args }); renderToolPermissions(); return ok;
                }
                if (descriptor?.kind === "local" || descriptor?.readOnly) return true;
                const ok = await approveTool(name, descriptor, { args }); renderToolPermissions(); return ok;
              },
            });
            if (resumeBubble && resumeBubble.rawText) {
              addAssistantFooter(resumeBubble, formatUsageFooter(model, resumeRes?.usage || resumeUsage));
            }
            if (persistOn() && history.length > beforeResume && activeSessionId) {
              const slice = history.slice(beforeResume).map(m => ({ ...m }));
              const tid = activeSessionId;
              saveQueue = saveQueue.then(async () => {
                await appendTurnWithQuotaRecovery(tid, slice);
                if (coreSyncActive()) await pushSessionToCore(tid, { setActive: true });
              }).catch(() => {});
            }
          } catch (resumeErr) {
            if (resumeBubble && !resumeBubble.rawText) resumeBubble.remove();
            const msg = current.signal.aborted ? "หยุดแล้ว" : (resumeErr?.message || "ดำเนินการต่อไม่สำเร็จ");
            const eb = addMessage("error", msg);
            if (!current.signal.aborted && isCreditError(resumeErr)) addCreditTopupLink(eb);
          } finally {
            current = null;
            sendBtn.hidden = modelEl.disabled = $("reset").disabled = false;
            $("settings").inert = $("toggleSettings").disabled = false;
            $("stop").hidden = true;
          }
        } : null,
      });
    }
  } finally {
    current = null;
    sendBtn.hidden = modelEl.disabled = $("reset").disabled = false;
    $("settings").inert = $("toggleSettings").disabled = false;
    $("stop").hidden = true;
    inputEl.focus();
  }
};
inputEl.onkeydown = e => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    $("composer").requestSubmit();
  }
};

// ---------- UI polish: composer autosize, settings sheet, starters, status ----------
function autosizeInput() {
  if (!inputEl?.style) return;
  inputEl.style.height = "auto";
  const next = Math.min(Math.max(inputEl.scrollHeight || 0, 42), 140);
  if (inputEl.scrollHeight) inputEl.style.height = next + "px";
  inputEl.style.overflowY = inputEl.scrollHeight > 140 ? "auto" : "hidden";
}
inputEl?.addEventListener?.("input", autosizeInput);
autosizeInput();

function syncSendState() {
  if (!sendBtn) return;
  // Visual-only disabled state: a disabled submit button would make
  // form.requestSubmit() a no-op, and submit already ignores empty input.
  const inactive = Boolean(current) || (!inputEl.value.trim() && !pendingAttachments.length) || Boolean(inputEl.disabled);
  // Only the unauthenticated gate may really disable the button.
  sendBtn.disabled = Boolean(inputEl.disabled);
  sendBtn.classList?.toggle?.("inactive", inactive);
  sendBtn.setAttribute?.("aria-disabled", String(inactive));
}
for (const type of ["input", "change", "keyup", "compositionend", "paste", "cut"])
  inputEl?.addEventListener?.(type, () => setTimeout(syncSendState, 0));
syncSendState();

function setBusy(busy) {
  $("modelPill")?.classList?.toggle?.("busy", busy);
  const status = $("statusText");
  if (status) status.textContent = busy ? "กำลังคิด…" : "พร้อมใช้งาน";
  document.body?.classList?.toggle?.("busy", busy);
}

const settingsEl = $("settings");
function closeSettings() {
  settingsEl?.classList?.remove?.("open");
  $("toggleSettings")?.focus?.();
}
$("closeSettings")?.addEventListener?.("click", closeSettings);
settingsEl?.addEventListener?.("click", event => {
  if (event.target === settingsEl) settingsEl.classList.remove("open");
});
globalThis.addEventListener?.("keydown", event => {
  if (event.key === "Escape" && settingsEl?.classList?.contains?.("open")) closeSettings();
});

let toastTimer;
function renderToolPermissions() {
  const count = readAllowAlways().length;
  const btn = $("resetToolPermissions"), state = $("toolPermissionState");
  if (btn) btn.disabled = count === 0;
  if (state) state.textContent = count
    ? "อนุญาตอัตโนมัติไว้ " + count + " รายการ"
    : "ยังไม่มีสิทธิ์ที่อนุญาตไว้ตลอดไป";
}
$("resetToolPermissions")?.addEventListener("click", async () => {
  if (!readAllowAlways().length) return;
  if (!await confirmDialog({
    title: "รีเซ็ตสิทธิ์การอนุญาตอัตโนมัติ?",
    text: "ระบบจะขออนุญาตอีกครั้งเมื่อผู้ช่วย AI ต้องการใช้เครื่องทำงานหรือเครื่องมือภายนอก",
    icon: "warning", confirmText: "รีเซ็ต",
  })) return;
  resetAllowAlways();
  renderToolPermissions();
  showToast("รีเซ็ตสิทธิ์การอนุญาตอัตโนมัติแล้ว");
});
globalThis.addEventListener?.("storage", event => {
  if (!event.key || event.key === "sydear_tool_allow_always_v1") renderToolPermissions();
});
renderToolPermissions();

function showToast(text, ms = 2200) {
  const toast = $("toast");
  if (!toast || !text) return;
  toast.textContent = text;
  toast.classList?.add?.("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList?.remove?.("show"), ms);
}
toastTimer?.unref?.();

// ---------- Voice input (microphone) and read-aloud ----------
const micBtn = $("micBtn");
let micBase = "";
const voice = createVoiceController({
  windowObj: typeof window === "undefined" ? undefined : window,
  onTranscript: (text, { final }) => {
    inputEl.value = (micBase ? micBase + " " : "") + text;
    inputEl.dispatchEvent?.(new Event("input", { bubbles: true }));
    if (final) micBase = inputEl.value.trim();
  },
  onStateChange: ({ listening }) => {
    micBtn?.classList?.toggle?.("recording", listening);
    micBtn?.setAttribute?.("aria-pressed", listening ? "true" : "false");
  },
  onError: message => showToast(message, 4500),
});
micBtn?.addEventListener?.("click", () => {
  micBase = inputEl.value.trim();
  if (voice.toggleListening()) { if (voice.isListening()) showToast("กำลังฟัง กรุณาพูดได้เลย"); }
});
function refreshWelcomeMeta() {
  const el = $("welcomeModel");
  if (el && modelEl) el.textContent = "โมเดล " + modelEl.value;
}
modelEl?.addEventListener?.("change", refreshWelcomeMeta);
setTimeout(refreshWelcomeMeta, 0)?.unref?.();

for (const chip of $("starters")?.querySelectorAll?.("button[data-prompt]") || []) {
  chip.addEventListener("click", () => {
    if (current || inputEl.disabled) return;
    inputEl.value = chip.dataset?.prompt || chip.getAttribute?.("data-prompt") || "";
    autosizeInput();
    syncSendState();
    $("composer").requestSubmit();
    syncSendState();
  });
}

// Wrap composer submit so the send button and status indicator follow loading.
const baseSubmit = $("composer").onsubmit;
if (typeof baseSubmit === "function") {
  $("composer").onsubmit = async event => {
    setBusy(true);
    // Never disable the submit button here: a disabled submit button makes
    // clicks and form.requestSubmit() do nothing, and the next turn could
    // never be sent. The base handler ignores submits while a turn runs.
    syncSendState();
    try { await baseSubmit(event); }
    finally {
      setBusy(false);
      autosizeInput();
      syncSendState();
    }
  };
}

// Keep settings status pills colored as their text changes.
if (typeof MutationObserver === "function") {
  const pillObserver = new MutationObserver(() => syncStatusPills());
  for (const id of ["keyState", "computeState", "telegramState", "advancedState", "saved"]) {
    const el = $(id);
    if (el) pillObserver.observe(el, { childList: true, characterData: true, subtree: true });
  }
  syncStatusPills();
}

// ---------- Attachments (images + text files), screenshot preview, lightbox ----------
let attachmentSeq = 0;
const trayEl = $("attachTray"), attachBtn = $("attachBtn"), attachInput = $("attachInput");
const FILE_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/></svg>';

function openLightbox(dataUrl, label) {
  const box = $("lightbox"), img = $("lightboxImg"), dl = $("lightboxDownload");
  if (!box || !img || !isSafeImageDataUrl(dataUrl)) return;
  img.src = dataUrl;
  img.alt = label || "รูปภาพ";
  if (dl) {
    dl.href = dataUrl;
    const ext = dataUrl.slice(11, dataUrl.indexOf(";")).replace("jpeg", "jpg");
    dl.setAttribute?.("download", "sydear-image-" + Date.now() + "." + ext);
  }
  box.hidden = false;
  $("lightboxClose")?.focus?.();
}
function closeLightbox() {
  const box = $("lightbox");
  if (!box || box.hidden) return;
  box.hidden = true;
  $("lightboxImg")?.removeAttribute?.("src");
}
$("lightboxClose")?.addEventListener?.("click", closeLightbox);
$("lightboxCloseBtn")?.addEventListener?.("click", closeLightbox);
$("lightbox")?.addEventListener?.("click", event => { if (event.target === $("lightbox")) closeLightbox(); });
globalThis.addEventListener?.("keydown", event => { if (event.key === "Escape") closeLightbox(); });

function zoomableImage(dataUrl, label, className) {
  const img = document.createElement("img");
  if (!isSafeImageDataUrl(dataUrl)) return img;
  img.src = dataUrl;
  img.alt = label || "รูปภาพ";
  img.title = "แตะเพื่อดูขนาดเต็ม";
  if (className) img.className = className;
  img.loading = "lazy";
  img.tabIndex = 0;
  img.setAttribute?.("role", "button");
  img.addEventListener?.("click", () => openLightbox(dataUrl, label));
  img.addEventListener?.("keydown", event => {
    if (event.key === "Enter" || event.key === " ") { event.preventDefault?.(); openLightbox(dataUrl, label); }
  });
  return img;
}

function fileChip(name, sizeText, onLight = false) {
  const chip = document.createElement("span");
  chip.className = "msg-file" + (onLight ? " on-light" : "");
  const ico = document.createElement("span");
  ico.className = "file-ico-inline";
  ico.textContent = "📄";
  const label = document.createElement("span");
  label.textContent = safeFileName(name) + (sizeText ? " · " + sizeText : "");
  chip.append(ico, label);
  return chip;
}

// Split a stored user message into the typed text and attached file names
// (file bodies are delimited by "[ไฟล์แนบ: name · size]" ... "[จบไฟล์แนบ: name]").
function splitUserDisplay(content) {
  const text = contentText(content);
  const images = contentImages(content);
  const files = [];
  let visible = text;
  const re = /\[ไฟล์แนบ: ([^\]\n]+?) · ([^\]\n]+?)\]/g;
  const first = re.exec(text);
  if (first && (first.index === 0 || text.slice(Math.max(0, first.index - 2), first.index) === "\n\n")) {
    visible = text.slice(0, first.index).replace(/\n+$/, "");
    files.push({ name: first[1], size: first[2] });
    let m;
    while ((m = re.exec(text))) files.push({ name: m[1], size: m[2] });
  }
  return { visible, images, files };
}

function renderUserMessage(el, content) {
  const { visible, images, files } = splitUserDisplay(content);
  el.rawText = visible;
  if (!richDom() || typeof el.replaceChildren !== "function" || (!images.length && !files.length)) {
    el.textContent = visible;
    return;
  }
  const nodes = [];
  if (visible) {
    const span = document.createElement("span");
    span.className = "msg-text";
    span.textContent = visible;
    nodes.push(span);
  }
  const box = document.createElement("div");
  box.className = "msg-attachments";
  for (const url of images) box.append(zoomableImage(url, "รูปที่แนบ"));
  for (const f of files) box.append(fileChip(f.name, f.size));
  nodes.push(box);
  el.replaceChildren(...nodes);
}

function attachMediaToTool(el, media) {
  const items = sanitizeMedia(media);
  if (!el || !items.length || !richDom() || typeof el.append !== "function") return;
  const wrap = document.createElement("div");
  wrap.className = "tool-media";
  for (const m of items) {
    wrap.append(zoomableImage(m.dataUrl, m.label));
    const cap = document.createElement("span");
    cap.className = "media-cap";
    cap.textContent = m.label + (m.bytes ? " · " + formatBytes(m.bytes) : "") + " · แตะรูปเพื่อดูขนาดเต็ม";
    wrap.append(cap);
  }
  el.append(wrap);
  chatEl.scrollTop = chatEl.scrollHeight;
}

function renderAttachTray() {
  if (!trayEl || typeof trayEl.replaceChildren !== "function") return;
  trayEl.replaceChildren();
  trayEl.hidden = pendingAttachments.length === 0;
  for (const att of pendingAttachments) {
    const chip = document.createElement("div");
    chip.className = "attach-chip " + att.kind;
    if (att.kind === "image") chip.append(zoomableImage(att.dataUrl, att.name));
    else {
      const ico = document.createElement("span");
      ico.className = "file-ico";
      ico.innerHTML = FILE_ICON; // static icon markup, no user data
      chip.append(ico);
    }
    const meta = document.createElement("span");
    meta.className = "chip-meta";
    const name = document.createElement("span");
    name.className = "chip-name";
    name.textContent = att.name;
    const size = document.createElement("span");
    size.className = "chip-size";
    size.textContent = (att.kind === "image" ? "รูปภาพ" : "ไฟล์") + " · " + formatBytes(att.bytes) +
      (att.truncated ? " · ตัดเหลือ " + formatBytes(MAX_TEXT_FILE_BYTES) : "");
    meta.append(name, size);
    const x = document.createElement("button");
    x.type = "button";
    x.className = "chip-x";
    x.textContent = "×";
    x.setAttribute?.("aria-label", "เอา " + att.name + " ออก");
    x.onclick = () => {
      const i = pendingAttachments.indexOf(att);
      if (i >= 0) pendingAttachments.splice(i, 1);
      renderAttachTray();
      syncSendState();
    };
    chip.append(meta, x);
    trayEl.append(chip);
  }
}

function readAsDataUrl(blob) {
  if (typeof FileReader !== "function" && typeof blob.arrayBuffer === "function")
    return blob.arrayBuffer().then(buf => "data:" + (blob.type || "application/octet-stream") + ";base64," + bytesToBase64(new Uint8Array(buf)));
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error("อ่านไฟล์ไม่สำเร็จ"));
    reader.readAsDataURL(blob);
  });
}
function readAsBytes(blob) {
  if (typeof FileReader !== "function" && typeof blob.arrayBuffer === "function")
    return blob.arrayBuffer().then(buf => new Uint8Array(buf));
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result));
    reader.onerror = () => reject(new Error("อ่านไฟล์ไม่สำเร็จ"));
    reader.readAsArrayBuffer(blob);
  });
}
function loadImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("เปิดรูปไม่สำเร็จ"));
    img.src = url;
  });
}

// Resize to max 1600px and recompress (JPEG, or PNG when it stays small) so
// uploads stay fast on mobile and fit the gateway input limit.
async function canvasDataUrl(canvas, type, quality) {
  if (typeof canvas.toDataURL === "function") return canvas.toDataURL(type, quality);
  const blob = await canvas.convertToBlob({ type, quality });
  return readAsDataUrl(blob);
}

async function compressImage(file) {
  const original = await readAsDataUrl(file);
  const img = await loadImage(original);
  const w0 = img.naturalWidth || img.width, h0 = img.naturalHeight || img.height;
  if (!w0 || !h0) throw new Error("เปิดรูปไม่สำเร็จ");
  const canvasOk = typeof document.createElement("canvas").getContext === "function";
  if (!canvasOk) {
    if (isSafeImageDataUrl(original) && original.length <= IMAGE_TARGET_CHARS) return original;
    throw new Error("เบราว์เซอร์นี้ย่อรูปไม่ได้ และรูปใหญ่เกินไป");
  }
  let scale = Math.min(1, MAX_IMAGE_DIMENSION / Math.max(w0, h0));
  let best = null;
  for (let attempt = 0; attempt < 7; attempt++) {
    const w = Math.max(1, Math.round(w0 * scale)), h = Math.max(1, Math.round(h0 * scale));
    // document.createElement is typed by tag in browsers; the fallback covers
    // minimal DOM doubles used by unit tests.
    const canvas = typeof document.createElement("canvas").getContext === "function" && globalThis.OffscreenCanvas
      ? new OffscreenCanvas(w, h) : document.createElement("canvas");
    canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext("2d");
    const keepAlpha = file.type === "image/png" || file.type === "image/gif" || file.type === "image/webp";
    if (!keepAlpha) { ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, w, h); }
    ctx.drawImage(img, 0, 0, w, h);
    const candidates = [];
    if (keepAlpha && scale === 1 && isSafeImageDataUrl(original)) candidates.push(original);
    if (keepAlpha) candidates.push(await canvasDataUrl(canvas, "image/png"));
    for (const q of [0.86, 0.72, 0.6]) candidates.push(await canvasDataUrl(canvas, "image/jpeg", q));
    for (const c of candidates) {
      if (!isSafeImageDataUrl(c)) continue;
      if (!best || c.length < best.length) best = c;
      if (c.length <= IMAGE_TARGET_CHARS) return c;
    }
    scale *= 0.75;
  }
  if (best && best.length <= IMAGE_TARGET_CHARS * 2) return best;
  throw new Error("รูปใหญ่เกินไป ลองใช้รูปที่เล็กลง");
}

async function addFiles(fileList) {
  const files = [...(fileList || [])];
  const problems = [];
  for (const file of files) {
    if (pendingAttachments.length >= MAX_ATTACHMENTS) {
      problems.push("แนบได้สูงสุด " + MAX_ATTACHMENTS + " ไฟล์ต่อข้อความ");
      break;
    }
    const kind = classifyFile(file);
    const name = safeFileName(file.name || "ไฟล์");
    try {
      if (kind === "image") {
        if (file.size > MAX_IMAGE_SOURCE_BYTES) throw new Error("ไฟล์รูปใหญ่เกิน " + formatBytes(MAX_IMAGE_SOURCE_BYTES));
        const dataUrl = await compressImage(file);
        pendingAttachments.push({ id: ++attachmentSeq, kind, name, bytes: file.size, dataUrl });
      } else if (kind === "text") {
        const raw = decodeTextBytes(await readAsBytes(file));
        if (raw == null) throw new Error("ไม่ใช่ไฟล์ข้อความที่อ่านได้");
        const cut = truncateTextFile(raw);
        pendingAttachments.push({ id: ++attachmentSeq, kind, name, bytes: file.size,
          text: cut.text, truncated: cut.truncated });
      } else {
        problems.push(name + ": รองรับเฉพาะรูป PNG/JPG/WebP/GIF และไฟล์ข้อความ/โค้ด/CSV/JSON");
      }
    } catch (err) {
      problems.push(name + ": " + (err?.message || "อ่านไฟล์ไม่สำเร็จ"));
    }
  }
  renderAttachTray();
  syncSendState();
  if (problems.length) showToast(problems.join(" · "));
}

attachBtn?.addEventListener?.("click", () => attachInput?.click?.());
attachInput?.addEventListener?.("change", async () => {
  const files = [...(attachInput.files || [])];
  attachInput.value = "";
  await addFiles(files);
});

// ---------- Scheduled Routines UI ----------
const routineNameEl = $("routineName");
const routinePromptEl = $("routinePrompt");
const routineScheduleTypeEl = $("routineScheduleType");
const routineScheduleValueEl = $("routineScheduleValue");
const routineScheduleHintEl = $("routineScheduleHint");
const routineDeliverToEl = $("routineDeliverTo");
const saveRoutineBtn = $("saveRoutineBtn");
const cancelRoutineEditBtn = $("cancelRoutineEditBtn");
const routineStatusEl = $("routineStatus");
const routineListEl = $("routineList");

let routineItems = [];
let editingRoutineId = null;

const ROUTINE_SCHEDULE_HINTS = {
  interval: {
    placeholder: "เช่น 15m, 1h, 6h",
    hint: "ตัวอย่าง: 15m (ทุก 15 นาที), 1h (ทุก 1 ชั่วโมง), 6h (ทุก 6 ชั่วโมง) — ขั้นต่ำ 5 นาที",
  },
  daily: {
    placeholder: "เช่น 09:00 หรือ 21:30",
    hint: "ระบุเวลาแบบ 24 ชั่วโมง (HH:MM) ตามเวลาประเทศไทย (Asia/Bangkok)",
  },
  weekly: {
    placeholder: "เช่น mon,wed,fri@09:00",
    hint: "ระบุวันคั่นด้วยจุลภาค (sun,mon,tue,wed,thu,fri,sat หรือ 0-6) ตามด้วย @HH:MM",
  },
  cron: {
    placeholder: "เช่น 0 9 * * 1-5",
    hint: "รูปแบบ Cron 5 ช่อง: นาที ชั่วโมง วัน เดือน วันในสัปดาห์ (เช่น 0 9 * * 1-5 = จันทร์-ศุกร์ 09:00 น.)",
  },
};

function updateRoutineScheduleHint() {
  if (!routineScheduleTypeEl) return;
  const spec = ROUTINE_SCHEDULE_HINTS[routineScheduleTypeEl.value] || ROUTINE_SCHEDULE_HINTS.interval;
  if (routineScheduleValueEl) routineScheduleValueEl.placeholder = spec.placeholder;
  if (routineScheduleHintEl) routineScheduleHintEl.textContent = spec.hint;
}

function formatBangkokTime(ms) {
  if (!ms) return "-";
  try {
    return new Intl.DateTimeFormat("th-TH", {
      timeZone: "Asia/Bangkok",
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(new Date(ms)) + " น.";
  } catch {
    return new Date(ms).toLocaleString("th-TH");
  }
}

function deliverChannelLabel(deliverTo) {
  if (deliverTo === "telegram") return "Telegram";
  if (deliverTo === "both") return "หน้าแชท + Telegram";
  return "หน้าแชท";
}

function lastStatusLabel(status) {
  if (status === "ok") return "สำเร็จ";
  if (status === "error") return "ผิดพลาด";
  if (status === "running") return "กำลังทำงาน";
  return "ยังไม่เคยทำงาน";
}

function setRoutineStatus(text) {
  if (routineStatusEl) routineStatusEl.textContent = text;
}

function resetRoutineForm() {
  editingRoutineId = null;
  if (routineNameEl) routineNameEl.value = "";
  if (routinePromptEl) routinePromptEl.value = "";
  if (routineScheduleTypeEl) routineScheduleTypeEl.value = "interval";
  if (routineScheduleValueEl) routineScheduleValueEl.value = "";
  if (routineDeliverToEl) routineDeliverToEl.value = "chat";
  if (saveRoutineBtn) saveRoutineBtn.textContent = "เพิ่มงานตั้งเวลา";
  if (cancelRoutineEditBtn) cancelRoutineEditBtn.hidden = true;
  updateRoutineScheduleHint();
}

function startEditRoutine(routine) {
  editingRoutineId = routine.id;
  if (routineNameEl) routineNameEl.value = routine.name || "";
  if (routinePromptEl) routinePromptEl.value = routine.prompt || "";
  if (routineScheduleTypeEl) routineScheduleTypeEl.value = routine.scheduleType || "interval";
  if (routineScheduleValueEl) routineScheduleValueEl.value = routine.scheduleValue || "";
  if (routineDeliverToEl) routineDeliverToEl.value = routine.deliverTo || "chat";
  if (saveRoutineBtn) saveRoutineBtn.textContent = "บันทึกการแก้ไข";
  if (cancelRoutineEditBtn) cancelRoutineEditBtn.hidden = false;
  updateRoutineScheduleHint();
  setRoutineStatus("กำลังแก้ไขงาน: " + routine.name);
  routineNameEl?.focus?.();
}

async function showRoutineRunsDialog(routine) {
  try {
    setRoutineStatus("กำลังโหลดประวัติการทำงาน...");
    const data = await coreClient.listRoutineRuns(routine.id);
    const runs = Array.isArray(data?.runs) ? data.runs : [];
    setRoutineStatus("โหลดประวัติการทำงานแล้ว (" + runs.length + " รายการ)");

    const wrap = document.createElement("div");
    wrap.className = "routine-runs-wrap";
    if (!runs.length) {
      const empty = document.createElement("p");
      empty.textContent = "ยังไม่มีประวัติการทำงานสำหรับงานตั้งเวลานี้";
      wrap.appendChild(empty);
    } else {
      for (const run of runs) {
        const card = document.createElement("div");
        card.className = "routine-run-card";
        const head = document.createElement("div");
        head.className = "routine-run-head";
        const timeEl = document.createElement("span");
        timeEl.textContent = formatBangkokTime(run.startedAt);
        const stEl = document.createElement("span");
        stEl.textContent = run.status === "ok" ? "สำเร็จ" : "ผิดพลาด";
        stEl.style.color = run.status === "ok" ? "#047857" : "#B91C1C";
        head.append(timeEl, stEl);

        const ch = document.createElement("div");
        const sent = [];
        if (run.deliveredChat) sent.push("หน้าแชท");
        if (run.deliveredTelegram) sent.push("Telegram");
        ch.textContent = "ส่งผลลัพธ์: " + (sent.length ? sent.join(", ") : "ไม่ได้ส่ง");
        ch.style.color = "#6B7280";

        card.append(head, ch);
        if (run.errorText) {
          const errEl = document.createElement("div");
          errEl.textContent = "หมายเหตุ: " + run.errorText;
          errEl.style.color = "#B91C1C";
          card.appendChild(errEl);
        }
        if (run.outputText) {
          const outEl = document.createElement("div");
          outEl.className = "routine-run-output";
          outEl.textContent = run.outputText;
          card.appendChild(outEl);
        }
        wrap.appendChild(card);
      }
    }
    await infoDialog({
      title: "ประวัติการทำงาน: " + routine.name,
      html: wrap,
      confirmText: "ปิด",
    });
  } catch (err) {
    setRoutineStatus(err?.message || "โหลดประวัติการทำงานไม่สำเร็จ");
  }
}

function renderRoutines() {
  if (!routineListEl) return;
  routineListEl.textContent = "";
  if (!routineItems.length) {
    const p = document.createElement("p");
    p.className = "routine-hint";
    p.textContent = "ยังไม่มีงานตั้งเวลา กรุณากรอกข้อมูลด้านบนเพื่อสร้างงานอัตโนมัติรายการแรก";
    routineListEl.appendChild(p);
    return;
  }
  for (const routine of routineItems) {
    const card = document.createElement("div");
    card.className = "routine-item";
    card.dataset.routineId = routine.id;

    const head = document.createElement("div");
    head.className = "routine-head";
    const nameEl = document.createElement("span");
    nameEl.className = "routine-name";
    nameEl.textContent = routine.name;

    const badges = document.createElement("div");
    badges.className = "routine-badges";
    const stateBadge = document.createElement("span");
    stateBadge.className = "routine-badge " + (routine.enabled ? "on" : "paused");
    stateBadge.textContent = routine.enabled ? "เปิดใช้งาน" : "หยุดชั่วคราว";
    const chBadge = document.createElement("span");
    chBadge.className = "routine-badge";
    chBadge.textContent = deliverChannelLabel(routine.deliverTo);
    badges.append(stateBadge, chBadge);
    if (routine.lastStatus === "error") {
      const errBadge = document.createElement("span");
      errBadge.className = "routine-badge err";
      errBadge.textContent = "ครั้งล่าสุดผิดพลาด";
      badges.appendChild(errBadge);
    }
    head.append(nameEl, badges);

    const promptPrev = document.createElement("div");
    promptPrev.className = "routine-prompt-preview";
    promptPrev.textContent = routine.prompt;

    const meta = document.createElement("div");
    meta.className = "routine-meta";
    const schedLine = document.createElement("span");
    schedLine.textContent = "ตารางเวลา: " + formatScheduleThai(routine) + " (" + (routine.timezone || "Asia/Bangkok") + ")";
    const nextLine = document.createElement("span");
    nextLine.textContent = "ทำงานครั้งถัดไป: " + (routine.enabled ? formatBangkokTime(routine.nextRunAt) : "หยุดชั่วคราว");
    const lastLine = document.createElement("span");
    lastLine.textContent = "ครั้งล่าสุด: " + lastStatusLabel(routine.lastStatus) +
      (routine.lastRunAt ? " (" + formatBangkokTime(routine.lastRunAt) + ")" : "") +
      (routine.lastError ? " — " + routine.lastError : "");
    meta.append(schedLine, nextLine, lastLine);

    const actions = document.createElement("div");
    actions.className = "routine-actions";

    const toggleBtn = document.createElement("button");
    toggleBtn.type = "button";
    toggleBtn.className = "ghost";
    toggleBtn.textContent = routine.enabled ? "หยุดชั่วคราว" : "เปิดใช้งาน";
    toggleBtn.addEventListener("click", async () => {
      toggleBtn.disabled = true;
      try {
        await coreClient.updateRoutine(routine.id, { enabled: !routine.enabled });
        setRoutineStatus(routine.enabled ? "หยุดงานตั้งเวลาชั่วคราวแล้ว" : "เปิดใช้งานงานตั้งเวลาแล้ว");
        await loadRoutines();
      } catch (err) {
        setRoutineStatus(err?.message || "เปลี่ยนสถานะงานไม่สำเร็จ");
      } finally {
        toggleBtn.disabled = false;
      }
    });

    const runBtn = document.createElement("button");
    runBtn.type = "button";
    runBtn.textContent = "รันทันที";
    runBtn.addEventListener("click", async () => {
      runBtn.disabled = true;
      setRoutineStatus("กำลังรันงาน: " + routine.name + " ...");
      try {
        const res = await coreClient.runRoutine(routine.id);
        await loadRoutines();
        if (res?.run?.deliveredChat && coreSyncActive()) {
          try {
            await syncSessionsFromCore({
              client: coreClient, sessions, store,
              owner: "web-user", channel: "web",
              storage: localStorage, activeKey, NEW_CHAT,
            });
            renderSessions();
          } catch { /* ignore */ }
        }
        setRoutineStatus(res?.run?.status === "ok"
          ? "รันงานสำเร็จ: " + routine.name
          : "รันงานไม่สำเร็จ: " + (res?.run?.errorText || "เกิดข้อผิดพลาด"));
      } catch (err) {
        setRoutineStatus(err?.message || "สั่งรันงานไม่สำเร็จ");
      } finally {
        runBtn.disabled = false;
      }
    });

    const runsBtn = document.createElement("button");
    runsBtn.type = "button";
    runsBtn.className = "ghost";
    runsBtn.textContent = "ประวัติ";
    runsBtn.addEventListener("click", () => showRoutineRunsDialog(routine));

    const editBtn = document.createElement("button");
    editBtn.type = "button";
    editBtn.className = "ghost";
    editBtn.textContent = "แก้ไข";
    editBtn.addEventListener("click", () => startEditRoutine(routine));

    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "ghost";
    delBtn.textContent = "ลบ";
    delBtn.addEventListener("click", async () => {
      const ok = await confirmDialog({
        title: "ลบงานตั้งเวลานี้?",
        text: "งานตั้งเวลา \"" + routine.name + "\" และประวัติการทำงานจะถูกลบอย่างถาวร",
        icon: "warning",
        confirmText: "ลบงาน",
        cancelText: "ยกเลิก",
        danger: true,
      });
      if (!ok) return;
      try {
        await coreClient.deleteRoutine(routine.id);
        if (editingRoutineId === routine.id) resetRoutineForm();
        setRoutineStatus("ลบงานตั้งเวลาเรียบร้อยแล้ว");
        await loadRoutines();
      } catch (err) {
        setRoutineStatus(err?.message || "ลบงานตั้งเวลาไม่สำเร็จ");
      }
    });

    actions.append(toggleBtn, runBtn, runsBtn, editBtn, delBtn);
    card.append(head, promptPrev, meta, actions);
    routineListEl.appendChild(card);
  }
}

async function loadRoutines() {
  if (!coreSyncActive()) return;
  try {
    const data = await coreClient.listRoutines();
    routineItems = Array.isArray(data?.routines) ? data.routines : [];
    renderRoutines();
  } catch (err) {
    setRoutineStatus(err?.message || "โหลดรายการงานตั้งเวลาไม่สำเร็จ");
  }
}

routineScheduleTypeEl?.addEventListener?.("change", updateRoutineScheduleHint);
cancelRoutineEditBtn?.addEventListener?.("click", () => {
  resetRoutineForm();
  setRoutineStatus("ยกเลิกการแก้ไขแล้ว");
});
saveRoutineBtn?.addEventListener?.("click", async () => {
  if (!coreSyncActive()) return;
  const payload = {
    name: routineNameEl?.value?.trim() || "",
    prompt: routinePromptEl?.value?.trim() || "",
    scheduleType: routineScheduleTypeEl?.value || "interval",
    scheduleValue: routineScheduleValueEl?.value?.trim() || "",
    timezone: "Asia/Bangkok",
    deliverTo: routineDeliverToEl?.value || "chat",
  };
  saveRoutineBtn.disabled = true;
  try {
    if (editingRoutineId) {
      await coreClient.updateRoutine(editingRoutineId, payload);
      setRoutineStatus("บันทึกการแก้ไขงานตั้งเวลาเรียบร้อยแล้ว");
    } else {
      await coreClient.createRoutine(payload);
      setRoutineStatus("เพิ่มงานตั้งเวลาเรียบร้อยแล้ว");
    }
    resetRoutineForm();
    await loadRoutines();
  } catch (err) {
    setRoutineStatus(err?.message || "บันทึกงานตั้งเวลาไม่สำเร็จ");
  } finally {
    saveRoutineBtn.disabled = false;
  }
});
updateRoutineScheduleHint();

// ---------- Skills Library (Phase 3) ----------
const skillNameEl = $("skillName");
const skillSlugEl = $("skillSlug");
const skillDescriptionEl = $("skillDescription");
const skillInstructionsEl = $("skillInstructions");
const saveSkillBtn = $("saveSkillBtn");
const cancelSkillEditBtn = $("cancelSkillEditBtn");
const skillStatusEl = $("skillStatus");
const skillListEl = $("skillList");

let userSkills = [];
let editingSkillId = null;

function setSkillStatus(text) {
  if (skillStatusEl) skillStatusEl.textContent = text;
}

function resetSkillForm() {
  editingSkillId = null;
  if (skillNameEl) skillNameEl.value = "";
  if (skillSlugEl) skillSlugEl.value = "";
  if (skillDescriptionEl) skillDescriptionEl.value = "";
  if (skillInstructionsEl) skillInstructionsEl.value = "";
  if (saveSkillBtn) saveSkillBtn.textContent = "เพิ่มทักษะ";
  if (cancelSkillEditBtn) cancelSkillEditBtn.hidden = true;
}

function beginEditSkill(skill) {
  editingSkillId = skill.id;
  if (skillNameEl) skillNameEl.value = skill.name || "";
  if (skillSlugEl) skillSlugEl.value = skill.slug || "";
  if (skillDescriptionEl) skillDescriptionEl.value = skill.description || "";
  if (skillInstructionsEl) skillInstructionsEl.value = skill.instructions || "";
  if (saveSkillBtn) saveSkillBtn.textContent = "บันทึกการแก้ไข";
  if (cancelSkillEditBtn) cancelSkillEditBtn.hidden = false;
  setSkillStatus("กำลังแก้ไขทักษะ: " + skill.name);
  skillNameEl?.focus?.();
}

function renderSkills() {
  if (!skillListEl || !richDom()) return;
  skillListEl.replaceChildren();
  if (!userSkills.length) {
    const emptyNote = document.createElement("p");
    emptyNote.className = "routine-hint";
    emptyNote.textContent = "ยังไม่มีทักษะที่บันทึกไว้ สามารถเพิ่มคำสั่งที่ใช้ซ้ำได้ด้านบน";
    skillListEl.append(emptyNote);
    return;
  }
  for (const skill of userSkills) {
    const card = document.createElement("div");
    card.className = "routine-item";
    card.dataset.skillId = skill.id;

    const head = document.createElement("div");
    head.className = "routine-head";
    const nameEl = document.createElement("span");
    nameEl.className = "routine-name";
    nameEl.textContent = skill.name;

    const badges = document.createElement("div");
    badges.className = "routine-badges";
    const slugPill = document.createElement("span");
    slugPill.className = "skill-slug-pill";
    slugPill.textContent = "/" + skill.slug;
    const stateBadge = document.createElement("span");
    stateBadge.className = "routine-badge " + (skill.enabled ? "on" : "paused");
    stateBadge.textContent = skill.enabled ? "เปิดใช้งาน" : "ปิดใช้งาน";
    badges.append(slugPill, stateBadge);
    head.append(nameEl, badges);

    if (skill.description) {
      const descEl = document.createElement("div");
      descEl.className = "routine-meta";
      descEl.textContent = skill.description;
      card.append(head, descEl);
    } else {
      card.append(head);
    }

    const preview = document.createElement("div");
    preview.className = "routine-prompt-preview";
    preview.textContent = skill.instructions;

    const actions = document.createElement("div");
    actions.className = "routine-actions";

    const btnToggle = document.createElement("button");
    btnToggle.type = "button";
    btnToggle.className = "ghost";
    btnToggle.textContent = skill.enabled ? "ปิดใช้งาน" : "เปิดใช้งาน";
    btnToggle.onclick = async () => {
      btnToggle.disabled = true;
      try {
        await coreClient.updateSkill(skill.id, { enabled: !skill.enabled });
        await loadSkills();
        setSkillStatus(skill.enabled ? "ปิดใช้งานทักษะแล้ว" : "เปิดใช้งานทักษะแล้ว");
      } catch (err) {
        setSkillStatus(err?.message || "อัปเดตสถานะทักษะไม่สำเร็จ");
      } finally {
        btnToggle.disabled = false;
      }
    };

    const btnEdit = document.createElement("button");
    btnEdit.type = "button";
    btnEdit.className = "ghost";
    btnEdit.textContent = "แก้ไข";
    btnEdit.onclick = () => beginEditSkill(skill);

    const btnDelete = document.createElement("button");
    btnDelete.type = "button";
    btnDelete.className = "ghost";
    btnDelete.textContent = "ลบ";
    btnDelete.onclick = async () => {
      const ok = await confirmDialog({
        title: "ลบทักษะนี้?",
        text: 'ต้องการลบทักษะ "' + skill.name + '" ออกจากคลังทักษะหรือไม่?',
        icon: "warning",
        confirmText: "ลบ",
        danger: true,
      });
      if (!ok) return;
      btnDelete.disabled = true;
      try {
        await coreClient.deleteSkill(skill.id);
        if (editingSkillId === skill.id) resetSkillForm();
        await loadSkills();
        setSkillStatus("ลบทักษะเรียบร้อยแล้ว");
      } catch (err) {
        setSkillStatus(err?.message || "ลบทักษะไม่สำเร็จ");
      } finally {
        btnDelete.disabled = false;
      }
    };

    actions.append(btnToggle, btnEdit, btnDelete);
    card.append(preview, actions);
    skillListEl.append(card);
  }
}

async function loadSkills() {
  if (!coreSyncActive()) return;
  try {
    const data = await coreClient.listSkills();
    userSkills = Array.isArray(data?.skills) ? data.skills : [];
    renderSkills();
  } catch (err) {
    setSkillStatus(err?.message || "โหลดคลังทักษะไม่สำเร็จ");
  }
}

cancelSkillEditBtn?.addEventListener?.("click", () => {
  resetSkillForm();
  setSkillStatus("ยกเลิกการแก้ไขแล้ว");
});

saveSkillBtn?.addEventListener?.("click", async () => {
  if (!coreSyncActive()) return;
  const payload = {
    name: skillNameEl?.value?.trim() || "",
    slug: skillSlugEl?.value?.trim() || "",
    description: skillDescriptionEl?.value?.trim() || "",
    instructions: skillInstructionsEl?.value?.trim() || "",
  };
  saveSkillBtn.disabled = true;
  try {
    if (editingSkillId) {
      await coreClient.updateSkill(editingSkillId, payload);
      setSkillStatus("บันทึกการแก้ไขทักษะเรียบร้อยแล้ว");
    } else {
      await coreClient.createSkill(payload);
      setSkillStatus("เพิ่มทักษะเรียบร้อยแล้ว");
    }
    resetSkillForm();
    await loadSkills();
  } catch (err) {
    setSkillStatus(err?.message || "บันทึกทักษะไม่สำเร็จ");
  } finally {
    saveSkillBtn.disabled = false;
  }
});

// ---------- Encrypted Vault (Phase 3) ----------
const vaultKindEl = $("vaultKind");
const vaultLabelEl = $("vaultLabel");
const vaultFieldsSecretEl = $("vaultFieldsSecret");
const vaultFieldsLoginEl = $("vaultFieldsLogin");
const vaultFieldsContactEl = $("vaultFieldsContact");
const vaultFieldsNoteEl = $("vaultFieldsNote");
const vaultSecretValueEl = $("vaultSecretValue");
const vaultSecretServiceEl = $("vaultSecretService");
const vaultLoginUserEl = $("vaultLoginUser");
const vaultLoginPasswordEl = $("vaultLoginPassword");
const vaultLoginUrlEl = $("vaultLoginUrl");
const vaultContactNameEl = $("vaultContactName");
const vaultContactEmailEl = $("vaultContactEmail");
const vaultContactPhoneEl = $("vaultContactPhone");
const vaultNoteTextEl = $("vaultNoteText");
const vaultEditHintEl = $("vaultEditHint");
const saveVaultBtn = $("saveVaultBtn");
const cancelVaultEditBtn = $("cancelVaultEditBtn");
const vaultStatusEl = $("vaultStatus");
const vaultListEl = $("vaultList");

let vaultItems = [];
let editingVaultId = null;

function setVaultStatus(text) {
  if (vaultStatusEl) vaultStatusEl.textContent = text;
}

function syncVaultKindFields() {
  const kind = vaultKindEl?.value || "secret";
  if (vaultFieldsSecretEl) vaultFieldsSecretEl.hidden = kind !== "secret";
  if (vaultFieldsLoginEl) vaultFieldsLoginEl.hidden = kind !== "login";
  if (vaultFieldsContactEl) vaultFieldsContactEl.hidden = kind !== "contact";
  if (vaultFieldsNoteEl) vaultFieldsNoteEl.hidden = kind !== "note";
}

function clearVaultSecretInputs() {
  if (vaultSecretValueEl) vaultSecretValueEl.value = "";
  if (vaultSecretServiceEl) vaultSecretServiceEl.value = "";
  if (vaultLoginUserEl) vaultLoginUserEl.value = "";
  if (vaultLoginPasswordEl) vaultLoginPasswordEl.value = "";
  if (vaultLoginUrlEl) vaultLoginUrlEl.value = "";
  if (vaultContactNameEl) vaultContactNameEl.value = "";
  if (vaultContactEmailEl) vaultContactEmailEl.value = "";
  if (vaultContactPhoneEl) vaultContactPhoneEl.value = "";
  if (vaultNoteTextEl) vaultNoteTextEl.value = "";
}

function resetVaultForm() {
  editingVaultId = null;
  if (vaultKindEl) vaultKindEl.value = "secret";
  if (vaultLabelEl) vaultLabelEl.value = "";
  clearVaultSecretInputs();
  if (vaultEditHintEl) vaultEditHintEl.hidden = true;
  if (saveVaultBtn) saveVaultBtn.textContent = "บันทึกลงห้องนิรภัย";
  if (cancelVaultEditBtn) cancelVaultEditBtn.hidden = true;
  syncVaultKindFields();
}

function beginEditVaultItem(item) {
  editingVaultId = item.id;
  if (vaultKindEl) vaultKindEl.value = item.kind || "secret";
  if (vaultLabelEl) vaultLabelEl.value = item.label || "";
  clearVaultSecretInputs();
  syncVaultKindFields();
  if (vaultEditHintEl) vaultEditHintEl.hidden = false;
  if (saveVaultBtn) saveVaultBtn.textContent = "บันทึกการแก้ไข";
  if (cancelVaultEditBtn) cancelVaultEditBtn.hidden = false;
  setVaultStatus("กำลังแก้ไขรายการ: " + item.label);
  vaultLabelEl?.focus?.();
}

function readVaultPayloadFromForm(kind) {
  if (kind === "secret") {
    const value = vaultSecretValueEl?.value?.trim() || "";
    const service = vaultSecretServiceEl?.value?.trim() || "";
    if (!value && !service) return null;
    return { value, ...(service ? { service } : {}) };
  }
  if (kind === "login") {
    const username = vaultLoginUserEl?.value?.trim() || "";
    const password = vaultLoginPasswordEl?.value?.trim() || "";
    const url = vaultLoginUrlEl?.value?.trim() || "";
    if (!username && !password && !url) return null;
    return { ...(username ? { username } : {}), ...(password ? { password } : {}), ...(url ? { url } : {}) };
  }
  if (kind === "contact") {
    const name = vaultContactNameEl?.value?.trim() || "";
    const email = vaultContactEmailEl?.value?.trim() || "";
    const phone = vaultContactPhoneEl?.value?.trim() || "";
    if (!name && !email && !phone) return null;
    return { ...(name ? { name } : {}), ...(email ? { email } : {}), ...(phone ? { phone } : {}) };
  }
  const text = vaultNoteTextEl?.value?.trim() || "";
  return text ? { text } : null;
}

const VAULT_FIELD_LABELS = {
  value: "ค่าข้อมูลลับ",
  service: "ชื่อบริการ",
  username: "ชื่อผู้ใช้",
  password: "รหัสผ่าน",
  url: "เว็บไซต์",
  name: "ชื่อผู้ติดต่อ",
  email: "อีเมล",
  phone: "เบอร์โทรศัพท์",
  address: "ที่อยู่",
  text: "ข้อความบันทึก",
  notes: "หมายเหตุ",
};

async function openVaultRevealModal(item) {
  const res = await coreClient.revealVaultItem(item.id);
  const revealed = res?.item;
  const payload = revealed?.payload && typeof revealed.payload === "object" ? revealed.payload : {};
  if (!richDom()) {
    await infoDialog({ title: item.label, text: JSON.stringify(payload) });
    return;
  }
  const wrap = document.createElement("div");
  wrap.className = "vault-reveal-wrap";
  const entries = Object.entries(payload).filter(([, v]) => v != null && String(v).trim() !== "");
  if (!entries.length) {
    const p = document.createElement("p");
    p.textContent = "ไม่มีข้อมูลในรายการนี้";
    wrap.append(p);
  } else {
    for (const [key, val] of entries) {
      const row = document.createElement("div");
      row.className = "vault-reveal-row";
      const head = document.createElement("div");
      head.className = "vault-reveal-head";
      const labelSpan = document.createElement("span");
      labelSpan.textContent = VAULT_FIELD_LABELS[key] || key;
      const copyBtn = document.createElement("button");
      copyBtn.type = "button";
      copyBtn.className = "vault-copy-btn";
      copyBtn.textContent = "คัดลอก";
      copyBtn.onclick = async () => {
        try {
          await navigator.clipboard?.writeText?.(String(val));
          copyBtn.textContent = "คัดลอกแล้ว";
          setTimeout(() => { copyBtn.textContent = "คัดลอก"; }, 1500);
        } catch {
          copyBtn.textContent = "คัดลอกไม่สำเร็จ";
        }
      };
      head.append(labelSpan, copyBtn);
      const valBox = document.createElement("div");
      valBox.className = "vault-reveal-val";
      valBox.textContent = String(val);
      row.append(head, valBox);
      wrap.append(row);
    }
  }
  await infoDialog({
    title: item.label,
    html: wrap,
    confirmText: "ปิด",
  });
}

function renderVaultItems() {
  if (!vaultListEl || !richDom()) return;
  vaultListEl.replaceChildren();
  if (!vaultItems.length) {
    const emptyNote = document.createElement("p");
    emptyNote.className = "routine-hint";
    emptyNote.textContent = "ยังไม่มีรายการในห้องนิรภัย";
    vaultListEl.append(emptyNote);
    return;
  }
  for (const item of vaultItems) {
    const card = document.createElement("div");
    card.className = "routine-item";
    card.dataset.vaultId = item.id;

    const head = document.createElement("div");
    head.className = "routine-head";
    const nameEl = document.createElement("span");
    nameEl.className = "routine-name";
    nameEl.textContent = item.label;

    const badges = document.createElement("div");
    badges.className = "routine-badges";
    const kindBadge = document.createElement("span");
    kindBadge.className = "vault-kind-badge";
    kindBadge.textContent = VAULT_KIND_LABELS[item.kind] || item.kind;
    badges.append(kindBadge);
    head.append(nameEl, badges);

    const hintEl = document.createElement("div");
    hintEl.className = "vault-hint-code";
    hintEl.textContent = item.hint || "••••";

    const actions = document.createElement("div");
    actions.className = "routine-actions";

    const btnReveal = document.createElement("button");
    btnReveal.type = "button";
    btnReveal.className = "ghost";
    btnReveal.textContent = "ดูข้อมูล";
    btnReveal.onclick = async () => {
      btnReveal.disabled = true;
      try {
        await openVaultRevealModal(item);
      } catch (err) {
        setVaultStatus(err?.message || "ไม่สามารถเปิดดูข้อมูลลับได้");
      } finally {
        btnReveal.disabled = false;
      }
    };

    const btnEdit = document.createElement("button");
    btnEdit.type = "button";
    btnEdit.className = "ghost";
    btnEdit.textContent = "แก้ไข";
    btnEdit.onclick = () => beginEditVaultItem(item);

    const btnDelete = document.createElement("button");
    btnDelete.type = "button";
    btnDelete.className = "ghost";
    btnDelete.textContent = "ลบ";
    btnDelete.onclick = async () => {
      const ok = await confirmDialog({
        title: "ลบรายการในห้องนิรภัย?",
        text: 'ต้องการลบ "' + item.label + '" ออกจากห้องนิรภัยถาวรหรือไม่?',
        icon: "warning",
        confirmText: "ลบ",
        danger: true,
      });
      if (!ok) return;
      btnDelete.disabled = true;
      try {
        await coreClient.deleteVaultItem(item.id);
        if (editingVaultId === item.id) resetVaultForm();
        await loadVaultItems();
        setVaultStatus("ลบรายการออกจากห้องนิรภัยเรียบร้อยแล้ว");
      } catch (err) {
        setVaultStatus(err?.message || "ลบรายการไม่สำเร็จ");
      } finally {
        btnDelete.disabled = false;
      }
    };

    actions.append(btnReveal, btnEdit, btnDelete);
    card.append(head, hintEl, actions);
    vaultListEl.append(card);
  }
}

async function loadVaultItems() {
  if (!coreSyncActive()) return;
  try {
    const data = await coreClient.listVaultItems();
    vaultItems = Array.isArray(data?.items) ? data.items : [];
    renderVaultItems();
  } catch (err) {
    setVaultStatus(err?.message || "โหลดรายการห้องนิรภัยไม่สำเร็จ");
  }
}

vaultKindEl?.addEventListener?.("change", syncVaultKindFields);
cancelVaultEditBtn?.addEventListener?.("click", () => {
  resetVaultForm();
  setVaultStatus("ยกเลิกการแก้ไขแล้ว");
});

saveVaultBtn?.addEventListener?.("click", async () => {
  if (!coreSyncActive()) return;
  const kind = vaultKindEl?.value || "secret";
  const label = vaultLabelEl?.value?.trim() || "";
  const payload = readVaultPayloadFromForm(kind);
  saveVaultBtn.disabled = true;
  try {
    if (editingVaultId) {
      const patch = { kind, label };
      if (payload) patch.payload = payload;
      await coreClient.updateVaultItem(editingVaultId, patch);
      setVaultStatus("บันทึกการแก้ไขรายการในห้องนิรภัยเรียบร้อยแล้ว");
    } else {
      await coreClient.createVaultItem({ kind, label, payload });
      setVaultStatus("บันทึกลงห้องนิรภัยแบบเข้ารหัสเรียบร้อยแล้ว");
    }
    resetVaultForm();
    await loadVaultItems();
  } catch (err) {
    setVaultStatus(err?.message || "บันทึกรายการห้องนิรภัยไม่สำเร็จ");
  } finally {
    saveVaultBtn.disabled = false;
  }
});
syncVaultKindFields();

// ---------- Background Tasks (Phase 4) ----------
const jobTitleEl = $("jobTitle");
const jobPromptEl = $("jobPrompt");
const startJobBtn = $("startJobBtn");
const jobStatusEl = $("jobStatus");
const jobListEl = $("jobList");
const jobsBadgeEl = $("jobsBadge");
const jobsBadgeCountEl = $("jobsBadgeCount");

let jobItems = [];
let jobStatusMemo = null; // id -> status from the previous poll (null before first load)
let jobsPollTimer = null;
const JOB_POLL_MS = 3000;
const isJobActive = job => job?.status === "queued" || job?.status === "running";
const JOB_STATUS_TEXT = { queued: "กำลังทำงาน", running: "กำลังทำงาน", done: "เสร็จแล้ว", canceled: "ยกเลิกแล้ว", error: "ผิดพลาด" };

function setJobStatus(text) {
  if (jobStatusEl) jobStatusEl.textContent = text;
}

function openSettingsPanel(panelId) {
  const settings = $("settings");
  if (settings && !settings.classList.contains("open")) $("toggleSettings")?.click?.();
  const panel = $(panelId);
  if (panel) {
    panel.open = true;
    panel.scrollIntoView?.({ block: "start" });
  }
}

function updateJobsBadge() {
  const active = jobItems.filter(isJobActive).length;
  if (jobsBadgeCountEl) jobsBadgeCountEl.textContent = String(active);
  if (jobsBadgeEl) {
    jobsBadgeEl.hidden = active === 0;
    jobsBadgeEl.classList?.toggle?.("busy", active > 0);
  }
}

async function showJobResultDialog(job) {
  let full = job;
  try { full = (await coreClient.getJob(job.id))?.job || job; } catch { /* use list copy */ }
  const text = full.status === "error"
    ? (full.errorText || "งานนี้ทำงานผิดพลาด")
    : (full.resultText || (isJobActive(full) ? "งานยังทำงานอยู่ ผลลัพธ์จะแสดงเมื่อเสร็จสิ้น" : "(ไม่มีผลลัพธ์)"));
  if (!richDom()) {
    await infoDialog({ title: full.title, text });
    return;
  }
  const wrap = document.createElement("div");
  wrap.className = "job-result-wrap";
  const meta = document.createElement("div");
  meta.className = "routine-meta";
  meta.textContent = "สถานะ: " + (JOB_STATUS_TEXT[full.status] || full.status) + " · เริ่ม " + formatBangkokTime(full.startedAt || full.createdAt) + " · เสร็จ " + formatBangkokTime(full.finishedAt);
  const body = document.createElement("div");
  body.className = "job-result-text";
  body.textContent = text;
  wrap.append(meta, body);
  await infoDialog({ title: full.title, html: wrap, confirmText: "ปิด" });
}

function renderJobs() {
  updateJobsBadge();
  if (!jobListEl || !richDom()) return;
  jobListEl.replaceChildren();
  if (!jobItems.length) {
    const empty = document.createElement("p");
    empty.className = "routine-hint";
    empty.textContent = "ยังไม่มีงานเบื้องหลัง";
    jobListEl.append(empty);
    return;
  }
  for (const job of jobItems) {
    const card = document.createElement("div");
    card.className = "routine-item";
    card.dataset.jobId = job.id;
    card.dataset.jobStatus = job.status;
    const head = document.createElement("div");
    head.className = "routine-head";
    const name = document.createElement("span");
    name.className = "routine-name";
    name.textContent = job.title;
    const badges = document.createElement("div");
    badges.className = "routine-badges";
    const badge = document.createElement("span");
    badge.className = "routine-badge " + (job.status === "done" ? "on" : job.status === "error" ? "err" : job.status === "canceled" ? "paused" : "job-badge running");
    badge.textContent = JOB_STATUS_TEXT[job.status] || job.status;
    badges.append(badge);
    head.append(name, badges);
    const meta = document.createElement("div");
    meta.className = "routine-meta";
    const created = document.createElement("span");
    created.textContent = "สั่งงานเมื่อ " + formatBangkokTime(job.createdAt) + " (เวลาประเทศไทย)";
    meta.append(created);
    if (job.finishedAt) {
      const fin = document.createElement("span");
      fin.textContent = "สิ้นสุดเมื่อ " + formatBangkokTime(job.finishedAt);
      meta.append(fin);
    }
    if (job.status === "error" && job.errorText) {
      const err = document.createElement("span");
      err.textContent = "สาเหตุ: " + job.errorText;
      meta.append(err);
    }
    const actions = document.createElement("div");
    actions.className = "routine-actions";
    const btnView = document.createElement("button");
    btnView.type = "button";
    btnView.textContent = "ดูผลลัพธ์";
    btnView.onclick = () => showJobResultDialog(job);
    actions.append(btnView);
    if (isJobActive(job)) {
      const btnCancel = document.createElement("button");
      btnCancel.type = "button";
      btnCancel.className = "ghost";
      btnCancel.textContent = "ยกเลิก";
      btnCancel.onclick = async () => {
        btnCancel.disabled = true;
        try {
          await coreClient.cancelJob(job.id);
          setJobStatus("ยกเลิกงานเรียบร้อยแล้ว");
        } catch (err) {
          setJobStatus(err?.message || "ยกเลิกงานไม่สำเร็จ");
        }
        await loadJobs();
      };
      actions.append(btnCancel);
    } else {
      const btnDelete = document.createElement("button");
      btnDelete.type = "button";
      btnDelete.className = "ghost";
      btnDelete.textContent = "ลบ";
      btnDelete.onclick = async () => {
        const ok = await confirmDialog({
          title: "ลบงานเบื้องหลังนี้?", text: "ลบเฉพาะรายการงาน ห้องสนทนาผลลัพธ์จะยังคงอยู่",
          icon: "warning", confirmText: "ลบ", danger: true,
        });
        if (!ok) return;
        try {
          await coreClient.deleteJob(job.id);
          setJobStatus("ลบงานเรียบร้อยแล้ว");
        } catch (err) {
          setJobStatus(err?.message || "ลบงานไม่สำเร็จ");
        }
        await loadJobs();
      };
      actions.append(btnDelete);
    }
    card.append(head, meta, actions);
    jobListEl.append(card);
  }
}

async function refreshSyncedSessions() {
  if (!coreSyncActive()) return;
  try {
    await syncSessionsFromCore({
      client: coreClient, sessions, store,
      owner: "web-user", channel: "web",
      storage: localStorage, activeKey, NEW_CHAT,
    });
    renderSessions();
  } catch { /* ignore */ }
}

function scheduleJobsPoll() {
  const anyActive = jobItems.some(isJobActive);
  if (anyActive && !jobsPollTimer) {
    jobsPollTimer = setInterval(() => { loadJobs().catch(() => {}); }, JOB_POLL_MS);
  } else if (!anyActive && jobsPollTimer) {
    clearInterval(jobsPollTimer);
    jobsPollTimer = null;
  }
}

async function loadJobs() {
  if (!coreSyncActive()) return;
  try {
    const data = await coreClient.listJobs();
    const next = Array.isArray(data?.jobs) ? data.jobs : [];
    const finishedNow = [];
    if (jobStatusMemo) {
      for (const job of next) {
        if (jobStatusMemo.get(job.id) && isJobActive({ status: jobStatusMemo.get(job.id) }) && !isJobActive(job)) finishedNow.push(job);
      }
    }
    jobStatusMemo = new Map(next.map(j => [j.id, j.status]));
    jobItems = next;
    renderJobs();
    scheduleJobsPoll();
    for (const job of finishedNow) {
      if (job.status === "done") showToast("งานเบื้องหลัง \"" + job.title + "\" เสร็จแล้ว");
      else if (job.status === "error") showToast("งานเบื้องหลัง \"" + job.title + "\" ผิดพลาด");
    }
    if (finishedNow.some(j => j.status === "done")) await refreshSyncedSessions();
  } catch (err) {
    setJobStatus(err?.message || "โหลดรายการงานเบื้องหลังไม่สำเร็จ");
  }
}

startJobBtn?.addEventListener?.("click", async () => {
  if (!coreSyncActive()) return;
  const prompt = jobPromptEl?.value?.trim() || "";
  if (!prompt) {
    setJobStatus("กรุณาระบุคำสั่งที่ต้องการให้ทำเบื้องหลัง");
    return;
  }
  startJobBtn.disabled = true;
  try {
    const res = await coreClient.createJob({ title: jobTitleEl?.value?.trim() || "", prompt });
    if (jobTitleEl) jobTitleEl.value = "";
    if (jobPromptEl) jobPromptEl.value = "";
    setJobStatus("ส่งงานเบื้องหลังแล้ว: " + (res?.job?.title || "") + " — ท่านสนทนาต่อได้ตามปกติ");
    await loadJobs();
  } catch (err) {
    setJobStatus(err?.message || "ส่งงานเบื้องหลังไม่สำเร็จ");
  } finally {
    startJobBtn.disabled = false;
  }
});
jobsBadgeEl?.addEventListener?.("click", () => openSettingsPanel("jobsPanel"));

// ---------- Connector Hub + Draft-and-Confirm (Phase 4) ----------
const connectorTypeEl = $("connectorType");
const connectorNameEl = $("connectorName");
const connectorSecretEl = $("connectorSecret");
const connectorRepoEl = $("connectorRepo");
const connectorTypeHintEl = $("connectorTypeHint");
const connectorEditHintEl = $("connectorEditHint");
const saveConnectorBtn = $("saveConnectorBtn");
const cancelConnectorEditBtn = $("cancelConnectorEditBtn");
const connectorStatusEl = $("connectorStatus");
const connectorListEl = $("connectorList");
const draftConnectorEl = $("draftConnector");
const draftActionEl = $("draftAction");
const draftTitleEl = $("draftTitle");
const draftRecipientEl = $("draftRecipient");
const draftBodyEl = $("draftBody");
const createDraftBtn = $("createDraftBtn");
const draftStatusEl = $("draftStatus");
const draftListEl = $("draftList");
const draftsBadgeEl = $("draftsBadge");
const draftsBadgeCountEl = $("draftsBadgeCount");

let userConnectors = [];
let connectorPresets = [];
let userDrafts = [];
let editingConnectorId = null;

const CONNECTOR_TYPE_TEXT = {
  github: "GitHub", slack_webhook: "Slack Webhook", discord_webhook: "Discord Webhook", webhook: "Webhook ทั่วไป",
};
const DRAFT_ACTION_TEXT = { message: "ส่งข้อความ", github_issue: "สร้าง Issue ใหม่", github_comment: "แสดงความเห็นใน Issue" };
const DRAFT_STATUS_TEXT = { pending: "รอการยืนยัน", sent: "ส่งแล้ว", discarded: "ยกเลิกแล้ว", error: "ส่งไม่สำเร็จ" };

function setConnectorStatus(text) {
  if (connectorStatusEl) connectorStatusEl.textContent = text;
}
function setDraftStatus(text) {
  if (draftStatusEl) draftStatusEl.textContent = text;
}

function syncConnectorFormType() {
  const type = connectorTypeEl?.value || "github";
  const preset = connectorPresets.find(p => p.type === type);
  if (connectorTypeHintEl) connectorTypeHintEl.textContent = preset?.description || "";
  if (connectorSecretEl) connectorSecretEl.placeholder = (preset?.secretLabel || "โทเคนหรือ Webhook URL") +
    (editingConnectorId ? " (เว้นว่างเพื่อคงค่าเดิม)" : " (ซ่อนและเข้ารหัส)");
  if (connectorRepoEl) connectorRepoEl.hidden = type !== "github";
}

function resetConnectorForm() {
  editingConnectorId = null;
  if (connectorTypeEl) { connectorTypeEl.value = "github"; connectorTypeEl.disabled = false; }
  if (connectorNameEl) connectorNameEl.value = "";
  if (connectorSecretEl) connectorSecretEl.value = "";
  if (connectorRepoEl) connectorRepoEl.value = "";
  if (connectorEditHintEl) connectorEditHintEl.hidden = true;
  if (saveConnectorBtn) saveConnectorBtn.textContent = "เพิ่มตัวเชื่อมต่อ";
  if (cancelConnectorEditBtn) cancelConnectorEditBtn.hidden = true;
  syncConnectorFormType();
}

function beginEditConnector(connector) {
  editingConnectorId = connector.id;
  if (connectorTypeEl) { connectorTypeEl.value = connector.type; connectorTypeEl.disabled = true; }
  if (connectorNameEl) connectorNameEl.value = connector.name;
  if (connectorSecretEl) connectorSecretEl.value = "";
  if (connectorRepoEl) connectorRepoEl.value = connector.config?.defaultRepo || "";
  if (connectorEditHintEl) connectorEditHintEl.hidden = false;
  if (saveConnectorBtn) saveConnectorBtn.textContent = "บันทึกการแก้ไข";
  if (cancelConnectorEditBtn) cancelConnectorEditBtn.hidden = false;
  syncConnectorFormType();
  connectorNameEl?.focus?.();
}

function renderConnectors() {
  if (connectorListEl && richDom()) {
    connectorListEl.replaceChildren();
    if (!userConnectors.length) {
      const empty = document.createElement("p");
      empty.className = "routine-hint";
      empty.textContent = "ยังไม่มีตัวเชื่อมต่อบริการ";
      connectorListEl.append(empty);
    }
    for (const connector of userConnectors) {
      const card = document.createElement("div");
      card.className = "routine-item";
      card.dataset.connectorId = connector.id;
      const head = document.createElement("div");
      head.className = "routine-head";
      const name = document.createElement("span");
      name.className = "routine-name";
      name.textContent = connector.name;
      const badges = document.createElement("div");
      badges.className = "routine-badges";
      const typeBadge = document.createElement("span");
      typeBadge.className = "connector-type-badge";
      typeBadge.textContent = CONNECTOR_TYPE_TEXT[connector.type] || connector.type;
      const stateBadge = document.createElement("span");
      stateBadge.className = "routine-badge " + (connector.enabled ? "on" : "paused");
      stateBadge.textContent = connector.enabled ? "เปิดใช้งาน" : "ปิดใช้งาน";
      badges.append(typeBadge, stateBadge);
      head.append(name, badges);
      const hint = document.createElement("div");
      hint.className = "vault-hint-code";
      hint.textContent = connector.hint + (connector.config?.defaultRepo ? " · " + connector.config.defaultRepo : "");
      const actions = document.createElement("div");
      actions.className = "routine-actions";
      const btnToggle = document.createElement("button");
      btnToggle.type = "button";
      btnToggle.className = "ghost";
      btnToggle.textContent = connector.enabled ? "ปิดใช้งาน" : "เปิดใช้งาน";
      btnToggle.onclick = async () => {
        btnToggle.disabled = true;
        try {
          await coreClient.updateConnector(connector.id, { enabled: !connector.enabled });
          setConnectorStatus(connector.enabled ? "ปิดใช้งานตัวเชื่อมต่อแล้ว" : "เปิดใช้งานตัวเชื่อมต่อแล้ว");
        } catch (err) {
          setConnectorStatus(err?.message || "อัปเดตตัวเชื่อมต่อไม่สำเร็จ");
        }
        await loadConnectors();
      };
      const btnEdit = document.createElement("button");
      btnEdit.type = "button";
      btnEdit.textContent = "แก้ไข";
      btnEdit.onclick = () => beginEditConnector(connector);
      const btnDelete = document.createElement("button");
      btnDelete.type = "button";
      btnDelete.className = "ghost";
      btnDelete.textContent = "ลบ";
      btnDelete.onclick = async () => {
        const ok = await confirmDialog({
          title: "ลบตัวเชื่อมต่อนี้?",
          text: "โทเคนที่เข้ารหัสไว้จะถูกลบ และฉบับร่างที่ยังรอการยืนยันของตัวเชื่อมต่อนี้จะถูกยกเลิก",
          icon: "warning", confirmText: "ลบ", danger: true,
        });
        if (!ok) return;
        try {
          await coreClient.deleteConnector(connector.id);
          if (editingConnectorId === connector.id) resetConnectorForm();
          setConnectorStatus("ลบตัวเชื่อมต่อเรียบร้อยแล้ว");
        } catch (err) {
          setConnectorStatus(err?.message || "ลบตัวเชื่อมต่อไม่สำเร็จ");
        }
        await loadConnectors();
        await loadDrafts();
      };
      actions.append(btnEdit, btnToggle, btnDelete);
      card.append(head, hint, actions);
      connectorListEl.append(card);
    }
  }
  renderDraftConnectorOptions();
}

function renderDraftConnectorOptions() {
  if (!draftConnectorEl || !richDom()) return;
  const previous = draftConnectorEl.value;
  draftConnectorEl.replaceChildren();
  const usable = userConnectors.filter(c => c.enabled);
  if (!usable.length) {
    const opt = document.createElement("option");
    opt.value = "";
    opt.textContent = "ยังไม่มีตัวเชื่อมต่อที่เปิดใช้งาน";
    draftConnectorEl.append(opt);
  }
  for (const c of usable) {
    const opt = document.createElement("option");
    opt.value = c.id;
    opt.textContent = c.name + " (" + (CONNECTOR_TYPE_TEXT[c.type] || c.type) + ")";
    draftConnectorEl.append(opt);
  }
  if (usable.some(c => c.id === previous)) draftConnectorEl.value = previous;
  syncDraftActionOptions();
}

function syncDraftActionOptions() {
  if (!draftActionEl || !richDom()) return;
  const connector = userConnectors.find(c => c.id === draftConnectorEl?.value);
  const previous = draftActionEl.value;
  const actions = connector?.type === "github" ? ["github_issue", "github_comment"] : ["message"];
  draftActionEl.replaceChildren();
  for (const a of actions) {
    const opt = document.createElement("option");
    opt.value = a;
    opt.textContent = DRAFT_ACTION_TEXT[a];
    draftActionEl.append(opt);
  }
  if (actions.includes(previous)) draftActionEl.value = previous;
  if (draftRecipientEl) {
    draftRecipientEl.placeholder = connector?.type === "github"
      ? "ปลายทาง เช่น octocat/hello-world หรือ octocat/hello-world#12 สำหรับความเห็น (เว้นว่างเพื่อใช้ Repository เริ่มต้น)"
      : "ผู้รับ/ปลายทาง เช่น ชื่อช่องหรือทีม (ไม่บังคับ)";
  }
}

function updateDraftsBadge() {
  const pending = userDrafts.filter(d => d.status === "pending").length;
  if (draftsBadgeCountEl) draftsBadgeCountEl.textContent = String(pending);
  if (draftsBadgeEl) draftsBadgeEl.hidden = pending === 0;
}

function renderDrafts() {
  updateDraftsBadge();
  if (!draftListEl || !richDom()) return;
  draftListEl.replaceChildren();
  if (!userDrafts.length) {
    const empty = document.createElement("p");
    empty.className = "routine-hint";
    empty.textContent = "ยังไม่มีฉบับร่าง";
    draftListEl.append(empty);
    return;
  }
  const field = (label, value) => {
    const p = document.createElement("div");
    p.className = "draft-field";
    const b = document.createElement("b");
    b.textContent = label + ": ";
    p.append(b, document.createTextNode(value));
    return p;
  };
  for (const draft of userDrafts) {
    const card = document.createElement("div");
    card.className = "draft-card " + draft.status;
    card.dataset.draftId = draft.id;
    card.dataset.draftStatus = draft.status;
    const head = document.createElement("div");
    head.className = "routine-head";
    const target = document.createElement("span");
    target.className = "draft-target";
    target.textContent = "ส่งไปยัง: " + draft.connectorName + " (" + (CONNECTOR_TYPE_TEXT[draft.connectorType] || draft.connectorType) + ")";
    const badge = document.createElement("span");
    badge.className = "routine-badge " + (draft.status === "sent" ? "on" : draft.status === "pending" ? "job-badge running" : draft.status === "error" ? "err" : "paused");
    badge.textContent = DRAFT_STATUS_TEXT[draft.status] || draft.status;
    head.append(target, badge);
    card.append(head, field("การกระทำ", DRAFT_ACTION_TEXT[draft.action] || draft.action));
    if (draft.recipient) card.append(field("ผู้รับ/ปลายทาง", draft.recipient));
    if (draft.title) card.append(field("หัวข้อ", draft.title));
    const body = document.createElement("div");
    body.className = "draft-body";
    body.textContent = draft.body;
    card.append(body);
    if (draft.status === "sent" && draft.resultText) {
      const r = document.createElement("div");
      r.className = "draft-result";
      r.textContent = draft.resultText;
      card.append(r);
    }
    if ((draft.status === "error" || draft.status === "discarded") && draft.errorText) {
      const e = document.createElement("div");
      e.className = "draft-error";
      e.textContent = draft.errorText;
      card.append(e);
    }
    if (draft.status === "pending" || draft.status === "error") {
      const actions = document.createElement("div");
      actions.className = "draft-actions";
      const btnSend = document.createElement("button");
      btnSend.type = "button";
      btnSend.className = "confirm-send";
      btnSend.textContent = draft.status === "error" ? "ลองส่งอีกครั้ง (ยืนยันส่งจริง)" : "ยืนยันส่งจริง";
      btnSend.onclick = async () => {
        const ok = await confirmWithContent({
          title: "ยืนยันส่งจริงหรือไม่?",
          text: "ส่งไปยัง " + draft.connectorName + (draft.recipient ? " · " + draft.recipient : "") + (draft.title ? " · หัวข้อ: " + draft.title : ""),
          content: draft.body,
          confirmText: "ยืนยันส่งจริง",
          icon: "warning",
        });
        if (!ok) return;
        btnSend.disabled = true;
        try {
          await coreClient.sendDraft(draft.id);
          setDraftStatus("ส่งเรียบร้อยแล้ว");
          showToast("ส่งเรียบร้อยแล้ว");
        } catch (err) {
          setDraftStatus(err?.message || "ส่งไม่สำเร็จ");
        }
        await loadDrafts();
      };
      const btnDiscard = document.createElement("button");
      btnDiscard.type = "button";
      btnDiscard.className = "ghost";
      btnDiscard.textContent = "ยกเลิกฉบับร่าง";
      btnDiscard.onclick = async () => {
        btnDiscard.disabled = true;
        try {
          await coreClient.discardDraft(draft.id);
          setDraftStatus("ยกเลิกฉบับร่างแล้ว ไม่มีสิ่งใดถูกส่งออกไป");
        } catch (err) {
          setDraftStatus(err?.message || "ยกเลิกฉบับร่างไม่สำเร็จ");
        }
        await loadDrafts();
      };
      actions.append(btnSend, btnDiscard);
      card.append(actions);
    }
    draftListEl.append(card);
  }
}

async function loadConnectors() {
  if (!coreSyncActive()) return;
  try {
    const data = await coreClient.listConnectors();
    userConnectors = Array.isArray(data?.connectors) ? data.connectors : [];
    if (Array.isArray(data?.presets)) connectorPresets = data.presets;
    syncConnectorFormType();
    renderConnectors();
  } catch (err) {
    setConnectorStatus(err?.message || "โหลดรายการตัวเชื่อมต่อไม่สำเร็จ");
  }
}

async function loadDrafts() {
  if (!coreSyncActive()) return;
  try {
    const data = await coreClient.listDrafts();
    userDrafts = Array.isArray(data?.drafts) ? data.drafts : [];
    renderDrafts();
  } catch (err) {
    setDraftStatus(err?.message || "โหลดรายการฉบับร่างไม่สำเร็จ");
  }
}

connectorTypeEl?.addEventListener?.("change", syncConnectorFormType);
draftConnectorEl?.addEventListener?.("change", syncDraftActionOptions);
cancelConnectorEditBtn?.addEventListener?.("click", () => {
  resetConnectorForm();
  setConnectorStatus("ยกเลิกการแก้ไขแล้ว");
});
saveConnectorBtn?.addEventListener?.("click", async () => {
  if (!coreSyncActive()) return;
  const type = connectorTypeEl?.value || "github";
  const name = connectorNameEl?.value?.trim() || "";
  const secret = connectorSecretEl?.value?.trim() || "";
  const config = type === "github" ? { defaultRepo: connectorRepoEl?.value?.trim() || "" } : {};
  saveConnectorBtn.disabled = true;
  try {
    if (editingConnectorId) {
      const patch = { name, config };
      if (secret) patch.secret = secret;
      await coreClient.updateConnector(editingConnectorId, patch);
      setConnectorStatus("บันทึกการแก้ไขตัวเชื่อมต่อเรียบร้อยแล้ว");
    } else {
      await coreClient.createConnector({ type, name, secret, config });
      setConnectorStatus("เพิ่มตัวเชื่อมต่อและเข้ารหัสคีย์เรียบร้อยแล้ว");
    }
    if (connectorSecretEl) connectorSecretEl.value = "";
    resetConnectorForm();
    await loadConnectors();
  } catch (err) {
    setConnectorStatus(err?.message || "บันทึกตัวเชื่อมต่อไม่สำเร็จ");
  } finally {
    saveConnectorBtn.disabled = false;
  }
});

createDraftBtn?.addEventListener?.("click", async () => {
  if (!coreSyncActive()) return;
  const connectorId = draftConnectorEl?.value || "";
  if (!connectorId) {
    setDraftStatus("กรุณาเพิ่มและเปิดใช้งานตัวเชื่อมต่อก่อน");
    return;
  }
  createDraftBtn.disabled = true;
  try {
    await coreClient.createDraft({
      connectorId,
      action: draftActionEl?.value || undefined,
      title: draftTitleEl?.value?.trim() || "",
      recipient: draftRecipientEl?.value?.trim() || "",
      body: draftBodyEl?.value?.trim() || "",
    });
    if (draftTitleEl) draftTitleEl.value = "";
    if (draftRecipientEl) draftRecipientEl.value = "";
    if (draftBodyEl) draftBodyEl.value = "";
    setDraftStatus("สร้างฉบับร่างแล้ว — ยังไม่ได้ส่ง กรุณาตรวจสอบและกดยืนยันส่งจริง");
    await loadDrafts();
  } catch (err) {
    setDraftStatus(err?.message || "สร้างฉบับร่างไม่สำเร็จ");
  } finally {
    createDraftBtn.disabled = false;
  }
});
draftsBadgeEl?.addEventListener?.("click", () => openSettingsPanel("draftsPanel"));
syncConnectorFormType();

// ---------- Mobile keyboard: keep header + composer inside the visible area ----------
// Android Chrome resizes the layout via interactive-widget=resizes-content.
// Fallback for browsers that only shrink visualViewport: size the shell to the
// visible viewport and undo any document scroll that would push the header away.
(() => {
  const vv = globalThis.visualViewport;
  const root = document.documentElement;
  if (!vv || !root?.style?.setProperty) return;
  const sync = () => {
    const h = Math.round(vv.height);
    if (h > 0) root.style.setProperty("--app-h", h + "px");
    if ((globalThis.scrollY || root.scrollTop || 0) !== 0 || (vv.offsetTop || 0) > 0)
      globalThis.scrollTo?.(0, 0);
    if (chatEl && chatEl.scrollHeight - chatEl.scrollTop - chatEl.clientHeight < 160)
      chatEl.scrollTop = chatEl.scrollHeight;
  };
  vv.addEventListener?.("resize", sync);
  vv.addEventListener?.("scroll", sync);
  globalThis.addEventListener?.("scroll", () => {
    if ((globalThis.scrollY || 0) !== 0) globalThis.scrollTo?.(0, 0);
  });
  inputEl?.addEventListener?.("focus", () => setTimeout(sync, 300));
  sync();
})();


// ---------- Per-User File Workspace UI ----------
let userFiles = [];
const filesListEl = $("filesList");
const filesStatusEl = $("filesStatus");
const refreshFilesBtn = $("refreshFilesBtn");

function setFilesStatus(text) {
  if (filesStatusEl) filesStatusEl.textContent = text || "";
}

function attachDownloadFilesToBubble(bubble, files) {
  if (!bubble || !Array.isArray(files) || !files.length) return;
  if (typeof document === "undefined" || typeof document.createElement !== "function") return;
  const existing = bubble.querySelector?.(".msg-download-files");
  if (existing) existing.remove();
  const wrap = document.createElement("div");
  wrap.className = "msg-download-files";
  for (const file of files) {
    if (!file || !file.id) continue;
    const chip = document.createElement("div");
    chip.className = "msg-download-chip";
    const icon = document.createElement("span");
    icon.textContent = "📄";
    icon.setAttribute("aria-hidden", "true");
    const nameEl = document.createElement("span");
    nameEl.className = "chip-fname";
    nameEl.textContent = file.name || "file";
    nameEl.title = file.name || "";
    const sizeEl = document.createElement("span");
    sizeEl.className = "chip-fsize";
    const ttlTxt = file.expires_at ? formatRemainingTtl(file.expires_at) : "หมดอายุใน 1 ชม.";
    sizeEl.textContent = formatFileSize(file.size_bytes) + (ttlTxt ? " · " + ttlTxt : "");
    const safeUrl = (u, id) => {
      const s = String(u || "");
      if (s.startsWith("/api/files/") || /^https:\/\//i.test(s)) return s;
      return "/api/files/" + encodeURIComponent(id || "") + "/download";
    };
    const link = document.createElement("a");
    link.href = safeUrl(file.download_url, file.id);
    link.setAttribute("download", file.name || "");
    link.textContent = "ดาวน์โหลด";
    chip.append(icon, nameEl, sizeEl, link);
    wrap.append(chip);
  }
  if (wrap.childNodes.length) bubble.append(wrap);
}

function renderFiles() {
  if (!filesListEl) return;
  filesListEl.replaceChildren();
  if (!userFiles.length) {
    const empty = document.createElement("p");
    empty.textContent = "ยังไม่มีไฟล์ที่บันทึกไว้";
    filesListEl.append(empty);
    return;
  }
  for (const file of userFiles) {
    const row = document.createElement("div");
    row.className = "file-item";
    const meta = document.createElement("div");
    meta.className = "file-item-meta";
    const nameEl = document.createElement("div");
    nameEl.className = "file-item-name";
    nameEl.textContent = file.name;
    const subEl = document.createElement("div");
    subEl.className = "file-item-sub";
    const fileTtl = file.expires_at ? formatRemainingTtl(file.expires_at) : "หมดอายุใน 1 ชม.";
    subEl.textContent = formatFileSize(file.size_bytes) + (fileTtl ? " · " + fileTtl : "") + (file.updated_at ? " · " + formatNotifBangkokTime(file.updated_at) : "");
    meta.append(nameEl, subEl);
    const actions = document.createElement("div");
    actions.className = "file-item-actions";
    const dl = document.createElement("a");
    dl.className = "file-dl-link";
    const rawDl = String(file.download_url || "");
    dl.href = (rawDl.startsWith("/api/files/") || /^https:\/\//i.test(rawDl))
      ? rawDl
      : ("/api/files/" + encodeURIComponent(file.id || "") + "/download");
    dl.setAttribute("download", file.name || "");
    dl.textContent = "ดาวน์โหลด";
    const del = document.createElement("button");
    del.type = "button";
    del.className = "ghost";
    del.textContent = "ลบ";
    del.onclick = async () => {
      const ok = await confirmDialog({
        title: "ลบไฟล์นี้หรือไม่?",
        text: file.name,
        icon: "warning",
        confirmText: "ลบไฟล์",
        danger: true,
      });
      if (!ok) return;
      del.disabled = true;
      try {
        await coreClient.deleteFile(file.id);
        setFilesStatus("ลบไฟล์เรียบร้อยแล้ว");
        await loadFiles();
      } catch (err) {
        setFilesStatus(err?.message || "ลบไฟล์ไม่สำเร็จ");
      } finally {
        del.disabled = false;
      }
    };
    actions.append(dl, del);
    row.append(meta, actions);
    filesListEl.append(row);
  }
}

async function loadFiles() {
  if (!coreSyncActive()) return;
  try {
    const data = await coreClient.listFiles();
    userFiles = Array.isArray(data?.files) ? data.files : [];
    renderFiles();
  } catch (err) {
    setFilesStatus(err?.message || "โหลดรายการไฟล์ไม่สำเร็จ");
  }
}

refreshFilesBtn?.addEventListener?.("click", () => {
  setFilesStatus("");
  loadFiles().catch(() => {});
});

// ---------- Per-User Hosted Web Artifacts UI ----------
let userArtifacts = [];
const artifactsListEl = $("artifactsList");
const artifactsStatusEl = $("artifactsStatus");
const refreshArtifactsBtn = $("refreshArtifactsBtn");

function setArtifactsStatus(text) {
  if (artifactsStatusEl) artifactsStatusEl.textContent = text || "";
}

function safeArtifactUrl(raw) {
  const s = String(raw || "").trim();
  return /^https:\/\//i.test(s) ? s : "";
}

function attachArtifactsToBubble(bubble, artifacts) {
  if (!bubble || !Array.isArray(artifacts) || !artifacts.length) return;
  if (typeof document === "undefined" || typeof document.createElement !== "function") return;
  const existing = bubble.querySelector?.(".msg-artifacts");
  if (existing) existing.remove();
  const wrap = document.createElement("div");
  wrap.className = "msg-download-files msg-artifacts";
  for (const item of artifacts) {
    if (!item || !item.id) continue;
    const href = safeArtifactUrl(item.url);
    const chip = document.createElement("div");
    chip.className = "msg-download-chip";
    const icon = document.createElement("span");
    icon.textContent = "🌐";
    icon.setAttribute("aria-hidden", "true");
    const titleEl = document.createElement("span");
    titleEl.className = "chip-fname";
    titleEl.textContent = item.title || "ตัวอย่างเว็บ";
    titleEl.title = item.title || "";
    const ttlEl = document.createElement("span");
    ttlEl.className = "chip-fsize";
    const rem = item.expires_at ? formatRemainingTtl(item.expires_at) : "อายุ 3 วัน";
    ttlEl.textContent = rem || "อายุ 3 วัน";
    chip.append(icon, titleEl, ttlEl);
    if (href) {
      const link = document.createElement("a");
      link.href = href;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.textContent = "เปิดดูตัวอย่าง";
      chip.append(link);
    }
    wrap.append(chip);
  }
  if (wrap.childNodes.length) bubble.append(wrap);
}

function renderArtifacts() {
  if (!artifactsListEl) return;
  artifactsListEl.replaceChildren();
  if (!userArtifacts.length) {
    const empty = document.createElement("p");
    empty.textContent = "ยังไม่มีตัวอย่างเว็บที่เผยแพร่ไว้";
    artifactsListEl.append(empty);
    return;
  }
  for (const item of userArtifacts) {
    const row = document.createElement("div");
    row.className = "file-item";
    const meta = document.createElement("div");
    meta.className = "file-item-meta";
    const nameEl = document.createElement("div");
    nameEl.className = "file-item-name";
    nameEl.textContent = item.title || "ตัวอย่างเว็บ";
    const subEl = document.createElement("div");
    subEl.className = "file-item-sub";
    const rem = item.expires_at ? formatRemainingTtl(item.expires_at) : "อายุ 3 วัน";
    subEl.textContent = formatFileSize(item.size_bytes) + (rem ? " · " + rem : "") + (item.created_at ? " · " + formatNotifBangkokTime(item.created_at) : "");
    meta.append(nameEl, subEl);
    const actions = document.createElement("div");
    actions.className = "file-item-actions";
    const href = safeArtifactUrl(item.url);
    if (href) {
      const openLink = document.createElement("a");
      openLink.className = "file-dl-link";
      openLink.href = href;
      openLink.target = "_blank";
      openLink.rel = "noopener noreferrer";
      openLink.textContent = "เปิดดู";
      actions.append(openLink);
    }
    const del = document.createElement("button");
    del.type = "button";
    del.className = "ghost";
    del.textContent = "ลบ";
    del.onclick = async () => {
      const ok = await confirmDialog({
        title: "ลบตัวอย่างเว็บนี้หรือไม่?",
        text: item.title || item.id,
        icon: "warning",
        confirmText: "ลบตัวอย่างเว็บ",
        danger: true,
      });
      if (!ok) return;
      del.disabled = true;
      try {
        await coreClient.deleteArtifact(item.id);
        setArtifactsStatus("ลบตัวอย่างเว็บเรียบร้อยแล้ว");
        await loadArtifacts();
      } catch (err) {
        setArtifactsStatus(err?.message || "ลบตัวอย่างเว็บไม่สำเร็จ");
      } finally {
        del.disabled = false;
      }
    };
    actions.append(del);
    row.append(meta, actions);
    artifactsListEl.append(row);
  }
}

async function loadArtifacts() {
  if (!coreSyncActive()) return;
  try {
    const data = await coreClient.listArtifacts();
    userArtifacts = Array.isArray(data?.artifacts) ? data.artifacts : [];
    renderArtifacts();
  } catch (err) {
    setArtifactsStatus(err?.message || "โหลดรายการตัวอย่างเว็บไม่สำเร็จ");
  }
}

refreshArtifactsBtn?.addEventListener?.("click", () => {
  setArtifactsStatus("");
  loadArtifacts().catch(() => {});
});

// ---------- Notification Center (In-App + Browser Notifications + SSE) ----------
const BROWSER_NOTIF_KEY = "sydear:browserNotif";
let userNotifications = [];
let unreadNotifCount = 0;
let notifEventSource = null;
let notifPollTimer = null;
let notifInitialized = false;
const seenNotifIds = new Set();

const notifBtnEl = $("notifBtn");
const notifBadgeEl = $("notifBadge");
const notifPanelEl = $("notifPanel");
const notifListEl = $("notifList");
const notifMarkAllEl = $("notifMarkAll");
const notifCloseEl = $("notifClose");
const notifBrowserStatusEl = $("notifBrowserStatus");
const notifBrowserBtnEl = $("notifBrowserBtn");
const settingsBrowserNotifStatusEl = $("settingsBrowserNotifStatus");
const settingsBrowserNotifBtnEl = $("settingsBrowserNotifBtn");

function formatNotifBangkokTime(ts) {
  if (!ts) return "";
  try {
    return new Intl.DateTimeFormat("th-TH", {
      timeZone: "Asia/Bangkok",
      dateStyle: "short",
      timeStyle: "short",
    }).format(new Date(Number(ts))) + " น.";
  } catch {
    return "";
  }
}

function browserNotifSupported() {
  return typeof globalThis.Notification === "function";
}

function isBrowserNotifEnabled() {
  if (!browserNotifSupported()) return false;
  if (globalThis.Notification.permission !== "granted") return false;
  return localStorage.getItem(BROWSER_NOTIF_KEY) !== "0";
}

function syncBrowserNotifUi() {
  const supported = browserNotifSupported();
  const perm = supported ? globalThis.Notification.permission : "unsupported";
  let statusText = "ปิดอยู่";
  let btnText = "เปิดแจ้งเตือนเบราว์เซอร์";
  let disabled = false;
  if (!supported || perm === "denied") {
    statusText = "เบราว์เซอร์ไม่รองรับหรือถูกบล็อก";
    btnText = "ไม่สามารถเปิดได้";
    disabled = true;
  } else if (isBrowserNotifEnabled()) {
    statusText = "เปิดใช้งานแล้ว";
    btnText = "ปิดแจ้งเตือนเบราว์เซอร์";
  }
  if (notifBrowserStatusEl) notifBrowserStatusEl.textContent = "แจ้งเตือนเบราว์เซอร์: " + statusText;
  if (notifBrowserBtnEl) { notifBrowserBtnEl.textContent = btnText; notifBrowserBtnEl.disabled = disabled; }
  if (settingsBrowserNotifStatusEl) settingsBrowserNotifStatusEl.textContent = statusText;
  if (settingsBrowserNotifBtnEl) { settingsBrowserNotifBtnEl.textContent = btnText; settingsBrowserNotifBtnEl.disabled = disabled; }
}

async function toggleBrowserNotifications() {
  if (!browserNotifSupported()) {
    syncBrowserNotifUi();
    return;
  }
  if (isBrowserNotifEnabled()) {
    localStorage.setItem(BROWSER_NOTIF_KEY, "0");
    syncBrowserNotifUi();
    showToast("ปิดการแจ้งเตือนเบราว์เซอร์แล้ว");
    return;
  }
  if (globalThis.Notification.permission === "granted") {
    localStorage.setItem(BROWSER_NOTIF_KEY, "1");
    syncBrowserNotifUi();
    showToast("เปิดการแจ้งเตือนเบราว์เซอร์แล้ว");
    return;
  }
  try {
    const res = await globalThis.Notification.requestPermission();
    if (res === "granted") {
      localStorage.setItem(BROWSER_NOTIF_KEY, "1");
      showToast("เปิดการแจ้งเตือนเบราว์เซอร์แล้ว");
    } else {
      localStorage.setItem(BROWSER_NOTIF_KEY, "0");
    }
  } catch { /* ignore */ }
  syncBrowserNotifUi();
}

function fireBrowserNotification(notif) {
  if (!notif || !isBrowserNotifEnabled()) return;
  try {
    new globalThis.Notification(notif.title || "SYDEAR Agent", {
      body: notif.body || "",
      tag: notif.id || undefined,
    });
  } catch { /* ignore unsupported environments */ }
}

function updateNotifBadge() {
  if (!notifBadgeEl) return;
  if (unreadNotifCount > 0) {
    notifBadgeEl.textContent = unreadNotifCount > 99 ? "99+" : String(unreadNotifCount);
    notifBadgeEl.hidden = false;
  } else {
    notifBadgeEl.textContent = "0";
    notifBadgeEl.hidden = true;
  }
}

function renderNotifications() {
  updateNotifBadge();
  syncBrowserNotifUi();
  if (!notifListEl) return;
  notifListEl.replaceChildren();
  if (!userNotifications.length) {
    const empty = document.createElement("div");
    empty.className = "notif-empty";
    empty.textContent = "ยังไม่มีการแจ้งเตือน";
    notifListEl.append(empty);
    return;
  }
  for (const n of userNotifications) {
    const item = document.createElement("div");
    item.className = "notif-item" + (n.read_at ? "" : " unread");
    const dot = document.createElement("span");
    dot.className = "notif-dot";
    const body = document.createElement("div");
    body.className = "notif-body";
    const title = document.createElement("div");
    title.className = "notif-title";
    title.textContent = n.title || "การแจ้งเตือน";
    body.append(title);
    if (n.body) {
      const prev = document.createElement("div");
      prev.className = "notif-preview";
      prev.textContent = n.body;
      body.append(prev);
    }
    const time = document.createElement("div");
    time.className = "notif-time";
    time.textContent = formatNotifBangkokTime(n.created_at);
    body.append(time);
    const del = document.createElement("button");
    del.type = "button";
    del.className = "notif-del";
    del.textContent = "ลบ";
    del.setAttribute("aria-label", "ลบการแจ้งเตือน");
    del.onclick = async e => {
      e.stopPropagation();
      try {
        const res = await coreClient.deleteNotification(n.id);
        userNotifications = userNotifications.filter(x => x.id !== n.id);
        if (typeof res?.unread_count === "number") unreadNotifCount = res.unread_count;
        renderNotifications();
      } catch { /* ignore */ }
    };
    item.onclick = async () => {
      if (n.read_at) return;
      try {
        const res = await coreClient.markNotificationsRead({ id: n.id });
        n.read_at = Date.now();
        if (typeof res?.unread_count === "number") unreadNotifCount = res.unread_count;
        renderNotifications();
      } catch { /* ignore */ }
    };
    item.append(dot, body, del);
    notifListEl.append(item);
  }
}

async function loadNotifications({ notifyNew = false } = {}) {
  if (!coreSyncActive()) return;
  try {
    const data = await coreClient.listNotifications({ limit: 50 });
    const list = Array.isArray(data?.notifications) ? data.notifications : [];
    const fresh = [];
    for (const n of list) {
      if (!seenNotifIds.has(n.id)) {
        seenNotifIds.add(n.id);
        if (notifyNew && !n.read_at) fresh.push(n);
      }
    }
    userNotifications = list;
    unreadNotifCount = Number(data?.unread_count || 0);
    renderNotifications();
    for (const n of fresh) fireBrowserNotification(n);
  } catch { /* ignore transient poll failure */ }
}

function handleIncomingNotification(notif) {
  if (!notif || !notif.id) return;
  const isNew = !seenNotifIds.has(notif.id);
  seenNotifIds.add(notif.id);
  userNotifications = [notif, ...userNotifications.filter(x => x.id !== notif.id)].slice(0, 50);
  if (isNew && !notif.read_at) {
    unreadNotifCount += 1;
    fireBrowserNotification(notif);
  }
  renderNotifications();
}

function startNotificationPolling() {
  if (notifPollTimer) return;
  notifPollTimer = setInterval(() => {
    if (coreSyncActive()) loadNotifications({ notifyNew: true }).catch(() => {});
  }, 45_000);
}

function connectNotificationStream() {
  if (!coreSyncActive() || typeof globalThis.EventSource !== "function") {
    startNotificationPolling();
    return;
  }
  if (notifEventSource) return;
  try {
    const es = new globalThis.EventSource("/api/notifications/stream");
    notifEventSource = es;
    es.addEventListener("ready", ev => {
      try {
        const d = JSON.parse(ev.data || "{}");
        if (typeof d.unread_count === "number") {
          unreadNotifCount = d.unread_count;
          updateNotifBadge();
        }
      } catch { /* ignore */ }
    });
    es.addEventListener("notification", ev => {
      try {
        const notif = JSON.parse(ev.data || "{}");
        handleIncomingNotification(notif);
      } catch { /* ignore */ }
    });
    es.onerror = () => {
      startNotificationPolling();
    };
  } catch {
    startNotificationPolling();
  }
}

function initNotifications() {
  if (notifInitialized || !coreSyncActive()) return;
  notifInitialized = true;
  syncBrowserNotifUi();
  loadNotifications({ notifyNew: false }).catch(() => {});
  connectNotificationStream();
}

function setNotifPanelOpen(open) {
  if (!notifPanelEl) return;
  notifPanelEl.hidden = !open;
  notifBtnEl?.setAttribute?.("aria-expanded", String(Boolean(open)));
  if (open && coreSyncActive()) loadNotifications({ notifyNew: false }).catch(() => {});
}

notifBtnEl?.addEventListener?.("click", e => {
  e.stopPropagation();
  setNotifPanelOpen(Boolean(notifPanelEl?.hidden));
});
notifCloseEl?.addEventListener?.("click", () => setNotifPanelOpen(false));
notifMarkAllEl?.addEventListener?.("click", async () => {
  if (!coreSyncActive()) return;
  try {
    const res = await coreClient.markNotificationsRead({ all: true });
    const nowTs = Date.now();
    for (const n of userNotifications) if (!n.read_at) n.read_at = nowTs;
    unreadNotifCount = Number(res?.unread_count || 0);
    renderNotifications();
  } catch { /* ignore */ }
});
notifBrowserBtnEl?.addEventListener?.("click", () => toggleBrowserNotifications());
settingsBrowserNotifBtnEl?.addEventListener?.("click", () => toggleBrowserNotifications());
document?.addEventListener?.("click", e => {
  if (!notifPanelEl || notifPanelEl.hidden) return;
  if (notifPanelEl.contains?.(e.target) || notifBtnEl?.contains?.(e.target)) return;
  setNotifPanelOpen(false);
});
syncBrowserNotifUi();

// Auto-update: reload once when the server reports a newer build (never mid-stream or mid-draft).
const UPDATE_MIN_GAP_MS = 15_000;
const UPDATE_POLL_MS = 60_000;
let lastUpdateCheck = 0;
async function checkForUpdate({ force = false } = {}) {
  if (!coreMode || !initialBuild) return false;
  const now = Date.now();
  if (!force && now - lastUpdateCheck < UPDATE_MIN_GAP_MS) return false;
  lastUpdateCheck = now;
  try {
    const res = await fetch("/api/version", { cache: "no-store", credentials: "same-origin" });
    if (!res.ok) return false;
    const { version } = await res.json();
    if (!version || version === initialBuild) return false;
    if (current) return false; // streaming: retry on the next visibility change / poll
    if (inputEl?.value?.trim()) return false; // keep the user's unsent draft
    try {
      if (sessionStorage.getItem(UPDATE_RELOAD_KEY) === version) return false; // at most once per version
      sessionStorage.setItem(UPDATE_RELOAD_KEY, version);
    } catch { /* sessionStorage unavailable: still reload once per page load */ }
    location.reload();
    return true;
  } catch { return false; }
}
globalThis.__sydearCheckForUpdate = checkForUpdate;
if (coreMode) {
  globalThis.addEventListener?.("pageshow", async e => {
    if (!e.persisted) return;
    // Restored from bfcache: the page may be an old build or have stale data.
    if (await checkForUpdate({ force: true })) return;
    if (coreSyncActive() && !current) restoreActiveSession().catch(() => {});
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") checkForUpdate();
  });
  setInterval(() => {
    if (document.visibilityState === "visible") checkForUpdate({ force: true });
  }, UPDATE_POLL_MS);
}

if (globalThis.document?.body?.dataset) globalThis.document.body.dataset.appReady = "1";
