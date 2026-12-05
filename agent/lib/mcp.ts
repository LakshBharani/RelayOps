export async function call(name: string, args: Record<string, unknown>) {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StreamableHTTPClientTransport } =
    await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
  const token = process.env.RELAYOPS_AGENT_TOKEN;
  if (!token) throw new Error("RELAYOPS_AGENT_TOKEN is required.");
  const client = new Client({ name: "relayops-agent", version: "0.1.0" });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(
        new URL(process.env.RELAYOPS_MCP_URL ?? "http://127.0.0.1:3011/mcp"),
        { requestInit: { headers: { Authorization: `Bearer ${token}` } } },
      ),
    );
    const result = await client.callTool({ name, arguments: args });
    if (result.isError) throw new Error(JSON.stringify(result.content));
    return result.structuredContent ?? result.content;
  } finally {
    await client.close();
  }
}
