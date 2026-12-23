import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createCoreStore, deriveMasterKey } from "../src/core-store.js";
import { createCoreRuntime } from "../src/core-server.js";
import { ToolRegistry } from "../src/tools.js";
import { FILE_TTL_MS } from "../src/file-tools.js";
import {
  ARTIFACT_TTL_MS, MAX_ARTIFACT_BYTES, formatRemainingTtl, registerArtifactTools,
} from "../src/artifact-tools.js";
import { stripUiFields } from "../src/attachments.js";
import { approvalCopy } from "../src/dialogs.js";
import { toolStatusLabel } from "../src/agent.js";

const TEST_KEY = deriveMasterKey("0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef");

function makeTmpDir() {
  return mkdtempSync(join(tmpdir(), "sydear-ttl-art-"));
}

async function startRuntime(opts = {}) {
  const dir = makeTmpDir();
  const runtime = await createCoreRuntime({
    dbPath: join(dir, "core.db"),
    keyPath: join(dir, "master.key"),
    startRoutines: false,
    sweepIntervalMs: 0,
    artifactBaseUrl: "https://808989.xyz",
    ...opts,
  });
  await new Promise(resolve => runtime.server.listen(0, "127.0.0.1", resolve));
  const { port } = runtime.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    runtime,
    baseUrl,
    async cleanup() {
      await runtime.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("1-hour file TTL: active before 1h, refreshed on overwrite, expired & purged after 1h", () => {
  let clock = 1_700_000_000_000;
  const store = createCoreStore({
    dbPath: ":memory:",
    masterKey: TEST_KEY,
    fileTtlMs: FILE_TTL_MS,
    now: () => clock,
  });
  try {
    const saved = store.saveFile("u1", { name: "notes.txt", content: "hello" });
    assert.equal(saved.expires_at, clock + FILE_TTL_MS);
    assert.equal(store.listFiles("u1").length, 1);

    // 30 minutes later: still active; overwrite refreshes 1-hour window
    clock += 30 * 60 * 1000;
    const updated = store.saveFile("u1", { name: "notes.txt", content: "hello v2" });
    assert.equal(updated.id, saved.id);
    assert.equal(updated.expires_at, clock + FILE_TTL_MS);
    assert.equal(store.getFile("u1", saved.id).content, "hello v2");

    // 59 minutes after overwrite: still active
    clock += 59 * 60 * 1000;
    assert.equal(store.listFiles("u1").length, 1);

    // 2 more minutes (61 min after overwrite): expired and purged on access
    clock += 2 * 60 * 1000;
    assert.equal(store.getFile("u1", saved.id), null);
    assert.equal(store.listFiles("u1").length, 0);

    // Periodic sweeper purges expired rows globally
    const f2 = store.saveFile("u2", { name: "temp.md", content: "bye" });
    clock += FILE_TTL_MS + 1;
    const swept = store.purgeExpiredFiles();
    assert.equal(swept.purged, 1);
    assert.equal(store.getFile("u2", f2.id), null);
  } finally {
    store.close();
  }
});

test("user_files safe migration adds expires_at and backfills updated_at + 1h for legacy DB", () => {
  const dir = makeTmpDir();
  const dbPath = join(dir, "legacy.db");
  try {
    const legacy = new DatabaseSync(dbPath);
    const updatedAt = 1_700_000_000_000;
    legacy.exec(`CREATE TABLE user_files (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      name TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      is_binary INTEGER NOT NULL DEFAULT 0,
      content BLOB NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );`);
    legacy.prepare(
      "INSERT INTO user_files (id, user_id, name, mime_type, size_bytes, is_binary, content, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run("legacy-1", "u1", "old.txt", "text/plain", 3, 0, Buffer.from("abc"), updatedAt, updatedAt);
    legacy.close();

    const store = createCoreStore({ dbPath, masterKey: TEST_KEY, now: () => updatedAt + 1000 });
    try {
      const files = store.listFiles("u1");
      assert.equal(files.length, 1);
      assert.equal(files[0].id, "legacy-1");
      assert.equal(files[0].expires_at, updatedAt + FILE_TTL_MS);
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("HTTP file download returns 200 before expiry, 410 on expiry, then 404 after purge", async () => {
  let clock = 1_700_000_000_000;
  const { baseUrl, cleanup } = await startRuntime({
    fileTtlMs: 60_000,
    storeNow: () => clock,
  });
  try {
    const createRes = await fetch(baseUrl + "/api/files", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "report.csv", content: "a,b\n1,2" }),
    });
    assert.equal(createRes.status, 201);
    const { file } = await createRes.json();
    assert.equal(file.expires_at, clock + 60_000);

    const dl1 = await fetch(baseUrl + file.download_url);
    assert.equal(dl1.status, 200);
    assert.equal(await dl1.text(), "a,b\n1,2");

    // Expire the file
    clock += 61_000;
    const dl2 = await fetch(baseUrl + file.download_url);
    assert.equal(dl2.status, 410);
    const errBody = await dl2.json();
    assert.match(errBody.error, /หมดอายุ/);

    // Subsequent download returns 404 because it was purged
    const dl3 = await fetch(baseUrl + file.download_url);
    assert.equal(dl3.status, 404);
  } finally {
    await cleanup();
  }
});

test("3-day hosted web artifacts: strict host isolation, CSP headers, TTL expiry, and user isolation", async () => {
  let clock = 1_700_000_000_000;
  const { runtime, baseUrl, cleanup } = await startRuntime({
    artifactTtlMs: ARTIFACT_TTL_MS,
    storeNow: () => clock,
  });
  try {
    // 1. Create artifact via authenticated API on main host
    const html = "<!doctype html><html><body><h1>สวัสดี Artifact</h1></body></html>";
    const postRes = await fetch(baseUrl + "/api/artifacts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "หน้าตัวอย่าง", html }),
    });
    assert.equal(postRes.status, 201);
    const { artifact } = await postRes.json();
    assert.ok(artifact.id && artifact.id.length >= 16);
    assert.equal(artifact.url, `https://808989.xyz/p/${artifact.id}`);
    assert.equal(artifact.expires_at, clock + ARTIFACT_TTL_MS);

    // 2. List artifacts on main host
    const listRes = await fetch(baseUrl + "/api/artifacts");
    assert.equal(listRes.status, 200);
    const listData = await listRes.json();
    assert.equal(listData.artifacts.length, 1);
    assert.equal(listData.artifacts[0].id, artifact.id);

    // 3. CRITICAL: Main host MUST NEVER serve live artifact HTML on /p/:id
    const mainHostPreview = await fetch(`${baseUrl}/p/${artifact.id}`, {
      headers: { Host: "agent.sydear.space" },
    });
    assert.equal(mainHostPreview.status, 404);
    assert.doesNotMatch(await mainHostPreview.text(), /สวัสดี Artifact/);

    // 4. Isolated artifact host (808989.xyz) serves /p/:id with strict security headers
    const pubRes = await fetch(`${baseUrl}/p/${artifact.id}`, {
      headers: { "X-Forwarded-Host": "808989.xyz" },
    });
    assert.equal(pubRes.status, 200);
    assert.equal(pubRes.headers.get("content-type"), "text/html; charset=utf-8");
    assert.equal(pubRes.headers.get("x-content-type-options"), "nosniff");
    assert.equal(pubRes.headers.get("referrer-policy"), "no-referrer");
    assert.equal(pubRes.headers.get("x-robots-tag"), "noindex, nofollow");
    assert.equal(pubRes.headers.get("x-frame-options"), "DENY");
    assert.equal(pubRes.headers.get("set-cookie"), null);
    const csp = pubRes.headers.get("content-security-policy") || "";
    assert.match(csp, /frame-ancestors 'none'/);
    assert.match(csp, /form-action 'none'/);
    assert.match(csp, /base-uri 'none'/);
    assert.match(csp, /object-src 'none'/);
    assert.equal(await pubRes.text(), html);

    // 5. Artifact host root / returns clean 200 status page
    const rootRes = await fetch(baseUrl + "/", {
      headers: { "X-Forwarded-Host": "808989.xyz" },
    });
    assert.equal(rootRes.status, 200);
    assert.match(await rootRes.text(), /พื้นที่แสดงตัวอย่างเว็บชั่วคราว/);

    // 6. CRITICAL: Artifact host MUST block ALL /api/* and /src/* endpoints with 404
    for (const blockedPath of ["/api/version", "/api/files", "/api/artifacts", "/src/app.js", "/index.html"]) {
      const r = await fetch(baseUrl + blockedPath, {
        headers: { "X-Forwarded-Host": "808989.xyz" },
      });
      assert.equal(r.status, 404, `808989.xyz must block ${blockedPath} with 404`);
    }

    // 7. Multi-tenant isolation: user B cannot see or delete user A's artifact
    const otherArt = runtime.store.createArtifact("user-b", { title: "B page", html: "<p>B</p>" });
    assert.equal(runtime.store.listArtifacts("local").some(a => a.id === otherArt.id), false);
    assert.equal(runtime.store.deleteArtifact("local", otherArt.id).deleted, false);

    // 8. 3-day TTL expiry: after 3 days, /p/:id returns 404 with Thai expiry message
    clock += ARTIFACT_TTL_MS + 1;
    const expRes = await fetch(`${baseUrl}/p/${artifact.id}`, {
      headers: { "X-Forwarded-Host": "808989.xyz" },
    });
    assert.equal(expRes.status, 404);
    assert.match(await expRes.text(), /หมดอายุครบ 3 วัน/);

    // 9. Size limit > 512 KB rejected with 413
    const huge = "x".repeat(MAX_ARTIFACT_BYTES + 10);
    const hugeRes = await fetch(baseUrl + "/api/artifacts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Too big", html: huge }),
    });
    assert.equal(hugeRes.status, 413);
  } finally {
    await cleanup();
  }
});

test("artifact tools (artifact_publish, artifact_list, artifact_delete), UI stripping, and lean schema", async () => {
  const reg = new ToolRegistry();
  const db = new Map();
  let createdCallback = null;
  let deletedCallback = null;

  registerArtifactTools(reg, {
    listArtifacts: async () => [...db.values()],
    publishArtifact: async ({ title, html }) => {
      const a = { id: "art1234567890abc", title, html, url: "https://808989.xyz/p/art1234567890abc", size_bytes: html.length, expires_at: Date.now() + ARTIFACT_TTL_MS };
      db.set(a.id, a);
      return a;
    },
    deleteArtifact: async id => ({ deleted: db.delete(id) }),
    onArtifactCreated: a => { createdCallback = a; },
    onArtifactDeleted: a => { deletedCallback = a; },
  });

  // Check kinds: publish/list are local (auto-approved), delete is self (mutating confirmation)
  assert.equal(reg.describe("artifact_publish").kind, "local");
  assert.equal(reg.describe("artifact_list").kind, "local");
  assert.equal(reg.describe("artifact_list").readOnly, true);
  assert.equal(reg.describe("artifact_delete").kind, "self");

  // Lean schema budget
  const schemaChars = JSON.stringify(reg.schemas()).length;
  assert.ok(schemaChars < 900, `3 artifact tools schema too large: ${schemaChars}`);

  // Publish
  const pubOut = JSON.parse(await reg.call("artifact_publish", JSON.stringify({ title: "Demo", html: "<h1>Hi</h1>" })));
  assert.equal(pubOut.ok, true);
  assert.equal(pubOut.url, "https://808989.xyz/p/art1234567890abc");
  assert.equal(createdCallback.id, pubOut.id);

  // List
  const listOut = JSON.parse(await reg.call("artifact_list", "{}"));
  assert.equal(listOut.ok, true);
  assert.equal(listOut.count, 1);

  // Delete
  const delOut = JSON.parse(await reg.call("artifact_delete", JSON.stringify({ id: pubOut.id })));
  assert.equal(delOut.ok, true);
  assert.equal(delOut.deleted, true);
  assert.equal(deletedCallback.id, pubOut.id);

  // stripUiFields removes artifacts from LLM payload
  const stripped = stripUiFields([{ role: "assistant", content: "ok", artifacts: [pubOut], files: [] }]);
  assert.equal("artifacts" in stripped[0], false);
  assert.equal("files" in stripped[0], false);

  // Formal Thai status labels & dialog copy
  assert.match(toolStatusLabel("artifact_publish"), /ตัวอย่างเว็บ/);
  assert.match(toolStatusLabel("artifact_list"), /ตัวอย่างเว็บ/);
  assert.match(toolStatusLabel("artifact_delete"), /ตัวอย่างเว็บ/);
  const copy = approvalCopy("artifact_delete", { kind: "self" });
  assert.match(copy.title, /ลบตัวอย่างเว็บ/);

  // Remaining TTL formatter
  const now = 1_700_000_000_000;
  assert.equal(formatRemainingTtl(now + 45 * 60_000, now), "เหลือ 45 นาที");
  assert.equal(formatRemainingTtl(now + 3 * 86_400_000, now), "เหลือ 3 วัน");
  assert.equal(formatRemainingTtl(now - 1000, now), "หมดอายุแล้ว");
});
