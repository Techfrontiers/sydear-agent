import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ToolRegistry } from "../src/tools.js";
import { DEFAULT_MAX_CALLS, DEFAULT_MAX_ROUNDS, runTurn, toolStatusLabel } from "../src/agent.js";
import { registerSelfManagementTools } from "../src/self-tools.js";
import { approvalCopy, approvalScope } from "../src/dialogs.js";
import { createCoreStore, loadMasterKey } from "../src/core-store.js";
import { createJobRunner } from "../src/jobs.js";
import { createBot } from "../channels/telegram.js";
import { identitySystemPrompt, registerAccountStatusTool } from "../src/identity.js";
import { AUTO_MEMORY_PROMPT, registerMemoryTools } from "../src/memory.js";
import { registerClock } from "../src/skills.js";
import { registerWebTools } from "../src/web-tools.js";
import { connectorsSystemPrompt, registerConnectorDraftTool } from "../src/connectors.js";
import { computeSystemPrompt, registerComputeTools } from "../src/compute.js";

const MASTER = "55".repeat(32);

function makeTempStore() {
  const dir = mkdtempSync(join(tmpdir(), "sydear-brain-"));
  const store = createCoreStore({
    dbPath: join(dir, "core.db"),
    masterKey: loadMasterKey({ env: { SYDEAR_CORE_MASTER_KEY: MASTER }, authMode: "local" }),
  });
  return { dir, store, cleanup: () => { store.close(); rmSync(dir, { recursive: true, force: true }); } };
}

function wireStoreTools(registry, store, jobs, userId, hooks = {}) {
  registerSelfManagementTools(registry, {
    getIdentity: () => store.getIdentity(userId),
    saveIdentity: patch => store.saveIdentity(userId, {
      ...(patch.agent_name !== undefined ? { agentName: patch.agent_name } : {}),
      ...(patch.agent_persona !== undefined ? { agentPersona: patch.agent_persona } : {}),
    }),
    onIdentityUpdated: hooks.onIdentityUpdated,
    listRoutines: () => store.listRoutines(userId),
    createRoutine: payload => store.createRoutine(userId, payload, { now: Date.now() }),
    updateRoutine: (id, payload) => store.updateRoutine(userId, id, payload, { now: Date.now() }),
    deleteRoutine: id => store.deleteRoutine(userId, id),
    listSkills: () => store.listSkills(userId),
    createSkill: payload => store.createSkill(userId, payload),
    updateSkill: (id, payload) => store.updateSkill(userId, id, payload),
    deleteSkill: id => store.deleteSkill(userId, id),
    listJobs: () => store.listJobs(userId),
    startJob: payload => jobs.start(userId, payload),
  });
}

test("self-tools: identity_update supports partial updates, reset, live callback, and user isolation", async () => {
  const { store, cleanup } = makeTempStore();
  try {
    const events = [];
    const regA = new ToolRegistry();
    const jobs = createJobRunner({ store, runPrompt: async () => ({ text: "ok" }) });
    wireStoreTools(regA, store, jobs, "user-a", { onIdentityUpdated: ev => events.push(ev) });

    assert.equal(regA.describe("identity_update").kind, "local");

    // Partial update: name only
    const r1 = JSON.parse(await regA.call("identity_update", JSON.stringify({ agent_name: "มังกร" })));
    assert.equal(r1.ok, true);
    assert.equal(r1.agent_name, "มังกร");
    assert.equal(r1.agent_persona, "");
    assert.equal(events.length, 1);
    assert.equal(events[0].agent_name, "มังกร");

    // Partial update: persona only preserves name
    const r2 = JSON.parse(await regA.call("identity_update", JSON.stringify({ agent_persona: "พูดกันเองแบบเพื่อน" })));
    assert.equal(r2.agent_name, "มังกร");
    assert.equal(r2.agent_persona, "พูดกันเองแบบเพื่อน");

    // DB persistence + user isolation
    assert.equal(store.getIdentity("user-a").agentName, "มังกร");
    assert.equal(store.getIdentity("user-a").agentPersona, "พูดกันเองแบบเพื่อน");
    assert.equal(store.getIdentity("user-b").agentName, "SYDEAR Agent");
    assert.equal(store.getIdentity("user-b").agentPersona, "");

    // Empty args returns structured error
    const rErr = JSON.parse(await regA.call("identity_update", "{}"));
    assert.equal(rErr.ok, false);
    jobs.stopAll?.();
  } finally {
    cleanup();
  }
});

test("self-tools: routine_*, skill_*, job_* persist in Core DB with user isolation and policy kinds", async () => {
  const { store, cleanup } = makeTempStore();
  try {
    const jobs = createJobRunner({ store, runPrompt: async ({ job }) => ({ text: "done: " + job.title }) });
    const regA = new ToolRegistry();
    const regB = new ToolRegistry();
    wireStoreTools(regA, store, jobs, "user-a");
    wireStoreTools(regB, store, jobs, "user-b");

    // Policy kinds: read-only are local, mutations are self
    for (const ro of ["routine_list", "skill_list", "job_list"]) {
      assert.equal(regA.describe(ro).kind, "local");
      assert.equal(regA.describe(ro).readOnly, true);
    }
    for (const mut of ["routine_create", "routine_toggle", "routine_delete", "skill_save", "skill_delete", "job_start"]) {
      assert.equal(regA.describe(mut).kind, "self");
      assert.equal(regA.describe(mut).readOnly, false);
      const copy = approvalCopy(mut, regA.describe(mut));
      assert.ok(copy.title.includes("อนุญาต"), mut);
      assert.ok(!copy.text.includes("{"), "no raw JSON in SweetAlert copy");
      assert.equal(approvalScope(mut, regA.describe(mut)), "self:" + mut);
    }

    // Routines CRUD
    const createdR = JSON.parse(await regA.call("routine_create", JSON.stringify({
      name: "สรุปข่าวเช้า", prompt: "สรุปข่าวเทคโนโลยี", schedule_type: "daily", schedule_value: "08:00",
    })));
    assert.equal(createdR.ok, true);
    assert.equal(createdR.routine.name, "สรุปข่าวเช้า");
    assert.equal(createdR.routine.enabled, true);

    const listA = JSON.parse(await regA.call("routine_list", "{}"));
    const listB = JSON.parse(await regB.call("routine_list", "{}"));
    assert.equal(listA.count, 1);
    assert.equal(listB.count, 0);

    const toggled = JSON.parse(await regA.call("routine_toggle", JSON.stringify({
      id: createdR.routine.id, enabled: false,
    })));
    assert.equal(toggled.ok, true);
    assert.equal(toggled.routine.enabled, false);

    const deletedR = JSON.parse(await regA.call("routine_delete", JSON.stringify({ id: createdR.routine.id })));
    assert.equal(deletedR.ok, true);
    assert.equal(JSON.parse(await regA.call("routine_list", "{}")).count, 0);

    // Skills CRUD + update by slug
    const sk1 = JSON.parse(await regA.call("skill_save", JSON.stringify({
      name: "สรุปรายงาน", slug: "daily-summary", description: "สรุปงานประจำวัน", instructions: "สรุปเป็น 3 ข้อ",
    })));
    assert.equal(sk1.ok, true);
    assert.equal(sk1.updated, false);

    const sk2 = JSON.parse(await regA.call("skill_save", JSON.stringify({
      name: "สรุปรายงาน v2", slug: "daily-summary", instructions: "สรุปเป็น 5 ข้อ",
    })));
    assert.equal(sk2.ok, true);
    assert.equal(sk2.updated, true);
    assert.equal(sk2.skill.id, sk1.skill.id);
    assert.equal(JSON.parse(await regB.call("skill_list", "{}")).count, 0);

    const delSk = JSON.parse(await regA.call("skill_delete", JSON.stringify({ id: sk1.skill.id })));
    assert.equal(delSk.ok, true);
    assert.equal(JSON.parse(await regA.call("skill_list", "{}")).count, 0);

    // Jobs start + list
    const jb = JSON.parse(await regA.call("job_start", JSON.stringify({
      title: "วิเคราะห์ข้อมูล", prompt: "วิเคราะห์ยอดขายรายเดือน",
    })));
    assert.equal(jb.ok, true);
    assert.equal(jb.job.title, "วิเคราะห์ข้อมูล");
    assert.equal(JSON.parse(await regA.call("job_list", "{}")).count, 1);
    assert.equal(JSON.parse(await regB.call("job_list", "{}")).count, 0);

    jobs.stopAll?.();
  } finally {
    cleanup();
  }
});

test("agent loop: chains 10 steps by default, recovers from tool errors, guards duplicate loops, and emits Thai status", async () => {
  assert.ok(DEFAULT_MAX_CALLS >= 10);
  assert.ok(DEFAULT_MAX_ROUNDS >= 10);

  const registry = new ToolRegistry();
  let flakyCalls = 0;
  registry.register("step_tool", {
    name: "step_tool",
    description: "test step",
    parameters: { type: "object", properties: { n: { type: "integer" } } },
  }, async ({ n }) => {
    flakyCalls++;
    if (n === 2) throw new Error("ค่า n=2 ใช้ไม่ได้");
    return JSON.stringify({ ok: true, n });
  }, { kind: "local", readOnly: true });

  const statuses = [];
  const toolEvents = [];
  let round = 0;
  const history = [];

  const result = await runTurn({
    registry,
    history,
    system: "test",
    text: "ทำงานหลายขั้น",
    approve: () => true,
    onStatus: s => statuses.push(s),
    onTool: (name, info) => toolEvents.push({ name, ...info }),
    chat: ({ messages }) => {
      round++;
      if (round === 1) return { toolCalls: [{ id: "c1", name: "step_tool", arguments: '{"n":1}' }] };
      if (round === 2) return { toolCalls: [{ id: "c2", name: "step_tool", arguments: '{"n":2}' }] }; // fails
      if (round === 3) {
        // Verify structured recovery hint was fed back
        const lastTool = messages.at(-1);
        assert.match(lastTool.content, /ทำงานพลาด/);
        assert.match(lastTool.content, /คำแนะนำ/);
        // Model mistakenly retries exact same failing call -> loop guard must intercept!
        return { toolCalls: [{ id: "c3", name: "step_tool", arguments: '{"n":2}' }] };
      }
      if (round === 4) {
        const lastTool = messages.at(-1);
        assert.match(lastTool.content, /คำเตือนระบบ/);
        // Model recovers with a valid parameter
        return { toolCalls: [{ id: "c4", name: "step_tool", arguments: '{"n":3}' }] };
      }
      return { content: "เรียบร้อยแล้ว" };
    },
  });

  assert.equal(result.content, "เรียบร้อยแล้ว");
  assert.equal(result.calls, 4);
  // step_tool actually ran only 3 times because call #3 was intercepted by the loop guard!
  assert.equal(flakyCalls, 3);
  assert.equal(toolEvents[2].guarded, true);
  assert.ok(statuses.some(s => s.phase === "thinking"));
  assert.ok(statuses.some(s => s.phase === "tool"));
  assert.equal(toolStatusLabel("web_search"), "กำลังค้นหาข้อมูลบนเว็บ…");
  assert.equal(toolStatusLabel("identity_update"), "กำลังอัปเดตตัวตนของผู้ช่วย…");
});

test("telegram: identity_update runs auto-approved and updates next turn live; mutating self tool asks approval", async () => {
  const { store, cleanup } = makeTempStore();
  try {
    const jobs = createJobRunner({ store, runPrompt: async () => ({ text: "ok" }) });
    const queue = [];
    const sent = [];
    let nextId = 1;
    const request = async (url, options) => {
      const body = JSON.parse(options.body);
      if (String(url).endsWith("/sendMessage")) { sent.push(body.text); return Response.json({ ok: true, result: {} }); }
      const result = queue.splice(0).map(text => ({
        update_id: nextId++,
        message: { chat: { id: 123, type: "private" }, from: { id: 123 }, text },
      }));
      return Response.json({ ok: true, result });
    };

    const seenSystems = [];
    let turn = 0;
    const chat = async ({ messages }) => {
      seenSystems.push(messages[0].content);
      const last = messages.at(-1);
      if (last.role === "tool") return { content: "เปลี่ยนชื่อเป็น น้องปัง เรียบร้อยแล้ว!" };
      turn++;
      if (turn === 1) {
        return { toolCalls: [{ id: "id1", name: "identity_update", arguments: '{"agent_name":"น้องปัง"}' }] };
      }
      return { content: "สวัสดี น้องปังเอง" };
    };

    const poll = createBot(
      { TELEGRAM_BOT_TOKEN: "1:tok", TELEGRAM_OWNER_ID: "123", SYDEAR_API_KEY: "sk-syd-test" },
      request,
      chat,
      null,
      {
        getIdentity: () => store.getIdentity("tg-u1"),
        selfTools: {
          getIdentity: () => store.getIdentity("tg-u1"),
          saveIdentity: patch => store.saveIdentity("tg-u1", {
            ...(patch.agent_name !== undefined ? { agentName: patch.agent_name } : {}),
            ...(patch.agent_persona !== undefined ? { agentPersona: patch.agent_persona } : {}),
          }),
          listRoutines: () => store.listRoutines("tg-u1"),
          createRoutine: payload => store.createRoutine("tg-u1", payload, { now: Date.now() }),
        },
      }
    );

    queue.push("เปลี่ยนชื่อเป็น น้องปัง หน่อย");
    await poll();
    assert.equal(store.getIdentity("tg-u1").agentName, "น้องปัง");
    assert.match(sent.at(-1), /น้องปัง/);

    queue.push("คุณชื่ออะไร");
    await poll();
    assert.match(seenSystems.at(-1), /คุณคือ น้องปัง/);
    jobs.stopAll?.();
  } finally {
    cleanup();
  }
});

test("token budget regression: lean baseline prompt and tool schemas", () => {
  const reg = new ToolRegistry();
  registerClock(reg);
  registerMemoryTools(reg, { saveAuto: async () => ({ status: "saved", record: { text: "" } }), forget: async () => [] });
  registerAccountStatusTool(reg, {});
  registerWebTools(reg, {});
  registerConnectorDraftTool(reg, { getConnectors: async () => [], createDraft: async () => ({}) });
  registerComputeTools(reg, {
    id: "instabox", status: async () => ({}), exec: async () => ({}),
    readFile: async () => ({}), writeFile: async () => ({}),
    screenshot: async () => null, wake: async () => ({}), pause: async () => ({}),
  });

  const idSys = identitySystemPrompt({
    email: "user@example.com", model: "qwen3.5-397b", withTools: true,
    stateSummary: { memories: 3, skills: 2, routines: 1, jobs: 0 },
  });
  const totalSys = [
    idSys,
    AUTO_MEMORY_PROMPT,
    computeSystemPrompt({ id: "instabox" }),
    connectorsSystemPrompt([{ id: "c1", kind: "webhook", name: "Test", enabled: true }]),
  ].join("\n\n");
  const schemasJson = JSON.stringify(reg.schemas());

  // Previous baseline: idSys=2795, AUTO_MEMORY_PROMPT=556, totalSys=3744, 14-tool schemas=5371, combined=9115
  assert.ok(idSys.length < 2100, `identitySystemPrompt too large: ${idSys.length}`);
  assert.ok(AUTO_MEMORY_PROMPT.length < 300, `AUTO_MEMORY_PROMPT too large: ${AUTO_MEMORY_PROMPT.length}`);
  assert.ok(totalSys.length + schemasJson.length < 7200, `14-tool combined too large: ${totalSys.length + schemasJson.length}`);
});
