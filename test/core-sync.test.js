import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCoreStore } from "../src/core-store.js";
import { createCoreRuntime } from "../src/core-server.js";
import { createCoreClient } from "../src/core-client.js";
import { syncMemoriesFromCore, syncSessionsFromCore } from "../src/core-sync.js";
import { createMemoryStorage } from "../src/storage.js";
import { createSessionManager } from "../src/sessions.js";
import { createMemoryManager } from "../src/memory.js";

const MASTER = "22".repeat(32);

function listen(server) {
  return new Promise(resolve => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
}

function json(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

function cookieUser(req) {
  const raw = String(req.headers.cookie || "");
  const match = raw.match(/(?:^|;\s*)sydear_session=([^;]+)/);
  return match ? decodeURIComponent(match[1]) : "";
}

async function startGatewayMock() {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const session = cookieUser(req);
    if (url.pathname === "/v1/auth/me") {
      if (session === "sess-a") return json(res, 200, {
        user_id: "user-a", email: "a@sydear.space", display_name: "ผู้ใช้เอ", credit_balance: 50,
      });
      if (session === "sess-b") return json(res, 200, {
        user_id: "user-b", email: "b@sydear.space", display_name: "ผู้ใช้บี", credit_balance: 20,
      });
      return json(res, 401, { error: "unauthorized" });
    }
    json(res, 404, { error: "missing" });
  });
  const port = await listen(server);
  return { server, url: `http://127.0.0.1:${port}` };
}

function makeMemoryLocalStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: k => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: k => map.delete(k),
    clear: () => map.clear(),
  };
}

test("core-store: session CRUD + activeSessionId persist across SQLite DB reopen", () => {
  const dir = mkdtempSync(join(tmpdir(), "sydear-sync-store-"));
  const dbPath = join(dir, "core.db");
  const key = Buffer.from(MASTER, "hex");
  try {
    let store = createCoreStore({ dbPath, masterKey: key });
    const s1 = store.upsertSession("user-a", "sess-1", {
      title: "ห้องแรก",
      messages: [
        { role: "user", content: "สวัสดี" },
        { role: "assistant", content: "สวัสดีครับ" },
      ],
      createdAt: 1000,
      updatedAt: 2000,
      setActive: true,
    });
    assert.equal(s1.session.id, "sess-1");
    assert.equal(s1.session.turnCount, 1);
    assert.equal(s1.activeSessionId, "sess-1");

    store.upsertSession("user-a", "sess-2", {
      title: "ห้องสอง",
      messages: [{ role: "user", content: "ทดสอบ" }],
      createdAt: 1500,
      updatedAt: 3000,
    });
    store.close();

    // Reopen DB and verify persistence + ordering (updated_at DESC)
    store = createCoreStore({ dbPath, masterKey: key });
    const listed = store.listSessions("user-a");
    assert.equal(listed.sessions.length, 2);
    assert.equal(listed.sessions[0].id, "sess-2");
    assert.equal(listed.sessions[1].id, "sess-1");
    assert.equal(listed.activeSessionId, "sess-1");
    assert.equal(listed.hasSyncState, true);

    // Deleting active session clears activeSessionId
    const del = store.deleteSession("user-a", "sess-1");
    assert.equal(del.deleted, true);
    assert.equal(del.activeSessionId, null);

    // Clear all sessions
    const cleared = store.clearSessions("user-a");
    assert.equal(cleared.deleted, 1);
    assert.equal(store.listSessions("user-a").sessions.length, 0);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("core-store: memory CRUD, secret guard, 240-char cap, 50-item cap, dedupe & reopen", () => {
  const dir = mkdtempSync(join(tmpdir(), "sydear-sync-mem-"));
  const dbPath = join(dir, "core.db");
  const key = Buffer.from(MASTER, "hex");
  try {
    let store = createCoreStore({ dbPath, masterKey: key });

    // Create manual & auto memories
    const m1 = store.createMemory("user-a", { text: "  ชื่อ   ไซเดียร์  ", source: "auto", category: "profile" });
    assert.equal(m1.created, true);
    assert.equal(m1.duplicate, false);
    assert.equal(m1.memory.text, "ชื่อ ไซเดียร์");
    assert.equal(m1.memory.source, "auto");

    // Deduplication (whitespace & punctuation insensitive)
    const dup = store.createMemory("user-a", { text: "ชื่อ ไซเดียร์.", source: "manual" });
    assert.equal(dup.duplicate, true);
    assert.equal(dup.created, false);
    assert.equal(dup.memory.id, m1.memory.id);

    // Reject empty & > 240 chars
    assert.throws(() => store.createMemory("user-a", { text: "   " }), err => err.status === 400);
    assert.throws(() => store.createMemory("user-a", { text: "ก".repeat(241) }), err => err.status === 400);

    // Reject secrets (API keys, passwords, card numbers, private keys, JWT)
    for (const secretText of [
      "SYDEAR key คือ sk-syd-1234567890abcdef123456",
      "InstaBox key ibk_secret_token_9999999999",
      "รหัสผ่านคือ SuperSecret999",
      "password: MyPassword12345",
      "บัตรเครดิต 4532-1234-5678-9012",
      "token ghp_1234567890abcdefghij1234567890",
      "-----BEGIN RSA PRIVATE KEY-----",
      "jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc",
    ]) {
      assert.throws(
        () => store.createMemory("user-a", { text: secretText, source: "manual" }),
        err => err.status === 400,
        "should reject secret: " + secretText,
      );
    }

    // Update memory (text + enabled) and reject secret on update
    const upd = store.updateMemory("user-a", m1.memory.id, { text: "ชื่อไซเดียร์ ตอบภาษาไทย", enabled: false });
    assert.equal(upd.memory.text, "ชื่อไซเดียร์ ตอบภาษาไทย");
    assert.equal(upd.memory.enabled, false);
    assert.throws(
      () => store.updateMemory("user-a", m1.memory.id, { text: "password = TopSecret99" }),
      err => err.status === 400,
    );

    // Fill up to 50 items, then verify 51st is rejected
    for (let i = 2; i <= 50; i++) {
      const r = store.createMemory("user-a", { text: `ความจำรายการที่ ${i}`, source: "manual" });
      assert.equal(r.created, true);
    }
    assert.equal(store.listMemories("user-a").length, 50);
    assert.throws(
      () => store.createMemory("user-a", { text: "ความจำรายการที่ 51", source: "manual" }),
      err => err.status === 400,
    );

    // Reopen DB and confirm memories survived
    store.close();
    store = createCoreStore({ dbPath, masterKey: key });
    assert.equal(store.listMemories("user-a").length, 50);
    assert.equal(store.listMemories("user-a")[0].text, "ชื่อไซเดียร์ ตอบภาษาไทย");
    assert.equal(store.listMemories("user-a")[0].enabled, false);

    // Delete one and clear rest
    assert.equal(store.deleteMemory("user-a", m1.memory.id).deleted, true);
    assert.equal(store.listMemories("user-a").length, 49);
    assert.equal(store.clearMemories("user-a").deleted, 49);
    assert.equal(store.listMemories("user-a").length, 0);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Core REST API: auth, CSRF, CRUD, and strict multi-tenant isolation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sydear-sync-api-"));
  const gateway = await startGatewayMock();
  const runtime = await createCoreRuntime({
    env: {
      SYDEAR_CORE_AUTH_MODE: "gateway",
      SYDEAR_CORE_MASTER_KEY: MASTER,
      SYDEAR_GATEWAY_INTERNAL_URL: gateway.url,
    },
    dbPath: join(dir, "core.db"),
    log: { warn() {}, error() {} },
  });
  const port = await listen(runtime.server);
  const base = `http://127.0.0.1:${port}`;

  const reqAs = (cookie, path, { method = "GET", body, origin = base } = {}) =>
    fetch(base + path, {
      method,
      headers: {
        ...(cookie ? { Cookie: "sydear_session=" + cookie } : {}),
        ...(origin ? { Origin: origin } : {}),
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });

  try {
    // 1. Unauthenticated requests -> 401
    for (const [method, path] of [
      ["GET", "/api/sessions"],
      ["DELETE", "/api/sessions"],
      ["PUT", "/api/sessions/active"],
      ["PUT", "/api/sessions/s1"],
      ["DELETE", "/api/sessions/s1"],
      ["GET", "/api/memories"],
      ["POST", "/api/memories"],
      ["PUT", "/api/memories/m1"],
      ["DELETE", "/api/memories/m1"],
      ["DELETE", "/api/memories"],
    ]) {
      const r = await reqAs("", path, { method, body: method === "GET" || method === "DELETE" ? undefined : {} });
      assert.equal(r.status, 401, `${method} ${path} unauth must be 401`);
    }

    // 2. CSRF origin mismatch on mutating request -> 403
    const csrfRes = await reqAs("sess-a", "/api/memories", {
      method: "POST",
      body: { text: "ทดสอบ" },
      origin: "https://evil.example",
    });
    assert.equal(csrfRes.status, 403);

    // 3. User A & User B create sessions with the SAME id ("shared-id") and distinct ids
    let r = await reqAs("sess-a", "/api/sessions/shared-id", {
      method: "PUT",
      body: { title: "ห้องของ A", messages: [{ role: "user", content: "ความลับของ A" }], setActive: true },
    });
    assert.equal(r.status, 200);
    r = await reqAs("sess-b", "/api/sessions/shared-id", {
      method: "PUT",
      body: { title: "ห้องของ B", messages: [{ role: "user", content: "ความลับของ B" }], setActive: true },
    });
    assert.equal(r.status, 200);
    r = await reqAs("sess-b", "/api/sessions/only-b", {
      method: "PUT",
      body: { title: "ห้องเฉพาะ B", messages: [{ role: "user", content: "ข้อมูล B" }] },
    });
    assert.equal(r.status, 200);

    // User A sees ONLY User A's session
    const listA = await (await reqAs("sess-a", "/api/sessions")).json();
    assert.equal(listA.sessions.length, 1);
    assert.equal(listA.sessions[0].title, "ห้องของ A");
    assert.equal(listA.activeSessionId, "shared-id");

    // User A cannot read, activate, or delete User B's "only-b" session
    assert.equal((await reqAs("sess-a", "/api/sessions/only-b")).status, 404);
    assert.equal((await reqAs("sess-a", "/api/sessions/active", { method: "PUT", body: { activeSessionId: "only-b" } })).status, 404);
    assert.equal((await reqAs("sess-a", "/api/sessions/only-b", { method: "DELETE" })).status, 404);

    // User A setting activeSessionId to null (fresh chat) works and doesn't affect User B
    r = await reqAs("sess-a", "/api/sessions/active", { method: "PUT", body: { activeSessionId: null } });
    assert.equal(r.status, 200);
    assert.equal((await r.json()).activeSessionId, null);
    assert.equal((await (await reqAs("sess-b", "/api/sessions")).json()).activeSessionId, "shared-id");

    // 4. Memories multi-tenant isolation & secret rejection via HTTP
    const memA = await (await reqAs("sess-a", "/api/memories", {
      method: "POST",
      body: { text: "ผู้ใช้ A ชอบกาแฟดำ", source: "manual" },
    })).json();
    assert.equal(memA.memory.text, "ผู้ใช้ A ชอบกาแฟดำ");

    const memB = await (await reqAs("sess-b", "/api/memories", {
      method: "POST",
      body: { text: "ผู้ใช้ B ชอบชาเขียว", source: "auto" },
    })).json();
    assert.equal(memB.memory.source, "auto");

    // User A cannot see, update, or delete User B's memory
    const listMemA = await (await reqAs("sess-a", "/api/memories")).json();
    assert.equal(listMemA.memories.length, 1);
    assert.equal(listMemA.memories[0].id, memA.memory.id);
    assert.equal((await reqAs("sess-a", "/api/memories/" + memB.memory.id, { method: "PUT", body: { text: "แอบแก้" } })).status, 404);
    assert.equal((await reqAs("sess-a", "/api/memories/" + memB.memory.id, { method: "DELETE" })).status, 404);

    // User B's memory is untouched
    const listMemB = await (await reqAs("sess-b", "/api/memories")).json();
    assert.equal(listMemB.memories.length, 1);
    assert.equal(listMemB.memories[0].text, "ผู้ใช้ B ชอบชาเขียว");

    // Secret rejected over HTTP with 400
    const badMem = await reqAs("sess-a", "/api/memories", {
      method: "POST",
      body: { text: "คีย์ลับ sk-syd-abcdef1234567890abcdef" },
    });
    assert.equal(badMem.status, 400);
  } finally {
    await runtime.close();
    await new Promise(resolve => gateway.server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("core-sync: one-time local->server migration and cross-device hydration without overwriting server", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sydear-sync-client-"));
  const runtime = await createCoreRuntime({
    env: { SYDEAR_CORE_AUTH_MODE: "local", SYDEAR_CORE_MASTER_KEY: MASTER },
    dbPath: join(dir, "core.db"),
    log: { warn() {}, error() {} },
  });
  const port = await listen(runtime.server);
  const base = `http://127.0.0.1:${port}`;
  const client = createCoreClient({
    fetchImpl: (path, opts) => fetch(base + path, opts),
  });

  try {
    // Device A: existing local data before server sync
    const storeA = await createMemoryStorage().init();
    const sessionsA = createSessionManager(storeA, { owner: "web-user", channel: "web" });
    const memoriesA = createMemoryManager(storeA, { owner: "web-user" });
    const storageA = makeMemoryLocalStorage();

    const s1 = await sessionsA.create("แผนงานไตรมาส 1");
    await sessionsA.appendTurn(s1.id, "t1", [
      { role: "user", content: "ช่วยวางแผนงาน" },
      { role: "assistant", content: "จัดให้เลยครับ" },
    ]);
    storageA.setItem("sydear-agent.active-session", s1.id);

    await memoriesA.add("ชื่อไซเดียร์", { confirmed: true, source: "auto" });
    await memoriesA.add("password = leaked12345", { confirmed: true, source: "settings" }); // invalid secret should be skipped

    const sessMig = await syncSessionsFromCore({
      client, sessions: sessionsA, store: storeA, owner: "web-user", channel: "web",
      storage: storageA, activeKey: "sydear-agent.active-session",
    });
    assert.equal(sessMig.migrated, true);
    assert.equal(sessMig.count, 1);
    assert.equal(sessMig.activeSessionId, s1.id);

    const memMig = await syncMemoriesFromCore({
      client, memories: memoriesA, store: storeA, owner: "web-user",
    });
    assert.equal(memMig.migrated, true);
    assert.equal(memMig.count, 1); // secret skipped, valid memory uploaded

    // Device B: brand-new empty device (fresh store & fresh localStorage)
    const storeB = await createMemoryStorage().init();
    const sessionsB = createSessionManager(storeB, { owner: "web-user", channel: "web" });
    const memoriesB = createMemoryManager(storeB, { owner: "web-user" });
    const storageB = makeMemoryLocalStorage();

    const sessHydrate = await syncSessionsFromCore({
      client, sessions: sessionsB, store: storeB, owner: "web-user", channel: "web",
      storage: storageB, activeKey: "sydear-agent.active-session",
    });
    assert.equal(sessHydrate.migrated, false);
    assert.equal(sessHydrate.count, 1);
    assert.equal(sessHydrate.activeSessionId, s1.id);
    assert.equal(storageB.getItem("sydear-agent.active-session"), s1.id);

    const histB = await sessionsB.history(s1.id);
    assert.equal(histB.length, 2);
    assert.equal(histB[0].content, "ช่วยวางแผนงาน");
    assert.equal(histB[1].content, "จัดให้เลยครับ");

    const memHydrate = await syncMemoriesFromCore({
      client, memories: memoriesB, store: storeB, owner: "web-user",
    });
    assert.equal(memHydrate.migrated, false);
    assert.equal(memHydrate.count, 1);
    const listB = await memoriesB.list();
    assert.equal(listB.length, 1);
    assert.equal(listB[0].text, "ชื่อไซเดียร์");
    assert.equal(listB[0].source, "auto");
  } finally {
    await runtime.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
