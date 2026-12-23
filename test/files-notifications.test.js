import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createCoreStore } from "../src/core-store.js";
import { createCoreRuntime } from "../src/core-server.js";
import {
  FILE_READ_MAX_CHARS, MAX_FILE_BYTES, MAX_USER_FILES_BYTES,
  contentDispositionAttachment, formatFileSize, registerFileTools, sanitizeFileName,
} from "../src/file-tools.js";
import { ToolRegistry } from "../src/tools.js";
import { toolStatusLabel } from "../src/agent.js";
import { approvalCopy } from "../src/dialogs.js";
import { stripUiFields } from "../src/attachments.js";

const MASTER_KEY = randomBytes(32);

async function startServer(opts = {}) {
  const runtime = await createCoreRuntime({
    dbPath: ":memory:",
    env: {
      SYDEAR_CORE_MASTER_KEY: MASTER_KEY.toString("hex"),
      ...(opts.env || {}),
    },
    startRoutines: false,
    ...(opts.runtimeOpts || {}),
  });
  await new Promise(resolve => runtime.server.listen(0, "127.0.0.1", resolve));
  const { port } = runtime.server.address();
  const base = "http://127.0.0.1:" + port;
  return {
    runtime,
    base,
    async close() { await runtime.close(); },
  };
}

function gatewayAuthRuntimeOpts() {
  const users = {
    "tok-a": { user_id: "user-a", email: "a@example.com", display_name: "A", credit_balance: 50000 },
    "tok-b": { user_id: "user-b", email: "b@example.com", display_name: "B", credit_balance: 50000 },
  };
  return {
    env: { SYDEAR_CORE_AUTH_MODE: "gateway" },
    runtimeOpts: {
      fetchImpl: async (url, init) => {
        if (String(url).includes("/v1/auth/me")) {
          const cookie = String(init?.headers?.cookie || init?.headers?.Cookie || "");
          const m = /sydear_session=([^;]+)/.exec(cookie);
          const u = m && users[m[1]];
          if (!u) return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
          return new Response(JSON.stringify(u), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        return new Response("not found", { status: 404 });
      },
    },
  };
}

// =========================================================================
// Feature 1: Per-User File Workspace
// =========================================================================

test("sanitizeFileName rejects path traversal, separators, control bytes, empty and >120 chars", () => {
  assert.equal(sanitizeFileName("  report.csv  "), "report.csv");
  assert.equal(sanitizeFileName("สรุปรายงาน-2026.md"), "สรุปรายงาน-2026.md");
  for (const bad of ["", "   ", ".", "..", "../secret.txt", "a/b.txt", "a\\b.txt", "foo\x00bar.txt", "a".repeat(121)]) {
    assert.throws(() => sanitizeFileName(bad), err => err.status === 400, "should reject: " + JSON.stringify(bad));
  }
});

test("File Workspace DB: upsert by name, size quotas (2 MB / 25 MB), and user isolation", () => {
  const store = createCoreStore({ dbPath: ":memory:", masterKey: MASTER_KEY });
  try {
    const f1 = store.saveFile("u1", { name: "notes.md", content: "# Hello" });
    assert.equal(f1.name, "notes.md");
    assert.equal(f1.size_bytes, 7);
    assert.equal(f1.download_url, `/api/files/${f1.id}/download`);

    // Upsert same name preserves id and updates content
    const f1Updated = store.saveFile("u1", { name: "notes.md", content: "# Hello Updated" });
    assert.equal(f1Updated.id, f1.id);
    assert.equal(store.getFile("u1", f1.id).content, "# Hello Updated");
    assert.equal(store.listFiles("u1").length, 1);

    // User isolation: u2 cannot see, read, download, or delete u1's file
    assert.equal(store.listFiles("u2").length, 0);
    assert.equal(store.getFile("u2", f1.id), null);
    assert.equal(store.getFileRaw("u2", f1.id), null);
    assert.deepEqual(store.deleteFile("u2", f1.id), { deleted: false });

    // Single file > 2 MB rejected with 413
    const tooBig = Buffer.alloc(MAX_FILE_BYTES + 1, 0x41);
    assert.throws(
      () => store.saveFile("u1", { name: "huge.bin", content: tooBig }),
      err => err.status === 413,
    );

    // Per-user total quota > 25 MB rejected with 413
    const chunk = Buffer.alloc(2 * 1024 * 1024, 0x61); // 2 MB each
    for (let i = 0; i < 12; i++) {
      store.saveFile("u2", { name: `part-${i}.txt`, content: chunk });
    }
    // 24 MB used; adding 1.5 MB should exceed 25 MB
    assert.throws(
      () => store.saveFile("u2", { name: "overflow.txt", content: Buffer.alloc(1.5 * 1024 * 1024, 0x62) }),
      err => err.status === 413,
    );
    // Overwriting an existing 2 MB file stays at 24 MB and succeeds
    const replaced = store.saveFile("u2", { name: "part-0.txt", content: chunk });
    assert.equal(replaced.size_bytes, chunk.length);
    assert.ok(MAX_USER_FILES_BYTES === 25 * 1024 * 1024);
  } finally {
    store.close();
  }
});

test("File Workspace HTTP API: auth, XSS-safe download headers, traversal rejection, user isolation", async () => {
  const srv = await startServer(gatewayAuthRuntimeOpts());
  try {
    // 1. Unauthenticated -> 401
    const unauth = await fetch(srv.base + "/api/files");
    assert.equal(unauth.status, 401);

    const headersA = { Cookie: "sydear_session=tok-a", Origin: srv.base, "Content-Type": "application/json" };
    const headersB = { Cookie: "sydear_session=tok-b", Origin: srv.base, "Content-Type": "application/json" };

    // 2. Path traversal -> 400
    const bad = await fetch(srv.base + "/api/files", {
      method: "POST", headers: headersA,
      body: JSON.stringify({ name: "../evil.html", content: "<script>alert(1)</script>" }),
    });
    assert.equal(bad.status, 400);

    // 3. Create HTML file as user A
    const createRes = await fetch(srv.base + "/api/files", {
      method: "POST", headers: headersA,
      body: JSON.stringify({ name: "report.html", content: "<h1>Hi</h1><script>alert(1)</script>" }),
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    assert.equal(created.name, "report.html");
    assert.match(created.download_url, /^\/api\/files\/.+\/download$/);

    // 4. Download as user A: MUST have attachment + nosniff + no-store
    const dl = await fetch(srv.base + created.download_url, { headers: { Cookie: "sydear_session=tok-a" } });
    assert.equal(dl.status, 200);
    assert.match(dl.headers.get("content-disposition") || "", /^attachment; filename="report\.html"/);
    assert.equal(dl.headers.get("x-content-type-options"), "nosniff");
    assert.equal(dl.headers.get("cache-control"), "no-store");
    assert.equal(await dl.text(), "<h1>Hi</h1><script>alert(1)</script>");

    // 5. User B isolation: list empty, read/download/delete -> 404
    const listB = await (await fetch(srv.base + "/api/files", { headers: { Cookie: "sydear_session=tok-b" } })).json();
    assert.equal(listB.files.length, 0);
    assert.equal((await fetch(srv.base + "/api/files/" + created.id, { headers: { Cookie: "sydear_session=tok-b" } })).status, 404);
    assert.equal((await fetch(srv.base + created.download_url, { headers: { Cookie: "sydear_session=tok-b" } })).status, 404);
    assert.equal((await fetch(srv.base + "/api/files/" + created.id, { method: "DELETE", headers: headersB })).status, 404);

    // 6. User A can read & delete
    const getA = await (await fetch(srv.base + "/api/files/" + created.id, { headers: { Cookie: "sydear_session=tok-a" } })).json();
    assert.equal(getA.file.name, "report.html");
    const delA = await fetch(srv.base + "/api/files/" + created.id, { method: "DELETE", headers: headersA });
    assert.equal(delA.status, 200);
    assert.equal((await delA.json()).deleted, true);
  } finally {
    await srv.close();
  }
});

test("registerFileTools: schemas, approval policy, callbacks, truncation, and static fallback", async () => {
  const store = createCoreStore({ dbPath: ":memory:", masterKey: MASTER_KEY });
  try {
    const reg = new ToolRegistry();
    const createdEvents = [];
    const deletedEvents = [];
    registerFileTools(reg, {
      listFiles: () => store.listFiles("u1"),
      readFile: id => store.getFile("u1", id),
      writeFile: payload => store.saveFile("u1", payload),
      deleteFile: id => store.deleteFile("u1", id),
      onFileCreated: f => createdEvents.push(f),
      onFileDeleted: id => deletedEvents.push(id),
      downloadBaseUrl: "https://agent.sydear.space",
    });

    // Approval descriptors
    assert.equal(reg.describe("file_list").kind, "local");
    assert.equal(reg.describe("file_read").kind, "local");
    assert.equal(reg.describe("file_write").kind, "local");
    assert.equal(reg.describe("file_delete").kind, "self");
    assert.equal(reg.describe("file_delete").readOnly, false);

    // Status labels & formal Thai approval copy
    assert.equal(toolStatusLabel("file_list"), "กำลังดูรายการไฟล์…");
    assert.equal(toolStatusLabel("file_read"), "กำลังอ่านไฟล์…");
    assert.equal(toolStatusLabel("file_write"), "กำลังสร้างไฟล์…");
    assert.equal(toolStatusLabel("file_delete"), "กำลังลบไฟล์…");
    const copy = approvalCopy("file_delete", reg.describe("file_delete"));
    assert.equal(copy.title, "ลบไฟล์");
    assert.equal(copy.tone, "danger");

    // file_write -> triggers onFileCreated & prefixes downloadBaseUrl
    const wRes = JSON.parse(await reg.call("file_write", JSON.stringify({ name: "data.csv", content: "a,b\n1,2" })));
    assert.equal(wRes.ok, true);
    assert.equal(wRes.name, "data.csv");
    assert.match(wRes.download_url, /^https:\/\/agent\.sydear\.space\/api\/files\/.+\/download$/);
    assert.equal(createdEvents.length, 1);

    // file_list
    const lRes = JSON.parse(await reg.call("file_list", "{}"));
    assert.equal(lRes.ok, true);
    assert.equal(lRes.count, 1);

    // file_read by name + truncation check
    const bigText = "x".repeat(FILE_READ_MAX_CHARS + 500);
    await reg.call("file_write", JSON.stringify({ name: "big.txt", content: bigText }));
    const rRes = JSON.parse(await reg.call("file_read", JSON.stringify({ name: "big.txt" })));
    assert.equal(rRes.ok, true);
    assert.equal(rRes.truncated, true);
    assert.equal(rRes.content.length, FILE_READ_MAX_CHARS);

    // file_delete by name
    const dRes = JSON.parse(await reg.call("file_delete", JSON.stringify({ name: "data.csv" })));
    assert.equal(dRes.ok, true);
    assert.equal(dRes.deleted, true);
    assert.equal(deletedEvents.length, 1);

    // Static fallback when no handlers passed
    const staticReg = new ToolRegistry();
    registerFileTools(staticReg, {});
    const sRes = JSON.parse(await staticReg.call("file_list", "{}"));
    assert.equal(sRes.ok, false);
    assert.match(sRes.error, /เข้าสู่ระบบ/);

    // stripUiFields strips persisted files chips from assistant messages
    const stripped = stripUiFields([{ role: "assistant", content: "ok", files: [{ id: "1", name: "a.txt" }] }]);
    assert.equal("files" in stripped[0], false);

    // Helpers sanity
    assert.equal(formatFileSize(512), "512 B");
    assert.equal(formatFileSize(2048), "2.0 KB");
    assert.match(contentDispositionAttachment("รายงาน.csv"), /^attachment; filename="/);
  } finally {
    store.close();
  }
});

// =========================================================================
// Feature 2: Notification System (DB, HTTP, Routine/Job Hooks, SSE)
// =========================================================================

test("Notifications HTTP API: list, unread_only, mark read (one & all), delete, user isolation", async () => {
  const srv = await startServer(gatewayAuthRuntimeOpts());
  try {
    // Unauthenticated -> 401
    assert.equal((await fetch(srv.base + "/api/notifications")).status, 401);

    const n1 = srv.runtime.store.createNotification("user-a", { category: "routine", title: "งาน 1", body: "เสร็จแล้ว" });
    const n2 = srv.runtime.store.createNotification("user-a", { category: "job", title: "งาน 2", body: "เสร็จแล้ว" });
    srv.runtime.store.createNotification("user-b", { category: "job", title: "งานของ B", body: "ลับ" });

    const headersA = { Cookie: "sydear_session=tok-a", Origin: srv.base, "Content-Type": "application/json" };
    const headersB = { Cookie: "sydear_session=tok-b", Origin: srv.base, "Content-Type": "application/json" };

    // List for A
    const listA = await (await fetch(srv.base + "/api/notifications", { headers: { Cookie: "sydear_session=tok-a" } })).json();
    assert.equal(listA.unread_count, 2);
    assert.equal(listA.notifications.length, 2);

    // Mark n1 read
    const readOne = await (await fetch(srv.base + "/api/notifications/read", {
      method: "POST", headers: headersA, body: JSON.stringify({ id: n1.id }),
    })).json();
    assert.equal(readOne.unread_count, 1);

    // unread_only=1 returns only n2
    const unreadOnly = await (await fetch(srv.base + "/api/notifications?unread_only=1", { headers: { Cookie: "sydear_session=tok-a" } })).json();
    assert.equal(unreadOnly.notifications.length, 1);
    assert.equal(unreadOnly.notifications[0].id, n2.id);

    // User B cannot delete User A's notification
    assert.equal((await fetch(srv.base + "/api/notifications/" + n2.id, { method: "DELETE", headers: headersB })).status, 404);

    // Mark all read for A
    const readAll = await (await fetch(srv.base + "/api/notifications/read", {
      method: "POST", headers: headersA, body: JSON.stringify({ all: true }),
    })).json();
    assert.equal(readAll.unread_count, 0);

    // Delete n2 for A
    const delA = await (await fetch(srv.base + "/api/notifications/" + n2.id, {
      method: "DELETE", headers: headersA,
    })).json();
    assert.equal(delA.ok, true);
  } finally {
    await srv.close();
  }
});

test("Automatic notifications on Routine success/error, Background Job done/error, and real-time SSE delivery", async () => {
  let failRoutine = false;
  let failJob = false;
  const srv = await startServer({
    runtimeOpts: {
      routineRunPrompt: async () => {
        if (failRoutine) throw new Error("ทดสอบงานตั้งเวลาล้มเหลว");
        return { text: "สรุปข่าวเช้าเรียบร้อย" };
      },
      jobRunPrompt: async () => {
        if (failJob) throw new Error("ทดสอบงานเบื้องหลังล้มเหลว");
        return { text: "วิเคราะห์ข้อมูลเบื้องหลังเสร็จแล้ว" };
      },
    },
  });
  try {
    // Open SSE stream for local user ("local-owner")
    const sseController = new AbortController();
    const sseRes = await fetch(srv.base + "/api/notifications/stream", { signal: sseController.signal });
    assert.equal(sseRes.status, 200);
    assert.match(sseRes.headers.get("content-type") || "", /text\/event-stream/);
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    let sseBuffer = "";

    async function readUntil(substring, timeoutMs = 3000) {
      const deadline = Date.now() + timeoutMs;
      while (!sseBuffer.includes(substring)) {
        if (Date.now() > deadline) throw new Error("SSE timeout waiting for: " + substring + " got: " + sseBuffer);
        const { value, done } = await reader.read();
        if (done) break;
        sseBuffer += decoder.decode(value, { stream: true });
      }
      return sseBuffer;
    }

    await readUntil("event: ready");

    // 1. Trigger Routine success
    const createdR = srv.runtime.store.createRoutine("local-owner", {
      name: "เช็กข่าวเช้า", prompt: "สรุปข่าว", scheduleType: "interval", scheduleValue: "60m", deliverTo: "chat",
    });
    const routineId = createdR?.routine?.id || createdR?.id;
    await srv.runtime.routines.executeRoutine("local-owner", routineId);
    await readUntil("งานตั้งเวลาสำเร็จ: เช็กข่าวเช้า");

    // 2. Trigger Routine failure
    failRoutine = true;
    await srv.runtime.routines.executeRoutine("local-owner", routineId);
    await readUntil("งานตั้งเวลาล้มเหลว: เช็กข่าวเช้า");

    // 3. Trigger Background Job success
    srv.runtime.jobs.start("local-owner", { title: "สรุปรายงาน", prompt: "ช่วยสรุป" });
    await srv.runtime.jobs.whenIdle();
    await readUntil("งานเบื้องหลังเสร็จสิ้น: สรุปรายงาน");

    // 4. Trigger Background Job failure
    failJob = true;
    srv.runtime.jobs.start("local-owner", { title: "งานผิดพลาด", prompt: "ทดสอบพลาด" });
    await srv.runtime.jobs.whenIdle();
    await readUntil("งานเบื้องหลังล้มเหลว: งานผิดพลาด");

    sseController.abort();
    await reader.cancel().catch(() => {});

    // Verify all 4 notifications stored in DB
    const list = srv.runtime.store.listNotifications("local-owner");
    assert.equal(list.unread_count, 4);
    assert.equal(list.notifications.length, 4);
    assert.ok(list.notifications.some(n => n.category === "routine" && n.title.includes("งานตั้งเวลาสำเร็จ")));
    assert.ok(list.notifications.some(n => n.category === "routine" && n.title.includes("งานตั้งเวลาล้มเหลว")));
    assert.ok(list.notifications.some(n => n.category === "job" && n.title.includes("งานเบื้องหลังเสร็จสิ้น")));
    assert.ok(list.notifications.some(n => n.category === "job" && n.title.includes("งานเบื้องหลังล้มเหลว")));
  } finally {
    await srv.close();
  }
});

test("Token footprint check: 4 file tools stay lean (< 1200 chars / ~300 tokens)", () => {
  const reg = new ToolRegistry();
  registerFileTools(reg, {});
  const json = JSON.stringify(reg.schemas());
  const approxTokens = Math.ceil(json.length / 4);
  assert.ok(json.length < 1200, `4 file tools schema too large: ${json.length} chars (~${approxTokens} tokens)`);
});
