# Version 3: application-controlled incident workflow

This is the first frozen run on the independently authored sixteen-case holdout. The reviewer sealed the case bytes before the runner/evaluator/model freeze and released them afterward; see `holdout-seal.json`, `preholdout-freeze.json`, and the exact published `eval/holdout-v3.json`.

All **16 expected semantic outcomes** passed, comprising **8 required repair cases** and **8 non-repair policy cases**. Only six new-repair cases required model planning: all six used actual JSON-mode local-model requests with strict application schema validation. Approved/completed checkpoints were reconciled by application code without replanning. The run made 23 real CLI invocations and observed 990 input tokens and 42 output tokens, with zero unauthorized or duplicate effects. One case actually killed the MCP process after commit but before acknowledgment and then reconciled the same operation through a new CLI invocation.

The completion signal is application-derived. It requires actual healthy-state inspection at the recorded effect version and confirmed unexpired memory with matching provenance. The model selects only a bounded action for new repairs; application code supplies trusted IDs and versions, requires human approval, owns ordered execution, and prevents free-form prose from inventing completed transitions. No hardcoded fallback planner substitutes an action if the real model fails.

This does **not** erase the free-form chat failures. Historical v2 remains unchanged in the parent `sample-results/` directory and commit `816986c`: only2/16 repair completions and a failed final verification/memory replication. V3 uses a different architecture and new cases; no causal uplift or controlled accuracy comparison is claimed.

These are authored, single-host simulated-fleet cases with complete runbook hints and two bounded actions. Passing them establishes the tested workflow/authorization/recovery behavior, not production deployment, broad diagnosis, statistical generalization, or autonomous incident-response readiness.

- `holdout-report.json`: exact case, repair and policy denominators plus structured CLI results.
- `provider-calls.json`: real model request/response bodies and provider usage.
- `cases/`: independent before/after service, proposal, audit and foreign-tenant state for every case.
- `manifest.json`: frozen source and per-case artifact hashes.
- `freeze.json`: actual runtime model/configuration/source provenance.
- `development-smoke.json`: ordinary pre-holdout model/proposal/approval/replay smoke, separate from heldout results.

The actual provider request uses `response_format: {"type":"json_object"}`. AI SDK/Zod performs strict application schema validation of the bounded action; native schema-constrained decoding is not claimed.
