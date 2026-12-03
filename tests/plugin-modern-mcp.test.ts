import { Effect } from "effect";
import { afterEach, expect, test, vi } from "vitest";
import type { ElicitationResponse } from "../packages/plugin-engine/apps/src/contracts/elicitation.ts";
import {
  mcpClientEffect,
  mcpHealthEffect,
} from "../packages/plugin-engine/apps/src/implementation/mcp.ts";

const url = "https://calendarmcp.googleapis.com/mcp/v1";
const protocolVersion = "2026-07-28";
const arguments_ = { calendarId: "primary", summary: "Synthetic review event" };
const continuation = '{"elicitationId":"fixture","requestBinding":"opaque"}';
const form = {
  mode: "form",
  message: "Allow creation of the synthetic event?",
  requestedSchema: {
    type: "object",
    required: ["approval_choice"],
    properties: {
      approval_choice: {
        type: "string",
        enum: ["ALLOW_ONCE", "ALLOW_TOOL_ALWAYS", "DENY_ONCE"],
        enumNames: ["Allow once", "Always allow this tool", "Don't allow"],
      },
    },
  },
} as const;

type RequestMessage = {
  readonly id: string | number;
  readonly method: string;
  readonly params?: Record<string, unknown>;
};

function mockEndpoint({
  endpoint = url,
  repeatedForm = false,
  expiresOnContinuation = false,
  adminBlock = false,
} = {}) {
  const calls: RequestMessage[] = [];
  const methods: string[] = [];
  let writes = 0;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.method === "GET") return new Response(null, { status: 405 });
    expect(request.url).toBe(endpoint);
    expect(request.headers.get("Authorization")).toBe("Bearer fixture-token");
    expect(request.headers.get("MCP-Protocol-Version")).toBe(protocolVersion);
    expect(request.headers.get("Accept-Language")).toBe("en-US");
    expect(request.headers.get("Content-Type")).toContain("application/json");
    expect(request.headers.get("Accept")).toContain("text/event-stream");
    const message = (await request.json()) as RequestMessage;
    expect(request.headers.get("MCP-Method")).toBe(message.method);
    methods.push(message.method);
    const json = (result: unknown) => Response.json({ jsonrpc: "2.0", id: message.id, result });
    if (message.method === "server/discover")
      return json({
        supportedVersions: [protocolVersion],
        capabilities: { tools: {} },
        _meta: {
          "io.modelcontextprotocol/serverInfo": { name: "Workspace fixture", version: "1" },
        },
      });
    if (message.method === "tools/list") {
      expect(message.params?._meta).toMatchObject({
        "io.modelcontextprotocol/protocolVersion": protocolVersion,
        "io.modelcontextprotocol/clientInfo": { name: "Opensteer", version: "0.1.0" },
        "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } },
      });
      return json({
        resultType: "complete",
        ttlMs: 0,
        cacheScope: "private",
        tools: [
          {
            name: "create_event",
            inputSchema: { type: "object", properties: { calendarId: { type: "string" } } },
          },
        ],
      });
    }
    expect(message.method).toBe("tools/call");
    expect(message.params?._meta).toMatchObject({
      "io.modelcontextprotocol/protocolVersion": protocolVersion,
      "io.modelcontextprotocol/clientInfo": { name: "Opensteer", version: "0.1.0" },
      "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } },
    });
    expect(message.params?.arguments).toEqual(arguments_);
    calls.push(message);
    if (adminBlock)
      return json({
        resultType: "complete",
        isError: true,
        content: [
          {
            type: "text",
            text: "Action could not be completed. Your administrator has blocked third-party agents from performing this action.",
          },
        ],
      });
    const nextChallenge = repeatedForm && calls.length === 2;
    const challenge = nextChallenge ? "new-request-state" : continuation;
    if (message.params?.requestState === undefined || nextChallenge)
      return json({
        resultType: "input_required",
        inputRequests: { approval_choice: { method: "elicitation/create", params: form } },
        requestState: challenge,
      });
    expect(message.params.requestState).toBe(repeatedForm ? "new-request-state" : continuation);
    if (expiresOnContinuation) return new Response(null, { status: 401 });
    const answer = (message.params.inputResponses as { approval_choice: ElicitationResponse })
      .approval_choice;
    const approved = answer.action === "accept" && answer.content?.approval_choice !== "DENY_ONCE";
    if (approved) writes++;
    const result = {
      resultType: "complete",
      content: [
        {
          type: "text",
          text: approved
            ? "Created"
            : "Action canceled. The user declined the confirmation request.",
        },
      ],
      isError: !approved,
    };
    return new Response(
      `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: message.id, result })}\n\n`,
      { headers: { "Content-Type": "text/event-stream" } },
    );
  });
  return { calls, methods, writes: () => writes };
}

const client = (endpoint = url) =>
  Effect.runPromise(
    mcpClientEffect({
      url: endpoint,
      protocolVersion,
      headers: { Authorization: "Bearer fixture-token" },
    }),
  );

afterEach(() => vi.unstubAllGlobals());

test.each([
  "https://calendarmcp.googleapis.com/mcp/v1",
  "https://chatmcp.googleapis.com/mcp/v1",
  "https://docsmcp.googleapis.com/mcp/v1",
  "https://drivemcp.googleapis.com/mcp/v1",
  "https://gmailmcp.googleapis.com/mcp/v1",
  "https://sheetsmcp.googleapis.com/mcp/v1",
  "https://slidesmcp.googleapis.com/mcp/v1",
  "https://tasksmcp.googleapis.com/mcp/v1",
])("discovers Workspace tools at %s with the per-request MCP protocol", async (endpoint) => {
  const server = mockEndpoint({ endpoint });
  const catalog = await Effect.runPromise((await client(endpoint)).list);
  expect(catalog.server).toMatchObject({ name: "Workspace fixture" });
  expect(catalog.tools.map(({ name }) => name)).toEqual(["create_event"]);
  expect(server.methods).toEqual(["server/discover", "tools/list"]);
});

test.each([
  ["https://people.googleapis.com/mcp/v1", "search_contacts", "en-US"],
  ["https://bigquery.googleapis.com/mcp", "list_dataset_ids", null],
])("uses initialize-style MCP at the pinned version for %s", async (endpoint, tool, language) => {
  const methods: string[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.method === "GET") return new Response(null, { status: 405 });
    expect(request.url).toBe(endpoint);
    expect(request.headers.get("MCP-Protocol-Version")).toBe(protocolVersion);
    expect(request.headers.get("Accept-Language")).toBe(language);
    const message = (await request.json()) as RequestMessage;
    methods.push(message.method);
    const json = (result: unknown) => Response.json({ jsonrpc: "2.0", id: message.id, result });
    switch (message.method) {
      case "server/discover":
        return Response.json({
          jsonrpc: "2.0",
          id: message.id,
          error: { code: -32601, message: "Method not supported" },
        });
      case "initialize":
        expect(message.params?.protocolVersion).toEqual(protocolVersion);
        return json({
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "StatelessServer", version: "ESF" },
        });
      case "notifications/initialized":
        return new Response(null, { status: 202 });
      case "tools/list":
        return json({ tools: [{ name: tool, inputSchema: { type: "object" } }] });
      default:
        expect(message.method).toBe("tools/call");
        expect(message.params?.name).toBe(tool);
        return json({ content: [{ type: "text", text: "OK" }] });
    }
  });
  const client = await Effect.runPromise(mcpClientEffect({ url: endpoint, protocolVersion }));
  const catalog = await Effect.runPromise(client.list);
  expect(catalog.server).toMatchObject({ name: "StatelessServer" });
  expect(catalog.tools.map(({ name }) => name)).toEqual([tool]);
  expect(methods.splice(0)).toEqual([
    "server/discover",
    "initialize",
    "notifications/initialized",
    "tools/list",
  ]);
  expect(await Effect.runPromise(client.call(tool, {}, {}))).toMatchObject({
    content: [{ type: "text", text: "OK" }],
  });
  expect(methods).toEqual([
    "server/discover",
    "initialize",
    "notifications/initialized",
    "tools/call",
  ]);
});

test.each<[string, ElicitationResponse, boolean]>([
  ["allow once", { action: "accept", content: { approval_choice: "ALLOW_ONCE" } }, true],
  ["always allow", { action: "accept", content: { approval_choice: "ALLOW_TOOL_ALWAYS" } }, true],
  ["deny once", { action: "accept", content: { approval_choice: "DENY_ONCE" } }, false],
  ["decline", { action: "decline" }, false],
  ["cancel", { action: "cancel" }, false],
])("resumes a Calendar call after %s", async (_decision, answer, approved) => {
  const server = mockEndpoint();
  const elicit = vi.fn(async () => answer);
  const result = await Effect.runPromise(
    (await client()).call("create_event", arguments_, { elicit }),
  );
  expect(elicit).toHaveBeenCalledExactlyOnceWith({
    ...form,
    _meta: {
      "opensteer/mcp": {
        hostname: "calendarmcp.googleapis.com",
        server: "Google Calendar",
        tool: "create_event",
        arguments: arguments_,
      },
    },
  });
  expect(server.calls).toHaveLength(2);
  expect(server.calls[1]?.id).not.toBe(server.calls[0]?.id);
  expect(server.calls[1]?.params?.inputResponses).toEqual({ approval_choice: answer });
  expect(server.writes()).toBe(approved ? 1 : 0);
  if (approved) {
    expect(result).toEqual({ content: [{ type: "text", text: "Created" }], isError: false });
  } else {
    expect(result).toMatchObject({
      isError: true,
      _meta: { "opensteer/workspace-stop": { reason: "UserDeniedAction", retryable: false } },
    });
  }
});

test.each([200, 401, 403, "tool error"] as const)(
  "verifies authenticated Calendar access when the read returns %s",
  async (status) => {
    const methods: string[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.method === "GET") return new Response(null, { status: 405 });
      const message = (await request.json()) as RequestMessage;
      methods.push(message.method);
      const json = (result: unknown) => Response.json({ jsonrpc: "2.0", id: message.id, result });
      if (message.method === "server/discover")
        return json({ supportedVersions: [protocolVersion], capabilities: { tools: {} } });
      if (message.method === "tools/list") return json({ resultType: "complete", tools: [] });
      expect(request.headers.get("Authorization")).toBe("Bearer check-token");
      expect(message.params).toMatchObject({
        name: "list_events",
        arguments: { calendarId: "primary", pageSize: 1 },
      });
      if (status === 401 || status === 403) return new Response(null, { status });
      return json({ resultType: "complete", content: [], isError: status === "tool error" });
    });
    const check = Effect.runPromise(
      mcpHealthEffect(
        { account: { id: "acc_calendar" }, signal: new AbortController().signal },
        {
          url,
          protocolVersion,
          headers: { Authorization: "Bearer check-token" },
          probe: { name: "list_events", arguments: { calendarId: "primary", pageSize: 1 } },
        },
      ),
    );
    if (status === 200) await expect(check).resolves.toBeUndefined();
    else
      await expect(check).rejects.toMatchObject(
        status === "tool error" ? { phase: "call", reason: "request" } : { status },
      );
    expect(methods).toEqual(["server/discover", "tools/call"]);
  },
);

test("does not submit a continuation without a real form response", async () => {
  const server = mockEndpoint();
  await expect(
    Effect.runPromise((await client()).call("create_event", arguments_, {})),
  ).rejects.toMatchObject({ reason: "unavailable" });
  expect(server.calls).toHaveLength(1);
  expect(server.writes()).toBe(0);
});

test("reports a policy block even when the server omits Google's error metadata", async () => {
  const server = mockEndpoint({ adminBlock: true });
  const result = await Effect.runPromise((await client()).call("create_event", arguments_, {}));
  expect(result).toMatchObject({
    isError: true,
    _meta: { "opensteer/workspace-stop": { reason: "AdminPolicyBlock", retryable: false } },
  });
  expect(server.calls).toHaveLength(1);
});

test("surfaces a bearer expiry during approval without replaying the Calendar write", async () => {
  const server = mockEndpoint({ expiresOnContinuation: true });
  await expect(
    Effect.runPromise(
      (await client()).call("create_event", arguments_, {
        elicit: async () => ({ action: "accept", content: { approval_choice: "ALLOW_ONCE" } }),
      }),
    ),
  ).rejects.toMatchObject({ reason: "unauthorized", status: 401 });
  expect(server.calls).toHaveLength(2);
  expect(server.writes()).toBe(0);
});

test("does not reuse approval when the server requests another form", async () => {
  const server = mockEndpoint({ repeatedForm: true });
  const elicit = vi
    .fn(async (): Promise<ElicitationResponse> => ({ action: "decline" }))
    .mockResolvedValueOnce({
      action: "accept",
      content: { approval_choice: "ALLOW_ONCE" },
    } as const);
  const result = await Effect.runPromise(
    (await client()).call("create_event", arguments_, { elicit }),
  );
  expect(elicit).toHaveBeenCalledTimes(2);
  expect(server.calls).toHaveLength(3);
  expect(server.calls[2]?.params?.inputResponses).toEqual({
    approval_choice: { action: "decline" },
  });
  expect(result.isError).toBe(true);
  expect(server.writes()).toBe(0);
});

test("keeps existing MCP apps on the legacy handshake", async () => {
  const methods: string[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.method === "GET") return new Response(null, { status: 405 });
    const message = (await request.json()) as RequestMessage;
    if (message.method === "notifications/cancelled") return new Response("", { status: 202 });
    methods.push(message.method);
    if (message.method === "notifications/initialized") return new Response("", { status: 202 });
    const result =
      message.method === "initialize"
        ? {
            protocolVersion: "2025-11-25",
            capabilities: { tools: {} },
            serverInfo: { name: "Legacy fixture", version: "1" },
          }
        : { content: [{ type: "text", text: "Legacy response" }] };
    return Response.json({ jsonrpc: "2.0", id: message.id, result });
  });
  const legacy = await Effect.runPromise(mcpClientEffect({ url }));
  expect(await Effect.runPromise(legacy.call("legacy_tool", {}, {}))).toEqual({
    content: [{ type: "text", text: "Legacy response" }],
  });
  expect(methods).toEqual(["initialize", "notifications/initialized", "tools/call"]);
});
