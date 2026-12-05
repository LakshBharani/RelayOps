# Explain RelayOps

**Why not simply retry every tool?** A network failure can happen before a request, during execution, or after a successful commit. A new operation key on every attempt can duplicate a side effect. RelayOps preserves the application proposal ID and records its result in the same transaction as the simulated effect. Transport-level retry is not the correctness mechanism.

**What did the framework provide?** eve uses the Workflow SDK to persist sessions and checkpoints. The application owns its business-state consistency boundary: scoped identities, immutable proposals, operator approvals, action validation, versions, expiry, idempotency, memory provenance, and audit. Session recovery and business effect recovery are tested separately.

**Why does replay ignore an expired approval?** It returns the result of an effect that was authorized and already committed, after checking tenant and requester. It does not perform a new action. Applying current-version or expiry checks before the ledger lookup would make a successful but unacknowledged operation impossible to reconcile once the version advances.

**Is this distributed exactly-once processing?** No. The fleet state and effect ledger share one SQLite transaction. For an external provider, use a provider-supported idempotency key or an outbox/inbox plus reconciliation; cross-service atomicity is a different problem. SQLite WAL and `BEGIN IMMEDIATE` coordinate the local readers/writers, including independent processes using the same database.

**How does approval resist prompt injection?** The model receives no approval tool or operator token. Approval comes through an authenticated operator endpoint and binds a specific immutable target/action/version. The server rechecks requester, tenant, expiry and target state. Prompts explain policy, but policy enforcement lives in code.

**Why scoped memory rather than arbitrary notes?** A model-written free-form note could assert an unverified fix or smuggle instructions across incidents. This prototype records only a completed repair, its source proposal and timestamps, and recalls it for the same tenant/service/fault fingerprint while unexpired. It cannot prove that natural-language memory would be safe in a broader system; it deliberately narrows the storage model.

**Does memory improve the agent?** Not assumed. The tiny simulator already publishes explicit runbook mappings, so historical memory may add no task-quality benefit and may cost tokens. A paired memory-off ablation should report that honestly. Statistical rigor is more useful than inventing a success improvement.

**Why are the tests meaningful?** They exercise a real MCP transport, actual process termination after an atomic commit and before acknowledgement, restart from persisted data, cross-tenant and cross-requester replay denial, six-process concurrency, stale/expired approval refusal and memory expiry/provenance. Those are failure boundaries, not tests that merely repeat a prompt.

**What would production require?** Real identity management and TLS, workload-specific action adapters, provider-level idempotency or reconciliation, operational access control, durable deployment storage, bounded retention, metrics/alerts, realistic private evaluation tasks, resource limits, high availability, and concurrency/load testing beyond this local simulator. Kubernetes manifests alone would not establish those properties.
