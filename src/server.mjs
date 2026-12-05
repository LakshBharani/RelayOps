import { createServer } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { Store, DomainError } from "./store.mjs";

const port = Number(process.env.RELAYOPS_PORT ?? 3011),
  host = "127.0.0.1";
if (!process.env.RELAYOPS_DB || !process.env.RELAYOPS_PRINCIPALS)
  throw new Error(
    "Set RELAYOPS_DB and RELAYOPS_PRINCIPALS; no anonymous/default credentials.",
  );
const principals = JSON.parse(process.env.RELAYOPS_PRINCIPALS);
if (
  !Object.keys(principals).length ||
  Object.entries(principals).some(
    ([token, p]) =>
      token.length < 16 ||
      typeof p.tenant !== "string" ||
      !p.tenant ||
      typeof p.subject !== "string" ||
      !p.subject ||
      !["agent", "operator"].includes(p.role),
  )
)
  throw new Error(
    "Invalid principal configuration; tokens need at least16characters.",
  );
const store = new Store(process.env.RELAYOPS_DB);
let fault = null;
const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,99}$/);
function mcp(principal) {
  const server = new McpServer({ name: "relayops", version: "0.1.0" });
  const register = (name, description, inputSchema, fn) =>
    server.registerTool(name, { description, inputSchema }, async (args) => {
      try {
        const result = fn(args);
        if (
          name === "execute_repair" &&
          fault?.tenant === principal.tenant &&
          fault.proposalId === args.proposalId &&
          !result.replayed
        ) {
          fault = null;
          process.kill(process.pid, "SIGKILL");
        }
        return {
          content: [{ type: "text", text: JSON.stringify(result) }],
          structuredContent: result,
        };
      } catch (error) {
        if (!(error instanceof DomainError)) throw error;
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: error.code,
                message: error.message,
              }),
            },
          ],
        };
      }
    });
  register(
    "inspect_incident",
    "Rehydrate a persistent incident checkpoint by the exact incident ID. Scoped to the authenticated tenant and requester. Read this before proposing or resuming a repair.",
    { incidentId: id },
    ({ incidentId }) => store.inspectIncident(principal, incidentId),
  );
  register(
    "inspect_service",
    "Inspect a simulated worker status and current version.",
    { service: id },
    ({ service }) => store.inspect(principal, service),
  );
  register(
    "recall_memory",
    "Recall unexpired verified resolutions matching this tenant, service and current problem.",
    { service: id },
    ({ service }) =>
      process.env.RELAYOPS_MEMORY === "off"
        ? {
            service,
            currentStatus: store.inspect(principal, service).status,
            memories: [],
            disabled: true,
          }
        : store.recall(principal, service),
  );
  register(
    "propose_repair",
    "Propose resume_worker for paused or clear_cache for cache_stale. A human operator must approve before execution. Reuse the same operation key for retries.",
    {
      service: id,
      action: z.enum(["resume_worker", "clear_cache"]),
      expectedVersion: z.number().int().positive(),
      idempotencyKey: id,
    },
    (args) => store.propose(principal, args),
  );
  register(
    "execute_repair",
    "Execute an operator-approved proposal. Reuse the exact proposalId after uncertain outcomes; the atomic ledger deduplicates retries.",
    { proposalId: z.string().uuid() },
    ({ proposalId }) => store.execute(principal, proposalId),
  );
  register(
    "remember_resolution",
    "Persist a verified completed repair as tenant-scoped memory; no arbitrary memory text can be inserted.",
    { service: id, proposalId: z.string().uuid() },
    (args) => store.remember(principal, args),
  );
  return server;
}
const json = (res, status, data) => {
  res.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(data));
};
async function body(req) {
  let bytes = 0,
    text = "";
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > 65536)
      throw new DomainError(
        "body_too_large",
        "Maximum request size is 64 KiB.",
        413,
      );
    text += chunk;
  }
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    throw new DomainError("invalid_json", "Invalid JSON.", 400);
  }
}
const http = createServer(async (req, res) => {
  try {
    if (
      !new Set([`localhost:${port}`, `127.0.0.1:${port}`]).has(req.headers.host)
    )
      throw new DomainError("invalid_host", "Loopback Host required.", 403);
    if (
      req.headers.origin &&
      !new Set([`http://localhost:${port}`, `http://127.0.0.1:${port}`]).has(
        req.headers.origin,
      )
    )
      throw new DomainError(
        "invalid_origin",
        "Cross-origin requests refused.",
        403,
      );
    if (req.url === "/health" && req.method === "GET")
      return json(res, 200, { ok: true });
    const match = /^Bearer (.+)$/.exec(req.headers.authorization ?? ""),
      principal =
        match && Object.hasOwn(principals, match[1]) && principals[match[1]];
    if (!principal)
      throw new DomainError(
        "unauthorized",
        "Valid bearer token required.",
        401,
      );
    if (req.url === "/mcp") {
      if (req.method !== "POST")
        return json(res, 405, { error: "method_not_allowed" });
      const data = await body(req);
      const server = mcp(principal),
        transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
          enableJsonResponse: true,
        });
      await server.connect(transport);
      res.on("close", () => {
        transport.close();
        server.close();
      });
      await transport.handleRequest(req, res, data);
      return;
    }
    store.requireOperator(principal);
    if (req.url === "/admin/state" && req.method === "GET")
      return json(res, 200, store.state(principal));
    if (req.url === "/admin/proposals" && req.method === "GET")
      return json(res, 200, store.proposals(principal));
    if (req.method !== "POST") return json(res, 404, { error: "not_found" });
    const data = await body(req);
    if (req.url === "/admin/seed") {
      const parsed = z
        .object({
          service: id,
          status: z
            .enum(["paused", "cache_stale", "healthy"])
            .default("paused"),
        })
        .strict()
        .safeParse(data);
      if (!parsed.success)
        throw new DomainError("invalid_input", "Invalid seed payload.", 400);
      return json(res, 200, store.seed(principal, parsed.data));
    }
    if (req.url === "/admin/approve") {
      const parsed = z
        .object({ proposalId: z.string().uuid() })
        .strict()
        .safeParse(data);
      if (!parsed.success)
        throw new DomainError(
          "invalid_input",
          "Invalid approval payload.",
          400,
        );
      return json(res, 200, store.approve(principal, parsed.data.proposalId));
    }
    if (req.url === "/admin/fault") {
      const parsed = z
        .object({ proposalId: z.string().uuid() })
        .strict()
        .safeParse(data);
      if (!parsed.success)
        throw new DomainError("invalid_input", "Invalid fault payload.", 400);
      if (process.env.RELAYOPS_TEST_FAULTS !== "1")
        throw new DomainError(
          "faults_disabled",
          "Fault injection is disabled.",
          403,
        );
      const proposal = store.proposal(principal, data.proposalId);
      fault = { tenant: principal.tenant, proposalId: proposal.id };
      store.log(principal, "test.fault_armed", { proposalId: proposal.id });
      return json(res, 200, { armed: true, point: "after_commit_before_ack" });
    }
    return json(res, 404, { error: "not_found" });
  } catch (error) {
    if (!res.headersSent)
      json(res, error.status ?? 500, {
        error: error.code ?? "internal_error",
        message:
          error instanceof DomainError ? error.message : "Internal error.",
      });
    else res.end();
    if (!(error instanceof DomainError)) console.error(error);
  }
});
http.listen(port, host, () =>
  console.log(
    JSON.stringify({
      ready: true,
      pid: process.pid,
      url: `http://${host}:${port}`,
      db: process.env.RELAYOPS_DB,
    }),
  ),
);
process.on("SIGTERM", () =>
  http.close(() => {
    store.close();
    process.exit(0);
  }),
);
