import test from "node:test";
import assert from "node:assert/strict";
import { createMemoryStorage } from "../src/storage.js";
import {
  AUTO_LEARN_KEY, AUTO_MEMORY_MAX_ITEMS, autoLearnEnabled, createMemoryManager,
  looksLikeSecret, registerMemoryTools,
} from "../src/memory.js";
import { ToolRegistry } from "../src/tools.js";

async function setup() {
  const store = await createMemoryStorage().init();
  return createMemoryManager(store, { owner: "web-user" });
}

test("auto memory: save, dedupe, source auto, category, limits", async () => {
  const m = await setup();
  const a = await m.saveAuto("ผู้ใช้ชื่อไซเดียร์", { category: "profile" });
  assert.equal(a.status, "saved");
  assert.equal(a.record.source, "auto");
  assert.equal(a.record.category, "profile");
  assert.equal((await m.saveAuto("  ผู้ใช้ชื่อไซเดียร์.  ")).status, "duplicate");
  assert.equal((await m.list()).length, 1);
  assert.equal((await m.saveAuto("")).status, "rejected");
  assert.equal((await m.saveAuto("ก".repeat(241))).status, "rejected");
  for (let i = 1; i < AUTO_MEMORY_MAX_ITEMS; i++)
    assert.equal((await m.saveAuto("รายการที่ " + i + " ของโปรเจกต์")).status, "saved");
  assert.equal((await m.list()).length, AUTO_MEMORY_MAX_ITEMS);
  assert.match((await m.saveAuto("เกินจำนวน")).reason, /ครบ/);
  // auto-learned memory is injected into context like any enabled memory
  assert.match((await m.contextFor("ผู้ใช้ชื่ออะไร")).text, /ไซเดียร์/);
});

test("auto memory: secrets, API keys, tokens, passwords, cards are rejected", async () => {
  const m = await setup();
  for (const bad of [
    "API key ของฉันคือ abc123XYZ789",
    "รหัสผ่านคือ hunter22secret",
    "my password: Sup3rSecret!",
    "ใช้ sk-abcdef1234567890xyz",
    "คีย์ InstaBox ibk_1234567890",
    "Authorization: Bearer abcdef.ghijkl",
    "บัตรเครดิต 4111 1111 1111 1111",
    "token ghp_abcdefghijklmnop1234",
    "ค่า a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6",
  ]) {
    const r = await m.saveAuto(bad);
    assert.equal(r.status, "rejected", bad);
  }
  assert.equal((await m.list()).length, 0);
  assert.equal(looksLikeSecret("ชอบให้ตอบเป็นภาษาไทย"), false);
  assert.equal(looksLikeSecret("ใช้เขตเวลา Asia/Bangkok"), false);
  assert.equal((await m.saveAuto("ชอบให้ตอบเป็นภาษาไทยแบบสุภาพ")).status, "saved");
});

test("auto memory: forget by id, exact text, unique substring; ambiguous removes nothing", async () => {
  const m = await setup();
  const a = (await m.saveAuto("ทำงานโปรเจกต์ CareBridge")).record;
  await m.saveAuto("ทำงานโปรเจกต์ SD Shop");
  await m.saveAuto("ชอบกาแฟดำ");
  assert.equal((await m.forgetAuto("โปรเจกต์")).status, "ambiguous");
  assert.equal((await m.list()).length, 3);
  assert.equal((await m.forgetAuto("กาแฟ")).status, "removed");
  assert.equal((await m.forgetAuto(a.id)).status, "removed");
  assert.equal((await m.forgetAuto("ทำงานโปรเจกต์ SD Shop")).status, "removed");
  assert.equal((await m.forgetAuto("ไม่มีอยู่")).status, "not_found");
  assert.equal((await m.forgetAuto("")).status, "rejected");
  assert.equal((await m.list()).length, 0);
});

test("auto-learning toggle default ON; tools registered only when ON", async () => {
  const data = new Map();
  const storage = { getItem: k => data.get(k) ?? null, setItem: (k, v) => data.set(k, v) };
  assert.equal(autoLearnEnabled(storage), true);
  storage.setItem(AUTO_LEARN_KEY, "on");
  assert.equal(autoLearnEnabled(storage), true);
  storage.setItem(AUTO_LEARN_KEY, "off");
  assert.equal(autoLearnEnabled(storage), false);

  const m = await setup();
  const reg = new ToolRegistry();
  const saved = [];
  if (autoLearnEnabled({ getItem: () => null }))
    registerMemoryTools(reg, m, { onSaved: r => saved.push(r) });
  assert.ok(reg.has("memory_save") && reg.has("memory_forget"));
  const names = reg.schemas().map(s => s.function.name);
  assert.ok(names.includes("memory_save"));
  assert.match(await reg.call("memory_save", JSON.stringify({ fact: "ผู้ใช้ชื่อมานี" })),
    /บันทึกความจำแล้ว/);
  assert.equal(saved.length, 1);
  assert.match(await reg.call("memory_save", JSON.stringify({ fact: "รหัสผ่านคือ abcdefgh" })),
    /ไม่ได้บันทึก/);
  assert.match(await reg.call("memory_forget", JSON.stringify({ query_or_id: "มานี" })),
    /ลบความจำแล้ว/);
  assert.equal((await m.list()).length, 0);

  const off = new ToolRegistry();
  if (autoLearnEnabled(storage)) registerMemoryTools(off, m);
  assert.equal(off.has("memory_save"), false);
  assert.equal(off.has("memory_forget"), false);
});

test("manual add/edit/delete in Settings still works and stays source manual", async () => {
  const m = await setup();
  const row = await m.add("เรียกฉันว่าไซเดียร์", { confirmed: true, source: "settings" });
  assert.equal(row.source, "settings");
  await m.saveAuto("ชอบธีมสีม่วง");
  await m.update(row.id, "เรียกฉันว่าคุณไซเดียร์");
  let rows = await m.list();
  assert.equal(rows.find(r => r.id === row.id).text, "เรียกฉันว่าคุณไซเดียร์");
  assert.equal(rows.find(r => r.source === "auto").text, "ชอบธีมสีม่วง");
  await m.remove(row.id);
  rows = await m.list();
  assert.equal(rows.length, 1);
});
