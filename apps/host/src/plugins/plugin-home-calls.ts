/**
 * The Host's half of `ctx.opensteer` (`homeCall`). The engine stamped who is calling; this checks
 * that the calling version is still the active one and, when the invocation serves an execution,
 * that the execution is still running on this engine. Then it calls the same entries a plugin page
 * uses: `PluginHomeTools` as the plugin's own connection, and `callOwnPluginTool` under the
 * invocation's own authority. It adds no attempt row, no retry and no limit of its own.
 */
import { createHash } from "node:crypto";
import { OpensteerError, type UserId } from "@opensteer/core";
import { PluginStore, type OpensteerStore } from "@opensteer/database";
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
    admit?: (write: boolean) => Promise<boolean>,
  ) => Promise<{ readonly result: unknown }>;
  /**
   * Whether an execution's own caller may still call this plugin with a tool of this effect, as
   * the engine asks before each dispatch. An own-tool call under that caller is never broader.
   */
  readonly mayCall: (
    caller: PluginCaller,
    plugin: string,
    execution: string,
    write: boolean,
  ) => Promise<boolean>;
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
    // Only the active version calls anything; a version being replaced has lost the Home. The
    // read skips a plugin the person turned Off: nothing of it reaches the Home.
    const active = await new PluginStore(this.#options.database).activeSandbox(owner, input.plugin);
    if (!active || active.deploymentId !== input.deployment) return refused();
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
              // Sandbox code never waits for the person: it reads the outcome by key later.
              { ...identity, hold: false },
            ),
          );
        case "tools.call": {
          // Under the invocation's own authority: the owner's (an owner call, a webhook delivery,
          // a workflow step), or the execution's caller, only while that caller may still call
          // this plugin with the called tool's own effect: a read needs read, a write needs write.
          const caller =
            execution && execution.caller !== pluginOwnerId
              ? { caller: execution.caller, mode: execution.mode }
              : undefined;
          const admit =
            caller && execution
              ? (write: boolean) =>
                  this.#options.mayCall(caller, input.plugin, execution.id, write)
              : undefined;
          const result = await callOwnPluginTool(
            {
              call: (call, callSignal, generation) =>
                this.#options.callOwner(owner, call, callSignal, generation, admit),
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
