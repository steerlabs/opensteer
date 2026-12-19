import { spawnSupervised } from "@opensteer/harness";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import {
  createAcpMcpOverAcpBridge,
  ensureAcpMcpStdioBridgeScript,
  negotiateAcpMcpServers,
  runAcpMcpStdioBridge,
} from "./mcp-bridge.js";
import { createAcpProtocolClient } from "./protocol.js";
import { createAcpClientTerminals } from "./terminals.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function startMockMcpServer() {
  const received: Array<{
    readonly auth: string | undefined;
    readonly body: unknown;
    readonly method: string | undefined;
    readonly protocolVersion: string | undefined;
    readonly sessionId: string | undefined;
  }> = [];

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : undefined;
      received.push({
        auth: req.headers.authorization,
        body,
        method: req.method,
        protocolVersion:
          typeof req.headers["mcp-protocol-version"] === "string"
            ? req.headers["mcp-protocol-version"]
            : undefined,
        sessionId:
          typeof req.headers["mcp-session-id"] === "string"
            ? req.headers["mcp-session-id"]
            : undefined,
      });

      if (req.method === "DELETE") {
        res.writeHead(204);
        res.end();
        return;
      }

      if (body?.method === "initialize") {
        res.writeHead(200, {
          "content-type": "application/json",
          "mcp-session-id": "mcp-sess-1",
        });
        res.end(
          JSON.stringify({
            id: body.id,
            jsonrpc: "2.0",
            result: {
              capabilities: { tools: {} },
              protocolVersion: "2025-06-18",
              serverInfo: { name: "opensteer", version: "1.0.0" },
            },
          }),
        );
        return;
      }

      if (body?.method === "notifications/initialized") {
        res.writeHead(202, { "mcp-session-id": "mcp-sess-1" });
        res.end();
        return;
      }

      if (body?.method === "tools/call") {
        // Respond via SSE stream to prove both JSON and SSE parsing work.
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "mcp-session-id": "mcp-sess-1",
        });
        const payload = JSON.stringify({
          id: body.id,
          jsonrpc: "2.0",
          result: {
            content: [{ text: "tool-ok", type: "text" }],
            structuredContent: { ok: true },
          },
        });
        res.end(`event: message\ndata: ${payload}\n\n`);
        return;
      }

      res.writeHead(500, { "content-type": "text/plain" });
      res.end("boom");
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    received,
    url: `http://127.0.0.1:${port}/mcp`,
  };
}

afterEach(async () => {
  await Promise.allSettled(
    tempDirs.splice(0).map((dir) => rm(dir, { force: true, recursive: true })),
  );
});

describe("3-tier ACP MCP negotiation, stdio bridge, MCP-over-ACP, and client terminals", () => {
  it("negotiates MCP-over-ACP -> HTTP -> stdio bridge based on agentCapabilities.mcpCapabilities", async () => {
    const dir = await makeTempDir("acp-mcp-tier-");

    // Tier 1: MCP-over-ACP
    const tier1 = await negotiateAcpMcpServers({
      authorization: "Bearer tok-1",
      bridgeDirectory: dir,
      endpoint: "http://127.0.0.1:9999/mcp",
      inspection: { agentCapabilities: { mcpCapabilities: { acp: true, http: true } } },
    });
    expect(tier1).toEqual({
      servers: [{ name: "opensteer", serverId: "opensteer", type: "acp" }],
      transport: "acp",
    });

    // Tier 2: HTTP MCP (when advertised)
    const tier2 = await negotiateAcpMcpServers({
      authorization: "Bearer tok-2",
      bridgeDirectory: dir,
      endpoint: "http://127.0.0.1:9999/mcp",
      inspection: { agentCapabilities: { mcpCapabilities: { http: true } } },
    });
    expect(tier2).toEqual({
      servers: [
        {
          headers: [{ name: "Authorization", value: "Bearer tok-2" }],
          name: "opensteer",
          type: "http",
          url: "http://127.0.0.1:9999/mcp",
        },
      ],
      transport: "http",
    });

    // Tier 2 override: acceptsUnadvertisedHttpMcp
    const tier2Unadvertised = await negotiateAcpMcpServers({
      acceptsUnadvertisedHttpMcp: true,
      authorization: "Bearer tok-u",
      bridgeDirectory: dir,
      endpoint: "http://127.0.0.1:9999/mcp",
      inspection: { agentCapabilities: {} },
    });
    expect(tier2Unadvertised.transport).toBe("http");

    // Tier 3: Stdio bridge fallback when neither acp nor http is advertised
    const tier3 = await negotiateAcpMcpServers({
      authorization: "Bearer tok-3",
      bridgeDirectory: dir,
      endpoint: "http://127.0.0.1:9999/mcp",
      inspection: { agentCapabilities: {} },
    });
    expect(tier3.transport).toBe("stdio");
    expect(tier3.servers).toEqual([
      {
        args: [expect.stringContaining("opensteer-acp-mcp-bridge-")],
        command: process.execPath,
        env: [
          { name: "ELECTRON_RUN_AS_NODE", value: "1" },
          { name: "OPENSTEER_ACP_MCP_ENDPOINT", value: "http://127.0.0.1:9999/mcp" },
          { name: "OPENSTEER_ACP_MCP_AUTHORIZATION", value: "Bearer tok-3" },
        ],
        name: "opensteer",
      },
    ]);
  });

  it("bridges stdio JSON-RPC to Runner HTTP/SSE MCP endpoint via runAcpMcpStdioBridge", async () => {
    const server = await startMockMcpServer();
    try {
      const input = new PassThrough();
      const lines: string[] = [];
      const done = runAcpMcpStdioBridge({
        authorization: "Bearer secret-token",
        endpoint: server.url,
        input,
        output: { write: (chunk: string) => lines.push(chunk) },
      });

      input.write(
        `${JSON.stringify({ id: 1, jsonrpc: "2.0", method: "initialize", params: {} })}\n`,
      );
      input.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
      input.write(
        `${JSON.stringify({ id: 2, jsonrpc: "2.0", method: "tools/call", params: { arguments: {}, name: "ping" } })}\n`,
      );
      input.write("not valid json\n");
      input.write(`${JSON.stringify({ id: 3, jsonrpc: "2.0", method: "unknown/fail" })}\n`);
      input.end();

      await done;

      const parsed = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(parsed).toContainEqual(
        expect.objectContaining({
          id: 1,
          result: expect.objectContaining({ protocolVersion: "2025-06-18" }),
        }),
      );
      expect(parsed).toContainEqual(
        expect.objectContaining({
          id: 2,
          result: expect.objectContaining({ structuredContent: { ok: true } }),
        }),
      );
      expect(parsed).toContainEqual({
        error: { code: -32700, message: "Parse error" },
        id: null,
        jsonrpc: "2.0",
      });
      expect(parsed).toContainEqual({
        error: { code: -32603, message: "Opensteer MCP endpoint responded with HTTP 500." },
        id: 3,
        jsonrpc: "2.0",
      });

      // Verify Bearer auth, mcp-session-id, mcp-protocol-version propagation, and DELETE on EOF.
      const toolReq = server.received.find(
        (entry) => (entry.body as { method?: string } | undefined)?.method === "tools/call",
      );
      expect(toolReq).toMatchObject({
        auth: "Bearer secret-token",
        protocolVersion: "2025-06-18",
        sessionId: "mcp-sess-1",
      });
      expect(server.received.at(-1)).toMatchObject({
        auth: "Bearer secret-token",
        method: "DELETE",
        sessionId: "mcp-sess-1",
      });
    } finally {
      await server.close();
    }
  });

  it("executes the materialized standalone stdio bridge script end-to-end as a child process", async () => {
    const dir = await makeTempDir("acp-bridge-script-");
    const server = await startMockMcpServer();
    try {
      const scriptPath = await ensureAcpMcpStdioBridgeScript(dir);
      const child = spawnSupervised({
        args: [scriptPath],
        cwd: dir,
        environment: {
          ELECTRON_RUN_AS_NODE: "1",
          OPENSTEER_ACP_MCP_AUTHORIZATION: "Bearer child-tok",
          OPENSTEER_ACP_MCP_ENDPOINT: server.url,
          PATH: process.env.PATH ?? "",
        },
        executable: process.execPath,
        output: "raw",
      });

      child.child.stdin.write(
        `${JSON.stringify({ id: 10, jsonrpc: "2.0", method: "initialize", params: {} })}\n` +
          `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n` +
          `${JSON.stringify({ id: 11, jsonrpc: "2.0", method: "tools/call", params: { name: "ping" } })}\n`,
      );
      child.child.stdin.end();

      let rawStdout = "";
      for await (const chunk of child.stdout) {
        rawStdout += chunk.toString("utf8");
      }
      const exit = await child.exited;
      expect(exit.code).toBe(0);

      const responses = rawStdout
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(responses).toHaveLength(2);
      expect(responses[0]).toMatchObject({
        id: 10,
        result: { protocolVersion: "2025-06-18" },
      });
      expect(responses[1]).toMatchObject({
        id: 11,
        result: { structuredContent: { ok: true } },
      });
      expect(server.received.some((entry) => entry.method === "DELETE")).toBe(true);
    } finally {
      await server.close();
    }
  });

  it("routes MCP-over-ACP (mcp/connect, mcp/message, mcp/disconnect) over an ACP connection", async () => {
    const dir = await makeTempDir("acp-over-acp-");
    const server = await startMockMcpServer();
    const bridge = createAcpMcpOverAcpBridge({
      authorization: "Bearer acp-tok",
      endpoint: server.url,
    });
    const script = join(dir, "acp-mcp-agent.mjs");
    await writeFile(
      script,
      `
import { createInterface } from "node:readline";
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n");
let promptId, connId;
createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === undefined) {
    if (msg.id === "c1") {
      connId = msg.result.connectionId;
      send({ id: "m1", method: "mcp/message", params: { connectionId: connId, method: "initialize", params: {} } });
    } else if (msg.id === "m1") {
      send({ method: "mcp/message", params: { connectionId: connId, method: "notifications/initialized" } });
      send({ id: "m2", method: "mcp/message", params: { connectionId: connId, method: "tools/call", params: { name: "ping" } } });
    } else if (msg.id === "m2") {
      send({ id: "d1", method: "mcp/disconnect", params: { connectionId: connId } });
      send({ id: promptId, result: { stopReason: JSON.stringify(msg.result) } });
    }
    return;
  }
  if (msg.method === "initialize") {
    return send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { acp: true } }, authMethods: [] } });
  }
  if (msg.method === "session/prompt") {
    promptId = msg.id;
    return send({ id: "c1", method: "mcp/connect", params: { serverId: "opensteer" } });
  }
  if (msg.id !== undefined) send({ id: msg.id, result: {} });
});
`,
    );

    const proc = spawnSupervised({
      args: [script],
      cwd: dir,
      environment: { PATH: process.env.PATH ?? "" },
      executable: process.execPath,
      output: "raw",
    });
    const client = createAcpProtocolClient({
      handlers: {
        elicitation: async () => ({ action: "decline" }),
        mcp: bridge,
        permission: async () => null,
        readTextFile: async () => "",
        update: () => undefined,
      },
      process: proc,
      version: 1,
    });
    try {
      await client.initialize({
        capabilities: { elicitation: false, fileSystem: "none", terminal: false },
        deadlineMs: 5_000,
        info: { name: "opensteer", version: "1.0.0" },
        signal: AbortSignal.timeout(5_000),
      });
      const result = await client.prompt(
        "s1",
        [{ text: "call mcp", type: "text" }],
        AbortSignal.timeout(5_000),
      );
      expect(JSON.parse(result.stopReason)).toMatchObject({ structuredContent: { ok: true } });
    } finally {
      client.close();
      await bridge.dispose();
      await proc.terminate(200);
      await proc.exited;
      await server.close();
    }
  });

  it("manages ACP client terminals (create, output, wait_for_exit, kill, release) and strips bridge env secrets", async () => {
    const dir = await makeTempDir("acp-terminals-");
    const terminals = createAcpClientTerminals({
      defaultCwd: dir,
      environment: {
        OPENSTEER_ACP_MCP_AUTHORIZATION: "Bearer super-secret",
        PATH: process.env.PATH ?? "",
      },
      shellCommands: false,
    });
    try {
      const { terminalId } = await terminals.create({
        args: [
          "-e",
          "process.stdout.write('secret=' + (process.env.OPENSTEER_ACP_MCP_AUTHORIZATION || 'stripped'));",
        ],
        command: process.execPath,
        sessionId: "sess-1",
      });
      const exitStatus = await terminals.waitForExit({ sessionId: "sess-1", terminalId });
      expect(exitStatus).toEqual({ exitCode: 0, signal: null });
      const out = await terminals.output({ sessionId: "sess-1", terminalId });
      expect(out.output).toBe("secret=stripped");
      expect(out.truncated).toBe(false);
      await terminals.release({ sessionId: "sess-1", terminalId });
      await expect(terminals.output({ sessionId: "sess-1", terminalId })).rejects.toMatchObject({
        code: -32602,
      });
    } finally {
      await terminals.dispose();
    }
  });
});
