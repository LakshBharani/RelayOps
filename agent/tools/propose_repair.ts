import { defineTool } from "eve/tools";
import { z } from "zod";
import { call } from "../lib/mcp";
export default defineTool({
  description:
    "Propose a bounded repair for operator approval; use the incident ID as stable idempotencyKey.",
  inputSchema: z.object({
    service: z.string(),
    action: z.enum(["resume_worker", "clear_cache"]),
    expectedVersion: z.number().int().positive(),
    idempotencyKey: z.string(),
  }),
  async execute(input) {
    return call("propose_repair", input);
  },
});
