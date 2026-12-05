import { defineTool } from "eve/tools";
import { z } from "zod";
import { call } from "../lib/mcp";
export default defineTool({
  description:
    "Store provenance-backed memory only after a completed repair has been verified.",
  inputSchema: z.object({ service: z.string(), proposalId: z.string().uuid() }),
  async execute(input) {
    return call("remember_resolution", input);
  },
});
