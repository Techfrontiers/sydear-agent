// Autonomous self-management tools for SYDEAR Agent (Web UI & Telegram).
// Browser-safe (no Node built-ins). Uses dependency injection so Web UI calls
// Core HTTP endpoints while Telegram/Core calls store + runner directly.

import { DEFAULT_AGENT_NAME, normalizeAgentName, normalizeAgentPersona } from "./identity.js";

function fail(message) {
  return JSON.stringify({ ok: false, error: String(message || "ดำเนินการไม่สำเร็จ") });
}

function summarizeRoutine(r) {
  return {
    id: r.id,
    name: r.name,
    enabled: Boolean(r.enabled),
    schedule_type: r.scheduleType ?? r.schedule_type,
    schedule_value: r.scheduleValue ?? r.schedule_value,
    timezone: r.timezone || "Asia/Bangkok",
    deliver_to: r.deliverTo ?? r.deliver_to ?? "chat",
    next_run_at: r.nextRunAt ?? r.next_run_at ?? null,
  };
}

function summarizeSkill(s) {
  return {
    id: s.id,
    name: s.name,
    slug: s.slug,
    description: s.description || "",
    enabled: s.enabled !== false,
  };
}

function summarizeJob(j) {
  return {
    id: j.id,
    title: j.title,
    status: j.status,
    created_at: j.createdAt ?? j.created_at ?? null,
    finished_at: j.finishedAt ?? j.finished_at ?? null,
    error: j.error || undefined,
  };
}

export function registerSelfManagementTools(registry, handlers = {}) {
  const {
    getIdentity = null, saveIdentity = null, onIdentityUpdated = null,
    listRoutines = null, createRoutine = null, updateRoutine = null, deleteRoutine = null, onRoutinesChanged = null,
    listSkills = null, createSkill = null, updateSkill = null, deleteSkill = null, onSkillsChanged = null,
    listJobs = null, startJob = null, onJobsChanged = null,
  } = handlers;

  // 1. identity_update (always registered, auto-approved)
  registry.register("identity_update", {
    name: "identity_update",
    description: "เปลี่ยนชื่อหรือบุคลิกผู้ช่วยทันที",
    parameters: {
      type: "object",
      properties: {
        agent_name: { type: "string", description: "ชื่อใหม่" },
        agent_persona: { type: "string", description: "บุคลิก/โทนการพูด" },
      },
      additionalProperties: false,
    },
  }, async (args = {}) => {
    const hasName = Object.prototype.hasOwnProperty.call(args, "agent_name");
    const hasPersona = Object.prototype.hasOwnProperty.call(args, "agent_persona");
    if (!hasName && !hasPersona) return fail("กรุณาระบุ agent_name หรือ agent_persona");
    const current = (typeof getIdentity === "function" ? await getIdentity() : null) || {};
    const patch = {};
    if (hasName) patch.agent_name = args.agent_name === null ? "" : String(args.agent_name);
    if (hasPersona) patch.agent_persona = args.agent_persona === null ? "" : String(args.agent_persona);
    let saved;
    if (typeof saveIdentity === "function") {
      saved = await saveIdentity(patch);
    } else {
      saved = {
        agent_name: hasName ? normalizeAgentName(patch.agent_name) : normalizeAgentName(current.agentName ?? current.agent_name ?? DEFAULT_AGENT_NAME),
        agent_persona: hasPersona ? normalizeAgentPersona(patch.agent_persona) : normalizeAgentPersona(current.agentPersona ?? current.agent_persona ?? ""),
      };
    }
    const normalized = {
      agent_name: normalizeAgentName(saved?.agent_name ?? saved?.agentName ?? (hasName ? patch.agent_name : current.agentName)),
      agent_persona: normalizeAgentPersona(saved?.agent_persona ?? saved?.agentPersona ?? (hasPersona ? patch.agent_persona : current.agentPersona)),
    };
    await onIdentityUpdated?.(normalized);
    return JSON.stringify({ ok: true, ...normalized });
  }, { kind: "local", readOnly: false });

  // 2-5. Routines (only when Core handlers are available)
  if (typeof listRoutines === "function") {
    registry.register("routine_list", {
      name: "routine_list",
      description: "ดูงานตั้งเวลาทั้งหมด",
      parameters: { type: "object", properties: {}, additionalProperties: false },
    }, async () => {
      const rows = await listRoutines();
      const list = Array.isArray(rows) ? rows : (rows?.routines || []);
      return JSON.stringify({ ok: true, count: list.length, routines: list.map(summarizeRoutine) });
    }, { kind: "local", readOnly: true });
  }
  if (typeof createRoutine === "function") {
    registry.register("routine_create", {
      name: "routine_create",
      description: "สร้างงานตั้งเวลาใหม่",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string" },
          prompt: { type: "string" },
          schedule_type: { type: "string", enum: ["interval", "daily", "weekly", "cron"] },
          schedule_value: { type: "string", description: "เช่น 60, 08:00, mon@09:00, 0 8 * * *" },
          timezone: { type: "string" },
          deliver_to: { type: "string", enum: ["chat", "telegram", "both"] },
        },
        required: ["name", "prompt", "schedule_type", "schedule_value"],
        additionalProperties: false,
      },
    }, async (args = {}) => {
      const res = await createRoutine({
        name: args.name,
        prompt: args.prompt,
        scheduleType: args.schedule_type,
        scheduleValue: args.schedule_value,
        timezone: args.timezone || "Asia/Bangkok",
        deliverTo: args.deliver_to || "chat",
        enabled: true,
      });
      const routine = res?.routine || res;
      await onRoutinesChanged?.(routine);
      return JSON.stringify({ ok: true, routine: summarizeRoutine(routine) });
    }, { kind: "self", readOnly: false, serverName: "self" });
  }
  if (typeof updateRoutine === "function") {
    registry.register("routine_toggle", {
      name: "routine_toggle",
      description: "เปิด/ปิดงานตั้งเวลาตาม id",
      parameters: {
        type: "object",
        properties: { id: { type: "string" }, enabled: { type: "boolean" } },
        required: ["id", "enabled"],
        additionalProperties: false,
      },
    }, async (args = {}) => {
      const id = String(args.id || "").trim();
      if (!id) return fail("กรุณาระบุ id");
      const res = await updateRoutine(id, { enabled: Boolean(args.enabled) });
      const routine = res?.routine || res;
      await onRoutinesChanged?.(routine);
      return JSON.stringify({ ok: true, routine: summarizeRoutine(routine) });
    }, { kind: "self", readOnly: false, serverName: "self" });
  }
  if (typeof deleteRoutine === "function") {
    registry.register("routine_delete", {
      name: "routine_delete",
      description: "ลบงานตั้งเวลาตาม id",
      parameters: {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
        additionalProperties: false,
      },
    }, async (args = {}) => {
      const id = String(args.id || "").trim();
      if (!id) return fail("กรุณาระบุ id");
      await deleteRoutine(id);
      await onRoutinesChanged?.({ id, deleted: true });
      return JSON.stringify({ ok: true, deleted: true, id });
    }, { kind: "self", readOnly: false, serverName: "self" });
  }

  // 6-8. Skills
  if (typeof listSkills === "function") {
    registry.register("skill_list", {
      name: "skill_list",
      description: "ดูทักษะทั้งหมดในคลัง",
      parameters: { type: "object", properties: {}, additionalProperties: false },
    }, async () => {
      const rows = await listSkills();
      const list = Array.isArray(rows) ? rows : (rows?.skills || []);
      return JSON.stringify({ ok: true, count: list.length, skills: list.map(summarizeSkill) });
    }, { kind: "local", readOnly: true });
  }
  if (typeof createSkill === "function") {
    registry.register("skill_save", {
      name: "skill_save",
      description: "สร้างหรือแก้ไขทักษะในคลัง",
      parameters: {
        type: "object",
        properties: {
          id: { type: "string" },
          name: { type: "string" },
          slug: { type: "string", description: "a-z0-9- สำหรับ /slug" },
          description: { type: "string" },
          instructions: { type: "string" },
        },
        required: ["name", "instructions"],
        additionalProperties: false,
      },
    }, async (args = {}) => {
      const payload = {
        name: args.name,
        slug: args.slug,
        description: args.description || "",
        instructions: args.instructions,
        enabled: true,
      };
      let targetId = String(args.id || "").trim();
      if (!targetId && args.slug && typeof listSkills === "function" && typeof updateSkill === "function") {
        const existing = await listSkills();
        const list = Array.isArray(existing) ? existing : (existing?.skills || []);
        const match = list.find(s => s.slug === String(args.slug).trim().toLowerCase());
        if (match) targetId = match.id;
      }
      const res = targetId && typeof updateSkill === "function"
        ? await updateSkill(targetId, payload)
        : await createSkill(payload);
      const skill = res?.skill || res;
      await onSkillsChanged?.(skill);
      return JSON.stringify({ ok: true, updated: Boolean(targetId), skill: summarizeSkill(skill) });
    }, { kind: "self", readOnly: false, serverName: "self" });
  }
  if (typeof deleteSkill === "function") {
    registry.register("skill_delete", {
      name: "skill_delete",
      description: "ลบทักษะตาม id",
      parameters: {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
        additionalProperties: false,
      },
    }, async (args = {}) => {
      const id = String(args.id || "").trim();
      if (!id) return fail("กรุณาระบุ id");
      await deleteSkill(id);
      await onSkillsChanged?.({ id, deleted: true });
      return JSON.stringify({ ok: true, deleted: true, id });
    }, { kind: "self", readOnly: false, serverName: "self" });
  }

  // 9-10. Background Jobs
  if (typeof listJobs === "function") {
    registry.register("job_list", {
      name: "job_list",
      description: "ดูงานเบื้องหลังล่าสุด",
      parameters: { type: "object", properties: {}, additionalProperties: false },
    }, async () => {
      const rows = await listJobs();
      const list = Array.isArray(rows) ? rows : (rows?.jobs || []);
      return JSON.stringify({ ok: true, count: list.length, jobs: list.slice(0, 10).map(summarizeJob) });
    }, { kind: "local", readOnly: true });
  }
  if (typeof startJob === "function") {
    registry.register("job_start", {
      name: "job_start",
      description: "เริ่มงานเบื้องหลังสำหรับงานยาว",
      parameters: {
        type: "object",
        properties: { title: { type: "string" }, prompt: { type: "string" } },
        required: ["title", "prompt"],
        additionalProperties: false,
      },
    }, async (args = {}) => {
      const res = await startJob({ title: args.title, prompt: args.prompt });
      const job = res?.job || res;
      await onJobsChanged?.(job);
      return JSON.stringify({ ok: true, job: summarizeJob(job) });
    }, { kind: "self", readOnly: false, serverName: "self" });
  }
}
