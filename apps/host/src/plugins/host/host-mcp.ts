import { randomUUID } from "node:crypto";
import { defaultMcpLimits } from "@opensteer/plugin-engine-mcp";
import type { CallContext } from "@opensteer/plugin-host/protocol";
import type { HostInvocation } from "./host-capabilities.js";
import type { HostGrant, HostGrants } from "./host-grants.js";
import { mcpResponse, mcpRevision, type PluginHostClient } from "./host-client.js";
import { PluginHostError } from "./host-error.js";

/**
 * What one MCP request to a plugin may do. `authorize` runs before it is sent and again before
 * each capability call the plugin makes while answering it; `accounts` replaces the engine's
 * linked accounts for a plugin run in isolation.
 */
export type HostCallGrant = Pick<
  HostGrant,
  "ownerId" | "plugin" | "build" | "slots" | "links" | "accounts"
> & {
  readonly authorize: () => Promise<void>;
};

export class McpFailure extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

/** A completed MCP error or evidence that the host never dispatched. */
export function definiteHostFailure(error: unknown) {
  return (
    error instanceof McpFailure ||
    (error instanceof PluginHostError && (error.kind === "refused" || error.kind === "not-started"))
  );
}

export interface McpOptions {
  context?: Omit<CallContext, "invocation" | "firstResponseBy">;
  signal?: AbortSignal | undefined;
  timeoutMs?: number;
  maximumBytes?: number;
  onToolsChanged?: () => void;
}

export async function hostMcp(
  client: PluginHostClient,
  grants: Pick<HostGrants, "issue">,
  grant: HostCallGrant,
  method: string,
  params: Record<string, unknown>,
  options: McpOptions = {},
) {
  const { signal } = options;
  signal?.throwIfAborted();
  await grant.authorize();
  // The Home lists installed tools without a caller. A draft lists for its simulated user.
  const { invocation, release } = grants.issue({
    ...grant,
    caller: method === "tools/list" && !grant.accounts ? null : grant.ownerId,
    purpose: "call",
  });
  signal?.addEventListener("abort", release, { once: true });
  try {
    return await invokeMcp(client, invocation, method, params, options);
  } finally {
    signal?.removeEventListener("abort", release);
    release();
  }
}

/** The same stateless MCP exchange for an installed plugin or a disposable draft. */
async function invokeMcp(
  client: PluginHostClient,
  invocation: HostInvocation,
  method: string,
  params: Record<string, unknown>,
  options: McpOptions,
) {
  const id = randomUUID();
  const timeoutMs = options.timeoutMs ?? defaultMcpLimits.timeoutMs;
  const signal = options.signal;
  signal?.throwIfAborted();
  const context = options.context ?? {
    kind: "internal",
    via: "internal",
    reference: null,
    name: method,
    readsUnavailableParts: true,
  };
  // The worker closes the stream only after the report has been accepted. Reading
  // the bounded MCP body now also keeps the invocation live for that callback.
  const raw = await client.mcp(
    invocation.plugin,
    {
      build: invocation.build,
      caller: invocation.caller,
      context: { ...context, invocation: invocation.id, firstResponseBy: Date.now() + timeoutMs },
    },
    {
      id,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": mcpRevision,
          "io.modelcontextprotocol/clientInfo": { name: "opensteer", version: "1" },
          "io.modelcontextprotocol/clientCapabilities":
            context.via === "request" ? {} : { elicitation: { form: {} } },
        },
      },
    },
    {
      timeoutMs,
      ...(signal ? { signal } : {}),
      ...(options.maximumBytes ? { maximumBytes: options.maximumBytes } : {}),
      ...(options.onToolsChanged ? { onToolsChanged: options.onToolsChanged } : {}),
    },
  );
  const parsed = mcpResponse.safeParse(raw);
  if (
    !parsed.success ||
    parsed.data.id !== id ||
    Boolean(parsed.data.result) === Boolean(parsed.data.error)
  )
    throw new PluginHostError("plugin", "The plugin returned an invalid MCP response.");
  if (parsed.data.error)
    throw new McpFailure(parsed.data.error.code, parsed.data.error.message.slice(0, 2000));
  return parsed.data.result!;
}

export async function listPages<T>(
  read: (params: { cursor?: string }) => Promise<{ items: T[]; nextCursor?: string | undefined }>,
) {
  const items: T[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await read(cursor ? { cursor } : {});
    items.push(...page.items);
    cursor = page.nextCursor;
    if (items.length > 10_000 || (cursor && (seen.has(cursor) || seen.size >= 100)))
      throw new PluginHostError("plugin", "Invalid or oversized plugin listing.");
    if (cursor) seen.add(cursor);
  } while (cursor);
  return items;
}
