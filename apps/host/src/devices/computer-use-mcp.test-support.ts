/**
 * The MCP SDK server the computer-use journeys run the real gateway handlers in. Each journey
 * file mocks `@modelcontextprotocol/sdk/server/mcp.js` and `…/streamableHttp.js` with this
 * module; the handlers the gateway registers land in `mcp`, where the journey calls them.
 * It imports nothing from the Host, so the mocks can load it before the Host's modules.
 */
import { randomUUID } from "node:crypto";

export interface McpCallExtra {
  readonly authInfo?: {
    readonly clientId: string;
    readonly extra?: Record<string, unknown>;
    readonly scopes: string[];
    readonly token: string;
  };
  readonly requestId: string | number;
  readonly sessionId?: string;
  readonly signal: AbortSignal;
}
export type CallHandler = (
  request: { params: { arguments?: unknown; name: string } },
  extra: McpCallExtra,
) => Promise<ToolResult>;
export interface ToolResult {
  readonly content: readonly (
    | { readonly text: string; readonly type: "text" }
    | { readonly data: string; readonly mimeType: string; readonly type: "image" }
  )[];
  readonly isError?: boolean;
  readonly structuredContent?: unknown;
}

export const mcp = {
  callHandler: undefined as CallHandler | undefined,
  instructions: undefined as string | undefined,
  listHandler: undefined as
    ((request: unknown, extra: McpCallExtra) => Promise<unknown>) | undefined,
  registrations: 0,
};

export class McpServer {
  readonly callbacks = new Map<string, (args: unknown, extra: McpCallExtra) => Promise<unknown>>();
  readonly server = {
    setRequestHandler: (
      _schema: unknown,
      handler: (request: unknown, extra: McpCallExtra) => Promise<unknown>,
    ) => {
      mcp.listHandler = handler;
    },
  };
  constructor(_info: unknown, options?: { readonly instructions?: string }) {
    mcp.instructions = options?.instructions;
    mcp.callHandler = async (request, extra): Promise<ToolResult> => {
      const callback = this.callbacks.get(request.params.name);
      if (!callback)
        return { isError: true, content: [{ type: "text", text: "Tool is unavailable" }] };
      const result = await callback(request.params.arguments ?? {}, extra);
      if (
        ["computer_use"].includes(request.params.name) &&
        result &&
        typeof result === "object" &&
        "structuredContent" in result &&
        !("isError" in result && result.isError)
      )
        return result.structuredContent as ToolResult;
      return result as ToolResult;
    };
  }
  registerTool(
    name: string,
    _registration: unknown,
    callback: (args: unknown, extra: McpCallExtra) => Promise<unknown>,
  ) {
    this.callbacks.set(name, callback);
  }
  async connect() {}
  async close() {}
}

export class StreamableHTTPServerTransport {
  readonly sessionId = randomUUID();
  onclose?: () => void;
  readonly #initialized: (id: string) => void;
  constructor(options: { onsessioninitialized: (id: string) => void }) {
    this.#initialized = options.onsessioninitialized;
  }
  async handleRequest() {
    this.#initialized(this.sessionId);
  }
}
