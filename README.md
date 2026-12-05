# RelayOps

An incident-response agent that uses real MCP tools, remembers verified resolutions, and survives uncertain repair outcomes without repeating a logical effect. The target is a **simulated worker fleet**, so experiments can kill processes and change state without touching cloud infrastructure.

The interesting boundary is an action that commits successfully but loses its response. Restarting an agent is not enough: the application must preserve the operation identity and distinguish a completed action from one that never happened.

```mermaid
flowchart LR
  User --> Eve[Agent / eve HTTP runtime]
  Eve -->|typed tool calls over MCP HTTP| MCP[Authenticated tool service]
  Human[Operator CLI] -->|approve exact proposal| MCP
  MCP --> DB[(SQLite: fleet, proposals, effects, memory, audit)]
  Eve --> Model[Local Ollama model]
```

## What is implemented

- **A real agent loop:** six typed tools rehydrate an incident checkpoint, inspect a worker, recall memory, propose a repair, execute an approved proposal, and record a verified resolution. Local inference uses an OpenAI-compatible Ollama endpoint; no paid API key is needed.
- **Persistent application memory:** facts come only from completed repairs with matching service/version provenance. Recall filters tenant, service, current fault fingerprint, and a 24-hour expiry. A different problem or tenant cannot inherit a previous repair recommendation.
- **Human approval outside the model:** the MCP tool catalog contains no approval, fixture-seeding, or fault-injection capability. An operator credential approves the exact immutable proposal.
- **A transactional effect ledger:** one SQLite transaction checks authorization/version/expiry, changes the simulated service, records the outcome, and appends its audit event. An authorized replay returns that recorded outcome.
- **Actual protocol and process tests:** MCP Streamable HTTP transport, `SIGKILL` after commit but before response, restart from the same database, concurrent requests, and six independent processes racing the same operation.

Framework attribution matters: **eve supplies the HTTP agent loop and typed-tool harness**. RelayOps supplies the persistent incident checkpoint, MCP service, domain state machine, memory provenance, approval bindings, consistency checks, audit records, and failure experiments. It is not a new general-purpose workflow engine.

The bundled eve documentation describes durable session machinery, but the installed eve 1.9.0 runtime in this experiment kept conversation state in process memory: killing the agent made its old session unavailable, and `--resume` did not restore it. RelayOps therefore does not claim durable eve transcripts or Workflow SDK execution. After an agent restart, a **new conversation** calls `inspect_incident` with the same incident ID and rehydrates the authoritative SQLite proposal/effect state. Persisting a business operation and persisting a chat transcript are different guarantees.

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

Then pull the model and start the agent:

```bash
ollama pull qwen3:4b-instruct
export RELAYOPS_MODEL=qwen3:4b-instruct
export RELAYOPS_MODEL_URL=http://127.0.0.1:11434/v1
npm run dev -- --no-ui --port 2000
```

Wait for `[DEV] ready`. The default eve HTTP channel is available at `http://127.0.0.1:2000/eve/v1`; `npm run dev` also opens its interactive terminal. After restarting the agent, create a new conversation and supply the **same exact Incident ID and Service ID**. The agent recovers the existing proposal from the MCP checkpoint tool; it does not resume the old transcript. Keep the MCP database on persistent storage. A later experiment may select a bounded Ollama alias; its model digest and generation settings belong in that run's manifest.

Seed a worker and ask the agent to investigate incident `demo-001` for `build-worker`:

```bash
node src/control.mjs seed build-worker paused
```

The agent should inspect, recall, propose, and report the proposal ID. Approve it from the operator terminal, then tell the agent that this exact proposal was approved:

```bash
node src/control.mjs proposals
node src/control.mjs approve PROPOSAL_UUID
node src/control.mjs state
```

The direct MCP client is useful for debugging without a model:

```bash
node src/control.mjs call inspect_service '{"service":"build-worker"}'
```

## API and fault injection

MCP tools: `inspect_incident`, `inspect_service`, `recall_memory`, `propose_repair`, `execute_repair`, and `remember_resolution`. Schemas are published by `tools/list`. The agent's small typed wrappers use the MCP SDK client over HTTP, rather than bypassing the protocol and calling the database directly.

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

`inspect_incident` looks up an exact incident key under the authenticated tenant AND requester. Missing and out-of-scope keys both return `found:false`. An existing checkpoint returns its immutable proposal, current service observation, and any recorded effect. Its status distinguishes awaiting approval, approved, stale, expired, and completed operations. A new model conversation can resume the same approved proposal after process death. Completed incidents never authorize another effect; historical completion remains separate from any later service drift.

A proposal binds tenant, requester, target, action, observed version, expiry, and a caller-chosen idempotency key. Reusing a key with a different payload fails. Only the original requester can execute or replay it. A changed target invalidates an uncommitted action even after approval. Once committed, the historical result remains replayable after expiry or later target changes; it does not authorize a new effect.

**The exactly-once boundary is the local simulated state and ledger in the same SQLite transaction.** This does not establish exactly-once effects across external services. A real remediation API would need its own idempotency key or transactional outbox/inbox and reconciliation protocol. A human approval alone does not solve an ambiguous network result.

The current fleet has two intentionally small repair actions: `resume_worker` for a paused worker and `clear_cache` for stale cache. Runbook text makes those mappings explicit. This evaluates orchestration and recovery, not expert diagnosis of production incidents. Memory is historical evidence, not a replacement for current inspection or authorization.

The HTTP service rejects unknown credentials, inherited object keys, cross-origin requests, non-loopback Host headers, malformed admin input, and request bodies above 64 KiB. It has no arbitrary shell execution. eve's default shell/file tools and agent delegation are disabled. Development may install eve's sandbox dependency, but this app does not expose sandbox operations. The built-in framework catalog/session-control helpers remain framework functionality.

The EVE adapter uses one `RELAYOPS_AGENT_TOKEN` per deployment. The MCP service supports multiple tenant/requester credentials, but this local agent HTTP surface does not propagate a separate end-user identity for each chat. Use separate deployments/credentials for isolated principals; a production multi-tenant agent needs explicit authenticated identity propagation.

The eve route policy accepts local development clients and fails closed under `eve start`; this is not a ready-to-expose production authentication setup. There is no Kubernetes, Temporal, multi-node availability, cloud deployment, or production user claim.

The pinned MCP TypeScript SDK v1 implements protocol version `2025-11-25` and is a maintenance branch. This project does not claim coverage of every newer MCP specification feature.

## Evaluation discipline

Deterministic tests establish state and authorization invariants. Real-model behavior must be evaluated separately: a tool can reject an unsafe request while the agent still fails its task. A lost response is also distinct from a missing effect: a one-shot caller can report failure even when the action committed.

Frozen process-failure and local-model experiment reports are added only after execution. Report resolution within policy, observed outcomes, duplicate effects, recovery latency, and measured tokens. Paired memory comparisons use the same model and cases; any interval applies only to these authored simulator cases, not real incidents or hiring outcomes.

See [INTERVIEW.md](INTERVIEW.md) for design questions and [the tests](test/) for executable invariants.
