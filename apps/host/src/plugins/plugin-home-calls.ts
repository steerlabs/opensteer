/**
 * The Host's half of `ctx.opensteer` (`homeCall`). The engine stamped who is calling; this checks
 * that the calling version is still the active one and, when the invocation serves an execution,
 * that the execution is still running on this engine. Then it calls the same entries a plugin page
 * uses: `PluginHomeTools` as the plugin's own connection, and `callOwnPluginTool` under the
 * invocation's own authority. It adds no attempt row, no retry and no limit of its own.
 */
import { createHash } from "node:crypto";
import { OpensteerError, type UserId } from "@opensteer/core";
import { PluginRegistryStore, type OpensteerStore } from "@opensteer/database";
import type { HomeCallInput, HomeCallResult, PluginCaller } from "./engine-protocol.js";
import { pluginOwnerId } from "./engine-protocol.js";
import type { EngineProcess } from "./engine-process.js";
import type { PluginHomeTools } from "./plugin-home-tools.js";
import { callOwnPluginTool, type OwnPluginToolPrincipal } from "./plugin-own-tools.js";

export interface PluginHomeCallsOptions {
  readonly database: OpensteerStore["database"];
  readonly homeTools: Pick<PluginHomeTools, "list" | "call">;
  /** The owner-call path: a plugin's declared tool, its server part's included. */
  readonly callOwner: (
    owner: UserId,
    input: Parameters<OwnPluginToolPrincipal["call"]>[0],
    signal: AbortSignal | undefined,
    generation: number,
  ) => Promise<{ readonly result: unknown }>;
  /**
   * Whether an execution's own caller may still write to this plugin, as the engine asks before
   * each dispatch. An own-tool call under that caller is never broader than it.
   */
  readonly mayWrite: (caller: PluginCaller, plugin: string, execution: string) => Promise<boolean>;
  /** The engine process now serving the Home's plugins. */
  readonly engineProcess: () => EngineProcess | null;
}

const unavailableMessage = "That item is unavailable.";
const refused = (): HomeCallResult => ({
  ok: false,
  code: "not_found",
  message: unavailableMessage,
});

/**
 * One Home call's identity: the author's key names the operation across invocations (a webhook
 * redelivery with the same key is the same call); otherwise its place in the invocation does.
 */
export function homeOperationKey(
  input: Pick<HomeCallInput, "plugin" | "invocation" | "seq" | "key">,
) {
  return createHash("sha256")
    .update(
      JSON.stringify(
        input.key === undefined
          ? [input.plugin, "seq", input.invocation, input.seq]
          : [input.plugin, "key", input.key],
      ),
    )
    .digest("hex");
}

/** A Home refusal as the plugin's code reads it, the same whether it was thrown or returned. */
function failure(error: unknown): HomeCallResult {
  if (error instanceof OpensteerError)
    return {
      ok: false,
      code: error.code,
      message: error.message.slice(0, 4000),
      ...(error.retryable === undefined ? {} : { retryable: error.retryable }),
    };
  throw error;
}

function toolResult(result: unknown): HomeCallResult {
  const record = result as {
    readonly isError?: boolean;
    readonly structuredContent?: { readonly error?: { code?: unknown; message?: unknown } };
  };
  const error = record?.structuredContent?.error;
  if (record?.isError === true && typeof error?.code === "string")
    return {
      ok: false,
      code: error.code,
      message: typeof error.message === "string" ? error.message.slice(0, 4000) : "",
    };
  return { ok: true, value: result as never };
}

export class PluginHomeCalls {
  readonly #options: PluginHomeCallsOptions;
  constructor(options: PluginHomeCallsOptions) {
    this.#options = options;
  }

  async call(owner: UserId, input: HomeCallInput, signal?: AbortSignal): Promise<HomeCallResult> {
    const active = await new PluginRegistryStore(this.#options.database).activeVersion(
      owner,
      input.plugin,
    );
    // Only the active version calls anything; a version being replaced has lost the Home.
    if (!active || active.sandbox?.deploymentId !== input.deployment) return refused();
    if (await this.#off(owner, input.plugin)) return refused();
    const execution =
      input.execution === undefined ? undefined : await this.#execution(owner, input.execution);
    if (execution === null) return refused();
    const binding = {
      userId: owner,
      pluginId: input.plugin,
      version: active.version,
      generation: active.activationGeneration,
    };
    const operationKey = homeOperationKey(input);
    const identity = { operationKey, ...(signal ? { signal } : {}) };
    try {
      switch (input.method) {
        case "home.tools.list":
          return { ok: true, value: (await this.#options.homeTools.list(binding)) as never };
        case "home.tools.call":
          return toolResult(
            await this.#options.homeTools.call(
              binding,
              input.name ?? "",
              toolInput(input.input),
              identity,
            ),
          );
        case "tools.call": {
          // Under the invocation's own authority: the owner's (an owner call, a webhook delivery,
          // a workflow step), or the execution's caller, only while that caller may write here.
          if (
            execution &&
            execution.caller !== pluginOwnerId &&
            !(await this.#options.mayWrite(
              { caller: execution.caller, mode: execution.mode },
              input.plugin,
              execution.id,
            ))
          )
            return refused();
          const result = await callOwnPluginTool(
            {
              call: (call, callSignal, generation) =>
                this.#options.callOwner(owner, call, callSignal, generation),
            },
            input.plugin,
            input.name ?? "",
            toolInput(input.input),
            {
              version: active.version,
              generation: active.activationGeneration,
              ...identity,
            },
          );
          return { ok: true, value: result as never };
        }
      }
    } catch (error) {
      return failure(error);
    }
  }

  /** The person turned the plugin Off: nothing of it reaches the Home. */
  async #off(owner: UserId, plugin: string) {
    const settings = await this.#options.database
      .selectFrom("pluginAgentSettings")
      .select("access")
      .where("ownerUserId", "=", owner)
      .where("pluginId", "=", plugin)
      .executeTakeFirst();
    return settings?.access === "off";
  }

  /**
   * The execution the invocation serves, while it still runs on this engine; `null` once it has
   * ended, was stopped, or belongs to an engine that is gone. A read the owner makes keeps no row.
   */
  async #execution(owner: UserId, id: string) {
    const row = await this.#options.database
      .selectFrom("pluginExecutions")
      .select([
        "id",
        "ownerUserId",
        "caller",
        "mode",
        "state",
        "engineUnsent",
        "engineProcess",
        "terminalEvidenceAt",
      ])
      .where("id", "=", id)
      .executeTakeFirst();
    if (!row) return id.startsWith("owner:") ? undefined : null;
    const engine = this.#options.engineProcess();
    if (
      row.ownerUserId !== owner ||
      row.state !== "running" ||
      row.terminalEvidenceAt !== null ||
      row.engineUnsent === true ||
      !engine ||
      row.engineProcess?.launchId !== engine.launchId
    )
      return null;
    return row;
  }
}

function toolInput(input: HomeCallInput["input"]): Record<string, unknown> {
  if (input === undefined) return {};
  if (typeof input === "object" && input !== null && !Array.isArray(input)) return input;
  throw new OpensteerError({
    code: "bad_request",
    message: "A tool takes an object of arguments.",
  });
}
