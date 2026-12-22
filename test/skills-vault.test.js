import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  MAX_SKILLS_PER_USER,
  extractSkillSlashCommand,
  isValidSkillSlug,
  normalizeSkillSlug,
  userSkillsSystemPrompt,
} from "../src/skills.js";
import {
  computeVaultHint,
  normalizeVaultPayload,
} from "../src/vault.js";
import { createCoreRuntime } from "../src/core-server.js";

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });
}

// ---------- Unit tests: Skills helpers ----------

test("skills helpers: slug normalization, validation, and /slug extraction", () => {
  assert.equal(normalizeSkillSlug("Daily Report!"), "daily-report");
  assert.equal(normalizeSkillSlug("  /My__Skill--2026  "), "my-skill-2026");
  assert.equal(normalizeSkillSlug("สรุปรายงาน", "skill-abcd1234"), "skill-abcd1234");
  assert.equal(isValidSkillSlug("daily-report"), true);
  assert.equal(isValidSkillSlug("a1-b2"), true);
  assert.equal(isValidSkillSlug("-bad"), false);
  assert.equal(isValidSkillSlug("BAD"), false);

  assert.deepEqual(extractSkillSlashCommand("/daily-summary สรุปยอดวันนี้"), {
    slug: "daily-summary",
    rest: "สรุปยอดวันนี้",
  });
  assert.deepEqual(extractSkillSlashCommand("  /Code-Review  "), {
    slug: "code-review",
    rest: "",
  });
  assert.equal(extractSkillSlashCommand("ข้อความธรรมดา /daily-summary"), null);
  assert.equal(extractSkillSlashCommand("/"), null);
});

test("skills helpers: userSkillsSystemPrompt respects enabled flag, char cap, and /slug priority", () => {
  const skills = [
    {
      slug: "daily-summary",
      name: "สรุปประจำวัน",
      description: "สรุปงานสั้นกระชับ",
      instructions: "ให้สรุปเป็น 3 หัวข้อ: เสร็จแล้ว กำลังทำ และติดปัญหา",
      enabled: true,
    },
    {
      slug: "disabled-skill",
      name: "ปิดอยู่",
      description: "ไม่ควรถูกส่ง",
      instructions: "SECRET_DISABLED_INSTRUCTION",
      enabled: false,
    },
    {
      slug: "long-skill",
      name: "ทักษะยาว",
      description: "คำอธิบาย",
      instructions: "X".repeat(6000),
      enabled: true,
    },
  ];

  const general = userSkillsSystemPrompt(skills, { maxChars: 1200 });
  assert.ok(general.includes("/daily-summary"));
  assert.ok(general.includes("สรุปประจำวัน"));
  assert.ok(!general.includes("SECRET_DISABLED_INSTRUCTION"));
  assert.ok(general.length <= 1250, "prompt should be capped sensibly");

  const targeted = userSkillsSystemPrompt(skills, { activeSlug: "daily-summary" });
  assert.ok(targeted.includes("[ทักษะที่ผู้ใช้เรียกใช้: /daily-summary — สรุปประจำวัน]"));
  assert.ok(targeted.includes("ให้สรุปเป็น 3 หัวข้อ: เสร็จแล้ว กำลังทำ และติดปัญหา"));
});

// ---------- Unit tests: Vault helpers ----------

test("vault helpers: payload normalization and safe masked hints never leak raw secrets", () => {
  const secretVal = "sk-live-ULTRA-SECRET-9876543210-XYZW";
  const secretNorm = normalizeVaultPayload("secret", { value: secretVal, service: "Stripe" });
  assert.equal(secretNorm.ok, true);
  const secretHint = computeVaultHint("secret", secretNorm.payload);
  assert.equal(secretHint, "Stripe · ••••XYZW");
  assert.ok(!secretHint.includes("ULTRA-SECRET"));

  const shortSecretHint = computeVaultHint("secret", { value: "short" });
  assert.equal(shortSecretHint, "••••");
  assert.ok(!shortSecretHint.includes("short"));

  const loginNorm = normalizeVaultPayload("login", {
    username: "owner@sydear.com",
    password: "SuperSecretPassword!99",
    url: "https://console.example.com/login",
  });
  assert.equal(loginNorm.ok, true);
  const loginHint = computeVaultHint("login", loginNorm.payload);
  assert.equal(loginHint, "owner@sydear.com · console.example.com");
  assert.ok(!loginHint.includes("SuperSecretPassword"));

  const contactNorm = normalizeVaultPayload("contact", {
    name: "Sydear",
    email: "sydear@sydear.com",
    phone: "0891234567",
  });
  assert.equal(contactNorm.ok, true);
  const contactHint = computeVaultHint("contact", contactNorm.payload);
  assert.ok(contactHint.includes("Sydear"));
  assert.ok(!contactHint.includes("sydear@sydear.com"));

  const noteNorm = normalizeVaultPayload("note", { text: "รหัสผ่านตู้เซฟ 482910" });
  assert.equal(noteNorm.ok, true);
  const noteHint = computeVaultHint("note", noteNorm.payload);
  assert.equal(noteHint, "บันทึกเข้ารหัส");
  assert.ok(!noteHint.includes("482910"));

  assert.equal(normalizeVaultPayload("invalid", { value: "x" }).ok, false);
  assert.equal(normalizeVaultPayload("secret", { value: "" }).ok, false);
});

// ---------- Core API integration tests: Skills + Vault + Encryption + Multi-tenant ----------

test("Core API: Skills CRUD, duplicate slug rejection, max-50 limit, and multi-tenant isolation", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sydear-skills-api-"));
  const runtime = await createCoreRuntime({
    env: {
      SYDEAR_CORE_AUTH_MODE: "gateway",
      SYDEAR_CORE_MASTER_KEY: "55".repeat(32),
    },
    dbPath: join(dir, "core.db"),
    startRoutines: false,
    log: { warn() {}, error() {} },
    fetchImpl: async (url, init) => {
      if (String(url).includes("/v1/auth/me")) {
        const cookie = String(init?.headers?.Cookie || init?.headers?.cookie || "");
        if (cookie.includes("sydear_session=tok-a")) {
          return new Response(JSON.stringify({ user: { user_id: "user-a", email: "a@example.com" } }), { status: 200 });
        }
        if (cookie.includes("sydear_session=tok-b")) {
          return new Response(JSON.stringify({ user: { user_id: "user-b", email: "b@example.com" } }), { status: 200 });
        }
        return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
      }
      return new Response("not found", { status: 404 });
    },
  });
  const baseUrl = await listen(runtime.server);
  t.after(async () => {
    await runtime.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // Unauthenticated -> 401
  const unauth = await fetch(baseUrl + "/api/skills");
  assert.equal(unauth.status, 401);

  const asA = { Cookie: "sydear_session=tok-a", Origin: baseUrl, "Content-Type": "application/json" };
  const asB = { Cookie: "sydear_session=tok-b", Origin: baseUrl, "Content-Type": "application/json" };

  // Create skill with normalized slug
  const createRes = await fetch(baseUrl + "/api/skills", {
    method: "POST",
    headers: asA,
    body: JSON.stringify({
      name: "สรุปรายงานประจำวัน",
      slug: " Daily Summary! ",
      description: "สรุปงานสั้นๆ",
      instructions: "ตอบเป็น 3 ข้อย่อยภาษาไทย",
    }),
  });
  assert.equal(createRes.status, 201);
  const { skill } = await createRes.json();
  assert.equal(skill.slug, "daily-summary");
  assert.equal(skill.enabled, true);

  // Duplicate slug rejected with 409
  const dupRes = await fetch(baseUrl + "/api/skills", {
    method: "POST",
    headers: asA,
    body: JSON.stringify({
      name: "ซ้ำ",
      slug: "daily-summary",
      instructions: "test",
    }),
  });
  assert.equal(dupRes.status, 409);

  // Update skill (toggle enabled + edit instructions)
  const updRes = await fetch(baseUrl + "/api/skills/" + encodeURIComponent(skill.id), {
    method: "PUT",
    headers: asA,
    body: JSON.stringify({ enabled: false, instructions: "ตอบเป็น 5 ข้อย่อย" }),
  });
  assert.equal(updRes.status, 200);
  const { skill: updated } = await updRes.json();
  assert.equal(updated.enabled, false);
  assert.equal(updated.instructions, "ตอบเป็น 5 ข้อย่อย");

  // Multi-tenant isolation: User B cannot list, get, update, or delete User A's skill
  const listB = await (await fetch(baseUrl + "/api/skills", { headers: asB })).json();
  assert.deepEqual(listB.skills, []);
  const getB = await fetch(baseUrl + "/api/skills/" + encodeURIComponent(skill.id), { headers: asB });
  assert.equal(getB.status, 404);
  const putB = await fetch(baseUrl + "/api/skills/" + encodeURIComponent(skill.id), {
    method: "PUT",
    headers: asB,
    body: JSON.stringify({ name: "hacked" }),
  });
  assert.equal(putB.status, 404);
  const delB = await fetch(baseUrl + "/api/skills/" + encodeURIComponent(skill.id), {
    method: "DELETE",
    headers: asB,
  });
  assert.equal(delB.status, 404);

  // User B CAN create a skill with the same slug (per-user namespace)
  const createB = await fetch(baseUrl + "/api/skills", {
    method: "POST",
    headers: asB,
    body: JSON.stringify({
      name: "ของ User B",
      slug: "daily-summary",
      instructions: "แนวทางของ B",
    }),
  });
  assert.equal(createB.status, 201);

  // User A deletes own skill
  const delA = await fetch(baseUrl + "/api/skills/" + encodeURIComponent(skill.id), {
    method: "DELETE",
    headers: asA,
  });
  assert.equal(delA.status, 200);

  // Max-50 limit enforcement
  for (let i = 0; i < MAX_SKILLS_PER_USER; i++) {
    runtime.store.createSkill("user-a", {
      name: "Skill " + i,
      instructions: "Do task " + i,
    });
  }
  const overRes = await fetch(baseUrl + "/api/skills", {
    method: "POST",
    headers: asA,
    body: JSON.stringify({ name: "Over limit", instructions: "Should fail" }),
  });
  assert.equal(overRes.status, 400);
});

test("Core API: Vault AES-256-GCM encryption at rest, reveal no-store, edit preserving secret, and multi-tenant isolation", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sydear-vault-api-"));
  const dbPath = join(dir, "core.db");
  const runtime = await createCoreRuntime({
    env: {
      SYDEAR_CORE_AUTH_MODE: "gateway",
      SYDEAR_CORE_MASTER_KEY: "66".repeat(32),
    },
    dbPath,
    startRoutines: false,
    log: { warn() {}, error() {} },
    fetchImpl: async (url, init) => {
      if (String(url).includes("/v1/auth/me")) {
        const cookie = String(init?.headers?.Cookie || init?.headers?.cookie || "");
        if (cookie.includes("sydear_session=tok-a")) {
          return new Response(JSON.stringify({ user: { user_id: "user-a", email: "a@example.com" } }), { status: 200 });
        }
        if (cookie.includes("sydear_session=tok-b")) {
          return new Response(JSON.stringify({ user: { user_id: "user-b", email: "b@example.com" } }), { status: 200 });
        }
        return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
      }
      return new Response("not found", { status: 404 });
    },
  });
  const baseUrl = await listen(runtime.server);
  t.after(async () => {
    await runtime.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // Unauthenticated -> 401
  const unauth = await fetch(baseUrl + "/api/vault");
  assert.equal(unauth.status, 401);

  const asA = { Cookie: "sydear_session=tok-a", Origin: baseUrl, "Content-Type": "application/json" };
  const asB = { Cookie: "sydear_session=tok-b", Origin: baseUrl, "Content-Type": "application/json" };

  const rawSecret = "sk-vault-SUPER-PRIVATE-KEY-8899AABB";
  const createRes = await fetch(baseUrl + "/api/vault", {
    method: "POST",
    headers: asA,
    body: JSON.stringify({
      kind: "secret",
      label: "คีย์เชื่อมต่อระบบชำระเงิน",
      payload: { value: rawSecret, service: "PayGate" },
    }),
  });
  assert.equal(createRes.status, 201);
  const createdBody = await createRes.json();
  assert.equal(createdBody.item.label, "คีย์เชื่อมต่อระบบชำระเงิน");
  assert.equal(createdBody.item.hint, "PayGate · ••••AABB");
  assert.equal(createdBody.item.payload, undefined);
  assert.equal(createdBody.item.payload_enc, undefined);
  assert.ok(!JSON.stringify(createdBody).includes(rawSecret));

  const itemId = createdBody.item.id;

  // GET /api/vault returns metadata ONLY
  const listRes = await fetch(baseUrl + "/api/vault", { headers: asA });
  assert.equal(listRes.status, 200);
  const listText = await listRes.text();
  assert.ok(!listText.includes(rawSecret), "GET /api/vault must never return plaintext secret");
  const listData = JSON.parse(listText);
  assert.equal(listData.items.length, 1);
  assert.equal(listData.items[0].payload, undefined);
  assert.equal(listData.items[0].payload_enc, undefined);

  // Verify AES-256-GCM encryption at rest in SQLite row AND raw DB bytes
  const rawDb = new DatabaseSync(dbPath, { readOnly: true });
  const rawRow = rawDb.prepare("SELECT hint, payload_enc FROM user_vault WHERE id = ?").get(itemId);
  rawDb.close();
  assert.ok(rawRow && rawRow.payload_enc, "encrypted payload stored in SQLite");
  assert.ok(!String(rawRow.payload_enc).includes(rawSecret), "payload_enc must not contain plaintext");
  assert.ok(!String(rawRow.hint).includes(rawSecret), "hint must not contain plaintext");
  const rawBytes = readFileSync(dbPath).toString("utf8");
  assert.ok(!rawBytes.includes(rawSecret), "raw SQLite file bytes must not contain plaintext secret");

  // Edit metadata without overwriting secret
  const editRes = await fetch(baseUrl + "/api/vault/" + encodeURIComponent(itemId), {
    method: "PUT",
    headers: asA,
    body: JSON.stringify({ label: "คีย์ชำระเงิน (อัปเดตชื่อ)" }),
  });
  assert.equal(editRes.status, 200);
  const edited = await editRes.json();
  assert.equal(edited.item.label, "คีย์ชำระเงิน (อัปเดตชื่อ)");
  assert.equal(edited.item.payload, undefined);

  // Reveal returns decrypted payload with Cache-Control: no-store
  const revealRes = await fetch(baseUrl + "/api/vault/" + encodeURIComponent(itemId) + "/reveal", {
    method: "POST",
    headers: asA,
    body: "{}",
  });
  assert.equal(revealRes.status, 200);
  assert.match(String(revealRes.headers.get("cache-control") || ""), /no-store/i);
  const revealed = await revealRes.json();
  assert.equal(revealed.item.label, "คีย์ชำระเงิน (อัปเดตชื่อ)");
  assert.equal(revealed.item.payload.value, rawSecret);
  assert.equal(revealed.item.payload.service, "PayGate");

  // Strict multi-tenant isolation: User B cannot list, reveal, update, or delete User A's vault item
  const listB = await (await fetch(baseUrl + "/api/vault", { headers: asB })).json();
  assert.deepEqual(listB.items, []);
  const revealB = await fetch(baseUrl + "/api/vault/" + encodeURIComponent(itemId) + "/reveal", {
    method: "POST",
    headers: asB,
    body: "{}",
  });
  assert.equal(revealB.status, 404);
  const putB = await fetch(baseUrl + "/api/vault/" + encodeURIComponent(itemId), {
    method: "PUT",
    headers: asB,
    body: JSON.stringify({ label: "stolen" }),
  });
  assert.equal(putB.status, 404);
  const delB = await fetch(baseUrl + "/api/vault/" + encodeURIComponent(itemId), {
    method: "DELETE",
    headers: asB,
  });
  assert.equal(delB.status, 404);

  // Delete by owner succeeds
  const delA = await fetch(baseUrl + "/api/vault/" + encodeURIComponent(itemId), {
    method: "DELETE",
    headers: asA,
  });
  assert.equal(delA.status, 200);
  const afterDel = await (await fetch(baseUrl + "/api/vault", { headers: asA })).json();
  assert.deepEqual(afterDel.items, []);
});
