import {
  hiddenTarget,
  AgentConnectionIdSchema,
  OpensteerError,
  type UserId,
} from "@opensteer/core";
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
    return this.#tools
      .pluginCaller(userId, AgentConnectionIdSchema.parse(binding.id))
      .catch((error: unknown) => {
        if (error instanceof OpensteerError && ["forbidden", "not_found"].includes(error.code))
          return undefined;
        throw error;
      });
  }

  async list(binding: PluginHomeBinding) {
    const caller = await this.caller(binding);
    return caller ? this.#tools.listInternalTools(caller) : [];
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
      /** The call serves a surface that only reads, so no tool that may change anything runs. */
      readonly readOnly?: true;
    },
  ) {
    const caller = await this.caller(binding);
    if (!caller) throw unavailable();
    const resolveCaller = async () => {
      const current = await this.caller(binding);
      if (!current || current.connectionId !== caller.connectionId) throw unavailable();
      return current;
    };
    return this.#tools.callInternalToolResult(caller, resolveCaller, name, input, identity);
  }
}

export type PluginHomeToolService = Pick<
  OpensteerMcpService,
  "pluginCaller" | "listInternalTools" | "callInternalToolResult"
>;

function unavailable() {
  return hiddenTarget("That item is unavailable.", "not_found");
}
