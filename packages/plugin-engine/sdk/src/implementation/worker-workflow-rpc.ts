/** Invocation-owned RPC capabilities preserve the Effect context across Dynamic Worker calls. */
import { Cause, Effect, Redacted, Schema, SchemaIssue } from "effect";
import {
  WorkflowFailure,
  WorkflowRpcCommand,
  WorkflowRpcResult,
  WorkflowControlCommand,
  WorkflowRun,
  WorkflowRunPage,
  type WorkflowExecution,
  type WorkflowHostControls,
  type WorkflowRpc,
  OpensteerCallFailed,
  OpensteerCommand,
  OpensteerReply,
  type OpensteerHostControls,
} from "apps/contracts";

const reply = <A>(effect: Effect.Effect<A, unknown>) =>
  effect.pipe(
    Effect.matchCause({
      onSuccess: (value) => ({ ok: true as const, value }),
      onFailure: (cause) => {
        const error = Cause.squash(cause);
        return {
          ok: false as const,
          error: Schema.is(WorkflowFailure)(error)
            ? error
            : new WorkflowFailure({ reason: "engine", retryable: true }),
        };
      },
    }),
    Effect.flatMap(Schema.encodeUnknownEffect(WorkflowRpcResult)),
  );
/** A run's step dispatcher cannot change its run or app identity. */
export const invocationWorkflow = (
  execution: WorkflowExecution,
  signal: AbortSignal,
): Effect.Effect<WorkflowRpc> =>
  Effect.gen(function* () {
    const services = yield* Effect.context<never>();
    // One stamped Home control set per step attempt: a retried or replayed attempt counts its
    // calls from the start again, so it makes the same calls under the same keys.
    const steps = new Map<string, OpensteerHostControls>();
    const stepHome = (step: string) => {
      const current = steps.get(step) ?? execution.opensteer?.(step);
      if (current !== undefined) steps.set(step, current);
      return current;
    };
    return (input, callback) =>
      Effect.runPromiseWith(services)(
        reply(
          Effect.gen(function* () {
            const command = yield* Schema.decodeUnknownEffect(WorkflowRpcCommand)(input);
            switch (command.operation) {
              case "do": {
                if (callback === undefined)
                  return yield* new WorkflowFailure({ reason: "input", retryable: false });
                return yield* execution.driver.do(command.name, command.options, () =>
                  Effect.sync(() =>
                    steps.delete(command.name.slice(command.name.lastIndexOf(":") + 1)),
                  ).pipe(
                    Effect.andThen(
                      Effect.tryPromise({
                        try: () => callback(),
                        catch: () => new WorkflowFailure({ reason: "engine", retryable: true }),
                      }).pipe(
                        Effect.flatMap(Schema.decodeUnknownEffect(WorkflowRpcResult)),
                        Effect.mapError(
                          () => new WorkflowFailure({ reason: "engine", retryable: true }),
                        ),
                        Effect.flatMap((result) =>
                          result.ok ? Effect.succeed(result.value) : Effect.fail(result.error),
                        ),
                      ),
                    ),
                  ),
                );
              }
              case "opensteer":
                // Answered as an `OpensteerReply`; a refusal is the step's to read, not a failure.
                return yield* opensteerReply(stepHome(command.step), command.command);
              case "sleep":
                return yield* execution.driver
                  .sleep(command.name, command.duration)
                  .pipe(Effect.as(null));
              case "until":
                return yield* execution.driver
                  .sleepUntil(command.name, command.timestamp)
                  .pipe(Effect.as(null));
              case "context": {
                const context = yield* execution.resolve();
                return Redacted.value(context.accounts);
              }
              case "invoke":
                // RPC Promise cancellation cannot interrupt its remote callee. Apply
                // the attempt deadline on the host that owns the storage transaction.
                return yield* execution.invoke(command).pipe(
                  Effect.timeout(command.timeout),
                  Effect.catchTag("TimeoutError", () =>
                    Effect.fail(new WorkflowFailure({ reason: "engine", retryable: true })),
                  ),
                );
            }
          }),
        ),
        { signal },
      );
  });
const issues = SchemaIssue.makeFormatterStandardSchemaV1();
const controlOperations = ["start", "get", "list", "terminate"] as const;
/**
 * A control call the host refused before it reached the engine. Names each invalid field and the
 * rule it broke; the messages describe the schema, not the value.
 */
const invalidControl = (input: unknown, error: Schema.SchemaError) => {
  const operation =
    typeof input === "object" && input !== null && "operation" in input
      ? controlOperations.find((name) => name === input.operation)
      : undefined;
  const fields = issues(error.issue)
    .issues.slice(0, 4)
    .map(({ path, message }) => {
      const field = (path ?? []).map(String).join(".");
      return `${field === "" ? "input" : field}: ${message.slice(0, 200)}`;
    });
  return new WorkflowFailure({
    reason: "input",
    retryable: false,
    message: `${operation === undefined ? "The workflow call" : `ctx.workflows.${operation}`} was refused before PluginEngine started or changed any run. ${fields.join("; ")}.`,
  });
};
/**
 * App-scoped lifecycle management uses the same private callback transport as step execution.
 * Runs are sent in their encoded form, so apps built before a field's rename read its former name.
 */
export const invocationWorkflowControls = (controls: WorkflowHostControls, signal: AbortSignal) =>
  Effect.gen(function* () {
    const services = yield* Effect.context<never>();
    const run = Schema.encodeEffect(WorkflowRun);
    return (input: unknown): Promise<unknown> =>
      Effect.runPromiseWith(services)(
        reply(
          Effect.gen(function* () {
            const command = yield* Schema.decodeUnknownEffect(WorkflowControlCommand)(input).pipe(
              Effect.mapError((error) => invalidControl(input, error)),
            );
            yield* Effect.annotateCurrentSpan("pluginEngine.workflow.operation", command.operation);
            switch (command.operation) {
              case "start":
                return yield* controls.start(command).pipe(Effect.flatMap(run));
              case "get":
                return yield* controls.get(command).pipe(Effect.flatMap(run));
              case "list":
                return yield* controls
                  .list(command)
                  .pipe(Effect.flatMap(Schema.encodeEffect(WorkflowRunPage)));
              case "terminate":
                return yield* controls.terminate(command).pipe(Effect.flatMap(run));
            }
          }).pipe(
            Effect.tapError((error) =>
              Schema.is(WorkflowFailure)(error)
                ? Effect.annotateCurrentSpan({
                    "pluginEngine.workflow.failure.reason": error.reason,
                    "pluginEngine.workflow.failure.retryable": error.retryable,
                  })
                : Effect.void,
            ),
            Effect.withSpan("workflow.control"),
          ),
        ),
        { signal },
      );
  });

/** A control call the app made for `ctx.opensteer`, not for its workflows. */
const OpensteerControl = Schema.Struct({
  operation: Schema.Literal("opensteer"),
  command: Schema.Unknown,
});
const opensteerReply = (opensteer: OpensteerHostControls | undefined, command: unknown) =>
  Schema.decodeUnknownEffect(OpensteerCommand)(command).pipe(
    Effect.mapError(
      () =>
        new OpensteerCallFailed({
          code: "bad_request",
          message: "The ctx.opensteer call was refused before it reached the Home.",
        }),
    ),
    Effect.flatMap((command) =>
      opensteer === undefined
        ? Effect.fail(
            new OpensteerCallFailed({
              code: "unavailable",
              message: "This invocation cannot reach the Home; nothing was sent.",
            }),
          )
        : opensteer.request(command),
    ),
    Effect.matchCause({
      onSuccess: (value) => ({ ok: true as const, value }),
      onFailure: (cause) => {
        const error = Cause.squash(cause);
        return {
          ok: false as const,
          // A defect after the request may have left the Home; it is never reported as refused.
          error: Schema.is(OpensteerCallFailed)(error)
            ? error
            : new OpensteerCallFailed({
                code: "outcome_unknown",
                message: "The Home call failed after it may have been sent. It was not repeated.",
              }),
        };
      },
    }),
    Effect.flatMap(Schema.encodeUnknownEffect(OpensteerReply)),
    Effect.withSpan("opensteer.call"),
  );
/**
 * One invocation's control callback: workflow management and `ctx.opensteer` share the transport
 * the isolate already has. Either capability may be absent; a call to an absent one is refused.
 */
export const invocationControls = (
  workflows: WorkflowHostControls | undefined,
  opensteer: OpensteerHostControls | undefined,
  signal: AbortSignal,
) =>
  Effect.gen(function* () {
    const services = yield* Effect.context<never>();
    const manage =
      workflows === undefined ? undefined : yield* invocationWorkflowControls(workflows, signal);
    return (input: unknown): Promise<unknown> =>
      Schema.is(OpensteerControl)(input)
        ? Effect.runPromiseWith(services)(opensteerReply(opensteer, input.command), { signal })
        : manage !== undefined
          ? manage(input)
          : Effect.runPromiseWith(services)(
              reply(Effect.fail(new WorkflowFailure({ reason: "unavailable", retryable: false }))),
              { signal },
            );
  });
