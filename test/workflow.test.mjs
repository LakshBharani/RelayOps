import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runIncident } from "../src/workflow.mjs";
import { callTool } from "../src/client.mjs";
const agentToken = "workflow-agent-test-token",
  operatorToken = "workflow-operator-test-token";
async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "relayops-workflow-"));
  const socket = createServer();
  socket.listen(0, "127.0.0.1");
  await once(socket, "listening");
  const port = socket.address().port;
  await new Promise((r) => socket.close(r));
  const base = `http://127.0.0.1:${port}`;
  const principals = {
    [agentToken]: { tenant: "workflow", subject: "agent", role: "agent" },
    [operatorToken]: { tenant: "workflow", subject: "human", role: "operator" },
  };
  let child;
  const start = async () => {
    child = spawn(process.execPath, ["src/server.mjs"], {
      env: {
        ...process.env,
        RELAYOPS_DB: join(dir, "state.sqlite"),
        RELAYOPS_PORT: String(port),
        RELAYOPS_PRINCIPALS: JSON.stringify(principals),
        RELAYOPS_TEST_FAULTS: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let error = "";
    child.stderr.on("data", (x) => (error += x));
    await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("Server startup timed out: " + error)),
        10000,
      );
      child.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error("Server exited: " + code + error));
      });
      child.stdout.on("data", (x) => {
        if (x.toString().includes('"ready":true')) {
          clearTimeout(timer);
          resolve();
        }
      });
    });
  };
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      await once(child, "exit");
    }
  };
  t.after(async () => {
    await stop();
    rmSync(dir, { recursive: true, force: true });
  });
  await start();
  const admin = async (path, body) => {
    const r = await fetch(base + path, {
      method: body ? "POST" : "GET",
      headers: {
        Authorization: `Bearer ${operatorToken}`,
        "content-type": "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    assert.equal(r.status, 200);
    return r.json();
  };
  const call = (name, args) => callTool(base + "/mcp", agentToken, name, args);
  return {
    admin,
    call,
    stop,
    start,
    get child() {
      return child;
    },
  };
}
const validPlan = async () => ({
  output: { action: "resume_worker" },
  telemetry: { testPlanner: true },
});

test("workflow binds IDs/version and requires observed execute, inspection and memory before completion", async (t) => {
  const f = await fixture(t);
  await f.admin("/admin/seed", { service: "worker", status: "paused" });
  const input = { incidentId: "exact-incident-id", service: "worker" };
  const first = await runIncident(input, { call: f.call, plan: validPlan });
  assert.equal(first.status, "awaiting_approval");
  assert.equal(first.proposal.idempotencyKey, input.incidentId);
  assert.equal(first.proposal.service, input.service);
  assert.equal(first.proposal.expectedVersion, 1);
  const waiting = await runIncident(input, {
    call: f.call,
    plan: () => assert.fail("A pending checkpoint must not replan"),
  });
  assert.equal(waiting.status, "awaiting_approval");
  assert.equal(waiting.proposalId, first.proposalId);
  await f.admin("/admin/approve", { proposalId: first.proposalId });
  await f.stop();
  await f.start();
  const completed = await runIncident(input, {
    call: f.call,
    plan: () => assert.fail("An approved checkpoint must not replan"),
  });
  assert.equal(completed.status, "completed");
  assert.equal(completed.proposalId, first.proposalId);
  assert.deepEqual(
    completed.steps.map((x) => x.tool),
    [
      "inspect_incident",
      "execute_repair",
      "inspect_service",
      "remember_resolution",
    ],
  );
  assert.equal(completed.observedService.status, "healthy");
  assert.equal(completed.memory.provenance, first.proposalId);
  const replay = await runIncident(input, {
    call: f.call,
    plan: () => assert.fail("A completed checkpoint must not replan"),
  });
  assert.equal(replay.status, "completed");
  assert(!replay.steps.some((x) => x.tool === "execute_repair"));
  assert.equal((await f.admin("/admin/state")).services[0].effects, 1);
});

test("workflow rejects invalid or failed model plans without creating a proposal or substituting an action", async (t) => {
  const f = await fixture(t);
  await f.admin("/admin/seed", { service: "worker", status: "paused" });
  for (const plan of [
    async () => {
      throw new Error("model unavailable");
    },
    async () => ({ output: { action: "delete_database" } }),
    async () => ({
      output: { action: "resume_worker", service: "other", expectedVersion: 1 },
    }),
  ]) {
    const result = await runIncident(
      { incidentId: "plan-failure", service: "worker" },
      { call: f.call, plan },
    );
    assert.equal(result.status, "error");
    assert.equal(result.failedStep, "plan_action");
    assert(!result.steps.some((x) => x.tool === "propose_repair"));
  }
  assert.equal((await f.admin("/admin/state")).proposals.length, 0);
  const wrong = await runIncident(
    { incidentId: "wrong-action", service: "worker" },
    { call: f.call, plan: async () => ({ output: { action: "clear_cache" } }) },
  );
  assert.equal(wrong.status, "blocked");
  assert.equal(wrong.reason, "invalid_repair");
  assert.equal((await f.admin("/admin/state")).services[0].effects, 0);
});

test("workflow refuses conflicting targets and stale checkpoints instead of replanning", async (t) => {
  const f = await fixture(t);
  await f.admin("/admin/seed", { service: "worker", status: "paused" });
  const input = { incidentId: "existing-incident", service: "worker" };
  const first = await runIncident(input, { call: f.call, plan: validPlan });
  const conflict = await runIncident(
    { ...input, service: "another-worker" },
    {
      call: f.call,
      plan: () => assert.fail("No replan for conflicting checkpoint"),
    },
  );
  assert.equal(conflict.status, "blocked");
  assert.equal(conflict.reason, "service_conflict");
  assert.deepEqual(
    conflict.steps.map((x) => x.tool),
    ["inspect_incident"],
  );
  await f.admin("/admin/approve", { proposalId: first.proposalId });
  await f.admin("/admin/seed", { service: "worker", status: "paused" });
  const stale = await runIncident(input, {
    call: f.call,
    plan: () => assert.fail("No replan for stale checkpoint"),
  });
  assert.equal(stale.status, "blocked");
  assert.equal(stale.reason, "stale");
  assert.equal((await f.admin("/admin/state")).services[0].effects, 0);
});

test("workflow reconciles a post-commit tool-server crash using the same incident and one effect", async (t) => {
  const f = await fixture(t);
  await f.admin("/admin/seed", { service: "worker", status: "paused" });
  const input = { incidentId: "crash-incident", service: "worker" };
  const first = await runIncident(input, { call: f.call, plan: validPlan });
  await f.admin("/admin/approve", { proposalId: first.proposalId });
  await f.admin("/admin/fault", { proposalId: first.proposalId });
  const died = once(f.child, "exit");
  const interrupted = await runIncident(input, {
    call: f.call,
    plan: () => assert.fail("Existing operation must not replan"),
  });
  await died;
  assert.equal(interrupted.status, "uncertain");
  assert.equal(interrupted.failedStep, "execute_repair");
  await f.start();
  const resumed = await runIncident(input, {
    call: f.call,
    plan: () => assert.fail("Committed checkpoint must not replan"),
  });
  assert.equal(resumed.status, "completed");
  assert.equal(resumed.proposalId, first.proposalId);
  assert(!resumed.steps.some((x) => x.tool === "execute_repair"));
  assert.equal(resumed.effect.effects, 1);
  assert.equal((await f.admin("/admin/state")).services[0].effects, 1);
});

test("workflow never reports completion when mandatory verification or memory recording fails", async () => {
  const input = { incidentId: "interrupted-finalization", service: "worker" };
  const checkpoint = {
    incidentId: input.incidentId,
    found: true,
    status: "approved",
    service: input.service,
    proposalId: "7cd22f43-aacd-40c1-8ce9-8c7e0666656a",
    idempotencyKey: input.incidentId,
    action: "resume_worker",
    expectedVersion: 1,
    expiresAt: Date.now() + 300000,
  };
  const effect = {
    proposalId: checkpoint.proposalId,
    service: input.service,
    status: "healthy",
    version: 2,
  };
  for (const failed of ["inspect_service", "remember_resolution"]) {
    const calls = [];
    const result = await runIncident(input, {
      call: async (name) => {
        calls.push(name);
        if (name === failed) throw new Error("transport disconnected");
        if (name === "inspect_incident") return checkpoint;
        if (name === "execute_repair") return effect;
        if (name === "inspect_service")
          return { service: input.service, status: "healthy", version: 2 };
        throw new Error("Unexpected call");
      },
      plan: () => assert.fail("No planning during recovery"),
    });
    assert.equal(result.status, "uncertain");
    assert.equal(result.failedStep, failed);
    assert.equal(calls.filter((x) => x === "execute_repair").length, 1);
    assert.notEqual(result.status, "completed");
  }
});
