/** Per-request Streamable HTTP and multi-round-trip forms, using the MCP v2 client. */
import {
  Client,
  ProtocolError,
  SdkError,
  SdkErrorCode,
  SdkHttpError,
  StreamableHTTPClientTransport,
  type FetchLike,
  type JSONRPCMessage,
} from "@modelcontextprotocol/client";
import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ErrorCode, McpError as LegacyProtocolError } from "@modelcontextprotocol/sdk/types.js";
import { mcpJsonSchemaValidator, type McpSession } from "./mcp-client.ts";

/** Use the same error projection as the existing MCP network boundary. */
export const modernMcpError = (error: unknown) => {
  if (error instanceof SdkHttpError) return new StreamableHTTPError(error.status, undefined);
  if (error instanceof ProtocolError) return new LegacyProtocolError(error.code, error.message);
  if (error instanceof SdkError && error.code === SdkErrorCode.RequestTimeout)
    return new LegacyProtocolError(ErrorCode.RequestTimeout, "Request timed out");
  if (error instanceof SdkError && error.code === SdkErrorCode.InvalidResult)
    return new SyntaxError("Invalid MCP result");
  return error;
};

class PinnedMcpTransport extends StreamableHTTPClientTransport {
  discoveryUnsupported = false;
  readonly #version: string;

  constructor(url: URL, protocolVersion: string, fetch: FetchLike) {
    super(url, {
      fetch,
      protocolVersion,
      onInsufficientScope: "throw",
      reconnectionOptions: {
        maxRetries: 0,
        initialReconnectionDelay: 1_000,
        maxReconnectionDelay: 1_000,
        reconnectionDelayGrowFactor: 1,
      },
    });
    this.#version = protocolVersion;
  }

  override setProtocolVersion() {
    super.setProtocolVersion(this.#version);
  }

  override send(...[message, options]: Parameters<StreamableHTTPClientTransport["send"]>) {
    if (!Array.isArray(message) && "method" in message && "id" in message) {
      if (message.method === "server/discover") {
        this.#handshakeReply(message.id, (reply) => {
          this.discoveryUnsupported =
            "error" in reply && reply.error.code === ErrorCode.MethodNotFound;
          return reply;
        });
      }
      if (message.method === "initialize") {
        // These peers use the initialize-style messages at the pinned HTTP version.
        // The SDK's legacy codec expects its own version label internally.
        const legacyVersion = message.params?.protocolVersion;
        this.#handshakeReply(message.id, (reply) => {
          if (!("result" in reply)) return reply;
          if (reply.result.protocolVersion !== this.#version)
            return {
              jsonrpc: "2.0",
              id: message.id,
              error: { code: ErrorCode.InvalidRequest, message: "MCP protocol version mismatch" },
            };
          return { ...reply, result: { ...reply.result, protocolVersion: legacyVersion } };
        });
        return super.send(
          { ...message, params: { ...message.params, protocolVersion: this.#version } },
          options,
        );
      }
    }
    return super.send(message, options);
  }

  #handshakeReply(id: string | number, map: (reply: JSONRPCMessage) => JSONRPCMessage) {
    const next = this.onmessage;
    this.onmessage = (reply) => {
      if ("id" in reply && reply.id === id && !("method" in reply)) {
        if (next === undefined) delete this.onmessage;
        else this.onmessage = next;
        next?.(map(reply));
      } else next?.(reply);
    };
  }
}

export const modernMcpConnection = (url: URL, protocolVersion: "2026-07-28", fetch: FetchLike) => {
  const createClient = (mode: "legacy" | { pin: string }) =>
    new Client(
      { name: "Opensteer", version: "0.1.0" },
      {
        capabilities: { elicitation: { form: {} } },
        jsonSchemaValidator: mcpJsonSchemaValidator,
        versionNegotiation: { mode },
      },
    );
  let client = createClient({ pin: protocolVersion });
  let transport = new PinnedMcpTransport(url, protocolVersion, fetch);
  const session: McpSession = {
    listTools: (cursor, options) =>
      client
        .request({ method: "tools/list", params: cursor === undefined ? {} : { cursor } }, options)
        .catch((error: unknown) => {
          throw modernMcpError(error);
        }),
    getServerVersion: () => client.getServerVersion(),
    getInstructions: () => client.getInstructions(),
    setFormHandler: (handler) =>
      client.setRequestHandler("elicitation/create", (request, context) =>
        handler(request.params, context.mcpReq.signal),
      ),
    removeFormHandler: () => client.removeRequestHandler("elicitation/create"),
    callTool: (name, input, options) =>
      client.callTool({ name, arguments: input }, options).catch((error: unknown) => {
        throw modernMcpError(error);
      }),
  };
  return {
    session,
    connect: async (signal: AbortSignal, timeout: number) => {
      try {
        await client.connect(transport, { signal, timeout });
      } catch (error) {
        if (!transport.discoveryUnsupported || signal.aborted) throw error;
        client = createClient("legacy");
        transport = new PinnedMcpTransport(url, protocolVersion, fetch);
        await client.connect(transport, { signal, timeout });
      }
    },
    close: async () => {
      try {
        if (transport.sessionId !== undefined) await transport.terminateSession();
      } finally {
        await client.close();
      }
    },
  };
};
