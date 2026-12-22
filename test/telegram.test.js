import { test } from "node:test";
import assert from "node:assert/strict";
import { createBot } from "../channels/telegram.js";

test("Telegram private owner only, offset, clock, reset", async () => {
  const env = { TELEGRAM_BOT_TOKEN: "fake", TELEGRAM_OWNER_ID: "123", SYDEAR_API_KEY: "fake" };
  assert.throws(() => createBot({ ...env, TELEGRAM_OWNER_ID: "" }));
  const msg = (id, type, text = "time") => ({ chat: { id, type }, from: { id }, text });
  const sent = [], offsets = [], contexts = [];
  const poll = createBot(env, async (url, options) => {
    const body = JSON.parse(options.body);
    if (url.endsWith("/sendMessage")) {
      sent.push(body);
      return Response.json({ ok: true });
    }
    offsets.push(body.offset);
    const messages = body.offset ? [] : [msg(12, "private"), msg(123, "group"),
      msg(123, "private"), msg(123, "private", "/reset"), msg(123, "private")];
    return Response.json({ ok: true, result: messages.map((message, i) => ({ message, update_id: 7+i })) });
  }, ({ messages }) => {
    contexts.push(messages.length);
    if (messages.at(-1).role === "tool") return { content: "done" };
    return { toolCalls: [{ id: "time", name: "local_clock", arguments: "{}" }] };
  });
  await poll();
  await poll();
  assert.deepEqual(offsets, [0,12]);
  assert.deepEqual(contexts, [2,4,2,4]);
  assert.deepEqual(sent.map(m => m.text), ["done","ล้างประวัติแล้ว","done"]);
  assert.ok(sent.every(m => m.chat_id === "123"));
});
