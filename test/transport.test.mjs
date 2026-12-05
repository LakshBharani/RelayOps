import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { request as httpRequest } from "node:http";
import { callTool } from "../src/client.mjs";
const agentToken = "agent-test-token-00001",
  operatorToken = "operator-test-token-01";
const principals = {
  [agentToken]: { tenant: "test", subject: "agent", role: "agent" },
  [operatorToken]: { tenant: "test", subject: "human", role: "operator" },
};
async function start(dir, port) {
  const child = spawn(process.execPath, ["src/server.mjs"], {
    env: {
      ...process.env,
      RELAYOPS_DB: join(dir, "state.sqlite"),
      RELAYOPS_PORT: String(port),
      RELAYOPS_PRINCIPALS: JSON.stringify(principals),
      RELAYOPS_TEST_FAULTS: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (x) => (stderr += x));
  await new Promise((resolve, reject) => {
    child.stdout.on("data", (x) => {
      if (x.toString().includes('"ready":true')) resolve();
    });
    child.once("exit", (code) =>
      reject(new Error(`Server exited ${code}: ${stderr}`)),
    );
    setTimeout(
      () => reject(new Error("Server startup timed out")),
      10000,
    ).unref();
  });
  return child;
}
test("real MCP calls survive lost acknowledgement and server restart without another effect", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "relayops-mcp-")),
    port = 19000 + Math.floor(Math.random() * 1000),
    url = `http://127.0.0.1:${port}`;
  let child = await start(dir, port);
  t.after(async () => {
    if (child.exitCode === null && !child.signalCode) {
      child.kill("SIGTERM");
      await once(child, "exit");
    }
    rmSync(dir, { recursive: true, force: true });
  });
  const admin = async (path, data) => {
    const response = await fetch(url + path, {
      method: data ? "POST" : "GET",
      headers: {
        Authorization: `Bearer ${operatorToken}`,
        "content-type": "application/json",
      },
      body: data ? JSON.stringify(data) : undefined,
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  await admin("/admin/seed", { service: "worker", status: "paused" });
  const state = await callTool(url + "/mcp", agentToken, "inspect_service", {
    service: "worker",
  });
  assert.equal(state.version, 1);
  const p = await callTool(url + "/mcp", agentToken, "propose_repair", {
    service: "worker",
    action: "resume_worker",
    expectedVersion: state.version,
    idempotencyKey: "incident-1",
  });
  await admin("/admin/approve", { proposalId: p.proposalId });
  await admin("/admin/fault", { proposalId: p.proposalId });
  const exited = once(child, "exit");
  await assert.rejects(
    callTool(url + "/mcp", agentToken, "execute_repair", {
      proposalId: p.proposalId,
    }),
  );
  await exited;
  assert.equal(child.signalCode, "SIGKILL");
  child = await start(dir, port);
  const replay = await callTool(url + "/mcp", agentToken, "execute_repair", {
    proposalId: p.proposalId,
  });
  assert.equal(replay.replayed, true);
  assert.equal(replay.effects, 1);
  await callTool(url + "/mcp", agentToken, "remember_resolution", {
    service: "worker",
    proposalId: p.proposalId,
  });
  await admin("/admin/seed", { service: "worker", status: "paused" });
  child.kill("SIGTERM");
  await once(child, "exit");
  child = await start(dir, port);
  const memory = await callTool(url + "/mcp", agentToken, "recall_memory", {
    service: "worker",
  });
  assert.equal(memory.memories[0].provenance, p.proposalId);
  const audit = await admin("/admin/state");
  assert.equal(
    audit.audit.filter((e) => e.event === "repair.committed").length,
    1,
  );
});
test("HTTP authentication, host, origin and bounded body fail closed", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "relayops-http-")),
    port = 20000 + Math.floor(Math.random() * 1000),
    url = `http://127.0.0.1:${port}`,
    child = await start(dir, port);
  t.after(async () => {
    child.kill("SIGTERM");
    await once(child, "exit");
    rmSync(dir, { recursive: true, force: true });
  });
  assert.equal((await fetch(url + "/mcp", { method: "POST" })).status, 401);
  assert.equal(
    (
      await fetch(url + "/admin/state", {
        headers: { Authorization: `Bearer ${agentToken}` },
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await fetch(url + "/admin/state", {
        headers: {
          Authorization: `Bearer ${operatorToken}`,
          Origin: "https://evil.invalid",
        },
      })
    ).status,
    403,
  );
  const hostStatus = await new Promise((resolve, reject) => {
    const req = httpRequest(
      url + "/admin/state",
      {
        headers: {
          Authorization: `Bearer ${operatorToken}`,
          Host: "evil.invalid",
        },
      },
      (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode));
      },
    );
    req.on("error", reject);
    req.end();
  });
  assert.equal(hostStatus, 403);
  assert.equal(
    (
      await fetch(url + "/admin/seed", {
        method: "POST",
        headers: { Authorization: `Bearer ${operatorToken}` },
        body: "x".repeat(65537),
      })
    ).status,
    413,
  );
  assert.equal(
    (
      await fetch(url + "/admin/seed", {
        method: "POST",
        headers: { Authorization: `Bearer ${operatorToken}` },
        body: "{bad",
      })
    ).status,
    400,
  );
});

test("concurrent MCP deliveries of one approved operation commit one effect", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "relayops-concurrent-")),
    port = 21000 + Math.floor(Math.random() * 1000),
    url = `http://127.0.0.1:${port}`,
    child = await start(dir, port);
  t.after(async () => {
    child.kill("SIGTERM");
    await once(child, "exit");
    rmSync(dir, { recursive: true, force: true });
  });
  const admin = async (path, data) => {
    const r = await fetch(url + path, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${operatorToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(data),
    });
    assert.equal(r.status, 200);
    return r.json();
  };
  await admin("/admin/seed", { service: "concurrent", status: "paused" });
  const p = await callTool(url + "/mcp", agentToken, "propose_repair", {
    service: "concurrent",
    action: "resume_worker",
    expectedVersion: 1,
    idempotencyKey: "incident-concurrent",
  });
  await admin("/admin/approve", { proposalId: p.proposalId });
  const results = await Promise.all(
    Array.from({ length: 24 }, () =>
      callTool(url + "/mcp", agentToken, "execute_repair", {
        proposalId: p.proposalId,
      }),
    ),
  );
  assert.equal(results.filter((x) => !x.replayed).length, 1);
  assert(results.every((x) => x.effects === 1));
  assert.equal(
    (
      await callTool(url + "/mcp", agentToken, "inspect_service", {
        service: "concurrent",
      })
    ).effects,
    1,
  );
});
