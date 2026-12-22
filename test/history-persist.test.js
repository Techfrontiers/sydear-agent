import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createMemoryStorage } from "../src/storage.js";
import { createSessionManager } from "../src/sessions.js";

const app = readFileSync(new URL("../src/app.js", import.meta.url), "utf8");

test("chat history saving is ON by default; only an explicit opt-out disables it", () => {
  assert.match(app, /const persistOn = \(\) => localStorage\.getItem\(persistKey\) !== "off"/);
  assert.doesNotMatch(app, /persistKey\) === "on"/);
  // active room pointer is remembered and restored on load
  assert.match(app, /restored = restoreActiveSession\(\)/);
  assert.match(app, /sydear-agent\.active-session/);
});

test("pruneOldestMedia frees image blobs oldest-first and keeps all text", async () => {
  const store = await createMemoryStorage().init();
  const sessions = createSessionManager(store, { owner: "web-user", channel: "web" });
  const s = await sessions.create("ห้อง");
  const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==";
  await sessions.appendTurn(s.id, "t1", [
    { role: "user", content: [{ type: "text", text: "ดูรูปแรก" }, { type: "image_url", image_url: { url: png } }] },
    { role: "assistant", content: "เห็นรูปแรกแล้ว" },
  ]);
  await new Promise(r => setTimeout(r, 5));
  await sessions.appendTurn(s.id, "t2", [
    { role: "user", content: "จับภาพหน้าจอ" },
    { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "compute_screenshot", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "c1", content: "Captured PNG screenshot", media: [{ type: "image", dataUrl: png }], toolName: "compute_screenshot" },
    { role: "assistant", content: "ภาพหน้าจอค่ะ" },
  ]);
  assert.equal(await sessions.pruneOldestMedia(), true);
  let h = await sessions.history(s.id);
  assert.equal(typeof h[0].content === "string" || h[0].content.every(p => p.type !== "image_url"), true, "oldest user image removed");
  assert.match(JSON.stringify(h[0].content), /ดูรูปแรก/, "oldest text kept");
  assert.equal(h.find(m => m.role === "tool").media.length, 1, "newer screenshot kept on first prune");
  assert.equal(await sessions.pruneOldestMedia(), true);
  h = await sessions.history(s.id);
  assert.equal("media" in h.find(m => m.role === "tool"), false, "newer screenshot pruned next");
  assert.equal(h.at(-1).content, "ภาพหน้าจอค่ะ");
  assert.equal(await sessions.pruneOldestMedia(), false, "nothing left to prune");
  assert.equal((await sessions.get(s.id)).turnCount, 2, "turns are never deleted by pruning");
});
