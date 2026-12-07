import { Effect, Exit } from "effect";
import { describe, expect, it } from "vitest";
import { OpensteerCallFailed, WorkflowFailure, type OpensteerCommand } from "apps/contracts";
import { isolatedOpensteer, isolatedWorkflowExecution } from "apps/host";
import { invocationControls, invocationWorkflow } from "./worker-workflow-rpc.ts";

const failure = (exit: Exit.Exit<unknown, OpensteerCallFailed>) => {
  if (Exit.isSuccess(exit)) throw new Error("expected a failure");
  const reason = exit.cause.reasons.find((entry) => entry._tag === "Fail");
  return (reason as { error: OpensteerCallFailed } | undefined)?.error;
};

/** The isolate's `ctx.opensteer` over the same control callback a real invocation gets. */
const isolate = async (request: (command: OpensteerCommand) => Effect.Effect<unknown, unknown>) => {
  const seen: OpensteerCommand[] = [];
  const control = await Effect.runPromise(
    invocationControls(
      undefined,
      {
        request: (command) => {
          seen.push(command);
          return request(command) as never;
        },
      },
      new AbortController().signal,
    ),
  );
  return { opensteer: isolatedOpensteer(control), seen };
};

describe("ctx.opensteer over the invocation's control callback", () => {
  it("carries a command to the engine and its value back", async () => {
    const { opensteer, seen } = await isolate(() => Effect.succeed({ created: "thr_1" }));
    const value = await Effect.runPromise(
      opensteer.request({
        method: "home.tools.call",
        name: "opensteer_task_create",
        input: { title: "x" },
        idempotencyKey: "k",
      }),
    );
    expect(value).toEqual({ created: "thr_1" });
    expect(seen).toEqual([
      {
        method: "home.tools.call",
        name: "opensteer_task_create",
        input: { title: "x" },
        idempotencyKey: "k",
      },
    ]);
  });

  it("returns the engine's refusal as written", async () => {
    const { opensteer } = await isolate(() =>
      Effect.fail(
        new OpensteerCallFailed({ code: "not_found", message: "That item is unavailable." }),
      ),
    );
    const error = failure(
      await Effect.runPromiseExit(opensteer.request({ method: "home.tools.call", name: "nope" })),
    );
    expect(error).toBeInstanceOf(OpensteerCallFailed);
    expect({ code: error?.code, message: error?.message }).toEqual({
      code: "not_found",
      message: "That item is unavailable.",
    });
  });

  it("reports an engine defect after sending as unknown, never as refused", async () => {
    const { opensteer } = await isolate(() => Effect.die(new Error("lost")));
    const error = failure(
      await Effect.runPromiseExit(opensteer.request({ method: "tools.call", name: "refresh" })),
    );
    expect(error?.code).toBe("outcome_unknown");
  });

  it("reads a lost reply as unknown for calls and safe to repeat for list and changed", async () => {
    const opensteer = isolatedOpensteer(() => Promise.reject(new Error("isolate lost the engine")));
    const call = failure(
      await Effect.runPromiseExit(opensteer.request({ method: "home.tools.call", name: "x" })),
    );
    expect(call?.code).toBe("outcome_unknown");
    for (const method of ["home.tools.list", "changed"] as const) {
      const error = failure(await Effect.runPromiseExit(opensteer.request({ method })));
      expect({ code: error?.code, retryable: error?.retryable }).toEqual({
        code: "unavailable",
        retryable: true,
      });
    }
  });

  it("refuses ctx.opensteer in an invocation that has none, and workflow controls it lacks", async () => {
    const control = await Effect.runPromise(
      invocationControls(undefined, undefined, new AbortController().signal),
    );
    const error = failure(
      await Effect.runPromiseExit(isolatedOpensteer(control).request({ method: "changed" })),
    );
    expect(error?.code).toBe("unavailable");
    expect(await control({ operation: "list" })).toMatchObject({
      ok: false,
      error: { reason: "unavailable" },
    });
  });
});

describe("ctx.opensteer inside step.do", () => {
  /** A run whose driver retries each step once, as a failed attempt is retried. */
  const run = (
    opensteer?: (step: string) => { request: (command: unknown) => Effect.Effect<unknown> },
  ) => ({
    runId: "wfr_1" as never,
    driver: {
      do: (_name: string, _options: unknown, work: () => Effect.Effect<unknown, unknown>) =>
        Effect.ignore(work()).pipe(Effect.andThen(work())),
      sleep: () => Effect.void,
      sleepUntil: () => Effect.void,
    },
    resolve: () => Effect.die("unused"),
    invoke: () => Effect.die("unused"),
    ...(opensteer ? { opensteer } : {}),
  });

  it("names each attempt's calls by the step and counts them from the start again", async () => {
    const made: string[] = [];
    const execution = run((step) => {
      made.push(step);
      let seq = 0;
      return { request: () => Effect.succeed({ step, seq: ++seq }) };
    });
    const rpc = await Effect.runPromise(
      invocationWorkflow(execution as never, new AbortController().signal),
    );
    const seen: unknown[] = [];
    const call = () => rpc({ operation: "opensteer", step: "abc", command: { method: "changed" } });
    await rpc({ operation: "do", name: "do:send:abc", options: {} }, async () => {
      seen.push(await call(), await call());
      return { ok: true, value: null };
    });
    const value = (seq: number) => ({ ok: true, value: { ok: true, value: { step: "abc", seq } } });
    // Two attempts, each with its own controls: the retry makes the same two calls again.
    expect(seen).toEqual([value(1), value(2), value(1), value(2)]);
    expect(made).toEqual(["abc", "abc"]);
  });

  it("refuses a step's Home call where the engine reaches no Home", async () => {
    const rpc = await Effect.runPromise(
      invocationWorkflow(run() as never, new AbortController().signal),
    );
    expect(
      await rpc({ operation: "opensteer", step: "abc", command: { method: "changed" } }),
    ).toMatchObject({ ok: true, value: { ok: false, error: { code: "unavailable" } } });
  });
});

describe("a step's context refusal over the run's RPC", () => {
  it("comes back to the step as the typed failure it was, with its message", async () => {
    const refused = new WorkflowFailure({
      reason: "approval",
      retryable: false,
      message: "Stopped: the starter's access changed.",
    });
    const execution = {
      runId: "wfr_1" as never,
      driver: {
        do: (_name: string, _options: unknown, work: () => Effect.Effect<unknown, unknown>) =>
          work(),
        sleep: () => Effect.void,
        sleepUntil: () => Effect.void,
      },
      resolve: () => Effect.fail(refused),
      invoke: () => Effect.die("unused"),
    };
    const rpc = await Effect.runPromise(
      invocationWorkflow(execution as never, new AbortController().signal),
    );
    const isolated = isolatedWorkflowExecution("wfr_1", rpc, new AbortController().signal);
    const exit = await Effect.runPromiseExit(
      isolated.driver.do("first", {} as never, () => isolated.resolve() as never),
    );
    if (Exit.isSuccess(exit)) throw new Error("expected the step to fail");
    const reason = exit.cause.reasons.find((entry) => entry._tag === "Fail");
    const error = (reason as { error: WorkflowFailure } | undefined)?.error;
    expect(error).toBeInstanceOf(WorkflowFailure);
    expect({ reason: error?.reason, retryable: error?.retryable, message: error?.message }).toEqual(
      { reason: "approval", retryable: false, message: "Stopped: the starter's access changed." },
    );
  });
});
