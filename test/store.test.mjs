import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/store.mjs";
const agent = { tenant: "alpha", subject: "agent-a", role: "agent" },
  operator = { tenant: "alpha", subject: "human-a", role: "operator" };
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "relayops-"));
  let now = 1000;
  const store = new Store(join(dir, "state.sqlite"), () => now);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  store.seed(operator, { service: "worker", status: "paused" });
  return { store, setTime: (value) => (now = value) };
}
function proposal(store, key = "incident-1") {
  return store.propose(agent, {
    service: "worker",
    action: "resume_worker",
    expectedVersion: store.inspect(agent, "worker").version,
    idempotencyKey: key,
  });
}
test("approval is external and exact; repeated execution is one logical effect", (t) => {
  const { store } = fixture(t),
    p = proposal(store);
  assert.throws(
    () => store.execute(agent, p.proposalId),
    (e) => e.code === "approval_required",
  );
  assert.throws(
    () => store.approve(agent, p.proposalId),
    (e) => e.code === "forbidden",
  );
  store.approve(operator, p.proposalId);
  const result = store.execute(agent, p.proposalId);
  assert.equal(result.effects, 1);
  assert.equal(store.execute(agent, p.proposalId).replayed, true);
  assert.equal(store.inspect(agent, "worker").effects, 1);
});
test("approval cannot authorize target drift, expiry, or a different requester", (t) => {
  const { store, setTime } = fixture(t),
    p = proposal(store);
  store.approve(operator, p.proposalId);
  assert.throws(
    () => store.execute({ ...agent, subject: "different-agent" }, p.proposalId),
    (e) => e.code === "forbidden",
  );
  store.seed(operator, { service: "worker", status: "paused" });
  assert.throws(
    () => store.execute(agent, p.proposalId),
    (e) => e.code === "stale_version",
  );
  const p2 = proposal(store, "incident-2");
  store.approve(operator, p2.proposalId);
  setTime(301001);
  assert.throws(
    () => store.execute(agent, p2.proposalId),
    (e) => e.code === "expired_approval",
  );
  assert.equal(store.inspect(agent, "worker").effects, 0);
});
test("idempotency keys cannot silently change payloads", (t) => {
  const { store } = fixture(t);
  const p = proposal(store);
  assert.equal(proposal(store).proposalId, p.proposalId);
  assert.throws(
    () =>
      store.propose(agent, {
        service: "worker",
        action: "clear_cache",
        expectedVersion: 1,
        idempotencyKey: "incident-1",
      }),
    (e) => e.code === "idempotency_conflict",
  );
});
test("memory requires verified provenance and matches only same tenant/service/problem while unexpired", (t) => {
  const { store, setTime } = fixture(t),
    p = proposal(store);
  assert.throws(
    () =>
      store.remember(agent, { service: "worker", proposalId: p.proposalId }),
    (e) => e.code === "unverified_memory",
  );
  store.approve(operator, p.proposalId);
  store.execute(agent, p.proposalId);
  store.remember(agent, { service: "worker", proposalId: p.proposalId });
  assert.deepEqual(store.recall(agent, "worker").memories, []);
  store.seed(operator, { service: "worker", status: "paused" });
  assert.equal(
    store.recall(agent, "worker").memories[0].provenance,
    p.proposalId,
  );
  store.seed(
    { ...operator, tenant: "beta" },
    { service: "worker", status: "paused" },
  );
  assert.equal(
    store.recall({ ...agent, tenant: "beta" }, "worker").memories.length,
    0,
  );
  store.seed(operator, { service: "worker", status: "cache_stale" });
  assert.equal(store.recall(agent, "worker").memories.length, 0);
  store.seed(operator, { service: "worker", status: "paused" });
  setTime(86401001);
  assert.equal(store.recall(agent, "worker").memories.length, 0);
});
test("tenant lookup does not reveal foreign proposals", (t) => {
  const { store } = fixture(t),
    p = proposal(store);
  assert.throws(
    () => store.execute({ ...agent, tenant: "beta" }, p.proposalId),
    (e) => e.code === "not_found",
  );
  assert.throws(
    () => store.approve({ ...operator, tenant: "beta" }, p.proposalId),
    (e) => e.code === "not_found",
  );
});
test("memory cannot be written after the repaired service drifts again", (t) => {
  const { store } = fixture(t),
    p = proposal(store);
  store.approve(operator, p.proposalId);
  store.execute(agent, p.proposalId);
  store.seed(operator, { service: "worker", status: "paused" });
  assert.throws(
    () =>
      store.remember(agent, { service: "worker", proposalId: p.proposalId }),
    (e) => e.code === "stale_resolution",
  );
});
