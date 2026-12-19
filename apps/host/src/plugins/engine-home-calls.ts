/**
 * The engine's half of `ctx.opensteer`: it stamps each call with who is calling, from what the
 * engine already knows about the invocation, and sends it to the Home. The isolate names only the
 * method, tool, input and key. Nothing here retries.
 */
import { randomUUID } from "node:crypto";
import { Effect, type Schema } from "effect";
import {
  OpensteerCallFailed,
  type OpensteerCommand,
  type OpensteerHostControls,
} from "apps/contracts";
import { InvocationRun, InvocationStep } from "@opensteer/plugin-engine-sdk/core";
import { scheduledExecutionId } from "@opensteer/database/plugin-execution";
import { CurrentPluginRequest } from "./engine-authority.js";
import type { HomeCallInput, HomeCallResult } from "./engine-protocol.js";

/** Who an invocation's Home calls are, as the engine knows it. */
export interface HomeInvocation {
  /** Stable across a workflow step's replays and a scheduled run's restarts; unique otherwise. */
  readonly invocation: string;
  /** The `plugin_executions` row the invocation serves, when it has one. */
  readonly execution?: string;
  readonly workflowRun?: string;
}

/**
 * The invocation an app runtime call serves. A workflow step and a scheduled run name themselves;
 * an execution's calls each get their own identity under it; a webhook delivery is new every time.
 * Anything else, such as a catalog read, reaches no Home.
 */
export const homeInvocation = (webhook: boolean) =>
  Effect.gen(function* () {
    const step = yield* InvocationStep;
    if (step !== undefined)
      return {
        invocation: `workflow:${step}`,
        workflowRun: step.split(":", 1)[0]!,
      } satisfies HomeInvocation;
    const run = yield* InvocationRun;
    if (run !== undefined) {
      const execution = scheduledExecutionId(run);
      return { invocation: execution, execution } satisfies HomeInvocation;
    }
    const request = yield* CurrentPluginRequest;
    if (request?.execution !== undefined)
      return {
        invocation: `${request.execution}:${randomUUID()}`,
        execution: request.execution,
      } satisfies HomeInvocation;
    if (webhook) return { invocation: `webhook:${randomUUID()}` } satisfies HomeInvocation;
    return undefined;
  });

export interface EngineHomeOptions {
  readonly homeCall: (input: HomeCallInput) => Effect.Effect<HomeCallResult, unknown>;
  readonly changed: (plugin: string) => Effect.Effect<unknown, unknown>;
  /** The engine deployment of the running build. */
  readonly deployment: (app: string, build: string) => Effect.Effect<string | undefined, unknown>;
}

const unanswered = (command: OpensteerCommand) =>
  command.method === "home.tools.list" || command.method === "changed"
    ? new OpensteerCallFailed({
        code: "unavailable",
        message: "The Home did not answer. Nothing changed; try again.",
        retryable: true,
      })
    : new OpensteerCallFailed({
        code: "outcome_unknown",
        message:
          command.method === "home.tools.call"
            ? "The Home did not answer, so the call may have happened. It was not repeated: call again with the same idempotencyKey to read its receipt."
            : "The Home did not answer, so the call may have happened. It was not repeated.",
      });

/**
 * One `ctx.opensteer` call, stamped with who is calling and its place (`seq`) among the
 * invocation's calls that may act. `changed` and `home.tools.list` take no place.
 */
export const engineHomeCall = (
  options: EngineHomeOptions,
  target: { readonly app: string; readonly build: string },
  identity: HomeInvocation,
  seq: number,
  command: OpensteerCommand,
): Effect.Effect<Schema.Json, OpensteerCallFailed> =>
  Effect.gen(function* () {
    if (command.method === "changed") {
      yield* options.changed(target.app).pipe(Effect.mapError(() => unanswered(command)));
      return null;
    }
    const stamped = yield* options
      .deployment(target.app, target.build)
      .pipe(Effect.orElseSucceed(() => undefined));
    if (stamped === undefined)
      return yield* new OpensteerCallFailed({
        code: "unavailable",
        message: "This version of the plugin is no longer running; nothing was sent.",
      });
    const result = yield* options
      .homeCall({
        plugin: target.app,
        deployment: stamped,
        ...(identity.execution === undefined ? {} : { execution: identity.execution }),
        ...(identity.workflowRun === undefined ? {} : { workflowRun: identity.workflowRun }),
        invocation: identity.invocation,
        seq: command.method === "home.tools.list" ? 0 : seq,
        method: command.method,
        ...("name" in command ? { name: command.name } : {}),
        ...("input" in command && command.input !== undefined
          ? // The same JSON, typed readonly by the isolate's schema and mutable by the wire's.
            { input: command.input as HomeCallInput["input"] }
          : {}),
        ...("idempotencyKey" in command && command.idempotencyKey !== undefined
          ? { key: command.idempotencyKey }
          : {}),
      })
      .pipe(Effect.mapError(() => unanswered(command)));
    if (result.ok) return result.value;
    return yield* new OpensteerCallFailed({
      code: result.code,
      message: result.message,
      ...(result.retryable === undefined ? {} : { retryable: result.retryable }),
    });
  });

/**
 * One runtime call's `ctx.opensteer`. `seq` counts the calls that may act, in the order the app
 * makes them, so a replayed workflow step makes the same calls with the same identities.
 */
export const engineHomeControls = (
  options: EngineHomeOptions,
  target: { readonly app: string; readonly build: string },
  identity: HomeInvocation,
): OpensteerHostControls => {
  let seq = 0;
  return {
    request: (command) =>
      engineHomeCall(
        options,
        target,
        identity,
        command.method === "home.tools.list" || command.method === "changed" ? 0 : seq++,
        command,
      ),
  };
};
