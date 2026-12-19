import { createHash, randomUUID } from "node:crypto";
import { mkdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RequestError } from "@agentclientprotocol/sdk";
import { isRecord } from "@opensteer/shared/isRecord";
import { nodeErrorCode } from "@opensteer/shared/nodeError";
import type { AcpInspectionSnapshot } from "./types.js";

export interface AcpHttpMcpServer {
  readonly headers: readonly { readonly name: string; readonly value: string }[];
  readonly name: string;
  readonly type: "http";
  readonly url: string;
}

export interface AcpStdioMcpServer {
  readonly args: readonly string[];
  readonly command: string;
  readonly env: readonly { readonly name: string; readonly value: string }[];
  readonly name: string;
  readonly type?: "stdio";
}

export interface AcpOverAcpMcpServer {
  readonly name: string;
  readonly serverId: string;
  readonly type: "acp";
}

export type AcpMcpServer = AcpHttpMcpServer | AcpStdioMcpServer | AcpOverAcpMcpServer;

export interface AcpMcpOverAcpHandlers {
  readonly connect: (params: { readonly serverId: string }) => Promise<{
    readonly connectionId: string;
  }>;
  readonly message: (params: {
    readonly connectionId: string;
    readonly method: string;
    readonly params?: unknown;
  }) => Promise<unknown>;
  readonly notification: (params: {
    readonly connectionId: string;
    readonly method: string;
    readonly params?: unknown;
  }) => Promise<void>;
  readonly disconnect: (params: {
    readonly connectionId: string;
  }) => Promise<Record<string, never>>;
}

export interface AcpMcpOverAcpBridge extends AcpMcpOverAcpHandlers {
  readonly dispose: () => Promise<void>;
}

const maxMcpOverAcpConnections = 16;
const maxMcpOverAcpPayloadBytes = 8 * 1_024 * 1_024;
const disconnectTimeoutMs = 5_000;

function asEnvelope(value: unknown): Readonly<Record<string, unknown>> | null {
  return isRecord(value) ? value : null;
}

function protocolVersionOf(envelope: unknown): string | null {
  const result = asEnvelope(asEnvelope(envelope)?.result);
  const version = result?.protocolVersion;
  return typeof version === "string" && version.length > 0 ? version : null;
}

function rpcErrorMessage(error: unknown): string {
  if (!isRecord(error)) return "The MCP server returned an error.";
  return typeof error.message === "string" && error.message.length > 0
    ? error.message
    : "The MCP server returned an error.";
}

/**
 * Parses an MCP Streamable HTTP response body (either `application/json` or
 * `text/event-stream` SSE frames) into JSON-RPC envelopes.
 */
export async function readMcpHttpResponsePayloads(response: Response): Promise<unknown[]> {
  if (response.status === 202 || response.status === 204) {
    await response.body?.cancel().catch(() => undefined);
    return [];
  }
  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
  const body = await response.text();
  if (!body.trim()) return [];
  if (contentType.includes("text/event-stream")) {
    const envelopes: unknown[] = [];
    let dataLines: string[] = [];
    const flush = () => {
      if (dataLines.length === 0) return;
      const payload = dataLines.join("\n").trim();
      dataLines = [];
      if (!payload) return;
      const parsed: unknown = JSON.parse(payload);
      if (Array.isArray(parsed)) envelopes.push(...parsed);
      else envelopes.push(parsed);
    };
    for (const rawLine of body.split(/\r?\n/u)) {
      if (rawLine === "") {
        flush();
      } else if (rawLine.startsWith("data:")) {
        const value = rawLine.slice(5);
        dataLines.push(value.startsWith(" ") ? value.slice(1) : value);
      }
    }
    flush();
    return envelopes;
  }
  const parsed: unknown = JSON.parse(body);
  return Array.isArray(parsed) ? parsed : [parsed];
}

interface McpOverAcpConnection {
  nextRequestId: number;
  protocolVersion: string | null;
  queue: Promise<void>;
  sessionId: string | null;
}

/**
 * Client-side MCP-over-ACP bridge forwarding `mcp/connect`, `mcp/message`, and
 * `mcp/disconnect` JSON-RPC calls from an ACP agent to Opensteer's local Runner
 * HTTP MCP endpoint with Bearer authentication.
 */
export function createAcpMcpOverAcpBridge(options: {
  readonly authorization: string;
  readonly endpoint: string;
  readonly fetchImplementation?: typeof fetch;
  readonly serverId?: string;
}): AcpMcpOverAcpBridge {
  const fetchImpl = options.fetchImplementation ?? fetch;
  const expectedServerId = options.serverId ?? "opensteer";
  const connections = new Map<string, McpOverAcpConnection>();
  let disposed = false;

  const requireConnection = (connectionId: string): McpOverAcpConnection => {
    const connection = connections.get(connectionId);
    if (!connection) {
      throw new RequestError(-32602, `Unknown MCP-over-ACP connection "${connectionId}".`);
    }
    return connection;
  };

  const serializeUntilNegotiated = async <T>(
    connection: McpOverAcpConnection,
    run: () => Promise<T>,
  ): Promise<T> => {
    if (connection.protocolVersion !== null) return run();
    const previous = connection.queue;
    let release!: () => void;
    connection.queue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await run();
    } finally {
      release();
    }
  };

  const send = async (
    connection: McpOverAcpConnection,
    payload: Record<string, unknown>,
  ): Promise<unknown[]> => {
    if (disposed) {
      throw new RequestError(-32603, "MCP-over-ACP bridge has been closed.");
    }
    return serializeUntilNegotiated(connection, async () => {
      const serialized = JSON.stringify(payload);
      if (Buffer.byteLength(serialized, "utf8") > maxMcpOverAcpPayloadBytes) {
        throw new RequestError(-32602, "MCP-over-ACP message exceeds 8 MiB.");
      }
      const headers: Record<string, string> = {
        accept: "application/json, text/event-stream",
        authorization: options.authorization,
        "content-type": "application/json",
        ...(connection.sessionId !== null ? { "mcp-session-id": connection.sessionId } : {}),
        ...(connection.protocolVersion !== null
          ? { "mcp-protocol-version": connection.protocolVersion }
          : {}),
      };
      const response = await fetchImpl(options.endpoint, {
        body: serialized,
        headers,
        method: "POST",
      });
      connection.sessionId = response.headers.get("mcp-session-id") ?? connection.sessionId;
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new RequestError(
          -32603,
          `Opensteer MCP endpoint responded with HTTP ${response.status}.`,
        );
      }
      const envelopes = await readMcpHttpResponsePayloads(response);
      for (const envelope of envelopes) {
        connection.protocolVersion = protocolVersionOf(envelope) ?? connection.protocolVersion;
      }
      return envelopes;
    });
  };

  const disconnectOne = async (connectionId: string): Promise<Record<string, never>> => {
    const connection = requireConnection(connectionId);
    connections.delete(connectionId);
    try {
      await serializeUntilNegotiated(connection, async () => {
        const sessionId = connection.sessionId;
        if (sessionId === null) return;
        const response = await fetchImpl(options.endpoint, {
          headers: {
            authorization: options.authorization,
            "mcp-session-id": sessionId,
            ...(connection.protocolVersion !== null
              ? { "mcp-protocol-version": connection.protocolVersion }
              : {}),
          },
          method: "DELETE",
          signal: AbortSignal.timeout(disconnectTimeoutMs),
        });
        await response.body?.cancel().catch(() => undefined);
        if (!response.ok && response.status !== 404) {
          throw new RequestError(
            -32603,
            `Opensteer MCP endpoint rejected disconnect with HTTP ${response.status}.`,
          );
        }
      });
    } catch (error) {
      if (!disposed) connections.set(connectionId, connection);
      throw error;
    }
    return {};
  };

  return {
    async connect({ serverId }) {
      if (disposed) {
        throw new RequestError(-32603, "MCP-over-ACP bridge has been closed.");
      }
      if (serverId !== expectedServerId) {
        throw new RequestError(-32602, `Unknown ACP MCP server "${serverId}".`);
      }
      if (connections.size >= maxMcpOverAcpConnections) {
        throw new RequestError(-32603, "Too many MCP-over-ACP connections.");
      }
      const connectionId = `opensteer-mcp-${randomUUID()}`;
      connections.set(connectionId, {
        nextRequestId: 0,
        protocolVersion: null,
        queue: Promise.resolve(),
        sessionId: null,
      });
      return { connectionId };
    },
    async message({ connectionId, method, params }) {
      const connection = requireConnection(connectionId);
      const id = ++connection.nextRequestId;
      const envelopes = await send(connection, {
        id,
        jsonrpc: "2.0",
        method,
        ...(params !== undefined && params !== null ? { params } : {}),
      });
      const matched = asEnvelope(envelopes.find((entry) => asEnvelope(entry)?.id === id));
      if (!matched) {
        throw new RequestError(-32603, "MCP server did not return a matching response.");
      }
      if (matched.error !== undefined) {
        const err = asEnvelope(matched.error);
        const code = typeof err?.code === "number" ? err.code : -32603;
        throw new RequestError(code, rpcErrorMessage(matched.error), err?.data);
      }
      return matched.result ?? null;
    },
    async notification({ connectionId, method, params }) {
      const connection = requireConnection(connectionId);
      await send(connection, {
        jsonrpc: "2.0",
        method,
        ...(params !== undefined && params !== null ? { params } : {}),
      });
    },
    disconnect: ({ connectionId }) => disconnectOne(connectionId),
    async dispose() {
      disposed = true;
      const ids = [...connections.keys()];
      await Promise.allSettled(ids.map((id) => disconnectOne(id)));
    },
  };
}

export interface AcpMcpStdioBridgeOptions {
  readonly authorization: string;
  readonly endpoint: string;
  readonly fetchImplementation?: typeof fetch;
  readonly input: AsyncIterable<Buffer | Uint8Array | string>;
  readonly output: { write(chunk: string): unknown };
}

/**
 * Runs a newline-delimited JSON-RPC 2.0 stdio bridge to Opensteer's Streamable
 * HTTP MCP endpoint. Matches T3 Code's `runAcpMcpStdioBridge` behavior:
 * - Serializes `initialize` and `notifications/initialized` before subsequent requests
 * - Propagates `Authorization`, `mcp-session-id`, and `mcp-protocol-version`
 * - Parses both `application/json` and `text/event-stream` responses
 * - Sends best-effort HTTP `DELETE` when stdin reaches EOF
 */
export async function runAcpMcpStdioBridge(options: AcpMcpStdioBridgeOptions): Promise<void> {
  const fetchImpl = options.fetchImplementation ?? fetch;
  let sessionId: string | null = null;
  let protocolVersion: string | null = null;
  let initChain: Promise<void> = Promise.resolve();
  let initPending = false;
  const inflight = new Set<Promise<void>>();

  const writeMessage = (payload: unknown): void => {
    options.output.write(`${JSON.stringify(payload)}\n`);
  };

  const respondWithError = (id: unknown, message: string, code = -32603): void => {
    writeMessage({
      error: { code, message },
      id: id ?? null,
      jsonrpc: "2.0",
    });
  };

  const forward = async (rawLine: string, envelope: Readonly<Record<string, unknown>>) => {
    try {
      const headers: Record<string, string> = {
        accept: "application/json, text/event-stream",
        authorization: options.authorization,
        "content-type": "application/json",
        ...(sessionId !== null ? { "mcp-session-id": sessionId } : {}),
        ...(protocolVersion !== null ? { "mcp-protocol-version": protocolVersion } : {}),
      };
      const response = await fetchImpl(options.endpoint, {
        body: rawLine,
        headers,
        method: "POST",
      });
      sessionId = response.headers.get("mcp-session-id") ?? sessionId;
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        if (envelope.id !== undefined) {
          respondWithError(
            envelope.id,
            `Opensteer MCP endpoint responded with HTTP ${response.status}.`,
          );
        }
        return;
      }
      const payloads = await readMcpHttpResponsePayloads(response);
      for (const item of payloads) {
        protocolVersion = protocolVersionOf(item) ?? protocolVersion;
        writeMessage(item);
      }
    } catch (error) {
      if (envelope.id !== undefined) {
        const message = error instanceof Error ? error.message : String(error);
        respondWithError(envelope.id, `Opensteer MCP bridge request failed: ${message}`);
      }
    }
  };

  const track = (task: Promise<void>): void => {
    inflight.add(task);
    void task.finally(() => {
      inflight.delete(task);
    });
  };

  const dispatchLine = (rawLine: string): void => {
    const trimmed = rawLine.trim();
    if (!trimmed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      respondWithError(null, "Parse error", -32700);
      return;
    }
    const envelope = asEnvelope(parsed);
    if (!envelope) return;

    const isResponse = envelope.id !== undefined && ("result" in envelope || "error" in envelope);
    const isHandshake =
      envelope.method === "initialize" || envelope.method === "notifications/initialized";

    if (isResponse) {
      track(forward(trimmed, envelope));
      return;
    }

    if (isHandshake) {
      const next = initChain.then(() => forward(trimmed, envelope));
      initChain = next;
      initPending = true;
      const done = next.finally(() => {
        if (initChain === next) initPending = false;
      });
      track(done);
      return;
    }

    const task = initPending
      ? initChain.then(() => forward(trimmed, envelope))
      : forward(trimmed, envelope);
    track(task);
  };

  const decoder = new TextDecoder("utf-8", { fatal: false });
  let buffer = "";
  for await (const chunk of options.input) {
    const text = typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
    if (!text) continue;
    buffer += text;
    let newline = buffer.indexOf("\n");
    while (newline !== -1) {
      dispatchLine(buffer.slice(0, newline));
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf("\n");
    }
  }
  const trailing = decoder.decode();
  if (trailing) buffer += trailing;
  if (buffer.trim()) dispatchLine(buffer);

  await Promise.allSettled(inflight);

  if (sessionId !== null) {
    await fetchImpl(options.endpoint, {
      headers: {
        authorization: options.authorization,
        "mcp-session-id": sessionId,
        ...(protocolVersion !== null ? { "mcp-protocol-version": protocolVersion } : {}),
      },
      method: "DELETE",
      signal: AbortSignal.timeout(disconnectTimeoutMs),
    })
      .then((response) => response.body?.cancel().catch(() => undefined))
      .catch(() => undefined);
  }
}

/**
 * Self-contained zero-dependency Node ESM script launched by ACP agents that
 * only support stdio MCP servers. Works identically under tsx, vitest, Electron
 * (`ELECTRON_RUN_AS_NODE=1`), and bundled `tsup` Runner builds.
 */
export const ACP_MCP_STDIO_BRIDGE_SOURCE = `#!/usr/bin/env node
import { createInterface } from "node:readline";

const endpoint = process.env.OPENSTEER_ACP_MCP_ENDPOINT;
const authorization = process.env.OPENSTEER_ACP_MCP_AUTHORIZATION;
if (!endpoint || !authorization) {
  process.stderr.write("opensteer-acp-mcp-bridge requires OPENSTEER_ACP_MCP_ENDPOINT and OPENSTEER_ACP_MCP_AUTHORIZATION.\\n");
  process.exit(2);
}

let sessionId = null;
let protocolVersion = null;
let initChain = Promise.resolve();
let initPending = false;
const inflight = new Set();

const write = (payload) => {
  process.stdout.write(JSON.stringify(payload) + "\\n");
};

const respondError = (id, message, code = -32603) => {
  write({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
};

const readPayloads = async (response) => {
  if (response.status === 202 || response.status === 204) {
    await response.body?.cancel().catch(() => undefined);
    return [];
  }
  const ct = (response.headers.get("content-type") || "").toLowerCase();
  const text = await response.text();
  if (!text.trim()) return [];
  if (ct.includes("text/event-stream")) {
    const out = [];
    let lines = [];
    const flush = () => {
      if (!lines.length) return;
      const raw = lines.join("\\n").trim();
      lines = [];
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) out.push(...parsed);
      else out.push(parsed);
    };
    for (const line of text.split(/\\r?\\n/u)) {
      if (line === "") flush();
      else if (line.startsWith("data:")) {
        const v = line.slice(5);
        lines.push(v.startsWith(" ") ? v.slice(1) : v);
      }
    }
    flush();
    return out;
  }
  const parsed = JSON.parse(text);
  return Array.isArray(parsed) ? parsed : [parsed];
};

const forward = async (rawLine, envelope) => {
  try {
    const headers = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization,
      ...(sessionId ? { "mcp-session-id": sessionId } : {}),
      ...(protocolVersion ? { "mcp-protocol-version": protocolVersion } : {}),
    };
    const response = await fetch(endpoint, { method: "POST", headers, body: rawLine });
    sessionId = response.headers.get("mcp-session-id") ?? sessionId;
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      if (envelope.id !== undefined) {
        respondError(envelope.id, \`Opensteer MCP endpoint responded with HTTP \${response.status}.\`);
      }
      return;
    }
    for (const item of await readPayloads(response)) {
      const pv = item && typeof item === "object" && item.result && typeof item.result === "object" ? item.result.protocolVersion : null;
      if (typeof pv === "string" && pv.length > 0) protocolVersion = pv;
      write(item);
    }
  } catch (error) {
    if (envelope.id !== undefined) {
      respondError(envelope.id, \`Opensteer MCP bridge request failed: \${error instanceof Error ? error.message : String(error)}\`);
    }
  }
};

const track = (task) => {
  inflight.add(task);
  task.finally(() => inflight.delete(task));
};

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    respondError(null, "Parse error", -32700);
    return;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
  const isResponse = parsed.id !== undefined && ("result" in parsed || "error" in parsed);
  const isHandshake = parsed.method === "initialize" || parsed.method === "notifications/initialized";
  if (isResponse) {
    track(forward(trimmed, parsed));
    return;
  }
  if (isHandshake) {
    const next = initChain.then(() => forward(trimmed, parsed));
    initChain = next;
    initPending = true;
    track(next.finally(() => { if (initChain === next) initPending = false; }));
    return;
  }
  track(initPending ? initChain.then(() => forward(trimmed, parsed)) : forward(trimmed, parsed));
});

rl.on("close", async () => {
  await Promise.allSettled(inflight);
  if (sessionId) {
    await fetch(endpoint, {
      method: "DELETE",
      headers: {
        authorization,
        "mcp-session-id": sessionId,
        ...(protocolVersion ? { "mcp-protocol-version": protocolVersion } : {}),
      },
      signal: AbortSignal.timeout(5000),
    }).then((r) => r.body?.cancel().catch(() => undefined)).catch(() => undefined);
  }
});
`;

const bridgeHash = createHash("sha256")
  .update(ACP_MCP_STDIO_BRIDGE_SOURCE)
  .digest("hex")
  .slice(0, 12);
const bridgeScriptFilename = `opensteer-acp-mcp-bridge-${bridgeHash}.mjs`;
const cachedBridgePaths = new Map<string, string>();

async function writeBridgeScriptToDirectory(directory: string): Promise<string> {
  const cached = cachedBridgePaths.get(directory);
  if (cached) {
    const exists = await stat(cached)
      .then((info) => info.isFile())
      .catch(() => false);
    if (exists) return cached;
    cachedBridgePaths.delete(directory);
  }
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const target = join(directory, bridgeScriptFilename);
  const exists = await stat(target)
    .then((info) => info.isFile())
    .catch(() => false);
  if (!exists) {
    const temp = join(directory, `.${bridgeScriptFilename}.${process.pid}.${randomUUID()}`);
    try {
      await writeFile(temp, ACP_MCP_STDIO_BRIDGE_SOURCE, { encoding: "utf8", mode: 0o700 });
      await rename(temp, target);
    } catch (error) {
      await unlink(temp).catch(() => undefined);
      if (nodeErrorCode(error) !== "EEXIST") throw error;
    }
  }
  cachedBridgePaths.set(directory, target);
  return target;
}

/**
 * Materializes the self-contained `opensteer-acp-mcp-bridge` ESM script in
 * `directory` (falling back to `os.tmpdir()` if the target directory is not
 * writable) so ACP agents can spawn it via `process.execPath` cleanly in both
 * dev and bundled Runner builds.
 */
export async function ensureAcpMcpStdioBridgeScript(directory?: string): Promise<string> {
  if (directory) {
    try {
      return await writeBridgeScriptToDirectory(directory);
    } catch {
      // Fall back to os.tmpdir() if threadStateDirectory is unavailable.
    }
  }
  return writeBridgeScriptToDirectory(join(tmpdir(), "opensteer-acp-mcp-bridge"));
}

export function buildAcpMcpStdioServer(options: {
  readonly authorization: string;
  readonly bridgeScriptPath: string;
  readonly endpoint: string;
  readonly name?: string;
  readonly nodeExecutable?: string;
}): AcpStdioMcpServer {
  return {
    args: [options.bridgeScriptPath],
    command: options.nodeExecutable ?? process.execPath,
    env: [
      { name: "ELECTRON_RUN_AS_NODE", value: "1" },
      { name: "OPENSTEER_ACP_MCP_ENDPOINT", value: options.endpoint },
      { name: "OPENSTEER_ACP_MCP_AUTHORIZATION", value: options.authorization },
    ],
    name: options.name ?? "opensteer",
  };
}

function readMcpCapabilities(
  inspection: Pick<AcpInspectionSnapshot, "agentCapabilities">,
): Readonly<Record<string, unknown>> | undefined {
  const caps = inspection.agentCapabilities;
  if (isRecord(caps.mcpCapabilities)) return caps.mcpCapabilities;
  if (isRecord(caps.session) && isRecord(caps.session.mcp)) {
    const mcp = caps.session.mcp;
    return {
      acp: mcp.acp != null && mcp.acp !== false,
      http: mcp.http != null && mcp.http !== false,
      stdio: mcp.stdio != null && mcp.stdio !== false,
    };
  }
  return undefined;
}

export function agentAcceptsMcpOverAcp(
  inspection: Pick<AcpInspectionSnapshot, "agentCapabilities">,
): boolean {
  const mcp = readMcpCapabilities(inspection);
  return mcp?.acp === true || (mcp?.acp != null && isRecord(mcp.acp));
}

export function agentAcceptsHttpMcpServers(
  inspection: Pick<AcpInspectionSnapshot, "agentCapabilities">,
  acceptsUnadvertisedHttpMcp = false,
): boolean {
  if (acceptsUnadvertisedHttpMcp) return true;
  const mcp = readMcpCapabilities(inspection);
  return mcp?.http === true || (mcp?.http != null && isRecord(mcp.http));
}

export interface AcpMcpNegotiationInput {
  readonly acceptsUnadvertisedHttpMcp?: boolean;
  readonly authorization: string;
  readonly bridgeDirectory?: string;
  readonly enableMcpOverAcp?: boolean;
  readonly endpoint: string;
  readonly inspection: Pick<AcpInspectionSnapshot, "agentCapabilities">;
  readonly name?: string;
  readonly nodeExecutable?: string;
}

export interface AcpMcpNegotiationResult {
  readonly servers: readonly AcpMcpServer[];
  readonly transport: "acp" | "http" | "stdio";
}

/**
 * 3-tier ACP MCP transport negotiation matching T3 Code:
 *  1. MCP-over-ACP (`type: "acp"`) when the agent advertises `mcpCapabilities.acp`
 *  2. HTTP MCP (`type: "http"`) when `mcpCapabilities.http` is advertised (or allowed by policy)
 *  3. Stdio bridge (`opensteer-acp-mcp-bridge`) bridging stdio JSON-RPC to the local Runner HTTP MCP URL
 */
export async function negotiateAcpMcpServers(
  input: AcpMcpNegotiationInput,
): Promise<AcpMcpNegotiationResult> {
  const name = input.name ?? "opensteer";
  if (input.enableMcpOverAcp !== false && agentAcceptsMcpOverAcp(input.inspection)) {
    return {
      servers: [{ name, serverId: name, type: "acp" }],
      transport: "acp",
    };
  }
  if (agentAcceptsHttpMcpServers(input.inspection, input.acceptsUnadvertisedHttpMcp === true)) {
    return {
      servers: [
        {
          headers: [{ name: "Authorization", value: input.authorization }],
          name,
          type: "http",
          url: input.endpoint,
        },
      ],
      transport: "http",
    };
  }
  const bridgeScriptPath = await ensureAcpMcpStdioBridgeScript(input.bridgeDirectory);
  return {
    servers: [
      buildAcpMcpStdioServer({
        authorization: input.authorization,
        bridgeScriptPath,
        endpoint: input.endpoint,
        name,
        ...(input.nodeExecutable ? { nodeExecutable: input.nodeExecutable } : {}),
      }),
    ],
    transport: "stdio",
  };
}
