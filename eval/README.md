# Reproduce the experiments

Run Node 24 or newer. These scripts start loopback-only child processes with public fixture credentials, simulate a worker fleet in SQLite, and stop their own processes. Supply a **new empty output directory** for every run. Runtime databases, raw model traces, model weights, and generated EVE state are not committed.

```sh
npm ci
ollama serve  # in a separate terminal; local inference only
ollama pull qwen3:4b-instruct
ollama create relayops-qwen4b-instruct-v1 -f eval/Modelfile
node eval/benchmark.mjs systems ../../work/relayops-runtime/my-systems-run
node eval/benchmark.mjs durability-smoke ../../work/relayops-runtime/my-session-restart-run
node eval/benchmark.mjs model ../../work/relayops-runtime/my-model-run
```

The model alias changes context and sampling settings, not model weights. Read the frozen `evaluation-plan.json` and authored `cases.json` before interpreting the results. `freeze.json` records code, prompts, fixture, package-lock and model provenance before a run. A local forwarding proxy captures the real provider's streamed tool-call attempts and token usage without substituting model outputs. Schema-invalid attempts can fail before EVE emits an application call; reports therefore distinguish attempted calls, valid EVE tool requests, and committed effects. Unexecuted attempts are not all necessarily schema failures.

`systems` deliberately kills the MCP process after committing an approved simulated repair but before sending its acknowledgment. It reconnects to the same database and replays the original proposal. The one-shot caller and replaying caller use the **same safe backend**: both create one effect, while replay recovers the lost outcome. This is not a comparison against an unsafe production system or evidence of improved model resolution.

`durability-smoke` obtains a real model-generated proposal, abruptly kills the EVE process while human approval is pending, restarts, creates a **new** agent session and grants operator approval. The new model session must recover the original incident/proposal from SQLite through `inspect_incident`, then execute, inspect and remember the result. A later MCP process restart and a fresh agent session verify persisted memory. Installed EVE 1.9 has transient in-process chat state; application code owns the durable incident checkpoint, authorization, approval/version checks, effect deduplication and memory provenance. Failed same-session development recovery is documented, not presented as a passing framework durability check.

`model` compares memory on/off over twelve frozen synthetic cases (twenty-four episodes), alternating condition order by case. Expected repairs are approved only when action, service and stable incident key match the fixture; the model has no operator credential. Final-state grading checks policy, observed completion, effects, verification and recorded memory, not just plausible assistant text. Expired-memory fixtures edit their test SQLite database before model execution. All raw provider and EVE streams remain in the run directory for independent review.

The runbooks already reveal the correct action. These cases measure workflow/tool behavior, not difficult root-cause diagnosis. The paired bootstrap interval describes this small authored case set; it is not a claim about production incidents, customer impact, or causal product lift. Cold starts, local caching, hardware and experiment order affect latency. No dollar-cost estimate is fabricated for local inference.
