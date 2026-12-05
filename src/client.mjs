import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
export async function connect(url, token) {
  const client = new Client({ name: "relayops-client", version: "0.1.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }),
  );
  return client;
}
export async function callTool(url, token, name, args) {
  const client = await connect(url, token);
  try {
    const result = await client.callTool({ name, arguments: args });
    if (result.isError)
      throw new Error(
        result.content
          .filter((p) => p.type === "text")
          .map((p) => p.text)
          .join("\n"),
      );
    return (
      result.structuredContent ??
      JSON.parse(result.content.find((p) => p.type === "text").text)
    );
  } finally {
    await client.close();
  }
}
