// Safe, zero-dependency Markdown renderer for assistant messages.
// Security model: the source is HTML-escaped FIRST, then formatting is applied
// to the escaped text, and the result is parsed into DOM nodes (never assigned
// through innerHTML). Links are limited to http(s) URLs.

const ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export function escapeHtml(text) {
  return String(text ?? "").replace(/[&<>"']/g, ch => ESCAPES[ch]);
}

const FENCE = /^\s{0,3}(```|~~~)\s*([\w+#.-]*)\s*$/;
const FENCE_CLOSE = /^\s{0,3}(```|~~~)\s*$/;
const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const HR = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
const QUOTE = /^\s{0,3}&gt;\s?(.*)$/;
const UL = /^(\s*)[-*+]\s+(.*)$/;
const OL = /^(\s*)(\d{1,9})[.)]\s+(.*)$/;

function isBlockStart(line) {
  return FENCE.test(line) || HEADING.test(line) || HR.test(line) || QUOTE.test(line) ||
    UL.test(line) || OL.test(line);
}

// Inline formatting on already-escaped text.
export function renderInline(escaped) {
  const codes = [];
  let s = escaped.replace(/(``?)([^`]|[^`]*?[^`])\1(?!`)/g, (_, __, code) => {
    codes.push(code.replace(/^ (.*) $/, "$1"));
    return "\u0000C" + (codes.length - 1) + "\u0000";
  });
  const links = [];
  const stashLink = (label, url) => {
    links.push({ label, url });
    return "\u0000L" + (links.length - 1) + "\u0000";
  };
  s = s.replace(/\[([^\]\n]+)\]\(\s*(https?:\/\/[^\s)]+)\s*\)/gi, (_, label, url) => stashLink(label, url));
  s = s.replace(/(^|[\s(])(https?:\/\/[^\s<\u0000]+[^\s<\u0000.,;:!?)])/gi,
    (_, pre, url) => pre + stashLink(url, url));
  s = s.replace(/\*\*(?=\S)([\s\S]+?\S|\S)\*\*/g, "<strong>$1</strong>");
  s = s.replace(/__(?=\S)([\s\S]+?\S|\S)__/g, "<strong>$1</strong>");
  s = s.replace(/(^|[^*\w])\*(?=[^\s*])([\s\S]+?[^\s*]|[^\s*])\*(?!\*)/g, "$1<em>$2</em>");
  s = s.replace(/(^|[^_\w])_(?=[^\s_])([\s\S]+?[^\s_]|[^\s_])_(?![\w_])/g, "$1<em>$2</em>");
  s = s.replace(/~~(?=\S)([\s\S]+?\S|\S)~~/g, "<del>$1</del>");
  s = s.replace(/\u0000L(\d+)\u0000/g, (_, i) => {
    const { label, url } = links[Number(i)];
    const safeUrl = url.replace(/"/g, "%22");
    const text = label.replace(/\u0000C(\d+)\u0000/g, (_m, j) => "<code>" + codes[Number(j)] + "</code>");
    return '<a href="' + safeUrl + '" target="_blank" rel="noopener noreferrer">' + text + "</a>";
  });
  s = s.replace(/\u0000C(\d+)\u0000/g, (_, i) => "<code>" + codes[Number(i)] + "</code>");
  return s;
}

function renderList(lines, start) {
  const first = lines[start];
  const ordered = OL.test(first) && !UL.test(first);
  const baseIndent = (ordered ? OL.exec(first)[1] : UL.exec(first)[1]).length;
  const items = [];
  let i = start;
  while (i < lines.length) {
    const line = lines[i];
    const m = ordered ? OL.exec(line) : UL.exec(line);
    const other = ordered ? UL.exec(line) : OL.exec(line);
    if (m && m[1].length <= baseIndent + 1) {
      items.push({ text: ordered ? m[3] : m[2], children: [] });
      i++;
      continue;
    }
    if (other && other[1].length <= baseIndent + 1) break;
    const last = items.at(-1);
    if (last && (m || other) && (m || other)[1].length > baseIndent + 1) {
      const nested = renderList(lines, i);
      last.children.push(nested.html);
      i = nested.next;
      continue;
    }
    if (last && line.trim() && /^\s{2,}/.test(line) && !isBlockStart(line.trim())) {
      last.text += "\n" + line.trim();
      i++;
      continue;
    }
    if (!line.trim() && i + 1 < lines.length) {
      const nxt = lines[i + 1];
      const nm = ordered ? OL.exec(nxt) : UL.exec(nxt);
      if (nm && nm[1].length <= baseIndent + 1) { i++; continue; }
    }
    break;
  }
  const startAttr = ordered && OL.exec(first)[2] !== "1" ? ' start="' + Number(OL.exec(first)[2]) + '"' : "";
  const html = "<" + (ordered ? "ol" : "ul") + startAttr + ">" + items.map(item =>
    "<li>" + renderInline(item.text).replace(/\n/g, "<br>") + item.children.join("") + "</li>").join("") +
    "</" + (ordered ? "ol" : "ul") + ">";
  return { html, next: i };
}

// Returns safe HTML (all text escaped) for a Markdown source string.
export function renderMarkdownHtml(source) {
  const raw = String(source ?? "").replace(/\r\n?/g, "\n");
  const lines = escapeHtml(raw).split("\n");
  // Fence markers are not escaped, so detection works on escaped lines.
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    const fence = FENCE.exec(line);
    if (fence) {
      const body = [];
      i++;
      while (i < lines.length && !FENCE_CLOSE.test(lines[i])) body.push(lines[i++]);
      if (i < lines.length) i++;
      const lang = fence[2] ? fence[2].replace(/[^\w+#.-]/g, "") : "";
      out.push('<pre class="code-block"' + (lang ? ' data-lang="' + lang + '"' : "") +
        '><code' + (lang ? ' class="language-' + lang + '"' : "") + ">" + body.join("\n") + "</code></pre>");
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      const level = Math.min(heading[1].length + 1, 6); // # -> h2 to keep page hierarchy
      out.push("<h" + level + ">" + renderInline(heading[2]) + "</h" + level + ">");
      i++;
      continue;
    }
    if (HR.test(line)) { out.push("<hr>"); i++; continue; }
    if (QUOTE.test(line)) {
      const body = [];
      while (i < lines.length && QUOTE.test(lines[i])) body.push(QUOTE.exec(lines[i++])[1]);
      out.push("<blockquote>" + renderMarkdownHtml(unescapeBasic(body.join("\n"))) + "</blockquote>");
      continue;
    }
    if (UL.test(line) || OL.test(line)) {
      const list = renderList(lines, i);
      out.push(list.html);
      i = list.next;
      continue;
    }
    const para = [];
    while (i < lines.length && lines[i].trim() && !(para.length && isBlockStart(lines[i]))) para.push(lines[i++].trim());
    out.push("<p>" + para.map(renderInline).join("<br>") + "</p>");
  }
  return out.join("");
}

function unescapeBasic(text) {
  return text.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

// Minimal HTML tokenizer for the small tag set produced above.
const TOKEN = /<\/?([a-z0-9]+)((?:\s+[a-z-]+(?:="[^"]*")?)*)\s*>/gi;
const ATTR = /([a-z-]+)(?:="([^"]*)")?/gi;

function decodeEntities(text) {
  return text.replace(/&(amp|lt|gt|quot|#39);/g, (_, e) =>
    ({ amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" })[e]);
}

const ALLOWED = new Set(["p", "br", "strong", "em", "del", "code", "pre", "a", "ul", "ol", "li",
  "blockquote", "hr", "h2", "h3", "h4", "h5", "h6"]);

function hrefOf(el) {
  return el.getAttribute ? el.getAttribute("href") : el.href;
}

export function htmlToDom(html, doc = document) {
  const root = doc.createDocumentFragment();
  const stack = [root];
  let pos = 0;
  const top = () => stack[stack.length - 1];
  const text = chunk => { if (chunk) top().append(doc.createTextNode(decodeEntities(chunk))); };
  for (const m of html.matchAll(TOKEN)) {
    text(html.slice(pos, m.index));
    pos = m.index + m[0].length;
    const tag = m[1].toLowerCase();
    if (!ALLOWED.has(tag)) { text(m[0]); continue; }
    if (m[0][1] === "/") {
      for (let k = stack.length - 1; k > 0; k--) {
        if (stack[k].__tag === tag) { stack.length = k; break; }
      }
      continue;
    }
    const el = doc.createElement(tag);
    el.__tag = tag;
    for (const a of (m[2] || "").matchAll(ATTR)) {
      const name = a[1].toLowerCase();
      const value = decodeEntities(a[2] ?? "");
      if (tag === "a" && name === "href") {
        if (/^https?:\/\/[^\s"'<>]+$/i.test(value)) el.setAttribute("href", value);
      } else if (name === "target" || name === "rel" || name === "class" || name === "start" ||
        (name === "data-lang" && tag === "pre")) {
        el.setAttribute(name, value);
      }
    }
    if (tag === "a") {
      if (!hrefOf(el)) { // unsafe or missing URL: render the label as plain text
        const span = doc.createElement("span");
        span.__tag = "a";
        top().append(span);
        stack.push(span);
        continue;
      }
      el.setAttribute("target", "_blank");
      el.setAttribute("rel", "noopener noreferrer");
    }
    top().append(el);
    if (tag !== "br" && tag !== "hr") stack.push(el);
  }
  text(html.slice(pos));
  return root;
}

function copyText(text) {
  if (globalThis.navigator?.clipboard?.writeText) return navigator.clipboard.writeText(text);
  return Promise.reject(new Error("clipboard unavailable"));
}

function copyButton(label, getText) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "copy-btn";
  btn.textContent = label;
  btn.setAttribute?.("aria-label", label);
  btn.onclick = async (e) => {
    e?.stopPropagation?.();
    try {
      await copyText(getText());
      btn.textContent = "คัดลอกแล้ว";
    } catch { btn.textContent = "คัดลอกไม่ได้"; }
    setTimeout(() => { btn.textContent = label; }, 1600);
  };
  return btn;
}

// Render Markdown into a container element and decorate code blocks with
// a language tag and a copy button. Returns false when DOM APIs are missing.
export function renderMarkdownInto(container, source) {
  if (typeof document.createDocumentFragment !== "function" ||
      typeof container.replaceChildren !== "function") {
    container.textContent = String(source ?? "");
    return false;
  }
  container.replaceChildren(htmlToDom(renderMarkdownHtml(source)));
  for (const pre of container.querySelectorAll?.("pre.code-block") || []) {
    const bar = document.createElement("div");
    bar.className = "code-head";
    const lang = document.createElement("span");
    lang.className = "code-lang";
    lang.textContent = pre.getAttribute?.("data-lang") || "code";
    const code = pre.querySelector?.("code");
    bar.append(lang, copyButton("คัดลอก", () => code?.textContent ?? pre.textContent ?? ""));
    pre.prepend?.(bar);
  }
  return true;
}

export { copyButton };
