import { Effect, Exit } from "effect";
import { describe, expect, it } from "vitest";
import { OpensteerCallFailed, type OpensteerCommand } from "apps/contracts";
import { isolatedOpensteer } from "apps/host";
import { invocationControls } from "./worker-workflow-rpc.ts";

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
