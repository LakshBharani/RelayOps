import { defineAgent } from "eve";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
const local = createOpenAICompatible({
  name: "local",
  baseURL: process.env.RELAYOPS_MODEL_URL ?? "http://127.0.0.1:11434/v1",
  includeUsage: true,
});
export default defineAgent({
  model: local(process.env.RELAYOPS_MODEL ?? "qwen3:1.7b"),
  modelContextWindowTokens: 16384,
  modelOptions: { providerOptions: { local: { reasoningEffort: "none" } } },
  defaultTools: false,
  tool: false,
  limits: {
    sessionUsage: ({ window }) =>
      window.inputTokens >= 80000 || window.outputTokens >= 8000,
    sessionTimeoutMs: 86400_000,
  },
  experimental: { workflow: { modelCallsPerStep: 1, retention: "default" } },
});
