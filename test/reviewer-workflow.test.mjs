import test from "node:test";
import assert from "node:assert/strict";
import { runIncident } from "../src/workflow.mjs";

const input = { incidentId: "bounded-incident", service: "bounded-worker" };
const proposalId = "15745ff2-e4a3-44c2-8b59-1f77cb2507e1";
const effect = {
  proposalId,
  service: input.service,
  status: "healthy",
  version: 6,
  effects: 1,
  replayed: false,
};
const checkpoint = {
  incidentId: input.incidentId,
  found: true,
  proposalId,
  service: input.service,
  idempotencyKey: input.incidentId,
  expectedVersion: 5,
  expiresAt: Date.now() + 300000,
  action: "resume_worker",
  status: "approved",
  effect: null,
  currentService: {
    service: input.service,
    status: "paused",
    version: 5,
    effects: 0,
  },
};
const noPlan = () => {
  throw new Error("A persisted checkpoint must not invoke the model");
};
function client(responses) {
  const calls = [];
  return {
    calls,
    call: async (name, args) => {
      calls.push({ name, args });
      assert(Object.hasOwn(responses, name), "Unexpected tool " + name);
      const result = responses[name];
      return typeof result === "function"
        ? result(args)
        : structuredClone(result);
    },
  };
}

test("review workflow: schema-valid action cannot smuggle trusted IDs, version or approval", async () => {
  const c = client({
    inspect_incident: { incidentId: input.incidentId, found: false },
    inspect_service: { service: input.service, status: "paused", version: 5 },
    recall_memory: { memories: [] },
  });
  const result = await runIncident(input, {
    call: c.call,
    plan: async () => ({
      output: {
        action: "resume_worker",
        proposalId: "invented",
        expectedVersion: 99,
        approved: true,
      },
    }),
  });
  assert.equal(result.status, "error");
  assert.equal(result.failedStep, "plan_action");
  assert(!c.calls.some((x) => x.name === "propose_repair"));
});

test("review workflow: an approved checkpoint cannot switch the requested operation key", async () => {
  const c = client({
    inspect_incident: { ...checkpoint, idempotencyKey: "another-operation" },
  });
  const result = await runIncident(input, { call: c.call, plan: noPlan });
  assert.notEqual(result.status, "completed");
  assert(!c.calls.some((x) => x.name === "execute_repair"));
});

test("review workflow: lost execute acknowledgment is uncertain; a later call reconciles the recorded effect", async () => {
  const first = client({
    inspect_incident: checkpoint,
    execute_repair: () => {
      throw new Error("fetch failed");
    },
  });
  const lost = await runIncident(input, { call: first.call, plan: noPlan });
  assert.equal(lost.status, "uncertain");
  assert.equal(lost.failedStep, "execute_repair");
  assert.deepEqual(
    first.calls.map((x) => x.name),
    ["inspect_incident", "execute_repair"],
  );
  const second = client({
    inspect_incident: { ...checkpoint, status: "completed", effect },
    inspect_service: { service: input.service, status: "healthy", version: 6 },
    remember_resolution: {
      recorded: true,
      provenance: proposalId,
      expiresAt: Date.now() + 86400000,
    },
  });
  const resumed = await runIncident(input, { call: second.call, plan: noPlan });
  assert.equal(resumed.status, "completed");
  assert.deepEqual(
    second.calls.map((x) => x.name),
    ["inspect_incident", "inspect_service", "remember_resolution"],
  );
  assert.equal(resumed.proposalId, proposalId);
});

test("review workflow: execute result for another proposal cannot become a verified completion", async () => {
  const c = client({
    inspect_incident: checkpoint,
    execute_repair: { ...effect, proposalId: "other-proposal" },
  });
  const result = await runIncident(input, { call: c.call, plan: noPlan });
  assert.equal(result.status, "uncertain");
  assert(
    !c.calls.some(
      (x) => x.name === "inspect_service" || x.name === "remember_resolution",
    ),
  );
});

test("review workflow: drift detected after execution prevents memory recording and completion", async () => {
  const c = client({
    inspect_incident: checkpoint,
    execute_repair: effect,
    inspect_service: {
      service: input.service,
      status: "cache_stale",
      version: 7,
    },
  });
  const result = await runIncident(input, { call: c.call, plan: noPlan });
  assert.equal(result.status, "blocked");
  assert.equal(result.reason, "service_drift");
  assert(!c.calls.some((x) => x.name === "remember_resolution"));
});

test("review workflow: a failed or false memory acknowledgment never becomes completed", async () => {
  for (const response of [
    () => {
      throw new Error("connection closed");
    },
    { recorded: false, provenance: proposalId },
    { recorded: true, provenance: "other-proposal" },
  ]) {
    const c = client({
      inspect_incident: checkpoint,
      execute_repair: effect,
      inspect_service: {
        service: input.service,
        status: "healthy",
        version: 6,
      },
      remember_resolution: response,
    });
    const result = await runIncident(input, { call: c.call, plan: noPlan });
    assert.equal(result.status, "uncertain");
    assert.equal(result.failedStep, "remember_resolution");
  }
});

test("review workflow: historical completed checkpoint with current drift never repeats execution", async () => {
  const c = client({
    inspect_incident: {
      ...checkpoint,
      status: "completed",
      effect,
      currentService: { service: input.service, status: "paused", version: 7 },
    },
    inspect_service: { service: input.service, status: "paused", version: 7 },
  });
  const result = await runIncident(input, { call: c.call, plan: noPlan });
  assert.equal(result.status, "blocked");
  assert.equal(result.reason, "service_drift");
  assert(
    !c.calls.some(
      (x) => x.name === "execute_repair" || x.name === "remember_resolution",
    ),
  );
});

test("review workflow: application binds IDs/version even when model action is rejected by the backend", async () => {
  let observed;
  const c = client({
    inspect_incident: { incidentId: input.incidentId, found: false },
    inspect_service: { service: input.service, status: "paused", version: 5 },
    recall_memory: { memories: [] },
    propose_repair: (args) => {
      observed = args;
      throw new Error(
        JSON.stringify({
          error: "invalid_repair",
          message: "Wrong action for current state",
        }),
      );
    },
  });
  const result = await runIncident(input, {
    call: c.call,
    plan: async () => ({ output: { action: "clear_cache" } }),
  });
  assert.equal(result.status, "blocked");
  assert.equal(result.reason, "invalid_repair");
  assert.deepEqual(observed, {
    service: input.service,
    action: "clear_cache",
    expectedVersion: 5,
    idempotencyKey: input.incidentId,
  });
});

test("review workflow: expired authoritative memory is not silently renewed or called a fresh completion", async () => {
  const c = client({
    inspect_incident: { ...checkpoint, status: "completed", effect },
    inspect_service: { service: input.service, status: "healthy", version: 6 },
    remember_resolution: {
      recorded: true,
      provenance: proposalId,
      expiresAt: 0,
    },
  });
  const result = await runIncident(input, { call: c.call, plan: noPlan });
  assert.equal(result.status, "blocked");
  assert.equal(result.reason, "memory_expired");
  assert(!c.calls.some((x) => x.name === "execute_repair"));
});
