import { createAppHandler, hostContext, type HostContext } from "apps/host";
import { Effect, Schema } from "effect";
import { afterEach, describe, expect, test, vi } from "vitest";
import calendarApp from "../experiments/google-calendar-review/index.ts";
import driveApp from "../experiments/google-drive-review/index.ts";
import gmailApp from "../experiments/google-gmail-review/index.ts";
import type { ElicitationResponse } from "../packages/plugin-engine/apps/src/contracts/elicitation.ts";
import {
  DeclaredRequirements,
  type HostRequest,
} from "../packages/plugin-engine/apps/src/contracts/host.ts";
import type { JsonObject } from "../packages/plugin-engine/apps/src/contracts/schema.ts";

const protocolVersion = "2026-07-28";
const accountId = "acc_google_review";
const token = "fixture-token";
const continuation = '{"elicitationId":"fixture","requestBinding":"opaque"}';
const driveHealthInput = { pageSize: 1, excludeContentSnippets: true };
const gmailMessage = { to: ["review@example.com"], subject: "Review", body: "Synthetic email" };
const form = {
  mode: "form",
  message: "Allow this Workspace action?",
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

function tool(
  name: string,
  readOnlyHint: boolean,
  properties: JsonObject = {},
  required: readonly string[] = [],
) {
  return {
    name,
    annotations: { readOnlyHint },
    inputSchema: { type: "object", properties, required },
  };
}

const string = { type: "string" };
const emailAddresses = { type: "array", items: string };
const prototypes = [
  {
    slot: "drive",
    app: driveApp,
    server: "Google Drive",
    host: "drivemcp.googleapis.com",
    scope: "https://www.googleapis.com/auth/drive.file",
    queries: ["search_files", "list_recent_files", "get_file_metadata", "read_file_content"],
    mutations: [
      ["create_file", { title: "Created fixture" }],
      ["update_file", { fileId: "fixture-id", title: "Updated fixture" }],
    ] as const,
    upstreamTools: [
      tool("search_files", true, { query: string, pageSize: { type: "integer" } }),
      tool("list_recent_files", true, {
        pageSize: { type: "integer" },
        excludeContentSnippets: { type: "boolean" },
      }),
      tool("get_file_metadata", true, { fileId: string }, ["fileId"]),
      tool("read_file_content", true, { fileId: string }, ["fileId"]),
      tool("create_file", false, { title: string }, ["title"]),
      tool("update_file", false, { fileId: string, title: string }, ["fileId"]),
      tool("trash_file", false, { fileId: string }, ["fileId"]),
    ],
    hiddenTool: "trash_file",
  },
  {
    slot: "gmail",
    app: gmailApp,
    server: "Gmail",
    host: "gmailmcp.googleapis.com",
    scope: "https://www.googleapis.com/auth/gmail.send",
    queries: [],
    mutations: [["send_message", gmailMessage]] as const,
    upstreamTools: [
      tool("send_message", false, {
        to: emailAddresses,
        cc: emailAddresses,
        bcc: emailAddresses,
        subject: string,
        body: string,
        htmlBody: string,
        draftId: string,
        includeSignature: { type: "boolean" },
      }),
      tool("search_threads", true),
      tool("create_draft", false),
    ],
    hiddenTool: "search_threads",
  },
  {
    slot: "calendar",
    app: calendarApp,
    server: "Google Calendar",
    host: "calendarmcp.googleapis.com",
    scope: "https://www.googleapis.com/auth/calendar.events",
    queries: ["list_events"],
    mutations: [
      ["create_event", { calendarId: "primary", summary: "Review event" }],
      ["update_event", { calendarId: "primary", eventId: "fixture-id" }],
      ["delete_event", { calendarId: "primary", eventId: "fixture-id" }],
    ] as const,
    upstreamTools: [
      tool("list_events", true, { calendarId: string, pageSize: { type: "integer" } }),
      tool("create_event", false, { calendarId: string, summary: string }, ["calendarId"]),
      tool("update_event", false, { calendarId: string, eventId: string }, [
        "calendarId",
        "eventId",
      ]),
      tool("delete_event", false, { calendarId: string, eventId: string }, [
        "calendarId",
        "eventId",
      ]),
      tool("get_event", true, { calendarId: string, eventId: string }),
    ],
    hiddenTool: "get_event",
  },
] as const;
type Prototype = (typeof prototypes)[number];
type HealthResponse = 200 | 401 | 403 | "invalid_grant" | "tool error" | "missing send tool";
type RpcMessage = {
  readonly id: string | number;
  readonly method: string;
  readonly params?: {
    readonly name?: string;
    readonly arguments?: JsonObject;
    readonly requestState?: string;
    readonly inputResponses?: { readonly approval_choice: ElicitationResponse };
    readonly _meta?: JsonObject;
  };
};

function mockEndpoint(prototype: Prototype, healthResponse: HealthResponse = 200) {
  const messages: RpcMessage[] = [];
  const writes: RpcMessage[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    expect(request.url).toBe(`https://${prototype.host}/mcp/v1`);
    expect(request.headers.get("Authorization")).toBe(`Bearer ${token}`);
    expect(request.headers.get("MCP-Protocol-Version")).toBe(protocolVersion);
    expect(request.headers.get("Accept-Language")).toBe("en-US");
    if (request.method === "GET") return new Response(null, { status: 405 });
    const message = (await request.json()) as RpcMessage;
    messages.push(message);
    expect(request.headers.get("MCP-Method")).toBe(message.method);
    expect(message.params?._meta).toMatchObject({
      "io.modelcontextprotocol/protocolVersion": protocolVersion,
      "io.modelcontextprotocol/clientInfo": { name: "Opensteer", version: "0.1.0" },
      "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } },
    });
    const result = (result: unknown, status = 200) =>
      Response.json({ jsonrpc: "2.0", id: message.id, result }, { status });
    if (message.method === "server/discover")
      return result({ supportedVersions: [protocolVersion], capabilities: { tools: {} } });
    if (message.method === "tools/list") {
      // The live Gmail endpoint returned a catalog body even with an invalid bearer and HTTP 401.
      const status =
        prototype.slot === "gmail" && typeof healthResponse === "number" ? healthResponse : 200;
      const tools = healthResponse === "missing send tool" ? [] : prototype.upstreamTools;
      return result({ resultType: "complete", tools, ttlMs: 0, cacheScope: "public" }, status);
    }
    expect(message.method).toBe("tools/call");
    const params = message.params;
    if (params?.name === "list_recent_files") {
      expect(params.arguments).toEqual(driveHealthInput);
      if (healthResponse === "invalid_grant")
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      return result(
        {
          resultType: "complete",
          content: [{ type: "text", text: "Discard this file metadata" }],
          isError: healthResponse === "tool error",
        },
        typeof healthResponse === "number" ? healthResponse : 200,
      );
    }
    if (params?.name === "search_files") return result({ resultType: "complete", content: [] });
    if (params?.name === "list_events")
      return result({
        resultType: "complete",
        content: [{ type: "text", text: "Sample planning session" }],
      });
    expect(prototype.mutations.map(([name]) => name)).toContain(params?.name);
    if (params?.requestState === undefined) {
      return result({
        resultType: "input_required",
        inputRequests: { approval_choice: { method: "elicitation/create", params: form } },
        requestState: continuation,
      });
    }
    expect(params.requestState).toBe(continuation);
    const answer = params.inputResponses?.approval_choice;
    const allowed = answer?.action === "accept" && answer.content?.approval_choice === "ALLOW_ONCE";
    if (allowed) writes.push(message);
    return result({
      resultType: "complete",
      content: [
        {
          type: "text",
          text: allowed
            ? "Completed"
            : "Action canceled. The user declined the confirmation request.",
        },
      ],
      isError: !allowed,
    });
  });
  return {
    messages,
    writes,
    calls: () => messages.filter(({ method }) => method === "tools/call"),
  };
}

async function bindPrototype(prototype: Prototype) {
  const handler = createAppHandler(prototype.app);
  const request = (command: HostRequest, context: HostContext) =>
    handler(
      new Request("http://fixture.invalid", { method: "POST", body: JSON.stringify(command) }),
      context,
    ).then((response) => response.json());
  const declared = await request({ operation: "requirements" }, hostContext({ app: {} }));
  expect(declared.ok).toBe(true);
  const requirement = Schema.decodeUnknownSync(DeclaredRequirements)(declared.value).accounts.user[
    prototype.slot
  ]!;
  const account = {
    id: accountId,
    provider: requirement.definition,
    method: "oauth",
    fields: { access_token: token },
  };
  const context = hostContext({ app: {}, user: { [prototype.slot]: [account] } });
  return {
    requirement,
    inspect: (extra: Partial<HostContext> = {}) =>
      request({ operation: "inspect", detail: "summary" }, { ...context, ...extra }),
    check: () =>
      request(
        { operation: "account-check", requirement: prototype.slot },
        hostContext({ app: {}, user: { [prototype.slot]: account } }),
      ),
    call: (tool: string, input: JsonObject, extra: Partial<HostContext> = {}) =>
      request({ operation: "call", tool, input: { accountId, input } }, { ...context, ...extra }),
  };
}

afterEach(() => vi.unstubAllGlobals());

for (const prototype of prototypes) {
  describe(prototype.server, () => {
    test("declares just the reviewed OAuth scope and constrains credentials to the MCP host", async () => {
      const { requirement } = await bindPrototype(prototype);
      expect(requirement).toMatchObject({
        cardinality: "many",
        health: true,
        definition: {
          hosts: [prototype.host],
          auth: {
            oauth: {
              type: "oauth2",
              authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth",
              tokenUrl: "https://oauth2.googleapis.com/token",
              tokenEndpointAuthMethod: "client_secret_post",
              scopes: [prototype.scope],
              authorizationParams: { access_type: "offline", prompt: "consent" },
            },
          },
        },
      });
      expect(requirement.definition.auth.oauth).not.toHaveProperty("revocationUrl");
      expect(Object.keys(requirement.definition.auth)).toEqual(["oauth"]);
    });

    test("lists only reviewed tools and discovers them again without touching the app cache", async () => {
      const server = mockEndpoint(prototype);
      const app = await bindPrototype(prototype);
      const transport = vi.fn(() => Effect.die("The Workspace catalog must stay invocation-local"));
      const cache: HostContext["cache"] = { transport, background: () => Effect.void };
      for (let attempt = 0; attempt < 2; attempt++) {
        const catalog = await app.inspect({ cache });
        expect(catalog.ok).toBe(true);
        expect(
          Object.fromEntries(
            catalog.value.tools.map(
              ({
                name,
                readOnly,
                kindConfirmed,
              }: {
                name: string;
                readOnly: boolean;
                kindConfirmed: boolean;
              }) => [name, { readOnly, kindConfirmed }],
            ),
          ),
        ).toEqual(
          Object.fromEntries([
            ...prototype.queries.map((name) => [name, { readOnly: true, kindConfirmed: true }]),
            ...prototype.mutations.map(([name]) => [
              name,
              { readOnly: false, kindConfirmed: true },
            ]),
          ]),
        );
      }
      expect(server.messages.filter(({ method }) => method === "tools/list")).toHaveLength(2);
      expect(transport).not.toHaveBeenCalled();
      expect(await app.call(prototype.hiddenTool, {})).toMatchObject({
        ok: false,
        error: { _tag: "HostToolNotFound" },
      });
      expect(server.calls()).toEqual([]);
    });

    for (const [name, input] of prototype.mutations) {
      test(`${name} asks for Opensteer approval before every invocation and forwards Google's form`, async () => {
        const server = mockEndpoint(prototype);
        const app = await bindPrototype(prototype);
        const approvedInput = { accountId, input };
        const answer = { action: "accept", content: { approval_choice: "ALLOW_ONCE" } } as const;
        const elicit = vi.fn(() => Effect.succeed(answer));
        const expectLocalApproval = async () => {
          const result = await app.call(name, input, { elicitation: elicit });
          expect(result).toMatchObject({
            ok: false,
            error: { _tag: "HostToolApprovalRequired", input: approvedInput },
          });
          expect(result.error.elicitation.message).toContain(
            JSON.stringify(approvedInput, null, 2),
          );
        };
        await expectLocalApproval();
        expect(server.calls()).toEqual([]);
        expect(elicit).not.toHaveBeenCalled();

        expect(
          await app.call(name, input, {
            approval: { tool: name, input: approvedInput },
            elicitation: elicit,
          }),
        ).toMatchObject({ ok: true, value: { content: [{ type: "text", text: "Completed" }] } });
        expect(elicit).toHaveBeenCalledExactlyOnceWith(
          {
            ...form,
            _meta: {
              "opensteer/mcp": {
                hostname: prototype.host,
                server: prototype.server,
                tool: name,
                arguments: input,
              },
            },
          },
          expect.any(AbortSignal),
        );
        expect(server.calls().map(({ params }) => params?.arguments)).toEqual([input, input]);
        expect(server.writes).toHaveLength(1);
        expect(server.writes[0]?.params?.inputResponses).toEqual({ approval_choice: answer });
        await expectLocalApproval();
        expect(server.calls()).toHaveLength(2);
      });

      test.each<[string, ElicitationResponse]>([
        ["DENY_ONCE", { action: "accept", content: { approval_choice: "DENY_ONCE" } }],
        ["cancel", { action: "cancel" }],
      ])(`${name} forwards %s and leaves the mutation unapplied`, async (_decision, answer) => {
        const server = mockEndpoint(prototype);
        const app = await bindPrototype(prototype);
        const result = await app.call(name, input, {
          approval: { tool: name, input: { accountId, input } },
          elicitation: () => Effect.succeed(answer),
        });
        expect(result).toMatchObject({
          ok: true,
          toolError: true,
          value: {
            isError: true,
            _meta: { "opensteer/workspace-stop": { reason: "UserDeniedAction", retryable: false } },
          },
        });
        expect(server.calls()).toHaveLength(2);
        expect(server.calls()[1]?.params?.inputResponses).toEqual({ approval_choice: answer });
        expect(server.writes).toEqual([]);
      });
    }
  });
}

test("Drive search is callable without approval", async () => {
  const server = mockEndpoint(prototypes[0]);
  const app = await bindPrototype(prototypes[0]);
  const query = { query: "Review fixture", pageSize: 1 };
  expect(await app.call("search_files", query)).toMatchObject({ ok: true });
  expect(server.calls()).toMatchObject([{ params: { name: "search_files", arguments: query } }]);
});

test("Calendar reads events without approval and checks the connection with a minimal read", async () => {
  const server = mockEndpoint(prototypes[2]);
  const app = await bindPrototype(prototypes[2]);
  expect(await app.call("list_events", { calendarId: "primary" })).toMatchObject({
    ok: true,
    value: { content: [{ type: "text", text: "Sample planning session" }] },
  });
  expect(await app.check()).toEqual({ ok: true, value: {} });
  expect(server.calls()).toMatchObject([
    { params: { name: "list_events", arguments: { calendarId: "primary" } } },
    { params: { name: "list_events", arguments: { calendarId: "primary", pageSize: 1 } } },
  ]);
});

test.each([200, 401, 403, "invalid_grant", "tool error"] as const)(
  "Drive health runs only the minimal authenticated read and handles %s",
  async (status) => {
    const server = mockEndpoint(prototypes[0], status);
    const result = await (await bindPrototype(prototypes[0])).check();
    if (status === 200) expect(result).toEqual({ ok: true, value: {} });
    else expect(result).toMatchObject({ ok: false });
    if (status === 401 || status === 403)
      expect(result.error).toMatchObject({ _tag: "ProviderError", status });
    expect(server.messages.map(({ method }) => method)).toEqual(["server/discover", "tools/call"]);
    expect(server.calls()).toMatchObject([
      { params: { name: "list_recent_files", arguments: driveHealthInput } },
    ]);
  },
);

test.each([200, 401, 403, "missing send tool"] as const)(
  "Gmail health uses bearer-authenticated catalog discovery and handles %s without a tool call",
  async (status) => {
    const server = mockEndpoint(prototypes[1], status);
    const result = await (await bindPrototype(prototypes[1])).check();
    if (status === 200) expect(result).toEqual({ ok: true, value: {} });
    else expect(result).toMatchObject({ ok: false });
    if (status === 401 || status === 403)
      expect(result.error).toMatchObject({ _tag: "ProviderError", status });
    expect(server.messages.map(({ method }) => method)).toEqual(["tools/list"]);
    expect(server.calls()).toEqual([]);
  },
);

test.each([
  ["a draft ID", { draftId: "fixture-draft" }],
  ["an automatic signature", { ...gmailMessage, includeSignature: true }],
  ["missing recipients", { subject: gmailMessage.subject, body: gmailMessage.body }],
  ["a missing body", { to: gmailMessage.to, subject: gmailMessage.subject }],
  ["a missing subject", { to: gmailMessage.to, body: gmailMessage.body }],
  ["a body that would be truncated", { ...gmailMessage, body: "x".repeat(4_000) }],
] satisfies [string, JsonObject][])(
  "Gmail refuses a send with %s before calling Google",
  async (_label, input) => {
    const server = mockEndpoint(prototypes[1]);
    const app = await bindPrototype(prototypes[1]);
    expect(await app.call("send_message", input)).toMatchObject({
      ok: false,
      error: { _tag: "HostToolBlocked" },
    });
    expect(server.calls()).toEqual([]);
  },
);
