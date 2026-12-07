import { OpensteerError, type UserId } from "@opensteer/core";
import { AgentConnectionStore, type OpensteerStore } from "@opensteer/database";
import type { OpensteerMcpService } from "../mcp/opensteer-mcp-service.js";

/** Established by the Home from an active plugin version, never from tool arguments. */
export interface PluginHomeBinding {
  readonly userId: UserId;
  readonly pluginId: string;
  readonly version: number;
  readonly generation: number;
}

export class PluginHomeTools {
  readonly #database: OpensteerStore["database"];
  readonly #tools: PluginHomeToolService;

  constructor(database: OpensteerStore["database"], tools: PluginHomeToolService) {
    this.#database = database;
    this.#tools = tools;
  }

  async caller({ userId, pluginId, version, generation }: PluginHomeBinding) {
    const binding = await new AgentConnectionStore(this.#database).pluginBinding(
      userId,
      pluginId,
      version,
      generation,
    );
    if (!binding) return undefined;
    return this.#tools.pluginCaller(userId, binding.id).catch((error: unknown) => {
      if (error instanceof OpensteerError && ["forbidden", "not_found"].includes(error.code))
        return undefined;
      throw error;
    });
  }

  async list(binding: PluginHomeBinding) {
    return withPluginToolSlot(binding.pluginId, async () => {
      const caller = await this.caller(binding);
      return caller ? this.#tools.listInternalTools(caller) : [];
    });
  }

  async call(
    binding: PluginHomeBinding,
    name: string,
    input: Record<string, unknown>,
    identity: {
      readonly operationKey: string;
      readonly signal?: AbortSignal;
      /** `false` (sandbox code): a call that asks returns `pending` at once. Pages wait. */
      readonly hold?: false;
    },
  ) {
    return withPluginToolSlot(binding.pluginId, async () => {
      const caller = await this.caller(binding);
      if (!caller) throw unavailable();
      const resolveCaller = async () => {
        const current = await this.caller(binding);
        if (!current || current.connectionId !== caller.connectionId) throw unavailable();
        return current;
      };
      return this.#tools.callInternalToolResult(caller, resolveCaller, name, input, identity);
    });
  }
}

export type PluginHomeToolService = Pick<
  OpensteerMcpService,
  "pluginCaller" | "listInternalTools" | "callInternalToolResult"
>;

const maxInFlightPerPlugin = 8;
const inFlight = new Map<string, number>();

/** The shared resource bound for Home and own-tool calls, including recursive calls. */
export async function withPluginToolSlot<T>(pluginId: string, run: () => Promise<T>): Promise<T> {
  const count = inFlight.get(pluginId) ?? 0;
  if (count >= maxInFlightPerPlugin)
    throw new OpensteerError({
      code: "resource_exhausted",
      reason: "plugin-tool-concurrency-limit",
      message: "This plugin has too many tool calls in progress.",
      retryable: true,
    });
  inFlight.set(pluginId, count + 1);
  try {
    return await run();
  } finally {
    const remaining = inFlight.get(pluginId)! - 1;
    if (remaining) inFlight.set(pluginId, remaining);
    else inFlight.delete(pluginId);
  }
}

function unavailable() {
  return new OpensteerError({ code: "not_found", message: "That item is unavailable." });
}
