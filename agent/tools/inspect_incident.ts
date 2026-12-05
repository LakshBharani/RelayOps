import { defineTool } from "eve/tools";
import { z } from "zod";
import { call } from "../lib/mcp";
export default defineTool({
  description:
    "Read the persistent incident checkpoint using the exact user-supplied incident ID before proposing or resuming any repair.",
  inputSchema: z.object({ incidentId: z.string() }),
  async execute(input) {
    return call("inspect_incident", input);
  },
});
