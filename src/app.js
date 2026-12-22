// SYDEAR Agent — web UI + agent loop (v0.1: streaming chat).
// Tool loop, skills UI and MCP server management plug in here next;
// the registry/client/loader already exist in tools.js, mcp.js, skills.js.
import { MODELS, streamChat } from "./gateway.js";
import { ToolRegistry } from "./tools.js";
import { loadBundledSkills, skillsSystemPrompt } from "./skills.js";

const $ = (id) => document.getElementById(id);
const chatEl = $("chat"), inputEl = $("input"), sendBtn = $("send");
const modelEl = $("model"), keyEl = $("apiKey"), keyStateEl = $("keyState");

const KEY_STORAGE = "sydear-agent.gateway-key";
const MODEL_STORAGE = "sydear-agent.model";
const MAX_TOOL_ROUNDS = 8; // กันวงวนเครื่องมือเผาเครดิตเงียบๆ

const registry = new ToolRegistry();
let skills = [];
const history = []; // {role, content} — ไม่รวม system prompt

for (const model of MODELS) {
  const opt = document.createElement("option");
  opt.value = opt.textContent = model;
  modelEl.append(opt);
}
modelEl.value = localStorage.getItem(MODEL_STORAGE) || MODELS[0];
modelEl.addEventListener("change", () => localStorage.setItem(MODEL_STORAGE, modelEl.value));

keyEl.value = localStorage.getItem(KEY_STORAGE) || "";
renderKeyState();
$("toggleSettings").addEventListener("click", () => $("settings").classList.toggle("open"));
$("saveKey").addEventListener("click", () => {
  const key = keyEl.value.trim();
  if (key) localStorage.setItem(KEY_STORAGE, key);
  else localStorage.removeItem(KEY_STORAGE);
  renderKeyState();
});
function renderKeyState() {
  keyStateEl.textContent = localStorage.getItem(KEY_STORAGE)
    ? "บันทึกคีย์แล้ว (เก็บในเบราว์เซอร์นี้เท่านั้น)"
    : "ยังไม่มีคีย์ ใส่คีย์ก่อนเริ่มคุย";
}

loadBundledSkills().then((loaded) => { skills = loaded; });

function addMessage(role, text = "") {
  $("empty")?.remove();
  const el = document.createElement("div");
  el.className = `msg ${role}`;
  el.textContent = text;
  chatEl.append(el);
  chatEl.scrollTop = chatEl.scrollHeight;
  return el;
}

async function runAgent(userText) {
  const apiKey = localStorage.getItem(KEY_STORAGE);
  if (!apiKey) {
    $("settings").classList.add("open");
    addMessage("error", "ใส่ SYDEAR Gateway API key ในตั้งค่าก่อนนะ แล้วค่อยส่งอีกครั้ง");
    return;
  }
  history.push({ role: "user", content: userText });
  addMessage("user", userText);

  const system = {
    role: "system",
    content:
      "คุณคือ SYDEAR Agent ผู้ช่วย AI ส่วนตัว ตอบภาษาเดียวกับผู้ใช้ ตรงประเด็น เป็นกันเอง" +
      skillsSystemPrompt(skills),
  };

  sendBtn.disabled = true;
  try {
    for (let round = 0; round <= MAX_TOOL_ROUNDS; round++) {
      const bubble = addMessage("assistant");
      const { content, toolCalls, usage } = await streamChat({
        apiKey,
        model: modelEl.value,
        messages: [system, ...history],
        tools: registry.schemas(),
        onDelta: (chunk) => {
          bubble.textContent += chunk;
          chatEl.scrollTop = chatEl.scrollHeight;
        },
      });
      if (usage) {
        const meta = document.createElement("span");
        meta.className = "meta";
        meta.textContent = `${modelEl.value} · โทเคนเข้า ${usage.prompt_tokens ?? "-"} · ออก ${usage.completion_tokens ?? "-"}`;
        bubble.append(meta);
      }
      history.push({ role: "assistant", content });
      if (!toolCalls.length) break;
      // โมเดลขอเรียกเครื่องมือ: รันแล้วส่งผลกลับเข้าวงจร
      for (const call of toolCalls) {
        addMessage("assistant", `กำลังใช้เครื่องมือ ${call.name}…`);
        const result = await registry.call(call.name, call.arguments);
        history.push({ role: "tool", tool_call_id: call.id, content: result });
      }
    }
  } catch (err) {
    addMessage("error", err?.message ?? "เกิดข้อผิดพลาด ลองใหม่อีกครั้ง");
  } finally {
    sendBtn.disabled = false;
    inputEl.focus();
  }
}

$("composer").addEventListener("submit", (e) => {
  e.preventDefault();
  const text = inputEl.value.trim();
  if (!text) return;
  inputEl.value = "";
  runAgent(text);
});
inputEl.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    $("composer").requestSubmit();
  }
});
