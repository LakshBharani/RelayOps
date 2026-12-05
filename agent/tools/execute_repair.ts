import { defineTool } from "eve/tools";
import { z } from "zod";
import { call } from "../lib/mcp";
export default defineTool({
  description:
    "Execute the exact operator-approved proposal. Retry the same proposalId after an unclear outcome.",
  inputSchema: z.object({ proposalId: z.string().uuid() }),
  async execute(input) {
    return call("execute_repair", input);
  },
});
