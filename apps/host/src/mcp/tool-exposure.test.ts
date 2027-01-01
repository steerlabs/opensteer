import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  createId,
  OpensteerError,
  type AgentGrant,
  type Thread,
  type ThreadAccessMode,
  ThreadAccessModeSchema,
} from "@opensteer/core";
import { toolsFor, type RunToolCapabilities } from "@opensteer/agent-tools";
import { describe, expect, it, vi } from "vitest";
import { runToolCapabilitiesFor } from "../agents/browser-capability.js";
import { agentToolsPlanForRun } from "../agents/agent-tools-plan.js";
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

function makeRunCaller(options?: {
  toolExposure?: "deferred-proxy";
  accessMode?: ThreadAccessMode;
  capabilities?: RunToolCapabilities;
  personalContext?: boolean;
  grant?: AgentGrant;
}): AgentCaller {
  const userId = createId("user");
  const environmentId = createId("environment");
  const threadId = createId("thread");
  const runId = createId("run");
  const runnerId = createId("runner");
  const accessMode = options?.accessMode ?? "full-access";
  const now = new Date().toISOString();
  const thread = {
    accessMode,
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
    accessMode,
    ...(options?.grant
      ? {
          agentConnection: {
            agentConnectionId: "con_selected",
            grant: options.grant,
            grantRevision: 1,
            consentVersion: 1,
            accessMode,
            bridgeSenders: null,
          },
        }
      : {}),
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
      ...(options?.toolExposure ? { toolExposure: options.toolExposure } : {}),
      ...(options?.capabilities ? { capabilities: options.capabilities } : {}),
      ...(options?.personalContext !== undefined
        ? { personalContext: options.personalContext }
        : {}),
    },
  };
}

async function connectClient(service: OpensteerMcpService, caller: AgentCaller) {
  const server = await service.createServer(caller);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "1.0.0" });
  const originalSend = serverTransport.send.bind(serverTransport);
  serverTransport.send = (message, options) => originalSend(message, options);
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
  it("scores exact matches first, caps schema results under 8 KB, and rejects empty search terms", () => {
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
    expect(results).not.toBeNull();
    expect(results![0]?.name).toBe("opensteer_automation_list");
    expect(results![0]?.inputSchema).toEqual(hugeSchema);
    expect(Buffer.byteLength(JSON.stringify({ tools: results }), "utf8")).toBeLessThanOrEqual(
      MAX_PROXY_SCHEMA_BYTES,
    );
    expect(results!.some((entry) => entry.inputSchema === undefined)).toBe(true);
    expect(searchDeferredTools([], "***")).toBeNull();
  });

  it("matches actions as words, ignoring the Opensteer prefix and unrelated substrings", () => {
    const inputSchema = { type: "object" as const };
    const tools = [
      { name: "opensteer_plugin_remove", description: "Remove a plugin page.", inputSchema },
      { name: "tab_open", description: "Open a page.", inputSchema },
      { name: "tab_organize", description: "Move tabs.", inputSchema },
      { name: "opensteer_commands", description: "List commands.", inputSchema },
    ];
    const commands = [{ type: "browser.history.remove", title: "Remove a page" }];
    expect(searchDeferredTools(tools, "open page", commands)?.[0]).toEqual(tools[1]);
    expect(searchDeferredTools(tools, "move")).toEqual([tools[2]]);
  });

  it.each(["run shell command", "move file", "copy files", "transfer files"])(
    "finds the Run's computer access for %s ahead of partial command matches",
    (query) => {
      const tools = toolsFor({ kind: "run", accessMode: "full-access" }).map(
        ({ name, description }) => ({
          name,
          description,
          inputSchema: { type: "object" as const },
        }),
      );
      const results = searchDeferredTools(tools, query, [
        { type: "thread.group.set", title: "Move a task to a group" },
      ]);
      expect(results?.[0]).toMatchObject({
        name: "computer_list",
        description: expect.stringContaining("other-computers"),
        inputSchema: expect.any(Object),
      });
      expect(results?.find((tool) => tool.name === "opensteer_commands")).toBeDefined();
      expect(results?.find((tool) => tool.name === "ask_person")?.inputSchema).toBeUndefined();
    },
  );

  it("keeps matching commands under their offered tool within both limits", () => {
    const tools = Array.from({ length: 20 }, (_, i) => ({
      name: `preview_${i}`,
      description: "Preview",
      inputSchema: { type: "object" as const },
    }));
    const commands = [{ type: "ui.activate", title: "Switch the active interface" }];
    const catalog = {
      name: "opensteer_commands",
      description: "Find changes",
      inputSchema: { type: "object" as const },
    };
    const results = searchDeferredTools([...tools, catalog], "preview", commands);
    expect(results).toHaveLength(10);
    expect(results?.[0]).toMatchObject({
      name: catalog.name,
      description: expect.stringContaining("ui.activate (Switch the active interface)"),
    });
    expect(Buffer.byteLength(JSON.stringify({ tools: results }))).toBeLessThanOrEqual(
      MAX_PROXY_SCHEMA_BYTES,
    );
    expect(JSON.stringify(searchDeferredTools(tools, "preview", commands))).not.toContain(
      "ui.activate",
    );
    expect(searchDeferredTools([catalog], "preview", [])).toEqual([]);
  });

  it("strips Antigravity toolSummary only when present on plain objects", () => {
    expect(stripAntigravityToolSummary({ limit: 5, toolSummary: "List" })).toEqual({ limit: 5 });
    const clean = { limit: 5 };
    expect(stripAntigravityToolSummary(clean)).toBe(clean);
    expect(stripAntigravityToolSummary(null)).toBeNull();
  });

  it("recomputes identical Run tool capabilities on dispatch and refresh", () => {
    expect(
      runToolCapabilitiesFor({
        driverKind: "antigravity",
        accessMode: "full-access",
        personalContext: true,
        computerTool: false,
      }),
    ).toEqual({ tabs: true, pages: true, computerUse: false, apps: true });
    expect(
      runToolCapabilitiesFor({
        driverKind: "codex",
        accessMode: "auto-accept-edits",
        personalContext: true,
        computerTool: true,
      }),
    ).toEqual({ tabs: true, pages: false, computerUse: true, apps: true });
    expect(
      runToolCapabilitiesFor({
        driverKind: "antigravity",
        accessMode: "full-access",
        personalContext: false,
        computerTool: true,
      }),
    ).toEqual({ tabs: false, pages: false, computerUse: false, apps: false });
    expect(
      runToolCapabilitiesFor({
        driverKind: undefined,
        accessMode: "full-access",
        personalContext: true,
        computerTool: true,
      }),
    ).toEqual({ tabs: true, pages: false, computerUse: true, apps: true });
  });
});

describe("the tools a Run's engine is told to expect", () => {
  // Codex refuses a conversation whose tools differ from the plan's, so a name only one side has
  // would stop every Run there.
  const grants: (AgentGrant | undefined)[] = [
    undefined,
    { scope: "everything" },
    { scope: "selected", tasks: true, resources: [] },
    {
      scope: "selected",
      tasks: false,
      resources: [
        { kind: "plugin", target: { kind: "installed", pluginId: "fixture" }, access: "read" },
      ],
    } as AgentGrant,
  ];
  it.each(ThreadAccessModeSchema.options)(
    "are exactly what the Host serves (%s)",
    async (accessMode) => {
      const seen = new Set<string>();
      for (const driverKind of ["codex", "claude"])
        for (const personalContext of [true, false])
          for (const computerTool of [true, false])
            for (const grant of grants) {
              const capabilities = runToolCapabilitiesFor({
                driverKind,
                accessMode,
                personalContext,
                computerTool,
              });
              const plan = agentToolsPlanForRun({
                purpose: "task",
                accessMode,
                capabilities,
                personalContext,
                ...(grant ? { grant } : {}),
              });
              const caller = makeRunCaller({
                accessMode,
                capabilities,
                personalContext,
                ...(grant ? { grant } : {}),
              });
              const service = new OpensteerMcpService({
                callers: { authenticate: async () => caller },
                handlers: {},
                store: {} as never,
              });
              const { client, close } = await connectClient(service, caller);
              try {
                const served = (await client.listTools()).tools.map(({ name }) => name);
                expect(served).toEqual(plan.tools);
                expect(client.getServerCapabilities()).not.toHaveProperty("resources");
                seen.add(served.join());
              } finally {
                await close();
                await service.close();
              }
            }
      // The combinations reach different tool lists, not one list many times.
      expect(seen.size).toBeGreaterThan(3);
    },
  );
});

describe("OpensteerMcpService deferred-proxy exposure", () => {
  it("looks up exact names directly and queries the live command catalog for keywords", async () => {
    const caller = makeRunCaller({ toolExposure: "deferred-proxy" });
    const query = "apply preview";
    const commands = vi
      .fn()
      .mockResolvedValueOnce({
        query,
        commands: [
          {
            type: "ui.activate",
            title: "Switch the active interface",
            family: "home",
            answer: "person action",
          },
        ],
      })
      .mockResolvedValue({ query, commands: [] });
    const service = new OpensteerMcpService({
      callers: { authenticate: async () => caller },
      handlers: { opensteer_commands: commands },
      store: {} as never,
    });
    const { client, close } = await connectClient(service, caller);
    try {
      const search = async (text = query) =>
        (await client.callTool({ name: TOOL_SEARCH, arguments: { query: text } }))
          .structuredContent;
      expect(await search("opensteer_task_create")).toMatchObject({
        tools: [{ name: "opensteer_task_create", inputSchema: { required: ["message"] } }],
      });
      expect(commands).not.toHaveBeenCalled();
      expect(await search()).toMatchObject({
        tools: expect.arrayContaining([
          expect.objectContaining({
            name: "opensteer_commands",
            description: expect.stringContaining("ui.activate (Switch the active interface)"),
          }),
        ]),
      });
      expect(JSON.stringify(await search())).not.toContain("ui.activate");
      expect(commands).toHaveBeenCalledTimes(2);
      expect(commands).toHaveBeenCalledWith(expect.objectContaining({ caller, input: { query } }));
    } finally {
      await close();
    }
  });

  it("lists core direct tools plus tool_search/tool_call, proxies cleanly, strips toolSummary on both direct and proxy calls, and attaches schema hints only on parse failure", async () => {
    const listAutomations = vi.fn(async () => ({ automations: [], nextCursor: null }));
    const listAiAccounts = vi.fn(async () => ({
      accounts: [],
      accessCeiling: "full-access" as const,
      limits: {
        maxWaitMs: 300_000,
        taskDeadlineAt: null,
      },
    }));
    const semanticBadRequest = vi.fn(async () => {
      throw new OpensteerError({ code: "bad_request", message: "Semantic refusal" });
    });
    const caller = makeRunCaller({ toolExposure: "deferred-proxy" });
    const service = new OpensteerMcpService({
      callers: { authenticate: async () => caller },
      handlers: {
        opensteer_automation_list: listAutomations,
        opensteer_ai_account_list: listAiAccounts,
        opensteer_task_queue: semanticBadRequest,
      } as never,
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
      // What agents searched for most, so they no longer spend a step finding it.
      for (const name of [
        "opensteer_plugin_list",
        "plugin_search",
        "opensteer_task_list",
        "tab_close",
      ])
        expect(names).toContain(name);
      expect(names).not.toContain("opensteer_automation_list");
      const toolCallListed = listed.find((tool) => tool.name === TOOL_CALL);
      expect(toolCallListed?.annotations?.destructiveHint).toBe(true);
      expect(toolCallListed?.annotations?.openWorldHint).toBe(true);
      for (const name of names) {
        if (name !== TOOL_SEARCH && name !== TOOL_CALL) {
          expect(PROXY_DIRECT_TOOLS.has(name as never)).toBe(true);
        }
      }

      // Punctuation-only query returns a clear error instead of silent empty results.
      const punct = await client.callTool({ name: TOOL_SEARCH, arguments: { query: "***" } });
      expect(punct.isError).toBe(true);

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

      // Direct call to a strict tool carrying Antigravity's toolSummary succeeds.
      const directWithSummary = await client.callTool({
        name: "opensteer_ai_account_list",
        arguments: { query: "gpt", toolSummary: "Check accounts" },
      });
      expect(directWithSummary.isError).not.toBe(true);
      expect(listAiAccounts).toHaveBeenCalledTimes(1);
      expect(listAiAccounts).toHaveBeenCalledWith(
        expect.objectContaining({ input: { query: "gpt" } }),
      );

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

      // Parse failure attaches Expected inputSchema in a SECOND text block, leaving the first valid JSON.
      const bad = await client.callTool({
        name: TOOL_CALL,
        arguments: {
          name: "opensteer_automation_list",
          arguments: { unknownField: true },
        },
      });
      expect(bad.isError).toBe(true);
      const textParts = (bad.content as { type: string; text: string }[]).filter(
        (c) => c.type === "text",
      );
      expect(textParts.length).toBe(2);
      expect(() => JSON.parse(textParts[0]!.text)).not.toThrow();
      expect(textParts[1]!.text).toContain("Expected inputSchema:");

      // Semantic bad_request does NOT attach Expected inputSchema.
      const semantic = await client.callTool({
        name: TOOL_CALL,
        arguments: {
          name: "opensteer_task_queue",
          arguments: { action: "list" },
        },
      });
      expect(semantic.isError).toBe(true);
      const semanticTexts = (semantic.content as { type: string; text: string }[]).filter(
        (c) => c.type === "text",
      );
      expect(semanticTexts.every((part) => !part.text.includes("Expected inputSchema:"))).toBe(
        true,
      );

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

  it("enforces driver capabilities, personalContext, accessMode, and selected grants across list, tool_search, and tool_call", async () => {
    const caller = makeRunCaller({
      toolExposure: "deferred-proxy",
      accessMode: "auto",
      capabilities: { tabs: false, pages: false, computerUse: false, apps: false },
      personalContext: false,
    });
    const service = new OpensteerMcpService({
      callers: { authenticate: async () => caller },
      handlers: {} as never,
      store: {} as never,
    });
    const { client, close } = await connectClient(service, caller);
    try {
      const names = (await client.listTools()).tools.map((tool) => tool.name);
      expect(names).not.toContain("computer_use");
      expect(names).not.toContain("tab_list");
      expect(names).not.toContain("tab_open");

      const searchApps = await client.callTool({
        name: TOOL_SEARCH,
        arguments: { query: "app publish automation computer" },
      });
      const foundNames = (searchApps.structuredContent as { tools: { name: string }[] }).tools.map(
        (t) => t.name,
      );
      expect(foundNames).not.toContain("app_publish");
      expect(foundNames).not.toContain("computer_use");
      expect(foundNames).not.toContain("opensteer_automation_create");

      const callWithheld = await client.callTool({
        name: TOOL_CALL,
        arguments: { name: "app_list", arguments: {} },
      });
      expect(callWithheld.isError).toBe(true);
    } finally {
      await close();
    }
  });

  it("keeps ordinary Run callers on the full tool list without tool_search or tool_call", async () => {
    const caller = makeRunCaller();
    const service = new OpensteerMcpService({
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
