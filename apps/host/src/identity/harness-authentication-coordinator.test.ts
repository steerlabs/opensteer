import { createId, HarnessIdSchema, OpensteerError } from "@opensteer/core";
import { RunnerBootIdSchema, type HarnessAuthenticationState } from "@opensteer/protocol";
import { describe, expect, it, vi } from "vitest";
import {
  HarnessAuthenticationCoordinator,
  type HarnessAuthenticationRunnerRegistry,
  type HarnessAuthenticationTarget,
} from "./harness-authentication-coordinator.js";

const environmentId = createId("environment");
const harnessInstanceId = createId("harnessInstance");
const driverKind = HarnessIdSchema.parse("codex");
const pending: HarnessAuthenticationState = {
  challenge: {
    kind: "device-code",
    userCode: "OPEN-STEER",
    verificationUrl: "https://example.test/device",
  },
  status: "pending",
};
const target: HarnessAuthenticationTarget = {
  environment: { id: environmentId, kind: "managed" },
  harness: {
    config: {},
    driverKind,
    id: harnessInstanceId,
    name: "Codex",
    runtimeRevision: 1,
    sourceId: "openai",
    stateKind: "isolated",
  },
};
const signal = new AbortController().signal;
/** Every caller names an advertised setup method; there is no default. */
const selection = { methodId: "codex-device-code" } as const;

function coordinatorFixture(
  options: {
    readonly connected?: boolean;
    readonly maximumLifetimeMs?: number;
    readonly now?: number;
    readonly state?: HarnessAuthenticationState;
  } = {},
) {
  let connected = options.connected ?? false;
  let bootId = RunnerBootIdSchema.parse("rbt_b3ee196a-c163-441b-8b36-d5a25ade87c1");
  let now = options.now ?? 1_000;
  let state = options.state ?? pending;
  let failure: unknown;
  let harnessInstance: (typeof target.harness & { readonly enabled: boolean }) | null = {
    ...target.harness,
    enabled: true,
  };
  const getHarnessInstance = vi.fn(async () => harnessInstance);
  const manageHarnessAuthentication = vi.fn(
    async (_environmentId, _request, _signal): Promise<HarnessAuthenticationState> => {
      if (failure) throw failure;
      return state;
    },
  );
  const runners: HarnessAuthenticationRunnerRegistry = {
    identityForEnvironment: () => (connected ? { bootId } : undefined),
    manageHarnessAuthentication,
  };
  const coordinator = new HarnessAuthenticationCoordinator({
    harnesses: { getHarnessInstance },
    ...(options.maximumLifetimeMs === undefined
      ? {}
      : { maximumLifetimeMs: options.maximumLifetimeMs }),
    now: () => now,
    runners,
  });
  return {
    coordinator,
    getHarnessInstance,
    manageHarnessAuthentication,
    setConnected(value: boolean) {
      connected = value;
    },
    replaceRunner() {
      bootId = RunnerBootIdSchema.parse("rbt_974d204a-72f4-4452-8fc2-f251cb19baae");
    },
    setFailure(value: unknown) {
      failure = value;
    },
    setHarnessInstance(value: (typeof target.harness & { readonly enabled: boolean }) | null) {
      harnessInstance = value;
    },
    setNow(value: number) {
      now = value;
    },
    setState(value: HarnessAuthenticationState) {
      state = value;
    },
  };
}

/** Exactly what RunnerRegistry raises when an environment has no connection. */
function runnerDetached(): OpensteerError {
  return new OpensteerError({
    code: "conflict",
    message: "The selected Runner is not connected",
    retryable: true,
  });
}

describe("HarnessAuthenticationCoordinator", () => {
  it("follows an accepted but still starting provider through a transient read failure, without any client", async () => {
    vi.useFakeTimers();
    const fixture = coordinatorFixture({ connected: true, state: { status: "not-started" } });
    try {
      const ready = vi.fn();
      fixture.coordinator.onAuthenticated(ready);
      await fixture.coordinator.ensure(target, signal, selection);
      fixture.setFailure(new Error("transient failure"));
      await vi.advanceTimersByTimeAsync(5_000);
      expect(ready).not.toHaveBeenCalled();
      fixture.setFailure(undefined);
      fixture.setState(pending);
      await vi.advanceTimersByTimeAsync(5_000);
      await fixture.coordinator.submit(target, "input", signal);
      expect(ready).not.toHaveBeenCalled();
      fixture.setState({ status: "ready" });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(ready).toHaveBeenCalledTimes(1);
      expect(fixture.coordinator.hasPendingAttempt(environmentId)).toBe(false);
    } finally {
      fixture.coordinator.close();
      vi.useRealTimers();
    }
  });

  it("does not attribute an older ready result to a refused start", async () => {
    vi.useFakeTimers();
    const fixture = coordinatorFixture({ connected: true });
    try {
      const ready = vi.fn();
      fixture.coordinator.onAuthenticated(ready);
      fixture.setFailure(new Error("Busy"));
      await expect(fixture.coordinator.ensure(target, signal, selection)).rejects.toThrow("Busy");
      fixture.setFailure(undefined);
      fixture.setState({ status: "ready" });
      await vi.advanceTimersByTimeAsync(15_000);
      expect(fixture.manageHarnessAuthentication).toHaveBeenCalledTimes(1);
      await fixture.coordinator.read(target, signal);
      expect(ready).not.toHaveBeenCalled();
    } finally {
      fixture.coordinator.close();
      vi.useRealTimers();
    }
  });

  it("observes completion without a client, once, and stops after cancellation or expiry", async () => {
    vi.useFakeTimers();
    try {
      const fixture = coordinatorFixture({ connected: true });
      const { coordinator, manageHarnessAuthentication } = fixture;
      const ready = vi.fn();
      coordinator.onAuthenticated(ready);
      await coordinator.ensure(target, signal, { ...selection, connectionSlot: "work" });
      await coordinator.ensure(target, signal, { ...selection, connectionSlot: "work" });
      fixture.setState({ status: "ready" });
      await vi.advanceTimersByTimeAsync(15_000);
      expect(ready).toHaveBeenCalledTimes(1);
      expect(ready).toHaveBeenCalledWith(environmentId, harnessInstanceId);
      expect(manageHarnessAuthentication).toHaveBeenCalledTimes(3);
      fixture.setState(pending);
      await coordinator.ensure(target, signal, selection);
      await coordinator.cancel(target, signal);
      await coordinator.ensure(target, signal, selection);
      fixture.setNow(1_000_000);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(manageHarnessAuthentication).toHaveBeenCalledTimes(6);
      expect(coordinator.isLive(environmentId, harnessInstanceId)).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps repeated ensures on one attempt with the original hard expiry", async () => {
    const fixture = coordinatorFixture({ maximumLifetimeMs: 1_000, now: 10_000 });

    await fixture.coordinator.ensure(target, signal, selection);
    fixture.setNow(10_500);
    await fixture.coordinator.ensure(target, signal, selection);
    expect(fixture.coordinator.hasPendingAttempt(environmentId)).toBe(true);

    fixture.setConnected(true);
    await fixture.coordinator.onRunnerConnected(environmentId, "managed");
    expect(fixture.manageHarnessAuthentication).toHaveBeenCalledTimes(1);

    // Neither the second POST nor registration moved the first POST's deadline.
    fixture.setNow(11_000);
    expect(fixture.coordinator.hasPendingAttempt(environmentId)).toBe(false);
  });

  it("asks the Runner for a fresh challenge once an attempt has expired", async () => {
    const fixture = coordinatorFixture({
      connected: true,
      maximumLifetimeMs: 1_000,
      now: 10_000,
    });
    await expect(fixture.coordinator.ensure(target, signal, selection)).resolves.toMatchObject({
      authentication: { status: "pending" },
    });

    // Past the hard deadline the Runner discards its own interaction too, so
    // the next POST has to be a new start rather than a replay of a dead code
    // or a refusal the person cannot act on.
    fixture.setNow(11_500);
    expect(fixture.coordinator.hasPendingAttempt(environmentId)).toBe(false);
    await expect(fixture.coordinator.ensure(target, signal, selection)).resolves.toMatchObject({
      authentication: { status: "pending" },
    });
    expect(
      fixture.manageHarnessAuthentication.mock.calls.map(([, request]) => request.action),
    ).toEqual(["start", "start"]);
    expect(fixture.coordinator.hasPendingAttempt(environmentId)).toBe(true);
  });

  it.each(["main", "local"] as const)(
    "checks only the accepting boot on a %s Runner reconnect and never starts a login",
    async (kind) => {
      const fixture = coordinatorFixture({ connected: true });
      const { coordinator, manageHarnessAuthentication } = fixture;
      const ready = vi.fn();
      coordinator.onAuthenticated(ready);
      const local = { ...target, environment: { id: environmentId, kind } };
      await coordinator.ensure(local, signal, selection);
      fixture.setState({ status: "ready" });
      await coordinator.onRunnerConnected(environmentId, kind);
      expect(ready).toHaveBeenCalledTimes(1);
      expect(coordinator.activeMethod(environmentId, harnessInstanceId)).toBeNull();

      fixture.setState(pending);
      await coordinator.ensure(local, signal, selection);
      fixture.replaceRunner();
      fixture.setState({ status: "ready" });
      await coordinator.onRunnerConnected(environmentId, kind);
      expect(ready).toHaveBeenCalledTimes(1);
      expect(manageHarnessAuthentication.mock.calls.map(([, request]) => request.action)).toEqual([
        "start",
        "read",
        "start",
      ]);
      coordinator.close();
    },
  );

  it("starts a waking attempt again when a replacement Runner registers", async () => {
    const fixture = coordinatorFixture();
    await fixture.coordinator.ensure(target, signal, selection);
    fixture.setConnected(true);

    await fixture.coordinator.onRunnerConnected(environmentId, "managed");
    fixture.replaceRunner();
    await fixture.coordinator.onRunnerConnected(environmentId, "managed");

    expect(fixture.getHarnessInstance).toHaveBeenCalledTimes(2);
    expect(fixture.manageHarnessAuthentication).toHaveBeenCalledTimes(2);
    expect(
      fixture.manageHarnessAuthentication.mock.calls.map(([, request]) => request.action),
    ).toEqual(["start", "start"]);
    expect(fixture.coordinator.hasPendingAttempt(environmentId)).toBe(true);
  });

  it.each(["reconnect", "ensure"] as const)(
    "reads the accepted sign-in on %s when it finished while disconnected",
    async (event) => {
      const fixture = coordinatorFixture({ connected: true });
      const ready = vi.fn();
      fixture.coordinator.onAuthenticated(ready);
      await fixture.coordinator.ensure(target, signal, selection);
      fixture.setConnected(false);
      fixture.setState({ status: "ready" });
      fixture.setConnected(true);
      if (event === "reconnect")
        await fixture.coordinator.onRunnerConnected(environmentId, "managed");
      else await fixture.coordinator.ensure(target, signal, selection);
      expect(
        fixture.manageHarnessAuthentication.mock.calls.map(([, request]) => request.action),
      ).toEqual(["start", "read"]);
      expect(ready).toHaveBeenCalledTimes(1);
      expect(fixture.coordinator.hasPendingAttempt(environmentId)).toBe(false);
    },
  );

  it("checks a catalog invalidation against the live attempt before handling its refresh", async () => {
    const fixture = coordinatorFixture({ connected: true });
    const ready = vi.fn();
    const { coordinator } = fixture;
    coordinator.onAuthenticated(ready);
    await coordinator.ensure(target, signal, selection);
    const check = () => coordinator.checkAfterInvalidation([environmentId], harnessInstanceId);
    expect(
      await coordinator.checkAfterInvalidation([createId("environment")], harnessInstanceId),
    ).toBe(false);
    expect(
      await coordinator.checkAfterInvalidation([environmentId], createId("harnessInstance")),
    ).toBe(false);
    expect(fixture.manageHarnessAuthentication).toHaveBeenCalledTimes(1);
    expect(await check()).toBe(false);
    expect(coordinator.activeMethod(environmentId, harnessInstanceId)).toMatchObject(selection);
    expect(ready).not.toHaveBeenCalled();
    fixture.setState({ status: "ready" });
    expect(await check()).toBe(true);
    expect(coordinator.activeMethod(environmentId, harnessInstanceId)).toBeNull();
    expect(await check()).toBe(false);
    expect(ready).toHaveBeenCalledTimes(1);
  });

  it.each(["read", "submit"] as const)(
    "keeps the authenticated refresh when a concurrent %s finishes the same attempt",
    async (operation) => {
      const fixture = coordinatorFixture({ connected: true });
      const { coordinator, manageHarnessAuthentication } = fixture;
      const ready = vi.fn();
      coordinator.onAuthenticated(ready);
      await coordinator.ensure(target, signal, selection);
      const response = Promise.withResolvers<HarnessAuthenticationState>();
      manageHarnessAuthentication.mockImplementationOnce(() => response.promise);
      const checking = coordinator.checkAfterInvalidation([environmentId], harnessInstanceId);
      fixture.setState({ status: "ready" });
      if (operation === "submit") await coordinator.submit(target, "input", signal);
      else await coordinator.read(target, signal);
      response.resolve(pending);
      expect(await checking).toBe(true);
      expect(ready).toHaveBeenCalledTimes(1);
      expect(coordinator.hasPendingAttempt(environmentId)).toBe(false);
    },
  );

  it("does not count a replacement Runner's earlier result as proof of this attempt", async () => {
    const fixture = coordinatorFixture({ connected: true });
    const ready = vi.fn();
    fixture.coordinator.onAuthenticated(ready);
    await fixture.coordinator.ensure(target, signal, selection);
    fixture.replaceRunner();
    fixture.setState({ status: "ready" });
    expect(
      await fixture.coordinator.checkAfterInvalidation([environmentId], harnessInstanceId),
    ).toBe(false);
    await fixture.coordinator.read(target, signal);
    expect(ready).not.toHaveBeenCalled();
    expect(fixture.coordinator.hasPendingAttempt(environmentId)).toBe(true);
    fixture.setState(pending);
    await fixture.coordinator.onRunnerConnected(environmentId, "managed");
    expect(
      fixture.manageHarnessAuthentication.mock.calls.map(([, request]) => request.action),
    ).toEqual(["start", "read", "start"]);
    fixture.setState({ status: "ready" });
    await fixture.coordinator.read(target, signal);
    expect(ready).toHaveBeenCalledTimes(1);
  });

  it("lazily prunes expired attempts without cancelling a live Runner flow", async () => {
    const fixture = coordinatorFixture({ maximumLifetimeMs: 100, now: 5_000 });
    await fixture.coordinator.ensure(target, signal, selection);

    fixture.setNow(5_100);
    expect(fixture.coordinator.hasPendingAttempt(environmentId)).toBe(false);
    fixture.setConnected(true);
    await fixture.coordinator.onRunnerConnected(environmentId, "managed");
    expect(fixture.manageHarnessAuthentication).not.toHaveBeenCalled();
  });

  it("keeps GET pure whether or not a Runner is connected", async () => {
    const fixture = coordinatorFixture({ state: { status: "not-started" } });

    await expect(fixture.coordinator.read(target, signal)).resolves.toEqual({
      authentication: { status: "not-started" },
      environmentStatus: "disconnected",
    });
    expect(fixture.manageHarnessAuthentication).not.toHaveBeenCalled();
    expect(fixture.coordinator.hasPendingAttempt(environmentId)).toBe(false);

    fixture.setConnected(true);
    await expect(fixture.coordinator.read(target, signal)).resolves.toEqual({
      authentication: { status: "not-started" },
      environmentStatus: "connected",
    });
    expect(fixture.manageHarnessAuthentication).toHaveBeenCalledTimes(1);
    expect(fixture.manageHarnessAuthentication.mock.calls[0]?.[1].action).toBe("read");
    expect(fixture.coordinator.hasPendingAttempt(environmentId)).toBe(false);
  });

  it("forwards secret input byte-for-byte without normalizing or retaining it", async () => {
    const fixture = coordinatorFixture({ connected: true });
    await fixture.coordinator.submit(target, "  sk-exact-value  ", signal);
    expect(fixture.manageHarnessAuthentication).toHaveBeenCalledExactlyOnceWith(
      environmentId,
      {
        action: "submit",
        driverKind,
        harnessInstanceId,
        value: "  sk-exact-value  ",
      },
      signal,
    );
  });

  it("DELETE removes demand and forwards cancellation only while connected", async () => {
    const fixture = coordinatorFixture({ state: { status: "not-started" } });
    await fixture.coordinator.ensure(target, signal, selection);
    expect(fixture.coordinator.hasPendingAttempt(environmentId)).toBe(true);

    await fixture.coordinator.cancel(target, signal);
    expect(fixture.coordinator.hasPendingAttempt(environmentId)).toBe(false);
    expect(fixture.manageHarnessAuthentication).not.toHaveBeenCalled();

    await fixture.coordinator.ensure(target, signal, selection);
    fixture.setConnected(true);
    await fixture.coordinator.cancel(target, signal);
    expect(fixture.coordinator.hasPendingAttempt(environmentId)).toBe(false);
    expect(fixture.manageHarnessAuthentication).toHaveBeenCalledTimes(1);
    expect(fixture.manageHarnessAuthentication.mock.calls[0]?.[1].action).toBe("cancel");
  });

  it("requires a live Runner and forwards exact profile removal", async () => {
    const fixture = coordinatorFixture({ state: { status: "not-started" } });
    await expect(fixture.coordinator.remove(target, signal)).rejects.toMatchObject({
      retryable: true,
    });
    expect(fixture.manageHarnessAuthentication).not.toHaveBeenCalled();

    fixture.setConnected(true);
    await expect(fixture.coordinator.remove(target, signal)).resolves.toBeUndefined();
    expect(fixture.manageHarnessAuthentication.mock.calls.at(-1)?.[1]).toMatchObject({
      action: "remove",
      harness: { id: harnessInstanceId },
    });

    fixture.setFailure(runnerDetached());
    await expect(fixture.coordinator.remove(target, signal)).rejects.toMatchObject({
      retryable: true,
    });
  });

  it("deletes terminal results observed from POST, GET, and registration nudges", async () => {
    const fixture = coordinatorFixture({ connected: true, state: { status: "ready" } });

    await fixture.coordinator.ensure(target, signal, selection);
    expect(fixture.coordinator.hasPendingAttempt(environmentId)).toBe(false);

    fixture.setConnected(false);
    fixture.setState(pending);
    await fixture.coordinator.ensure(target, signal, selection);
    fixture.setConnected(true);
    fixture.setState({ detail: "Sign-in was refused", status: "failed" });
    await fixture.coordinator.read(target, signal);
    expect(fixture.coordinator.hasPendingAttempt(environmentId)).toBe(false);

    fixture.setConnected(false);
    fixture.setState(pending);
    await fixture.coordinator.ensure(target, signal, selection);
    fixture.setConnected(true);
    fixture.setState({ status: "ready" });
    await fixture.coordinator.onRunnerConnected(environmentId, "managed");
    expect(fixture.coordinator.hasPendingAttempt(environmentId)).toBe(false);
  });

  it("drops demand when a registration nudge finds the AI engine gone", async () => {
    const fixture = coordinatorFixture();
    await fixture.coordinator.ensure(target, signal, selection);
    fixture.setConnected(true);
    fixture.setHarnessInstance(null);

    await expect(fixture.coordinator.onRunnerConnected(environmentId, "managed")).rejects.toThrow(
      /no longer available/u,
    );
    // DELETE resolves its target through the AI engine that just vanished, so a
    // retained attempt here would be a keep-alive nobody could cancel.
    expect(fixture.coordinator.hasPendingAttempt(environmentId)).toBe(false);
  });

  it("reads a Runner that dropped mid-request as an absent computer", async () => {
    const fixture = coordinatorFixture({ connected: true });
    fixture.setFailure(runnerDetached());

    const detached = {
      authentication: { status: "not-started" },
      environmentStatus: "disconnected",
    };
    await expect(fixture.coordinator.ensure(target, signal, selection)).resolves.toEqual(detached);
    for (const operation of ["read", "cancel"] as const) {
      await expect(fixture.coordinator[operation](target, signal)).resolves.toEqual(detached);
    }

    // Anything that is not that race still reaches the caller.
    fixture.setFailure(new Error("Runner AI engine sign-in request timed out"));
    await expect(fixture.coordinator.ensure(target, signal, selection)).rejects.toThrow(
      /timed out/u,
    );
  });

  it("signs in to an MCP server without touching what waits for the account's own sign-in", async () => {
    const fixture = coordinatorFixture({ connected: true });
    const { coordinator, manageHarnessAuthentication } = fixture;
    const authenticated = vi.fn();
    const ended = vi.fn();
    coordinator.onAuthenticated(authenticated);
    coordinator.onAttemptEnded(ended);

    await coordinator.ensure(target, signal, { mcpServer: "plugin:posthog:posthog" });
    expect(manageHarnessAuthentication.mock.lastCall?.[1]).toEqual({
      action: "start-mcp-server",
      harness: target.harness,
      mcpServer: "plugin:posthog:posthog",
    });
    expect(coordinator.signingInTo(environmentId, harnessInstanceId)).toBe(
      "plugin:posthog:posthog",
    );
    // An agent asking about the account hears of no sign-in to the account.
    expect(coordinator.activeMethod(environmentId, harnessInstanceId)).toBeNull();
    // The person is still signing in, so the computer stays awake for it.
    expect(coordinator.hasPendingAttempt(environmentId)).toBe(true);

    fixture.setState({ status: "ready" });
    await coordinator.submit(target, "http://localhost:4100/callback?code=1", signal);
    expect(ended).toHaveBeenCalledOnce();
    expect(authenticated).not.toHaveBeenCalled();
    expect(coordinator.signingInTo(environmentId, harnessInstanceId)).toBeUndefined();
  });

  it.each([selection, { mcpServer: "natural" }])(
    "keeps a sign-in that still waits after a mistyped answer: %o",
    async (selected) => {
      const { coordinator, manageHarnessAuthentication } = coordinatorFixture({ connected: true });
      const ended = vi.fn();
      coordinator.onAttemptEnded(ended);
      await coordinator.ensure(target, signal, selected);
      manageHarnessAuthentication.mockResolvedValueOnce({ detail: "Not it", status: "failed" });
      await expect(coordinator.submit(target, "http://localhost/", signal)).rejects.toMatchObject({
        code: "bad_request",
        message: "Not it",
      });
      expect(ended).not.toHaveBeenCalled();
      expect(coordinator.signingInTo(environmentId, harnessInstanceId)).toBe(
        "mcpServer" in selected ? "natural" : undefined,
      );
      expect(coordinator.hasPendingAttempt(environmentId)).toBe(true);
    },
  );

  it("ends one that a refused answer finished", async () => {
    const fixture = coordinatorFixture({ connected: true });
    const ended = vi.fn();
    fixture.coordinator.onAttemptEnded(ended);
    await fixture.coordinator.ensure(target, signal, selection);
    const refused = { detail: "The service said no", status: "failed" } as const;
    fixture.setState(refused);
    expect(await fixture.coordinator.submit(target, "code", signal)).toEqual({
      authentication: refused,
      environmentStatus: "connected",
    });
    expect(ended).toHaveBeenCalledOnce();
    expect(fixture.coordinator.lastFailure(environmentId, harnessInstanceId)).toMatchObject({
      methodId: selection.methodId,
      detail: "The service said no",
      failedAt: expect.any(String),
    });

    // Starting a fresh attempt or completing sign-in clears the recorded failure.
    fixture.setState(pending);
    await fixture.coordinator.ensure(target, signal, selection);
    expect(fixture.coordinator.lastFailure(environmentId, harnessInstanceId)).toBeNull();
  });

  it("clears a recorded sign-in failure on cancel, logout, or success, and ignores MCP server failures", async () => {
    const fixture = coordinatorFixture({ connected: true });
    await fixture.coordinator.ensure(target, signal, { mcpServer: "natural" });
    fixture.setState({ detail: "MCP auth failed", status: "failed" });
    await fixture.coordinator.read(target, signal);
    expect(fixture.coordinator.lastFailure(environmentId, harnessInstanceId)).toBeNull();

    fixture.setState(pending);
    await fixture.coordinator.ensure(target, signal, selection);
    fixture.setState({ detail: "Provider rejected device code", status: "failed" });
    await fixture.coordinator.read(target, signal);
    expect(fixture.coordinator.lastFailure(environmentId, harnessInstanceId)).toMatchObject({
      methodId: selection.methodId,
      detail: "Provider rejected device code",
    });

    await fixture.coordinator.cancel(target, signal);
    expect(fixture.coordinator.lastFailure(environmentId, harnessInstanceId)).toBeNull();
  });

  it("starts over for another server or for the account itself, and rejoins the same one", async () => {
    const { coordinator, manageHarnessAuthentication } = coordinatorFixture({ connected: true });
    const ended = vi.fn();
    coordinator.onAttemptEnded(ended);
    const actions = () => manageHarnessAuthentication.mock.calls.map(([, { action }]) => action);

    await coordinator.ensure(target, signal, { mcpServer: "natural" });
    await coordinator.ensure(target, signal, { mcpServer: "natural" });
    expect(actions()).toEqual(["start-mcp-server", "read"]);
    await coordinator.ensure(target, signal, { mcpServer: "vercel" });
    await coordinator.ensure(target, signal, selection);
    expect(actions()).toEqual(["start-mcp-server", "read", "start-mcp-server", "start"]);
    expect(ended).toHaveBeenCalledTimes(2);
    expect(coordinator.signingInTo(environmentId, harnessInstanceId)).toBeUndefined();
  });

  it("notifies onAuthenticated only when an interactive sign-in completes as ready (never on passive read)", async () => {
    const fixture = coordinatorFixture({ connected: true, state: { status: "ready" } });
    const authenticated = vi.fn();
    fixture.coordinator.onAuthenticated(authenticated);

    // Passive GET with no live attempt must NOT notify.
    await fixture.coordinator.read(target, signal);
    expect(authenticated).not.toHaveBeenCalled();

    // Active sign-in completing on GET notifies once.
    fixture.setState(pending);
    await fixture.coordinator.ensure(target, signal, selection);
    expect(authenticated).not.toHaveBeenCalled();

    fixture.setState({ status: "ready" });
    await fixture.coordinator.read(target, signal);
    await fixture.coordinator.read(target, signal);
    expect(authenticated).toHaveBeenCalledTimes(1);
    expect(authenticated).toHaveBeenCalledWith(environmentId, harnessInstanceId);

    // Direct submit completing as ready also notifies.
    await fixture.coordinator.submit(target, "sk-new-key", signal);
    expect(authenticated).toHaveBeenCalledTimes(2);
  });
});
