import { Effect, Exit } from "effect";
import { describe, expect, it } from "vitest";
import { OpensteerCallFailed } from "apps/contracts";
import { InvocationRun, InvocationStep } from "@opensteer/plugin-engine-sdk/core";
import { CurrentPluginRequest } from "./engine-authority.js";
import { engineHomeControls, homeInvocation, type EngineHomeOptions } from "./engine-home-calls.js";
import type { HomeCallInput, HomeCallResult } from "./engine-protocol.js";

const target = { app: "app_one", build: "bld_one" };

function home(reply: (input: HomeCallInput) => Effect.Effect<HomeCallResult, unknown>) {
  const sent: HomeCallInput[] = [];
  const changed: string[] = [];
  const options: EngineHomeOptions = {
    homeCall: (input) => {
      sent.push(input);
      return reply(input);
    },
    changed: (plugin) => Effect.sync(() => changed.push(plugin)),
    deployment: (app, build) =>
      Effect.succeed(app === "app_one" && build === "bld_one" ? "dpl_one" : undefined),
  };
  return { options, sent, changed };
}

const failure = (exit: Exit.Exit<unknown, OpensteerCallFailed>) => {
  if (Exit.isSuccess(exit)) throw new Error("expected a failure");
  const error = exit.cause.reasons.find((reason) => reason._tag === "Fail");
  return (error as { error: OpensteerCallFailed } | undefined)?.error;
};

describe("engine Home calls", () => {
  it("names a workflow step and a scheduled run the same on every attempt", async () => {
    const step = await Effect.runPromise(
      homeInvocation(false).pipe(Effect.provideService(InvocationStep, "wfr_1:step-a")),
    );
    const again = await Effect.runPromise(
      homeInvocation(false).pipe(Effect.provideService(InvocationStep, "wfr_1:step-a")),
    );
    expect(step).toEqual({ invocation: "workflow:wfr_1:step-a", workflowRun: "wfr_1" });
    expect(again).toEqual(step);
    const scheduled = await Effect.runPromise(
      homeInvocation(false).pipe(Effect.provideService(InvocationRun, "run_1")),
    );
    expect(scheduled).toEqual({ invocation: "schedule:run_1", execution: "schedule:run_1" });
  });

  it("gives each call under an execution its own identity, and a webhook a new one", async () => {
    const request = {
      context: { caller: "personal", mode: "automatic" as const },
      operation: "call",
      execution: "exe_1",
    };
    const first = await Effect.runPromise(
      homeInvocation(false).pipe(Effect.provideService(CurrentPluginRequest, request)),
    );
    const second = await Effect.runPromise(
      homeInvocation(false).pipe(Effect.provideService(CurrentPluginRequest, request)),
    );
    expect(first?.execution).toBe("exe_1");
    expect(first?.invocation.startsWith("exe_1:")).toBe(true);
    expect(second?.invocation).not.toBe(first?.invocation);
    const webhook = await Effect.runPromise(homeInvocation(true));
    expect(webhook?.invocation.startsWith("webhook:")).toBe(true);
    expect(webhook?.execution).toBeUndefined();
    expect(await Effect.runPromise(homeInvocation(false))).toBeUndefined();
  });

  it("stamps each call and counts only calls that may act", async () => {
    const { options, sent, changed } = home(() => Effect.succeed({ ok: true, value: { done: 1 } }));
    const controls = engineHomeControls(options, target, {
      invocation: "exe_1:a",
      execution: "exe_1",
    });
    await Effect.runPromise(controls.request({ method: "home.tools.list" }));
    await Effect.runPromise(
      controls.request({
        method: "home.tools.call",
        name: "opensteer_task_create",
        input: { title: "x" },
      }),
    );
    await Effect.runPromise(controls.request({ method: "changed" }));
    await Effect.runPromise(
      controls.request({
        method: "tools.call",
        name: "refresh",
        input: {},
      }),
    );
    await Effect.runPromise(
      controls.request({ method: "home.tools.call", name: "browser_use", idempotencyKey: "k" }),
    );
    expect(changed).toEqual(["app_one"]);
    expect(sent).toEqual([
      {
        plugin: "app_one",
        deployment: "dpl_one",
        execution: "exe_1",
        invocation: "exe_1:a",
        seq: 0,
        method: "home.tools.list",
      },
      {
        plugin: "app_one",
        deployment: "dpl_one",
        execution: "exe_1",
        invocation: "exe_1:a",
        seq: 0,
        method: "home.tools.call",
        name: "opensteer_task_create",
        input: { title: "x" },
      },
      {
        plugin: "app_one",
        deployment: "dpl_one",
        execution: "exe_1",
        invocation: "exe_1:a",
        seq: 1,
        method: "tools.call",
        name: "refresh",
        input: {},
      },
      {
        plugin: "app_one",
        deployment: "dpl_one",
        execution: "exe_1",
        invocation: "exe_1:a",
        seq: 2,
        method: "home.tools.call",
        name: "browser_use",
        key: "k",
      },
    ]);
  });

  it("passes the Home's refusal through as it was written", async () => {
    const { options } = home(() =>
      Effect.succeed({ ok: false, code: "not_found", message: "That item is unavailable." }),
    );
    const exit = await Effect.runPromiseExit(
      engineHomeControls(options, target, { invocation: "webhook:1" }).request({
        method: "home.tools.call",
        name: "nope",
      }),
    );
    const error = failure(exit);
    expect(error).toBeInstanceOf(OpensteerCallFailed);
    expect({ code: error?.code, message: error?.message }).toEqual({
      code: "not_found",
      message: "That item is unavailable.",
    });
  });

  it("reports a lost reply as unknown for calls and never sends again", async () => {
    const { options, sent } = home(() => Effect.fail(new Error("engine lost the Host")));
    const controls = engineHomeControls(options, target, { invocation: "webhook:1" });
    const call = failure(
      await Effect.runPromiseExit(
        controls.request({ method: "home.tools.call", name: "opensteer_task_create" }),
      ),
    );
    expect(call?.code).toBe("outcome_unknown");
    const own = failure(
      await Effect.runPromiseExit(controls.request({ method: "tools.call", name: "refresh" })),
    );
    expect(own?.code).toBe("outcome_unknown");
    const list = failure(
      await Effect.runPromiseExit(controls.request({ method: "home.tools.list" })),
    );
    expect(list?.code).toBe("unavailable");
    expect(sent).toHaveLength(3);
  });

  it("sends nothing for a build that is no deployment of the plugin", async () => {
    const { options, sent } = home(() => Effect.succeed({ ok: true, value: null }));
    const exit = await Effect.runPromiseExit(
      engineHomeControls(
        options,
        { app: "app_one", build: "bld_gone" },
        { invocation: "x" },
      ).request({
        method: "home.tools.call",
        name: "opensteer_task_create",
      }),
    );
    expect(failure(exit)?.code).toBe("unavailable");
    expect(sent).toEqual([]);
  });
});
