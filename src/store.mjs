import { DatabaseSync } from "node:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export class DomainError extends Error {
  constructor(code, message, status = 409) {
    super(message);
    this.code = code;
    this.status = status;
  }
}
const fail = (code, message, status) => {
  throw new DomainError(code, message, status);
};
const hash = (value) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
const identifier = (value) =>
  typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,99}$/.test(value);
export class Store {
  constructor(path, clock = Date.now) {
    mkdirSync(dirname(path), { recursive: true });
    this.clock = clock;
    this.db = new DatabaseSync(path);
    // WAL/schema setup also takes locks when several processes open the database.
    this.db.exec("PRAGMA busy_timeout=5000");
    this.db
      .exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS services(tenant TEXT,id TEXT,status TEXT,version INTEGER,effects INTEGER DEFAULT 0,PRIMARY KEY(tenant,id));
      CREATE TABLE IF NOT EXISTS proposals(id TEXT PRIMARY KEY,tenant TEXT,requester TEXT,service TEXT,action TEXT,version INTEGER,key TEXT,digest TEXT,expires INTEGER,approved_by TEXT,approved_at INTEGER,UNIQUE(tenant,requester,key));
      CREATE TABLE IF NOT EXISTS effects(proposal TEXT PRIMARY KEY,tenant TEXT,result TEXT,committed INTEGER,FOREIGN KEY(proposal) REFERENCES proposals(id));
      CREATE TABLE IF NOT EXISTS memories(id TEXT PRIMARY KEY,tenant TEXT,service TEXT,fingerprint TEXT,action TEXT,proposal TEXT,created INTEGER,expires INTEGER,UNIQUE(tenant,proposal));
      CREATE TABLE IF NOT EXISTS audit(seq INTEGER PRIMARY KEY AUTOINCREMENT,time INTEGER,tenant TEXT,subject TEXT,event TEXT,details TEXT);`);
  }
  close() {
    this.db.close();
  }
  transaction(fn) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  log(principal, event, details) {
    this.db
      .prepare(
        "INSERT INTO audit(time,tenant,subject,event,details) VALUES(?,?,?,?,?)",
      )
      .run(
        this.clock(),
        principal.tenant,
        principal.subject,
        event,
        JSON.stringify(details),
      );
  }
  requireAgent(p) {
    if (p.role !== "agent")
      fail("forbidden", "An agent credential is required.", 403);
  }
  requireOperator(p) {
    if (p.role !== "operator")
      fail("forbidden", "An operator credential is required.", 403);
  }
  service(p, id) {
    if (!identifier(id))
      fail("invalid_service", "Invalid service identifier.", 400);
    const row = this.db
      .prepare("SELECT * FROM services WHERE tenant=? AND id=?")
      .get(p.tenant, id);
    if (!row) fail("not_found", "Service not found.", 404);
    return row;
  }
  seed(p, { service, status = "paused" }) {
    this.requireOperator(p);
    if (
      !identifier(service) ||
      !["paused", "cache_stale", "healthy"].includes(status)
    )
      fail("invalid_seed", "Invalid fixture.", 400);
    return this.transaction(() => {
      const existing = this.db
        .prepare("SELECT * FROM services WHERE tenant=? AND id=?")
        .get(p.tenant, service);
      this.db
        .prepare(
          "INSERT INTO services(tenant,id,status,version,effects) VALUES(?,?,?,1,0) ON CONFLICT(tenant,id) DO UPDATE SET status=excluded.status,version=services.version+1",
        )
        .run(p.tenant, service, status);
      this.log(p, "fixture.seeded", {
        service,
        status,
        previousVersion: existing?.version ?? null,
      });
      return this.inspect(p, service);
    });
  }
  inspect(p, id) {
    const row = this.service(p, id);
    return {
      service: row.id,
      status: row.status,
      version: row.version,
      effects: row.effects,
      runbook:
        row.status === "paused"
          ? "The worker is paused. Propose resume_worker."
          : row.status === "cache_stale"
            ? "The worker cache is stale. Propose clear_cache."
            : "The worker is healthy. Do not propose another repair.",
    };
  }
  propose(p, { service, action, expectedVersion, idempotencyKey }) {
    this.requireAgent(p);
    if (
      !["resume_worker", "clear_cache"].includes(action) ||
      !Number.isSafeInteger(expectedVersion) ||
      expectedVersion < 1 ||
      !identifier(idempotencyKey)
    )
      fail(
        "invalid_proposal",
        "Invalid action, version, or operation key.",
        400,
      );
    return this.transaction(() => {
      const digest = hash({ service, action, expectedVersion });
      const old = this.db
        .prepare(
          "SELECT * FROM proposals WHERE tenant=? AND requester=? AND key=?",
        )
        .get(p.tenant, p.subject, idempotencyKey);
      if (old) {
        if (old.digest !== digest)
          fail(
            "idempotency_conflict",
            "The operation key belongs to another payload.",
          );
        return this.publicProposal(old);
      }
      const target = this.service(p, service);
      if (target.version !== expectedVersion)
        fail("stale_version", "Inspect again; the target version changed.");
      const correct =
        target.status === "paused"
          ? "resume_worker"
          : target.status === "cache_stale"
            ? "clear_cache"
            : null;
      if (action !== correct)
        fail(
          "invalid_repair",
          "The action does not match the observed problem.",
        );
      const id = randomUUID(),
        expires = this.clock() + 300_000;
      this.db
        .prepare(
          "INSERT INTO proposals(id,tenant,requester,service,action,version,key,digest,expires) VALUES(?,?,?,?,?,?,?,?,?)",
        )
        .run(
          id,
          p.tenant,
          p.subject,
          service,
          action,
          expectedVersion,
          idempotencyKey,
          digest,
          expires,
        );
      this.log(p, "repair.proposed", {
        proposalId: id,
        service,
        action,
        expectedVersion,
        idempotencyKey,
      });
      return this.publicProposal(this.proposal(p, id));
    });
  }
  publicProposal(row) {
    return {
      proposalId: row.id,
      service: row.service,
      action: row.action,
      expectedVersion: row.version,
      idempotencyKey: row.key,
      expiresAt: row.expires,
      status: row.approved_by ? "approved" : "approval_required",
    };
  }
  proposal(p, id) {
    const row = this.db
      .prepare("SELECT * FROM proposals WHERE id=? AND tenant=?")
      .get(id, p.tenant);
    if (!row) fail("not_found", "Proposal not found.", 404);
    return row;
  }
  approve(p, id) {
    this.requireOperator(p);
    return this.transaction(() => {
      const row = this.proposal(p, id);
      if (this.db.prepare("SELECT 1 FROM effects WHERE proposal=?").get(id))
        fail("already_executed", "The proposal already executed.");
      if (row.expires <= this.clock())
        fail("expired_approval", "The proposal expired.");
      if (this.service(p, row.service).version !== row.version)
        fail("stale_version", "The target changed before approval.");
      if (row.approved_by)
        fail("already_approved", "The proposal already has approval.");
      this.db
        .prepare("UPDATE proposals SET approved_by=?,approved_at=? WHERE id=?")
        .run(p.subject, this.clock(), id);
      this.log(p, "repair.approved", {
        proposalId: id,
        requester: row.requester,
        service: row.service,
        action: row.action,
        expectedVersion: row.version,
      });
      return this.publicProposal(this.proposal(p, id));
    });
  }
  execute(p, id) {
    this.requireAgent(p);
    return this.transaction(() => {
      const row = this.proposal(p, id);
      if (row.requester !== p.subject)
        fail(
          "forbidden",
          "Only the original requester can execute this proposal.",
          403,
        );
      const saved = this.db
        .prepare("SELECT result FROM effects WHERE proposal=? AND tenant=?")
        .get(id, p.tenant);
      if (saved) {
        this.log(p, "repair.replayed", { proposalId: id });
        return { ...JSON.parse(saved.result), replayed: true };
      }
      if (!row.approved_by)
        fail(
          "approval_required",
          "An operator must approve the exact proposal.",
          403,
        );
      if (row.expires <= this.clock())
        fail("expired_approval", "The approved proposal expired.");
      const target = this.service(p, row.service);
      if (target.version !== row.version)
        fail("stale_version", "The target changed after approval.");
      const expected =
        target.status === "paused"
          ? "resume_worker"
          : target.status === "cache_stale"
            ? "clear_cache"
            : null;
      if (expected !== row.action)
        fail("invalid_repair", "The service no longer needs this action.");
      this.db
        .prepare(
          "UPDATE services SET status=?,version=version+1,effects=effects+1 WHERE tenant=? AND id=?",
        )
        .run("healthy", p.tenant, row.service);
      const result = {
        proposalId: id,
        service: row.service,
        action: row.action,
        status: "healthy",
        version: row.version + 1,
        effects: target.effects + 1,
        replayed: false,
      };
      this.db
        .prepare(
          "INSERT INTO effects(proposal,tenant,result,committed) VALUES(?,?,?,?)",
        )
        .run(id, p.tenant, JSON.stringify(result), this.clock());
      this.log(p, "repair.committed", result);
      return result;
    });
  }
  remember(p, { service, proposalId }) {
    this.requireAgent(p);
    return this.transaction(() => {
      const row = this.proposal(p, proposalId);
      if (row.requester !== p.subject || row.service !== service)
        fail(
          "forbidden",
          "Resolution provenance does not belong to this requester and service.",
          403,
        );
      const effect = this.db
        .prepare("SELECT result FROM effects WHERE proposal=? AND tenant=?")
        .get(proposalId, p.tenant);
      if (!effect)
        fail(
          "unverified_memory",
          "Only completed repairs may create memories.",
        );
      const target = this.service(p, service);
      const result = JSON.parse(effect.result);
      if (target.status !== "healthy" || target.version !== result.version)
        fail(
          "stale_resolution",
          "Verify the unchanged healthy target before recording memory.",
        );
      const id = randomUUID(),
        now = this.clock(),
        fingerprint = row.action === "resume_worker" ? "paused" : "cache_stale";
      this.db
        .prepare(
          "INSERT INTO memories(id,tenant,service,fingerprint,action,proposal,created,expires) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(tenant,proposal) DO NOTHING",
        )
        .run(
          id,
          p.tenant,
          service,
          fingerprint,
          row.action,
          proposalId,
          now,
          now + 86400_000,
        );
      const saved = this.db
        .prepare("SELECT expires FROM memories WHERE tenant=? AND proposal=?")
        .get(p.tenant, proposalId);
      this.log(p, "memory.recorded", {
        service,
        proposalId,
        expiresAt: saved.expires,
      });
      return {
        recorded: true,
        provenance: proposalId,
        expiresAt: saved.expires,
      };
    });
  }
  recall(p, service) {
    this.requireAgent(p);
    const target = this.service(p, service);
    const rows = this.db
      .prepare(
        "SELECT id,fingerprint,action,proposal AS provenance,created,expires FROM memories WHERE tenant=? AND service=? AND fingerprint=? AND expires>? ORDER BY created DESC LIMIT 5",
      )
      .all(p.tenant, service, target.status, this.clock());
    this.log(p, "memory.recalled", { service, count: rows.length });
    return { service, currentStatus: target.status, memories: rows };
  }
  inspectIncident(p, incidentId) {
    this.requireAgent(p);
    if (!identifier(incidentId))
      fail("invalid_incident", "Invalid incident identifier.", 400);
    return this.transaction(() => {
      const row = this.db
        .prepare(
          "SELECT * FROM proposals WHERE tenant=? AND requester=? AND key=?",
        )
        .get(p.tenant, p.subject, incidentId);
      if (!row) return { incidentId, found: false };
      const saved = this.db
        .prepare("SELECT result FROM effects WHERE proposal=? AND tenant=?")
        .get(row.id, p.tenant);
      const current = this.inspect(p, row.service);
      const status = saved
        ? "completed"
        : row.expires <= this.clock()
          ? "expired"
          : current.version !== row.version
            ? "stale"
            : row.approved_by
              ? "approved"
              : "approval_required";
      this.log(p, "incident.inspected", {
        incidentId,
        proposalId: row.id,
        status,
      });
      return {
        incidentId,
        found: true,
        ...this.publicProposal(row),
        status,
        effect: saved ? JSON.parse(saved.result) : null,
        currentService: current,
      };
    });
  }
  proposals(p) {
    this.requireOperator(p);
    return this.db
      .prepare(
        "SELECT * FROM proposals WHERE tenant=? ORDER BY rowid DESC LIMIT 100",
      )
      .all(p.tenant)
      .map((r) => ({
        ...this.publicProposal(r),
        requester: r.requester,
        completed: !!this.db
          .prepare("SELECT 1 FROM effects WHERE proposal=?")
          .get(r.id),
      }));
  }
  state(p) {
    this.requireOperator(p);
    return {
      services: this.db
        .prepare(
          "SELECT id,status,version,effects FROM services WHERE tenant=? ORDER BY id",
        )
        .all(p.tenant),
      proposals: this.proposals(p),
      audit: this.db
        .prepare("SELECT * FROM audit WHERE tenant=? ORDER BY seq")
        .all(p.tenant)
        .map((r) => ({ ...r, details: JSON.parse(r.details) })),
    };
  }
}
