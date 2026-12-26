import { describe, expect, it, vi } from "vitest";
import type { HarnessAuthenticationEnvelope } from "@opensteer/client/host";
import { controlledClientSession } from "../test-support/client-connection.js";
import {
  harnessAuthenticationEnsureDue,
  harnessAuthenticationEnsureIntervalMs,
  harnessAuthenticationSettled,
  nextHarnessAuthenticationSession,
  releaseHarnessAuthentication,
  startAccountSignIn,
  startHarnessAuthentication,
  type HarnessAuthenticationClient,
  type HarnessAuthenticationSession,
  type HarnessAuthenticationView,
  type LoopbackAuthRelay,
} from "./harness-authentication.js";

function envelope(
  environmentStatus: HarnessAuthenticationEnvelope["environmentStatus"],
  authentication: HarnessAuthenticationEnvelope["authentication"],
): HarnessAuthenticationEnvelope {
  return { authentication, environmentStatus };
}

function pending(userCode: string): HarnessAuthenticationEnvelope {
  return envelope("connected", {
    challenge: { kind: "device-code", userCode, verificationUrl: "https://chatgpt.com/device" },
    status: "pending",
  });
}

function fold(...envelopes: readonly HarnessAuthenticationEnvelope[]) {
  let session: HarnessAuthenticationSession | null = null;
  for (const next of envelopes) session = nextHarnessAuthenticationSession(session, next);
  return session as HarnessAuthenticationSession;
}

describe("harness authentication state matrix", () => {
  it("reports a disconnected Runner as requiring the person", () => {
    expect(fold(envelope("disconnected", { status: "not-started" })).view).toEqual({
      kind: "disconnected",
    });
  });

  it("treats connected-but-not-started as the Host about to start the flow", () => {
    expect(fold(envelope("connected", { status: "not-started" })).view).toEqual({
      kind: "starting",
    });
  });

  it("surfaces the device code, the outcome, and the failure detail", () => {
    expect(fold(pending("ABCD-1234")).view).toEqual({
      codeReplaced: false,
      inputKind: "code",
      kind: "pending",
      userCode: "ABCD-1234",
      verificationUrl: "https://chatgpt.com/device",
    });
    expect(fold(envelope("connected", { status: "ready" })).view).toEqual({ kind: "ready" });
    expect(fold(envelope("connected", { detail: "denied", status: "failed" })).view).toEqual({
      detail: "denied",
      kind: "failed",
    });
  });

  it("lets a durable sign-in outcome outrank a stale environment status", () => {
    expect(fold(envelope("disconnected", { status: "ready" })).view).toEqual({ kind: "ready" });
  });

  it("polls every state that is still moving and stops on the ones that need a person", () => {
    const moving: HarnessAuthenticationView[] = [
      { kind: "starting" },
      { kind: "disconnected" },
      { codeReplaced: false, kind: "pending", userCode: "A", verificationUrl: "https://x" },
    ];
    const settled: HarnessAuthenticationView[] = [
      { kind: "ready" },
      { detail: "denied", kind: "failed" },
    ];
    for (const view of moving) expect(harnessAuthenticationSettled(view)).toBe(false);
    for (const view of settled) expect(harnessAuthenticationSettled(view)).toBe(true);
  });
});

describe("device code replacement", () => {
  it("flags a replacement code even across a not-started dip", () => {
    const direct = fold(pending("ABCD-1234"), pending("WXYZ-9876"));
    expect(direct.view).toMatchObject({ codeReplaced: true, userCode: "WXYZ-9876" });

    const viaRestart = fold(
      pending("ABCD-1234"),
      envelope("connected", { status: "not-started" }),
      pending("WXYZ-9876"),
    );
    expect(viaRestart.view).toMatchObject({ codeReplaced: true, userCode: "WXYZ-9876" });
  });

  it("keeps the replacement notice up while the new code is still on screen", () => {
    const session = fold(pending("ABCD-1234"), pending("WXYZ-9876"), pending("WXYZ-9876"));
    expect(session.view).toMatchObject({ codeReplaced: true });
  });

  it("does not flag the first code, nor a code that never changed", () => {
    expect(fold(pending("ABCD-1234")).view).toMatchObject({ codeReplaced: false });
    expect(fold(pending("ABCD-1234"), pending("ABCD-1234")).view).toMatchObject({
      codeReplaced: false,
    });
  });
});

describe("ensure throttle", () => {
  it("re-issues the idempotent ensure at most once every five seconds while not started", () => {
    const view: HarnessAuthenticationView = { kind: "starting" };
    expect(harnessAuthenticationEnsureDue(view, 1_000, 1_000)).toBe(false);
    expect(harnessAuthenticationEnsureDue(view, 1_000, 1_000 + 4_999)).toBe(false);
    expect(
      harnessAuthenticationEnsureDue(view, 1_000, 1_000 + harnessAuthenticationEnsureIntervalMs),
    ).toBe(true);
  });

  it("never re-ensures from any other state", () => {
    const others: HarnessAuthenticationView[] = [
      { codeReplaced: false, kind: "pending", userCode: "A", verificationUrl: "https://x" },
      { kind: "disconnected" },
      { kind: "ready" },
    ];
    for (const view of others) {
      expect(harnessAuthenticationEnsureDue(view, 0, 60_000)).toBe(false);
    }
  });
});

describe("startHarnessAuthentication", () => {
  it("re-ensures a connected work location whose flow has not started, once per interval", async () => {
    const starting = envelope("connected", { status: "not-started" });
    // One ensure, then reads at 1.5 / 3 / 4.5 / 6 s; only the last crosses 5 s.
    const harness = runHarness([starting, starting, starting, starting, starting, starting]);

    await harness.settle();

    expect(harness.get).toHaveBeenCalledTimes(4);
    expect(harness.begin).toHaveBeenCalledTimes(2);
  });

  it("refreshes the Host snapshot exactly once when the sign-in lands", async () => {
    const harness = runHarness([
      envelope("connected", { status: "not-started" }),
      envelope("connected", { status: "ready" }),
    ]);

    await harness.settle();

    expect(harness.refresh).toHaveBeenCalledTimes(1);
    expect(harness.ready).toHaveBeenCalledTimes(1);
    expect(harness.get).toHaveBeenCalledTimes(1);
  });

  it("reports a failure of its own instead of polling into it forever", async () => {
    const starting = envelope("connected", { status: "not-started" });
    const harness = runHarness([starting, starting], { getError: new Error("Not a function") });

    await harness.settle();

    // The failure's own text is never shown: the app says it in its words.
    expect(harness.error).toHaveBeenCalledWith("Opensteer couldn’t complete that action.");
  });

  it("goes quiet after stop, so a closed dialog stops touching the Host", async () => {
    const harness = runHarness([
      envelope("connected", { status: "not-started" }),
      envelope("connected", { status: "not-started" }),
      envelope("connected", { status: "not-started" }),
    ]);

    await harness.tick();
    harness.run.stop();
    await harness.settle();

    expect(harness.get).toHaveBeenCalledTimes(1);
  });
});

describe("releaseHarnessAuthentication", () => {
  it("holds the cancel until the ensure that was in flight at close has landed", async () => {
    const attempt = deferredEnsure({ sleep: () => new Promise<void>(() => undefined) });

    // The person closes the dialog while the ensure POST is still on the wire.
    const released = releaseHarnessAuthentication({
      client: attempt.client,
      environmentId: "environment_1",
      harnessInstanceId: "harnessInstance_1",
      run: attempt.run,
    });
    await attempt.flush();
    expect(attempt.calls).toEqual(["ensure:sent"]);

    attempt.settleEnsure();
    await released;

    expect(attempt.calls).toEqual(["ensure:sent", "ensure:landed", "cancel"]);
  });

  it("stops re-ensuring the moment the dialog closes, so the cancel is the last word", async () => {
    const attempt = deferredEnsure({ sleep: () => new Promise<void>(() => undefined) });

    const released = releaseHarnessAuthentication({
      client: attempt.client,
      environmentId: "environment_1",
      harnessInstanceId: "harnessInstance_1",
      run: attempt.run,
    });
    attempt.settleEnsure();
    await released;
    await attempt.flush();

    expect(attempt.begin).toHaveBeenCalledTimes(1);
    expect(attempt.get).not.toHaveBeenCalled();
  });

  it("cancels anyway once the wait bound elapses, so closing never hangs on a stuck POST", async () => {
    // The bound is the injected sleep; it fires while the ensure never settles.
    const attempt = deferredEnsure({ sleep: async () => undefined });

    await releaseHarnessAuthentication({
      client: attempt.client,
      environmentId: "environment_1",
      harnessInstanceId: "harnessInstance_1",
      run: attempt.run,
    });

    expect(attempt.calls).toEqual(["ensure:sent", "cancel"]);
  });

  it("cancels straight away when no attempt was ever started", async () => {
    const attempt = deferredEnsure({ sleep: () => new Promise<void>(() => undefined) });

    await releaseHarnessAuthentication({
      client: attempt.client,
      environmentId: "environment_1",
      harnessInstanceId: "harnessInstance_1",
      run: null,
    });

    expect(attempt.calls).toEqual(["ensure:sent", "cancel"]);
  });
});

/**
 * Starts one attempt whose ensure POST hangs until the test lets it land, and
 * records the order the Host sees requests in. That order is the behavior under
 * test: a cancel that overtakes an in-flight ensure is undone by it.
 */
function deferredEnsure({ sleep }: { readonly sleep: (ms: number) => Promise<void> }) {
  const calls: string[] = [];
  let land: (() => void) | null = null;

  const begin = vi.fn(
    () =>
      new Promise<HarnessAuthenticationEnvelope>((resolve) => {
        calls.push("ensure:sent");
        land = () => {
          calls.push("ensure:landed");
          resolve(envelope("connected", { status: "not-started" }));
        };
      }),
  );
  const get = vi.fn(async () => ({
    data: envelope("connected", { status: "not-started" }),
    ok: true as const,
  }));
  const cancel = vi.fn(async () => {
    calls.push("cancel");
    return envelope("connected", { status: "not-started" });
  });
  const client: HarnessAuthenticationClient = {
    connection: controlledClientSession().connection,
    dispatch: async (command) => {
      if (command.type === "harness.authentication.begin") {
        return { ...(await begin()), type: command.type };
      }
      if (command.type === "harness.authentication.cancel") {
        return { ...(await cancel()), type: command.type };
      }
      throw new Error(`Unexpected command ${command.type}`);
    },
    refresh: vi.fn(async () => undefined),
    rpc: { "harness.authentication.get": get },
  };

  const run = startHarnessAuthentication({
    client,
    environmentId: "environment_1",
    harnessInstanceId: "harnessInstance_1",
    methodId: "device-code",
    now: () => 0,
    onError: vi.fn(),
    onReady: vi.fn(),
    onSession: vi.fn(),
    sleep,
  });

  return {
    begin,
    calls,
    cancel,
    client,
    get,
    run,
    async flush() {
      for (let index = 0; index < 20; index += 1) await Promise.resolve();
    },
    settleEnsure() {
      if (land === null) throw new Error("the ensure POST was never sent");
      land();
    },
  };
}

/**
 * Drives the loop over a scripted response sequence: entries are handed out in
 * call order across the ensure POST and the read GET, and the clock only moves
 * when the loop sleeps, so the ensure interval is exercised without real time.
 */
function runHarness(
  script: readonly HarnessAuthenticationEnvelope[],
  options: { readonly getError?: Error } = {},
) {
  const queue = [...script];
  const sessions: HarnessAuthenticationSession[] = [];
  const waiters: Array<() => void> = [];
  let clock = 0;

  const take = () => {
    const next = queue.shift();
    if (next === undefined) throw new Error("harness script exhausted");
    return next;
  };
  const begin = vi.fn(async () => take());
  const get = vi.fn(async () => {
    if (options.getError) throw options.getError;
    return { data: take(), ok: true as const };
  });
  const refresh = vi.fn(async () => undefined);
  const error = vi.fn();
  const ready = vi.fn();

  const run = startHarnessAuthentication({
    client: {
      connection: controlledClientSession().connection,
      dispatch: async (command) => {
        if (command.type === "harness.authentication.begin") {
          return { ...(await begin()), type: command.type };
        }
        throw new Error(`Unexpected command ${command.type}`);
      },
      refresh,
      rpc: { "harness.authentication.get": get },
    },
    environmentId: "environment_1",
    harnessInstanceId: "harnessInstance_1",
    methodId: "device-code",
    now: () => clock,
    onError: error,
    onReady: ready,
    onSession: (session) => sessions.push(session),
    sleep: (ms) =>
      new Promise<void>((resolve) => {
        clock += ms;
        waiters.push(resolve);
      }),
  });

  const flush = async () => {
    for (let index = 0; index < 20; index += 1) await Promise.resolve();
  };
  const release = () => {
    for (const resolve of waiters.splice(0)) resolve();
  };
  const tick = async () => {
    await flush();
    release();
    await flush();
  };

  return {
    begin,
    error,
    get,
    ready,
    refresh,
    run,
    tick,
    views: () => sessions.map((session) => session.view),
    async settle() {
      for (let index = 0; index < script.length + 4; index += 1) {
        await flush();
        if (waiters.length === 0) return;
        // The script is the test's clock: once it is drained, the dialog closes.
        if (queue.length === 0) run.stop();
        release();
      }
      await flush();
    },
  };
}

describe("startAccountSignIn loopback relay and location-aware selection", () => {
  const loopbackAuthUrl =
    "https://auth.openai.com/oauth/authorize?response_type=code&state=st-1&redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback";

  function makeFlowClient(runnerId: string) {
    const dispatched: Array<{ type: string; [key: string]: unknown }> = [];
    const pendingEnvelope: HarnessAuthenticationEnvelope = {
      authentication: {
        challenge: {
          authorizationUrl: loopbackAuthUrl,
          inputPrompt: "Paste redirect URL",
          kind: "browser-code",
        },
        status: "pending",
      },
      environmentStatus: "connected",
    };
    const snapshot = {
      environments: [
        {
          harnessAuthenticationAllowed: true,
          harnessCatalogs: [
            {
              connections: [],
              harnessInstanceId: "h_1",
              setupMethods: [
                {
                  kind: "device-code",
                  label: "ChatGPT device code",
                  methodId: "codex-subscription",
                },
                {
                  kind: "browser-code",
                  label: "ChatGPT in browser",
                  methodId: "codex-subscription-browser",
                },
              ],
              status: "authentication-required",
            },
          ],
          id: "env_1",
          runnerId,
        },
      ],
      harnesses: [{ driverKind: "codex", enabled: true, environmentId: "env_1", id: "h_1" }],
    };
    return {
      client: {
        connection: controlledClientSession().connection,
        dispatch: vi.fn(async (command: { type: string; [key: string]: unknown }) => {
          dispatched.push(command);
          if (command.type === "harness.authentication.begin") {
            return { ...pendingEnvelope, type: command.type };
          }
          if (command.type === "harness.authentication.submit") {
            return {
              authentication: { status: "ready" },
              environmentStatus: "connected",
              type: command.type,
            };
          }
          if (command.type === "harness.authentication.cancel") {
            return {
              authentication: { status: "not-started" },
              environmentStatus: "connected",
              type: command.type,
            };
          }
          throw new Error(`Unexpected command ${command.type}`);
        }),
        getSnapshot: () => snapshot as never,
        refresh: vi.fn(async () => undefined),
        rpc: {
          "harness.authentication.get": vi.fn(async () => ({
            data: dispatched.length
              ? pendingEnvelope
              : {
                  environmentStatus: "connected",
                  authentication: { status: "not-started" },
                },
            ok: true as const,
          })),
        },
        subscribe: () => () => undefined,
      },
      dispatched,
    };
  }

  it("picks browser-code and marks isLocalLoopback when signing in on the local Mac Runner (never activating loopbackRelay)", async () => {
    const { client, dispatched } = makeFlowClient("run_local");
    const relay: LoopbackAuthRelay = {
      cancel: vi.fn(),
      receive: vi.fn(),
    };
    const flow = startAccountSignIn({
      client: client as never,
      errorMessage: (cause) => String(cause),
      localRunnerId: "run_local",
      loopbackRelay: relay,
      sleep: () => new Promise(() => undefined),
      target: { environmentId: "env_1", harnessInstanceId: "h_1", kind: "existing" },
    });
    for (let i = 0; i < 10; i += 1) await Promise.resolve();

    expect(dispatched[0]).toMatchObject({
      methodId: "codex-subscription-browser",
      type: "harness.authentication.begin",
    });
    const state = flow.getState();
    expect(state.kind).toBe("signing-in");
    if (state.kind !== "signing-in") throw new Error("Expected signing-in");
    expect(state.isLocalLoopback).toBe(true);
    expect(state.loopbackRelay).toBeNull();
    expect(state.homeBrowser).toBeNull();
    await flow.cancel();
  });

  it("uses Desktop loopbackRelay for a remote Runner and auto-submits the captured callback URL", async () => {
    const { client, dispatched } = makeFlowClient("run_cloud");
    const callbackUrl = "http://localhost:1455/auth/callback?code=ok-1&state=st-1";
    const relay: LoopbackAuthRelay = {
      cancel: vi.fn(),
      receive: vi.fn(async () => ({ callbackUrl, ok: true as const })),
    };
    const flow = startAccountSignIn({
      client: client as never,
      errorMessage: (cause) => String(cause),
      localRunnerId: "run_local",
      loopbackRelay: relay,
      sleep: () => new Promise(() => undefined),
      target: { environmentId: "env_1", harnessInstanceId: "h_1", kind: "existing" },
    });
    for (let i = 0; i < 10; i += 1) await Promise.resolve();

    const state = flow.getState();
    expect(state.kind).toBe("signing-in");
    if (state.kind !== "signing-in") throw new Error("Expected signing-in");
    expect(state.isLocalLoopback).toBe(false);
    expect(state.loopbackRelay).toEqual({
      error: null,
      status: "ready",
      url: loopbackAuthUrl,
    });

    const ok = await flow.startLoopbackRelay();
    expect(ok).toBe(true);
    expect(relay.receive).toHaveBeenCalledWith(loopbackAuthUrl);
    expect(dispatched).toContainEqual(
      expect.objectContaining({
        type: "harness.authentication.submit",
        value: callbackUrl,
      }),
    );
  });

  it("prefers device-code on remote clients without loopbackRelay", async () => {
    const { client, dispatched } = makeFlowClient("run_cloud");
    const flow = startAccountSignIn({
      client: client as never,
      errorMessage: (cause) => String(cause),
      localRunnerId: null,
      sleep: () => new Promise(() => undefined),
      target: { environmentId: "env_1", harnessInstanceId: "h_1", kind: "existing" },
    });
    for (let i = 0; i < 10; i += 1) await Promise.resolve();

    expect(dispatched[0]).toMatchObject({
      methodId: "codex-subscription",
      type: "harness.authentication.begin",
    });
    await flow.cancel();
  });
});
