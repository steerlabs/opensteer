import { randomUUID } from "node:crypto";
import { Effect, Schema } from "effect";
import { z } from "zod";
import type { BlockedCall } from "@opensteer/core";
import { AppId, invocationAccounts } from "@opensteer/plugin-engine-sdk/core";
import { ElicitationResponse } from "apps/contracts";
import {
  makeExecutions,
  executeProgram,
  callTools,
  searchCatalog,
  describeCatalog,
  resolveCatalogTools,
  SearchInput,
  InteractionId,
  type McpExecutionResult,
} from "@opensteer/plugin-engine-mcp";
import { isLocalProviderId, localToolVersion } from "./provider-names.js";
import { pluginAskMessage } from "./plugin-decision.js";
import { CurrentPluginRequest } from "./engine-authority.js";
import {
  directOutcomeUnknown,
  projectDirectPluginTools,
  shortenDirectResult,
  projectRefusedProgram,
  unansweredPaths,
} from "./engine-tool-results.js";
import {
  type WriteReviews,
  compositeBackend,
  accountSelectionDigest,
  confineAccounts,
  type EngineHostCallbacks,
  type Sandbox,
} from "./engine-backend.js";
import {
  operations,
  pluginComputerStoppedReason,
  pluginComputerStoppedMessage,
  PluginServiceError,
  PluginExecutionRefused,
  executionResultBytes,
  directMcpResultBytes,
  interactionBytes,
  jsonBytes,
  pluginResultTooLarge,
  type EngineInit,
  type PluginCaller,
  type PluginExecution,
  type PluginExecutionTarget,
  type PluginHostProvider,
  type PluginAuthorizationResult,
  type PluginAuthorization,
} from "./engine-protocol.js";

export const requirePermission = Effect.flatMap((result: PluginAuthorizationResult) =>
  result.allowed
    ? Effect.succeed(result)
    : Effect.fail(
        result.reason === pluginComputerStoppedReason
          ? new PluginExecutionRefused("unavailable", pluginComputerStoppedMessage, result.reason)
          : new PluginExecutionRefused(
              "forbidden",
              result.reason === "plugin-ask"
                ? pluginAskMessage
                : "Plugin operation is not authorized",
              result.reason,
            ),
      ),
);

export type ToolOperation =
  | "call"
  | "execute"
  | "answer"
  | "resume"
  | "cancel"
  | "describe"
  | "resolveTools"
  | "search"
  | "resultAccess"
  | "executions";

/** One execution lifecycle for a direct batch in Home and work that needs the sandbox. */
export const toolRuntime = (
  limits: EngineInit["limits"],
  report: (execution: PluginExecution) => void,
  run: <A, E>(work: Effect.Effect<A, E>, signal?: AbortSignal) => Promise<A>,
  authorize: (input: PluginAuthorization) => Effect.Effect<PluginAuthorizationResult, Error>,
  providersFor: (context: PluginCaller) => Effect.Effect<PluginHostProvider[], Error>,
  call: (
    input: PluginCaller & Parameters<EngineHostCallbacks["call"]>[0],
    elicit: Parameters<EngineHostCallbacks["call"]>[1],
  ) => ReturnType<EngineHostCallbacks["call"]>,
  sandbox?: Sandbox,
) =>
  Effect.gen(function* () {
    const backend = (
      context: PluginCaller,
      execution?: string,
      direct = false,
      providers: EngineHostCallbacks["providers"] = () => providersFor(context),
      publishedOnly = false,
      targets?: Map<string, PluginExecutionTarget>,
      reviews?: WriteReviews,
      looking = false,
    ) =>
      compositeBackend(
        sandbox,
        context,
        {
          authorize: (input) =>
            authorize({
              ...context,
              ...input,
              ...(execution === undefined ? {} : { execution }),
            }),
          providers,
          call: (input, elicitation) =>
            call(
              {
                ...context,
                ...input,
                ...(execution === undefined ? {} : { execution }),
              },
              elicitation,
            ),
        },
        direct,
        publishedOnly,
        targets && ((target) => targets.set(JSON.stringify(target), target)),
        reviews,
        looking,
      );
    const executions = new Map<
      string,
      {
        view: PluginExecution;
        context: PluginCaller;
        controller: AbortController;
        driving: boolean;
        driverDone: ReturnType<typeof Promise.withResolvers<void>>;
        direct: boolean;
        preview: boolean;
        targets: Map<string, PluginExecutionTarget>;
        reviews: WriteReviews;
        drain?: PromiseWithResolvers<void>;
      }
    >();
    const stoppedExecutions = new Map<string, string>();
    const manager = yield* makeExecutions(
      {
        timeoutMs: limits.timeoutMs,
        maxToolCalls: limits.maxToolCalls,
        interactionTtlMs: limits.interactionTtlMs,
      },
      Effect.void,
      {
        issued: () => {},
        read: () => undefined,
        ended: (id, end) => {
          const record = [...executions.values()].find(
            (record) => record.view.interaction?.requestId === id,
          );
          if (record && end === "expired") {
            record.view = {
              ...record.view,
              state: "expired",
              interaction: null,
              reason: "Interaction expired",
            };
            report(record.view);
            if (!record.drain) executions.delete(record.view.id);
          }
        },
      },
    );
    const update = (
      record: { view: PluginExecution; drain?: PromiseWithResolvers<void>; scopeDrained?: boolean },
      value: Partial<PluginExecution>,
    ) => {
      record.view = { ...record.view, ...value };
      if (!["running", "waiting", "answered", "completed"].includes(record.view.state))
        delete record.view.result;
      if (record.scopeDrained && !["running", "waiting", "answered"].includes(record.view.state)) {
        stoppedExecutions.set(record.view.id, record.view.caller);
        record.view.drained = true;
      }
      report(record.view);
      if (
        (!record.drain || record.view.drained) &&
        !["running", "waiting", "answered"].includes(record.view.state)
      )
        executions.delete(record.view.id);
      return record.view;
    };
    /**
     * An execution whose driver broke off, at its start or its resume, is over: the question it
     * waited with is used up, so nobody could answer or resume it again.
     */
    const endsWithItsDriver =
      (record: Parameters<typeof update>[0] & { controller: AbortController }) =>
      <A, E, R>(driver: Effect.Effect<A, E, R>) =>
        driver.pipe(
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              record.controller.abort();
              update(record, { state: "cancelled", interaction: null });
            }),
          ),
          Effect.tapError(() =>
            Effect.sync(() => {
              update(record, {
                state: record.controller.signal.aborted ? "cancelled" : "failed",
                interaction: null,
              });
            }),
          ),
        );
    /** The person's setting that refuses a path no tool answered at; undefined when none does. */
    const refusedAt = (context: PluginCaller, path: string) =>
      authorize({ ...context, operation: "refusedTool", path }).pipe(
        Effect.map(({ refused }) => refused),
      );
    const completed = (
      record: {
        view: PluginExecution;
        context: PluginCaller;
        direct: boolean;
        preview: boolean;
        targets: Map<string, PluginExecutionTarget>;
        reviews: WriteReviews;
      },
      result: McpExecutionResult,
      catalog: ReturnType<typeof backend>,
    ) =>
      Effect.gen(function* () {
        if (
          (result.status === "completed" &&
            result.execution.toolCalls.some(({ outcome }) => outcome === "interrupted")) ||
          (result.status === "unavailable" && ["lost", "ended", "answered"].includes(result.reason))
        )
          return update(record, { state: "interrupted", interaction: null });
        if (result.status === "unavailable" && result.reason === "expired")
          return update(record, { state: "expired", interaction: null });
        // Unknown stays unknown for every caller: a direct call (one tool or a batch) that reached
        // a server or device tool whose answer was lost ends interrupted, never completed, and
        // nothing repeats it. A refusal the Host knows (Off, offline, outside the grant) is an
        // answer and stays one; a program reads either as data and decides for itself.
        const unknown = record.direct ? directOutcomeUnknown(result) : undefined;
        const pending = result.status === "approval-required" || result.status === "input-required";
        const refusals = new Map<string, BlockedCall>();
        // The result stands without its reason when that can't be read.
        for (const path of unansweredPaths(result, record.direct)) {
          const refused = yield* refusedAt(record.context, path).pipe(
            Effect.catch(() => Effect.succeed(undefined)),
          );
          if (refused) refusals.set(path, refused.blocked);
        }
        const presented = pending
          ? result
          : record.direct
            ? projectDirectPluginTools(
                result,
                (path) => refusals.get(path) ?? catalog.blockedNamespace(path),
              )
            : projectRefusedProgram(result, (path) => refusals.get(path), record.reviews.refusals);
        const sizeLimit = pending
          ? interactionBytes
          : z.object({ hostPresentation: z.literal("mcp") }).safeParse(presented).success
            ? directMcpResultBytes
            : executionResultBytes;
        const returned =
          jsonBytes(presented) <= sizeLimit
            ? presented
            : !pending && record.preview
              ? shortenDirectResult(presented, sizeLimit)
              : undefined;
        if (returned === undefined) {
          if (pending)
            yield* manager.discard(
              record.view.caller,
              Schema.decodeUnknownSync(InteractionId)(result.requestId),
            );
          return update(record, {
            state: pending ? "failed" : "interrupted",
            interaction: null,
            reason: pluginResultTooLarge,
          });
        }
        const answer = operations.execute.output.shape.result.parse(
          JSON.parse(JSON.stringify(returned)),
        );
        const token =
          result.status === "input-required"
            ? result.elicitation._meta?.["opensteer/review"]
            : null;
        const review = typeof token === "string" ? record.reviews.pending.get(token) : undefined;
        const interaction = pending ? JSON.parse(JSON.stringify(result)) : null;
        if (review) {
          interaction.status = "approval-required";
          interaction.invocation = {
            app: review.target.plugin,
            version: review.target.version,
            tool: review.target.tool,
            input: review.input,
          };
        }
        const settled = update(record, {
          review,
          state: pending ? "waiting" : unknown ? "interrupted" : "completed",
          targets: [...record.targets.values()],
          interaction,
          result: answer,
          ...(unknown ? { reason: unknown } : {}),
        });
        // An interrupted execution keeps no result; the caller that made this call alone still
        // reads which of its calls lost its answer.
        return unknown ? { ...settled, result: answer } : settled;
      });
    const request = (
      operation: ToolOperation,
      raw: unknown,
      context: PluginCaller,
      signal: AbortSignal,
      permission: PluginAuthorizationResult,
    ) =>
      Effect.gen(function* () {
        switch (operation) {
          case "resolveTools":
          case "search":
          case "describe": {
            // This response's inventory, which the backend marks each blocked app and tool from.
            const providers = yield* Effect.cached(providersFor(context));
            const discovery = backend(
              context,
              undefined,
              false,
              () => providers,
              permission.connected,
              undefined,
              undefined,
              true,
            );
            if (operation === "resolveTools") {
              const { paths } = operations.resolveTools.input.parse(raw);
              const resolved = yield* resolveCatalogTools(
                // A call is about one operation: each tool of a local provider carries its own
                // reason here, its app's when it has none, where a listing says the app's once.
                backend(
                  context,
                  undefined,
                  false,
                  () => Effect.map(providers, (listed) => listed.map(eachToolSaysWhy)),
                  permission.connected,
                ),
                paths,
              );
              const named = [];
              for (const [index, entry] of resolved.entries()) {
                const refused = entry ? undefined : yield* refusedAt(context, paths[index]!);
                named.push(entry ?? (refused?.tool ? { ...refused, tool: refused.tool } : null));
              }
              return named;
            }
            const result =
              operation === "search"
                ? yield* searchCatalog(discovery, Schema.decodeUnknownSync(SearchInput)(raw))
                : yield* describeCatalog(discovery, operations.describe.input.parse(raw));
            return result;
          }
          case "call":
          case "execute": {
            const call = operation === "call" ? operations.call.input.parse(raw) : undefined;
            const executionId = (call ?? operations.execute.input.parse(raw)).executionId;
            const id = executionId ?? randomUUID();
            if (stoppedExecutions.has(id) || executions.has(id))
              return yield* Effect.fail(
                new PluginExecutionRefused("invalid", "Execution already stopped or running"),
              );
            const controller = new AbortController();
            const drain = executionId ? Promise.withResolvers<void>() : undefined;
            let managerStarted = false;
            const record = {
              view: {
                id,
                caller: context.caller,
                state: "running" as const,
                interaction: null,
              } as PluginExecution,
              context,
              controller,
              driving: true,
              driverDone: Promise.withResolvers<void>(),
              direct: call !== undefined,
              preview: call?.preview === true,
              targets: new Map<string, PluginExecutionTarget>(),
              reviews: {
                pending: new Map(),
                namespaces: new Map(),
                refusals: [],
                ...(call ? { approved: call.reviewed } : {}),
              } as WriteReviews,
              scopeDrained: false,
              ...(drain ? { drain } : {}),
            };
            if (drain)
              void drain.promise.then(() => {
                record.scopeDrained = true;
                if (["running", "waiting", "answered"].includes(record.view.state)) return;
                update(record, { drained: true });
              });
            executions.set(id, record);
            report(record.view);
            const abort = () => controller.abort();
            signal.addEventListener("abort", abort, { once: true });
            return yield* Effect.gen(function* () {
              const program = call
                ? callTools(call)
                : executeProgram(operations.execute.input.parse(raw).code);
              const catalog = backend(
                context,
                id,
                record.direct,
                undefined,
                false,
                record.targets,
                record.reviews,
                !record.direct,
              );
              const result = yield* Effect.tryPromise({
                try: () =>
                  run(
                    manager
                      .execute(
                        context.caller,
                        catalog,
                        program,
                        "result",
                        // The backend already obtained consent for this exact write, even for
                        // tools without a plugin-defined approval policy.
                        "client",
                        drain
                          ? {
                              id,
                              onAdmitted: () => {
                                managerStarted = true;
                              },
                              onDrained: drain.resolve,
                            }
                          : undefined,
                      )
                      .pipe(
                        Effect.provideService(CurrentPluginRequest, {
                          context,
                          operation: "call",
                          execution: id,
                          ...(permission.connected ? { connected: true as const } : {}),
                        }),
                      ),
                    controller.signal,
                  ),
                catch: (error) =>
                  error instanceof Error ? error : new Error("Plugin execution failed"),
              }).pipe(endsWithItsDriver(record));
              return yield* completed(record, result, catalog);
            }).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  if (!managerStarted) drain?.resolve();
                  record.driving = false;
                  record.driverDone.resolve();
                  signal.removeEventListener("abort", abort);
                }),
              ),
            );
          }
          case "resultAccess": {
            const { targets } = operations.resultAccess.input.parse(raw);
            for (const target of targets) {
              const permission = yield* authorize({
                ...context,
                operation: "resultAccess",
                plugin: target.plugin,
                version: target.version,
                tool: target.tool,
                userAccounts: target.userAccounts,
                write: target.write,
              });
              if (!permission.allowed) return false;
              if (isLocalProviderId(target.plugin)) {
                const providers = yield* providersFor(context);
                if (
                  !providers.some(
                    (provider) =>
                      provider.id === target.plugin &&
                      !provider.blocked &&
                      provider.tools.some(
                        (tool) =>
                          tool.name === target.tool &&
                          localToolVersion(provider, tool) === target.version,
                      ),
                  )
                )
                  return false;
              } else {
                if (!sandbox) return false;
                const { engine, owner, accounts: accountAdapter } = sandbox;
                const app = AppId.make(target.plugin);
                if ((yield* engine.apps.get({ app, owner })).activeVersion !== target.version)
                  return false;
                if (
                  accountSelectionDigest(
                    // A call that named an account ran with that one alone.
                    confineAccounts(
                      yield* accountAdapter.accounts(
                        app,
                        undefined,
                        permission.accountAccess?.[app],
                        target.write,
                        target.tool,
                      ),
                      target.userAccounts ?? [],
                    ),
                  ) !== target.accountSelection
                )
                  return false;
              }
            }
            return true;
          }
          case "executions":
            return [...executions.values()]
              .filter((record) => record.context.caller === context.caller)
              .map((record) => record.view);
          case "answer":
          case "resume":
          case "cancel": {
            const input =
              operation === "answer"
                ? operations.answer.input.parse(raw)
                : operations.resume.input.parse(raw);
            const record = executions.get(input.execution);
            if (!record && operation === "cancel") {
              const prior = stoppedExecutions.get(input.execution);
              if (!prior || prior === context.caller) {
                stoppedExecutions.set(input.execution, context.caller);
                return {
                  id: input.execution,
                  caller: context.caller,
                  state: "cancelled",
                  interaction: null,
                  drained: true,
                };
              }
            }
            if (
              !record ||
              record.context.caller !== context.caller ||
              record.context.mode !== context.mode
            )
              return yield* Effect.fail(
                new PluginServiceError("forbidden", "Execution is unavailable to this caller"),
              );
            if (operation === "cancel") {
              record.controller.abort();
              yield* Effect.promise(() => record.driverDone.promise);
              if (record.drain) {
                yield* manager.drain(context.caller, record.view.id);
                yield* Effect.promise(() => record.drain!.promise);
                stoppedExecutions.set(record.view.id, context.caller);
                executions.delete(record.view.id);
                return {
                  id: record.view.id,
                  caller: context.caller,
                  state: "cancelled",
                  interaction: null,
                  drained: true,
                };
              }
              if (record.view.interaction)
                yield* manager.discard(
                  context.caller,
                  Schema.decodeUnknownSync(InteractionId)(record.view.interaction.requestId),
                );
              return update(record, { state: "cancelled", interaction: null });
            }
            if (record.driving)
              return yield* Effect.fail(
                new PluginServiceError("invalid", "Execution already has a driver"),
              );
            const interaction = record.view.interaction;
            if (!interaction)
              return yield* Effect.fail(
                new PluginServiceError("invalid", "Execution has no open interaction"),
              );
            const requestId = Schema.decodeUnknownSync(InteractionId)(interaction.requestId);
            const pending = yield* manager.pendingInteraction(context.caller, requestId);
            const targets = [...record.targets.values()];
            if (pending?.status === "approval-required") {
              const call = pending.invocation;
              targets.push({
                plugin: call.app,
                tool: call.tool,
                version: call.version,
                write: call.kind !== "query",
                userAccounts: Object.values(invocationAccounts(call).user ?? {}).flat(),
              });
            }
            for (const { plugin, version, tool, write, userAccounts } of targets) {
              const access = yield* authorize({
                ...context,
                execution: record.view.id,
                operation,
                plugin,
                version,
                tool,
                write,
                userAccounts,
              });
              if (!access.allowed) {
                yield* manager.discard(context.caller, requestId);
                return update(record, {
                  state: "cancelled",
                  interaction: null,
                  reason:
                    access.reason === "plugin-ask"
                      ? pluginAskMessage
                      : "Plugin access changed while the call was waiting.",
                });
              }
            }
            if (pending)
              yield* backend(context, record.view.id, record.direct).authorizeElicitation(
                pending.status === "approval-required"
                  ? { app: pending.invocation.app, tool: pending.invocation.tool }
                  : pending.tool,
              );
            if (operation === "answer") {
              const answered = yield* manager.answerInBrowser(
                context.caller,
                requestId,
                Schema.decodeUnknownSync(ElicitationResponse)(
                  operations.answer.input.parse(raw).response,
                ),
              );
              return answered.status === "answered"
                ? update(record, { state: "answered" })
                : update(record, { state: "expired", interaction: null });
            }
            const response = yield* manager.browserAnswer(context.caller, requestId, 0);
            if (!response)
              return yield* Effect.fail(
                new PluginServiceError("invalid", "The interaction has not been answered"),
              );
            record.driving = true;
            record.driverDone = Promise.withResolvers<void>();
            const abort = () => record.controller.abort();
            signal.addEventListener("abort", abort, { once: true });
            return yield* Effect.gen(function* () {
              const catalog = backend(
                context,
                record.view.id,
                record.direct,
                undefined,
                false,
                record.targets,
                record.reviews,
                !record.direct,
              );
              return yield* completed(
                record,
                yield* Effect.tryPromise({
                  try: () =>
                    run(
                      manager
                        .resume(context.caller, catalog, {
                          requestId,
                          response,
                        })
                        .pipe(
                          Effect.provideService(CurrentPluginRequest, {
                            context,
                            operation: "resume",
                            execution: record.view.id,
                            ...(permission.connected ? { connected: true as const } : {}),
                          }),
                        ),
                      record.controller.signal,
                    ),
                  catch: (error) =>
                    error instanceof Error ? error : new Error("Plugin resume failed"),
                }).pipe(endsWithItsDriver(record)),
                catalog,
              );
            }).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  record.driving = false;
                  record.driverDone.resolve();
                  signal.removeEventListener("abort", abort);
                }),
              ),
            );
          }
        }
      });
    return { request, executions, stoppedExecutions, backend };
  });
/** A local provider as a call to one of its tools reads it: every tool with its own reason. */
function eachToolSaysWhy(provider: PluginHostProvider): PluginHostProvider {
  if (!provider.blocked) return provider;
  const { blocked, ...rest } = provider;
  return {
    ...rest,
    toolBlockers: Object.fromEntries(
      provider.tools.map(({ name }) => [name, provider.toolBlockers?.[name] ?? blocked]),
    ),
  };
}
