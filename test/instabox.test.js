import test from "node:test";
import assert from "node:assert/strict";
import { createInstaboxProvider, INSTABOX_BASE } from "../src/compute-instabox.js";
import { readComputeConfig } from "../src/compute.js";

const KEY = "ibk_test_secret_key_value";
const FREE_TIER = {
  id: "m_agrjlusd2uvraoocvrsdikyw2i",
  name: "sydear",
  template: "agent-browser",
  metadata: {},
  autoSuspendAfterSeconds: 1800,
  state: "running",
};

function json(body, status = 200) {
  return Response.json(body, { status });
}

function createMock({ machines = [], handlers = {} } = {}) {
  const calls = [];
  let list = machines.map(m => ({ ...m }));
  const operations = new Map();

  const fetchImpl = async (url, opts = {}) => {
    calls.push({ url, method: opts.method || "GET", opts });
    assert.equal(opts.headers["X-API-Key"], KEY);
    assert.equal(opts.headers.Authorization, undefined);
    const path = url.slice(INSTABOX_BASE.length);
    if (opts.signal?.aborted) throw opts.signal.reason;

    if (handlers[path]) return handlers[path]({ path, opts, list, operations, calls });

    if (path.startsWith("/v1/machines?") && (!opts.method || opts.method === "GET"))
      return json({ machines: list, nextCursor: null });

    if (path === "/v1/machines" && opts.method === "POST") {
      const created = {
        id: "m_created000000000000000001",
        name: "sydear-agent",
        metadata: { sydear: "agent" },
        state: "running",
      };
      list = [created];
      return json({ id: "op_create", machineId: created.id, state: "queued" }, 202);
    }

    const machineMatch = path.match(/^\/v1\/machines\/([^/?]+)$/);
    if (machineMatch && (!opts.method || opts.method === "GET")) {
      const found = list.find(m => m.id === decodeURIComponent(machineMatch[1]));
      return found ? json(found) : json({ error: { code: "not_found" } }, 404);
    }

    const opMatch = path.match(/^\/v1\/operations\/([^/?]+)/);
    if (opMatch) {
      const id = decodeURIComponent(opMatch[1]);
      const op = operations.get(id) || { id, state: "succeeded" };
      return json(op);
    }

    const life = path.match(/^\/v1\/machines\/([^/]+)\/(wake|resume|start|suspend)$/);
    if (life && opts.method === "POST") {
      const id = decodeURIComponent(life[1]);
      const action = life[2];
      const machine = list.find(m => m.id === id);
      if (!machine) return json({ error: { code: "not_found" } }, 404);
      if (action === "suspend") {
        machine.state = "suspended";
        operations.set("op_pause", { id: "op_pause", machineId: id, state: "succeeded" });
        return json({ id: "op_pause", machineId: id, state: "queued" }, 202);
      }
      machine.state = "running";
      if (action === "wake") return json(machine);
      const opId = "op_" + action;
      operations.set(opId, { id: opId, machineId: id, state: "succeeded" });
      return json({ id: opId, machineId: id, state: "queued" }, 202);
    }

    if (path.endsWith("/exec"))
      return json({ stdout: "ok\n", stderr: "", exitCode: 0, timedOut: false, truncated: false });

    return json({ error: { code: "not_found" } }, 404);
  };

  return {
    calls,
    fetchImpl,
    operations,
    get machines() { return list; },
    setMachines(next) { list = next.map(m => ({ ...m })); },
    postedCreate() {
      return calls.filter(c => c.url === INSTABOX_BASE + "/v1/machines" && c.method === "POST");
    },
    posted(suffix) {
      return calls.filter(c => c.url.endsWith(suffix) && c.method === "POST");
    },
  };
}

function provider(mock, extra = {}) {
  return createInstaboxProvider({
    apiKey: KEY,
    fetchImpl: mock.fetchImpl,
    timeoutMs: 200,
    pollMs: 1,
    autoPauseMinutes: 0,
    ...extra,
  });
}

test("readComputeConfig wires optional machine id/name and disables auto-pause by default", () => {
  const cfg = readComputeConfig({
    SYDEAR_COMPUTE_PROVIDER: "instabox",
    INSTABOX_API_KEY: KEY,
    INSTABOX_MACHINE_ID: FREE_TIER.id,
    INSTABOX_MACHINE_NAME: "sydear",
  });
  assert.equal(cfg.machineId, FREE_TIER.id);
  assert.equal(cfg.machineName, "sydear");
  assert.equal(cfg.autoPauseMinutes, 0);
  assert.equal(readComputeConfig({}).autoPauseMinutes, 0);
});

test("reuses the only free-tier machine named sydear without creating another", async () => {
  const mock = createMock({ machines: [{ ...FREE_TIER, state: "running" }] });
  const box = provider(mock);
  const snap = await box.status();
  assert.equal(snap.state, "running");
  assert.equal(snap.machineId, FREE_TIER.id);
  const woke = await box.wake();
  assert.equal(woke.state, "running");
  assert.equal(mock.postedCreate().length, 0);
  const execed = await box.exec("uname -a");
  assert.equal(execed.stdout, "ok\n");
  assert.equal(mock.posted("/suspend").length, 0);
});

test("INSTABOX_MACHINE_ID selects the exact machine and fails cleanly when missing", async () => {
  const other = { id: "m_other00000000000000000001", name: "other", metadata: {}, state: "running" };
  const mock = createMock({ machines: [{ ...FREE_TIER }, other] });
  const box = provider(mock, { machineId: other.id });
  const snap = await box.status();
  assert.equal(snap.machineId, other.id);
  assert.equal((await box.wake()).state, "running");
  assert.equal(mock.postedCreate().length, 0);

  const missing = provider(mock, { machineId: "m_does_not_exist" });
  await assert.rejects(missing.status(), err => {
    assert.equal(err.kind, "unavailable");
    assert.match(err.message, /INSTABOX_MACHINE_ID/);
    assert.match(err.message, /ไม่สร้างเครื่องใหม่/);
    return true;
  });
  await assert.rejects(missing.wake(), err => err.kind === "unavailable" && /INSTABOX_MACHINE_ID/.test(err.message));
  assert.equal(mock.postedCreate().length, 0);
});

test("INSTABOX_MACHINE_NAME matches before falling back to the single-machine reuse", async () => {
  const named = { id: "m_named000000000000000000001", name: "lab-box", metadata: {}, state: "running" };
  const mock = createMock({
    machines: [{ ...FREE_TIER }, named],
  });
  const box = provider(mock, { machineName: "lab-box" });
  assert.equal((await box.status()).machineId, named.id);
});

test("multiple machines with no match asks for INSTABOX_MACHINE_ID instead of creating", async () => {
  const mock = createMock({
    machines: [
      { id: "m_one", name: "alpha", metadata: {}, state: "running" },
      { id: "m_two", name: "beta", metadata: {}, state: "suspended" },
    ],
  });
  const box = provider(mock);
  await assert.rejects(box.wake(), err => {
    assert.equal(err.kind, "unavailable");
    assert.match(err.message, /INSTABOX_MACHINE_ID/);
    assert.match(err.message, /หลายเครื่อง/);
    return true;
  });
  assert.equal(mock.postedCreate().length, 0);
});

test("creates a machine only when the account has none", async () => {
  const mock = createMock({ machines: [] });
  const box = provider(mock);
  assert.equal((await box.status()).state, "stopped");
  const woke = await box.wake();
  assert.equal(woke.state, "running");
  assert.equal(mock.postedCreate().length, 1);
});

test("wake 409 operation_conflict polls /v1/operations/{id} until success", async () => {
  const suspended = {
    ...FREE_TIER,
    state: "suspended",
    autoSuspendedAt: "2026-12-22T01:00:00Z",
  };
  const mock = createMock({
    machines: [suspended],
    handlers: {
      ["/v1/machines/" + FREE_TIER.id + "/wake"]: ({ list, operations }) => {
        operations.set("op_resume_queued", { id: "op_resume_queued", machineId: FREE_TIER.id, state: "queued" });
        return json({
          error: { code: "operation_conflict", retryable: true, operationId: "op_resume_queued" },
        }, 409);
      },
      "/v1/operations/op_resume_queued?wait=25s": ({ list, operations }) => {
        const op = operations.get("op_resume_queued");
        if (op.state === "queued") {
          op.state = "succeeded";
          const machine = list.find(m => m.id === FREE_TIER.id);
          machine.state = "running";
          return json({ ...op, state: "queued" });
        }
        return json(op);
      },
    },
  });
  const box = provider(mock, { timeoutMs: 500 });
  const woke = await box.wake();
  assert.equal(woke.state, "running");
  assert.ok(mock.calls.some(c => c.url.includes("/v1/operations/op_resume_queued")));
  assert.equal(mock.postedCreate().length, 0);
});

test("resume/start/suspend 409 with operationId also polls the queued operation", async () => {
  const mock = createMock({
    machines: [{ ...FREE_TIER, state: "suspended" }],
    handlers: {
      ["/v1/machines/" + FREE_TIER.id + "/resume"]: ({ list, operations }) => {
        operations.set("op_resume_conflict", { id: "op_resume_conflict", state: "succeeded", machineId: FREE_TIER.id });
        const machine = list.find(m => m.id === FREE_TIER.id);
        if (machine) machine.state = "running";
        return json({
          error: { code: "operation_conflict", retryable: true, operationId: "op_resume_conflict" },
        }, 409);
      },
    },
  });
  const box = provider(mock, { timeoutMs: 500 });
  mock.setMachines([{ ...FREE_TIER, state: "suspended" }]);
  const woke = await box.wake();
  assert.equal(woke.state, "running");
  assert.ok(mock.calls.some(c => c.url.includes("/v1/operations/op_resume_conflict")));
});

test("slow queued wake returns pending state with operationId instead of throwing", async () => {
  const mock = createMock({
    machines: [{ ...FREE_TIER, state: "suspended", autoSuspendedAt: "2026-12-22T01:00:00Z" }],
    handlers: {
      ["/v1/machines/" + FREE_TIER.id + "/wake"]: () => json({
        error: { code: "operation_conflict", retryable: true, operationId: "op_slow_wake" },
      }, 409),
      "/v1/operations/op_slow_wake?wait=25s": () => json({
        id: "op_slow_wake", machineId: FREE_TIER.id, state: "queued",
      }),
    },
  });
  const box = provider(mock, { timeoutMs: 40, pollMs: 5 });
  const woke = await box.wake();
  assert.equal(woke.ok, false);
  assert.equal(woke.pending, true);
  assert.equal(woke.operationId, "op_slow_wake");
  assert.equal(woke.machineId, FREE_TIER.id);
  assert.match(woke.message, /คิวของ InstaBox/);
  assert.equal(woke.state, "starting");
});

test("slow queued pause returns pending suspend status instead of a timeout crash", async () => {
  const mock = createMock({
    machines: [{ ...FREE_TIER, state: "running" }],
    handlers: {
      ["/v1/machines/" + FREE_TIER.id + "/suspend"]: () => json({
        id: "op_slow_pause", machineId: FREE_TIER.id, state: "queued",
      }, 202),
      "/v1/operations/op_slow_pause?wait=25s": () => json({
        id: "op_slow_pause", machineId: FREE_TIER.id, state: "queued",
      }),
    },
  });
  const box = provider(mock, { timeoutMs: 40, pollMs: 5 });
  const paused = await box.pause();
  assert.equal(paused.pending, true);
  assert.equal(paused.operationId, "op_slow_pause");
  assert.equal(paused.machineId, FREE_TIER.id);
  assert.match(paused.detail, /คิวของ InstaBox/);
});

test("wake of a still-starting machine returns pending instead of a hard timeout", async () => {
  const mock = createMock({
    machines: [{ ...FREE_TIER, state: "starting" }],
  });
  const box = provider(mock, { timeoutMs: 40, pollMs: 5 });
  const woke = await box.wake();
  assert.equal(woke.pending, true);
  assert.equal(woke.machineId, FREE_TIER.id);
  assert.match(woke.detail, /ยังไม่พร้อมใช้งาน/);
});
