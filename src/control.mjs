import { callTool } from "./client.mjs";
const [command, ...args] = process.argv.slice(2),
  base =
    process.env.RELAYOPS_MCP_URL?.replace(/\/mcp$/, "") ??
    "http://127.0.0.1:3011";
if (command === "call") {
  if (!process.env.RELAYOPS_AGENT_TOKEN)
    throw new Error("Set RELAYOPS_AGENT_TOKEN");
  console.log(
    JSON.stringify(
      await callTool(
        base + "/mcp",
        process.env.RELAYOPS_AGENT_TOKEN,
        args[0],
        JSON.parse(args[1] ?? "{}"),
      ),
      null,
      2,
    ),
  );
} else {
  if (!process.env.RELAYOPS_OPERATOR_TOKEN)
    throw new Error("Set RELAYOPS_OPERATOR_TOKEN");
  const requests = {
    seed: ["/admin/seed", { service: args[0], status: args[1] ?? "paused" }],
    approve: ["/admin/approve", { proposalId: args[0] }],
    fault: ["/admin/fault", { proposalId: args[0] }],
    state: ["/admin/state", null],
    proposals: ["/admin/proposals", null],
  };
  if (!Object.hasOwn(requests, command))
    throw new Error(
      "Usage: control.mjs seed SERVICE STATUS | proposals | approve PROPOSAL | state | fault PROPOSAL | call TOOL JSON",
    );
  const [path, data] = requests[command],
    response = await fetch(base + path, {
      method: data ? "POST" : "GET",
      headers: {
        Authorization: `Bearer ${process.env.RELAYOPS_OPERATOR_TOKEN}`,
        "content-type": "application/json",
      },
      body: data ? JSON.stringify(data) : undefined,
    });
  console.log(JSON.stringify(await response.json(), null, 2));
  if (!response.ok) process.exitCode = 1;
}
