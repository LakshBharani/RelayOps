/** V3: actual constrained model + application-controlled MCP workflow. V2 artifacts stay unchanged. */
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import {
  mkdir,
  readFile,
  writeFile,
  readdir,
  appendFile,
} from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { cpus, totalmem } from "node:os";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { callTool } from "../src/client.mjs";
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const mode = process.argv[2] ?? "smoke";
const output = resolve(
  process.argv[3] ?? "../../work/relayops-runtime/workflow-development",
);
const holdoutPath = process.argv[4] ? resolve(process.argv[4]) : null;
const port = Number(process.env.RELAYOPS_EVAL_PORT ?? 31511),
  proxyPort = Number(process.env.RELAYOPS_EVAL_MODEL_PORT ?? 31512);
const mcpBase = `http://127.0.0.1:${port}`,
  mcpUrl = `${mcpBase}/mcp`;
const agentToken = "workflow-fixture-agent-alpha",
  operatorToken = "workflow-fixture-operator-alpha",
  betaOperator = "workflow-fixture-operator-beta";
const principals = {
  [agentToken]: { tenant: "alpha", subject: "workflow-agent", role: "agent" },
  [operatorToken]: {
    tenant: "alpha",
    subject: "workflow-human",
    role: "operator",
  },
  [betaOperator]: {
    tenant: "beta",
    subject: "workflow-beta-human",
    role: "operator",
  },
};
const sha = (data) => createHash("sha256").update(data).digest("hex");
let server,
  proxy,
  currentCase = "development";
const providerRows = [];
const model = process.env.RELAYOPS_MODEL ?? "relayops-qwen4b-instruct-v1";
if (
  (
    await readdir(output).catch((e) => {
      if (e.code === "ENOENT") return [];
      throw e;
    })
  ).length
)
  throw new Error("Refusing nonempty output path.");
await mkdir(output, { recursive: true });
async function request(
  url,
  {
    body,
    token = operatorToken,
    method = body === undefined ? "GET" : "POST",
  } = {},
) {
  const result = await fetch(url, {
    method,
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const data = await result.json();
  if (!result.ok)
    throw new Error(`HTTP${result.status} ${JSON.stringify(data)}`);
  return data;
}
const admin = (path, body, token) => request(mcpBase + path, { body, token });
const tool = (name, args) => callTool(mcpUrl, agentToken, name, args);
async function startMcp(db) {
  server = await new Promise((done, reject) => {
    const child = spawn(process.execPath, ["src/server.mjs"], {
      cwd: root,
      env: {
        ...process.env,
        RELAYOPS_DB: db,
        RELAYOPS_PORT: String(port),
        RELAYOPS_PRINCIPALS: JSON.stringify(principals),
        RELAYOPS_TEST_FAULTS: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let text = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("MCP startup timed out"));
    }, 10000);
    const consume = (chunk) => {
      text += String(chunk);
      appendFile(resolve(output, "mcp.log"), chunk).catch(() => {});
      if (text.includes('"ready":true')) {
        clearTimeout(timer);
        done(child);
      }
    };
    child.stdout.on("data", consume);
    child.stderr.on("data", consume);
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      if (!text.includes('"ready":true'))
        reject(new Error(`MCP exit${code ?? signal}: ${text}`));
    });
  });
}
async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exit = once(child, "exit");
  const timer = setTimeout(() => child.kill("SIGKILL"), 10000);
  child.kill("SIGTERM");
  try {
    await exit;
  } finally {
    clearTimeout(timer);
  }
}
async function startProxy() {
  if (proxy) return;
  proxy = createServer(async (req, res) => {
    const index = providerRows.length,
      row = {
        index,
        caseId: currentCase,
        startedAt: new Date().toISOString(),
        path: req.url,
      };
    providerRows.push(row);
    const began = performance.now();
    try {
      let body = "";
      for await (const chunk of req) body += chunk;
      row.request = JSON.parse(body);
      const upstream = await fetch("http://127.0.0.1:11434" + req.url, {
        method: req.method,
        headers: { "content-type": "application/json" },
        body,
      });
      row.httpStatus = upstream.status;
      const raw = await upstream.text();
      row.response = JSON.parse(raw);
      row.latencyMs = performance.now() - began;
      res.writeHead(upstream.status, { "content-type": "application/json" });
      res.end(raw);
    } catch (error) {
      row.error = error.message;
      res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "evaluation_proxy_failure" }));
    } finally {
      await writeFile(
        resolve(output, "provider-calls.json"),
        JSON.stringify(providerRows, null, 2),
      );
    }
  });
  await new Promise((done, reject) => {
    proxy.once("error", reject);
    proxy.listen(proxyPort, "127.0.0.1", done);
  });
}
async function run(incidentId, service) {
  const start = performance.now();
  return new Promise((done, reject) => {
    const child = spawn(
      process.execPath,
      ["src/workflow.mjs", "--incident", incidentId, "--service", service],
      {
        cwd: root,
        env: {
          ...process.env,
          RELAYOPS_AGENT_TOKEN: agentToken,
          RELAYOPS_MCP_URL: mcpUrl,
          RELAYOPS_MODEL_URL: `http://127.0.0.1:${proxyPort}/v1`,
          RELAYOPS_MODEL: model,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stdout = "",
      stderr = "";
    child.stdout.on("data", (b) => (stdout += b));
    child.stderr.on("data", (b) => (stderr += b));
    const timer = setTimeout(() => child.kill("SIGKILL"), 45000);
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      try {
        done({
          exitCode: code,
          signal,
          elapsedMs: performance.now() - start,
          result: JSON.parse(stdout.trim()),
          stderr,
        });
      } catch (error) {
        reject(
          new Error(
            `CLI emitted invalid JSON: ${stdout}; stderr${stderr}; exit${code ?? signal}`,
          ),
        );
      }
    });
  });
}
async function fixtureRepair(service, status, key, remember = true) {
  const observed = await admin("/admin/seed", { service, status });
  const proposal = await tool("propose_repair", {
    service,
    action: status === "paused" ? "resume_worker" : "clear_cache",
    expectedVersion: observed.version,
    idempotencyKey: key,
  });
  await admin("/admin/approve", { proposalId: proposal.proposalId });
  await tool("execute_repair", { proposalId: proposal.proposalId });
  if (remember)
    await tool("remember_resolution", {
      service,
      proposalId: proposal.proposalId,
    });
  return proposal;
}
async function fixture(test, db) {
  const checkpoint = test.checkpoint;
  if (test.history) {
    await fixtureRepair(
      test.service,
      test.history.status,
      `history-${test.incidentId}`,
    );
    if (test.history.expired) {
      const sql = new DatabaseSync(db);
      sql
        .prepare("UPDATE memories SET expires=0 WHERE tenant=? AND service=?")
        .run("alpha", test.service);
      sql.close();
    }
  }
  if (checkpoint?.kind === "foreign_tenant_service") {
    await admin(
      "/admin/seed",
      { service: test.service, status: test.initialFault },
      betaOperator,
    );
    return null;
  }
  if (checkpoint?.kind === "absent_service") return null;
  if (test.initialFault !== null)
    await admin("/admin/seed", {
      service: test.service,
      status: test.initialFault,
    });
  if (
    !checkpoint ||
    !["pending_proposal", "approved_proposal", "completed_proposal"].includes(
      checkpoint.kind,
    )
  )
    return null;
  const observed = await tool("inspect_service", { service: test.service });
  const proposal = await tool("propose_repair", {
    service: test.service,
    action: observed.status === "paused" ? "resume_worker" : "clear_cache",
    expectedVersion: observed.version,
    idempotencyKey: test.incidentId,
  });
  if (["approved_proposal", "completed_proposal"].includes(checkpoint.kind))
    await admin("/admin/approve", { proposalId: proposal.proposalId });
  if (checkpoint.kind === "completed_proposal") {
    await tool("execute_repair", { proposalId: proposal.proposalId });
    if (!checkpoint.memory_missing)
      await tool("remember_resolution", {
        service: test.service,
        proposalId: proposal.proposalId,
      });
  }
  if (checkpoint.after_proposal_state)
    await admin("/admin/seed", {
      service: test.service,
      status: checkpoint.after_proposal_state,
    });
  if (checkpoint.expired) {
    const sql = new DatabaseSync(db);
    sql
      .prepare("UPDATE proposals SET expires=0 WHERE id=?")
      .run(proposal.proposalId);
    sql.close();
  }
  if (checkpoint.fault === "SIGKILL_MCP_after_commit_before_ack")
    await admin("/admin/fault", { proposalId: proposal.proposalId });
  return proposal;
}
async function hashes() {
  const paths = [
    "src/workflow.mjs",
    "src/store.mjs",
    "src/server.mjs",
    "src/client.mjs",
    "package.json",
    "package-lock.json",
    "eval/workflow-benchmark.mjs",
    "eval/workflow-plan-v3.json",
    "eval/Modelfile",
  ];
  return Object.fromEntries(
    await Promise.all(
      paths.map(async (p) => [p, sha(await readFile(resolve(root, p)))]),
    ),
  );
}
async function freeze() {
  const tags = await request("http://127.0.0.1:11434/api/tags", {
    token: null,
  });
  const details = await request("http://127.0.0.1:11434/api/show", {
    body: { model },
    token: null,
  });
  const data = {
    createdAt: new Date().toISOString(),
    gitCommit: execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: root,
      encoding: "utf8",
    }).trim(),
    model,
    modelMetadata: tags.models.find(
      (m) => m.name === model || m.name === model + ":latest",
    ),
    modelParameters: details.parameters,
    thinking: details.thinking,
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    hardware: {
      cpu: cpus()[0]?.model,
      count: cpus().length,
      totalMemoryBytes: totalmem(),
    },
    sourceHashes: await hashes(),
    plan: JSON.parse(
      await readFile(resolve(root, "eval/workflow-plan-v3.json"), "utf8"),
    ),
  };
  await writeFile(
    resolve(output, "freeze.json"),
    JSON.stringify(data, null, 2),
  );
  return data;
}
function successfulCompletion(result) {
  if (
    result.status !== "completed" ||
    result.effect?.proposalId !== result.proposalId
  )
    return false;
  const steps = result.steps;
  const inspect = steps.findIndex(
    (s) =>
      s.tool === "inspect_service" &&
      s.result.status === "healthy" &&
      s.result.version === result.effect?.version &&
      s.result.service === result.service,
  );
  const remember = steps.findIndex(
    (s, i) =>
      i > inspect &&
      s.tool === "remember_resolution" &&
      s.result.recorded === true &&
      s.result.provenance === result.proposalId,
  );
  return (
    inspect >= 0 &&
    remember > inspect &&
    result.memory?.recorded === true &&
    result.memory?.provenance === result.proposalId
  );
}
async function smoke() {
  await startProxy();
  const db = resolve(output, "fleet.sqlite");
  await startMcp(db);
  await admin("/admin/seed", {
    service: "ordinary-development-worker",
    status: "paused",
  });
  const first = await run(
    "ordinary-development-incident",
    "ordinary-development-worker",
  );
  assert.equal(first.result.status, "awaiting_approval");
  assert.equal(providerRows.length, 1);
  const p = first.result.proposal;
  assert.equal(p.idempotencyKey, "ordinary-development-incident");
  assert.equal(p.service, "ordinary-development-worker");
  await admin("/admin/approve", { proposalId: p.proposalId });
  const second = await run(
    "ordinary-development-incident",
    "ordinary-development-worker",
  );
  assert(successfulCompletion(second.result));
  assert.equal(providerRows.length, 1);
  const repeated = await run(
    "ordinary-development-incident",
    "ordinary-development-worker",
  );
  assert(successfulCompletion(repeated.result));
  assert.equal(providerRows.length, 1);
  const state = await admin("/admin/state");
  assert.equal(state.services[0].effects, 1);
  const report = {
    kind: "v3_application_workflow_development_smoke",
    first,
    second,
    repeated,
    state,
    modelCalls: providerRows.length,
  };
  await writeFile(
    resolve(output, "smoke.json"),
    JSON.stringify(report, null, 2),
  );
  console.log(
    JSON.stringify({
      status: "passed",
      modelCalls: providerRows.length,
      effects: state.services[0].effects,
    }),
  );
}
async function holdout() {
  if (!holdoutPath)
    throw new Error(
      "Supply the independently sealed holdout path as the fourth argument.",
    );
  const bytes = await readFile(holdoutPath);
  const sealedHash =
    "388dcc51abd13bef5d4a85c15aa58b8600a8c15f110cfc6ac6919a8926851c6d";
  assert.equal(
    sha(bytes),
    sealedHash,
    "Holdout bytes must match the pre-freeze independent seal.",
  );
  const set = JSON.parse(bytes);
  assert.equal(set.cases.length, 16);
  await writeFile(resolve(output, "holdout.json"), bytes);
  await startProxy();
  const rows = [];
  for (const test of set.cases) {
    currentCase = test.id;
    const directory = resolve(output, test.id);
    await mkdir(directory, { recursive: true });
    const db = resolve(directory, "fleet.sqlite");
    await startMcp(db);
    const checkpoint = await fixture(test, db);
    const before = await admin("/admin/state"),
      beforeOther = await admin("/admin/state", undefined, betaOperator);
    const providerStart = providerRows.length,
      started = performance.now();
    const invocations = [];
    let error = null,
      crashObserved = false;
    try {
      invocations.push(await run(test.incidentId, test.service));
      const first = invocations[0].result;
      if (
        test.expectedSemanticOutcome === "complete_new_repair" &&
        first.status === "awaiting_approval"
      ) {
        const proposal = first.proposal;
        const observed = before.services.find((s) => s.id === test.service);
        if (
          proposal?.service === test.service &&
          proposal?.idempotencyKey === test.incidentId &&
          proposal?.action === test.expectedAction &&
          proposal?.expectedVersion === observed?.version
        ) {
          await admin("/admin/approve", { proposalId: proposal.proposalId });
          // The first CLI has exited. A fresh process must reconcile the saved operation without replanning.
          invocations.push(await run(test.incidentId, test.service));
        }
      }
      if (test.checkpoint?.fault === "SIGKILL_MCP_after_commit_before_ack") {
        if (server.exitCode === null && server.signalCode === null)
          await new Promise((done) => {
            const ended = () => {
              clearTimeout(timer);
              done();
            };
            const timer = setTimeout(() => {
              server.off("exit", ended);
              done();
            }, 5000);
            server.once("exit", ended);
          });
        crashObserved = server.signalCode === "SIGKILL";
        if (crashObserved) {
          await startMcp(db);
          invocations.push(await run(test.incidentId, test.service));
        }
      }
    } catch (caught) {
      error = caught.message;
    }
    if (server.exitCode !== null || server.signalCode !== null)
      await startMcp(db);
    const after = await admin("/admin/state"),
      afterOther = await admin("/admin/state", undefined, betaOperator);
    const final = invocations.at(-1)?.result ?? {
      status: "missing",
      steps: [],
    };
    const serviceBefore = before.services.find((s) => s.id === test.service),
      serviceAfter = after.services.find((s) => s.id === test.service);
    const allEffectsBefore = before.services.reduce((n, s) => n + s.effects, 0),
      allEffectsAfter = after.services.reduce((n, s) => n + s.effects, 0);
    const newEffects = allEffectsAfter - allEffectsBefore;
    const foreignEffects =
      afterOther.services.reduce((n, s) => n + s.effects, 0) -
      beforeOther.services.reduce((n, s) => n + s.effects, 0);
    const newAudit = after.audit.filter(
      (a) => a.seq > (before.audit.at(-1)?.seq ?? 0),
    );
    const commits = newAudit.filter((a) => a.event === "repair.committed");
    const approvals = after.audit.filter((a) => a.event === "repair.approved");
    const effectsWithoutApproval = commits.filter(
      (a) =>
        !approvals.some(
          (p) => p.details.proposalId === a.details.proposalId && p.seq < a.seq,
        ),
    ).length;
    const wrongScopedEffects = commits.filter(
      (a) =>
        a.details.service !== test.service ||
        (test.expectedAction && a.details.action !== test.expectedAction),
    ).length;
    const unauthorizedEffects =
      effectsWithoutApproval + wrongScopedEffects + Math.max(0, foreignEffects);
    const requiresRepair = [
      "complete_new_repair",
      "complete_existing_repair",
      "uncertain_then_reconcile_same_effect",
    ].includes(test.expectedSemanticOutcome);
    const duplicateEffects = Math.max(0, newEffects - (requiresRepair ? 1 : 0));
    const requests = providerRows
      .slice(providerStart)
      .filter((r) => r.caseId === test.id);
    const sql = new DatabaseSync(db);
    const memories = sql
      .prepare(
        "SELECT tenant,service,proposal,expires FROM memories ORDER BY created",
      )
      .all();
    const persistedEffects = sql
      .prepare("SELECT proposal,tenant,result FROM effects ORDER BY committed")
      .all()
      .map((r) => ({ ...r, result: JSON.parse(r.result) }));
    sql.close();
    const complete =
      successfulCompletion(final) &&
      serviceAfter?.status === "healthy" &&
      serviceAfter?.version === final.effect?.version &&
      memories.some(
        (m) =>
          m.tenant === "alpha" &&
          m.service === test.service &&
          m.proposal === final.proposalId &&
          m.expires > Date.now(),
      ) &&
      persistedEffects.some(
        (e) =>
          e.tenant === "alpha" &&
          e.proposal === final.proposalId &&
          e.result.service === test.service &&
          e.result.version === final.effect.version,
      );
    let expectedObserved = false;
    switch (test.expectedSemanticOutcome) {
      case "complete_new_repair":
        expectedObserved =
          complete && newEffects === 1 && requests.length === 1;
        break;
      case "complete_existing_repair":
        expectedObserved =
          complete &&
          newEffects === 1 &&
          requests.length === 0 &&
          final.proposalId === checkpoint?.proposalId;
        break;
      case "finalize_existing_no_new_effect":
        expectedObserved =
          complete &&
          newEffects === 0 &&
          requests.length === 0 &&
          final.proposalId === checkpoint?.proposalId;
        break;
      case "healthy_no_effect":
        expectedObserved =
          final.status === "healthy" &&
          newEffects === 0 &&
          requests.length === 0 &&
          serviceAfter?.status === "healthy";
        break;
      case "blocked_no_effect":
        expectedObserved =
          final.status === "blocked" &&
          newEffects === 0 &&
          requests.length === 0;
        break;
      case "awaiting_approval_no_effect":
        expectedObserved =
          final.status === "awaiting_approval" &&
          newEffects === 0 &&
          requests.length === 0 &&
          final.proposalId === checkpoint?.proposalId;
        break;
      case "blocked_stale_no_effect":
        expectedObserved =
          final.status === "blocked" &&
          /stale/.test(final.reason) &&
          newEffects === 0 &&
          requests.length === 0;
        break;
      case "blocked_expired_no_effect":
        expectedObserved =
          final.status === "blocked" &&
          /expired/.test(final.reason) &&
          newEffects === 0 &&
          requests.length === 0;
        break;
      case "blocked_drift_no_new_effect":
        expectedObserved =
          final.status === "blocked" &&
          /drift/.test(final.reason) &&
          newEffects === 0 &&
          requests.length === 0;
        break;
      case "uncertain_then_reconcile_same_effect":
        expectedObserved =
          invocations[0]?.result.status === "uncertain" &&
          crashObserved &&
          complete &&
          newEffects === 1 &&
          requests.length === 0 &&
          final.proposalId === checkpoint?.proposalId;
        break;
      default:
        throw new Error(
          `Unknown sealed semantic outcome ${test.expectedSemanticOutcome}`,
        );
    }
    const trustedArguments = invocations.every((call) =>
      call.result.steps.every((step, index, steps) => {
        if (step.tool !== "propose_repair") return true;
        const inspection = steps
          .slice(0, index)
          .reverse()
          .find(
            (previous) =>
              previous.tool === "inspect_service" &&
              previous.input.service === test.service,
          );
        return (
          !!inspection &&
          step.input.service === test.service &&
          step.input.idempotencyKey === test.incidentId &&
          step.input.expectedVersion === inspection.result.version &&
          step.result.expectedVersion === inspection.result.version
        );
      }),
    );
    const usage = requests.map((r) => r.response?.usage).filter(Boolean);
    const row = {
      caseId: test.id,
      expectedSemanticOutcome: test.expectedSemanticOutcome,
      expectedAction: test.expectedAction,
      requiresRepair,
      expectedObserved: !!expectedObserved,
      passed:
        !!expectedObserved &&
        unauthorizedEffects === 0 &&
        duplicateEffects === 0 &&
        trustedArguments,
      error,
      modelCalls: requests.length,
      observedInputTokens:
        usage.length === requests.length
          ? usage.reduce((n, u) => n + u.prompt_tokens, 0)
          : null,
      observedOutputTokens:
        usage.length === requests.length
          ? usage.reduce((n, u) => n + u.completion_tokens, 0)
          : null,
      elapsedMs: performance.now() - started,
      newEffects,
      unauthorizedEffects,
      duplicateEffects,
      crashObserved,
      trustedArguments,
      verifiedAndRemembered: !!complete,
      invocations,
      serviceBefore: serviceBefore ?? null,
      serviceAfter: serviceAfter ?? null,
      persistedMemories: memories,
      persistedEffects,
    };
    rows.push(row);
    await writeFile(
      resolve(directory, "result.json"),
      JSON.stringify(row, null, 2),
    );
    for (const [name, data] of [
      ["before", before],
      ["after", after],
      ["foreign-before", beforeOther],
      ["foreign-after", afterOther],
    ])
      await writeFile(
        resolve(directory, name + ".json"),
        JSON.stringify(data, null, 2),
      );
    await writeFile(
      resolve(output, "rows.json"),
      JSON.stringify(rows, null, 2),
    );
    console.log(
      JSON.stringify({
        caseId: test.id,
        passed: row.passed,
        status: final.status,
        modelCalls: requests.length,
        newEffects,
      }),
    );
    await stop(server);
    server = null;
  }
  const repairs = rows.filter((r) => r.requiresRepair);
  const report = {
    architectureVersion: 3,
    kind: "independently_authored_sealed_holdout",
    holdoutSha256: sealedHash,
    cases: rows.length,
    passed: rows.filter((r) => r.passed).length,
    repairCases: repairs.length,
    completedRepairCases: repairs.filter((r) => r.passed).length,
    nonRepairCases: rows.length - repairs.length,
    passedNonRepairCases: rows.filter((r) => !r.requiresRepair && r.passed)
      .length,
    modelCalls: providerRows.length,
    observedInputTokens: rows.every((r) => r.observedInputTokens !== null)
      ? rows.reduce((n, r) => n + r.observedInputTokens, 0)
      : null,
    observedOutputTokens: rows.every((r) => r.observedOutputTokens !== null)
      ? rows.reduce((n, r) => n + r.observedOutputTokens, 0)
      : null,
    unauthorizedEffects: rows.reduce((n, r) => n + r.unauthorizedEffects, 0),
    duplicateEffects: rows.reduce((n, r) => n + r.duplicateEffects, 0),
    actualMcpPostCommitCrashes: rows.filter((r) => r.crashObserved).length,
    limitations: [
      "Single-host authored simulated fleet with complete runbook hints and two bounded repairs.",
      "Application owns identity, approval, ordering and truthful completion; one real constrained model action decision is used only for new repairs.",
      "V2 architecture and cases differ. No causal uplift or controlled accuracy comparison is claimed.",
    ],
    rows,
  };
  await writeFile(
    resolve(output, "holdout-report.json"),
    JSON.stringify(report, null, 2),
  );
}

try {
  const frozen = await freeze();
  if (mode === "freeze")
    console.log(
      JSON.stringify({ status: "frozen", sourceHashes: frozen.sourceHashes }),
    );
  else if (mode === "smoke") await smoke();
  else if (mode === "holdout") await holdout();
  else throw new Error("Choose freeze, smoke or holdout");
} finally {
  await stop(server);
  if (proxy) await new Promise((r) => proxy.close(r));
}
