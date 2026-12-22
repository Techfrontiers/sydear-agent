// InstaBox ComputeProvider adapter (Stage 3.1).
// Official HTTP contract (docs + OpenAPI, checked 2026-12-22):
//   Base: https://api.instabox.sh
//   Auth: header `X-API-Key: <INSTABOX_API_KEY>` where the key is `ibk_...`
//   Env: INSTABOX_API_KEY. Never logged, never sent to the guest, never
//   forwarded as Authorization Bearer.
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

import { computeError, normalizeWorkspacePath, COMPUTE_WORKSPACE, registerComputeProvider } from "./compute.js";
import { redactSecrets } from "./secrets.js";
import { anySignal, createTimeoutSignal, envTimeouts } from "./timeouts.js";

export const INSTABOX_BASE = "https://api.instabox.sh";
const MACHINE_NAME = "sydear-agent";
const OUTPUT_CAP = 16_000;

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
    return computeError("auth", "คีย์ InstaBox ไม่ถูกต้องหรือหมดอายุ ตรวจ INSTABOX_API_KEY อีกครั้ง", extras);
  if (status === 402 || status === 429 || /quota|credit|spend/.test(code))
    return computeError("quota", "โควตาหรือเครดิต InstaBox ไม่พอ ตรวจแพ็กเกจแล้วลองใหม่", extras);
  if (status === 404) return computeError("unavailable", "ไม่พบเครื่อง InstaBox ที่ระบุ", extras);
  if (status === 409) return computeError("unavailable", "เครื่องยังไม่พร้อม ลองปลุกหรือรอสักครู่", extras);
  return computeError("network", `InstaBox ตอบกลับผิดพลาด (${status})`, extras);
}

export function createInstaboxProvider({
  apiKey = "",
  machineId = "",
  fetchImpl = globalThis.fetch,
  baseUrl = INSTABOX_BASE,
  workspace = COMPUTE_WORKSPACE,
  timeoutMs = envTimeouts().toolMs,
  autoPauseMinutes = 30,
  pollMs = 300,
  now = () => Date.now(),
} = {}) {
  const extras = [apiKey].filter(Boolean);
  let currentId = machineId || "";
  let lastActive = now();
  let pauseTimer = null;

  function requireKey() {
    if (!apiKey) throw computeError("not_configured", "ยังไม่ได้ใส่ INSTABOX_API_KEY");
  }

  function touch() {
    lastActive = now();
    schedulePause();
  }

  function schedulePause() {
    if (pauseTimer) clearTimeout(pauseTimer);
    if (!autoPauseMinutes || autoPauseMinutes <= 0) return;
    pauseTimer = setTimeout(() => {
      pause().catch(() => {});
    }, autoPauseMinutes * 60_000);
    pauseTimer.unref?.();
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

  async function waitOperation(operationId, signal) {
    const deadline = now() + timeoutMs;
    while (now() < deadline) {
      signal?.throwIfAborted();
      const res = await expectOk(await request("/v1/operations/" + operationId + "?wait=25s", { signal }));
      const op = await readJson(res);
      if (op.state === "succeeded") return op;
      if (op.state === "failed")
        throw classifyInstabox(500, op.error || {}, extras);
      await new Promise(r => setTimeout(r, pollMs));
    }
    throw computeError("timeout", "รอเครื่อง InstaBox นานเกินกำหนด", extras);
  }

  async function getMachine(id = currentId, signal) {
    if (!id) return null;
    const res = await request("/v1/machines/" + encodeURIComponent(id), { signal });
    if (res.status === 404) return null;
    await expectOk(res);
    return readJson(res);
  }

  async function findOrRemember(signal) {
    if (currentId) {
      const machine = await getMachine(currentId, signal);
      if (machine) return machine;
    }
    const res = await expectOk(await request("/v1/machines?limit=50", { signal }));
    const list = await readJson(res);
    const found = (list.machines || []).find(m => m.name === MACHINE_NAME || m.metadata?.sydear === "agent");
    if (found) {
      currentId = found.id;
      return found;
    }
    return null;
  }

  async function status(signal) {
    if (!apiKey) {
      return { provider: "instabox", state: "unavailable", hasDesktop: false,
        detail: "ยังไม่ได้ใส่ INSTABOX_API_KEY" };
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
    let machine = await findOrRemember(signal);
    if (!machine) {
      const created = await expectOk(await request("/v1/machines", {
        method: "POST",
        headers: idempotency(),
        body: { name: MACHINE_NAME, templateId: "agent-browser", metadata: { sydear: "agent" } },
        signal,
      }));
      const op = await readJson(created);
      currentId = op.machineId || currentId;
      if (op.id) await waitOperation(op.id, signal);
      machine = await getMachine(currentId, signal);
    }
    if (!machine) throw computeError("unavailable", "สร้างเครื่อง InstaBox ไม่สำเร็จ", extras);
    currentId = machine.id;
    if (machine.state === "running") return status(signal);
    if (machine.state === "suspended" && machine.autoSuspendedAt) {
      await expectOk(await request("/v1/machines/" + currentId + "/wake", { method: "POST", body: {}, signal }));
    } else if (machine.state === "suspended" || machine.state === "suspending") {
      const res = await expectOk(await request("/v1/machines/" + currentId + "/resume", {
        method: "POST", headers: idempotency(), body: {}, signal,
      }));
      const op = await readJson(res);
      if (op.id) await waitOperation(op.id, signal);
    } else if (machine.state !== "starting" && machine.state !== "resuming" && machine.state !== "creating") {
      const res = await expectOk(await request("/v1/machines/" + currentId + "/start", {
        method: "POST", headers: idempotency(), body: {}, signal,
      }));
      const op = await readJson(res);
      if (op.id) await waitOperation(op.id, signal);
    }
    const readyDeadline = now() + timeoutMs;
    while (now() < readyDeadline) {
      const latest = await getMachine(currentId, signal);
      if (latest?.state === "running") return status(signal);
      await new Promise(r => setTimeout(r, pollMs));
    }
    throw computeError("timeout", "ปลุกเครื่องไม่ทันเวลา", extras);
  }

  async function ensureRunning(signal) {
    const snap = await status(signal);
    if (snap.state !== "running") await wake(signal);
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
    const machine = await findOrRemember(signal);
    if (!machine) return status(signal);
    currentId = machine.id;
    if (machine.state === "suspended" || machine.state === "stopped") return status(signal);
    const res = await expectOk(await request("/v1/machines/" + currentId + "/suspend", {
      method: "POST", headers: idempotency(), body: {}, signal,
    }));
    const op = await readJson(res);
    if (op.id) await waitOperation(op.id, signal);
    return status(signal);
  }

  return {
    id: "instabox",
    endpoint: INSTABOX_BASE,
    status, wake, exec, readFile, writeFile, screenshot, pause,
  };
}

registerComputeProvider("instabox", createInstaboxProvider);
