// InstaBox ComputeProvider adapter (Stage 3.1).
// Official HTTP contract (docs + OpenAPI, checked 2026-12-22):
//   Base: https://api.instabox.sh
//   Auth: header `X-API-Key: <INSTABOX_API_KEY>` where the key is `ibk_...`
//   Env: INSTABOX_API_KEY. Never logged, never sent to the guest, never
//   forwarded as Authorization Bearer.
//   Optional: INSTABOX_MACHINE_ID, INSTABOX_MACHINE_NAME (default sydear-agent).
//   GET  /v1/machines                      list
//   POST /v1/machines                      create (Idempotency-Key) -> 202 operation
//   GET  /v1/machines/{id}                 status (does not wake)
//   POST /v1/machines/{id}/wake            idle-suspend wake, no Idempotency-Key
//   POST /v1/machines/{id}/resume          manual pause -> running (Idempotency-Key)
//   POST /v1/machines/{id}/start           stopped -> running (Idempotency-Key)
//   POST /v1/machines/{id}/suspend         pause (Idempotency-Key)
//   GET  /v1/operations/{id}?wait=25s      poll lifecycle operations
//   POST /v1/machines/{id}/exec            { cmd, cwd?, timeoutSeconds }
//   GET  /v1/machines/{id}/files/content?path=
//   PUT  /v1/machines/{id}/files?path=&parents=true   raw bytes
//   POST /v1/machines/{id}/desktop         { action: start|status }
// Screenshot has no dedicated HTTP route: start desktop, capture on DISPLAY=:1
// to a workspace PNG, then download bytes. Exec stdout is UTF-8 so binary
// capture goes through the file API.
//
// Live free-tier notes:
//   - A single existing machine is reused even when its name is not sydear-agent.
//   - POST /wake (and other lifecycle ops) may return 409 operation_conflict
//     with error.operationId while a resume is already queued; poll that op.
//   - Do not auto-pause after commands. InstaBox idle-suspends after
//     autoSuspendAfterSeconds (typically 1800). pause() stays explicit.

import { computeError, normalizeWorkspacePath, COMPUTE_WORKSPACE, registerComputeProvider } from "./compute.js";
import { redactSecrets } from "./secrets.js";
import { anySignal, createTimeoutSignal, envTimeouts } from "./timeouts.js";

export const INSTABOX_BASE = "https://api.instabox.sh";
export const DEFAULT_MACHINE_NAME = "sydear-agent";
const OUTPUT_CAP = 16_000;
const PAUSE_WAIT_MS = 5_000;
const WAKE_PENDING_MESSAGE = "เครื่องกำลังปลุกอยู่ในคิวของ InstaBox (ยังไม่พร้อมใช้งาน) ลองสั่งใหม่ในอีกสักครู่";
const PAUSE_PENDING_MESSAGE = "ส่งคำขอพักเครื่องแล้ว งานพักอยู่ในคิวของ InstaBox";
const MISSING_MACHINE_ID_MESSAGE = "ไม่พบเครื่อง InstaBox ตามรหัสเครื่อง (INSTABOX_MACHINE_ID) ที่ตั้งไว้ กรุณาตรวจสอบรหัส m_... ในแดชบอร์ด InstaBox ระบบจะไม่สร้างเครื่องใหม่ให้อัตโนมัติ";
const MULTIPLE_MACHINES_MESSAGE = "พบบัญชี InstaBox มีหลายเครื่องและไม่พบเครื่องที่ตรงกับชื่อที่ตั้งไว้ กรุณาระบุรหัสเครื่อง m_... ของเครื่องที่ต้องการใช้งานในช่องรหัสเครื่อง (INSTABOX_MACHINE_ID)";

function mapState(state) {
  if (state === "running") return "running";
  if (state === "creating" || state === "starting" || state === "resuming") return "starting";
  if (state === "suspended" || state === "suspending") return "paused";
  if (state === "stopped" || state === "stopping") return "stopped";
  return "unavailable";
}

function classifyInstabox(status, body, extras) {
  const code = body?.error?.code || "";
  if (status === 401 || /key|unauthenticated/.test(code))
    return computeError("auth", "คีย์ InstaBox ไม่ถูกต้องหรือหมดอายุ กรุณาตรวจสอบคีย์ InstaBox อีกครั้ง", extras);
  if (status === 402 || status === 429 || /quota|credit|spend/.test(code))
    return computeError("quota", "โควตาหรือเครดิต InstaBox ไม่พอ ตรวจแพ็กเกจแล้วลองใหม่", extras);
  if (status === 404) return computeError("unavailable", "ไม่พบเครื่อง InstaBox ที่ระบุ", extras);
  if (status === 409) return computeError("unavailable", "เครื่องยังไม่พร้อม ลองปลุกหรือรอสักครู่", extras);
  return computeError("network", `InstaBox ตอบกลับผิดพลาด (${status})`, extras);
}

function conflictOperationId(status, body) {
  if (status !== 409 || !body) return "";
  const operationId = body.error?.operationId || body.operationId || "";
  if (!operationId) return "";
  const code = body.error?.code || body.code || "";
  const retryable = body.error?.retryable === true || body.retryable === true;
  if (code === "operation_conflict" || retryable || operationId) return String(operationId);
  return "";
}

function lifecycleOperationId(body, status) {
  if (!body) return "";
  if (body.operationId) return String(body.operationId);
  if (typeof body.id === "string" && body.id.startsWith("op_")) return body.id;
  if (status === 202 && body.id) return String(body.id);
  return "";
}

function matchesName(machine, wantedName) {
  if (!machine) return false;
  if (machine.name === wantedName) return true;
  if (machine.name === DEFAULT_MACHINE_NAME) return true;
  if (machine.metadata?.sydear === "agent") return true;
  return false;
}

export function createInstaboxProvider({
  apiKey = "",
  machineId = "",
  machineName = "",
  fetchImpl = globalThis.fetch,
  baseUrl = INSTABOX_BASE,
  workspace = COMPUTE_WORKSPACE,
  timeoutMs = envTimeouts().toolMs,
  autoPauseMinutes = 0,
  pollMs = 300,
  now = () => Date.now(),
} = {}) {
  const extras = [apiKey].filter(Boolean);
  const configuredId = String(machineId || "").trim();
  const wantedName = String(machineName || "").trim() || DEFAULT_MACHINE_NAME;
  let currentId = configuredId;
  let lastActive = now();
  let pauseTimer = null;
  let lastOperationId = "";

  function requireKey() {
    if (!apiKey) throw computeError("not_configured", "ยังไม่ได้กรอกคีย์ InstaBox");
  }

  function touch() {
    lastActive = now();
    schedulePause();
  }

  function schedulePause() {
    if (pauseTimer) clearTimeout(pauseTimer);
    // Default is off: InstaBox free-tier idle auto-suspend handles pausing.
    if (!autoPauseMinutes || autoPauseMinutes <= 0) return;
    pauseTimer = setTimeout(() => {
      pause().catch(() => {});
    }, autoPauseMinutes * 60_000);
    pauseTimer.unref?.();
  }

  function pendingResult({ state, operationId, machineId: id, message, detail }) {
    const text = message || detail || WAKE_PENDING_MESSAGE;
    return {
      ok: false,
      pending: true,
      provider: "instabox",
      state,
      hasDesktop: true,
      operationId: operationId || lastOperationId || "",
      machineId: id || currentId || "",
      detail: text,
      message: text,
    };
  }

  async function request(path, {
    method = "GET", body, headers = {}, signal, raw = false, timeout = timeoutMs,
  } = {}) {
    requireKey();
    const timer = createTimeoutSignal(timeout, "เครื่องใช้เวลานานเกินกำหนด ลองใหม่หรือพักเครื่อง");
    const combined = anySignal([timer.signal, signal]);
    if (combined?.aborted) {
      timer.clear();
      throw combined.reason || computeError("timeout", "เครื่องใช้เวลานานเกินกำหนด ลองใหม่หรือพักเครื่อง", extras);
    }
    let res;
    try {
      res = await fetchImpl(baseUrl.replace(/\/+$/, "") + path, {
        method,
        redirect: "error",
        credentials: "omit",
        referrerPolicy: "no-referrer",
        headers: {
          "X-API-Key": apiKey,
          ...(body && !raw ? { "Content-Type": "application/json" } : {}),
          ...headers,
        },
        body: body == null ? undefined : (raw ? body : JSON.stringify(body)),
        signal: combined,
      });
    } catch (err) {
      timer.clear();
      if (signal?.aborted) throw err;
      if (timer.signal.aborted)
        throw computeError("timeout", "เครื่องใช้เวลานานเกินกำหนด ลองใหม่หรือพักเครื่อง", extras);
      throw computeError("network", "เชื่อมต่อ InstaBox ไม่สำเร็จ ตรวจเน็ตหรือ CORS แล้วลองใหม่", extras);
    }
    timer.clear();
    if (res.status >= 300 && res.status < 400)
      throw computeError("network", "InstaBox ตอบเปลี่ยนเส้นทาง ซึ่งระบบไม่ส่งคีย์ต่อให้", extras);
    return res;
  }

  async function readJson(res) {
    try { return await res.json(); }
    catch { return {}; }
  }

  async function expectOk(res) {
    if (res.ok) return res;
    throw classifyInstabox(res.status, await readJson(res), extras);
  }

  function idempotency() {
    return { "Idempotency-Key": globalThis.crypto?.randomUUID?.() || String(Date.now()) + Math.random() };
  }

  async function waitOperation(operationId, signal, { budgetMs = timeoutMs } = {}) {
    lastOperationId = operationId;
    const deadline = now() + Math.max(1, budgetMs);
    let lastState = "queued";
    while (now() < deadline) {
      signal?.throwIfAborted();
      const remaining = Math.max(1, deadline - now());
      let res;
      try {
        res = await request("/v1/operations/" + encodeURIComponent(operationId) + "?wait=25s", {
          signal, timeout: remaining,
        });
      } catch (err) {
        if (err?.kind === "timeout")
          return { pending: true, operationId, state: lastState };
        throw err;
      }
      if (!res.ok) throw classifyInstabox(res.status, await readJson(res), extras);
      const op = await readJson(res);
      lastState = op.state || lastState;
      if (op.state === "succeeded") return { pending: false, op, operationId, state: "succeeded" };
      if (op.state === "failed")
        throw classifyInstabox(500, op.error || {}, extras);
      const waitMore = deadline - now();
      if (waitMore <= 0) break;
      await new Promise(r => setTimeout(r, Math.min(pollMs, waitMore)));
    }
    return { pending: true, operationId, state: lastState };
  }

  async function runLifecycle(path, {
    signal, idempotent = false, budgetMs = timeoutMs,
  } = {}) {
    let res;
    try {
      res = await request(path, {
        method: "POST",
        headers: idempotent ? idempotency() : {},
        body: {},
        signal,
        timeout: budgetMs,
      });
    } catch (err) {
      if (err?.kind === "timeout")
        return { pending: true, operationId: lastOperationId, state: "queued", timedOut: true };
      throw err;
    }
    const body = await readJson(res);
    const conflictId = conflictOperationId(res.status, body);
    if (conflictId) return waitOperation(conflictId, signal, { budgetMs });
    if (!res.ok) throw classifyInstabox(res.status, body, extras);
    const operationId = lifecycleOperationId(body, res.status);
    if (operationId) return waitOperation(operationId, signal, { budgetMs });
    return { pending: false, op: body, operationId: "", state: body.state || "" };
  }

  async function getMachine(id = currentId, signal) {
    if (!id) return null;
    const res = await request("/v1/machines/" + encodeURIComponent(id), { signal });
    if (res.status === 404) return null;
    await expectOk(res);
    return readJson(res);
  }

  async function listMachines(signal) {
    const res = await expectOk(await request("/v1/machines?limit=50", { signal }));
    const list = await readJson(res);
    if (Array.isArray(list)) return list;
    return list.machines || [];
  }

  async function findOrRemember(signal) {
    if (configuredId) {
      const direct = await getMachine(configuredId, signal);
      if (direct) {
        currentId = direct.id || configuredId;
        return direct;
      }
      const machines = await listMachines(signal);
      const listed = machines.find(m => m.id === configuredId);
      if (listed) {
        currentId = listed.id;
        return listed;
      }
      throw computeError("unavailable", MISSING_MACHINE_ID_MESSAGE, extras);
    }

    if (currentId) {
      const machine = await getMachine(currentId, signal);
      if (machine) return machine;
    }

    const machines = await listMachines(signal);
    const named = machines.find(m => matchesName(m, wantedName));
    if (named) {
      currentId = named.id;
      return named;
    }
    if (machines.length === 1) {
      currentId = machines[0].id;
      return machines[0];
    }
    if (machines.length > 1)
      throw computeError("unavailable", MULTIPLE_MACHINES_MESSAGE, extras);
    return null;
  }

  async function status(signal) {
    if (!apiKey) {
      return { provider: "instabox", state: "unavailable", hasDesktop: false,
        detail: "ยังไม่ได้กรอกคีย์ InstaBox" };
    }
    try {
      const machine = await findOrRemember(signal);
      if (!machine) {
        return { provider: "instabox", state: "stopped", hasDesktop: true,
          detail: "ยังไม่มีเครื่อง จะสร้างเมื่อปลุกครั้งแรก" };
      }
      const state = mapState(machine.state);
      return {
        provider: "instabox",
        state,
        hasDesktop: true,
        machineId: machine.id,
        detail: state === "running" ? "เครื่องพร้อมใช้งาน" :
          state === "paused" ? "เครื่องพักอยู่" :
          state === "starting" ? "กำลังเปิดเครื่อง" : "เครื่องยังไม่ทำงาน",
      };
    } catch (err) {
      if (err?.kind) throw err;
      throw computeError("network", redactSecrets(err?.message || "ดูสถานะเครื่องไม่สำเร็จ", extras), extras);
    }
  }

  async function wake(signal) {
    requireKey();
    touch();
    try {
      let machine = await findOrRemember(signal);
      if (!machine) {
        const created = await request("/v1/machines", {
          method: "POST",
          headers: idempotency(),
          body: { name: wantedName, templateId: "agent-browser", metadata: { sydear: "agent" } },
          signal,
        });
        const createdBody = await readJson(created);
        if (!created.ok) throw classifyInstabox(created.status, createdBody, extras);
        currentId = createdBody.machineId || currentId;
        const createOpId = lifecycleOperationId(createdBody, created.status);
        if (createOpId) {
          const waited = await waitOperation(createOpId, signal);
          if (waited.pending) {
            return pendingResult({
              state: "starting", operationId: waited.operationId, machineId: currentId,
              message: WAKE_PENDING_MESSAGE,
            });
          }
        }
        machine = await getMachine(currentId, signal);
      }
      if (!machine) throw computeError("unavailable", "สร้างเครื่อง InstaBox ไม่สำเร็จ", extras);
      currentId = machine.id;
      if (machine.state === "running") return status(signal);

      let waited = { pending: false };
      if (machine.state === "suspended" && machine.autoSuspendedAt) {
        waited = await runLifecycle("/v1/machines/" + currentId + "/wake", { signal });
      } else if (machine.state === "suspended" || machine.state === "suspending") {
        waited = await runLifecycle("/v1/machines/" + currentId + "/resume", { signal, idempotent: true });
      } else if (machine.state !== "starting" && machine.state !== "resuming" && machine.state !== "creating") {
        waited = await runLifecycle("/v1/machines/" + currentId + "/start", { signal, idempotent: true });
      }
      if (waited.pending) {
        return pendingResult({
          state: "starting", operationId: waited.operationId, machineId: currentId,
          message: WAKE_PENDING_MESSAGE,
        });
      }

      const readyDeadline = now() + timeoutMs;
      while (now() < readyDeadline) {
        const latest = await getMachine(currentId, signal);
        if (latest?.state === "running") return status(signal);
        await new Promise(r => setTimeout(r, pollMs));
      }
      const latest = await getMachine(currentId, signal).catch(() => null);
      if (latest?.state === "running") return status(signal);
      return pendingResult({
        state: "starting", operationId: lastOperationId, machineId: currentId,
        message: WAKE_PENDING_MESSAGE,
      });
    } catch (err) {
      if (err?.kind === "timeout") {
        return pendingResult({
          state: "starting", operationId: lastOperationId, machineId: currentId,
          message: WAKE_PENDING_MESSAGE,
        });
      }
      throw err;
    }
  }

  async function ensureRunning(signal) {
    const snap = await status(signal);
    if (snap.state === "running") return snap;
    const woke = await wake(signal);
    if (woke?.pending || woke?.state !== "running")
      throw computeError("unavailable", woke?.detail || woke?.message || WAKE_PENDING_MESSAGE, extras);
    return woke;
  }

  async function exec(command, { cwd, timeoutMs: stepTimeout, signal } = {}) {
    requireKey();
    if (!command || typeof command !== "string")
      throw computeError("unsupported", "ต้องระบุคำสั่ง");
    touch();
    await ensureRunning(signal);
    const cap = Math.min(stepTimeout || timeoutMs, timeoutMs, 180_000);
    const timeoutSeconds = Math.max(1, Math.min(600, Math.ceil(cap / 1000)));
    const workdir = cwd ? normalizeWorkspacePath(cwd, workspace) : workspace;
    const res = await request("/v1/machines/" + currentId + "/exec", {
      method: "POST",
      body: { cmd: command, cwd: workdir, timeoutSeconds },
      signal,
      timeout: cap,
    });
    await expectOk(res);
    const result = await readJson(res);
    const stdout = String(result.stdout || "");
    const stderr = String(result.stderr || "");
    const truncated = Boolean(result.truncated) || stdout.length > OUTPUT_CAP || stderr.length > OUTPUT_CAP;
    return {
      exitCode: Number.isFinite(result.exitCode) ? result.exitCode : null,
      stdout: stdout.slice(0, OUTPUT_CAP),
      stderr: stderr.slice(0, OUTPUT_CAP),
      timedOut: Boolean(result.timedOut),
      truncated,
    };
  }

  async function readFile(path, signal) {
    requireKey();
    touch();
    await ensureRunning(signal);
    const resolved = normalizeWorkspacePath(path, workspace);
    const res = await request("/v1/machines/" + currentId + "/files/content?path=" + encodeURIComponent(resolved), { signal });
    await expectOk(res);
    return new Uint8Array(await res.arrayBuffer());
  }

  async function writeFile(path, data, signal) {
    requireKey();
    touch();
    await ensureRunning(signal);
    const resolved = normalizeWorkspacePath(path, workspace);
    const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
    const res = await request("/v1/machines/" + currentId + "/files?path=" +
      encodeURIComponent(resolved) + "&parents=true", {
      method: "PUT",
      raw: true,
      headers: { "Content-Type": "application/octet-stream" },
      body: bytes,
      signal,
    });
    await expectOk(res);
  }

  async function screenshot(signal) {
    requireKey();
    touch();
    const snap = await status(signal);
    if (snap.state !== "running") return null;
    const desk = await request("/v1/machines/" + currentId + "/desktop", {
      method: "POST", body: { action: "status" }, signal,
    });
    if (!desk.ok) return null;
    let info = await readJson(desk);
    if (!info.installed) return null;
    if (!info.running) {
      const started = await request("/v1/machines/" + currentId + "/desktop", {
        method: "POST", body: { action: "start", width: 1280, height: 800 }, signal,
      });
      if (!started.ok) return null;
      info = await readJson(started);
      if (!info.running && !info.installed) return null;
    }
    const shot = workspace.replace(/\/+$/, "") + "/.sydear-screenshot.png";
    const captured = await exec(
      "mkdir -p " + workspace + " && (DISPLAY=:1 scrot -o " + shot +
      " || DISPLAY=:1 import -window root " + shot + ")",
      { signal },
    );
    if (captured.exitCode !== 0) return null;
    return readFile(shot, signal);
  }

  async function pause(signal) {
    requireKey();
    if (pauseTimer) { clearTimeout(pauseTimer); pauseTimer = null; }
    try {
      const machine = await findOrRemember(signal);
      if (!machine) return status(signal);
      currentId = machine.id;
      if (machine.state === "suspended" || machine.state === "stopped") return status(signal);
      const budgetMs = Math.min(timeoutMs, PAUSE_WAIT_MS);
      const waited = await runLifecycle("/v1/machines/" + currentId + "/suspend", {
        signal, idempotent: true, budgetMs,
      });
      if (waited.pending) {
        let snap;
        try { snap = await status(signal); }
        catch { snap = { provider: "instabox", state: mapState(machine.state), hasDesktop: true }; }
        return {
          ...snap,
          ok: false,
          pending: true,
          operationId: waited.operationId || lastOperationId,
          machineId: currentId,
          detail: PAUSE_PENDING_MESSAGE,
          message: PAUSE_PENDING_MESSAGE,
        };
      }
      return status(signal);
    } catch (err) {
      if (err?.kind === "timeout") {
        return pendingResult({
          state: "paused", operationId: lastOperationId, machineId: currentId,
          message: PAUSE_PENDING_MESSAGE,
        });
      }
      throw err;
    }
  }

  return {
    id: "instabox",
    endpoint: INSTABOX_BASE,
    status, wake, exec, readFile, writeFile, screenshot, pause,
  };
}

registerComputeProvider("instabox", createInstaboxProvider);
