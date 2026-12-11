import { createHash, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest, type Server as HttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { closeHttpServerNow } from "@opensteer/shared/httpServer";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { pluginSnapshotDigest } from "../packages/agent-plugins/src/index.js";
import {
  BrowserSessionIdSchema,
  createId,
  type ReadyAttachment,
  type Thread,
} from "../packages/core/src/index.js";
import {
  hostInternalRoutePatterns,
  hostInternalRoutePaths,
  HostPluginsSyncSchema,
  RunnerConnectionIdSchema,
  type HostToRunnerMessage,
} from "../packages/protocol/src/index.js";
import { createHostTransport, type HostTransport } from "../packages/runner-client/src/index.js";
import { RunFileRelay } from "../apps/host/src/agents/run-file-relay.js";
import { SignedTokenService, signHostDiscovery } from "../apps/host/src/identity/host-keys.js";
import { ServerSources } from "../apps/host/src/plugins/parts/server-source.js";
import type { AgentCaller, RunCaller } from "../apps/host/src/mcp/agent-caller.js";
import { connectionCredentialPrefix } from "../apps/host/src/mcp/connections/index.js";
import { OpensteerMcpService } from "../apps/host/src/mcp/opensteer-mcp-service.js";
import { hostServerTestDependencies } from "../apps/host/src/server/host-server-test-harness.js";
import { createHostServer, type HostServerDependencies } from "../apps/host/src/server.js";
import { AttachmentCache } from "../apps/runner/src/attachments/attachment-cache.js";
import { RunFiles } from "../apps/runner/src/attachments/run-files.js";
import { BrowserCdpRelay } from "../apps/runner/src/browser/browser-cdp-relay.js";
import { CredentialProxy } from "../apps/runner/src/credentials/credential-proxy.js";
import { resolveCachedRunPlugins } from "../apps/runner/src/skills/plugin-cache.js";
import { PluginSyncManager } from "../apps/runner/src/skills/plugin-sync.js";

const refusedOrigins = ["https://evil.example", "null", ""] as const;
const validExtensionOrigin = `chrome-extension://${"a".repeat(32)}`;
const runToken = "run-dual-ingress-token-0123456789";
const connectionToken = `${connectionCredentialPrefix}dual-ingress-connected-agent-0123456789`;

it("proxies internal Runner callbacks and scoped run files through the private gateway", async () => {
  const caddyfile = await readFile(new URL("../deploy/gateway/Caddyfile", import.meta.url), "utf8");
  const privateSite = /^https:\/\/gateway:8443 \{\n([^]*?)^\}/mu.exec(caddyfile)?.[1] ?? "";
  expect(privateSite).toMatch(/^\s*import runtime_callbacks$/mu);
  const callbacks = /^\s*@runtime_callbacks path ([^\n]+)$/mu.exec(caddyfile)?.[1]?.split(/\s+/u);
  expect(callbacks).toEqual(expect.arrayContaining([...hostInternalRoutePatterns]));
  const runnerFiles = /^\s*@runner_files path ([^\n]+)$/mu.exec(privateSite)?.[1]?.split(/\s+/u);
  expect(runnerFiles).toEqual([
    "/v1/runner/attachments",
    "/v1/runner/attachments/*",
    "/v1/runner/file-transfers/*",
  ]);
  expect(privateSite).toMatch(/handle @runner_files \{\s+reverse_proxy host:4310\s+\}/u);
});

interface RawHttpResponse {
  readonly statusCode: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function allocateClosedPort(): Promise<number> {
  const probe = createNetServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const address = probe.address();
  if (!address || typeof address === "string") throw new Error("Failed to allocate probe port");
  const port = address.port;
  await new Promise<void>((resolve, reject) => {
    probe.close((error) => (error ? reject(error) : resolve()));
  });
  return port;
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
    if (bodyBuffer !== undefined) req.write(bodyBuffer);
    req.end();
  });
}

function attemptWebSocketUpgrade(
  url: string,
  headers?: Record<string, string>,
): Promise<
  | { readonly upgraded: true; readonly socket: WebSocket }
  | {
      readonly upgraded: false;
      readonly statusCode: number;
      readonly headers: Record<string, string | string[] | undefined>;
    }
> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, headers ? { headers } : undefined);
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

async function waitForWsJson<T>(socket: WebSocket, label: string): Promise<T> {
  const [raw] = await withTimeout(once(socket, "message"), 5_000, {
    timeoutError: () => new Error(`Timed out waiting for WebSocket message (${label})`),
  });
  return JSON.parse(String(raw)) as T;
}

async function startReverseProxy(targetPort: number): Promise<{
  readonly port: number;
  readonly stats: { httpRequests: number; wsUpgrades: number; readonly hostsSeen: string[] };
  close(): Promise<void>;
}> {
  const stats = { httpRequests: 0, wsUpgrades: 0, hostsSeen: [] as string[] };
  let proxyPort = 0;

  const rewriteHeaders = (headers: Record<string, string | string[] | undefined>) => {
    const rewritten: Record<string, string | string[] | undefined> = { ...headers };
    // Simulate a remote Cloudflare Tunnel / reverse proxy forwarding requests with its own
    // non-canonical Host header whenever the caller addressed the proxy port directly.
    if (rewritten.host === `127.0.0.1:${proxyPort}`) {
      rewritten.host = "tunnel.remote.test";
    }
    if (typeof rewritten.host === "string") stats.hostsSeen.push(rewritten.host);
    return rewritten;
  };

  const server: HttpServer = createServer((req, res) => {
    stats.httpRequests += 1;
    const upstreamReq = httpRequest(
      {
        host: "127.0.0.1",
        port: targetPort,
        method: req.method ?? "GET",
        path: req.url ?? "/",
        headers: rewriteHeaders(req.headers),
      },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
        upstreamRes.pipe(res);
      },
    );
    upstreamReq.once("error", () => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    req.pipe(upstreamReq);
  });

  server.on("upgrade", (req, clientSocket, head) => {
    stats.wsUpgrades += 1;
    const upstreamReq = httpRequest({
      host: "127.0.0.1",
      port: targetPort,
      method: req.method ?? "GET",
      path: req.url ?? "/",
      headers: rewriteHeaders(req.headers),
    });
    upstreamReq.once("upgrade", (upstreamRes, upstreamSocket, upstreamHead) => {
      const headerLines = [
        `HTTP/${upstreamRes.httpVersion} ${upstreamRes.statusCode ?? 101} ${upstreamRes.statusMessage ?? "Switching Protocols"}`,
      ];
      for (let index = 0; index < upstreamRes.rawHeaders.length; index += 2) {
        headerLines.push(`${upstreamRes.rawHeaders[index]}: ${upstreamRes.rawHeaders[index + 1]}`);
      }
      clientSocket.write(`${headerLines.join("\r\n")}\r\n\r\n`);
      if (upstreamHead.length > 0) clientSocket.write(upstreamHead);
      if (head.length > 0) upstreamSocket.write(head);
      upstreamSocket.pipe(clientSocket);
      clientSocket.pipe(upstreamSocket);
      const closeBoth = () => {
        upstreamSocket.destroy();
        clientSocket.destroy();
      };
      upstreamSocket.once("error", closeBoth);
      clientSocket.once("error", closeBoth);
    });
    upstreamReq.once("response", (upstreamRes) => {
      const headerLines = [
        `HTTP/${upstreamRes.httpVersion} ${upstreamRes.statusCode ?? 502} ${upstreamRes.statusMessage ?? "Bad Gateway"}`,
      ];
      for (let index = 0; index < upstreamRes.rawHeaders.length; index += 2) {
        headerLines.push(`${upstreamRes.rawHeaders[index]}: ${upstreamRes.rawHeaders[index + 1]}`);
      }
      clientSocket.write(`${headerLines.join("\r\n")}\r\n\r\n`);
      upstreamRes.pipe(clientSocket);
      upstreamRes.once("error", () => clientSocket.destroy());
      clientSocket.once("error", () => upstreamRes.destroy());
    });
    upstreamReq.once("error", () => clientSocket.destroy());
    upstreamReq.end();
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Proxy did not bind TCP port");
  proxyPort = address.port;

  return {
    port: proxyPort,
    stats,
    close: () => closeHttpServerNow(server),
  };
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

async function exerciseMcpOverCredentialProxy(
  hostTransport: HostTransport,
  label: string,
): Promise<string> {
  const proxy = new CredentialProxy({
    hostTransport,
    routes: { "agent-tools": { token: () => runToken } },
  });
  const started = await proxy.start();
  try {
    const endpoint = started.urls["agent-tools"];
    const baseHeaders = {
      authorization: `Bearer ${started.secret}`,
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
    };

    const initResponse = await fetch(endpoint, {
      method: "POST",
      headers: baseHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: `dual-ingress-${label}`, version: "1.0.0" },
        },
      }),
    });
    expect(initResponse.status).toBe(200);
    const sessionId = initResponse.headers.get("mcp-session-id");
    expect(sessionId).toBeTruthy();

    const initializedResponse = await fetch(endpoint, {
      method: "POST",
      headers: {
        ...baseHeaders,
        "mcp-session-id": sessionId!,
        "mcp-protocol-version": "2025-11-25",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/initialized",
      }),
    });
    expect(initializedResponse.status).toBe(202);

    const callResponse = await fetch(endpoint, {
      method: "POST",
      headers: {
        ...baseHeaders,
        "mcp-session-id": sessionId!,
        "mcp-protocol-version": "2025-11-25",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "send_to_person",
          arguments: { message: `hello via ${label}` },
        },
      }),
    });
    expect(callResponse.status).toBe(200);
    const parsed = (await callResponse.json()) as {
      readonly jsonrpc: string;
      readonly id: number;
      readonly result: {
        readonly isError?: boolean;
        readonly structuredContent?: { readonly messageId: string };
      };
    };
    expect(parsed.jsonrpc).toBe("2.0");
    expect(parsed.id).toBe(2);
    expect(parsed.result.isError).not.toBe(true);
    expect(parsed.result.structuredContent?.messageId).toMatch(/^msg_/u);
    return parsed.result.structuredContent!.messageId;
  } finally {
    await proxy.close();
  }
}

describe("Dual-ingress Runner <-> Host integration", () => {
  const cleanups: (() => Promise<unknown>)[] = [];

  afterEach(async () => {
    await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
  });

  async function startDualIngressStack() {
    const tempRoot = await mkdtemp(join(tmpdir(), "opensteer-dual-ingress-"));
    cleanups.push(() => rm(tempRoot, { force: true, recursive: true }));

    // Poisoned canonicalOrigin on a guaranteed closed port: any accidental fallback
    // to canonicalOrigin immediately fails with ECONNREFUSED.
    const closedCanonicalPort = await allocateClosedPort();
    const poisonedCanonicalOrigin = `http://127.0.0.1:${closedCanonicalPort}`;

    const keyPair = generateKeyPairSync("ed25519");
    const deploymentId = createId("deployment");
    const hostInstanceId = createId("hostInstance");
    const discovery = signHostDiscovery(keyPair, {
      canonicalOrigin: poisonedCanonicalOrigin,
      deploymentId,
      hostInstanceId,
      hostKey: { algorithm: "Ed25519" },
      deploymentShape: { kind: "personal" },
    });
    const tokens = new SignedTokenService(keyPair, {
      deploymentId,
      hostInstanceId,
    });

    // Real verified plugin snapshot stored on disk and served by the canonical package store.
    const pluginFiles = [
      {
        path: "skills/dual-ingress-skill/SKILL.md",
        mode: 0o644,
        bytes: Buffer.from("---\nname: dual-ingress-skill\ndescription: Dual ingress test\n---\n"),
      },
    ];
    const pluginDigest = pluginSnapshotDigest(pluginFiles);
    const snapshotRoot = join(tempRoot, "plugin-snapshots");
    for (const file of pluginFiles) {
      const target = join(snapshotRoot, pluginDigest, file.path);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, file.bytes, { mode: file.mode });
    }
    const runnerId = createId("runner");
    const runnerBootId = `rbt_${randomUUID()}`;
    const runnerConnectionId = RunnerConnectionIdSchema.parse("rcn_" + randomUUID());
    const pluginPackageService = new ServerSources({
      snapshotDirectory: snapshotRoot,
      runner: { tokens },
      canFetchSnapshot: async () => false,
      sync: {
        isCurrent: ({ runnerId: id, bootId, connectionId }) =>
          id === runnerId && bootId === runnerBootId && connectionId === runnerConnectionId,
        versions: async () => [{ digest: pluginDigest }],
      },
    });

    // Real OpensteerMcpService supporting both Run callers and Connected-agent callers.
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
    cleanups.push(() => mcpService.close());

    // Attachment fixture with request counters to verify both downloads and 0-HTTP prune.
    const attachmentBytes = Buffer.from("dual-ingress attachment payload\n", "utf8");
    const attachmentRecord: ReadyAttachment = {
      id: createId("attachment"),
      threadId: runCaller.thread.id,
      uploaderId: runCaller.userId,
      messageId: createId("message"),
      name: "report.txt",
      mediaType: "text/plain",
      kind: "file",
      sizeBytes: attachmentBytes.byteLength,
      sha256: sha256Hex(attachmentBytes),
      width: null,
      height: null,
      state: "ready",
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    };
    const listAttachments = vi.fn(async (token: string) => {
      if (token !== runToken) throw new Error("Unauthorized");
      return { attachments: [attachmentRecord], nextCursor: null };
    });
    const contentForRun = vi.fn(async (token: string, attachmentId: string) => {
      if (token !== runToken || attachmentId !== attachmentRecord.id) {
        throw new Error("Not found");
      }
      return {
        bytes: attachmentBytes,
        metadata: {
          contentType: attachmentRecord.mediaType,
          etag: `"${attachmentRecord.sha256}"`,
        },
      };
    });

    // Real RunFileRelay for Runner <-> Host <-> Runner file transfers.
    const runFileRelay = new RunFileRelay();

    // Browser CDP bridge fixture wired into createHostServer's registerAgentCdpBridge.
    const browserSessionId = BrowserSessionIdSchema.parse(`bsn_${randomUUID()}`);
    const browserCdpCommands: string[] = [];
    const browserService = {
      agentBackend: vi.fn(async () => ({
        sessionId: browserSessionId,
        backend: "cdp",
        version: 1,
      })),
      attachCdpForAgent: vi.fn(async () => ({
        dispatch: async (command: { readonly method: string }) => {
          browserCdpCommands.push(command.method);
          return {
            result: Promise.resolve({ echoedMethod: command.method, via: "host-cdp-bridge" }),
          };
        },
        close: async () => undefined,
      })),
    } as unknown as HostServerDependencies["browser"];

    const browserSourceAccept = vi.fn((socket: WebSocket) => socket.close(1000, "accepted"));

    const app = await createHostServer(
      hostServerTestDependencies({
        agentTools: mcpService,
        attachments: {
          listForRun: listAttachments,
          contentForRun,
        } as unknown as HostServerDependencies["attachments"],
        browser: browserService,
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
        discovery,
        integrations: {
          ...hostServerTestDependencies().integrations,
          skills: pluginPackageService,
        },
        runFiles: runFileRelay,
        runToolTokens: {
          authenticateExecution: async (token: string) => {
            if (token !== runToken) throw new Error("Unauthorized");
            return { claims: runCaller.claims, lineage: null };
          },
          reauthorize: async () => undefined,
        } as unknown as HostServerDependencies["runToolTokens"],
        runners: {
          disconnect: () => undefined,
          isRunnerConnected: () => false,
        } as unknown as HostServerDependencies["runners"],
        runnerAuthenticator: {
          issueChallenge: () => ({
            type: "host.challenge",
            challengeId: `chl_${randomUUID()}`,
            nonce: "n".repeat(32),
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          }),
          authenticate: vi.fn(async () => {
            throw new Error("Unexpected authenticate");
          }),
        } as unknown as HostServerDependencies["runnerAuthenticator"],
      }),
    );
    cleanups.push(() => app.close());

    await app.listen({ host: "127.0.0.1", port: 0 });
    const hostAddress = app.server.address();
    if (!hostAddress || typeof hostAddress === "string") {
      throw new Error("Host did not bind TCP port");
    }
    const hostPort = hostAddress.port;
    const proxy = await startReverseProxy(hostPort);
    cleanups.push(() => proxy.close());

    const loopbackTransport = createHostTransport({
      hostOrigin: new URL(`http://127.0.0.1:${hostPort}`),
      mode: "development",
    });
    const proxiedTransport = createHostTransport({
      hostOrigin: new URL(`http://127.0.0.1:${proxy.port}`),
      mode: "development",
    });

    return {
      attachmentBytes,
      attachmentRecord,
      browserCdpCommands,
      browserSessionId,
      browserSourceAccept,
      closedCanonicalPort,
      contentForRun,
      hostPort,
      listAttachments,
      loopbackTransport,
      pluginDigest,
      pluginPackageService,
      poisonedCanonicalOrigin,
      proxiedTransport,
      proxy,
      runCaller,
      runFileRelay,
      runnerBootId,
      runnerConnectionId,
      runnerId,
      sendToPerson,
      tempRoot,
    };
  }

  it("serves both a loopback Runner and a proxied remote Runner simultaneously with poisoned canonicalOrigin", async () => {
    const stack = await startDualIngressStack();

    // 1. /internal/v1/runners WebSocket upgrade succeeds on both origins without Origin header.
    for (const [label, transport] of [
      ["loopback", stack.loopbackTransport],
      ["proxied", stack.proxiedTransport],
    ] as const) {
      const ws = transport.webSocket(hostInternalRoutePaths.runners);
      try {
        const challenge = await waitForWsJson<HostToRunnerMessage>(ws, `${label} challenge`);
        expect(challenge.type).toBe("host.challenge");
      } finally {
        ws.close();
      }
    }

    // 2. Background plugin sync through BOTH origins, then pure disk resolution via resolveCachedRunPlugins.
    const syncToken = stack.pluginPackageService.issueRunnerSyncToken({
      runnerId: stack.runnerId,
      bootId: stack.runnerBootId,
      connectionId: stack.runnerConnectionId,
    });
    const syncFrame = HostPluginsSyncSchema.parse({
      type: "host.plugins.sync",
      manifestId: randomUUID(),
      chunkIndex: 0,
      chunkCount: 1,
      bootId: stack.runnerBootId,
      connectionGeneration: 1,
      connectionId: stack.runnerConnectionId,
      connectionLeaseId: `rls_${randomUUID()}`,
      runnerId: stack.runnerId,
      versions: [{ digest: stack.pluginDigest, name: "dual", pluginId: "dual" }],
      ...syncToken,
    });
    for (const [label, transport] of [
      ["loopback", stack.loopbackTransport],
      ["proxied", stack.proxiedTransport],
    ] as const) {
      const stateDirectory = join(stack.tempRoot, `plugin-state-${label}`);
      const manager = new PluginSyncManager({
        hostTransport: transport,
        stateDirectory,
        requestSync: () => undefined,
      });
      cleanups.push(() => manager.close());
      manager.apply(syncFrame);
      await vi.waitFor(async () => {
        const resolved = await resolveCachedRunPlugins({
          plan: {
            versions: [{ digest: stack.pluginDigest, name: "dual", pluginId: "dual" }],
          },
          stateDirectory,
        });
        expect(resolved.missing).toEqual([]);
        expect(resolved.skills.map((skill) => skill.fullName)).toEqual(["dual:dual-ingress-skill"]);
      });
    }

    // 3. Real Run MCP execution (initialize + notifications/initialized + tools/call) through
    //    CredentialProxy on BOTH origins, proving non-canonical Host headers do not 403.
    await exerciseMcpOverCredentialProxy(stack.loopbackTransport, "loopback");
    await exerciseMcpOverCredentialProxy(stack.proxiedTransport, "proxied");
    expect(stack.sendToPerson).toHaveBeenCalledTimes(2);

    // 4. Attachment download via AttachmentCache on BOTH origins + synchronous prune on
    //    { inventory: [], complete: true } with ZERO HTTP requests.
    for (const [label, transport] of [
      ["loopback", stack.loopbackTransport],
      ["proxied", stack.proxiedTransport],
    ] as const) {
      const cache = new AttachmentCache({
        root: join(stack.tempRoot, `attachments-${label}`),
        hostTransport: transport,
      });
      const prepared = await cache.prepare({
        threadId: stack.runCaller.thread.id,
        signal: new AbortController().signal,
        token: () => runToken,
        inventory: { inventory: [stack.attachmentRecord], complete: true },
        required: new Set([stack.attachmentRecord.id]),
      });
      const resolved = prepared.get(stack.attachmentRecord.id);
      expect(resolved).toBeDefined();
      expect(await readFile(resolved!.path)).toEqual(stack.attachmentBytes);

      const listCallsBefore = stack.listAttachments.mock.calls.length;
      const contentCallsBefore = stack.contentForRun.mock.calls.length;
      const pruned = await cache.prepare({
        threadId: stack.runCaller.thread.id,
        signal: new AbortController().signal,
        token: () => runToken,
        inventory: { inventory: [], complete: true },
        required: new Set(),
      });
      expect(pruned.size).toBe(0);
      expect(existsSync(resolved!.path)).toBe(false);
      // Zero HTTP requests were made during the empty complete-inventory prune.
      expect(stack.listAttachments.mock.calls.length).toBe(listCallsBefore);
      expect(stack.contentForRun.mock.calls.length).toBe(contentCallsBefore);
    }

    // 5. Run file transfer via RunFiles -> /v1/runner/file-transfers/:id through the proxied origin.
    const sourceFiles = new RunFiles({
      dataDirectory: join(stack.tempRoot, "run-files-source"),
      helperBinary: process.execPath,
      hostTransport: stack.loopbackTransport,
    });
    const targetFiles = new RunFiles({
      dataDirectory: join(stack.tempRoot, "run-files-target"),
      helperBinary: process.execPath,
      hostTransport: stack.proxiedTransport,
    });
    const transferHandle = stack.runFileRelay.open();
    const transferPayload = randomBytes(128 * 1_024);
    const exportDir = join(stack.tempRoot, "run-files-export");
    const uploadPromise = sourceFiles.upload(
      transferHandle.upload,
      {
        body: Readable.from([transferPayload]),
        name: "proxied-transfer.bin",
        size: transferPayload.byteLength,
      },
      new AbortController().signal,
    );
    const downloaded = await targetFiles.download(
      transferHandle.download,
      new AbortController().signal,
    );
    const installedPath = await targetFiles.install(
      downloaded,
      exportDir,
      new AbortController().signal,
    );
    await uploadPromise;
    expect(sha256Hex(await readFile(installedPath))).toBe(sha256Hex(transferPayload));

    // 6. Browser CDP relay through the proxied origin (HTTP backend negotiation + WS CDP command).
    const cdpRelay = new BrowserCdpRelay({
      hostTransport: stack.proxiedTransport,
      mode: "run",
      token: () => runToken,
    });
    cleanups.push(() => cdpRelay.close());
    const cdpBaseUrl = await cdpRelay.start();
    const backendUrl = `${cdpBaseUrl.replace(/^ws:/u, "http:")}/backend/${stack.browserSessionId}`;
    const backendRes = await fetch(backendUrl);
    expect(backendRes.status).toBe(200);
    expect(await backendRes.json()).toEqual({
      sessionId: stack.browserSessionId,
      backend: "cdp",
      version: 1,
    });

    const cdpClient = await attemptWebSocketUpgrade(`${cdpBaseUrl}/${stack.browserSessionId}`);
    expect(cdpClient.upgraded).toBe(true);
    if (cdpClient.upgraded) {
      try {
        cdpClient.socket.send(JSON.stringify({ id: 7, method: "Runtime.evaluate", params: {} }));
        const reply = await waitForWsJson<{
          readonly id: number;
          readonly result: { readonly echoedMethod: string; readonly via: string };
        }>(cdpClient.socket, "cdp reply");
        expect(reply).toEqual({
          id: 7,
          result: { echoedMethod: "Runtime.evaluate", via: "host-cdp-bridge" },
        });
      } finally {
        cdpClient.socket.close();
      }
    }
    expect(stack.browserCdpCommands).toEqual(["Runtime.evaluate"]);

    // Confirm traffic actually traversed the reverse proxy with rewritten non-canonical Host.
    expect(stack.proxy.stats.httpRequests).toBeGreaterThan(0);
    expect(stack.proxy.stats.wsUpgrades).toBeGreaterThan(0);
    expect(stack.proxy.stats.hostsSeen).toContain("tunnel.remote.test");
  });

  it("enforces the Origin-only security boundary and both carve-outs on both loopback and proxied origins", async () => {
    const stack = await startDualIngressStack();
    const origins = [
      { label: "loopback", port: stack.hostPort },
      { label: "proxied", port: stack.proxy.port },
    ] as const;

    for (const { port } of origins) {
      // HTTP internal/runner routes refuse any Origin with 403 + cache-control: no-store.
      for (const route of [
        { method: "POST", path: hostInternalRoutePaths.mcp, body: "{}" },
        { method: "GET", path: "/v1/runner/attachments" },
      ]) {
        for (const origin of refusedOrigins) {
          const refused = await rawHttpRequest({
            port,
            method: route.method,
            path: route.path,
            headers: {
              origin,
              authorization: `Bearer ${runToken}`,
              ...(route.body
                ? {
                    "content-type": "application/json",
                    accept: "application/json, text/event-stream",
                  }
                : {}),
            },
            ...(route.body ? { body: route.body } : {}),
          });
          expect(refused.statusCode).toBe(403);
          expect(refused.headers["cache-control"]).toBe("no-store");
        }
      }

      // WebSocket routes (Fastify WS + raw http.Server upgrade routes) refuse any Origin with 403.
      for (const wsPath of [
        hostInternalRoutePaths.runners,
        hostInternalRoutePaths.shellConnect,
        hostInternalRoutePaths.mediaUplink,
      ]) {
        const wsUrl = `ws://127.0.0.1:${port}${wsPath}`;
        for (const origin of refusedOrigins) {
          const refused = await attemptWebSocketUpgrade(wsUrl, { origin });
          expect(refused.upgraded).toBe(false);
          if (!refused.upgraded) {
            expect(refused.statusCode).toBe(403);
            expect(refused.headers["cache-control"]).toBe("no-store");
          }
        }
      }

      // Carve-out 1: chrome-extension://... on browser-source HTTP preflight and WS connect.
      const preflightAllowed = await rawHttpRequest({
        port,
        method: "OPTIONS",
        path: hostInternalRoutePaths.browserSourcePairChallenge,
        headers: { origin: validExtensionOrigin },
      });
      expect(preflightAllowed.statusCode).toBe(204);
      expect(preflightAllowed.headers["access-control-allow-origin"]).toBe(validExtensionOrigin);

      const preflightRefused = await rawHttpRequest({
        port,
        method: "OPTIONS",
        path: hostInternalRoutePaths.browserSourcePairChallenge,
        headers: { origin: "https://evil.example" },
      });
      expect(preflightRefused.statusCode).toBe(403);
      expect(preflightRefused.headers["cache-control"]).toBe("no-store");

      const extUpgrade = await attemptWebSocketUpgrade(
        `ws://127.0.0.1:${port}${hostInternalRoutePaths.browserSourceConnect}`,
        { origin: validExtensionOrigin },
      );
      expect(extUpgrade.upgraded).toBe(true);
      if (extUpgrade.upgraded) extUpgrade.socket.close();

      // Carve-out 2: connected-agent bearer on /internal/v1/mcp bypasses runner-ingress so
      // OpensteerMcpService performs its own canonical Host/Origin validation.
      const initBody = JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "dual-ingress-connected-agent", version: "1.0.0" },
        },
      });
      const canonicalHost = `127.0.0.1:${stack.closedCanonicalPort}`;
      const allowedConnected = await rawHttpRequest({
        port,
        method: "POST",
        path: hostInternalRoutePaths.mcp,
        headers: {
          host: canonicalHost,
          origin: stack.poisonedCanonicalOrigin,
          authorization: `Bearer ${connectionToken}`,
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
        },
        body: initBody,
      });
      expect(allowedConnected.statusCode).toBe(200);

      const refusedConnectedOrigin = await rawHttpRequest({
        port,
        method: "POST",
        path: hostInternalRoutePaths.mcp,
        headers: {
          host: canonicalHost,
          origin: "https://evil.example",
          authorization: `Bearer ${connectionToken}`,
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
        },
        body: initBody,
      });
      expect(refusedConnectedOrigin.statusCode).toBe(403);
      expect(JSON.parse(refusedConnectedOrigin.body)).toMatchObject({
        jsonrpc: "2.0",
        error: { message: "MCP request Origin is not allowed" },
      });
    }
    expect(stack.browserSourceAccept).toHaveBeenCalledTimes(2);
  });
});
