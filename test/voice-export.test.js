import test from "node:test";
import assert from "node:assert/strict";
import {
  STOP_SPEAK_LABEL, SPEAK_LABEL, VOICE_MESSAGES, createVoiceController, detectSpeechLang,
  splitForSpeech, stripMarkdownForSpeech,
} from "../src/voice.js";
import { filterSessions, formatSessionMarkdown, safeExportFilename } from "../src/chat-export.js";

// ---------- voice helpers ----------

test("stripMarkdownForSpeech removes code, markup and raw URLs but keeps the words", () => {
  const md = [
    "# หัวข้อใหญ่", "",
    "นี่คือ **ตัวหนา** และ *ตัวเอียง* กับ ~~ขีดฆ่า~~ และ `โค้ดในบรรทัด` จบ",
    "", "```js", "const secret = 1;", "console.log(secret);", "```", "",
    "- รายการหนึ่ง", "- รายการสอง", "1. ข้อแรก", "2) ข้อสอง", "",
    "> คำพูดอ้างอิง", "", "อ่านต่อที่ [เอกสารทางการ](https://example.com/docs?a=1) หรือ https://raw.example.org/path/to/page เลย",
    "![โลโก้](https://img.example.com/a.png)", "", "| ชื่อ | ราคา |", "|---|---|", "| ก | 10 |", "", "---", "จบแล้ว<br>ขอบคุณ",
  ].join("\n");
  const out = stripMarkdownForSpeech(md);
  for (const bad of ["**", "~~", "`", "#", "http", "example.com", "const secret", "console.log", "](", "|", "---", "<br>", "&gt;"]) {
    assert.ok(!out.includes(bad), "still contains " + bad + " in: " + out);
  }
  for (const word of ["หัวข้อใหญ่", "ตัวหนา", "ตัวเอียง", "ขีดฆ่า", "โค้ดในบรรทัด", "รายการหนึ่ง", "ข้อแรก", "คำพูดอ้างอิง",
    "เอกสารทางการ", "โลโก้", "ชื่อ", "ราคา", "จบแล้ว", "ขอบคุณ"]) assert.ok(out.includes(word), word + " missing in: " + out);
  assert.equal(stripMarkdownForSpeech("**Hello** _world_ snake_case_name"), "Hello world snake_case_name");
  assert.equal(stripMarkdownForSpeech(null), "");
  assert.equal(stripMarkdownForSpeech("```\ncode only\n```"), "");
  assert.equal(stripMarkdownForSpeech("สวัสดี\n\n\n\nครับ"), "สวัสดี\nครับ");
});

test("detectSpeechLang picks Thai when any Thai character exists", () => {
  assert.equal(detectSpeechLang("สวัสดี"), "th-TH");
  assert.equal(detectSpeechLang("Hello สวัสดี"), "th-TH");
  assert.equal(detectSpeechLang("Hello world"), "en-US");
  assert.equal(detectSpeechLang(""), "en-US");
  assert.equal(detectSpeechLang(undefined), "en-US");
});

test("splitForSpeech keeps every chunk short without losing words", () => {
  const text = Array.from({ length: 80 }, (_, i) => "คำที่" + i).join(" ") + ". " + "x".repeat(500);
  const chunks = splitForSpeech(text, 100);
  assert.ok(chunks.length > 4);
  assert.ok(chunks.every(c => c.length <= 100), "max " + Math.max(...chunks.map(c => c.length)));
  assert.equal(chunks.join("").replace(/\s/g, ""), text.replace(/\s/g, ""));
});

// ---------- controller ----------

class FakeRecognition {
  static instances = [];
  constructor() { FakeRecognition.instances.push(this); this.started = 0; this.stopped = 0; }
  start() { this.started++; }
  stop() { this.stopped++; this.onend?.(); }
}

function fakeWindow({ recognition = FakeRecognition, key = "SpeechRecognition", voices = [], tts = true } = {}) {
  const spoken = [];
  const synth = {
    cancelled: 0, spoken,
    speak(u) { spoken.push(u); },
    cancel() { this.cancelled++; },
    getVoices() { return voices; },
  };
  class Utterance { constructor(text) { this.text = text; } }
  return {
    ...(recognition ? { [key]: recognition } : {}),
    ...(tts ? { speechSynthesis: synth, SpeechSynthesisUtterance: Utterance } : {}),
    synth,
  };
}

const makeButton = () => {
  const classes = new Set(), attrs = {};
  return { textContent: SPEAK_LABEL, attrs, classes,
    setAttribute(k, v) { attrs[k] = v; }, classList: { add: c => classes.add(c), remove: c => classes.delete(c) } };
};

test("voice controller: unsupported browsers get clean formal Thai errors", () => {
  const errors = [];
  const controller = createVoiceController({ windowObj: {}, onError: m => errors.push(m) });
  assert.equal(controller.recognitionSupported, false);
  assert.equal(controller.speechSupported, false);
  assert.equal(controller.toggleListening(), false);
  assert.equal(controller.speak("สวัสดี", makeButton()), false);
  assert.deepEqual(errors, [VOICE_MESSAGES.unsupportedInput, VOICE_MESSAGES.unsupportedSpeech]);
  assert.match(VOICE_MESSAGES.unsupportedInput, /ไม่รองรับ/);
  const none = createVoiceController({ windowObj: undefined, onError: () => {} });
  assert.equal(none.recognitionSupported, false);
});

test("voice controller: recognition is th-TH, interim, non-continuous and toggles start/stop", () => {
  FakeRecognition.instances.length = 0;
  const states = [], transcripts = [], errors = [];
  const controller = createVoiceController({
    windowObj: fakeWindow(), onStateChange: s => states.push(s), onTranscript: (t, o) => transcripts.push([t, o.final]), onError: m => errors.push(m),
  });
  assert.equal(controller.recognitionSupported, true);
  assert.equal(controller.toggleListening(), true);
  const rec = FakeRecognition.instances[0];
  assert.equal(rec.lang, "th-TH");
  assert.equal(rec.interimResults, true);
  assert.equal(rec.continuous, false);
  assert.equal(rec.started, 1);
  assert.equal(controller.isListening(), true);
  rec.onresult({ results: [Object.assign([{ transcript: "สวัสดี" }], { isFinal: false })] });
  rec.onresult({ results: [Object.assign([{ transcript: "สวัสดี " }], { isFinal: true }), Object.assign([{ transcript: "ครับ" }], { isFinal: true })] });
  assert.deepEqual(transcripts, [["สวัสดี", false], ["สวัสดี ครับ", true]]);
  assert.equal(controller.toggleListening(), false);
  assert.equal(rec.stopped, 1);
  assert.equal(controller.isListening(), false);
  assert.deepEqual(states, [{ listening: true, speaking: false }, { listening: false, speaking: false }]);
  assert.deepEqual(errors, []);
  // a second toggle makes a fresh recognition session
  controller.toggleListening();
  assert.equal(FakeRecognition.instances.length, 2);
});

test("voice controller: webkit prefix works and recognition errors map to formal Thai messages", () => {
  FakeRecognition.instances.length = 0;
  const errors = [];
  const controller = createVoiceController({ windowObj: fakeWindow({ key: "webkitSpeechRecognition" }), onError: m => errors.push(m) });
  const cases = [["not-allowed", VOICE_MESSAGES.denied], ["service-not-allowed", VOICE_MESSAGES.denied],
    ["no-speech", VOICE_MESSAGES.noSpeech], ["audio-capture", VOICE_MESSAGES.noMic], ["network", VOICE_MESSAGES.network],
    ["weird", VOICE_MESSAGES.generic]];
  for (const [code, message] of cases) {
    controller.startListening();
    const rec = FakeRecognition.instances.at(-1);
    rec.onerror({ error: code });
    assert.equal(controller.isListening(), false, code);
    assert.equal(errors.at(-1), message, code);
  }
  controller.startListening();
  FakeRecognition.instances.at(-1).onerror({ error: "aborted" });
  assert.equal(errors.length, cases.length, "aborted is silent");
  assert.match(VOICE_MESSAGES.denied, /ไมโครโฟน/);
  assert.ok(Object.values(VOICE_MESSAGES).every(m => /[\u0E00-\u0E7F]/.test(m)));
  // start() throwing (e.g. already started) is reported, not thrown
  class Throwing { start() { throw new Error("InvalidStateError"); } }
  const bad = createVoiceController({ windowObj: fakeWindow({ recognition: Throwing }), onError: m => errors.push(m) });
  assert.equal(bad.startListening(), false);
  assert.equal(errors.at(-1), VOICE_MESSAGES.generic);
  assert.equal(bad.isListening(), false);
});

test("voice controller: read-aloud speaks cleaned text, toggles the button and stops", () => {
  const win = fakeWindow({ voices: [{ lang: "en-US", name: "e" }, { lang: "th-TH", name: "t" }] });
  const states = [];
  const controller = createVoiceController({ windowObj: win, onStateChange: s => states.push(s), onError: () => {} });
  const button = makeButton();
  assert.equal(controller.speak("# สวัสดี\n**ครับ** [ลิงก์](https://x.example.com) https://raw.example.com", button), true);
  assert.deepEqual(win.synth.spoken.map(u => u.text), ["สวัสดี", "ครับ ลิงก์"], "one utterance per short line");
  assert.equal(win.synth.spoken[0].lang, "th-TH");
  assert.equal(win.synth.spoken[0].voice.name, "t");
  assert.equal(button.textContent, STOP_SPEAK_LABEL);
  assert.equal(button.attrs["aria-pressed"], "true");
  assert.ok(button.classes.has("speaking"));
  assert.equal(controller.isSpeaking(), true);
  // second press on the same button stops
  assert.equal(controller.speak("สวัสดี", button), false);
  assert.equal(win.synth.cancelled >= 1, true);
  assert.equal(win.synth.spoken.length, 2, "no new speech was queued by the stopping press");
  assert.equal(button.textContent, SPEAK_LABEL);
  assert.equal(button.attrs["aria-pressed"], "false");
  assert.ok(!button.classes.has("speaking"));
  assert.equal(controller.isSpeaking(), false);
  // finishing naturally resets the button
  controller.speak("Hello there", button);
  assert.equal(win.synth.spoken.at(-1).lang, "en-US");
  win.synth.spoken.at(-1).onend();
  assert.equal(button.textContent, SPEAK_LABEL);
  assert.equal(controller.isSpeaking(), false);
  assert.deepEqual(states.at(-1), { listening: false, speaking: false });
});

test("voice controller: switching messages resets the previous button; code-only text is not spoken", () => {
  const win = fakeWindow();
  const controller = createVoiceController({ windowObj: win, onError: () => {} });
  const first = makeButton(), second = makeButton();
  controller.speak("ข้อความแรก", first);
  controller.speak("ข้อความที่สอง", second);
  assert.equal(first.textContent, SPEAK_LABEL);
  assert.equal(second.textContent, STOP_SPEAK_LABEL);
  // a stale end event of the first utterance must not reset the second button
  win.synth.spoken[0].onend();
  assert.equal(second.textContent, STOP_SPEAK_LABEL);
  controller.stopSpeaking();
  assert.equal(second.textContent, SPEAK_LABEL);
  const before = win.synth.spoken.length;
  assert.equal(controller.speak("```\nonly code\n```", makeButton()), false);
  assert.equal(win.synth.spoken.length, before);
  // errors during speech reset state and report once
  const errors = [];
  const c2 = createVoiceController({ windowObj: win, onError: m => errors.push(m) });
  const b = makeButton();
  c2.speak("ทดสอบ", b);
  win.synth.spoken.at(-1).onerror({ error: "synthesis-failed" });
  assert.deepEqual(errors, [VOICE_MESSAGES.speakFailed]);
  assert.equal(b.textContent, SPEAK_LABEL);
  // starting to listen stops any reading aloud
  const c3 = createVoiceController({ windowObj: fakeWindow(), onError: () => {} });
  const b3 = makeButton();
  c3.speak("อ่านอยู่", b3);
  c3.startListening();
  assert.equal(c3.isSpeaking(), false);
  assert.equal(b3.textContent, SPEAK_LABEL);
});

// ---------- chat export ----------

const IMG = "data:image/png;base64,iVBORw0KGgo=";
const sessions = [
  { id: "s1", title: "แผนทริปเชียงใหม่", messages: [
    { role: "user", content: "อยากไปเที่ยวเชียงใหม่ 3 วัน" },
    { role: "assistant", content: "ได้เลย นี่คือแผน: วันแรกไปดอยสุเทพ" },
    { role: "tool", tool_call_id: "x", content: "SECRET-TOOL-OUTPUT เชียงใหม่" },
  ] },
  { id: "s2", title: "Budget", messages: [
    { role: "user", content: [{ type: "text", text: "Please review the BUDGET sheet" }, { type: "image_url", image_url: { url: IMG } }] },
    { role: "assistant", content: "Budget looks fine; budget total is 10." },
  ] },
  { id: "s3", title: "คุยเล่น", messages: [{ role: "user", content: "สวัสดี" }] },
];

test("filterSessions searches titles and message bodies, case-insensitively, incl. multimodal arrays", () => {
  const all = filterSessions(sessions, "  ");
  assert.equal(all.length, 3);
  assert.deepEqual(all.map(a => [a.snippet, a.matchCount]), [["", 0], ["", 0], ["", 0]]);

  const thai = filterSessions(sessions, "เชียงใหม่");
  assert.deepEqual(thai.map(h => h.session.id), ["s1"]);
  assert.equal(thai[0].matchCount, 2, "title + user message; tool output is not searched");
  assert.match(thai[0].snippet, /เชียงใหม่/);
  assert.ok(!thai[0].snippet.includes("SECRET-TOOL-OUTPUT"));

  const budget = filterSessions(sessions, "bUdGeT");
  assert.deepEqual(budget.map(h => h.session.id), ["s2"]);
  assert.equal(budget[0].matchCount, 4, "title once, multimodal text part once, assistant twice");
  assert.match(budget[0].snippet, /BUDGET sheet/);

  assert.deepEqual(filterSessions(sessions, "ดอยสุเทพ").map(h => h.session.id), ["s1"]);
  assert.deepEqual(filterSessions(sessions, "iVBORw0KGgo"), [], "image data is never searched");
  assert.deepEqual(filterSessions(sessions, "ไม่มีคำนี้"), []);
  assert.deepEqual(filterSessions(null, "x"), []);
  const long = [{ id: "L", title: "t", messages: [{ role: "assistant", content: "ก".repeat(200) + "เป้าหมาย" + "ข".repeat(200) }] }];
  const snippet = filterSessions(long, "เป้าหมาย")[0].snippet;
  assert.ok(snippet.startsWith("…") && snippet.endsWith("…") && snippet.length < 100, snippet);
});

test("formatSessionMarkdown writes title, Bangkok time, user/agent sections and attachment notes", () => {
  const md = formatSessionMarkdown(sessions[1], { agentName: "แพนด้า", exportedAt: new Date("2026-12-22T23:30:00Z") });
  assert.match(md, /^# Budget\n/);
  assert.match(md, /ส่งออกเมื่อ: 2026-12-23 06:30 \(Asia\/Bangkok, UTC\+7\)/);
  assert.match(md, /## ผู้ใช้\n\nPlease review the BUDGET sheet\n\n> แนบรูปภาพ 1 รูป/);
  assert.match(md, /## แพนด้า\n\nBudget looks fine/);
  assert.ok(!md.includes("base64") && !md.includes(IMG));
  assert.ok(md.endsWith("\n"));

  const withTool = formatSessionMarkdown(sessions[0], { exportedAt: new Date("2026-01-01T00:00:00Z") });
  assert.match(withTool, /## SYDEAR Agent/);
  assert.ok(!withTool.includes("SECRET-TOOL-OUTPUT"));
  assert.match(withTool, /จำนวนข้อความ: 2/);
  assert.match(withTool, /2026-01-01 07:00 \(Asia\/Bangkok/);
  const empty = formatSessionMarkdown({ title: "   ", messages: [] });
  assert.match(empty, /^# แชทใหม่/);
  assert.match(empty, /ยังไม่มีข้อความ/);
  assert.match(formatSessionMarkdown({ title: "x", messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: IMG } }] }] }), /> แนบรูปภาพ 1 รูป/);
});

test("safeExportFilename keeps Thai, removes unsafe characters and always ends in .md", () => {
  assert.equal(safeExportFilename("แผนทริปเชียงใหม่"), "แผนทริปเชียงใหม่.md");
  assert.equal(safeExportFilename('a/b\\c:d*e?f"g<h>i|j'), "a-b-c-d-e-f-g-h-i-j.md");
  assert.equal(safeExportFilename("../../etc/passwd"), "etc-passwd.md");
  assert.equal(safeExportFilename("   "), "sydear-chat.md");
  assert.equal(safeExportFilename(""), "sydear-chat.md");
  assert.equal(safeExportFilename(undefined), "sydear-chat.md");
  assert.equal(safeExportFilename("CON"), "sydear-chat.md");
  assert.equal(safeExportFilename("...."), "sydear-chat.md");
  assert.equal(safeExportFilename("line1\nline2\t3"), "line1-line2-3.md");
  const long = safeExportFilename("ก".repeat(300));
  assert.equal(Array.from(long).length, 80 + 3);
  assert.ok(long.endsWith(".md"));
});
