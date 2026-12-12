import { randomUUID } from "node:crypto";
import type { UserId } from "@opensteer/core";
import { defaultMcpLimits } from "@opensteer/plugin-engine-mcp";
import type { CallContext } from "@opensteer/plugin-host/protocol";
import { z } from "zod";
import type {
  HostInvocation,
  HostInvocations,
  HostCapabilityHandlers,
} from "./host-capabilities.js";
import type { PluginAccountInvocation, PluginAccounts } from "./host-accounts.js";
import { mcpRevision, type PluginHostClient } from "./host-client.js";
import { PluginHostError } from "./host-error.js";

type Grant = Omit<PluginAccountInvocation, "invocation" | "purpose" | "caller"> & {
  ownerId: UserId;
  authorize: () => Promise<void>;
};

/** Capability HTTP requests have no ambient agent scope. Retain the actual admission
 * and its credential issuer only until the response stream and call report drain. */
export class HostToolInvocations {
  readonly #live = new Map<
    HostInvocation,
    { accounts: PluginAccounts; authorize: Grant["authorize"] }
  >();
  readonly #registry: HostInvocations;
  readonly #accounts: (grant: PluginAccountInvocation) => PluginAccounts;

  constructor(
    registry: HostInvocations,
    accounts: (grant: PluginAccountInvocation) => PluginAccounts,
  ) {
    this.#registry = registry;
    this.#accounts = accounts;
  }

  handlers(base: HostCapabilityHandlers): HostCapabilityHandlers {
    const wrap = <P extends keyof HostCapabilityHandlers>(
      path: P,
      use?: (accounts: PluginAccounts) => HostCapabilityHandlers[P],
    ): HostCapabilityHandlers[P] => {
      const handler = async (
        call: Parameters<HostCapabilityHandlers[P]>[0],
        signal: AbortSignal,
      ) => {
        const entry = this.#live.get(call.invocation);
        if (entry) {
          await entry.authorize();
          if (!this.#live.has(call.invocation)) throw new Error("Plugin invocation ended.");
        }
        const response = await (entry && use ? use(entry.accounts) : base[path])(call, signal);
        signal.throwIfAborted();
        if (entry && !this.#live.has(call.invocation)) throw new Error("Plugin invocation ended.");
        return response;
      };
      return handler as HostCapabilityHandlers[P];
    };
    return {
      "/capabilities/accounts/token": wrap(
        "/capabilities/accounts/token",
        (a) =>
          ({ input }) =>
            a.token(input),
      ),
      "/capabilities/accounts/list": wrap(
        "/capabilities/accounts/list",
        (a) =>
          ({ input }) =>
            a.list(input),
      ),
      "/capabilities/accounts/owners": wrap(
        "/capabilities/accounts/owners",
        (a) =>
          ({ input }) =>
            a.owners(input),
      ),
      "/capabilities/accounts/rejected": wrap(
        "/capabilities/accounts/rejected",
        (a) =>
          ({ input }) =>
            a.rejected(input),
      ),
      "/capabilities/settings/read": wrap("/capabilities/settings/read"),
      "/capabilities/pages/changed": wrap("/capabilities/pages/changed"),
      "/capabilities/telemetry/export": wrap("/capabilities/telemetry/export"),
      "/report": base["/report"],
    };
  }

  issue(grant: Grant, internal: boolean) {
    const { ownerId, plugin, build, links, authorize, slots } = grant;
    const caller = internal ? null : ownerId;
    const issued = this.#registry.issue({
      caller,
      plugin,
      build,
      links: links.filter((l) => l.current).map((l) => l.account),
    });
    const { invocation } = issued;
    const release = () => {
      this.#live.delete(invocation);
      issued.release();
    };
    try {
      const accounts = this.#accounts({
        ownerId,
        caller,
        plugin,
        build,
        links,
        slots,
        invocation: invocation.id,
        purpose: "call",
      });
      this.#live.set(invocation, { accounts, authorize });
      return { invocation, release };
    } catch (error) {
      release();
      throw error;
    }
  }
}

export class McpFailure extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

const response = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.string(),
  error: z.object({ code: z.number(), message: z.string() }).optional(),
  result: z.record(z.string(), z.unknown()).optional(),
});

export interface McpOptions {
  context?: Omit<CallContext, "invocation" | "firstResponseBy">;
  signal?: AbortSignal | undefined;
  timeoutMs?: number;
  maximumBytes?: number;
  onToolsChanged?: () => void;
}

export async function hostMcp(
  client: PluginHostClient,
  invocations: HostToolInvocations,
  grant: Grant,
  method: string,
  params: Record<string, unknown>,
  options: McpOptions = {},
) {
  const { signal } = options;
  signal?.throwIfAborted();
  await grant.authorize();
  const { invocation, release } = invocations.issue(grant, method === "tools/list");
  signal?.addEventListener("abort", release, { once: true });
  try {
    return await invokeMcp(client, invocation, method, params, options);
  } finally {
    signal?.removeEventListener("abort", release);
    release();
  }
}

/** The same stateless MCP exchange for an installed plugin or a disposable draft. */
export async function invokeMcp(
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
  const parsed = response.safeParse(raw);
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
