import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createId, type Thread } from "@opensteer/core";
import { describe, expect, it, vi } from "vitest";
import type { AgentCaller } from "./agent-caller.js";
import { OpensteerMcpService } from "./opensteer-mcp-service.js";
import {
  MAX_PROXY_SCHEMA_BYTES,
  PROXY_DIRECT_TOOLS,
  searchDeferredTools,
  stripAntigravityToolSummary,
  TOOL_CALL,
  TOOL_SEARCH,
} from "./tool-exposure.js";

function makeRunCaller(toolExposure?: "deferred-proxy"): AgentCaller {
  const userId = createId("user");
  const environmentId = createId("environment");
  const threadId = createId("thread");
  const runId = createId("run");
  const runnerId = createId("runner");
  const now = new Date().toISOString();
  const thread = {
    accessMode: "full-access",
    askedAt: now,
    createdAt: now,
    createdBy: userId,
    doneAt: null,
    doneBy: null,
    environmentId,
    folder: null,
    id: threadId,
    lineageRootThreadId: threadId,
    listed: true,
    originConnectionId: null,
    parentThreadId: null,
    pendingRequests: 0,
    purpose: "task",
    revision: "1",
    status: "running",
    title: "Test task",
    titleSource: "chosen",
    updatedAt: now,
    worker: "personal",
  } as unknown as Thread;
  return {
    kind: "run",
    key: `run:${runId}`,
    userId,
    accessMode: "full-access",
    thread,
    claims: {
      aud: "opensteer-run-tools",
      bindingGeneration: 1,
      environmentId,
      exp: Math.floor(Date.now() / 1000) + 3600,
      iat: Math.floor(Date.now() / 1000),
      iss: "opensteer-host",
      jti: "jti-1",
      requestedBy: userId,
      runId,
      runnerBootId: "boot-1",
      runnerId,
      threadId,
      ...(toolExposure ? { toolExposure } : {}),
    },
  };
}

async function connectClient(service: OpensteerMcpService, caller: AgentCaller) {
  const server = await service.createServer(caller);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "1.0.0" });
  const originalSend = serverTransport.send.bind(serverTransport);
  serverTransport.send = (message, options) => originalSend(message, options);
  // Attach bearer token via transport authInfo on incoming requests.
  const originalClientSend = clientTransport.send.bind(clientTransport);
  clientTransport.send = (message, options) => {
    const incoming = serverTransport.onmessage;
    if (incoming) {
      serverTransport.onmessage = (msg, extra) =>
        incoming(msg, {
          ...extra,
          authInfo: { token: "run-token", clientId: "test", scopes: [], extra: { caller } },
        });
    }
    return originalClientSend(message, options);
  };
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

describe("tool-exposure helpers", () => {
  it("scores exact matches first and caps schema results under 8 KB", () => {
    const hugeSchema = {
      type: "object" as const,
      properties: { blob: { type: "string", description: "x".repeat(3_500) } },
    };
    const results = searchDeferredTools(
      [
        {
          name: "opensteer_automation_create",
          description: "Create an automation",
          inputSchema: hugeSchema,
        },
        {
          name: "opensteer_automation_list",
          description: "List automations",
          inputSchema: hugeSchema,
        },
        {
          name: "opensteer_automation_read",
          description: "Read an automation",
          inputSchema: hugeSchema,
        },
        {
          name: "opensteer_automation_update",
          description: "Update an automation",
          inputSchema: hugeSchema,
        },
      ],
      "opensteer_automation_list automation",
    );
    expect(results[0]?.name).toBe("opensteer_automation_list");
    expect(results[0]?.inputSchema).toEqual(hugeSchema);
    expect(Buffer.byteLength(JSON.stringify({ tools: results }), "utf8")).toBeLessThanOrEqual(
      MAX_PROXY_SCHEMA_BYTES,
    );
    // Later results drop inputSchema once the 8 KB budget fills.
    expect(results.some((entry) => entry.inputSchema === undefined)).toBe(true);
  });

  it("strips Antigravity toolSummary only when present on plain objects", () => {
    expect(stripAntigravityToolSummary({ limit: 5, toolSummary: "List" })).toEqual({ limit: 5 });
    const clean = { limit: 5 };
    expect(stripAntigravityToolSummary(clean)).toBe(clean);
    expect(stripAntigravityToolSummary(null)).toBeNull();
  });
});

describe("OpensteerMcpService deferred-proxy exposure", () => {
  it("lists only core direct tools plus tool_search/tool_call for deferred-proxy Runs, and proxies deferred tools cleanly", async () => {
    const listAutomations = vi.fn(async () => ({ automations: [], nextCursor: null }));
    const caller = makeRunCaller("deferred-proxy");
    const service = new OpensteerMcpService({
      publicUrl: new URL("http://localhost"),
      callers: { authenticate: async () => caller },
      handlers: { opensteer_automation_list: listAutomations } as never,
      store: {} as never,
    });
    const { client, close } = await connectClient(service, caller);
    try {
      const listed = (await client.listTools()).tools;
      const names = listed.map((tool) => tool.name);
      expect(names).toContain(TOOL_SEARCH);
      expect(names).toContain(TOOL_CALL);
      expect(names).toContain("opensteer_task_delegate");
      expect(names).toContain("tab_open");
      expect(names).not.toContain("opensteer_automation_list");
      for (const name of names) {
        if (name !== TOOL_SEARCH && name !== TOOL_CALL) {
          expect(PROXY_DIRECT_TOOLS.has(name)).toBe(true);
        }
      }

      const searched = await client.callTool({
        name: TOOL_SEARCH,
        arguments: { query: "automation list" },
      });
      expect(searched.isError).not.toBe(true);
      const found = (
        searched.structuredContent as { tools: { name: string; inputSchema?: unknown }[] }
      ).tools;
      expect(
        found.some((tool) => tool.name === "opensteer_automation_list" && tool.inputSchema),
      ).toBe(true);

      // tool_call strips nested toolSummary and routes through the real handler.
      const proxied = await client.callTool({
        name: TOOL_CALL,
        arguments: {
          name: "opensteer_automation_list",
          arguments: { toolSummary: "Check automations" },
        },
      });
      expect(proxied.isError).not.toBe(true);
      expect(listAutomations).toHaveBeenCalledTimes(1);

      // Direct calls to deferred-but-offered tools remain ungated.
      const direct = await client.callTool({
        name: "opensteer_automation_list",
        arguments: {},
      });
      expect(direct.isError).not.toBe(true);
      expect(listAutomations).toHaveBeenCalledTimes(2);

      // Invalid arguments return an error with Expected inputSchema attached.
      const bad = await client.callTool({
        name: TOOL_CALL,
        arguments: {
          name: "opensteer_automation_list",
          arguments: { unknownField: true },
        },
      });
      expect(bad.isError).toBe(true);
      const text = (bad.content as { type: string; text: string }[]).find(
        (c) => c.type === "text",
      )?.text;
      expect(text).toContain("Expected inputSchema:");

      // Refuses recursive tool_call / tool_search invocation.
      const loop = await client.callTool({
        name: TOOL_CALL,
        arguments: { name: TOOL_CALL, arguments: { name: "opensteer_state" } },
      });
      expect(loop.isError).toBe(true);
    } finally {
      await close();
    }
  });

  it("keeps ordinary Run callers on the full tool list without tool_search or tool_call", async () => {
    const caller = makeRunCaller(undefined);
    const service = new OpensteerMcpService({
      publicUrl: new URL("http://localhost"),
      callers: { authenticate: async () => caller },
      handlers: {} as never,
      store: {} as never,
    });
    const { client, close } = await connectClient(service, caller);
    try {
      const names = (await client.listTools()).tools.map((tool) => tool.name);
      expect(names).toContain("opensteer_automation_list");
      expect(names).toContain("opensteer_task_delegate");
      expect(names).not.toContain(TOOL_SEARCH);
      expect(names).not.toContain(TOOL_CALL);
    } finally {
      await close();
    }
  });
});
