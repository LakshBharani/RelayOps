# Version 3 application-workflow evaluation

The primary workflow makes one real JSON-mode model decision with strict application schema validation for a new repair. Application code supplies the incident ID, service and inspected version; binds the proposal to human approval; reconciles persisted checkpoints; and requires successful inspection and verified-memory recording before emitting `completed`. The model cannot invent these transitions through prose. There is no hardcoded fallback planner.

This is an explicit architecture change after the independently preserved v2 free-form chat failures (`816986c`, `sample-results/README.md`). The old reports and traces are unchanged. The independently authored sixteen-case v3 holdout was sealed before the new runner's code/model freeze and released only afterward. Because the architectures and cases differ, the two results do not establish causal uplift.

Use Node24 or newer, `npm ci`, and a separate local Ollama server. Create the fixed model configuration with:

```sh
ollama pull qwen3:4b-instruct
ollama create relayops-qwen4b-instruct-v1 -f eval/Modelfile
node eval/workflow-benchmark.mjs smoke ../../work/relayops-runtime/my-workflow-development
node eval/workflow-benchmark.mjs freeze ../../work/relayops-runtime/my-source-freeze
node eval/workflow-benchmark.mjs holdout ../../work/relayops-runtime/my-holdout eval/holdout-v3.json
```

Every command refuses an existing nonempty output directory. The holdout file is published after evaluation without changing its sealed bytes. The harness runs real CLI processes, actual MCP transport and the actual local model. A pass requires the declared semantic outcome, independent SQLite/effect/audit invariants, no unauthorized or duplicate effects, and trusted input/version binding. Repair-case denominators are reported separately from healthy-service, refusal, pending-approval and completed-checkpoint finalization cases.

The heldout crash case kills the MCP process after committing an approved effect but before acknowledging it; a new CLI invocation must reconcile the same operation without another effect or model replan. All `completed` results require actual healthy-state verification at the effect's version and unexpired memory with matching provenance. Model requests, observed tokens, CLI JSON and raw states remain available for audit.

These are authored single-host simulated-fleet cases, not production incidents. Inspections include complete runbook hints and only two bounded repair actions. Passing them establishes the tested application policy/recovery behavior, not general diagnosis, real cloud deployment, or population-level agent accuracy.

The actual provider request uses `response_format: {"type":"json_object"}`. AI SDK/Zod performs strict application schema validation of the bounded action; native schema-constrained decoding is not claimed.
