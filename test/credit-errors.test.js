import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProvider } from "../src/provider.js";
import { streamInternalChat } from "../src/core-chat.js";
import { streamCoreChat } from "../src/core-client.js";
import {
  CREDIT_GENERAL_MESSAGE, CREDIT_RESERVATION_MESSAGE, classifyCreditError,
} from "../src/credit-errors.js";

const KEY = "sk-syd-unit-secret-key-0001";
const RESERVE = "insufficient_credits: balance below estimated SPU for this request.";
const ZERO = "insufficient_credits: credit_balance <= 0";

test("classifyCreditError: reservation vs general credit errors", () => {
  const r = classifyCreditError(402, RESERVE);
  assert.equal(r.code, "insufficient_credits");
  assert.equal(r.message, CREDIT_RESERVATION_MESSAGE);
  const z = classifyCreditError(402, { error: { message: ZERO, code: "insufficient_credits" } });
  assert.equal(z.code, "insufficient_credits");
  assert.equal(z.message, CREDIT_GENERAL_MESSAGE);
  assert.equal(classifyCreditError(402, "").message, CREDIT_GENERAL_MESSAGE);
  assert.equal(classifyCreditError(400, "insufficient_credits").message, CREDIT_GENERAL_MESSAGE);
  assert.equal(classifyCreditError(403, "forbidden"), null);
  assert.equal(classifyCreditError(500, "boom"), null);
  for (const m of [CREDIT_RESERVATION_MESSAGE, CREDIT_GENERAL_MESSAGE]) assert.match(m, /^[\u0E00-\u0E7F]/);
});

for (const [label, status, body, expected] of [
  ["reservation", 402, { error: { message: RESERVE } }, CREDIT_RESERVATION_MESSAGE],
  ["zero balance (string error)", 402, { error: ZERO }, CREDIT_GENERAL_MESSAGE],
  ["plain 402", 402, {}, CREDIT_GENERAL_MESSAGE],
  ["insufficient_credits code on 400", 400, { error: { code: "insufficient_credits", message: "nope " + KEY } }, CREDIT_GENERAL_MESSAGE],
]) {
  test("browser provider: " + label + " -> insufficient_credits formal Thai", async () => {
    const p = createProvider({ apiKey: KEY, lookup: async () => ["1.1.1.1"],
      fetchImpl: async () => Response.json(body, { status }) });
    await assert.rejects(p.chat({ modelId: "glm-5.3-flash", messages: [] }), err => {
      assert.equal(err.code, "insufficient_credits");
      assert.equal(err.message, expected);
      assert.ok(!err.message.includes(KEY));
      return true;
    });
  });

  test("internal chat (routines/jobs): " + label + " -> insufficient_credits formal Thai", async () => {
    await assert.rejects(streamInternalChat({ baseUrl: "http://127.0.0.1:28080", apiKey: KEY, model: "m", messages: [],
      fetchImpl: async () => Response.json(body, { status }) }), err => {
      assert.equal(err.code, "insufficient_credits");
      assert.equal(err.kind, "quota");
      assert.equal(err.message, expected);
      assert.ok(!err.message.includes(KEY));
      return true;
    });
  });
}

test("core proxy localizes 402 and browser core client keeps the code", async t => {
  const { createCoreRuntime } = await import("../src/core-server.js");
  const dir = mkdtempSync(join(tmpdir(), "sydear-credit-core-"));
  let upstreamBody = { error: { message: RESERVE + " " + KEY } };
  const runtime = await createCoreRuntime({
    env: { SYDEAR_CORE_AUTH_MODE: "local", SYDEAR_CORE_MASTER_KEY: "44".repeat(32),
      SYDEAR_GATEWAY_INTERNAL_URL: "http://127.0.0.1:28080" },
    dbPath: join(dir, "core.db"),
    fetchImpl: async () => Response.json(upstreamBody, { status: 402 }),
    log: { warn() {}, error() {} },
  });
  runtime.store.saveSydearKey("local-owner", KEY);
  const port = await new Promise(r => runtime.server.listen(0, "127.0.0.1", () => r(runtime.server.address().port)));
  t.after(async () => { await runtime.close(); rmSync(dir, { recursive: true, force: true }); });
  const base = "http://127.0.0.1:" + port;
  const viaCore = (url, opts) => fetch(base + url, opts);

  const raw = await viaCore("/api/gateway/chat", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: "m", messages: [] }) });
  assert.equal(raw.status, 402);
  const json = await raw.json();
  assert.equal(json.code, "insufficient_credits");
  assert.equal(json.error, CREDIT_RESERVATION_MESSAGE);
  assert.ok(!JSON.stringify(json).includes(KEY));

  await assert.rejects(streamCoreChat({ model: "m", messages: [], fetchImpl: viaCore }), err =>
    err.code === "insufficient_credits" && err.message === CREDIT_RESERVATION_MESSAGE);

  upstreamBody = { error: ZERO };
  await assert.rejects(streamCoreChat({ model: "m", messages: [], fetchImpl: viaCore }), err =>
    err.code === "insufficient_credits" && err.message === CREDIT_GENERAL_MESSAGE);
});

test("browser core client localizes raw upstream 402 text from an older server", async () => {
  const fetchImpl = async () => Response.json({ error: RESERVE }, { status: 402 });
  await assert.rejects(streamCoreChat({ model: "m", messages: [], fetchImpl }), err =>
    err.code === "insufficient_credits" && err.message === CREDIT_RESERVATION_MESSAGE);
});
