import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
} from "@modelcontextprotocol/sdk/types.js";
import { expect, it } from "vitest";
import { answeredMcpError, ToolMcpClient } from "./mcp-clients.js";

it("uses the server's failure evidence when the same MCP code can come from output validation", async () => {
  const client = new ToolMcpClient({ name: "fixture-client", version: "1" });
  const server = new Server(
    { name: "fixture-server", version: "1" },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: "write",
        inputSchema: { type: "object" },
        outputSchema: {
          type: "object",
          properties: { saved: { type: "boolean" } },
          required: ["saved"],
        },
      },
    ],
  }));
  let writes = 0;
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    if (params.arguments?.reject === true)
      throw new McpError(ErrorCode.InvalidParams, "The server rejected the write");
    const isError = params.arguments?.fail === true;
    if (!isError) writes++;
    return { isError, content: [], structuredContent: { saved: "invalid response" } };
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const call = (args: Record<string, boolean>) =>
    client.callTool({ name: "write", arguments: args }).then(
      () => {
        throw new Error("The client should have rejected the reply");
      },
      (error: unknown) => error,
    );
  try {
    await server.connect(a);
    await client.connect(b);
    await client.listTools();
    const malformed = await call({});
    expect(malformed).toMatchObject({ code: ErrorCode.InvalidParams });
    expect(answeredMcpError(malformed)).toBe(false);
    expect(writes).toBe(1);
    const failed = await call({ fail: true });
    expect(failed).toMatchObject({ code: ErrorCode.InvalidParams });
    expect(answeredMcpError(failed)).toBe(true);
    const refused = await call({ reject: true });
    expect(refused).toMatchObject({ code: ErrorCode.InvalidParams });
    expect(answeredMcpError(refused)).toBe(true);
    expect(writes).toBe(1);
  } finally {
    await client.close();
    await server.close();
  }
});
