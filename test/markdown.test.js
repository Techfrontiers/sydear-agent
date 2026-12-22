import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { renderMarkdownHtml, escapeHtml } from "../src/markdown.js";

const BT = String.fromCharCode(96);

test("markdown renders bold, lists, inline code and https links", () => {
  const html = renderMarkdownHtml("ตอนนี้เวลา **22:17 น.** ใช้ " + BT + "local_clock" + BT +
    "\n- a\n- b\n\n1. one\n2. two\n\n[เว็บ](https://sydear.space)");
  assert.match(html, /<strong>22:17 น\.<\/strong>/);
  assert.match(html, /<code>local_clock<\/code>/);
  assert.match(html, /<ul><li>a<\/li><li>b<\/li><\/ul>/);
  assert.match(html, /<ol><li>one<\/li><li>two<\/li><\/ol>/);
  assert.match(html, /<a href="https:\/\/sydear\.space" target="_blank" rel="noopener noreferrer">เว็บ<\/a>/);
});

test("markdown escapes raw HTML and rejects unsafe link schemes", () => {
  const html = renderMarkdownHtml('<img src=x onerror=alert(1)> <script>alert(1)<\/script> [x](javascript:alert(1)) **<b>y</b>**');
  assert.ok(!/<(img|script|b)>/.test(html), html);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.ok(!html.includes("<a "), html);
  assert.equal(escapeHtml("&<>\"'"), "&amp;&lt;&gt;&quot;&#39;");
});

test("markdown fenced code keeps content literal", () => {
  const fence = BT + BT + BT;
  const html = renderMarkdownHtml(fence + "js\nconst a = \"<x>\";\n**not bold**\n" + fence);
  assert.match(html, /<pre class="code-block" data-lang="js">/);
  assert.match(html, /&lt;x&gt;/);
  assert.match(html, /\*\*not bold\*\*/);
});

test("web shell ships the polished mobile layout", () => {
  const html = readFileSync("index.html", "utf8");
  for (const id of ["model", "toggleSettings", "reset", "memberBadge", "chat", "composer", "input",
    "send", "stop", "memoryIndicator", "settings", "loginLink", "starters", "closeSettings"])
    assert.match(html, new RegExp('id="' + id + '"'), id);
  assert.match(html, /safe-area-inset-bottom/);
  assert.match(html, /placeholder="พิมพ์ข้อความสั่งงาน\.\.\."/);
  assert.match(html, /src="src\/app\.js"><\/script>/);
});
