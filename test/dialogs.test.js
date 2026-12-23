import test from "node:test";
import assert from "node:assert/strict";
import {
  ALLOW_ALWAYS_KEY, addAllowAlways, approvalCopy, approvalScope, approveTool, confirmDialog,
  isAllowedAlways, readAllowAlways, resetAllowAlways,
} from "../src/dialogs.js";

function memoryStorage() {
  const map = new Map();
  return {
    getItem: k => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: k => map.delete(k),
  };
}

function fakeSwal(answer) {
  const calls = [];
  return { calls, fire: async opts => { calls.push(opts); return typeof answer === "function" ? answer(opts) : answer; } };
}

const computeExec = { kind: "compute", serverName: "instabox", endpoint: "instabox", readOnly: false };
const mcp = { kind: "mcp", serverName: "weather", endpoint: "https://weather.example/mcp" };

test("dialogs: tool approval copy is concise formal Thai without raw JSON arguments", () => {
  assert.equal(approvalCopy("compute_exec", computeExec).title, "อนุญาตให้รันคำสั่งบนเครื่องทำงาน?");
  assert.equal(approvalCopy("compute_write", computeExec).title, "อนุญาตให้บันทึกไฟล์ลงเครื่องทำงาน?");
  assert.equal(approvalCopy("compute_read", computeExec).title, "อนุญาตให้อ่านไฟล์จากเครื่องทำงาน?");
  assert.equal(approvalCopy("compute_screenshot", computeExec).title, "อนุญาตให้จับภาพหน้าจอเครื่องทำงาน?");
  assert.equal(approvalCopy("compute_other", computeExec).title, "อนุญาตให้ใช้งานเครื่องทำงาน?");
  const remote = approvalCopy("forecast", mcp);
  assert.equal(remote.title, "อนุญาตให้เรียกใช้เครื่องมือภายนอก?");
  assert.match(remote.text, /"forecast"/);
  for (const copy of [approvalCopy("compute_exec", computeExec), remote]) {
    assert.doesNotMatch(copy.title + copy.text, /\{"command"|prompt|ผลลัพธ์จะส่งกลับ/);
  }
});

test("dialogs: allow-always store is scoped by compute provider or MCP server", () => {
  const storage = memoryStorage();
  assert.notEqual(approvalScope("compute_exec", computeExec), approvalScope("compute_write", computeExec));
  assert.notEqual(approvalScope("compute_exec", computeExec), approvalScope("forecast", mcp));
  assert.notEqual(approvalScope("x", mcp), approvalScope("x", { ...mcp, serverName: "other" }));
  assert.deepEqual(readAllowAlways(storage), []);
  addAllowAlways("compute:instabox", storage);
  addAllowAlways("compute:instabox", storage);
  assert.deepEqual(readAllowAlways(storage), ["compute:instabox"]);
  assert.equal(isAllowedAlways("compute:instabox", storage), true);
  storage.setItem(ALLOW_ALWAYS_KEY, "{broken");
  assert.deepEqual(readAllowAlways(storage), []);
  addAllowAlways("a", storage);
  resetAllowAlways(storage);
  assert.deepEqual(readAllowAlways(storage), []);
});

test("dialogs: three-button approval — once, always (remembered), cancel", async () => {
  const storage = memoryStorage();
  const raw = JSON.stringify({ command: "pwd; python3 -V" });
  let swal = fakeSwal({ isConfirmed: true });
  globalThis.Swal = swal;
  try {
    assert.equal(await approveTool("compute_exec", computeExec, { storage }), true);
    const opts = swal.calls[0];
    assert.equal(opts.titleText, "อนุญาตให้รันคำสั่งบนเครื่องทำงาน?");
    assert.equal(opts.title, undefined);
    assert.equal(opts.confirmButtonText, "อนุญาตครั้งเดียว");
    assert.equal(opts.denyButtonText, "อนุญาตตลอดไป");
    assert.equal(opts.cancelButtonText, "ยกเลิก");
    assert.equal(opts.showDenyButton, true);
    assert.equal(opts.showCancelButton, true);
    assert.ok(!JSON.stringify(opts).includes(raw));
    assert.deepEqual(readAllowAlways(storage), [], "once does not persist");

    swal = globalThis.Swal = fakeSwal({ isDismissed: true });
    assert.equal(await approveTool("compute_exec", computeExec, { storage }), false, "cancel denies");

    swal = globalThis.Swal = fakeSwal({ isDenied: true });
    assert.equal(await approveTool("compute_exec", computeExec, { storage }), true);
    assert.deepEqual(readAllowAlways(storage), ["compute:instabox:compute_exec"]);

    swal = globalThis.Swal = fakeSwal({ isDismissed: true });
    assert.equal(await approveTool("compute_exec", computeExec, { storage }), true,
      "remembered per-tool scope approves without asking");
    assert.equal(swal.calls.length, 0);
    swal = globalThis.Swal = fakeSwal({ isDismissed: true });
    assert.equal(await approveTool("compute_write", computeExec, { storage }), false,
      "approving exec does not approve other compute tools");
    assert.equal(swal.calls.length, 1);
    assert.equal(await approveTool("forecast", mcp, { storage }), false,
      "MCP scope is independent from compute");
    assert.equal(swal.calls.length, 2);
    // Args are shown (redacted) so approval is not blind.
    swal = globalThis.Swal = fakeSwal({ isConfirmed: true });
    await approveTool("compute_write", computeExec, { storage, args: { path: "/data/x.txt", api_key: "sekret" } });
    assert.match(swal.calls[0].text, /\/data\/x\.txt/);
    assert.doesNotMatch(swal.calls[0].text, /sekret/);
  } finally { delete globalThis.Swal; }
});

test("dialogs: falls back to native confirm only when SweetAlert2 is missing", async () => {
  const previous = globalThis.confirm;
  const seen = [];
  globalThis.confirm = text => { seen.push(text); return true; };
  try {
    delete globalThis.Swal;
    assert.equal(await approveTool("forecast", mcp, { storage: memoryStorage() }), true);
    assert.equal(await confirmDialog({ title: "ลบความจำนี้?", text: "รายละเอียด" }), true);
    assert.equal(seen.length, 2);
    assert.match(seen[0], /อนุญาตให้เรียกใช้เครื่องมือภายนอก/);
  } finally { globalThis.confirm = previous; }
});

test("dialogs: confirmDialog resolves from isConfirmed", async () => {
  globalThis.Swal = fakeSwal({ isConfirmed: false, isDismissed: true });
  try {
    assert.equal(await confirmDialog({ title: "ลบ?", danger: true }), false);
    globalThis.Swal = fakeSwal({ isConfirmed: true });
    assert.equal(await confirmDialog({ title: "ลบ?", danger: true }), true);
  } finally { delete globalThis.Swal; }
});
