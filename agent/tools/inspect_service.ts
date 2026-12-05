import { defineTool } from "eve/tools";
import { z } from "zod";
import { call } from "../lib/mcp";
export default defineTool({
  description: "Inspect a simulated worker's current state and version.",
  inputSchema: z.object({ service: z.string() }),
  async execute(input) {
    return call("inspect_service", input);
  },
});
