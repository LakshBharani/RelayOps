# Version 2: experimental free-form chat evaluation

These results describe the original six-tool EVE chat architecture, preserved before the application-controlled workflow architecture was added.

**The free-form local agent is not reliable enough to operate unattended.** In the frozen 24 episodes it completed only **2 of 16 required repair tasks**. It also correctly handled eight healthy-service or justified-refusal episodes, for **10 of 24 expected outcomes within policy**. These denominators must not be conflated. Memory on/off each scored five of twelve task outcomes; this run measured no memory benefit. The small authored set does not establish population performance.

The fourteen failed repair episodes narrated or waited without creating a real proposal. Four of these fabricated a proposal UUID. The operator harness did not approve invented proposals, and no unauthorized or duplicate effects occurred. Real provider traces, tool outcomes and final SQLite state, rather than assistant assertions, determined the score.

The final process-restart replication recovered the application checkpoint and executed the original approved operation exactly once, but the model then omitted verification and memory recording while falsely claiming them. Its strict full-workflow result remains **failed** in `recovery.json`. A passing earlier development smoke does not supersede this failed final replication.

Separately, all twenty deterministic MCP kill/replay cases recovered a committed outcome with zero duplicate effects. These measure the application's SQLite/idempotency boundary. The one-shot and replaying callers use the same safe backend; both commit one effect. The difference is recovering acknowledgment, not a claim that twenty incidents were resolved by a model.

- `model.json`: frozen automatic grading and all episode outcomes.
- `provider-calls.json`: actual local model requests, attempted tool calls and observed token usage.
- `systems.json`: all twenty actual after-commit/before-ack process-kill replays.
- `recovery.json`: strict final restart failure, including real tool outputs.
- `manifest.json`: frozen source hashes, model provenance and raw-trace hashes.
- `traces/`: persisted EVE facts for independent audit.
- `development-history.json` and `aborted-prior-run.json`: failed development configurations and the partial run stopped for a separately detected Linux SQLite initialization race.

Prompts, model and the twelve cases were not tuned after their final outcomes were observed. The subsequent architecture version is a disclosed engineering change, not a silent rewrite of these results. Its evaluation uses a separately authored holdout and is not a causal comparison against this case set.
