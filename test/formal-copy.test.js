import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const html = readFileSync("index.html", "utf8");

function anchorsTo(url) {
  const out = [];
  const re = /<a\b([^>]*)>/g;
  let m;
  while ((m = re.exec(html))) {
    const attrs = m[1];
    const href = /href="([^"]*)"/.exec(attrs)?.[1];
    if (href === url) out.push(attrs);
  }
  return out;
}

test("official signup/setup links are present and open safely in a new tab", () => {
  for (const url of [
    "https://dashboard.instabox.sh/signup",
    "https://sydear.space/console/",
    "https://t.me/BotFather",
  ]) {
    const found = anchorsTo(url);
    assert.ok(found.length >= 1, "missing link to " + url);
    for (const attrs of found) {
      assert.match(attrs, /target="_blank"/, url + " target");
      assert.match(attrs, /rel="noopener noreferrer"/, url + " rel");
      assert.match(attrs, /class="[^"]*ext-link/, url + " styled");
    }
  }
  // SYDEAR Console is linked from both the login screen and the Gateway settings card.
  assert.ok(anchorsTo("https://sydear.space/console/").length >= 2);
});

test("login button keeps same-tab navigation so return_to brings the user back", () => {
  const cta = /<a class="login-cta" id="loginLink"[^>]*>/.exec(html)?.[0] || "";
  assert.ok(cta);
  assert.doesNotMatch(cta, /target="_blank"/);
});

test("user-facing UI copy is formal and free of developer jargon", () => {
  for (const bad of ["docs/instabox-setup-th.md", "repo", "เช็ก", "หน่อย", "คีย์เดิม", "โหมด Core", "ไฟล์ .env", "free tier"])
    assert.ok(!html.includes(bad), "index.html still contains: " + bad);
  for (const good of ["ตรวจสอบสถานะ", "ทางเลือกเสริม สำหรับให้ผู้ช่วย AI ใช้งานเครื่องทำงานเสมือน", "พักการทำงาน"])
    assert.ok(html.includes(good), "index.html missing: " + good);
  const app = readFileSync("src/app.js", "utf8");
  for (const bad of ["คีย์เดิม", "ต้นทุนเครื่อง", "CORS", "Telegram/self-host"])
    assert.ok(!app.includes(bad), "src/app.js still contains: " + bad);
  assert.ok(app.includes("คีย์ที่บันทึกไว้ "));
});
