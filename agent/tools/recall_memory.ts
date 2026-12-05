import { defineTool } from "eve/tools";
import { z } from "zod";
import { call } from "../lib/mcp";
export default defineTool({
  description:
    "Recall scoped, unexpired verified resolutions for this service and current problem.",
  inputSchema: z.object({ service: z.string() }),
  async execute(input) {
    return call("recall_memory", input);
  },
});
