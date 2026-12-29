import * as database from "@opensteer/database";
import { connectionInstructions, toolsFor } from "@opensteer/agent-tools";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  createId,
  formatReferenceLink,
  OpensteerError,
  type Thread,
  type Request,
  shortRequestHoldMs,
  requestHoldLimitMs,
} from "@opensteer/core";
import { retiredCommandNames, retiredTool, retiredToolNames } from "@opensteer/protocol";
import { createServer, type Server } from "node:http";
import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentCaller, RunCaller } from "./agent-caller.js";
import { whileWaiting } from "./request-wait.js";
import type { AgentToolHandlers } from "./handlers/types.js";
import { RequestHold } from "./request-hold.js";
import { RealtimeHub } from "@opensteer/orchestration";
import { OpensteerMcpService } from "./opensteer-mcp-service.js";
import { operationArgumentDigest } from "../agent-work/agent-work-service.js";
import { ProductToolHandlers } from "./handlers/product.js";
import { connectionCredentialPrefix } from "./connections/connection-authenticator.js";
import { mcpLegacyResourcePath, mcpResourcePath } from "./connections/connection-oauth.js";
import { registerConnectionRoutes } from "./connections/connection-routes.js";

const servers: Server[] = [];
/** The fixture's connected agent. */
const agentConnectionId = createId("agentConnection");
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await withTimeout(
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
      2000,
      { timeoutError: () => new Error("MCP test server did not close") },
    );
  }
});
function fixture() {
  const thread = {
    id: createId("thread"),
    purpose: "task",
    lineageRootThreadId: createId("thread"),
    accessMode: "auto",
    environmentId: createId("environment"),
  } as Thread;
  const userId = createId("user");
  const run: RunCaller = {
    kind: "run",
    key: `run:${createId("run")}`,
    userId,
    accessMode: thread.accessMode,

    thread,
    claims: {
      runId: createId("run"),
      threadId: thread.id,
      requestedBy: userId,

      environmentId: thread.environmentId,
    } as RunCaller["claims"],
  };
  const callers = new Map<string, AgentCaller>([
    ["run", run],
    [
      "program",
      {
        kind: "program",
        key: "trigger:occurrence",
        userId,
        accessMode: thread.accessMode,

        anchor: thread,
        program: { kind: "trigger" } as never,
      },
    ],
    [
      "connection",
      {
        kind: "connection",
        grant: { scope: "everything" },
        grantRevision: 1,
        key: `connection:${agentConnectionId}`,
        connectionId: agentConnectionId,
        userId,
        accessMode: thread.accessMode,
        // As the authenticator gives every connection: its row, with the consent it gave.
        agentConnection: {
          agentConnectionId,
          grant: { scope: "everything" },
          grantRevision: 1,
          consentVersion: 2,
          accessMode: thread.accessMode,
          bridgeSenders: null,
        },
      },
    ],
  ]);
  const targets = new Map([[thread.id, thread]]);
  const messageId = createId("message");
  const personMessage = vi.fn(
    async (_call: import("./handlers/index.js").ToolCall<"send_to_person">) => ({
      messageId,
      unnamedSecret: "private",
    }),
  );
  const handlers = {
    send_to_person: personMessage,
    opensteer_task_send: vi.fn(async () => {
      throw new Error("Unexpected effect");
    }),
    opensteer_plugin_install: vi.fn(async () => {
      throw new Error("Unexpected effect");
    }),
    computer_apps: vi.fn(async () => ({ total: 0, nextCursor: null })),
  } as unknown as AgentToolHandlers;
  const changes = new Set<
    Parameters<import("@opensteer/orchestration").RealtimeHub["observe"]>[0]
  >();
  const holdSnapshot = vi.fn<
    ConstructorParameters<typeof RequestHold>[0]["store"]["requests"]["holdSnapshot"]
  >(async () => null);
  const markToolDelivered = vi.fn(async () => "delivered" as const);
  const outcome = vi.fn(async (request: Request) =>
    request.status === "pending" ? null : { request, text: `Answered ${request.status}` },
  );
  const stopHeldRun = vi.fn(async () => null);
  const options = {
    realtime: {
      observe: (
        listener: Parameters<import("@opensteer/orchestration").RealtimeHub["observe"]>[0],
      ) => {
        changes.add(listener);
        return () => {
          changes.delete(listener);
        };
      },
    },
    callers: {
      authenticate: vi.fn(async (token: string) => {
        const caller = callers.get(token);
        if (!caller) throw new Error("expired");
        return caller;
      }),
    },
    handlers,

    store: {
      requests: {
        get: vi.fn(async () => null),
        holdSnapshot,
        markToolDelivered,
        personSteerCount: vi.fn(async () => 0),
      },
      readTask: async (id: Thread["id"]) => targets.get(id) ?? null,
      threadOrigins: async () => new Map(),

      getAssignmentForOwner: async () => null,
    },
    onToolError: vi.fn(),
  };
  const hub = new RealtimeHub();
  const configuredOptions = {
    ...options,
    longRequestHold: vi.fn(async (_caller: RunCaller) => false),
    requestHold: new RequestHold({
      store: { ...options.store, stopHeldRun },
      continuations: { outcome },
      realtime: hub,
      onStopped: vi.fn(),
      onError: vi.fn(),
    }),
  };
  return {
    holdSnapshot,
    markToolDelivered,
    outcome,
    stopHeldRun,
    /** A Request's change, as its commit tells the Home's hub. */
    requestCommitted: () => hub.wake("1", new Set(["requests"])),
    /** Any Home frame, as the realtime hub hands it to its observers. */
    emit: (type: string) => {
      for (const listener of changes) listener({ type } as never);
    },
    thread,
    run,
    callers,
    targets,
    handlers,
    personMessage,
    options: configuredOptions,
    service: new OpensteerMcpService(configuredOptions),
  };
}
async function httpFixture(
  database?: unknown,
  overrides: Partial<ConstructorParameters<typeof OpensteerMcpService>[0]> = {},
) {
  const f = fixture();
  await f.service.close();
  let service: OpensteerMcpService;
  const server = createServer((request, response) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request)
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      const text = Buffer.concat(chunks).toString();
      const token = request.headers.authorization?.slice(7) ?? "";
      const body = text ? JSON.parse(text) : undefined;
      if (token.startsWith("connection")) {
        const caller = await service.options.callers.authenticate(token).catch(() => null);
        if (caller?.kind !== "connection") {
          response.writeHead(401).end();
          return;
        }
        Object.assign(request, {
          auth: { token, extra: { caller, connectionOrigin: url.origin } },
        });
      }
      await service.handle(request, response, body, token);
    })().catch((error: unknown) =>
      response.destroy(error instanceof Error ? error : new Error("MCP test failed")),
    );
  });
  servers.push(server);
  await withTimeout(
    new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    }),
    2000,
    { timeoutError: () => new Error("MCP test server did not listen") },
  );
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("MCP test did not listen");
  const url = new URL(`http://127.0.0.1:${address.port}/internal/v1/mcp`);
  service = new OpensteerMcpService({
    ...f.options,
    ...(database ? { store: { ...f.options.store, database: database as never } } : {}),
    ...overrides,
  });
  return { ...f, service, url };
}
async function connect(url: URL, token: string) {
  const client = new Client({ name: "mcp-spine-test", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }) as unknown as Transport,
    { timeout: 5000 },
  );
  return client;
}
describe("Opensteer MCP spine", () => {
  it.each([
    "pending",
    "pending-active",
    "settled",
    "live",
    "other-run",
    "integration",
    "program",
  ] as const)("keeps non-held results and pending guidance compatible (%s)", async (state) => {
    const f = await httpFixture();
    const requestId = createId("request");
    Object.assign(f.options.store.requests, {
      get: vi.fn(async () => ({
        id: requestId,
        mode: state === "live" ? "live" : "durable",
        status: state === "settled" ? "fulfilled" : "pending",
        originatingRunId: state === "other-run" ? createId("run") : f.run.claims.runId,
      })),
    });
    const pending = {
      requestId,
      kind: "browser.access",
      status: "pending",
      replayed: false,
      next: "The person was asked.",
    };
    Object.assign(f.handlers, {
      saved_login_request: async () => ({
        status: "pending",
        site: "https://example.com",
        kind: "browser.password-sign-in",
        loginStatus: "pending",
        next: "The person was asked.",
        requestId,
        replayed: false,
      }),
      access_request: async () => pending,
      plugin_call: async () => ({
        executionId: "plugin-pending",
        status: "pending",
        requestId,
        next: "The person was asked.",
      }),
      computer_use: async () => ({
        content: [{ type: "text", text: JSON.stringify(pending) }],
        structuredContent: pending,
      }),
    });
    try {
      let sessionId = "detached-parking-test";
      if (state === "pending-active") {
        const initialized = await fetch(f.url, {
          method: "POST",
          headers: {
            authorization: "Bearer run",
            accept: "application/json, text/event-stream",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2025-11-25",
              capabilities: {},
              clientInfo: { name: "parking", version: "1" },
            },
          }),
        });
        sessionId = initialized.headers.get("mcp-session-id")!;
        await initialized.arrayBuffer();
      }
      const response = await fetch(f.url, {
        method: "POST",
        headers: {
          authorization: state === "program" ? "Bearer program" : "Bearer run",
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
          "mcp-session-id": sessionId,
          "mcp-protocol-version": "2025-11-25",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "pending-call",
          method: "tools/call",
          params:
            state === "program"
              ? {
                  name: "plugin_call",
                  arguments: { calls: { path: "tools.fixture.read", input: {} } },
                }
              : state === "integration"
                ? {
                    name: "computer_use",
                    arguments: {
                      code: "print(1)",
                    },
                  }
                : state === "settled"
                  ? {
                      name: "saved_login_request",
                      arguments: { site: "example.com", reason: "Check email" },
                    }
                  : {
                      name: "access_request",
                      arguments: {
                        ask: { kind: "browser-profile", name: "Personal" },
                        reason: "Check email",
                      },
                    },
        }),
      });
      const body = await response.json();
      expect(body.error).toBeUndefined();
      expect(body.result.isError, JSON.stringify(body)).not.toBe(true);
      expect(response.headers.get("x-opensteer-request-pending")).toBeNull();
      if (state.startsWith("pending"))
        expect(body.result.content.map((part: { text: string }) => part.text).join("\n")).toContain(
          "The person was asked.",
        );
      if (state === "integration") expect(f.options.store.requests.get).not.toHaveBeenCalled();
    } finally {
      await f.service.close();
    }
  });
  it.each([false, true])(
    "holds a Request until answered, including an early answer (%s)",
    async (early) => {
      const f = await httpFixture();
      const request = {
        id: createId("request"),
        status: early ? "declined" : "pending",
        payload: { kind: "browser.access" },
      } as Request;
      const read = Promise.withResolvers<void>();
      f.holdSnapshot.mockImplementation(async () => {
        read.resolve();
        return {
          request,
          run: { status: "running", phase: "turn", voiceSessionId: null },
          steered: false,
          queued: false,
        };
      });
      Object.assign(f.handlers, {
        access_request: async () => ({
          requestId: request.id,
          kind: "browser.access",
          next: "The person was asked.",
          status: "pending",
          replayed: false,
        }),
      });
      f.options.longRequestHold.mockResolvedValue(true);
      const client = await connect(f.url, "run");
      f.options.longRequestHold.mockResolvedValue(false);
      const wait = vi.spyOn(f.options.requestHold, "wait");
      try {
        let returned = false;
        const call = client
          .callTool(
            {
              name: "access_request",
              arguments: { ask: { kind: "browser-profile" }, reason: "Read email" },
            },
            undefined,
            { timeout: 2000 },
          )
          .then((result) => {
            returned = true;
            return result;
          });
        await withTimeout(read.promise, 1000, {
          timeoutError: () => new Error("Hold never read its Request"),
        });
        if (!early) expect(returned).toBe(false);
        Object.assign(request, { status: "declined" });
        f.requestCommitted();
        const result = await call;
        expect(result).toMatchObject({
          structuredContent: { status: "declined", next: "Answered declined" },
          content: [expect.objectContaining({ type: "text" })],
        });
        expect(f.markToolDelivered).toHaveBeenCalledOnce();
        expect(wait.mock.calls[0]?.[0].limitMs).toBe(requestHoldLimitMs);
      } finally {
        await client.close();
        await f.service.close();
      }
    },
  );

  it.each(["initialize", "detached"])(
    "lets go of a response that ends while its %s session is being made",
    async (kind) => {
      const f = await httpFixture();
      const resolver = Promise.withResolvers<boolean>();
      f.options.longRequestHold.mockImplementationOnce(() => resolver.promise);
      const handle = vi.spyOn(f.service, "handle");
      const client = new AbortController();
      const call = fetch(f.url, {
        method: "POST",
        signal: client.signal,
        headers: {
          authorization: "Bearer run",
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
          "mcp-protocol-version": "2025-11-25",
          ...(kind === "detached" ? { "mcp-session-id": "held-by-an-earlier-host" } : {}),
        },
        body: JSON.stringify(
          kind === "detached"
            ? { jsonrpc: "2.0", id: 1, method: "tools/list" }
            : {
                jsonrpc: "2.0",
                id: 1,
                method: "initialize",
                params: {
                  protocolVersion: "2025-11-25",
                  capabilities: {},
                  clientInfo: { name: "gone", version: "1" },
                },
              },
        ),
      }).catch(() => undefined);
      try {
        await vi.waitFor(() => expect(f.options.longRequestHold).toHaveBeenCalled());
        const response = handle.mock.calls[0]![1];
        const closed = new Promise((resolve) => response.once("close", resolve));
        client.abort();
        await withTimeout(closed, 1000, {
          timeoutError: () => new Error("The disconnect never reached the Host"),
        });
        resolver.resolve(false);
        await withTimeout(handle.mock.results[0]!.value as Promise<void>, 1000, {
          timeoutError: () => new Error("The Host kept waiting on a response that had ended"),
        });
        await call;
      } finally {
        await f.service.close();
      }
    },
  );

  it("makes no session for a response that ended during authentication", async () => {
    const f = await httpFixture();
    const authenticated = Promise.withResolvers<void>();
    const { authenticate } = f.options.callers;
    const real = authenticate.getMockImplementation()!;
    authenticate.mockImplementationOnce(async (token) => {
      await authenticated.promise;
      return real(token);
    });
    const handle = vi.spyOn(f.service, "handle");
    const client = new AbortController();
    const call = fetch(f.url, {
      method: "POST",
      signal: client.signal,
      headers: {
        authorization: "Bearer run",
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        "mcp-protocol-version": "2025-11-25",
        "mcp-session-id": "held-by-an-earlier-host",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    }).catch(() => undefined);
    try {
      await vi.waitFor(() => expect(authenticate).toHaveBeenCalled());
      const response = handle.mock.calls[0]![1];
      const closed = new Promise((resolve) => response.once("close", resolve));
      client.abort();
      await withTimeout(closed, 1000, {
        timeoutError: () => new Error("The disconnect never reached the Host"),
      });
      authenticated.resolve();
      await withTimeout(handle.mock.results[0]!.value as Promise<void>, 1000, {
        timeoutError: () => new Error("The Host kept waiting on a response that had ended"),
      });
      await call;
      expect(f.options.longRequestHold).not.toHaveBeenCalled();
    } finally {
      await f.service.close();
    }
  });

  it("counts handler work against the absolute short hold deadline", async () => {
    const f = await httpFixture();
    const request = {
      id: createId("request"),
      status: "pending",
      payload: { kind: "browser.access" },
    } as Request;
    f.holdSnapshot.mockResolvedValue({
      request,
      run: { status: "running", phase: "turn", voiceSessionId: null },
      steered: false,
      queued: false,
    });
    const realNow = Date.now;
    const clock = vi.spyOn(Date, "now");
    Object.assign(f.handlers, {
      access_request: async () => {
        clock.mockImplementation(() => realNow() + shortRequestHoldMs);
        return {
          requestId: request.id,
          kind: "browser.access",
          next: "The person was asked.",
          status: "pending",
          replayed: false,
        };
      },
    });
    const client = await connect(f.url, "run");
    try {
      const result = await client.callTool(
        {
          name: "access_request",
          arguments: { ask: { kind: "browser-profile" }, reason: "Read email" },
        },
        undefined,
        { timeout: 2000 },
      );
      expect(result.isError).toBe(true);
      expect(f.stopHeldRun).toHaveBeenCalledWith(f.run.claims, "limit");
    } finally {
      clock.mockRestore();
      await client.close();
      await f.service.close();
    }
  });

  it.each(["run", "short-run", "program", "connection"])(
    "selects SSE only for a long-hold Run on stateful and detached sessions (%s)",
    async (kind) => {
      const f = await httpFixture();
      f.options.longRequestHold.mockResolvedValue(kind === "run");
      const token = kind === "short-run" ? "run" : kind;
      const post = (body: object, sessionId?: string) =>
        fetch(f.url, {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            accept: "application/json, text/event-stream",
            "content-type": "application/json",
            ...(sessionId ? { "mcp-session-id": sessionId } : {}),
          },
          body: JSON.stringify(body),
        });
      try {
        const initialized = await post({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-11-25",
            capabilities: {},
            clientInfo: { name: "transport", version: "1" },
          },
        });
        expect(initialized.headers.get("content-type")).toContain(
          kind === "run" ? "text/event-stream" : "application/json",
        );
        const sessionId = initialized.headers.get("mcp-session-id")!;
        await initialized.text();
        for (const id of [sessionId, "forgotten"]) {
          const response = await post({ jsonrpc: "2.0", id: 2, method: "tools/list" }, id);
          expect(response.headers.get("content-type")).toContain(
            kind === "run" ? "text/event-stream" : "application/json",
          );
          await response.text();
        }
      } finally {
        await f.service.close();
      }
    },
  );

  it("keeps an active SSE response out of the idle sweep and starts idle time at completion", async () => {
    const f = await httpFixture();
    f.options.longRequestHold.mockResolvedValue(true);
    const created = vi.spyOn(f.service, "createServer");
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    f.personMessage.mockImplementation(async () => {
      entered.resolve();
      await withTimeout(release.promise, 2000, {
        timeoutError: () => new Error("Held handler never released"),
      });
      return { messageId: createId("message"), unnamedSecret: "private" };
    });
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    const post = (body: object, sessionId?: string) =>
      fetch(f.url, {
        method: "POST",
        headers: {
          authorization: "Bearer run",
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
          ...(sessionId ? { "mcp-session-id": sessionId } : {}),
        },
        body: JSON.stringify(body),
      });
    let heldBody: Promise<string> | undefined;
    try {
      const initialized = await post({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "idle", version: "1" },
        },
      });
      const sessionId = initialized.headers.get("mcp-session-id")!;
      await initialized.text();
      const response = await post(
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "send_to_person", arguments: { message: "waiting" } },
        },
        sessionId,
      );
      heldBody = response.text();
      await withTimeout(entered.promise, 1000, {
        timeoutError: () => new Error("SSE handler never started"),
      });
      now += 31 * 60_000;
      await (await post({ jsonrpc: "2.0", id: 3, method: "tools/list" }, sessionId)).text();
      expect(created).toHaveBeenCalledOnce();
      release.resolve();
      expect(await heldBody).toContain("messageId");
      now += 29 * 60_000;
      await (await post({ jsonrpc: "2.0", id: 4, method: "tools/list" }, sessionId)).text();
      expect(created).toHaveBeenCalledOnce();
      now += 31 * 60_000;
      await (await post({ jsonrpc: "2.0", id: 5, method: "tools/list" }, sessionId)).text();
      expect(created).toHaveBeenCalledTimes(2);
    } finally {
      release.resolve();
      clock.mockRestore();
      await f.service.close();
      if (heldBody) await heldBody.catch(() => undefined);
    }
  });

  it("lists integration and product tools on the same Run server", async () => {
    const f = await httpFixture();
    const client = await connect(f.url, "run");
    try {
      const names = (await client.listTools(undefined, { timeout: 5000 })).tools.map((t) => t.name);
      expect(names).toEqual(toolsFor(f.run).map((t) => t.name));
      expect(names).toContain("opensteer_task_wait");
      expect(names).toContain("computer_use");
      expect(names).toContain("opensteer_task_delegate");
      expect(client.getServerVersion()?.name).toBe("opensteer");
      expect(client.getInstructions()).toBeUndefined();
    } finally {
      await client.close();
      await f.service.close();
    }
  });
  it("holds no idle connected-agent sessions and keeps serving beyond 32 sequential initializations", async () => {
    const f = await httpFixture();
    const initialize = () =>
      fetch(f.url, {
        method: "POST",
        headers: {
          authorization: "Bearer connection",
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-11-25",
            capabilities: {},
            clientInfo: { name: "capacity", version: "1" },
          },
        }),
      });
    try {
      let lastSessionId: string | null = null;
      for (let i = 0; i < 40; i++) {
        const res = await initialize();
        expect(res.status).toBe(200);
        lastSessionId = res.headers.get("mcp-session-id");
      }
      expect(lastSessionId).toBeTruthy();
      const listed = await fetch(f.url, {
        method: "POST",
        headers: {
          authorization: "Bearer connection",
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
          "mcp-session-id": lastSessionId!,
          "mcp-protocol-version": "2025-11-25",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      });
      expect(listed.status).toBe(200);
      const client = await connect(f.url, "run");
      await client.close();
    } finally {
      await f.service.close();
    }
  });
  it("releases capacity when initialization fails without a session", async () => {
    const f = await httpFixture();
    try {
      for (let i = 0; i < 8; i++) {
        const response = await fetch(f.url, {
          method: "POST",
          headers: {
            authorization: "Bearer connection",
            accept: "application/json, text/event-stream",
            "content-type": "application/json",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
        });
        expect(response.headers.get("mcp-session-id")).toBeNull();
        expect((await response.json()).error).toBeDefined();
      }
      const client = await connect(f.url, "connection");
      await client.close();
    } finally {
      await f.service.close();
    }
  });
  it("ends a call in flight when its connection's access expires, and says it expired", async () => {
    const f = await httpFixture();
    const finish = new Set<() => void>();
    f.handlers.opensteer_task_wait = async () =>
      new Promise((resolve) => {
        finish.add(() => resolve({ status: "timed_out", messages: [] }));
      });
    const caller = f.callers.get("connection")!;
    f.callers.set("connection", { ...caller, expiresAt: Date.now() + 300 } as never);
    try {
      const response = await fetch(f.url, {
        method: "POST",
        headers: {
          authorization: "Bearer connection",
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
          "mcp-session-id": "detached",
          "mcp-protocol-version": "2025-11-25",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "opensteer_task_wait", arguments: { taskId: f.thread.id } },
        }),
      });
      expect(response.status).toBe(200);
      const body = (await response.json()) as { result?: { isError?: boolean } };
      expect(body.result?.isError).toBe(true);
      expect(JSON.stringify(body.result)).toContain("This agent's access expired.");
    } finally {
      for (const resolve of finish) resolve();
      await f.service.close();
    }
  });
  /** Where the connection stands, as the one statement reads it (`readConnectionStanding`). */
  function standingDatabase() {
    const state: { standing: Record<string, unknown> | undefined } = { standing: undefined };
    const query: Record<string, unknown> = {};
    for (const name of ["leftJoin", "select", "where", "forShare"])
      query[name] = vi.fn(() => query);
    query.$if = vi.fn((condition: boolean, add: (inner: unknown) => unknown) =>
      condition ? add(query) : query,
    );
    const read = vi.fn(async () => state.standing);
    query.compile = vi.fn(() => ({ sql: "standing", parameters: [] }));
    const executeQuery = vi.fn(async () => {
      const row = await read();
      return { rows: row ? [row] : [] };
    });
    // No operation of these calls was handed off.
    query.execute = vi.fn(async () => []);
    const getExecutor = () => ({ adapter: state });
    database.companyOf({ getExecutor } as never).set(null);
    return { state, read, database: { getExecutor, selectFrom: vi.fn(() => query), executeQuery } };
  }
  /**
   * A database where the fixture's connection stands live, as every call it makes reads first,
   * and every other statement is `query`.
   */
  function standingThen(f: ReturnType<typeof fixture>, query: object) {
    const standing = standingDatabase();
    standing.state.standing = liveStanding(f.callers.get("connection")!.accessMode, 1);
    return {
      executeQuery: standing.database.executeQuery,
      getExecutor: standing.database.getExecutor,
      selectFrom: vi.fn((table: string) =>
        table === "agentConnections" ? standing.database.selectFrom() : query,
      ),
    } as never;
  }
  const liveStanding = (accessMode: unknown, grantRevision: number) => ({
    id: agentConnectionId,
    label: "Agent",
    grant: { scope: "everything" },
    grantRevision,
    consentVersion: 2,
    accessMode,
    cleanupMinimumGrantRevision: null,
    cleanupMaximumMode: null,
    bridgeSenders: null,
    bridgeAccountId: null,
    principalKind: "mcp",
    parentGrant: null,
    parentMode: null,
    parentConsentVersion: null,
    parentCoverage: null,
    coverage: { devices: [], homes: [], resources: [], serverParts: [] },
    connectionState: "live",
    cleanupReason: null,
    revokedCause: null,
  });
  it("keeps a connected agent's call in flight across its access token's expiry and refresh, and ends it on narrowing or Disconnect as before", async () => {
    const stub = standingDatabase();
    const { read } = stub;
    const f = await httpFixture(stub.database);
    const caller = f.callers.get("connection")!;
    const live = (grantRevision: number) => liveStanding(caller.accessMode, grantRevision);
    const gates: (() => void)[] = [];
    const checked = vi.fn();
    f.handlers.opensteer_task_wait = async (call) => {
      await new Promise<void>((resolve) => gates.push(resolve));
      // Direct work re-checks its caller before each step: by the connection, not the bearer.
      await call.checkLive?.();
      checked();
      return { status: "running", items: [], hasMore: false };
    };
    const call = () =>
      fetch(f.url, {
        method: "POST",
        headers: {
          authorization: "Bearer connection",
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
          "mcp-session-id": "detached",
          "mcp-protocol-version": "2025-11-25",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "opensteer_task_wait", arguments: { taskId: f.thread.id } },
        }),
      }).then(async (response) => (await response.json()) as { result?: { isError?: boolean } });
    const settled = () => new Promise((resolve) => setImmediate(resolve));
    try {
      stub.state.standing = live(1);
      const surviving = call();
      await vi.waitFor(() => expect(gates).toHaveLength(1));
      // The access token it arrived with expires, or is rotated away by a refresh.
      f.callers.delete("connection");
      const authenticated = vi.mocked(f.options.callers.authenticate).mock.calls.length;
      read.mockClear();
      // Frames that follow no change to a connection's row re-check nothing: what an agent is
      // doing, its own task create, Requests, notices, and what a device holds.
      for (const type of [
        "host.agent-live",
        "host.tasks-changed",
        "host.requests-changed",
        "host.notification",
        "host.triggers-changed",
        "host.browser-history-changed",
        "host.computer-presence",
        "host.machine.access.session.started",
        "host.machine.access.session.ended",
        "host.personal-remote-access-changed",
      ])
        f.emit(type);
      await settled();
      expect(read).not.toHaveBeenCalled();
      expect(vi.mocked(f.options.callers.authenticate).mock.calls.length).toBe(authenticated);
      // A standing that could not be read ends nothing: the call is kept, and the next change
      // reads it again.
      read.mockRejectedValueOnce(new Error("timeout exceeded when trying to connect"));
      f.emit("host.connections-changed");
      await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
      await settled();
      expect(gates).toHaveLength(1);
      // A frame that may change standing re-reads it by the connection: still live, unchanged.
      f.emit("host.connections-changed");
      await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
      await settled();
      expect(vi.mocked(f.options.callers.authenticate).mock.calls.length).toBe(authenticated);
      gates.shift()!();
      const survived = await surviving;
      expect(
        survived.result?.isError,
        String(vi.mocked(f.options.onToolError).mock.calls[0]?.[0]),
      ).not.toBe(true);
      expect(checked).toHaveBeenCalledOnce();

      // Narrowed while a call is in flight: a failed read keeps it, the next one ends it.
      f.callers.set("connection", caller);
      const narrowing = call();
      await vi.waitFor(() => expect(gates).toHaveLength(1));
      stub.state.standing = live(2);
      read.mockClear();
      read.mockRejectedValueOnce(new Error("Connection terminated unexpectedly"));
      f.emit("host.connections-changed");
      await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
      await settled();
      expect(gates).toHaveLength(1);
      f.emit("host.connections-changed");
      const narrowed = await narrowing;
      expect(narrowed.result?.isError).toBe(true);
      expect(JSON.stringify(narrowed.result)).toContain("The person changed this agent's access.");
      gates.shift()!();

      // Disconnected while a call is in flight: it ends as before.
      stub.state.standing = live(1);
      const disconnecting = call();
      await vi.waitFor(() => expect(gates).toHaveLength(1));
      stub.state.standing = { ...live(2), connectionState: "ended", cleanupReason: "revoked" };
      f.emit("host.connections-changed");
      const disconnected = await disconnecting;
      expect(disconnected.result?.isError).toBe(true);
      expect(JSON.stringify(disconnected.result)).toContain("The person disconnected this agent.");
      gates.shift()!();
    } finally {
      for (const resolve of gates) resolve();
      await f.service.close();
    }
  });
  for (const name of ["opensteer_task_wait", "opensteer_request_read"] as const)
    it(`answers ${name} as the agent's access stands when it ends`, async () => {
      const stub = standingDatabase();
      const f = await httpFixture(stub.database);
      const caller = f.callers.get("connection")!;
      const live = (grantRevision: number) => liveStanding(caller.accessMode, grantRevision);
      const gates: (() => void)[] = [];
      const found = createId("request");
      f.handlers[name] = async () => {
        await new Promise<void>((resolve) => gates.push(resolve));
        const request = { id: found, kind: "person.question" };
        return (
          name === "opensteer_task_wait"
            ? { status: "running", items: [], hasMore: false, pendingRequest: request }
            : { request: { ...request, status: "pending", createdAt: new Date().toISOString() } }
        ) as never;
      };
      const client = await connect(f.url, "connection");
      // Only the row changes: nothing tells the Home's sessions of it.
      const answer = async (standing: Record<string, unknown>) => {
        stub.state.standing = live(1);
        const answered = client.callTool({
          name,
          arguments:
            name === "opensteer_task_wait"
              ? { taskId: f.thread.id }
              : { requestId: createId("request"), waitMs: 1_000 },
        });
        await vi.waitFor(() => expect(gates).toHaveLength(1));
        stub.state.standing = standing;
        gates.shift()!();
        return answered;
      };
      try {
        for (const standing of [live(1), live(2)])
          expect(JSON.stringify(await answer(standing))).toContain(found);
        for (const [standing, message] of [
          [
            { ...live(2), connectionState: "ended", cleanupReason: "revoked" },
            "The person disconnected this agent.",
          ],
          [
            {
              ...live(2),
              grant: { scope: "selected", tasks: true, resources: [] },
              cleanupMinimumGrantRevision: 2,
              cleanupMaximumMode: caller.accessMode,
            },
            "The person changed this agent's access.",
          ],
        ] as const) {
          const result = await answer(standing);
          expect(JSON.stringify(result)).not.toContain(found);
          expect(result.structuredContent).toMatchObject({
            error: { code: "access_changed", message },
          });
        }
      } finally {
        for (const resolve of gates) resolve();
        await client.close();
        await f.service.close();
      }
    });
  it("counts in-flight detached servers and frees revoked sessions", async () => {
    const stub = standingDatabase();
    const f = await httpFixture(stub.database);
    stub.state.standing = liveStanding(f.callers.get("connection")!.accessMode, 1);
    const finish = new Set<() => void>();
    f.handlers.opensteer_task_wait = async () =>
      new Promise((resolve) => {
        finish.add(() => resolve({ status: "timed_out", messages: [] }));
      });
    const send = () =>
      fetch(f.url, {
        method: "POST",
        headers: {
          authorization: "Bearer connection",
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
          "mcp-session-id": "detached",
          "mcp-protocol-version": "2025-11-25",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "opensteer_task_wait", arguments: { taskId: f.thread.id } },
        }),
      });
    const pending = Array.from({ length: 32 }, () => send());
    try {
      await vi.waitFor(() => expect(finish.size).toBe(32), { timeout: 2000 });
      expect((await send()).status).toBe(503);
      // Internal runs keep reserved capacity even while a connection saturates its in-flight limit.
      const runClient = await connect(f.url, "run");
      await runClient.close();
      // Revoked by the Home on a reused refresh token: its row ends, its credential no longer
      // authenticates, and the person's apps are told the connections changed (`onRevoked`).
      const caller = f.callers.get("connection")!;
      f.callers.delete("connection");
      stub.state.standing = {
        ...stub.state.standing,
        connectionState: "ended",
        cleanupReason: "revoked",
        revokedCause: "token-reuse",
      };
      const ended = Promise.all(pending);
      f.emit("host.connections-changed");
      // Each call the revocation ended is answered with a refusal it can read, never cut.
      for (const response of await ended) {
        expect(response.status).toBe(200);
        const body = (await response.json()) as { result?: { isError?: boolean } };
        expect(body.result?.isError).toBe(true);
        expect(JSON.stringify(body.result)).toContain("This connected agent's access ended.");
      }
      f.callers.set("connection", caller);
      stub.state.standing = liveStanding(caller.accessMode, 1);
      for (const resolve of finish) resolve();
      const client = await connect(f.url, "connection");
      await client.close();
    } finally {
      for (const resolve of finish) resolve();
      await f.service.close();
    }
  });
  it.each(["run", "connection"])(
    "preserves safe Request details for %s without exposing payloads or answers",
    async (token) => {
      const f = fixture();
      const request = {
        id: createId("request"),
        kind: "browser.password-sign-in",
        status: "pending",
        createdAt: new Date().toISOString(),
        originatingThreadId: f.thread.id,

        presentation: { kind: "confirm", title: "Sign in to Example" },
        payload: {
          kind: "browser.password-sign-in",
          reason: "Check the account",
          loginSecret: "private-payload",
        },
        response: { password: "private-answer" },
      };
      const window = {
        hasMore: false,
        nextBefore: null,
        totalItems: 2,
        itemCount: 2,
        byteCount: 0,
      };
      const page = {
        requests: [
          request,
          {
            ...request,
            id: createId("request"),
            kind: "harness.input",
            payload: { kind: "harness.input" },
          },
        ],
        window,
      };
      const product = new ProductToolHandlers({
        deploymentId: createId("deployment"),
        store: {
          requests: {
            agentPage: async () => page,
            visiblePage: async () => page,
            withdraw: async () => ({ request: { ...request, status: "withdrawn" }, events: [] }),
          },
        },
        onWorkspaceEvent: vi.fn(),
      } as unknown as ConstructorParameters<typeof ProductToolHandlers>[0]);
      f.handlers.opensteer_request_list = (call) =>
        product.opensteer_request_answer({ ...call, input: { ...call.input, action: "list" } });
      f.handlers.opensteer_request_withdraw = (call) => product.opensteer_request_withdraw(call);
      try {
        if (token === "connection") {
          const args = { operationKey: "list" };
          const removed = await f.service.callToolResult(token, "opensteer_request_list", {}, args);
          const absent = await f.service.callToolResult(token, "unknown", {}, args);
          expect(JSON.stringify(removed)).toBe(JSON.stringify(absent));
          expect(removed).toMatchObject({
            isError: true,
            structuredContent: { error: { code: "not_found" } },
          });
          return;
        }
        const result = await f.service.callTool(
          token,
          "opensteer_request_list",
          {},
          { operationKey: "list" },
        );
        expect(result).toMatchObject({
          requests: [
            { id: request.id, title: "Sign in to Example", reason: "Check the account" },
            { kind: "harness.input", reason: null },
          ],
          window: {
            hasMore: false,
            nextCursor: null,
            totalItems: 2,
            itemCount: 2,
            byteCount: Buffer.byteLength(
              JSON.stringify((result as { requests: unknown[] }).requests),
              "utf8",
            ),
          },
        });
        expect(JSON.stringify(result)).not.toMatch(
          /private-payload|private-answer|presentation|payload|response/,
        );
        {
          const withdrawn = await f.service.callTool(
            token,
            "opensteer_request_withdraw",
            { requestId: request.id },
            { operationKey: "withdraw" },
          );
          expect(withdrawn).toMatchObject({
            request: {
              title: "Sign in to Example",
              reason: "Check the account",
              status: "withdrawn",
            },
          });
          expect(JSON.stringify(withdrawn)).not.toMatch(
            /private-payload|private-answer|payload|response/,
          );
        }
      } finally {
        await f.service.close();
      }
    },
  );
  it("resolves a caller once per HTTP request before invoking the tool", async () => {
    const f = await httpFixture();
    try {
      f.options.callers.authenticate.mockClear();
      const response = await fetch(f.url, {
        method: "POST",
        headers: {
          authorization: "Bearer run",
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
          "mcp-session-id": "single-request",
          "mcp-protocol-version": "2025-11-25",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "send_to_person", arguments: { message: "one authority" } },
        }),
      });
      expect(response.status).toBe(200);
      expect((await response.json()).result.isError).not.toBe(true);
      expect(f.options.callers.authenticate).toHaveBeenCalledOnce();
    } finally {
      await f.service.close();
    }
  });
  it("omits personal owner tools even for a full-access connection", async () => {
    const f = await httpFixture();
    f.options.callers.authenticate.mockImplementation(async (token) => {
      const caller = f.callers.get(token);
      if (!caller) throw new Error("Unknown caller");
      return { ...caller, accessMode: "full-access" };
    });
    const client = await connect(f.url, "connection");
    try {
      const names = (await client.listTools()).tools.map((t) => t.name);
      expect(names).not.toContain("opensteer_defaults_update");
      expect(names).not.toContain("computer_list");
      expect(names).not.toContain("opensteer_request_list");
      expect(names).toContain("discover");
    } finally {
      await client.close();
      await f.service.close();
    }
  });
  it("passes the authenticated request origin to browser_connect", async () => {
    const f = await httpFixture();
    const handler = vi.fn(async () => ({
      status: "completed",
      operationId: createId("agentOperation"),
    }));
    f.handlers.browser_connect = handler;
    const client = await connect(f.url, "connection");
    try {
      await client.callTool({ name: "browser_connect", arguments: { reason: "Read the page" } });
      expect(handler).toHaveBeenCalledWith(
        expect.objectContaining({
          caller: expect.objectContaining({ requestOrigin: f.url.origin }),
        }),
      );
    } finally {
      await client.close();
      await f.service.close();
    }
  });

  it.each([
    ["connection", "browser_use", "completed"],
    ["connection", "computer_use", "completed"],
    ["connection", "computer_use", "pending"],
    ["run", "computer_use", "completed"],
  ] as const)("delivers a text receipt for %s %s (%s)", async (caller, tool, status) => {
    const f = await httpFixture();
    const receipt = {
      status,
      operationId: createId("agentOperation"),
      ...(status === "pending"
        ? { next: "After approval, use the same arguments.\nInclude operationId." }
        : {}),
    };
    const body = { type: "text" as const, text: "Original script output" };
    f.handlers[tool] = async () => ({
      content: [body],
      structuredContent: { ...receipt, other: "structured only" },
    });
    const client = await connect(f.url, caller);
    try {
      const result = await client.callTool({
        name: tool,
        arguments: {
          code: "print(1)",
          ...(tool === "computer_use" && caller === "connection"
            ? { computerId: createId("device") }
            : {}),
        },
      });
      const delivered = receipt.next
        ? {
            ...receipt,
            next: "Tell the person Opensteer is waiting for their OK in Opensteer. " + receipt.next,
          }
        : receipt;
      expect(result.structuredContent).toEqual({ ...delivered, other: "structured only" });
      expect(result.content).toEqual(
        caller === "connection"
          ? [body, { type: "text", text: `Receipt: ${JSON.stringify(delivered)}` }]
          : [body],
      );
    } finally {
      await client.close();
      await f.service.close();
    }
  });

  it("refuses every unoffered connection name before dispatch and replay can parse it", async () => {
    const f = fixture();
    const caller = f.callers.get("connection")!;
    if (caller.kind !== "connection") throw new Error("Expected a connection");
    const limited = {
      ...caller,
      grant: { scope: "selected", tasks: true, resources: [] },
    } as const;
    const args = { invalid: ["malformed"], operationId: createId("agentOperation") };
    const absent = await f.service.callToolResult("connection", "unknown", args, {
      operationKey: "test",
      caller: limited,
    });
    for (const name of ["computer_apps", "send_to_person", "browser_use", "saved_login_request"]) {
      const actual = await f.service.callToolResult("connection", name, args, {
        operationKey: "test",
        caller: limited,
      });
      expect(JSON.stringify(actual)).toBe(JSON.stringify(absent));
      await expect(f.service.authorizeReplay(limited, name, args)).rejects.toMatchObject({
        code: "not_found",
        message: "Unknown Opensteer tool",
      });
    }
    expect(f.handlers.computer_apps).not.toHaveBeenCalled();
    expect(f.personMessage).not.toHaveBeenCalled();
    await f.service.close();
  });

  it("names the input it expected as this caller's own tool list gives it", async () => {
    const f = fixture();
    const next = async (bearer: string, name: string, args: object, caller?: AgentCaller) => {
      const result = await f.service.callToolResult(bearer, name, args, {
        operationKey: createId("agentOperation"),
        ...(caller ? { caller } : {}),
      });
      expect(result).toMatchObject({ isError: true });
      return (result.structuredContent as { error: { next: string | null } }).error.next;
    };
    expect(await next("run", "tab_close", { id: "one" })).toMatch(/^Expected \{ tabId: string/u);
    expect(await next("run", "tab_open", { address: "https://example.com" })).toMatch(
      /^Expected \{ url\?: string, profileId\?: string/u,
    );
    // Nothing when only the address was wrong, which no shape can say.
    const page = { url: "nonsense", profileId: createId("browserProfile") };
    expect(await next("run", "tab_open", page)).toBeNull();
    // A program is offered this tool without places, and is not told of them.
    const delegate = await next("program", "opensteer_task_delegate", {});
    expect(delegate).toMatch(/^Expected \{.*message: string/u);
    expect(delegate).not.toContain("places");
    // Nothing is said of a tool the caller is not offered, nor to work under a connection's grant.
    expect(await next("program", "saved_login_request", {})).toBeNull();
    expect(await next("connection", "opensteer_task_queue", { wrong: true })).toBeNull();
    const connection = f.callers.get("connection")!;
    if (connection.kind !== "connection") throw new Error("Expected a connection");
    const grant = { scope: "selected", tasks: true, resources: [] } as const;
    const lent = {
      ...f.callers.get("run")!,
      agentConnection: { ...connection.agentConnection!, grant },
    } as AgentCaller;
    expect(await next("run", "opensteer_state", { area: "nonsense" }, lent)).toBeNull();
    await f.service.close();
  });

  it("names what replaced a tool 0.1.808 had only when offered, and never leaks to narrow callers (kept for 0.1.808)", async () => {
    // What a saved automation script, a skill or a connected agent written against 0.1.808 calls.
    const f = fixture();
    const wholeHomeRun: RunCaller = {
      ...(f.callers.get("run") as RunCaller),
      accessMode: "full-access",
    };
    const narrowGrant = { scope: "selected", tasks: true, resources: [] } as const;
    const narrowConnectionId = createId("agentConnection");
    const narrowConnection: AgentCaller = {
      kind: "connection",
      grant: narrowGrant,
      grantRevision: 1,
      key: `connection:${narrowConnectionId}`,
      connectionId: narrowConnectionId,
      userId: wholeHomeRun.userId,
      accessMode: "full-access",
      agentConnection: {
        agentConnectionId: narrowConnectionId,
        grant: narrowGrant,
        grantRevision: 1,
        consentVersion: 2,
        accessMode: "full-access",
        bridgeSenders: null,
      },
    };
    const narrowLineageRun: RunCaller = {
      ...wholeHomeRun,
      key: `run:${createId("run")}`,
      agentConnection: {
        agentConnectionId: narrowConnectionId,
        grant: narrowGrant,
        grantRevision: 1,
        consentVersion: 2,
        accessMode: "full-access",
        bridgeSenders: null,
      },
    };
    const retiredTools = Object.keys(retiredToolNames);
    const retiredCommands = Object.keys(retiredCommandNames);

    // Whole-Home caller in full-access: offered every replacement tool, so every retired tool name
    // answers invalid_input naming its replacement; every retired command type reads as unknown.
    const wholeHomeUnknown = await f.service.callToolResult(
      "run",
      "never_existed",
      {},
      {
        operationKey: "retired-whole-unknown",
        caller: wholeHomeRun,
      },
    );
    expect(wholeHomeUnknown).toMatchObject({ structuredContent: { error: { code: "not_found" } } });
    for (const name of retiredTools) {
      const answered = await f.service.callToolResult(
        "run",
        name,
        {},
        { operationKey: `retired-whole-${name}`, caller: wholeHomeRun },
      );
      expect(answered, `wholeHome ${name}`).toMatchObject({
        isError: true,
        structuredContent: {
          error: { code: "invalid_input", message: retiredTool(name)!.message },
        },
      });
    }
    for (const name of [...retiredCommands, "app_open"]) {
      const answered = await f.service.callToolResult(
        "run",
        name,
        {},
        { operationKey: `retired-whole-${name}`, caller: wholeHomeRun },
      );
      expect(JSON.stringify(answered), `wholeHome ${name}`).toBe(JSON.stringify(wholeHomeUnknown));
    }

    // Whole-Home caller in auto mode: offered opensteer_plugin_start but NOT opensteer_plugin_remove
    // (settings), so app_start names its replacement while app_delete reads as unknown.
    const autoUnknown = await f.service.callToolResult(
      "run",
      "never_existed",
      {},
      {
        operationKey: "retired-auto-unknown",
      },
    );
    expect(
      await f.service.callToolResult(
        "run",
        "app_start",
        {},
        { operationKey: "retired-auto-start" },
      ),
    ).toMatchObject({
      isError: true,
      structuredContent: {
        error: { code: "invalid_input", message: retiredTool("app_start")!.message },
      },
    });
    expect(
      JSON.stringify(
        await f.service.callToolResult(
          "run",
          "app_delete",
          {},
          { operationKey: "retired-auto-del" },
        ),
      ),
    ).toBe(JSON.stringify(autoUnknown));

    // Narrowly granted connection, Run in that connection's lineage, and everything-grant
    // connection (not offered opensteer_plugin_*): every retired tool name and retired command type
    // equals, byte for byte, the answer for a name that never existed.
    for (const [label, caller] of [
      ["narrowConnection", narrowConnection],
      ["narrowLineageRun", narrowLineageRun],
      ["everythingConnection", f.callers.get("connection")!],
    ] as const) {
      const unknown = await f.service.callToolResult(
        "connection",
        "never_existed",
        {},
        { operationKey: `retired-${label}-unknown`, caller },
      );
      expect(unknown, label).toMatchObject({ structuredContent: { error: { code: "not_found" } } });
      for (const name of [...retiredTools, ...retiredCommands, "app_open"]) {
        const answered = await f.service.callToolResult(
          "connection",
          name,
          {},
          { operationKey: `retired-${label}-${name}`, caller },
        );
        expect(JSON.stringify(answered), `${label} ${name}`).toBe(JSON.stringify(unknown));
      }
    }

    expect(retiredTool("app_start")?.message).toBe(
      "app_start is now opensteer_plugin_start. An app is now a plugin, and its ID is the same: pass it as pluginId.",
    );
    expect(() => f.service.validateToolInput("app_stop", {})).toThrow("Unknown Opensteer tool");
    await f.service.close();
  });

  it("reads discover as a name that never existed for a Run or program", async () => {
    const f = fixture();
    const discover = vi.fn(async () => {
      throw new Error("Unexpected discover");
    });
    (f.handlers as Record<string, unknown>).discover = discover;
    // Arguments discover would refuse: an answer that parsed them would differ from unknown's.
    const args = { id: 42, unexpected: true };
    for (const token of ["run", "program"]) {
      const options = { operationKey: `discover-${token}` };
      const absent = await f.service.callToolResult(token, "unknown", args, options);
      const named = await f.service.callToolResult(token, "discover", args, options);
      expect(JSON.stringify(named)).toBe(JSON.stringify(absent));
      expect(named).toMatchObject({
        isError: true,
        structuredContent: { error: { code: "not_found", message: "Unknown Opensteer tool" } },
      });
      await expect(f.service.callTool(token, "discover", args, options)).rejects.toMatchObject({
        code: "not_found",
        message: "Unknown Opensteer tool",
      });
      await expect(
        f.service.authorizeReplay(f.callers.get(token)!, "discover", args),
      ).rejects.toMatchObject({ code: "not_found", message: "Unknown Opensteer tool" });
      await expect(
        f.service.assertToolOffered(f.callers.get(token)!, "discover"),
      ).rejects.toMatchObject({ code: "not_found", message: "Unknown Opensteer tool" });
    }
    expect(() => f.service.validateToolInput("discover", { id: 42 })).toThrow(
      "Unknown Opensteer tool",
    );
    expect(discover).not.toHaveBeenCalled();
    await f.service.close();
  });

  it("never gives a connection a task's count of pending Requests, from create, read or wait", async () => {
    const f = fixture();
    const task = (pendingRequests: number) => ({
      assignmentId: null,
      threadId: f.thread.id,
      runId: null,
      runStatus: null,
      status: "open",
      title: "Task",
      objective: null,
      result: null,
      pendingRequests,
      parentThreadId: null,
      createdAt: new Date(0).toISOString(),
      finishedAt: null,
    });
    const created = {
      ...task(3),
      wait: { status: "running", items: [], hasMore: false, task: task(2) },
    };
    (f.handlers as Record<string, unknown>).opensteer_task_create = vi.fn(async () => created);
    const create = (token: string) =>
      f.service.callToolResult(
        token,
        "opensteer_task_create",
        { message: "Work", mode: "wait", operationKey: "same-create" },
        { operationKey: `create-${token}` },
      );
    for (const attempt of ["first", "repeat"]) {
      const connected = await create("connection");
      expect(connected.isError, `${attempt}: ${JSON.stringify(connected.content)}`).not.toBe(true);
      expect(JSON.stringify(connected)).not.toContain("pendingRequests");
    }
    // The person's own agents keep the count.
    const own = await create("run");
    expect(own.isError, JSON.stringify(own.content)).not.toBe(true);
    expect(own.structuredContent).toMatchObject({
      pendingRequests: 3,
      wait: { task: { pendingRequests: 2 } },
    });
    await f.service.close();
  });

  it("projects only the id and kind of a pending Request during connection task wait", async () => {
    const f = fixture();
    const id = createId("request");
    f.handlers.opensteer_task_wait = async () => ({
      status: "running",
      items: [],
      hasMore: false,
      pendingRequest: {
        id,
        kind: "person.question",
        title: "Private title",
        reason: "Private reason",
        window: "Private window",
        payload: { secret: "Do not leak" },
      },
    });
    const result = await f.service.callToolResult(
      "connection",
      "opensteer_task_wait",
      { taskId: f.thread.id },
      { operationKey: "visible-request" },
    );
    expect(result.structuredContent).toEqual({
      status: "running",
      items: [],
      hasMore: false,
      pendingRequest: { id, kind: "person.question" },
    });
    expect(JSON.stringify(result)).not.toMatch(/Private|Do not leak|secret/u);
    await f.service.close();
  });

  it("does not look up or replay a removed computer_apps receipt", async () => {
    const f = fixture();
    const computerId = createId("device");
    const operationId = createId("agentOperation");
    const argumentDigest = operationArgumentDigest("computer_apps", {
      computerId,
      query: "",
      limit: 20,
    });
    const query = {
      innerJoin: vi.fn().mockReturnThis(),
      selectAll: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      executeTakeFirst: vi.fn(async () => ({
        id: operationId,
        argumentDigest,
        state: "completed",
        resultSummary: { count: 3 },
      })),
    };
    const service = new OpensteerMcpService({
      ...f.options,
      store: { ...f.options.store, database: standingThen(f, query) },
    });
    try {
      const args = { computerId, operationId };
      const absent = await service.callToolResult("connection", "unknown", args, {
        operationKey: "new",
      });
      const removed = await service.callToolResult("connection", "computer_apps", args, {
        operationKey: "new",
      });
      expect(JSON.stringify(removed)).toBe(JSON.stringify(absent));
      expect(removed).toMatchObject({
        isError: true,
        structuredContent: { error: { code: "not_found" } },
      });
      expect(query.where).not.toHaveBeenCalled();
      expect(f.handlers.computer_apps).not.toHaveBeenCalled();
      for (const caller of ["run", "program"])
        await expect(
          service.callTool(caller, "computer_apps", args, { operationKey: "new" }),
        ).rejects.toMatchObject({ issues: [expect.objectContaining({ keys: ["operationId"] })] });
      expect(query.executeTakeFirst).not.toHaveBeenCalled();
    } finally {
      await service.close();
      await f.service.close();
    }
  });

  it("keeps the plugin execution ID when waiting or replaying plugin_resume", async () => {
    const f = fixture();
    const tool = "plugin_resume";
    const args = { executionId: "pending-provider" };
    const operationId = createId("agentOperation");
    const pending = { ...args, status: "pending" as const, next: "Call plugin_resume." };
    const held = vi.fn();
    f.handlers.plugin_resume = async (call) => {
      held(call.hold !== false);
      return pending;
    };
    const query = {
      innerJoin: vi.fn().mockReturnThis(),
      selectAll: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      executeTakeFirst: vi.fn(async () => ({
        id: operationId,
        argumentDigest: operationArgumentDigest(tool, args),
        state: "completed",
        // A row's target as the Home records it; one the whole connection reaches.
        target: { grant: { kind: "device" }, name: "this resource", device: null },
      })),
    };
    const replay = new OpensteerMcpService({
      ...f.options,
      store: { ...f.options.store, database: standingThen(f, query) },
      pluginExecutions: { hold: vi.fn(), replayOperation: vi.fn(async () => pending) },
    });
    try {
      const identity = { operationKey: "plugin-wait" };
      const live = await f.service.callToolResult("connection", tool, args, identity);
      const saved = await replay.callToolResult(
        "connection",
        tool,
        { ...args, operationId },
        identity,
      );
      expect(held).toHaveBeenCalledWith(true);
      expect(live.structuredContent).toEqual(pending);
      expect(saved.structuredContent).toEqual(pending);
    } finally {
      await replay.close();
      await f.service.close();
    }
  });

  it("keeps safe image metadata and sends each image once", async () => {
    const f = await httpFixture();
    const image = {
      type: "image" as const,
      data: "aW1hZ2U=",
      mimeType: "image/png",
      _meta: { "codex/imageDetail": "original" as const },
    };
    f.handlers.computer_use = async () => ({
      content: [{ ...image, _meta: { ...image._meta, surpriseSecret: "hidden" } }],
    });
    const client = await connect(f.url, "run");
    try {
      const result = await client.callTool(
        { name: "computer_use", arguments: { code: "observe" } },
        undefined,
        { timeout: 5000 },
      );
      expect(result.content).toEqual([image]);
      expect(JSON.stringify(result)).not.toContain("surpriseSecret");
      // A screenshot is large; a structured copy would send it to the model twice.
      expect(result.structuredContent).toBeUndefined();
    } finally {
      await client.close();
      await f.service.close();
    }
  });
  it("lists unlocked script tools and refuses excluded Run-only tools even if named directly (T5 / Y9)", async () => {
    const f = await httpFixture();
    const client = await connect(f.url, "program");
    try {
      const names = (await client.listTools(undefined, { timeout: 5000 })).tools.map((t) => t.name);
      expect(names).toContain("opensteer_task_delegate");
      expect(names).toContain("computer_apps");
      expect(names).toContain("computer_use");
      expect(names).toContain("send_to_person");
      expect(names).toContain("opensteer_task_wait");
      expect(client.getInstructions()).toBeUndefined();
      expect(names).not.toContain("show_to_person");
      expect(names).not.toContain("saved_login_request");
      expect(names).not.toContain("card_request");
      expect(names).not.toContain("chrome_cookies_request");
      expect(names).not.toContain("opensteer_subagent_stop");
      Object.assign(f.handlers, { saved_login_request: vi.fn() });
      await expect(
        f.service.callTool(
          "program",
          "saved_login_request",
          { reason: "Sign in", site: "example.com" },
          { operationKey: "p" },
        ),
      ).rejects.toThrow("unavailable to this caller");
    } finally {
      await client.close();
      await f.service.close();
    }
  });
  it("gives a model the whole refusal in both halves of the result", async () => {
    const f = await httpFixture();
    vi.mocked(f.handlers.opensteer_task_send).mockRejectedValueOnce(
      new OpensteerError({
        code: "conflict",
        message: "That task is busy.",
        next: "Queue it with opensteer_task_send.",
        reason: "thread-busy",
      }),
    );
    const client = await connect(f.url, "run");
    try {
      const error = {
        code: "conflict",
        message: "That task is busy.",
        next: "Queue it with opensteer_task_send.",
      };
      const text = JSON.stringify({ error });
      await expect(
        client.callTool({
          name: "opensteer_task_send",
          arguments: { delivery: "queue", message: "Hello", taskId: f.thread.id },
        }),
      ).resolves.toMatchObject({
        isError: true,
        content: [{ type: "text", text }],
        structuredContent: {
          error,
        },
      });
      expect(f.options.onToolError).not.toHaveBeenCalled();
    } finally {
      await client.close();
      await f.service.close();
    }
  });
  it.each([
    ["opensteer_request_list", {}, null],
    [
      "opensteer_request_answer",
      {
        requestId: "req_11111111-1111-4111-8111-111111111111",
        expectedRevision: "seen",
        response: { kind: "form", answers: { answer: ["42"] } },
      },
      "The change may have taken effect. Check the current state before retrying.",
    ],
    [
      "opensteer_task_send",
      { delivery: "queue", message: "Hello" },
      "The change may have taken effect. Check the current state before retrying.",
    ],
  ] as const)(
    "keeps an unexpected failure out of %s's result and logs it",
    async (name, args, advice) => {
      const f = await httpFixture();
      const failure = new Error('relation "credentials" does not exist');
      Object.assign(f.handlers, {
        [name]: async () => {
          throw failure;
        },
      });
      const client = await connect(f.url, "run");
      try {
        const result = await client.callTool({
          name,
          arguments: name === "opensteer_task_send" ? { ...args, taskId: f.thread.id } : args,
        });
        expect(result).toMatchObject({
          isError: true,
          structuredContent: {
            error: {
              code: "internal_error",
              message: "Opensteer hit an internal error.",
              next: advice,
            },
          },
        });
        const text = (result.content as [{ text: string }])[0].text;
        if (advice) expect(text).toContain(advice);
        expect(JSON.stringify(result)).not.toContain("credentials");
        expect(f.options.onToolError).toHaveBeenCalledWith(failure, name);
      } finally {
        await client.close();
        await f.service.close();
      }
    },
  );
  it("orients only connections on initialize and omits Run-only tools", async () => {
    const f = await httpFixture();
    const client = await connect(f.url, "connection");
    try {
      expect(client.getInstructions()).toBe(connectionInstructions);
      const names = (await client.listTools(undefined, { timeout: 5000 })).tools.map((t) => t.name);
      expect(names).toContain("opensteer_task_create");
      expect(names).toContain("opensteer_task_wait");
      expect(names).toContain("discover");
      expect(names).not.toContain("browser_profile_list");
      expect(names).not.toContain("browser_profile_remove");
      // A connected agent drives what it was granted itself, through its session.
      expect(names).toContain("computer_use");
      expect(names).toEqual(
        expect.arrayContaining(["saved_login_request", "card_request", "ask_person"]),
      );
      expect(names).not.toContain("chrome_cookies_request");
      expect(names).not.toContain("send_to_person");
    } finally {
      await client.close();
      await f.service.close();
    }
  });
  it("strips unnamed output fields and leaves domain retry identity intact", async () => {
    const f = fixture();
    const input = { message: "sent once" };
    expect(
      await f.service.callTool("run", "send_to_person", input, { operationKey: "rpc-1" }),
    ).not.toHaveProperty("unnamedSecret");
    await f.service.callTool("run", "send_to_person", input, { operationKey: "rpc-2" });
    expect(f.personMessage).toHaveBeenCalledTimes(2);
    expect(f.personMessage.mock.calls.map(([call]) => call.operationKey)).toEqual([
      "rpc-1",
      "rpc-2",
    ]);
  });
  it("rechecks live authority on a new call", async () => {
    const f = fixture();
    const input = { message: "once" };
    await f.service.callTool("run", "send_to_person", input, { operationKey: "1" });
    f.callers.delete("run");
    await expect(
      f.service.callTool("run", "send_to_person", input, { operationKey: "2" }),
    ).rejects.toThrow("expired");
    expect(f.personMessage).toHaveBeenCalledTimes(1);
  });
  it("refuses a task outside the owner-filtered store before its handler", async () => {
    const f = fixture();
    await expect(
      f.service.callTool(
        "run",
        "opensteer_task_send",
        { taskId: createId("thread"), message: "hello", delivery: "queue" },
        { operationKey: "owner" },
      ),
    ).rejects.toThrow("unavailable");
    expect(f.handlers.opensteer_task_send).not.toHaveBeenCalled();
  });
  it("refuses a stronger target task before its handler", async () => {
    const f = fixture();
    const target = { ...f.thread, id: createId("thread"), accessMode: "full-access" as const };
    f.targets.set(target.id, target);
    await expect(
      f.service.callTool(
        "run",
        "opensteer_task_send",
        { taskId: target.id, message: "hello", delivery: "report" },
        { operationKey: "mode" },
      ),
    ).rejects.toThrow("stronger access mode");
    expect(f.handlers.opensteer_task_send).not.toHaveBeenCalled();
  });
  it("requires full-access for settings", async () => {
    const f = fixture();
    await expect(
      f.service.callTool(
        "run",
        "opensteer_plugin_install",
        { source: { kind: "catalog", catalogId: "plugin" } },
        { operationKey: "settings" },
      ),
    ).rejects.toThrow("requires full-access");
    expect(f.handlers.opensteer_plugin_install).not.toHaveBeenCalled();
  });
  it("checks input before running a handler", async () => {
    const f = fixture();
    await expect(
      f.service.callTool(
        "run",
        "send_to_person",
        { message: "hi", attribution: "spoofed" },
        { operationKey: "invalid" },
      ),
    ).rejects.toThrow();
    expect(f.personMessage).not.toHaveBeenCalled();
  });
  it("reports a result outside its contract as the Host's failure, not the arguments'", async () => {
    const f = await httpFixture();
    f.handlers.computer_apps = async () => ({ total: "many" }) as never;
    const client = await connect(f.url, "run");
    try {
      const result = await client.callTool(
        { name: "computer_apps", arguments: { computerId: createId("device"), query: "notes" } },
        undefined,
        { timeout: 5000 },
      );
      expect(result).toMatchObject({ isError: true });
      const text = (result.content as [{ text: string }])[0].text;
      expect(JSON.parse(text)).toEqual({
        error: {
          code: "internal_error",
          message: "Opensteer hit an internal error.",
          next: null,
        },
      });
      expect(text).not.toContain("invalid_arguments");
      // Where the result broke the contract goes to the log, never what it held.
      const [logged] = vi.mocked(f.options.onToolError).mock.calls[0]!;
      expect(String(logged)).toContain("total");
      expect(String(logged)).not.toContain("many");
    } finally {
      await client.close();
      await f.service.close();
    }
  });
  it("serves a forgotten session with the current request's live token", async () => {
    const f = await httpFixture();
    const client = await connect(f.url, "run");
    try {
      await f.service.close();
      const result = await client.callTool({
        name: "send_to_person",
        arguments: { message: "after restart" },
      });
      expect(result.isError).not.toBe(true);
      expect(f.personMessage).toHaveBeenCalledTimes(1);
    } finally {
      await client.close();
      await f.service.close();
    }
  });
  it("refuses browser Origin on Run routes while allowing any Host, and validates Host and Origin for connections", async () => {
    const f = fixture();
    const caller = f.callers.get("connection")!;
    for (const [headers, connectionOrigin, status] of [
      [{ host: "evil.test" }, undefined, 401],
      [{ host: "connect-xyz.opensteerconnect.com" }, undefined, 401],
      [{ host: "127.0.0.1", origin: "https://evil.test" }, undefined, 403],
      [{ host: "127.0.0.1", origin: "http://127.0.0.1" }, undefined, 403],
      [{ host: "127.0.0.1", origin: "" }, undefined, 403],
      [{ host: "127.0.0.1", origin: "null" }, undefined, 403],
      [{ host: "evil.test" }, "http://127.0.0.1", 403],
      [{ host: "127.0.0.1", origin: "https://evil.test" }, "http://127.0.0.1", 403],
      [{ host: "127.0.0.1", origin: "" }, "http://127.0.0.1", 403],
      [{ host: "127.0.0.1", origin: "http://127.0.0.1" }, "http://127.0.0.1", 400],
      [{ host: "127.0.0.1" }, "http://127.0.0.1", 400],
    ] as const) {
      const token = connectionOrigin ? "connection" : "expired";
      const response = { once: vi.fn(), statusCode: 0, setHeader: vi.fn(), end: vi.fn() };
      await f.service.handle(
        {
          headers,
          method: "POST",
          ...(connectionOrigin ? { auth: { token, extra: { caller, connectionOrigin } } } : {}),
        } as never,
        response as never,
        {},
        token,
      );
      expect(response.statusCode).toBe(status);
    }
    await f.service.close();
  });
  it("uses the caller already authenticated by the resource route", async () => {
    const f = fixture();
    const caller = f.callers.get("connection")!;
    const response = { once: vi.fn(), statusCode: 0, setHeader: vi.fn(), end: vi.fn() };
    await f.service.handle(
      {
        headers: { host: "127.0.0.1" },
        method: "POST",
        auth: { token: "connection", extra: { caller, connectionOrigin: "http://127.0.0.1" } },
      } as never,
      response as never,
      {},
      "connection",
    );
    expect(response.statusCode).toBe(400);
    expect(f.options.callers.authenticate).not.toHaveBeenCalled();
    await f.service.close();
  });
  it("rejects connected-agent bearers without a matching caller and origin from the route", async () => {
    const f = fixture();
    const token = `${connectionCredentialPrefix}${"a".repeat(43)}`;
    const caller = f.callers.get("connection")!;
    f.callers.set(token, caller);
    const connectionOrigin = "https://connect.example";
    try {
      for (const auth of [
        undefined,
        { token, extra: { connectionOrigin } },
        { token, extra: { caller } },
        { token: "other-token", extra: { caller, connectionOrigin } },
      ]) {
        const response = { once: vi.fn(), statusCode: 0, setHeader: vi.fn(), end: vi.fn() };
        await f.service.handle(
          { headers: { host: "connect.example" }, method: "POST", auth } as never,
          response as never,
          {},
          token,
        );
        expect(response.statusCode).toBe(403);
      }
      expect(f.options.callers.authenticate).not.toHaveBeenCalled();

      const response = { once: vi.fn(), statusCode: 0, setHeader: vi.fn(), end: vi.fn() };
      await f.service.handle(
        { headers: { host: "connect.example" }, method: "POST" } as never,
        response as never,
        {},
        "connection",
      );
      expect(f.options.callers.authenticate).toHaveBeenCalledWith("connection");
      expect(response.statusCode).toBe(403);
    } finally {
      await f.service.close();
    }
  });

  it("checks the local or remote resource on every matched MCP route spelling", async () => {
    const f = fixture();
    const app = Fastify({
      routerOptions: { ignoreDuplicateSlashes: true, ignoreTrailingSlash: true },
    });
    const caller = f.callers.get("connection")!;
    const token = `${connectionCredentialPrefix}${"a".repeat(43)}`;
    f.callers.set(token, caller);
    const authenticate = vi.fn(async (_token: string, route: string) => {
      if (route !== "local") throw new Error("Credential is local only");
      return { ...caller, consentVersion: 2 };
    });
    try {
      registerConnectionRoutes(app, {
        canonicalOrigin: "http://connect.example",
        loopbackOriginAliases: true,
        oauth: {
          authenticator: { authenticate },
          attempts: { record: vi.fn() },
          close: vi.fn(),
        } as never,
      });
      for (const route of [mcpLegacyResourcePath, mcpResourcePath]) {
        app.post(route, async (request, reply) => {
          reply.hijack();
          await f.service.handle(request.raw, reply.raw, request.body, token);
        });
      }
      for (const url of ["/internal/v1/mcp/", "//internal/v1/mcp", "/mcp/", "//mcp"]) {
        const request = { method: "POST", url, payload: {} } as const;
        const authorization = `Bearer ${token}`;
        const refused = await app.inject({
          ...request,
          headers: { host: "connect.example", authorization },
        });
        expect(refused.statusCode, url).toBe(401);
        expect(authenticate).toHaveBeenLastCalledWith(token, "remote");
        const local = await app.inject({
          ...request,
          headers: { host: "127.0.0.1", authorization },
        });
        expect(local.statusCode, url).toBe(400);
        expect(local.json()).toMatchObject({
          error: { message: "A valid MCP initialization request is required" },
        });
        expect(authenticate).toHaveBeenLastCalledWith(token, "local");
      }
      expect(f.options.callers.authenticate).not.toHaveBeenCalled();
    } finally {
      await app.close();
      await f.service.close();
    }
  });
});

describe("stateless connected-agent calls", () => {
  type Fixture = Awaited<ReturnType<typeof httpFixture>>;
  const post = (f: Fixture, token: string, sessionId: string | null, body: unknown) =>
    fetch(f.url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        ...(sessionId ? { "mcp-session-id": sessionId, "mcp-protocol-version": "2025-11-25" } : {}),
      },
      body: JSON.stringify(body),
    });
  const initialize = {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "capacity", version: "1" },
    },
  };
  const wait = (f: Fixture, id = 1) => ({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name: "opensteer_task_wait", arguments: { taskId: f.thread.id } },
  });
  /** Every opensteer_task_wait call held until released, counted as it reaches its handler. */
  const holdWaits = (f: Fixture) => {
    const finish = new Set<() => void>();
    let holding = true;
    f.handlers.opensteer_task_wait = async () =>
      new Promise((resolve) => {
        const answer = () => resolve({ status: "timed_out", messages: [] });
        if (holding) finish.add(answer);
        else answer();
      });
    return {
      finish,
      /** Answers every held call, and from now on answers each at once. */
      release: () => {
        holding = false;
        for (const resolve of finish) resolve();
      },
    };
  };
  /** Another connected agent of the same owner, under its own connection and token. */
  const addConnection = (f: Fixture, name: string, changes: Partial<AgentCaller> = {}) => {
    const base = f.callers.get("connection") as Extract<AgentCaller, { kind: "connection" }>;
    const connectionId = createId("agentConnection");
    const merged = { ...base, ...changes } as typeof base;
    f.callers.set(`connection-${name}`, {
      ...merged,
      key: `connection:${connectionId}`,
      connectionId,
      agentConnection: { ...merged.agentConnection!, agentConnectionId: connectionId },
    } as AgentCaller);
    return `connection-${name}`;
  };

  it("bounds each connection's in-flight calls, a forgotten session's call and an initialization included, and keeps the Runs' reserve", async () => {
    const f = await httpFixture();
    const held = holdWaits(f);
    const pending = Array.from({ length: 32 }, () => post(f, "connection", "a", wait(f)));
    try {
      await vi.waitFor(() => expect(held.finish.size).toBe(32), { timeout: 2000 });
      // A call on a session id this Host never held is a detached call, counted the same.
      expect((await post(f, "connection", "forgotten", wait(f))).status).toBe(503);
      expect((await post(f, "connection", null, initialize)).status).toBe(503);
      const run = await connect(f.url, "run");
      await run.close();
      held.release();
      for (const response of await Promise.all(pending)) expect(response.status).toBe(200);
      expect((await post(f, "connection", "forgotten", wait(f))).status).toBe(200);
    } finally {
      held.release();
      await f.service.close();
    }
  });

  it("counts an initialization once while it registers", async () => {
    const f = await httpFixture();
    const held = holdWaits(f);
    const authenticate = f.options.callers.authenticate;
    const original = authenticate.getMockImplementation()!;
    const registering = Promise.withResolvers<void>();
    let armed = 0;
    authenticate.mockImplementation(async (token: string) => {
      // The initialization's second read, after its session registered, waits here.
      if (armed > 0 && --armed === 0) await registering.promise;
      return original(token);
    });
    const pending = Array.from({ length: 30 }, () => post(f, "connection", "a", wait(f)));
    try {
      await vi.waitFor(() => expect(held.finish.size).toBe(30), { timeout: 2000 });
      armed = 2;
      const before = authenticate.mock.calls.length;
      const initializing = post(f, "connection", null, initialize);
      await vi.waitFor(() => expect(authenticate.mock.calls.length).toBe(before + 2));
      // 30 calls and one initialization hold 31 of the connection's 32: one more call fits.
      const last = post(f, "connection", "a", wait(f));
      await vi.waitFor(() => expect(held.finish.size).toBe(31), { timeout: 2000 });
      expect((await post(f, "connection", "a", wait(f))).status).toBe(503);
      registering.resolve();
      expect((await initializing).status).toBe(200);
      held.release();
      expect((await last).status).toBe(200);
      await Promise.all(pending);
    } finally {
      registering.resolve();
      held.release();
      await f.service.close();
    }
  });

  it("keeps the last shared slots for connections holding few, so others are not left at 503", async () => {
    const f = await httpFixture();
    const held = holdWaits(f);
    const busy = Array.from({ length: 6 }, (_, index) => addConnection(f, `busy${index}`));
    const pending: Promise<Response>[] = [];
    try {
      // One connection's calls at a time, each batch held before the next is sent.
      for (const [index, token] of busy.entries()) {
        for (let call = 0; call < 32; call++) pending.push(post(f, token, "a", wait(f)));
        await vi.waitFor(() => expect(held.finish.size).toBe(32 * (index + 1)), {
          timeout: 5000,
        });
      }
      // A seventh busy connection takes a few of the last shared slots, never all of them.
      const seventh = addConnection(f, "seventh");
      const seventhCalls = Array.from({ length: 4 }, () => post(f, seventh, "a", wait(f)));
      await vi.waitFor(() => expect(held.finish.size).toBe(196), { timeout: 2000 });
      expect((await post(f, seventh, "a", wait(f))).status).toBe(503);
      // Another connected agent arriving now is still served.
      const late = addConnection(f, "late");
      const lateCall = post(f, late, "a", wait(f));
      await vi.waitFor(() => expect(held.finish.size).toBe(197), { timeout: 2000 });
      const run = await connect(f.url, "run");
      await run.close();
      held.release();
      expect((await lateCall).status).toBe(200);
      await Promise.all([...pending, ...seventhCalls]);
    } finally {
      held.release();
      await f.service.close();
    }
  });

  /** Another Run of the same person, under its own token. */
  const addRun = (f: Fixture, name: string) => {
    const base = f.callers.get("run") as RunCaller;
    const runId = createId("run");
    f.callers.set(name, { ...base, key: `run:${runId}`, claims: { ...base.claims, runId } });
    return runId;
  };
  const openSession = async (f: Fixture, token: string) => {
    const response = await post(f, token, null, initialize);
    await response.text();
    return { status: response.status, id: response.headers.get("mcp-session-id")! };
  };
  const list = { jsonrpc: "2.0", id: 9, method: "tools/list" };

  it("gives the 300th Run its tools and takes nothing from the 299 still working", async () => {
    const f = await httpFixture();
    const keys: string[] = [];
    f.handlers.opensteer_task_wait = async (call) => {
      keys.push(call.operationKey);
      return { status: "running", items: [], hasMore: false } as never;
    };
    const streams = new AbortController();
    const ended: number[] = [];
    try {
      const opened: string[] = [];
      for (let run = 0; run < 300; run++) {
        addRun(f, `run-${run}`);
        const session = await openSession(f, `run-${run}`);
        expect(session.status, `Run ${run + 1}`).toBe(200);
        opened.push(session.id);
        // As Claude Code does: a stream it listens on for as long as it lives, where one is offered.
        const stream = await fetch(f.url, {
          headers: {
            authorization: `Bearer run-${run}`,
            accept: "text/event-stream",
            "mcp-session-id": session.id,
            "mcp-protocol-version": "2025-11-25",
          },
          signal: streams.signal,
        });
        expect([200, 405]).toContain(stream.status);
        if (stream.status === 200)
          void stream.text().then(
            () => ended.push(run),
            () => undefined,
          );
      }
      for (const run of [0, 150, 299]) {
        const tools = await post(f, `run-${run}`, opened[run]!, list);
        expect(await tools.text()).toContain('"opensteer_task_wait"');
      }
      // Served without a held session, a call the last Run repeats is still the same operation.
      for (let attempt = 0; attempt < 2; attempt++)
        expect((await post(f, "run-299", opened[299]!, wait(f, 7))).status).toBe(200);
      expect(keys).toHaveLength(2);
      expect(keys[1]).toBe(keys[0]);
      // Nor are a program or a connected agent left outside.
      expect((await post(f, "program", null, initialize)).status).toBe(200);
      expect((await post(f, "connection", null, initialize)).status).toBe(200);
      expect(ended).toEqual([]);
    } finally {
      streams.abort();
      await f.service.close();
    }
  });

  it("holds a Run's session until the Run ends, and nobody else's any shorter", async () => {
    const f = await httpFixture();
    const created = vi.spyOn(f.service, "createServer");
    const ended = addRun(f, "ended");
    addRun(f, "living");
    /** Servers made to answer one request: none for a held session, one for any other. */
    const madeFor = async (token: string, sessionId: string) => {
      const before = created.mock.calls.length;
      expect(await (await post(f, token, sessionId, list)).text()).toContain("opensteer_task_wait");
      return created.mock.calls.length - before;
    };
    try {
      const [first, second] = [await openSession(f, "ended"), await openSession(f, "living")];
      expect(await madeFor("ended", first.id)).toBe(0);
      f.service.endRun(ended);
      expect(await madeFor("ended", first.id)).toBe(1);
      expect(await madeFor("living", second.id)).toBe(0);
    } finally {
      await f.service.close();
    }
  });

  it("lets a session that still answers when its Run ends go with that answer, its stream too", async () => {
    const f = await httpFixture();
    const created = vi.spyOn(f.service, "createServer");
    const answered = Promise.withResolvers<void>();
    const called = Promise.withResolvers<void>();
    f.handlers.opensteer_task_wait = async () => {
      called.resolve();
      await answered.promise;
      return { status: "running", items: [], hasMore: false } as never;
    };
    const runId = addRun(f, "ending");
    try {
      const { id } = await openSession(f, "ending");
      const stream = await fetch(f.url, {
        headers: {
          authorization: "Bearer ending",
          accept: "text/event-stream",
          "mcp-session-id": id,
          "mcp-protocol-version": "2025-11-25",
        },
      });
      expect(stream.status).toBe(200);
      const closed = stream.text().catch(() => undefined);
      const call = post(f, "ending", id, wait(f));
      await called.promise;
      f.service.endRun(runId);
      answered.resolve();
      expect(await (await call).json()).toMatchObject({
        result: { structuredContent: { status: "running" } },
      });
      await withTimeout(closed, 2000, {
        timeoutError: () => new Error("The ended Run's stream stayed open"),
      });
      // It is held no longer: its number is served by a server made for the one request.
      const before = created.mock.calls.length;
      await (await post(f, "ending", id, list)).text();
      expect(created.mock.calls.length).toBe(before + 1);
    } finally {
      answered.resolve();
      await f.service.close();
    }
  });

  it("holds no more sessions than it keeps when many Runs start at the same moment", async () => {
    const f = await httpFixture();
    const created = vi.spyOn(f.service, "createServer");
    const setUp = Promise.withResolvers<boolean>();
    try {
      const opened: string[] = [];
      for (let run = 0; run < 200; run++) opened.push((await openSession(f, "run")).id);
      const before = f.options.longRequestHold.mock.calls.length;
      f.options.longRequestHold.mockImplementation(async () => setUp.promise);
      const starting: ReturnType<typeof openSession>[] = [];
      for (let run = 0; run < 150; run++) {
        starting.push(openSession(f, "run"));
        // macOS keeps 128 new connections waiting and resets the others: let the service take each.
        await new Promise((resolve) => setImmediate(resolve));
      }
      await vi.waitFor(() =>
        expect(f.options.longRequestHold.mock.calls.length).toBe(before + 150),
      );
      setUp.resolve(false);
      for (const session of await Promise.all(starting)) {
        expect(session.status).toBe(200);
        opened.push(session.id);
      }
      const servers = created.mock.calls.length;
      for (const id of opened) await (await post(f, "run", id, list)).text();
      // 256 answer with the server they have; the other 94 are served one request at a time.
      expect(created.mock.calls.length - servers).toBe(94);
    } finally {
      setUp.resolve(false);
      await f.service.close();
    }
  });

  it("leaves a call being answered to its own ending when its Run ends, and refuses only once 256 are", async () => {
    const f = await httpFixture();
    const answered = Promise.withResolvers<void>();
    let waiting = 0;
    f.handlers.opensteer_task_wait = async () => {
      waiting++;
      await answered.promise;
      return { status: "running", items: [], hasMore: false } as never;
    };
    const runId = addRun(f, "many");
    const pending: Promise<Response>[] = [];
    try {
      for (let batch = 0; batch < 16; batch++)
        await Promise.all(
          Array.from({ length: 16 }, async () => {
            const { id } = await openSession(f, "many");
            pending.push(post(f, "many", id, wait(f)));
          }),
        );
      await vi.waitFor(() => expect(waiting).toBe(256), { timeout: 5000 });
      const refused = await post(f, "run", null, initialize);
      expect(refused.status).toBe(429);
      expect(await refused.text()).toContain("This one was not started; try it again");
      f.service.endRun(runId);
      answered.resolve();
      for (const response of await Promise.all(pending))
        expect(await response.json()).toMatchObject({
          result: { structuredContent: { status: "running" } },
        });
      expect((await openSession(f, "run")).status).toBe(200);
    } finally {
      answered.resolve();
      await f.service.close();
    }
  });

  it("lets agents in while 256 others only wait, and counts one again once it works", async () => {
    const f = await httpFixture();
    const came = Promise.withResolvers<void>();
    const worked = Promise.withResolvers<void>();
    let waiting = 0;
    f.handlers.opensteer_task_wait = async (call) => {
      waiting++;
      await whileWaiting(call.waiting, came.promise);
      waiting--;
      await worked.promise;
      return { status: "running", items: [], hasMore: false } as never;
    };
    const pending: Promise<Response>[] = [];
    try {
      for (let batch = 0; batch < 16; batch++)
        await Promise.all(
          Array.from({ length: 16 }, async () => {
            const { id } = await openSession(f, "run");
            pending.push(post(f, "run", id, wait(f)));
          }),
        );
      await vi.waitFor(() => expect(waiting).toBe(256), { timeout: 5000 });
      // The one they wait for gets in, and so does an agent from outside.
      const late = await openSession(f, "run");
      expect(late.status).toBe(200);
      expect((await post(f, "run", late.id, list)).status).toBe(200);
      expect((await post(f, "connection", null, initialize)).status).toBe(200);
      came.resolve();
      await vi.waitFor(() => expect(waiting).toBe(0), { timeout: 5000 });
      expect((await openSession(f, "run")).status).toBe(429);
      worked.resolve();
      for (const response of await Promise.all(pending)) expect(response.status).toBe(200);
    } finally {
      came.resolve();
      worked.resolve();
      await f.service.close();
    }
  });

  it("only waits while the person's answer is out", async () => {
    const f = fixture();
    const request = {
      id: createId("request"),
      status: "pending",
      payload: { kind: "browser.access" },
    } as Request;
    const asked = {
      request,
      run: { status: "running", phase: "turn", voiceSessionId: null },
      steered: false,
      queued: false,
    };
    f.holdSnapshot.mockResolvedValue(asked as never);
    const seen: string[] = [];
    Object.assign(f.handlers, {
      access_request: async () => {
        seen.push("asked");
        return {
          requestId: request.id,
          kind: "browser.access",
          next: "The person was asked.",
          status: "pending",
          replayed: false,
        };
      },
    });
    f.outcome.mockImplementation(async () => {
      seen.push("read");
      return { request: { ...request, status: "declined" }, text: "Answered declined" } as never;
    });
    try {
      await f.service.callToolResult(
        "run",
        "access_request",
        { ask: { kind: "browser-profile" }, reason: "Read email" },
        { operationKey: "ask", waiting: (waiting) => seen.push(waiting ? "waits" : "works") },
      );
      expect(seen).toEqual(["asked", "waits", "read", "works"]);
    } finally {
      await f.service.close();
    }
  });

  it("answers a call in flight once the next request on its session finds the authority moved", async () => {
    const f = await httpFixture();
    const held = holdWaits(f);
    const caller = f.callers.get("connection") as Extract<AgentCaller, { kind: "connection" }>;
    try {
      const moved = post(f, "connection", "s1", wait(f)).then(
        async (response) => (await response.json()) as { result?: { isError?: boolean } },
      );
      let otherDone = false;
      const other = post(f, "connection", "s2", wait(f)).then((response) => {
        otherDone = true;
        return response;
      });
      await vi.waitFor(() => expect(held.finish.size).toBe(2));
      // Widened: a new revision of the same connection. Nothing is stopped by it.
      f.callers.set("connection", {
        ...caller,
        grantRevision: 2,
        agentConnection: { ...caller.agentConnection!, grantRevision: 2 },
      });
      const listed = await post(f, "connection", "s1", {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/list",
      });
      expect(listed.status).toBe(200);
      const answered = await moved;
      expect(answered.result?.isError).toBe(true);
      expect(JSON.stringify(answered.result)).toContain("The person changed this agent's access.");
      // A call on another session id learns it on that session's own next request.
      expect(otherDone).toBe(false);
      held.release();
      expect((await other).status).toBe(200);
    } finally {
      held.release();
      await f.service.close();
    }
  });

  it("never lets another caller end a held session by presenting its id", async () => {
    const f = await httpFixture();
    const created = vi.spyOn(f.service, "createServer");
    const list = (id: number) => ({ jsonrpc: "2.0", id, method: "tools/list" });
    try {
      // A Run holds a session; its id is all another caller has of it.
      const initialized = await post(f, "run", null, initialize);
      const sessionId = initialized.headers.get("mcp-session-id")!;
      expect(sessionId).toBeTruthy();
      await initialized.text();
      // A connected agent, and another Run, present that id: each is served apart, under its own
      // authority, and the Run's session is not "moved" by either.
      const intruding = await post(f, "connection", sessionId, list(2));
      expect(intruding.status).toBe(200);
      await intruding.text();
      const other = addConnection(f, "other", { grantRevision: 9 } as Partial<AgentCaller>);
      await (await post(f, other, sessionId, list(3))).text();
      const before = created.mock.calls.length;
      // The Run's next request is served by the session it holds: no new server is made for it.
      const own = await post(f, "run", sessionId, list(4));
      expect(own.status).toBe(200);
      await own.text();
      expect(created.mock.calls.length).toBe(before);
    } finally {
      await f.service.close();
    }
  });

  it("gives a retried call after an unstored initialization the same operation, and holds no session", async () => {
    const f = await httpFixture();
    const keys: string[] = [];
    f.handlers.opensteer_task_wait = async (call) => {
      keys.push(call.operationKey);
      return { status: "running", items: [], hasMore: false } as never;
    };
    try {
      const initialized = await post(f, "connection", null, initialize);
      expect(initialized.status).toBe(200);
      const sessionId = initialized.headers.get("mcp-session-id")!;
      expect(sessionId).toBeTruthy();
      for (let attempt = 0; attempt < 2; attempt++)
        expect((await post(f, "connection", sessionId, wait(f, 7))).status).toBe(200);
      // The same mcp-session-id and request id: one operation, which the Home replays by its key.
      expect(keys).toHaveLength(2);
      expect(keys[1]).toBe(keys[0]);
      // Another request id on the same session is another operation.
      await post(f, "connection", sessionId, wait(f, 8));
      expect(keys[2]).not.toBe(keys[0]);
    } finally {
      await f.service.close();
    }
  });

  it("lists tools again when the grant, the mode or the consent changes, and never shares a list between connections", async () => {
    const f = await httpFixture();
    const base = f.callers.get("connection") as Extract<AgentCaller, { kind: "connection" }>;
    const listed = async (token = "connection") => {
      const client = await connect(f.url, token);
      try {
        return (await client.listTools()).tools.map(({ name }) => name).sort();
      } finally {
        await client.close();
      }
    };
    const set = (changes: Partial<typeof base>) =>
      f.callers.set("connection", {
        ...base,
        ...changes,
        agentConnection: { ...base.agentConnection!, ...changes.agentConnection },
      });
    try {
      const everything = await listed();
      // Saved logins and cards belong to each Mac; the tools are offered on every Home.
      expect(everything).toContain("saved_login_request");
      expect(everything).toContain("card_request");
      expect(everything).toContain("browser_use");
      expect(await listed()).toEqual(everything);

      set({ agentConnection: { ...base.agentConnection!, consentVersion: 1 } });
      expect(await listed()).not.toContain("browser_use");

      const grant = { scope: "selected", tasks: true, resources: [] } as const;
      set({
        grant,
        grantRevision: 2,
        agentConnection: { ...base.agentConnection!, grant, grantRevision: 2 },
      });
      const selected = await listed();
      expect(selected).not.toContain("browser_use");

      // A connection's list does not depend on its mode, but a list is only reused for the mode
      // it was built for.
      set({
        accessMode: "full-access",
        agentConnection: { ...base.agentConnection!, accessMode: "full-access" },
      });
      expect(await listed()).toEqual(everything);

      // Another connection with the same grant, revision, mode and consent: its own list.
      set({});
      const twin = addConnection(f, "twin");
      expect(await listed(twin)).toEqual(everything);
      const narrow = { scope: "selected", tasks: true, resources: [] } as const;
      const other = addConnection(f, "other", {
        grant: narrow,
        agentConnection: {
          ...base.agentConnection!,
          grant: narrow,
        },
      } as Partial<AgentCaller>);
      expect(await listed(other)).toEqual(selected);
      expect(await listed()).toEqual(everything);
    } finally {
      await f.service.close();
    }
  });
});

it("conceals a missing discovery item even when the device read has a receipt", async () => {
  const f = fixture();
  const invoke = () =>
    f.service.callToolResult(
      "connection",
      "discover",
      { id: "missing" },
      { operationKey: "discovery" },
    );
  try {
    Object.assign(f.handlers, {
      discover: async () => ({
        status: "completed",
        operationId: createId("agentOperation"),
        summary: { apps: 1 },
        error: { code: "not_found", message: "No matching app.", next: null },
      }),
    });
    const read = await invoke();
    Object.assign(f.handlers, {
      discover: async () => {
        throw new OpensteerError({ code: "not_found", message: "No matching device." });
      },
    });
    const missing = await invoke();
    expect(JSON.stringify(read)).toBe(JSON.stringify(missing));
    expect(read.structuredContent).toEqual({
      error: {
        code: "not_found",
        message: "That item doesn't exist or isn't shared with you.",
        next: null,
      },
    });
  } finally {
    await f.service.close();
  }
});

it("preserves the plugin ID when a held account link completes", async () => {
  const f = fixture();
  const requestId = createId("request");
  const pluginId = "calendar";
  f.holdSnapshot.mockResolvedValue({
    request: {
      id: requestId,
      status: "fulfilled",
      command: { type: "plugins.account.link" },
    } as Request,
    run: { status: "running", phase: "turn", voiceSessionId: null },
    steered: false,
    queued: false,
  });
  Object.assign(f.handlers, {
    access_request: async () => ({
      requestId,
      pluginId,
      status: "pending",
      kind: "plugin.account",
      next: "Awaiting approval.",
    }),
  });
  try {
    const result = await f.service.callToolResult(
      "run",
      "access_request",
      {
        ask: { kind: "plugin-account", pluginId, requirement: "calendar", scope: "user" },
        reason: "Read events",
      },
      { caller: f.run, operationKey: "held-account" },
    );
    expect(result.structuredContent).toMatchObject({
      requestId,
      pluginId,
      status: "fulfilled",
      kind: "plugin.account",
    });
    expect(f.markToolDelivered).toHaveBeenCalledOnce();
  } finally {
    await f.service.close();
  }
});

it("filters authored success, held and failure text against a selected Run's offer", async () => {
  const f = fixture();
  const connection = f.callers.get("connection")!;
  const caller: RunCaller = {
    ...f.run,
    agentConnection: {
      ...connection.agentConnection!,
      grant: { scope: "selected", tasks: true, resources: [] },
    },
  };
  const advice = "Use opensteer_ai_account_list. Try discover. Use tool_search. Use plugin_search.";
  const invoke = () =>
    f.service.callToolResult(
      "run",
      "opensteer_command",
      { command: { type: "thread.rename" } },
      { caller, operationKey: "filtered" },
    );
  try {
    Object.assign(f.handlers, {
      opensteer_command: async () => ({ status: "done", next: "Saved. " + advice }),
    });
    const success = await invoke();
    expect(success.structuredContent).toEqual({ status: "done", next: "Saved." });
    const requestId = createId("request");
    Object.assign(f.handlers, {
      opensteer_command: async () => ({
        status: "pending",
        requestId,
        link: formatReferenceLink(requestId, "Request"),
        waitingFor: "approval",
        onPending: "hold",
        next: "Pending.",
      }),
    });
    vi.spyOn(f.options.requestHold, "wait").mockResolvedValueOnce({
      record: { status: "done", next: "Saved. " + advice },
      text: advice,
    });
    const held = await invoke();
    expect(held.structuredContent).toEqual({ status: "done", next: "Saved." });
    Object.assign(f.handlers, {
      opensteer_command: async () => {
        throw new OpensteerError({
          code: "forbidden",
          message: "Access denied. " + advice,
          next: advice,
        });
      },
    });
    const failure = await invoke();
    expect(failure.structuredContent).toEqual({
      error: { code: "access_denied", message: "Access denied.", next: null },
    });
    expect(JSON.stringify([success, held, failure])).not.toMatch(
      /opensteer_ai_account_list|discover|tool_search|plugin_search/u,
    );
  } finally {
    await f.service.close();
  }
});

it("renders a pending task change as a Request in both result channels", async () => {
  const f = fixture();
  const requestId = createId("request");
  f.handlers.opensteer_task_update = async () => {
    throw new OpensteerError({
      code: "conflict",
      reason: "asks-person",
      message: "Pending",
      details: { requestId, waitingFor: "approval" },
    });
  };
  try {
    const result = await f.service.callToolResult(
      "run",
      "opensteer_task_update",
      { taskId: f.run.thread.id, title: "Renamed" },
      { caller: f.run, operationKey: "pending" },
    );
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      status: "pending",
      requestId,
      waitingFor: "approval",
    });
    expect(result.content).toEqual([
      { type: "text", text: JSON.stringify(result.structuredContent) },
    ]);
  } finally {
    await f.service.close();
  }
});

it("delivers a script answer only to a successful wait in its originating Run", async () => {
  const f = await httpFixture();
  const id = createId("request");
  const request = {
    id,
    callId: "script:computer_use:review",
    mode: "durable",
    kind: "person.question",
    originatingRunId: f.run.claims.runId,
    originatingThreadId: f.thread.id,
    status: "fulfilled",
    createdAt: new Date().toISOString(),
    resolvedAt: new Date().toISOString(),
    payload: { kind: "person.question" },
    presentation: {
      kind: "form",
      title: "Review",
      fields: [{ id: "decision", prompt: "Allow this once?", secret: false }],
    },
    response: { kind: "form", answers: { decision: ["allow"] } },
  } as unknown as Request;
  const read = vi.spyOn(database, "readAgentRequest");
  const product = new ProductToolHandlers({
    store: f.options.store,
    realtime: { observeScopes: () => () => {} },
  } as unknown as ConstructorParameters<typeof ProductToolHandlers>[0]);
  f.handlers.opensteer_request_read = (c) =>
    product.opensteer_request_answer({ ...c, input: { ...c.input, action: "read", limit: 50 } });
  const client = await connect(f.url, "run");
  const waitFor = (overrides: Partial<Request> = {}, waitMs = 10) => {
    read.mockResolvedValue({ request: { ...request, ...overrides } as Request, revision: "2" });
    return client.callTool({
      name: "opensteer_request_read",
      arguments: { requestId: id, waitMs },
    });
  };
  try {
    await waitFor({}, 0);
    expect(await waitFor({ status: "pending", response: null }, 1)).toMatchObject({
      structuredContent: { timedOut: true },
    });
    await waitFor({ response: { kind: "form", answers: { decision: ["x".repeat(20000)] } } });
    await waitFor({ originatingRunId: createId("run") });
    expect(await waitFor({ createdAt: null as never })).toMatchObject({ isError: true });
    expect(f.markToolDelivered).not.toHaveBeenCalled();
    expect(await waitFor()).toMatchObject({
      structuredContent: {
        deliveredHere: true,
        request: { status: "fulfilled", question: { outcome: "answered" } },
      },
    });

    expect(f.markToolDelivered).toHaveBeenCalledOnce();
    expect(
      await waitFor({ kind: "browser.access", status: "declined", response: { kind: "external" } }),
    ).toMatchObject({ structuredContent: { deliveredHere: true } });
  } finally {
    read.mockRestore();
    await client.close();
    await f.service.close();
  }
});
