/** Per-request Streamable HTTP and multi-round-trip forms, using the MCP v2 client. */
import {
  Client,
  ProtocolError,
  SdkError,
  SdkErrorCode,
  SdkHttpError,
  StreamableHTTPClientTransport,
  type FetchLike,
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

export const modernMcpConnection = (url: URL, protocolVersion: "2026-07-28", fetch: FetchLike) => {
  const client = new Client(
    { name: "Opensteer", version: "0.1.0" },
    {
      capabilities: { elicitation: { form: {} } },
      jsonSchemaValidator: mcpJsonSchemaValidator,
      versionNegotiation: { mode: { pin: protocolVersion } },
    },
  );
  const transport = new StreamableHTTPClientTransport(url, {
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
    connect: (signal: AbortSignal, timeout: number) =>
      client.connect(transport, { signal, timeout }),
    close: () => client.close(),
  };
};
