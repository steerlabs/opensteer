import { generateKeyPairSync, randomUUID } from "node:crypto";
import { once } from "node:events";
import { request as httpRequest } from "node:http";
import { Readable } from "node:stream";
import { createId, type Thread } from "@opensteer/core";
import { runFileTransferPath } from "@opensteer/protocol";
import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { signHostDiscovery } from "../identity/host-keys.js";
import type { AgentCaller, RunCaller } from "../mcp/agent-caller.js";
import { connectionCredentialPrefix } from "../mcp/connections/index.js";
import { OpensteerMcpService } from "../mcp/opensteer-mcp-service.js";
import { createHostServer, type HostServerDependencies } from "../server.js";
import { hostServerTestDependencies } from "./host-server-test-harness.js";
import { hostInternalRoutePaths } from "./internal-routes.js";
import { checkRunnerIngressOrigin, installRunnerIngressRule } from "./runner-ingress.js";

const canonicalOrigin = "http://opensteer.example";
const nonCanonicalHosts = [
  "127.0.0.1:54909",
  "connect-xyz.opensteerconnect.com",
  "my-tailscale-host:8443",
] as const;
const refusedOrigins = ["https://evil.example", "null", ""] as const;
const validExtensionOrigin = `chrome-extension://${"a".repeat(32)}`;
const digest = "b".repeat(64);
const runToken = "run-capability-token-0123456789";
const connectionToken = `${connectionCredentialPrefix}connected-agent-token-0123456789`;

interface RawHttpResponse {
  readonly statusCode: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
}

function rawHttpRequest(options: {
  readonly port: number;
  readonly method: string;
  readonly path: string;
  readonly headers?: Record<string, string>;
  readonly body?: string;
}): Promise<RawHttpResponse> {
  return new Promise((resolve, reject) => {
    const bodyBuffer = options.body !== undefined ? Buffer.from(options.body, "utf8") : undefined;
    const req = httpRequest(
      {
        agent: false,
        host: "127.0.0.1",
        port: options.port,
        method: options.method,
        path: options.path,
        headers: {
          ...options.headers,
          ...(bodyBuffer !== undefined ? { "content-length": String(bodyBuffer.byteLength) } : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.once("error", reject);
    req.once("upgrade", (_response, socket) => {
      socket.destroy();
      reject(new Error("Unexpected WebSocket upgrade"));
    });
    if (bodyBuffer !== undefined) req.write(bodyBuffer);
    req.end();
  });
}

function attemptWebSocketUpgrade(
  url: string,
  headers: Record<string, string>,
): Promise<
  | { readonly upgraded: true; readonly socket: WebSocket }
  | {
      readonly upgraded: false;
      readonly statusCode: number;
      readonly headers: Record<string, string | string[] | undefined>;
    }
> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, { headers });
    let settled = false;
    socket.once("open", () => {
      if (settled) return;
      settled = true;
      resolve({ upgraded: true, socket });
    });
    socket.once("unexpected-response", (_req, res) => {
      if (settled) return;
      settled = true;
      res.resume();
      resolve({
        upgraded: false,
        statusCode: res.statusCode ?? 0,
        headers: res.headers,
      });
    });
    socket.once("error", (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
  });
}

function testDiscovery() {
  return signHostDiscovery(generateKeyPairSync("ed25519"), {
    canonicalOrigin,
    deploymentId: createId("deployment"),
    hostInstanceId: createId("hostInstance"),
    hostKey: { algorithm: "Ed25519" },
    deploymentShape: { kind: "personal" },
  });
}

function makeRunCaller(): Extract<AgentCaller, { kind: "run" }> {
  const userId = createId("user");
  const threadId = createId("thread");
  const environmentId = createId("environment");
  const thread = {
    id: threadId,
    environmentId,
    lineageRootThreadId: threadId,
    accessMode: "full-access",
    createdBy: userId,
  } as unknown as Thread;
  return {
    kind: "run",
    key: `run:${threadId}`,
    userId,
    accessMode: "full-access",
    thread,
    claims: {
      aud: "opensteer-run-tools",
      bindingGeneration: 1,
      environmentId,
      exp: Math.floor(Date.now() / 1000) + 3600,
      iat: Math.floor(Date.now() / 1000),
      jti: randomUUID(),
      requestedBy: userId,
      runId: createId("run"),
      runnerId: createId("runner"),
      threadId,
    } as unknown as RunCaller["claims"],
  };
}

function makeConnectionCaller(): Extract<AgentCaller, { kind: "connection" }> {
  const userId = createId("user");
  const connectionId = createId("agentConnection");
  const grant = { scope: "everything" as const };
  return {
    kind: "connection",
    key: `connection:${connectionId}`,
    userId,
    connectionId,
    accessMode: "full-access",
    grantRevision: 1,
    grant,
    agentConnection: {
      agentConnectionId: connectionId,
      grant,
      grantRevision: 1,
      consentVersion: 2,
      accessMode: "full-access",
      bridgeSenders: null,
    },
  };
}

describe("checkRunnerIngressOrigin", () => {
  it("allows in-scope paths with any Host when Origin is absent", () => {
    const paths = [
      hostInternalRoutePaths.mcp,
      hostInternalRoutePaths.runners,
      hostInternalRoutePaths.mediaUplink,
      hostInternalRoutePaths.shellConnect,
      hostInternalRoutePaths.shellData,
      hostInternalRoutePaths.computerUseDisplay,
      `/internal/v1/plugin-cache/${digest}`,
      "/v1/runner/attachments",
      "/v1/runner/attachments/att_11111111-1111-4111-8111-111111111111/content",
      `/v1/runner/file-transfers/${randomUUID()}`,
    ];
    for (const pathname of paths) {
      for (const host of nonCanonicalHosts) {
        expect(checkRunnerIngressOrigin(pathname, "GET", { host })).toEqual({ allowed: true });
      }
    }
  });

  it("refuses in-scope paths when any Origin header is present", () => {
    const paths = [
      hostInternalRoutePaths.mcp,
      hostInternalRoutePaths.runners,
      hostInternalRoutePaths.mediaUplink,
      hostInternalRoutePaths.shellConnect,
      hostInternalRoutePaths.computerUseDisplay,
      `/internal/v1/plugin-cache/${digest}`,
      "/v1/runner/attachments",
      `/v1/runner/file-transfers/${randomUUID()}`,
    ];
    for (const pathname of paths) {
      for (const origin of refusedOrigins) {
        expect(
          checkRunnerIngressOrigin(pathname, "POST", { host: "127.0.0.1:4310", origin }),
        ).toMatchObject({
          allowed: false,
          status: 403,
        });
      }
    }
  });

  it("enforces the browser-source carve-out for chrome-extension:// origins only", () => {
    for (const pathname of [
      hostInternalRoutePaths.browserSourcePair,
      hostInternalRoutePaths.browserSourcePairChallenge,
      hostInternalRoutePaths.browserSourceConnect,
    ]) {
      expect(
        checkRunnerIngressOrigin(pathname, "OPTIONS", { origin: validExtensionOrigin }),
      ).toEqual({ allowed: true });
      expect(checkRunnerIngressOrigin(pathname, "POST", { origin: validExtensionOrigin })).toEqual({
        allowed: true,
      });
      for (const origin of [...refusedOrigins, `${validExtensionOrigin}, https://evil.example`]) {
        expect(checkRunnerIngressOrigin(pathname, "POST", { origin })).toMatchObject({
          allowed: false,
          status: 403,
        });
      }
    }
  });

  it("enforces the connected-agent carve-out on legacy /internal/v1/mcp only", () => {
    expect(
      checkRunnerIngressOrigin(hostInternalRoutePaths.mcp, "POST", {
        authorization: `Bearer ${connectionToken}`,
        origin: "https://evil.example",
      }),
    ).toEqual({ allowed: true });

    expect(
      checkRunnerIngressOrigin(hostInternalRoutePaths.mcp, "POST", {
        authorization: `Bearer ${runToken}`,
        origin: "https://evil.example",
      }),
    ).toMatchObject({ allowed: false, status: 403 });

    expect(
      checkRunnerIngressOrigin(hostInternalRoutePaths.runners, "GET", {
        authorization: `Bearer ${connectionToken}`,
        origin: "https://evil.example",
      }),
    ).toMatchObject({ allowed: false, status: 403 });
  });

  it("leaves non-runner routes untouched", () => {
    for (const pathname of ["/mcp", "/v1/rpc/auth.session.get", "/v1/realtime", "/healthz"]) {
      expect(checkRunnerIngressOrigin(pathname, "POST", { origin: "https://app.example" })).toEqual(
        { allowed: true },
      );
    }
  });

  it("uses Fastify's matched route when the request path has a different spelling", async () => {
    const app = Fastify({ routerOptions: { caseSensitive: false } });
    try {
      installRunnerIngressRule(app);
      app.get(hostInternalRoutePaths.plugins, async () => ({ ok: true }));
      app.get("/v1/runner/file-transfers/:id", async () => ({ ok: true }));
      for (const url of [
        `/INTERNAL/v1/plugin-cache/${digest}`,
        runFileTransferPath(randomUUID()).toUpperCase(),
      ]) {
        expect((await app.inject({ url })).statusCode).toBe(200);
        expect((await app.inject({ url, headers: { origin: refusedOrigins[0] } })).statusCode).toBe(
          403,
        );
      }
    } finally {
      await app.close();
    }
  });
});

describe("Host runner ingress integration", () => {
  const closing: (() => Promise<unknown>)[] = [];
  afterEach(async () => {
    await Promise.all(closing.splice(0).map((close) => close()));
  });

  async function startServer() {
    const runCaller = makeRunCaller();
    const connectionCaller = makeConnectionCaller();
    const sendToPerson = vi.fn(async () => ({ messageId: createId("message") }));
    const mcpService = new OpensteerMcpService({
      callers: {
        authenticate: async (token) => {
          if (token === runToken) return runCaller;
          if (token === connectionToken) return connectionCaller;
          throw new Error("Unauthorized");
        },
      },
      handlers: {
        send_to_person: sendToPerson as never,
      },
      store: {
        readTask: async () => runCaller.thread,
        threadOrigins: async () => new Map(),
        requests: { get: async () => null },
      },
    });
    closing.push(() => mcpService.close());

    const browserSourceAccept = vi.fn((socket: WebSocket) => socket.close(1000, "accepted"));
    const pluginStream = vi.fn(async () => JSON.stringify({ ok: true }));
    const listAttachments = vi.fn(async () => ({ attachments: [], nextCursor: null }));
    const downloadFile = vi.fn(async () => ({
      name: "report.txt",
      sizeBytes: 2,
      stream: Readable.from([Buffer.from("ok")]),
      settled: () => undefined,
    }));
    const runnerAuthenticate = vi.fn(async () => {
      throw new Error("Unexpected auth");
    });

    const app = await createHostServer(
      hostServerTestDependencies({
        agentTools: mcpService,
        attachments: {
          listForRun: listAttachments,
        } as unknown as HostServerDependencies["attachments"],
        browserSources: {
          acceptSocket: browserSourceAccept,
          pairChallenge: vi.fn(async () => ({
            challenge: "c".repeat(32),
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          })),
        } as unknown as HostServerDependencies["browserSources"],
        connections: {
          authenticator: {
            authenticate: async () => ({
              connectionId: connectionCaller.connectionId,
              userId: connectionCaller.userId,
              grant: connectionCaller.grant,
              grantRevision: connectionCaller.grantRevision,
              consentVersion: 2,
              accessMode: connectionCaller.accessMode,
            }),
          },
          close: () => undefined,
        } as unknown as NonNullable<HostServerDependencies["connections"]>,
        discovery: testDiscovery(),
        displayStreams: { close: () => undefined } as NonNullable<
          HostServerDependencies["displayStreams"]
        >,
        integrations: {
          ...hostServerTestDependencies().integrations,
          skills: {
            stream: pluginStream,
          } as unknown as HostServerDependencies["integrations"]["skills"],
        },
        runFiles: {
          downloadHttp: downloadFile,
        } as unknown as HostServerDependencies["runFiles"],
        runners: {
          disconnect: () => undefined,
          isRunnerConnected: () => false,
        } as unknown as HostServerDependencies["runners"],
        runnerAuthenticator: {
          issueChallenge: (userAgent?: string) => ({
            type: "host.challenge",
            userAgent,
            challengeId: "chl_1",
            nonce: "n".repeat(32),
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          }),
          authenticate: runnerAuthenticate,
        } as unknown as HostServerDependencies["runnerAuthenticator"],
      }),
    );
    closing.push(() => app.close());
    await app.listen({ host: "127.0.0.1", port: 0 });
    const address = app.server.address();
    if (!address || typeof address === "string") throw new Error("Server did not bind TCP port");
    return {
      app,
      port: address.port,
      mcpService,
      sendToPerson,
      browserSourceAccept,
      pluginStream,
      listAttachments,
      downloadFile,
    };
  }

  it("accepts runner HTTP routes with any Host when Origin is absent and refuses with 403 when Origin is present", async () => {
    const { port } = await startServer();
    const transferPath = runFileTransferPath(randomUUID());
    const routes = [
      { path: `/internal/v1/plugin-cache/${digest}`, expectedStatus: 200 },
      { path: "/v1/runner/attachments", expectedStatus: 200 },
      { path: transferPath, expectedStatus: 200 },
    ] as const;

    for (const route of routes) {
      for (const host of nonCanonicalHosts) {
        const allowed = await rawHttpRequest({
          port,
          method: "GET",
          path: route.path,
          headers: {
            host,
            authorization: `Bearer ${runToken}`,
          },
        });
        expect(allowed.statusCode).toBe(route.expectedStatus);
      }

      for (const origin of refusedOrigins) {
        const refused = await rawHttpRequest({
          port,
          method: "GET",
          path: route.path,
          headers: {
            host: "127.0.0.1:54909",
            origin,
            authorization: `Bearer ${runToken}`,
          },
        });
        expect(refused.statusCode).toBe(403);
        expect(refused.headers["cache-control"]).toBe("no-store");
      }
    }
  });

  it("asks for the challenge the connecting app can read, where a phone connects and where it updates", async () => {
    const { port } = await startServer();
    for (const path of [hostInternalRoutePaths.runners, hostInternalRoutePaths.phoneUpdate]) {
      const socket = new WebSocket(`ws://127.0.0.1:${port}${path}`, {
        headers: { "user-agent": "okhttp/5.5.1" },
      });
      const [challenge] = (await once(socket, "message")) as [Buffer];
      expect(JSON.parse(challenge.toString())).toMatchObject({ userAgent: "okhttp/5.5.1" });
      socket.close();
    }
  });

  it("enforces Origin-only ingress on /internal/v1/runners WebSocket upgrades regardless of Host", async () => {
    const { port } = await startServer();
    const wsUrl = `ws://127.0.0.1:${port}${hostInternalRoutePaths.runners}`;

    for (const host of nonCanonicalHosts) {
      const result = await attemptWebSocketUpgrade(wsUrl, { host });
      expect(result.upgraded).toBe(true);
      if (result.upgraded) result.socket.close();
    }

    for (const origin of refusedOrigins) {
      const refused = await attemptWebSocketUpgrade(wsUrl, {
        host: "127.0.0.1:54909",
        origin,
      });
      expect(refused.upgraded).toBe(false);
      if (!refused.upgraded) {
        expect(refused.statusCode).toBe(403);
        expect(refused.headers["cache-control"]).toBe("no-store");
      }
    }
  });

  it("rejects browser requests to alternate spellings of internal HTTP routes", async () => {
    const { port } = await startServer();
    for (const path of [
      "//internal/v1/mcp",
      "/internal/v1/mcp/",
      "/internal/v1/%6dcp",
      "/internal/v1/x/../mcp",
      "/internal%2fv1%2fmcp",
    ]) {
      const refused = await rawHttpRequest({
        port,
        method: "POST",
        path,
        headers: { origin: refusedOrigins[0] },
      });
      expect(refused.statusCode, path).toBe(403);
      expect(refused.headers["cache-control"]).toBe("no-store");
    }
  });

  it("applies the same path normalization to raw upgrade admission and routing", async () => {
    const { port } = await startServer();
    const headers = {
      connection: "Upgrade",
      upgrade: "websocket",
      "sec-websocket-version": "13",
      "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
    };
    for (const [path, refusedByHandler] of [
      ["//internal/v1/media", 401],
      ["/internal/v1/x/../media", 401],
      ["//internal/v1/shell/connect", 404],
      ["/internal%2fv1%2fcomputer-use%2fdisplay", 401],
    ] as const) {
      const refused = await rawHttpRequest({
        port,
        method: "GET",
        path,
        headers: { ...headers, origin: refusedOrigins[0] },
      });
      expect(refused.statusCode, path).toBe(403);
      expect(refused.headers["cache-control"]).toBe("no-store");

      const untrustedSocket = await rawHttpRequest({ port, method: "GET", path, headers });
      expect(untrustedSocket.statusCode, path).toBe(refusedByHandler);
    }
  });

  it("enforces Origin-only ingress on custom raw http.Server upgrade handlers (/internal/v1/media, /internal/v1/shell/connect)", async () => {
    const { port } = await startServer();

    for (const [path, expectedWithoutOriginStatus] of [
      [hostInternalRoutePaths.mediaUplink, 401],
      [hostInternalRoutePaths.shellConnect, 404],
    ] as const) {
      const wsUrl = `ws://127.0.0.1:${port}${path}`;

      // With Origin present, refused at the ingress boundary with 403 + cache-control: no-store
      // BEFORE reaching the route's own handler (which would otherwise return 401 or 404).
      for (const origin of refusedOrigins) {
        const refused = await attemptWebSocketUpgrade(wsUrl, {
          host: "connect-xyz.opensteerconnect.com",
          origin,
        });
        expect(refused.upgraded).toBe(false);
        if (!refused.upgraded) {
          expect(refused.statusCode).toBe(403);
          expect(refused.headers["cache-control"]).toBe("no-store");
        }
      }

      // Without Origin, passes ingress with any Host and reaches the route's own handler.
      const withoutOrigin = await attemptWebSocketUpgrade(wsUrl, {
        host: "my-tailscale-host:8443",
      });
      expect(withoutOrigin.upgraded).toBe(false);
      if (!withoutOrigin.upgraded) {
        expect(withoutOrigin.statusCode).toBe(expectedWithoutOriginStatus);
      }
    }
  });

  it("applies the browser-source carve-out on HTTP preflight/POST and WebSocket connect", async () => {
    const { port, browserSourceAccept } = await startServer();

    for (const path of [
      hostInternalRoutePaths.browserSourcePair,
      hostInternalRoutePaths.browserSourcePairChallenge,
    ]) {
      const preflightAllowed = await rawHttpRequest({
        port,
        method: "OPTIONS",
        path,
        headers: {
          host: "connect-xyz.opensteerconnect.com",
          origin: validExtensionOrigin,
        },
      });
      expect(preflightAllowed.statusCode).toBe(204);
      expect(preflightAllowed.headers["access-control-allow-origin"]).toBe(validExtensionOrigin);

      const preflightRefused = await rawHttpRequest({
        port,
        method: "OPTIONS",
        path,
        headers: {
          host: "connect-xyz.opensteerconnect.com",
          origin: "https://evil.example",
        },
      });
      expect(preflightRefused.statusCode).toBe(403);
      expect(preflightRefused.headers["cache-control"]).toBe("no-store");
    }

    const wsUrl = `ws://127.0.0.1:${port}${hostInternalRoutePaths.browserSourceConnect}`;
    const extUpgrade = await attemptWebSocketUpgrade(wsUrl, {
      host: "opensteer.example",
      origin: validExtensionOrigin,
    });
    expect(extUpgrade.upgraded).toBe(true);
    if (extUpgrade.upgraded) extUpgrade.socket.close();
    expect(browserSourceAccept).toHaveBeenCalledTimes(1);

    const evilUpgrade = await attemptWebSocketUpgrade(wsUrl, {
      host: "opensteer.example",
      origin: "https://evil.example",
    });
    expect(evilUpgrade.upgraded).toBe(false);
    if (!evilUpgrade.upgraded) {
      expect(evilUpgrade.statusCode).toBe(403);
      expect(evilUpgrade.headers["cache-control"]).toBe("no-store");
    }
  });

  it("lets a Run caller initialize and call MCP tools on /internal/v1/mcp with any non-canonical Host and no Origin", async () => {
    const { port, sendToPerson } = await startServer();

    for (const host of nonCanonicalHosts) {
      const init = await rawHttpRequest({
        port,
        method: "POST",
        path: hostInternalRoutePaths.mcp,
        headers: {
          host,
          authorization: `Bearer ${runToken}`,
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
            clientInfo: { name: "runner-ingress-test", version: "1.0.0" },
          },
        }),
      });
      expect(init.statusCode).toBe(200);
      const sessionId = init.headers["mcp-session-id"];
      expect(typeof sessionId).toBe("string");

      const call = await rawHttpRequest({
        port,
        method: "POST",
        path: hostInternalRoutePaths.mcp,
        headers: {
          host,
          authorization: `Bearer ${runToken}`,
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
          "mcp-session-id": String(sessionId),
          "mcp-protocol-version": "2025-11-25",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "send_to_person",
            arguments: { message: `hello via ${host}` },
          },
        }),
      });
      expect(call.statusCode).toBe(200);
      const parsed = JSON.parse(call.body) as {
        readonly jsonrpc: string;
        readonly id: number;
        readonly result: { readonly isError?: boolean; readonly structuredContent?: unknown };
      };
      expect(parsed.jsonrpc).toBe("2.0");
      expect(parsed.id).toBe(2);
      expect(parsed.result.isError).not.toBe(true);
      expect(parsed.result.structuredContent).toEqual({
        messageId: expect.stringMatching(/^msg_/u),
      });
    }
    expect(sendToPerson).toHaveBeenCalledTimes(nonCanonicalHosts.length);

    for (const origin of refusedOrigins) {
      const refused = await rawHttpRequest({
        port,
        method: "POST",
        path: hostInternalRoutePaths.mcp,
        headers: {
          host: "127.0.0.1:54909",
          origin,
          authorization: `Bearer ${runToken}`,
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      });
      expect(refused.statusCode).toBe(403);
      expect(refused.headers["cache-control"]).toBe("no-store");
    }
  });

  it("carves out connected-agent credentials on legacy /internal/v1/mcp so OpensteerMcpService Origin/Host validation runs", async () => {
    const { port } = await startServer();
    const initBody = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "connected-agent-test", version: "1.0.0" },
      },
    });

    // Connected agent with canonical Host + matching canonical Origin passes runner-ingress and succeeds.
    const allowed = await rawHttpRequest({
      port,
      method: "POST",
      path: hostInternalRoutePaths.mcp,
      headers: {
        host: "opensteer.example",
        origin: canonicalOrigin,
        authorization: `Bearer ${connectionToken}`,
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      body: initBody,
    });
    expect(allowed.statusCode).toBe(200);

    // Connected agent with mismatched Origin still reaches OpensteerMcpService (JSON-RPC 403 error, not runner-ingress).
    const refusedOrigin = await rawHttpRequest({
      port,
      method: "POST",
      path: hostInternalRoutePaths.mcp,
      headers: {
        host: "opensteer.example",
        origin: "https://evil.example",
        authorization: `Bearer ${connectionToken}`,
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      body: initBody,
    });
    expect(refusedOrigin.statusCode).toBe(403);
    expect(JSON.parse(refusedOrigin.body)).toMatchObject({
      jsonrpc: "2.0",
      error: { message: "MCP request Origin is not allowed" },
    });
  });

  it("reports a clear credential-kind mismatch error and no longer registers /internal/v1/egress", async () => {
    const { port, mcpService } = await startServer();

    const response = { once: vi.fn(), statusCode: 0, setHeader: vi.fn(), end: vi.fn() };
    await mcpService.handle(
      { headers: { host: "opensteer.example" }, method: "POST" } as never,
      response as never,
      {},
      connectionToken,
    );
    expect(response.statusCode).toBe(403);
    expect(JSON.parse(response.end.mock.calls[0]?.[0] as string)).toMatchObject({
      jsonrpc: "2.0",
      error: { message: "MCP credential kind is not allowed on this route" },
    });

    const egress = await rawHttpRequest({
      port,
      method: "POST",
      path: "/internal/v1/egress",
      headers: {
        host: "127.0.0.1:54909",
        authorization: `Bearer ${runToken}`,
        "content-type": "application/json",
      },
      body: "{}",
    });
    expect(egress.statusCode).toBe(404);
  });
});
