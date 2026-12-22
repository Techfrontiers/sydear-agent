// Voice input (speech recognition) and read-aloud (speech synthesis) helpers.
// Browser-safe and testable: the window object is injected.

export const SPEAK_LABEL = "ฟังคำตอบ";
export const STOP_SPEAK_LABEL = "หยุดอ่าน";

export const VOICE_MESSAGES = {
  unsupportedInput: "เบราว์เซอร์นี้ไม่รองรับการพิมพ์ด้วยเสียง กรุณาใช้ Google Chrome หรือ Microsoft Edge รุ่นล่าสุด",
  unsupportedSpeech: "เบราว์เซอร์นี้ไม่รองรับการอ่านออกเสียง กรุณาใช้ Google Chrome, Microsoft Edge หรือ Safari รุ่นล่าสุด",
  denied: "ไม่สามารถใช้ไมโครโฟนได้ กรุณาอนุญาตการเข้าถึงไมโครโฟนในการตั้งค่าของเบราว์เซอร์",
  noSpeech: "ไม่ได้ยินเสียงพูด กรุณาลองพูดอีกครั้ง",
  noMic: "ไม่พบไมโครโฟน กรุณาตรวจสอบการเชื่อมต่ออุปกรณ์",
  network: "การรู้จำเสียงขัดข้องเนื่องจากปัญหาเครือข่าย กรุณาลองใหม่อีกครั้ง",
  generic: "ไม่สามารถรับเสียงได้ กรุณาลองใหม่อีกครั้ง",
  speakFailed: "ไม่สามารถอ่านออกเสียงได้ กรุณาลองใหม่อีกครั้ง",
};

/** Plain, speakable text: no code blocks, markdown marks or raw URLs. */
export function stripMarkdownForSpeech(text) {
  let s = String(text ?? "").replace(/\r\n?/g, "\n");
  s = s.replace(/(^|\n)[ \t]*(\`{3,}|~{3,})[^\n]*\n[\s\S]*?(\n[ \t]*\2[\`~]*[ \t]*(?=\n|$)|$)/g, "\n"); // fenced code
  s = s.replace(/<!--[\s\S]*?-->/g, " ").replace(/<[^>\n]+>/g, " ");              // html tags
  s = s.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1");                                  // images -> alt
  s = s.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");                                   // [text](url) -> text
  s = s.replace(/\[([^\]]+)\]\[[^\]]*\]/g, "$1");                                  // reference links
  s = s.replace(/^\s*\[[^\]]+\]:\s*\S+.*$/gm, "");                                 // link definitions
  s = s.replace(/\b(?:https?:\/\/|www\.)[^\s)<>\]]+/gi, " ");                      // bare URLs
  s = s.replace(/\`([^\`\n]*)\`/g, "$1");                                          // inline code
  s = s.replace(/^\s{0,3}#{1,6}\s+/gm, "");                                        // headings
  s = s.replace(/^\s{0,3}>\s?/gm, "");                                             // quotes
  s = s.replace(/^\s*([-*_])(\s*\1){2,}\s*$/gm, "");                               // rules
  s = s.replace(/^\s*[-*+]\s+/gm, "").replace(/^\s*\d+[.)]\s+/gm, "");             // list markers
  s = s.replace(/^\s*\|?[\s:|-]{3,}\|?\s*$/gm, "");                                // table separators
  s = s.replace(/\|/g, " ");                                                       // table pipes
  s = s.replace(/\*\*(.+?)\*\*/g, "$1").replace(/(^|[\s(])__(.+?)__(?=$|[\s).,!?:;])/g, "$1$2");
  s = s.replace(/\*(?=\S)(.+?)(?<=\S)\*/g, "$1").replace(/(^|[\s(])_(?=\S)(.+?)(?<=\S)_(?=$|[\s).,!?:;])/g, "$1$2");
  s = s.replace(/~~(.+?)~~/g, "$1");
  s = s.replace(/[*~\`#>]+/g, " ");                                               // leftovers
  s = s.replace(/[ \t]+/g, " ").replace(/ ?\n ?/g, "\n").replace(/\n{2,}/g, "\n").trim();
  return s;
}

/** "th-TH" when the text contains Thai characters, otherwise "en-US". */
export function detectSpeechLang(text) {
  return /[\u0E00-\u0E7F]/.test(String(text ?? "")) ? "th-TH" : "en-US";
}

// Chrome stops long utterances after ~15 s, so speak in short chunks.
export function splitForSpeech(text, maxChars = 180) {
  const chunks = [];
  for (const para of String(text).split("\n")) {
    let rest = para.trim();
    while (rest) {
      if (rest.length <= maxChars) { chunks.push(rest); break; }
      const window = rest.slice(0, maxChars);
      let cut = Math.max(window.lastIndexOf(". "), window.lastIndexOf("! "), window.lastIndexOf("? "),
        window.lastIndexOf("。"), window.lastIndexOf("; "));
      if (cut < maxChars * 0.4) cut = window.lastIndexOf(" ");
      if (cut < maxChars * 0.4) cut = maxChars - 1;
      chunks.push(rest.slice(0, cut + 1).trim());
      rest = rest.slice(cut + 1).trim();
    }
  }
  return chunks.filter(Boolean);
}

function recognitionError(code) {
  switch (code) {
    case "not-allowed": case "service-not-allowed": return VOICE_MESSAGES.denied;
    case "no-speech": return VOICE_MESSAGES.noSpeech;
    case "audio-capture": return VOICE_MESSAGES.noMic;
    case "network": return VOICE_MESSAGES.network;
    case "aborted": return "";
    default: return VOICE_MESSAGES.generic;
  }
}

export function createVoiceController({
  windowObj = typeof window === "undefined" ? undefined : window,
  onTranscript = () => {}, onStateChange = () => {}, onError = () => {}, lang = "th-TH",
} = {}) {
  const Recognition = windowObj?.SpeechRecognition || windowObj?.webkitSpeechRecognition || null;
  const synth = windowObj?.speechSynthesis || null;
  const Utterance = windowObj?.SpeechSynthesisUtterance || null;
  const canSpeak = Boolean(synth && Utterance);

  let recognition = null;
  let listening = false;
  let speakingButton = null;
  let speaking = false;
  let utterances = []; // strong refs: Chrome may garbage-collect active utterances
  let speakToken = 0;

  const emit = () => onStateChange({ listening, speaking });

  function setListening(value) {
    if (listening === value) return;
    listening = value;
    emit();
  }

  function resetButton() {
    const btn = speakingButton;
    speakingButton = null;
    if (!btn) return;
    btn.textContent = SPEAK_LABEL;
    btn.setAttribute?.("aria-label", SPEAK_LABEL);
    btn.setAttribute?.("aria-pressed", "false");
    btn.classList?.remove?.("speaking");
  }

  function finishSpeaking(token) {
    if (token !== speakToken) return;
    utterances = [];
    resetButton();
    if (speaking) { speaking = false; emit(); }
  }

  function startListening() {
    if (!Recognition) { onError(VOICE_MESSAGES.unsupportedInput); return false; }
    if (listening) return true;
    stopSpeaking();
    let rec;
    try {
      rec = new Recognition();
      rec.lang = lang;
      rec.interimResults = true;
      rec.continuous = false;
      rec.maxAlternatives = 1;
      rec.onresult = event => {
        let text = "", final = false;
        for (let i = 0; i < (event.results?.length || 0); i++) {
          const result = event.results[i];
          text += result?.[0]?.transcript || "";
          if (result?.isFinal) final = true;
        }
        const finalAll = Array.from({ length: event.results?.length || 0 }, (_, i) => event.results[i]).every(r => r?.isFinal);
        onTranscript(text.trim(), { final: final && finalAll });
      };
      rec.onerror = event => {
        const message = recognitionError(event?.error);
        if (message) onError(message);
        if (recognition === rec) { recognition = null; setListening(false); }
      };
      rec.onend = () => {
        if (recognition === rec) { recognition = null; setListening(false); }
      };
      recognition = rec;
      rec.start();
      setListening(true);
      return true;
    } catch {
      recognition = null;
      setListening(false);
      onError(VOICE_MESSAGES.generic);
      return false;
    }
  }

  function stopListening() {
    const rec = recognition;
    recognition = null;
    if (rec) { try { rec.stop(); } catch { /* already stopped */ } }
    setListening(false);
  }

  function toggleListening() {
    if (listening) { stopListening(); return false; }
    return startListening();
  }

  function stopSpeaking() {
    if (!speaking && !speakingButton) return;
    speakToken++;
    try { synth?.cancel?.(); } catch { /* ignore */ }
    utterances = [];
    resetButton();
    if (speaking) { speaking = false; emit(); }
  }

  /** Toggle: speaks the text (button becomes "หยุดอ่าน"), or stops when already reading it. */
  function speak(text, buttonEl = null) {
    if (!canSpeak) { onError(VOICE_MESSAGES.unsupportedSpeech); return false; }
    if (speaking && (buttonEl ? buttonEl === speakingButton : true)) { stopSpeaking(); return false; }
    stopSpeaking();
    const plain = stripMarkdownForSpeech(text);
    if (!plain) return false;
    const speechLang = detectSpeechLang(plain);
    const token = ++speakToken;
    const chunks = splitForSpeech(plain);
    let voice = null;
    try {
      const voices = synth.getVoices?.() || [];
      voice = voices.find(v => v.lang === speechLang) ||
        voices.find(v => String(v.lang || "").toLowerCase().startsWith(speechLang.slice(0, 2))) || null;
    } catch { /* no voices yet */ }
    utterances = chunks.map((chunk, i) => {
      const u = new Utterance(chunk);
      u.lang = speechLang;
      if (voice) u.voice = voice;
      u.onend = () => { if (i === chunks.length - 1) finishSpeaking(token); };
      u.onerror = event => {
        if (token !== speakToken) return;
        if (event?.error && event.error !== "canceled" && event.error !== "interrupted") onError(VOICE_MESSAGES.speakFailed);
        finishSpeaking(token);
      };
      return u;
    });
    speaking = true;
    speakingButton = buttonEl;
    if (buttonEl) {
      buttonEl.textContent = STOP_SPEAK_LABEL;
      buttonEl.setAttribute?.("aria-label", STOP_SPEAK_LABEL);
      buttonEl.setAttribute?.("aria-pressed", "true");
      buttonEl.classList?.add?.("speaking");
    }
    emit();
    try { for (const u of utterances) synth.speak(u); }
    catch { finishSpeaking(token); onError(VOICE_MESSAGES.speakFailed); return false; }
    return true;
  }

  return {
    recognitionSupported: Boolean(Recognition),
    speechSupported: canSpeak,
    startListening, stopListening, toggleListening,
    speak, stopSpeaking,
    isListening: () => listening,
    isSpeaking: () => speaking,
  };
}
