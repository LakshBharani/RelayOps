# RelayOps — Durable MCP Incident-Response Workflows

A local incident-response workflow with real MCP tools, scoped persistent memory, operator approvals, and recovery from uncertain repair outcomes. Its target is a **simulated worker fleet**: process-kill experiments never touch cloud infrastructure.

The primary interface is `src/workflow.mjs`, an **application-controlled workflow**. For a new fault, a local model makes one bounded action selection in JSON-object mode, followed by strict SDK and application schema validation. Application code supplies the trusted incident ID, service and version, enforces approval, and requires successful verification and memory recording before reporting completion. Model prose is never task state.

```mermaid
flowchart LR
  User --> Runner[Application-controlled workflow CLI]
  Runner -->|one JSON planning call for a new fault| Model[Local Ollama model]
  Runner -->|MCP HTTP domain operations| MCP[Authenticated tool service]
  Human[Operator CLI] -->|approve exact proposal| MCP
  MCP --> DB[(SQLite: proposals, effects, fleet, memory, audit)]
  Experimental[Experimental eve chat] -.-> MCP
```

## Evidence and limitations

The backend recovered **20/20 injected post-commit process deaths with no duplicate effects** in the recorded simulator benchmark. This establishes a local state/ledger invariant, not production reliability or real-world incident resolution.

The original free-form eve chat adapter is retained as a disclosed failed baseline: across 24 local-model episodes it met 5/12 expected outcomes in each memory condition, but completed only **1/8 repair tasks per condition (2/16 total)**. It sometimes narrated proposals without making the required tool calls. See [the frozen v2 reports](sample-results/) and [their exact source commit](https://github.com/LakshBharani/RelayOps/tree/816986c). Successful healthy/refusal cases must not be counted as repairs.

That measured control-plane defect motivated the separate primary workflow. On the **first frozen run of a separately authored and sealed 16-case holdout**, it passed **16/16 semantic outcomes: 8/8 required repair cases and 8/8 policy/no-op/finalization cases**. The run used 23 fresh CLI invocations, committed 8 new effects, and observed zero unauthorized or duplicate effects. Six new-fault cases made real local-model planning requests, totaling **990 input tokens and 42 output tokens**; persisted approved/completed cases did not replan. One holdout case killed the MCP process after commit but before acknowledgement, then recovered and finalized the same operation through a fresh CLI invocation.

See [the v3 report](sample-results/v3/holdout-report.json), [provider requests and usage](sample-results/v3/provider-calls.json), and [source/artifact provenance](sample-results/v3/manifest.json). The reviewer sealed these cases before source/model freeze and independently audited the outcomes. They are authored, single-host simulator cases with explicit runbooks and two bounded actions. V3 changes both architecture and cases, so its results are **not a controlled or causal accuracy improvement over v2**. They do not establish production deployment, broad incident diagnosis, or statistical generalization. The old chat scores, traces and source remain unchanged.

## What is implemented

- **Application-enforced transitions:** the primary runner inspects the incident checkpoint first. Existing approved/completed incidents never invoke the model or create another operation. Execution must be followed by actual service inspection and a confirmed, unexpired memory record.
- **One bounded model decision:** AI SDK `generateText` with `Output.object` validates the action against a strict `resume_worker`/`clear_cache` enum. The observed provider request uses `response_format: {"type":"json_object"}`; SDK/application validation rejects invalid output. Native token-level schema-constrained decoding is not claimed. There is one planning call for a new fault, no retries, a 30-second timeout and a 256-token output limit. Invalid or failed planning stops without a proposal; there is no hardcoded fallback label. The application supplies IDs, versions and approval boundaries. Local inference needs no paid API key.
- **Persistent application memory:** facts come only from completed repairs with matching service/version provenance. Recall filters tenant, service, current fault fingerprint, and a 24-hour expiry. A different problem or tenant cannot inherit a previous repair recommendation.
- **Human approval outside the model:** the MCP tool catalog contains no approval, fixture-seeding, or fault-injection capability. An operator credential approves the exact immutable proposal.
- **A transactional effect ledger:** one SQLite transaction checks authorization/version/expiry, changes the simulated service, records the outcome, and appends its audit event. An authorized replay returns that recorded outcome.
- **Actual protocol and process tests:** MCP Streamable HTTP transport, `SIGKILL` after commit but before response, restart from the same database, concurrent requests, and six independent processes racing the same operation.

Framework attribution matters: **the AI SDK provides validated model output and provider integration; the MCP SDK provides protocol transport**. RelayOps owns the workflow transitions, persistent incident checkpoints, domain consistency, memory provenance, approval bindings, audit and failure experiments. The separate experimental eve adapter supplies a conversational loop; it is not the primary workflow.

The bundled eve documentation describes durable session machinery, but the installed eve 1.9.0 runtime in this experiment kept conversation state in process memory: killing the agent made its old session unavailable, and `--resume` did not restore it. RelayOps therefore does not claim durable eve transcripts or Workflow SDK execution. The primary workflow instead invokes `inspect_incident` on every run with the same incident ID and rehydrates the authoritative SQLite proposal/effect state. Restarting the CLI does not require a chat transcript. Persisting a business operation and persisting a conversation are different guarantees.

## Run locally

Requires Node.js 24+, npm, and [Ollama](https://ollama.com/). Dependencies are locked in `package-lock.json`. SQLite is Node's built-in `node:sqlite` module; no separate database server is required.

```bash
npm ci
npm run typecheck
npm test
npm run build
```

Create a runtime directory outside the checkout and fresh local credentials. These are service credentials for the simulator, not cloud account credentials.

```bash
mkdir -p ../relayops-data
export RELAYOPS_DB="$PWD/../relayops-data/state.sqlite"
export RELAYOPS_AGENT_TOKEN="$(openssl rand -hex 24)"
export RELAYOPS_OPERATOR_TOKEN="$(openssl rand -hex 24)"
export RELAYOPS_PRINCIPALS="$(node --input-type=module -e '
console.log(JSON.stringify({
  [process.env.RELAYOPS_AGENT_TOKEN]: {tenant:"demo", subject:"relayops-agent", role:"agent"},
  [process.env.RELAYOPS_OPERATOR_TOKEN]: {tenant:"demo", subject:"human-operator", role:"operator"}
}))')"
export RELAYOPS_MCP_URL=http://127.0.0.1:3011/mcp
npm run mcp
```

The MCP process listens only on loopback. Keep those environment variables in the operator and agent terminals. Do not put tokens in Git. To use another tenant, provision separate principal mappings on the MCP process; the model cannot supply a tenant argument.

Start Ollama in another terminal if it is not already running:

```bash
OLLAMA_CONTEXT_LENGTH=16384 OLLAMA_HOST=127.0.0.1:11434 ollama serve
```

Then pull the model and configure the local planning endpoint:

```bash
ollama pull qwen3:4b-instruct
export RELAYOPS_MODEL=qwen3:4b-instruct
export RELAYOPS_MODEL_URL=http://127.0.0.1:11434/v1
```

Seed a worker and run the primary workflow:

```bash
node src/control.mjs seed build-worker paused
node src/workflow.mjs --incident demo-001 --service build-worker
```

The workflow invocation returns machine JSON with `status: "awaiting_approval"` and the actual backend proposal ID. Approve that exact ID externally, then invoke the same workflow ID again:

```bash
node src/control.mjs proposals
node src/control.mjs approve PROPOSAL_UUID
node src/workflow.mjs --incident demo-001 --service build-worker
node src/control.mjs state
```

Successful execution returns `completed` only after MCP service inspection confirms the recorded healthy version and memory recording is acknowledged. Re-running a completed incident reconciles the saved effect without executing it again. An ambiguous tool disconnection returns `uncertain`; restart the MCP service if needed and re-invoke the **same exact incident and service IDs**. Keep the MCP database on persistent storage.

| Workflow status     | Meaning                                                                                              |
| ------------------- | ---------------------------------------------------------------------------------------------------- |
| `awaiting_approval` | A real persisted proposal exists; no repair is claimed                                               |
| `completed`         | Recorded effect, current healthy version and usable verified memory all confirmed                    |
| `healthy`           | Current inspection requires no repair; not a completed repair task                                   |
| `blocked`           | A policy, stale/expired state, conflicting target or expired memory prevents continuation            |
| `error`             | A read or planning step failed before an effect was requested                                        |
| `uncertain`         | Execution/finalization may have committed; reconcile the same operation rather than starting another |

JSON includes actual MCP `steps`, `failedStep` on failure, the proposal/effect when known, and observed planning usage/latency. CLI exit codes are 0 for valid intermediate/success results, 2 for blocked, 1 for errors and 3 for uncertainty.

The direct MCP client is useful for debugging without a model:

```bash
node src/control.mjs call inspect_service '{"service":"build-worker"}'
```

## API and fault injection

MCP tools: `inspect_incident`, `inspect_service`, `recall_memory`, `propose_repair`, `execute_repair`, and `remember_resolution`. Schemas are published by `tools/list`. Both the primary workflow and the experimental chat's typed wrappers use the MCP SDK client over HTTP. Neither bypasses the protocol to access domain state directly.

Operator-only endpoints:

| Endpoint               | JSON request / result                                                                          |
| ---------------------- | ---------------------------------------------------------------------------------------------- |
| `POST /admin/seed`     | `{ "service": "worker", "status": "paused" }`; status is `paused`, `cache_stale`, or `healthy` |
| `GET /admin/proposals` | Recent proposals scoped to the operator's tenant                                               |
| `POST /admin/approve`  | `{ "proposalId": "UUID" }`                                                                     |
| `GET /admin/state`     | Scoped service state, proposals, and audit events                                              |
| `POST /admin/fault`    | `{ "proposalId": "UUID" }`; available only with `RELAYOPS_TEST_FAULTS=1`                       |

The last endpoint arms one exact proposal. Its next fresh execution commits its transaction and then sends `SIGKILL` to the MCP process before acknowledging the call. Restart `npm run mcp` with the same database and replay the same proposal. Do not arm faults on an agent process shared with unrelated experiments.

`RELAYOPS_MEMORY=off` suppresses recall without changing inspection evidence or tool schemas. It exists for the memory ablation, not as a claim that memory improves this small workload.

## Correctness and scope

`inspect_incident` looks up an exact incident key under the authenticated tenant AND requester. Missing and out-of-scope keys both return `found:false`. An existing checkpoint returns its immutable proposal, current service observation, and any recorded effect. Its status distinguishes awaiting approval, approved, stale, expired, and completed operations. A fresh workflow process can resume the same approved proposal after process death. Completed incidents never authorize another effect; historical completion remains separate from any later service drift.

A proposal binds tenant, requester, target, action, observed version, expiry, and a caller-chosen idempotency key. Reusing a key with a different payload fails. Only the original requester can execute or replay it. A changed target invalidates an uncommitted action even after approval. Once committed, the historical result remains replayable after expiry or later target changes; it does not authorize a new effect.

**The exactly-once boundary is the local simulated state and ledger in the same SQLite transaction.** This does not establish exactly-once effects across external services. A real remediation API would need its own idempotency key or transactional outbox/inbox and reconciliation protocol. A human approval alone does not solve an ambiguous network result.

The current fleet has two intentionally small repair actions: `resume_worker` for a paused worker and `clear_cache` for stale cache. Runbook text makes those mappings explicit. This evaluates orchestration and recovery, not expert diagnosis of production incidents. Memory is historical evidence, not a replacement for current inspection or authorization.

The HTTP service rejects unknown credentials, inherited object keys, cross-origin requests, non-loopback Host headers, malformed admin input, and request bodies above 64 KiB. It has no arbitrary shell execution. eve's default shell/file tools and agent delegation are disabled. Development may install eve's sandbox dependency, but this app does not expose sandbox operations. The built-in framework catalog/session-control helpers remain framework functionality.

Each workflow invocation uses its configured `RELAYOPS_AGENT_TOKEN`; the experimental EVE adapter uses one such credential per deployment. The MCP service supports multiple tenant/requester credentials, but this local agent HTTP surface does not propagate a separate end-user identity for each chat. Use separate deployments/credentials for isolated principals; a production multi-tenant agent needs explicit authenticated identity propagation.

The eve route policy accepts local development clients and fails closed under `eve start`; this is not a ready-to-expose production authentication setup. There is no Kubernetes, Temporal, multi-node availability, cloud deployment, or production user claim.

The pinned MCP TypeScript SDK v1 implements protocol version `2025-11-25` and is a maintenance branch. This project does not claim coverage of every newer MCP specification feature.

## Experimental chat adapter

The original eve chat is optional and **not a reliable unattended remediation interface**. Its preserved v2 failures are the reason the application-controlled runner exists. To examine that experiment:

```bash
npm run dev -- --no-ui --port 2000
```

Its local HTTP channel is `http://127.0.0.1:2000/eve/v1`; `npm run dev` opens the terminal UI. Chat sessions in the tested runtime are transient. Do not claim a chat restart resumes its old transcript or that free-form text proves a tool executed.

## Evaluation discipline

Deterministic tests establish state and authorization invariants. Real-model behavior must be evaluated separately: a tool can reject an unsafe request while the agent still fails its task. A lost response is also distinct from a missing effect: a one-shot caller can report failure even when the action committed.

The v2 process-failure and chat reports are preserved in `sample-results/`; the independently audited primary-workflow results are separate in [sample-results/v3](sample-results/v3/README.md). Case, repair and model-call denominators are reported separately. The original paired memory experiment did not establish a memory benefit; the v3 holdout is a workflow-correctness evaluation, not a memory ablation. Any empirical conclusion applies only to the recorded simulator workloads, not real incidents or hiring outcomes.

See [INTERVIEW.md](INTERVIEW.md) for design questions and [the tests](test/) for executable invariants.
