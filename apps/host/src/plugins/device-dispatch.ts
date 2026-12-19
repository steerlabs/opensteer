import { Effect, Exit, Schema, Scope } from "effect";
import { FormElicitation } from "apps/contracts";
import { canonical } from "@opensteer/plugin-engine-mcp";
import type { PluginServiceOptions } from "./plugin-service.js";
import {
  callbackOperations,
  checkPluginOutputSize,
  interactionBytes,
  jsonBytes,
  operations,
  pluginResultTooLarge,
  PluginServiceError,
  type EngineInit,
  type PluginAuthorization,
  type PluginCaller,
  type PluginOperation,
  type PluginInput,
  type PluginOutput,
} from "./engine-protocol.js";
import { isLocalProviderId } from "./provider-names.js";
import { requirePermission, toolRuntime, type ToolOperation } from "./tool-runtime.js";

const run = <A, E>(effect: Effect.Effect<A, E>, signal?: AbortSignal) =>
  Effect.runPromise(effect, signal ? { signal } : undefined);

// Closing a scope must wait for the transport to settle after signalling cancellation.
// Otherwise a stopped execution could look drained while a write was still leaving Home.
function hostWork<A>(work: (signal: AbortSignal) => Promise<A>) {
  return Effect.suspend(() => {
    let pending: Promise<A> | undefined;
    return Effect.tryPromise({
      try: (signal) => (pending = work(signal)),
      catch: (error) =>
        error instanceof PluginServiceError
          ? error
          : new PluginServiceError("engine", "Host callback failed"),
    }).pipe(
      Effect.onInterrupt(() =>
        Effect.promise(async () => {
          await pending?.catch(() => {});
        }),
      ),
    );
  });
}

type DeviceOperation = Exclude<ToolOperation, "execute">;

/** Direct device work has its own lifetime, independent of any sandbox process generation. */
export function deviceDispatch(options: PluginServiceOptions, limits: EngineInit["limits"]) {
  const scope = Scope.makeUnsafe();
  // Sandbox programs (and batches containing sandbox work) use these same three
  // operations over IPC. No device transport or authority lives in the child.
  const authorize: NonNullable<PluginServiceOptions["authorize"]> =
    options.authorize ??
    (async ({ caller }) => ({
      allowed: caller === options.owner || caller.startsWith(options.owner + ":"),
    }));
  const providers = options.providers ?? (async () => []);
  const call: NonNullable<PluginServiceOptions["providerCall"]> = (input, signal, elicit) => {
    if (!options.providerCall)
      throw new PluginServiceError("unavailable", "Host provider is unavailable");
    return options.providerCall(input, signal, elicit);
  };
  const permissionFor = (input: PluginAuthorization) =>
    hostWork((signal) => authorize(input, signal));
  const tools = Effect.runSync(
    toolRuntime(
      limits,
      (execution) => options.onExecution?.(execution),
      run,
      permissionFor,
      (context) =>
        hostWork(async (signal) =>
          callbackOperations.providers.output.parse(await providers(context, signal)),
        ),
      (input, elicit) =>
        hostWork(async (signal) => {
          const result = await call(input, signal, async (request, lifetime) => {
            if (!elicit)
              throw new PluginServiceError("invalid", "This call cannot ask the person for input");
            if (jsonBytes(request) > interactionBytes)
              throw new PluginServiceError("invalid", pluginResultTooLarge);
            const answer = await run(
              elicit(Schema.decodeUnknownSync(FormElicitation)(request), lifetime),
              lifetime,
            );
            return {
              action: answer.action,
              ...(answer.action === "accept" && answer.content
                ? { content: JSON.parse(JSON.stringify(answer.content)) }
                : {}),
            };
          });
          return callbackOperations.providerCall.output.parse(result);
        }),
    ).pipe(Effect.provideService(Scope.Scope, scope)),
  );

  const owns = (id: string) => tools.executions.has(id) || tools.stoppedExecutions.has(id);
  const request = async <K extends DeviceOperation>(
    operation: K,
    raw: unknown,
    context: PluginCaller,
    signal: AbortSignal,
  ) => {
    const input = operations[operation].input.parse(raw) as PluginInput<K>;
    const execution = "execution" in input ? input.execution : undefined;
    const permission = await run(
      permissionFor({ ...context, operation, ...(execution ? { execution } : {}) }).pipe(
        requirePermission,
      ),
      signal,
    );
    signal.throwIfAborted();
    const result = await run(
      tools.request(operation, input, context, signal, permission),
      signal,
    ).catch((error: unknown) => {
      if (signal.aborted)
        throw new PluginServiceError(
          "cancelled",
          "Plugin operation cancelled; earlier calls may have taken effect",
        );
      throw error;
    });
    checkPluginOutputSize(operation, result);
    return operations[operation].output.parse(result) as PluginOutput<K>;
  };

  return {
    authorize,
    providers,
    call,
    owns,
    active: () => [...tools.executions.values()].map((record) => record.view),
    request,
    close: () => run(Scope.close(scope, Exit.void)),
    async route(
      operation: PluginOperation,
      input: unknown,
      context: PluginCaller,
      signal: AbortSignal,
      deviceCatalogOnly: () => Promise<boolean>,
    ): Promise<DeviceOperation | undefined> {
      switch (operation) {
        case "executions":
          return (await deviceCatalogOnly()) ? operation : undefined;
        case "answer":
        case "resume":
        case "cancel":
          return owns(operations[operation].input.parse(input).execution) ? operation : undefined;
        case "resultAccess":
          return operations.resultAccess.input
            .parse(input)
            .targets.every((target) => isLocalProviderId(target.plugin))
            ? operation
            : undefined;
        case "search": {
          const { namespace } = operations.search.input.parse(input);
          if (namespace && canonical(namespace).startsWith("local-")) return operation;
          return (await deviceCatalogOnly()) ? operation : undefined;
        }
        case "describe":
        case "resolveTools":
        case "call": {
          let paths: string[];
          if (operation === "call") {
            const { calls, executionId } = operations.call.input.parse(input);
            // Owner sandbox calls have already resolved their part and pinned its authority.
            if (executionId?.startsWith("owner:")) return;
            paths = (Array.isArray(calls) ? calls : [calls]).map(({ path }) => path);
          } else paths = operations[operation].input.parse(input).paths;
          if (paths.every((path) => canonical(path).startsWith("local-"))) return operation;
          // A packaged server can share its namespace with the sandbox. Let the catalog
          // resolve the exact escaped tool name before choosing which part runs it.
          if (
            !options.providers ||
            context.caller === options.owner ||
            paths.length > limits.maxToolCalls
          )
            return;
          const resolved = await request("resolveTools", { paths }, context, signal);
          // A mixed batch needs a single driver for ordering, interactions and cancellation.
          return resolved.every((entry) => entry !== null) ? operation : undefined;
        }
        default:
          return;
      }
    },
  };
}
