import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { request as httpRequest } from "node:http";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { Store } from "../src/store.mjs";
import { DatabaseSync } from "node:sqlite";
import { connect, callTool } from "../src/client.mjs";

const a = { tenant: "team-a", subject: "agent-a", role: "agent" };
const other = { ...a, subject: "agent-b" };
const b = { tenant: "team-b", subject: "agent-a", role: "agent" };
const op = { tenant: "team-a", subject: "operator-a", role: "operator" };
const opb = { tenant: "team-b", subject: "operator-b", role: "operator" };
const isCode = (code) => (error) => error.code === code;
function fixture(fn) {
  const folder = mkdtempSync(join(tmpdir(), "relayops-review-"));
  let now = 1000000;
  const s = new Store(join(folder, "state.db"), () => now);
  try {
    return fn(s, (value) => {
      now = value;
    });
  } finally {
    s.close();
    rmSync(folder, { recursive: true, force: true });
  }
}
function approved(s, p = a, operator = op, key = "operation-1") {
  s.seed(operator, { service: "worker", status: "paused" });
  const proposal = s.propose(p, {
    service: "worker",
    action: "resume_worker",
    expectedVersion: s.inspect(p, "worker").version,
    idempotencyKey: key,
  });
  s.approve(operator, proposal.proposalId);
  return proposal;
}

test("review: completed ledger cannot be read or replayed by another requester or tenant", () =>
  fixture((s) => {
    const p = approved(s);
    s.execute(a, p.proposalId);
    assert.throws(() => s.execute(other, p.proposalId), isCode("forbidden"));
    assert.throws(() => s.execute(b, p.proposalId), isCode("not_found"));
    assert.equal(s.inspect(a, "worker").effects, 1);
  }));
test("review: operation key cannot be rebound to another target", () =>
  fixture((s) => {
    s.seed(op, { service: "worker", status: "paused" });
    s.seed(op, { service: "other", status: "paused" });
    s.propose(a, {
      service: "worker",
      action: "resume_worker",
      expectedVersion: 1,
      idempotencyKey: "same-key",
    });
    assert.throws(
      () =>
        s.propose(a, {
          service: "other",
          action: "resume_worker",
          expectedVersion: 1,
          idempotencyKey: "same-key",
        }),
      isCode("idempotency_conflict"),
    );
  }));
test("review: two approved proposals for one target cannot both take effect", () =>
  fixture((s) => {
    s.seed(op, { service: "worker", status: "paused" });
    const make = (p, key) =>
      s.propose(p, {
        service: "worker",
        action: "resume_worker",
        expectedVersion: 1,
        idempotencyKey: key,
      });
    const first = make(a, "first"),
      second = make(other, "second");
    s.approve(op, first.proposalId);
    s.approve(op, second.proposalId);
    s.execute(a, first.proposalId);
    assert.throws(
      () => s.execute(other, second.proposalId),
      isCode("stale_version"),
    );
    assert.equal(s.inspect(a, "worker").effects, 1);
  }));
test("review: expiry is enforced at exact deadline but old committed result remains replayable", () =>
  fixture((s, time) => {
    const p = approved(s);
    time(p.expiresAt);
    assert.throws(() => s.execute(a, p.proposalId), isCode("expired_approval"));
    time(1000001);
    s.execute(a, p.proposalId);
    time(p.expiresAt + 100);
    assert.equal(s.execute(a, p.proposalId).replayed, true);
  }));
test("review: target changing after approval invalidates repair", () =>
  fixture((s) => {
    const p = approved(s);
    s.seed(op, { service: "worker", status: "cache_stale" });
    assert.throws(() => s.execute(a, p.proposalId), isCode("stale_version"));
    assert.equal(s.inspect(a, "worker").effects, 0);
  }));
test("review: memory is created only from same requester and verified exact service version", () =>
  fixture((s) => {
    const p = approved(s);
    assert.throws(
      () => s.remember(a, { service: "worker", proposalId: p.proposalId }),
      isCode("unverified_memory"),
    );
    s.execute(a, p.proposalId);
    assert.throws(
      () => s.remember(other, { service: "worker", proposalId: p.proposalId }),
      isCode("forbidden"),
    );
    s.seed(op, { service: "worker", status: "healthy" });
    assert.throws(
      () => s.remember(a, { service: "worker", proposalId: p.proposalId }),
      isCode("stale_resolution"),
    );
  }));
test("review: duplicate remember reports stored expiry rather than inventing renewed TTL", () =>
  fixture((s, time) => {
    const p = approved(s);
    s.execute(a, p.proposalId);
    const first = s.remember(a, {
      service: "worker",
      proposalId: p.proposalId,
    });
    time(first.expiresAt + 1);
    const repeat = s.remember(a, {
      service: "worker",
      proposalId: p.proposalId,
    });
    const row = s.db
      .prepare("SELECT expires FROM memories WHERE proposal=?")
      .get(p.proposalId);
    assert.equal(repeat.expiresAt, row.expires);
  }));
test("review: memory stays tenant-scoped and ignores a different current fault fingerprint", () =>
  fixture((s) => {
    const p = approved(s);
    s.execute(a, p.proposalId);
    s.remember(a, { service: "worker", proposalId: p.proposalId });
    s.seed(op, { service: "worker", status: "paused" });
    s.seed(opb, { service: "worker", status: "paused" });
    assert.equal(s.recall(a, "worker").memories.length, 1);
    assert.equal(s.recall(b, "worker").memories.length, 0);
    s.seed(op, { service: "worker", status: "cache_stale" });
    assert.equal(s.recall(a, "worker").memories.length, 0);
  }));

const tokens = {
  agent: "review-agent-token-0001",
  operator: "review-operator-token-0001",
  other: "review-other-agent-0001",
};
const principals = {
  [tokens.agent]: a,
  [tokens.operator]: op,
  [tokens.other]: other,
};
async function freePort() {
  const socket = createServer();
  socket.listen(0, "127.0.0.1");
  await once(socket, "listening");
  const port = socket.address().port;
  await new Promise((r) => socket.close(r));
  return port;
}
async function startServer(folder, port) {
  const child = spawn(process.execPath, ["src/server.mjs"], {
    cwd: new URL("../", import.meta.url),
    env: {
      ...process.env,
      RELAYOPS_DB: join(folder, "state.db"),
      RELAYOPS_PORT: String(port),
      RELAYOPS_PRINCIPALS: JSON.stringify(principals),
      RELAYOPS_TEST_FAULTS: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let error = "";
  child.stderr.on("data", (chunk) => (error += chunk.toString()));
  await new Promise((resolve, reject) => {
    const deadline = setTimeout(
      () => reject(new Error("Server not ready: " + error)),
      10000,
    );
    child.once("exit", (code) => {
      clearTimeout(deadline);
      reject(new Error("Server exited " + code + ": " + error));
    });
    child.stdout.on("data", (chunk) => {
      if (chunk.toString().includes('"ready":true')) {
        clearTimeout(deadline);
        resolve();
      }
    });
  });
  return child;
}
async function stop(child) {
  if (child.exitCode === null && child.signalCode === null) {
    child.kill("SIGTERM");
    await once(child, "exit");
  }
}

test("review: real MCP HTTP rejects inherited-token auth, admin access, malformed bodies and hostile origins", async () => {
  const folder = mkdtempSync(join(tmpdir(), "relayops-http-review-")),
    port = await freePort(),
    base = `http://127.0.0.1:${port}`,
    child = await startServer(folder, port);
  try {
    const request = (path, token, options = {}) =>
      fetch(base + path, {
        ...options,
        headers: { Authorization: `Bearer ${token}`, ...options.headers },
      });
    assert.equal(
      (
        await request("/mcp", "constructor", {
          method: "POST",
          body: "{}",
          headers: { "content-type": "application/json" },
        })
      ).status,
      401,
    );
    assert.equal((await request("/admin/state", tokens.agent)).status, 403);
    assert.equal(
      (
        await request("/mcp", tokens.agent, {
          method: "POST",
          body: "{}",
          headers: {
            Origin: "https://attacker.example",
            "content-type": "application/json",
          },
        })
      ).status,
      403,
    );
    const hostileHost = await new Promise((resolve, reject) => {
      const r = httpRequest(
        base + "/mcp",
        {
          method: "POST",
          headers: {
            Host: "attacker.example",
            Authorization: `Bearer ${tokens.agent}`,
            "content-type": "application/json",
          },
        },
        (response) => {
          response.resume();
          response.on("end", () => resolve(response.statusCode));
        },
      );
      r.on("error", reject);
      r.end("{}");
    });
    assert.equal(hostileHost, 403);
    assert.equal(
      (
        await request("/admin/seed", tokens.operator, {
          method: "POST",
          body: "null",
          headers: { "content-type": "application/json" },
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await request("/mcp", tokens.agent, {
          method: "POST",
          body: "{broken",
          headers: { "content-type": "application/json" },
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await request("/mcp", tokens.agent, {
          method: "POST",
          body: "x".repeat(65537),
          headers: { "content-type": "application/json" },
        })
      ).status,
      413,
    );
    const client = await connect(base + "/mcp", tokens.agent);
    try {
      const listing = await client.listTools();
      assert.equal(listing.tools.length, 6);
      assert(
        !listing.tools.some(
          (t) =>
            t.name.includes("approve") ||
            t.name.includes("seed") ||
            t.name.includes("fault"),
        ),
      );
    } finally {
      await client.close();
    }
  } finally {
    await stop(child);
    rmSync(folder, { recursive: true, force: true });
  }
});

test("review: MCP process death after commit permits only authorized replay with persistent effect", async () => {
  const folder = mkdtempSync(join(tmpdir(), "relayops-crash-review-")),
    port = await freePort(),
    base = `http://127.0.0.1:${port}`;
  let child = await startServer(folder, port);
  const admin = async (path, body) => {
    const r = await fetch(base + path, {
      method: body ? "POST" : "GET",
      headers: {
        Authorization: `Bearer ${tokens.operator}`,
        "content-type": "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    assert.equal(r.status, 200);
    return r.json();
  };
  try {
    await admin("/admin/seed", { service: "crash-worker", status: "paused" });
    const p = await callTool(base + "/mcp", tokens.agent, "propose_repair", {
      service: "crash-worker",
      action: "resume_worker",
      expectedVersion: 1,
      idempotencyKey: "review-crash-key",
    });
    await admin("/admin/approve", { proposalId: p.proposalId });
    await admin("/admin/fault", { proposalId: p.proposalId });
    const died = once(child, "exit");
    await assert.rejects(() =>
      callTool(base + "/mcp", tokens.agent, "execute_repair", {
        proposalId: p.proposalId,
      }),
    );
    const [, signal] = await died;
    assert.equal(signal, "SIGKILL");
    child = await startServer(folder, port);
    await assert.rejects(
      () =>
        callTool(base + "/mcp", tokens.other, "execute_repair", {
          proposalId: p.proposalId,
        }),
      /forbidden/,
    );
    const replay = await callTool(
      base + "/mcp",
      tokens.agent,
      "execute_repair",
      { proposalId: p.proposalId },
    );
    assert.equal(replay.replayed, true);
    assert.equal(replay.effects, 1);
    const state = await admin("/admin/state");
    assert.equal(state.services[0].effects, 1);
    assert.equal(
      state.audit.filter((e) => e.event === "repair.committed").length,
      1,
    );
    assert.equal(
      state.audit.filter((e) => e.event === "repair.replayed").length,
      1,
    );
    await callTool(base + "/mcp", tokens.agent, "remember_resolution", {
      service: "crash-worker",
      proposalId: p.proposalId,
    });
    await stop(child);
    child = await startServer(folder, port);
    await admin("/admin/seed", { service: "crash-worker", status: "paused" });
    const memory = await callTool(
      base + "/mcp",
      tokens.agent,
      "recall_memory",
      { service: "crash-worker" },
    );
    assert.equal(memory.memories.length, 1);
    assert.equal(memory.memories[0].provenance, p.proposalId);
  } finally {
    await stop(child);
    rmSync(folder, { recursive: true, force: true });
  }
});

test("review: independent processes replay the same approved action with one committed effect", async () => {
  const folder = mkdtempSync(join(tmpdir(), "relayops-concurrent-review-")),
    db = join(folder, "state.db");
  const store = new Store(db),
    p = approved(store);
  store.close();
  const code = `import { Store } from ${JSON.stringify(new URL("../src/store.mjs", import.meta.url).href)}; const s=new Store(process.argv[1]);try{console.log(JSON.stringify(s.execute(${JSON.stringify(a)},process.argv[2])))}finally{s.close()}`;
  const run = () =>
    new Promise((resolve, reject) => {
      const worker = spawn(
        process.execPath,
        ["--input-type=module", "-e", code, db, p.proposalId],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      let out = "",
        err = "";
      worker.stdout.on("data", (x) => (out += x));
      worker.stderr.on("data", (x) => (err += x));
      worker.on("error", reject);
      worker.on("exit", (status) =>
        status === 0 ? resolve(JSON.parse(out)) : reject(new Error(err)),
      );
    });
  try {
    const outputs = await Promise.all(Array.from({ length: 6 }, run));
    assert.equal(outputs.filter((x) => !x.replayed).length, 1);
    assert(outputs.every((x) => x.effects === 1));
    const final = new Store(db);
    try {
      assert.equal(final.inspect(a, "worker").effects, 1);
      assert.equal(
        final.state(op).audit.filter((e) => e.event === "repair.committed")
          .length,
        1,
      );
    } finally {
      final.close();
    }
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test('review: process death inside the transaction rolls back fleet mutation before ledger insertion',async()=>{
  const folder=mkdtempSync(join(tmpdir(),'relayops-rollback-review-')),db=join(folder,'state.db');
  const store=new Store(db),p=approved(store);store.close();
  const code=`import { Store } from ${JSON.stringify(new URL('../src/store.mjs',import.meta.url).href)}; const s=new Store(process.argv[1]);const original=s.db.prepare.bind(s.db);s.db.prepare=sql=>{if(sql.startsWith('INSERT INTO effects'))process.kill(process.pid,'SIGKILL');return original(sql)};s.execute(${JSON.stringify(a)},process.argv[2]);`;
  try{const worker=spawn(process.execPath,['--input-type=module','-e',code,db,p.proposalId],{stdio:'ignore'});const [status,signal]=await once(worker,'exit');assert.equal(status,null);assert.equal(signal,'SIGKILL');const recovered=new Store(db);try{const before=recovered.inspect(a,'worker');assert.equal(before.status,'paused');assert.equal(before.version,1);assert.equal(before.effects,0);assert.equal(recovered.db.prepare('SELECT COUNT(*) AS n FROM effects').get().n,0);const result=recovered.execute(a,p.proposalId);assert.equal(result.replayed,false);assert.equal(result.effects,1);assert.equal(recovered.state(op).audit.filter(e=>e.event==='repair.committed').length,1)}finally{recovered.close()}}
  finally{rmSync(folder,{recursive:true,force:true})}
});

test('review: incident checkpoint lookup does not disclose another tenant or requester',()=>fixture(s=>{
 const p=approved(s,a,op,'checkpoint-incident');
 assert.equal(s.inspectIncident(a,'checkpoint-incident').proposalId,p.proposalId);
 assert.deepEqual(s.inspectIncident(other,'checkpoint-incident'),{incidentId:'checkpoint-incident',found:false});
 assert.deepEqual(s.inspectIncident(b,'checkpoint-incident'),{incidentId:'checkpoint-incident',found:false});
 assert.deepEqual(s.inspectIncident(a,'absent-incident'),{incidentId:'absent-incident',found:false});
 assert.throws(()=>s.inspectIncident(op,'checkpoint-incident'),isCode('forbidden'));
 assert.throws(()=>s.inspectIncident(a,'invalid incident id'),isCode('invalid_incident'));
}));

test('review: checkpoint exposes pending approval, approval, stale target and expired state accurately',()=>fixture((s,time)=>{
 s.seed(op,{service:'worker',status:'paused'});
 const p=s.propose(a,{service:'worker',action:'resume_worker',expectedVersion:1,idempotencyKey:'checkpoint-state'});
 let checkpoint=s.inspectIncident(a,'checkpoint-state');assert.equal(checkpoint.status,'approval_required');assert.equal(checkpoint.effect,null);
 s.approve(op,p.proposalId);checkpoint=s.inspectIncident(a,'checkpoint-state');assert.equal(checkpoint.status,'approved');assert.equal(checkpoint.currentService.version,1);
 s.seed(op,{service:'worker',status:'cache_stale'});checkpoint=s.inspectIncident(a,'checkpoint-state');assert.equal(checkpoint.status,'stale');assert.equal(checkpoint.expectedVersion,1);assert.equal(checkpoint.currentService.version,2);assert.equal(checkpoint.effect,null);
 time(p.expiresAt);assert.equal(s.inspectIncident(a,'checkpoint-state').status,'expired');assert.equal(s.inspect(a,'worker').effects,0);
}));

test('review: completed checkpoint separates historical effect from current drift after expiry',()=>fixture((s,time)=>{
 const p=approved(s,a,op,'checkpoint-completed'),effect=s.execute(a,p.proposalId);
 time(p.expiresAt+100);s.seed(op,{service:'worker',status:'cache_stale'});
 const checkpoint=s.inspectIncident(a,'checkpoint-completed');
 assert.equal(checkpoint.status,'completed');assert.equal(checkpoint.proposalId,p.proposalId);assert.equal(checkpoint.effect.version,effect.version);assert.equal(checkpoint.effect.status,'healthy');assert.equal(checkpoint.currentService.status,'cache_stale');assert.equal(checkpoint.currentService.version,effect.version+1);assert.equal(checkpoint.currentService.effects,1);
 assert.equal(s.execute(a,p.proposalId).replayed,true);assert.equal(s.inspect(a,'worker').effects,1);
}));

test('review: actual MCP checkpoint rehydrates approved incident after tool server process restart',async()=>{
 const folder=mkdtempSync(join(tmpdir(),'relayops-checkpoint-review-')),port=await freePort(),base=`http://127.0.0.1:${port}`;let child=await startServer(folder,port);
 const admin=async(path,data)=>{const r=await fetch(base+path,{method:'POST',headers:{Authorization:`Bearer ${tokens.operator}`,'content-type':'application/json'},body:JSON.stringify(data)});assert.equal(r.status,200);return r.json()};
 try{await admin('/admin/seed',{service:'checkpoint-worker',status:'paused'});const proposal=await callTool(base+'/mcp',tokens.agent,'propose_repair',{service:'checkpoint-worker',action:'resume_worker',expectedVersion:1,idempotencyKey:'mcp-checkpoint'});await stop(child);child=await startServer(folder,port);await admin('/admin/approve',{proposalId:proposal.proposalId});const checkpoint=await callTool(base+'/mcp',tokens.agent,'inspect_incident',{incidentId:'mcp-checkpoint'});assert.equal(checkpoint.status,'approved');assert.equal(checkpoint.proposalId,proposal.proposalId);assert.equal(checkpoint.effect,null);assert.equal(checkpoint.currentService.status,'paused');const foreign=await callTool(base+'/mcp',tokens.other,'inspect_incident',{incidentId:'mcp-checkpoint'});assert.deepEqual(foreign,{incidentId:'mcp-checkpoint',found:false});const result=await callTool(base+'/mcp',tokens.agent,'execute_repair',{proposalId:checkpoint.proposalId});assert.equal(result.effects,1);const completed=await callTool(base+'/mcp',tokens.agent,'inspect_incident',{incidentId:'mcp-checkpoint'});assert.equal(completed.status,'completed');assert.equal(completed.effect.proposalId,proposal.proposalId)}
 finally{await stop(child);rmSync(folder,{recursive:true,force:true})}
});

test('review: Store startup waits for a held database lock before WAL conversion',async()=>{
 const folder=mkdtempSync(join(tmpdir(),'relayops-startup-lock-review-')),path=join(folder,'state.db');
 const initial=new Store(path);initial.close();const held=new DatabaseSync(path);held.exec('PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE');
 const code=`import { Store } from ${JSON.stringify(new URL('../src/store.mjs',import.meta.url).href)};const s=new Store(process.argv[1]);s.close();console.log('opened');`;
 let release;
 try{const worker=spawn(process.execPath,['--input-type=module','-e',code,path],{stdio:['ignore','pipe','pipe']});let output='',error='';worker.stdout.on('data',x=>output+=x);worker.stderr.on('data',x=>error+=x);release=setTimeout(()=>held.exec('COMMIT'),300);const [status,signal]=await once(worker,'exit');assert.equal(status,0,error);assert.equal(signal,null);assert.match(output,/opened/)}
 finally{clearTimeout(release);if(held.isTransaction)held.exec('ROLLBACK');held.close();rmSync(folder,{recursive:true,force:true})}
});
