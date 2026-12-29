import { TabIdSchema, WindowIdSchema } from "@opensteer/core";
import {
  createId,
  OpensteerError,
  type RunId,
  type RunnerId,
  DeviceIdSchema,
  type ThreadId,
  type UserId,
} from "@opensteer/core";
import {
  computerAppIdentityKey,
  macAppIdentityOf,
  type ComputerAppIdentity,
} from "@opensteer/integration-core/computer-app";
import {
  ComputerUseSessionSummarySchema,
  RunnerAuxiliaryFrameFenceSchema,
  computerUseSessionAppKey,
  type RunnerIntegrationsDeviceStatus,
  computerUseMaxTimeoutMs,
  mintComputerUseSessionId,
  physicalInputSeatMaxLeaseMs,
  type PhysicalInputSeatLease,
  type AndroidPhoneObservation,
  type PhoneDisplayObservation,
  getPhoneDisplayCodec,
  PhoneDisplayObservationResultSchema,
  type ComputerUseObservation,
  type MachineAppStatus,
} from "@opensteer/protocol";

import { withTimeout } from "@opensteer/shared/withTimeout";
import { readFileSync } from "node:fs";
import type { WebSocket } from "ws";
import { DisplayStreamHub } from "./display-stream-hub.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ComputerAppPlatform } from "@opensteer/integration-core/computer-app";
import type {
  ComputerAppMachine,
  ComputerTargetId,
  ComputerUseOutcome,
  ComputerUseSendInput,
} from "../computer-apps/computer-app-hub.js";
import {
  ComputerUseError,
  ComputerUseService,
  computerUseActingWindowMs,
  computerUseBusyNextStep,
  computerUseDeadlineMs,
  computerUseInputSeatHolderKey,
  type ComputerUseCallable,
  type ComputerUseContext,
  type ComputerUseMachine,
  type ComputerUseTarget,
  type ComputerUseDispatch,
  type ComputerUseLease,
  type ComputerUseStopLedger,
  type ComputerUseServiceOptions,
} from "./computer-use-service.js";

/** A ledger whose first `failures` writes fail, as a database that is briefly down does. */
function flakyStops(failures: number) {
  const stops = durableStops();
  let left = failures;
  const ledger = stops.ledger();
  return {
    rows: stops.rows,
    ledger: (): ComputerUseStopLedger => ({
      ...ledger,
      record: async (runId, runnerId) => {
        if (left > 0) {
          left -= 1;
          throw new Error("connection terminated unexpectedly");
        }
        await ledger.record(runId, runnerId);
      },
    }),
  };
}

/** Stands in for the Stops table: what one Host records, the next one starts from. */
function durableStops() {
  const rows = new Map<string, { readonly runId: RunId; readonly runnerId: ComputerTargetId }>();
  return {
    rows,
    ledger: (): ComputerUseStopLedger => ({
      clear: async (runId) => {
        for (const [key, row] of rows) if (row.runId === runId) rows.delete(key);
      },
      initial: [...rows.values()].map((row) => ({
        runId: row.runId,
        deviceId: DeviceIdSchema.parse(row.runnerId),
      })),
      record: async (runId, runnerId) => {
        rows.set(`${runId}|${runnerId}`, { runId, runnerId });
      },
    }),
  };
}

const notes: ComputerAppIdentity = {
  bundleId: "com.apple.Notes",
  displayName: "Notes",
  teamId: null,
};
const calendar: ComputerAppIdentity = {
  bundleId: "com.apple.iCal",
  displayName: "Calendar",
  teamId: null,
};

function observation(overrides: Partial<ComputerUseObservation> = {}): ComputerUseObservation {
  return {
    app: notes,
    capturedAt: "2026-09-21T10:00:00.000Z",
    elementCount: 2,
    focusChanged: false,
    geometry: { width: 800, height: 600 },
    snapshot: "obs-1",
    screenshot: null,
    tree: '[0] window "Notes" (0,0 800×600)',
    truncated: false,
    windows: [],
    blockedBy: [],
    alone: false,
    window: {
      ref: "window-1",
      windowId: WindowIdSchema.parse("win_00000000-0000-4000-8000-000000000007"),
      frame: { x: 0, y: 0, width: 800, height: 600 },
      scale: 1,
      title: "Notes",
    },
    ...overrides,
  };
}

/** A computer as the hub lists it, with the platform the Runner registry records for it. */
type ListedMachine = ComputerAppMachine & {
  readonly platform: ComputerAppPlatform;
  readonly definitionId?: "android-phone" | "iphone-screen";
};

/** What the Agent Phone app answers an observe with, screen on and nothing in the way. */
function phoneObservation(
  overrides: Partial<AndroidPhoneObservation> = {},
): AndroidPhoneObservation {
  return {
    capturedAt: "2026-10-11T10:00:00.000Z",
    elementCount: 2,
    foreground: { label: "Messages", packageName: "com.google.android.apps.messaging" },
    geometry: { height: 2400, width: 1080 },
    locked: false,
    observationId: "phone-obs-1",
    rotation: 0,
    screen: "on",
    screenshot: null,
    screenshotUnavailable: "not-requested",
    secureLock: false,
    tree: '[0] window "Messages" (0,0 1080×2400)\n  [1] button "Send" (900,2200 120×80)',
    truncated: false,
    ...overrides,
  };
}

interface Harness {
  /** Every "Stop recorded" the Host told a computer, in order. */
  readonly acknowledged: {
    readonly runnerId: ComputerTargetId;
    readonly runId: RunId;
    readonly sessionId: string;
  }[];
  readonly machines: ListedMachine[];
  readonly outcomes: ComputerUseOutcome[];
  /** Gates one answer each, so a call can be held in flight deliberately. */
  readonly pending: Promise<void>[];
  readonly sent: ComputerUseSendInput[];
  readonly onSessionsChanged: ReturnType<typeof vi.fn>;
  readonly onSessionEnded: ReturnType<typeof vi.fn>;
  readonly service: ComputerUseService;
  now: number;
}

function macosApp(): MachineAppStatus {
  return {
    definitionId: "macos-app",
    operations: [
      { detail: null, operation: "observe", remedy: null, state: "ready" },
      { detail: null, operation: "act", remedy: null, state: "ready" },
    ],
  };
}

function harness(
  options: {
    readonly hub?: Partial<ComputerUseServiceOptions["hub"]>;
    readonly passwords?: ComputerUseServiceOptions["passwords"];
    readonly loginReceiver?: ComputerUseServiceOptions["loginReceiver"];
    readonly loginVault?: ComputerUseServiceOptions["loginVault"];
    readonly expireSetupRequests?: () => Promise<void>;
    readonly onAuthorityRevoked?: ComputerUseServiceOptions["onAuthorityRevoked"];
    readonly onError?: (error: unknown) => void;
    readonly owner?: UserId;
    readonly runIsActive?: (runId: RunId) => Promise<boolean>;
    /** Runs before each grant check; a throw is the store failing to answer. */
    readonly grantCheck?: () => Promise<void>;
    readonly stops?: ComputerUseStopLedger;
    readonly threadTitle?: (threadId: ThreadId, ownerUserId: UserId) => Promise<string | null>;
    readonly resolveActor?: ComputerUseServiceOptions["resolveActor"];
    readonly onPlaceActivity?: ComputerUseServiceOptions["onPlaceActivity"];
    readonly onPresenceChanged?: ComputerUseServiceOptions["onPresenceChanged"];
    /** Runs before each frame leaves: the Host refuses to send it by a throw, or by an answer. */
    readonly beforeSend?: () => ComputerUseOutcome | undefined;
    readonly findPlaceTab?: ComputerUseServiceOptions["findPlaceTab"];
  } = {},
): Harness {
  const outcomes: ComputerUseOutcome[] = [];
  const pending: Promise<void>[] = [];
  const sent: ComputerUseSendInput[] = [];
  const acknowledged: Harness["acknowledged"][number][] = [];
  const machines: ListedMachine[] = [];
  const onSessionsChanged = vi.fn();
  const onSessionEnded = vi.fn();
  const state: { now: number } = { now: 1_000_000 };
  const service = new ComputerUseService({
    deploymentId: deploymentId,
    ...(options.passwords ? { passwords: options.passwords } : {}),
    ...(options.loginReceiver ? { loginReceiver: options.loginReceiver } : {}),
    ...(options.loginVault ? { loginVault: options.loginVault } : {}),
    ...(options.expireSetupRequests ? { expireSetupRequests: options.expireSetupRequests } : {}),
    ...(options.onAuthorityRevoked ? { onAuthorityRevoked: options.onAuthorityRevoked } : {}),
    ...(options.onError ? { onError: options.onError } : {}),
    ...(options.resolveActor ? { resolveActor: options.resolveActor } : {}),
    ...(options.onPlaceActivity ? { onPlaceActivity: options.onPlaceActivity } : {}),
    ...(options.onPresenceChanged ? { onPresenceChanged: options.onPresenceChanged } : {}),
    ...(options.findPlaceTab ? { findPlaceTab: options.findPlaceTab } : {}),
    listMachines: async () =>
      machines.map(({ name, platform, runnerId, definitionId }) => ({
        name,
        platform,
        deviceId: DeviceIdSchema.parse(runnerId),
        ...(definitionId ? { definitionId } : {}),
      })),
    hub: {
      acknowledgeComputerUseStop: async (stoppedOn, stop) => {
        acknowledged.push({ runnerId: stoppedOn, ...stop });
        return true;
      },
      attached: () => true,
      machinesFor: () => machines,
      sendComputerUse: async (input) => {
        const refusal = options.beforeSend?.();
        if (refusal) return { outcome: Promise.resolve(refusal) };
        sent.push(input);
        input.submitted?.();
        const gate = pending.shift();
        // A phone answers in a phone's shapes, exactly as its app does.
        const observed =
          input.definitionId === undefined
            ? observation()
            : input.definitionId === "iphone-screen"
              ? PhoneDisplayObservationResultSchema.parse(
                  getPhoneDisplayCodec("android-phone").decodeResult("observe", {
                    observation: phoneObservation(),
                  }),
                ).observation
              : phoneObservation();
        const next =
          outcomes.shift() ??
          (input.operation === "act"
            ? {
                kind: "ok" as const,
                value: {
                  error: null,
                  ...(input.definitionId === undefined ? {} : { observation: observed }),
                  performed:
                    "actions" in input.params && Array.isArray(input.params.actions)
                      ? input.params.actions.map(() => "Waited 10 ms")
                      : [],
                },
              }
            : { kind: "ok" as const, value: { observation: observed } });
        return { outcome: gate ? gate.then(() => next) : Promise.resolve(next) };
      },
      withRunnerAdmission: async (_runnerId, task) => task(),
      ...options.hub,
    },
    machineOwners: async (runnerIds) =>
      new Map(
        runnerIds.map((runnerId) => [
          runnerId,
          { effectiveOwner: options.owner ?? (callable.ownerUserId as UserId) },
        ]),
      ),
    now: () => state.now,
    onSessionsChanged,
    onSessionEnded,
    authorizer: {
      // The store refuses an ended grant as `forbidden`, as `assertActiveGrant` does.
      assertActiveGrant: async (claims) => {
        await options.grantCheck?.();
        if (!(await (options.runIsActive ?? (async () => true))(claims.runId)))
          throw new OpensteerError({ code: "forbidden", message: "Run tool authority has ended" });
      },
    },
    stops: options.stops ?? durableStops().ledger(),
    threadTitle: options.threadTitle ?? (async () => "Tidy the notes"),
  });
  return {
    acknowledged,
    machines,
    get now() {
      return state.now;
    },
    set now(value: number) {
      state.now = value;
    },
    onSessionsChanged,
    onSessionEnded,
    outcomes,
    pending,
    sent,
    service,
  };
}

const runnerId = createId("runner");
const ownerUserId = createId("user");
/** One app on one Mac, the target every test here that is not about a phone operates. */
type AppCallable = ComputerUseMachine & Extract<ComputerUseTarget, { readonly kind: "app" }>;
const callable: AppCallable = {
  access: "read-write",
  app: notes,
  kind: "app",
  ownerUserId,
  runnerId,
  runnerName: "Alex's Mac",
};
const deploymentId = createId("deployment");
const context = {
  aud: "opensteer-integration-tools",
  bindingGeneration: 1,
  environmentId: createId("environment"),
  exp: 2_000_000_000,
  iat: 1_900_000_000,
  iss: "opensteer-host",
  jti: "test",

  requestedBy: ownerUserId,
  runnerBootId: "boot",
  runnerId: createId("runner"),
  runId: createId("run"),
  threadId: createId("thread"),
} satisfies ComputerUseContext;

function otherRun(): ComputerUseContext {
  return { ...context, runId: createId("run") };
}

/** One whole call, the way the gateway makes it: ready, send, then wait. */
async function dispatch(
  service: ComputerUseService,
  target: ComputerUseCallable,
  context: ComputerUseContext,
  send: (lease: ComputerUseLease) => Promise<ComputerUseDispatch>,
): Promise<ComputerUseObservation> {
  const lease = await service.prepare(target, context);
  let sent;
  try {
    sent = await send(lease);
  } finally {
    service.release(lease);
  }
  const result = await sent.settle();
  if (!result.observation) throw result.error ?? new Error("No observation came back.");
  if (result.error) throw result.error;
  if (result.kind !== "app") throw new Error("A Mac's call came back as a phone's.");
  return result.observation;
}

/** Sends one batch and returns before its answer, as the gateway's turn does. */
async function sendAct(
  service: ComputerUseService,
  target: ComputerUseCallable,
  params: unknown,
  context: ComputerUseContext,
): Promise<ComputerUseDispatch> {
  const lease = await service.prepare(target, context);
  try {
    return await service.sendAct(
      lease,
      target,
      { window: "window-1", ...(params as Record<string, unknown>) },
      false,
    );
  } finally {
    service.release(lease);
  }
}

function observe(
  service: ComputerUseService,
  target: ComputerUseCallable,
  context: ComputerUseContext,
  signal?: AbortSignal,
): Promise<ComputerUseObservation> {
  return dispatch(service, target, context, (lease) =>
    service.sendWindowOperation(
      lease,
      target,
      "observe",
      { window: "window-1", includeScreenshot: true },
      signal,
    ),
  );
}

async function act(
  service: ComputerUseService,
  target: ComputerUseCallable,
  params: unknown,
  context: ComputerUseContext,
  signal?: AbortSignal,
) {
  const lease = await service.prepare(target, context);
  try {
    const dispatched = await service.sendAct(
      lease,
      target,
      { window: "window-1", ...(params as Record<string, unknown>) },
      false,
      signal,
    );
    const result = await dispatched.settle();
    if (result.error) throw result.error;
    return result;
  } finally {
    service.release(lease);
  }
}

describe("ComputerUseService", () => {
  let test: Harness;

  beforeEach(() => {
    test = harness();
  });

  it("adds an app the session has not held and counts the actions an act performs", async () => {
    await observe(test.service, callable, context);
    await act(
      test.service,
      { ...callable, app: calendar },
      {
        actions: [
          { type: "click", target: { index: 3 } },
          { keys: "Escape", type: "key" as const },
        ],
        snapshot: "obs-1",
      },
      context,
    );

    const sentAct = test.sent.at(-1);
    expect(sentAct?.operation).toBe("act");
    expect(sentAct?.app).toEqual(calendar);
    expect(sentAct?.timeoutMs).toBe(60_000);
    expect(sentAct?.params).toMatchObject({ snapshot: "obs-1" });
    const session = test.service.sessionsForRunner(runnerId)[0];
    expect(session?.apps).toEqual([notes, calendar]);
    expect(session?.actionCount).toBe(2);
    expect(test.service.sessionsForRunner(runnerId)).toHaveLength(1);
  });

  it("returns the Mac's own sentence when the session belongs to another Host", async () => {
    test.outcomes.push({
      code: "busy",
      kind: "error",
      message: "This Mac is already in use by an agent.",
      retryable: true,
    });

    await expect(observe(test.service, callable, context)).rejects.toMatchObject({
      code: "busy",
      message: `This Mac is already in use by an agent. ${computerUseBusyNextStep}`,
    });
    // Nothing opened, so nothing is shown as running on that Mac.
    expect(test.service.sessionsForRunner(runnerId)[0]).toBeUndefined();
  });

  it("reports a lost act as outcome-unknown and keeps the session", async () => {
    await observe(test.service, callable, context);
    test.outcomes.push({
      code: "outcome-unknown",
      kind: "error",
      message: "That computer did not answer in time.",
      retryable: false,
    });

    await expect(
      act(
        test.service,
        callable,
        { actions: [{ text: "hello", type: "type" }], snapshot: "obs-1" },
        context,
      ),
    ).rejects.toMatchObject({ code: "outcome-unknown", retryable: false });
    expect(test.service.sessionsForRunner(runnerId)[0]).not.toBeUndefined();
  });

  it("closes the session when its Run ends", async () => {
    await observe(test.service, callable, context);
    const opened = test.sent[0]?.sessionId;

    test.service.closeForRun(context.runId);
    await vi.waitFor(() => expect(test.sent.at(-1)?.operation).toBe("close"));

    expect(test.sent.at(-1)?.sessionId).toBe(opened);
    expect(test.sent.at(-1)?.app).toBeNull();
    expect(test.service.sessionsForRunner(runnerId)[0]).toBeUndefined();
  });

  it("sweeps only while a session is open and closes it after ten idle minutes", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const sweep = vi.spyOn(test.service, "sweep");
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      expect(sweep).not.toHaveBeenCalled();
      await observe(test.service, callable, context);
      test.now += 9 * 60_000;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(sweep).toHaveBeenCalledOnce();
      expect(test.service.sessionsForRunner(runnerId)[0]).not.toBeUndefined();

      test.now += 60_000;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(sweep).toHaveBeenCalledTimes(2);
      expect(test.sent.at(-1)?.operation).toBe("close");
      expect(test.service.sessionsForRunner(runnerId)[0]).toBeUndefined();

      await vi.advanceTimersByTimeAsync(60_000);
      expect(sweep).toHaveBeenCalledTimes(2);
    } finally {
      await test.service.shutdown();
      vi.useRealTimers();
    }
  });

  it("keeps the sweep armed for a failed close after the last session ends", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      await observe(test.service, callable, context);
      test.outcomes.push({
        kind: "error",
        code: "failed",
        message: "Close delivery failed",
        retryable: true,
      });
      await test.service.releaseSession(context, runnerId);
      expect(test.service.sessionsForRunner(runnerId)).toEqual([]);
      expect(test.sent.filter(({ operation }) => operation === "close")).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(60_000);
      expect(test.sent.filter(({ operation }) => operation === "close")).toHaveLength(2);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      await test.service.shutdown();
      vi.useRealTimers();
    }
  });

  it("closes a session when the connection holding one of its apps is removed", async () => {
    await observe(test.service, callable, context);
    const firstSessionId = test.service.sessionsForRunner(runnerId)[0]?.sessionId;

    test.service.closeForConnection(runnerId, { appKey: "com.other.app", kind: "app" });
    expect(test.service.sessionsForRunner(runnerId)[0]).not.toBeUndefined();

    test.service.closeForConnection(runnerId, { appKey: "com.apple.notes", kind: "app" });
    await vi.waitFor(() => expect(test.sent.at(-1)?.operation).toBe("close"));
    expect(test.service.sessionsForRunner(runnerId)[0]).toBeUndefined();

    await observe(test.service, callable, context);
    expect(test.service.sessionsForRunner(runnerId)[0]?.sessionId).not.toBe(firstSessionId);
  });

  it("forgets a Mac's sessions without a close frame when its stream drops", async () => {
    await observe(test.service, callable, context);
    const before = test.sent.length;

    test.service.forgetRunner(runnerId);

    // The desktop closes the helper session bound to that bridge connection,
    // so there is nobody left to send a close to.
    expect(test.sent).toHaveLength(before);
    expect(test.service.sessionsForRunner(runnerId)[0]).toBeUndefined();
  });

  it("lets the Mac's owner stop a session and nobody else", async () => {
    await observe(test.service, callable, context);
    const sessionId = test.service.sessionsForRunner(runnerId)[0]?.sessionId;
    if (!sessionId) throw new Error("The session was not opened.");

    await expect(test.service.stop(sessionId, createId("user"))).rejects.toBeInstanceOf(
      ComputerUseError,
    );
    expect(test.service.sessionsForRunner(runnerId)[0]).not.toBeUndefined();

    await test.service.stop(sessionId, ownerUserId);
    expect(test.service.sessionsForRunner(runnerId)[0]).toBeUndefined();

    await expect(observe(test.service, callable, context)).rejects.toMatchObject({
      code: "stopped-by-user",
    });
    await expect(observe(test.service, callable, otherRun())).resolves.toMatchObject({
      snapshot: "obs-1",
    });
  });

  it("applies a native Stop immediately and keeps it across a stream reconnect", async () => {
    await observe(test.service, callable, context);
    const sessionId = test.service.sessionsForRunner(runnerId)[0]?.sessionId;
    if (!sessionId) throw new Error("The session was not opened.");

    test.service.handleHelperEvent(runnerId, {
      event: "session.stopped",
      params: { reason: "user", sessionId },
    });
    test.service.forgetRunner(runnerId);

    expect(test.service.sessionsForRunner(runnerId)[0]).toBeUndefined();
    await expect(observe(test.service, callable, context)).rejects.toMatchObject({
      code: "stopped-by-user",
    });
    // A Mac's Stop names no Run, and its Runner could not parse an acknowledgement.
    await new Promise((resolve) => setImmediate(resolve));
    expect(test.acknowledged).toEqual([]);
  });

  /*
   * A Run now outlives a Host restart, so a person's Stop has to as well:
   * - a Stop held only in memory is gone when the Host restarts, and the
   *   resumed Run opens the Mac again;
   * - a Stop pressed on the Mac itself arrives as a helper event and must be
   *   recorded the same way;
   * - a Stop that could not be recorded must still hold in this Host, and a
   *   client's Stop must say it did not stick;
   * - a Stop outlasting its Run would bind nothing, but must not linger.
   */
  it("keeps a person's Stop through a Host restart until the Run ends", async () => {
    const stops = durableStops();
    const before = harness({ stops: stops.ledger() });
    await observe(before.service, callable, context);
    const sessionId = before.service.sessionsForRunner(runnerId)[0]?.sessionId;
    if (!sessionId) throw new Error("The session was not opened.");
    await before.service.stop(sessionId, ownerUserId);

    const after = harness({ stops: stops.ledger() });
    await expect(observe(after.service, callable, context)).rejects.toMatchObject({
      code: "stopped-by-user",
    });
    await expect(observe(after.service, callable, otherRun())).resolves.toMatchObject({
      snapshot: "obs-1",
    });

    after.service.closeForRun(context.runId);
    await vi.waitFor(() => expect(stops.rows.size).toBe(0));
  });

  it("records a Stop pressed on the Mac itself for the next Host", async () => {
    const stops = durableStops();
    const before = harness({ stops: stops.ledger() });
    await observe(before.service, callable, context);
    const sessionId = before.service.sessionsForRunner(runnerId)[0]?.sessionId;
    if (!sessionId) throw new Error("The session was not opened.");
    before.service.handleHelperEvent(runnerId, {
      event: "session.stopped",
      params: { reason: "user", sessionId },
    });
    await vi.waitFor(() => expect(stops.rows.size).toBe(1));

    const after = harness({ stops: stops.ledger() });
    await expect(observe(after.service, callable, context)).rejects.toMatchObject({
      code: "stopped-by-user",
    });
  });

  it("holds a Stop it could not record, tells the client so, and records it later", async () => {
    const onError = vi.fn();
    const stops = durableStops();
    let unavailable = true;
    const unrecordable: ComputerUseStopLedger = {
      ...stops.ledger(),
      record: async (runId, runnerId) => {
        if (unavailable) throw new Error("The database is unavailable");
        await stops.ledger().record(runId, runnerId);
      },
    };
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const test = harness({ onError, stops: unrecordable });
    try {
      await observe(test.service, callable, context);
      const sessionId = test.service.sessionsForRunner(runnerId)[0]?.sessionId;
      if (!sessionId) throw new Error("The session was not opened.");

      await expect(test.service.stop(sessionId, ownerUserId)).rejects.toThrow(
        "The database is unavailable",
      );
      await expect(observe(test.service, callable, context)).rejects.toMatchObject({
        code: "stopped-by-user",
      });

      const other = otherRun();
      await observe(test.service, callable, other);
      const native = test.service
        .sessionsForRunner(runnerId)
        .find((session) => session.runId === other.runId)?.sessionId;
      if (!native) throw new Error("The second session was not opened.");
      test.service.handleHelperEvent(runnerId, {
        event: "session.stopped",
        params: { reason: "user", sessionId: native },
      });
      await vi.waitFor(() => expect(onError).toHaveBeenCalled());
      await expect(observe(test.service, callable, other)).rejects.toMatchObject({
        code: "stopped-by-user",
      });

      // Pressing Stop again records the first; the sweep records the one pressed
      // on the Mac, which nobody can press again.
      unavailable = false;
      await test.service.stop(sessionId, ownerUserId);
      expect([...stops.rows.values()]).toEqual([{ runId: context.runId, runnerId }]);
      expect(test.service.sessionsForRunner(runnerId)).toEqual([]);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(stops.rows.size).toBe(2);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      await test.service.shutdown();
      vi.useRealTimers();
    }
  });

  it("makes a second Stop wait for the first one's record", async () => {
    let finish!: (failure?: Error) => void;
    const written = new Promise<void>((resolve, reject) => {
      finish = (failure) => (failure ? reject(failure) : resolve());
    });
    const pending: ComputerUseStopLedger = {
      clear: async () => undefined,
      initial: [],
      record: () => written,
    };
    const test = harness({ stops: pending });
    await observe(test.service, callable, context);
    const sessionId = test.service.sessionsForRunner(runnerId)[0]?.sessionId;
    if (!sessionId) throw new Error("The session was not opened.");

    const first = test.service.stop(sessionId, ownerUserId);
    let secondSettled = false;
    const second = test.service.stop(sessionId, ownerUserId).finally(() => {
      secondSettled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(secondSettled).toBe(false);

    finish(new Error("The database is unavailable"));
    await expect(first).rejects.toThrow("The database is unavailable");
    await expect(second).rejects.toThrow("The database is unavailable");
  });

  it("finishes recording a Stop pressed on the Mac before shutdown returns", async () => {
    let finish!: () => void;
    const written = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const recording = vi.fn(() => written);
    const test = harness({
      stops: { clear: async () => undefined, initial: [], record: recording },
    });
    await observe(test.service, callable, context);
    const sessionId = test.service.sessionsForRunner(runnerId)[0]?.sessionId;
    if (!sessionId) throw new Error("The session was not opened.");
    test.service.handleHelperEvent(runnerId, {
      event: "session.stopped",
      params: { reason: "user", sessionId },
    });
    expect(recording).toHaveBeenCalledOnce();

    const events: string[] = [];
    const shutdown = test.service.shutdown().then(() => events.push("shutdown"));
    // Every task the shutdown could finish on its own runs in this turn.
    await new Promise<void>((resolve) => setImmediate(resolve));
    events.push("recorded");
    finish();
    await shutdown;
    expect(events).toEqual(["recorded", "shutdown"]);
  });

  it("publishes a Mac session's opening and close, and none of the actions between", async () => {
    await observe(test.service, callable, context);
    expect(test.onSessionsChanged).toHaveBeenCalledTimes(1);

    const batch = { actions: [{ keys: "Escape", type: "key" as const }], snapshot: "obs-1" };
    for (let second = 0; second < 60; second += 1) {
      test.now += 1_000;
      await act(test.service, callable, batch, context);
    }
    expect(test.onSessionsChanged).toHaveBeenCalledTimes(1);
    // Whoever reads the list still reads the count as it is.
    expect(test.service.sessionsForRunner(runnerId)[0]?.actionCount).toBe(60);

    await test.service.releaseSession(context, runnerId);
    expect(test.onSessionsChanged).toHaveBeenCalledTimes(2);
  });

  // Failure mode: this computer sleeps, a list answered as it wakes says the agent is quiet, the
  // agent goes on in the same app before the timer looked, and Watch says quiet from then on.
  it("tells again of an agent that goes on after its time ran out", async () => {
    const told: number[] = [];
    const going = harness({
      onPresenceChanged: (_owner, [session]) => told.push(session!.actingAppKeys.length),
    });
    await observe(going.service, callable, context);
    going.now += computerUseActingWindowMs - 1;
    await observe(going.service, callable, context);
    expect(told).toEqual([1]);
    going.now += computerUseActingWindowMs;
    expect(going.service.sessionsForRunner(runnerId)[0]?.actingAppKeys).toEqual([]);
    await observe(going.service, callable, context);
    expect(told).toEqual([1, 1]);
  });

  // Failure mode: a change of what the session holds waits for some later change to be seen, so a
  // window's tab and Watch stay asleep, or an app it never got stays on its card.
  it("publishes at once a window it comes to hold, leaves, or an app it was refused", async () => {
    const { service } = test;
    const windowId = WindowIdSchema.parse("win_00000000-0000-4000-8000-000000000008");
    const next = {
      ref: "window-2",
      windowId,
      title: "Recipes",
      frame: { x: 0, y: 0, width: 800, height: 600 },
    };
    const batch = { actions: [{ keys: "Escape", type: "key" as const }], snapshot: "obs-1" };
    const source = () =>
      service.currentDisplaySourceForTab(ownerUserId, runnerId, windowId)?.sessionId;
    await observe(service, callable, context);

    test.outcomes.push({
      kind: "ok",
      value: {
        windows: [
          {
            ...next,
            current: false,
            focused: false,
            main: false,
            minimized: false,
            modal: false,
            onScreen: true,
          },
        ],
      },
    });
    const lease = await service.prepare(callable, context);
    await (await service.sendWindowOperation(lease, callable, "windows", {})).settle();
    service.release(lease);
    await act(service, callable, { ...batch, window: next.ref }, context);
    expect(source()).toBeUndefined();

    test.onSessionsChanged.mockClear();
    test.outcomes.push({
      kind: "ok",
      value: { observation: observation({ window: { ...next, scale: 1 } }) },
    });
    await observe(service, callable, context);
    expect(source()).toBe(service.sessionsForRunner(runnerId)[0]?.sessionId);
    expect(test.onSessionsChanged).toHaveBeenCalledTimes(1);

    await act(service, callable, { ...batch, window: "window-unknown" }, context);
    expect(source()).toBeUndefined();
    expect(test.onSessionsChanged).toHaveBeenCalledTimes(2);
    await act(service, callable, { ...batch, window: "window-unknown" }, context);
    expect(test.onSessionsChanged).toHaveBeenCalledTimes(2);

    test.outcomes.push({
      code: "busy",
      kind: "error",
      message: "This app is already being used by another task.",
      retryable: false,
    });
    await expect(observe(service, { ...callable, app: calendar }, context)).rejects.toMatchObject({
      code: "busy",
    });
    expect(service.sessionsForRunner(runnerId)[0]?.apps).toEqual([notes]);
    expect(test.onSessionsChanged).toHaveBeenCalledTimes(3);
  });

  // Failure mode: the card shows an app the computer was never even asked for.
  it.each([
    [
      "refused",
      () => {
        throw new ComputerUseError("unsupported", "Access ended.");
      },
      "unsupported",
    ],
    [
      "cancelled",
      () => ({ code: "failed", kind: "error", message: "Cancelled.", retryable: true }) as const,
      "failed",
    ],
  ])("gives an app back whose first frame never left: %s", async (_how, refuse, code) => {
    let beforeSend: () => ComputerUseOutcome | undefined = () => undefined;
    const { onSessionsChanged, service } = harness({ beforeSend: () => beforeSend() });
    await observe(service, callable, context);
    onSessionsChanged.mockClear();
    beforeSend = refuse;
    await expect(observe(service, { ...callable, app: calendar }, context)).rejects.toMatchObject({
      code,
    });
    expect(service.sessionsForRunner(runnerId)[0]).toMatchObject({
      apps: [notes],
      actingAppKeys: [expect.any(String)],
    });
    expect(onSessionsChanged).toHaveBeenCalledTimes(1);
  });

  // Failure mode: the card shows an app the computer never took, or never shows one it took although
  // its first calls failed. Only "busy" says for certain that it did not.
  it.each(["failed", "app-not-allowed", "app-not-found"] as const)(
    "tells of an app once a call to it worked, not while they fail: %s",
    async (code) => {
      const told: (readonly unknown[] | undefined)[] = [];
      const failing = harness({
        onPresenceChanged: () => told.push(failing.service.sessionsForRunner(runnerId)[0]?.apps),
      });
      await observe(failing.service, callable, context);
      const listWindows = async () => {
        const target = { ...callable, app: calendar };
        const lease = await failing.service.prepare(target, context);
        try {
          const sent = await failing.service.sendWindowOperation(lease, target, "windows", {});
          return await sent.settle();
        } finally {
          failing.service.release(lease);
        }
      };
      told.length = 0;
      failing.onSessionsChanged.mockClear();
      const failure = { code, kind: "error" as const, message: "No list.", retryable: true };
      failing.outcomes.push(failure, failure, { kind: "ok", value: { windows: [] } });
      await expect(listWindows()).rejects.toMatchObject({ code });
      await expect(listWindows()).rejects.toMatchObject({ code });
      expect(told).toEqual([]);
      expect(failing.onSessionsChanged).not.toHaveBeenCalled();
      expect((await listWindows()).error).toBeNull();
      expect(told).toEqual([[notes, calendar]]);
      // Its name reaches an app with the list alone; the notice of who acts says only its key.
      expect(failing.onSessionsChanged).toHaveBeenCalledTimes(1);
      failing.outcomes.push({ kind: "ok", value: { windows: [] } });
      expect((await listWindows()).error).toBeNull();
      expect(failing.onSessionsChanged).toHaveBeenCalledTimes(1);
    },
  );

  // Failure mode: the first bind's presence fires before the tab row exists and is dropped, and
  // every later call reads the database to find the tab.
  describe("presence by tab", () => {
    const windowId = WindowIdSchema.parse("win_00000000-0000-4000-8000-000000000007");
    const otherWindowId = WindowIdSchema.parse("win_00000000-0000-4000-8000-000000000008");
    const tabId = TabIdSchema.parse("tab_window_notes");
    const otherTabId = TabIdSchema.parse("tab_window_other");
    const batch = { actions: [{ keys: "Escape", type: "key" as const }], snapshot: "obs-1" };
    function presence(found: { tabId: typeof tabId; title: string } | null) {
      const told: Parameters<NonNullable<ComputerUseServiceOptions["onPlaceActivity"]>>[0][] = [];
      const reads: Parameters<NonNullable<ComputerUseServiceOptions["findPlaceTab"]>>[0][] = [];
      const test = harness({
        resolveActor: async () => ({ kind: "task", threadId: context.threadId }),
        onPlaceActivity: (input) => told.push(input),
        findPlaceTab: async (input) => {
          reads.push(input);
          return input.windowId === windowId ? found : null;
        },
      });
      return { test, told, reads };
    }

    it("tells the first bind's presence once its tab exists, then by the tab without a read", async () => {
      const { test, told, reads } = presence(null);
      await observe(test.service, callable, context);
      await vi.waitFor(() => expect(reads).toHaveLength(1));
      expect(reads[0]).toEqual({ ownerId: ownerUserId, deviceId: runnerId, windowId });
      expect(told).toEqual([]);
      const actedAt = test.now;
      test.now += 1_000;
      test.service.placeTabBound({
        runId: context.runId,
        bindingGeneration: context.bindingGeneration,
        deviceId: DeviceIdSchema.parse(runnerId),
        windowId,
        tabId,
        title: "Groceries",
      });
      expect(told).toEqual([
        {
          ownerId: ownerUserId,
          threadId: context.threadId,
          runId: context.runId,
          generation: context.bindingGeneration,
          tabId,
          title: "Groceries",
          at: actedAt,
          ended: false,
        },
      ]);
      await act(test.service, callable, batch, context);
      await observe(test.service, callable, context);
      expect(told.map(({ tabId, ended }) => ({ tabId, ended }))).toEqual([
        { tabId, ended: false },
        { tabId, ended: false },
        { tabId, ended: false },
      ]);
      expect(reads).toHaveLength(1);
      test.service.closeForRun(context.runId);
      expect(told.at(-1)).toMatchObject({ tabId, ended: true });
    });

    it("does not tell a bind's tab once the session's window moved on", async () => {
      const { test, told } = presence(null);
      await observe(test.service, callable, context);
      test.service.placeTabBound({
        runId: context.runId,
        bindingGeneration: context.bindingGeneration,
        deviceId: DeviceIdSchema.parse(runnerId),
        windowId: otherWindowId,
        tabId: otherTabId,
        title: "Other",
      });
      expect(told).toEqual([]);
    });

    it("reads a pre-existing tab once as the target moves to it, and leaves the old one", async () => {
      const { test, told, reads } = presence({ tabId, title: "Groceries" });
      await observe(test.service, callable, context);
      await vi.waitFor(() => expect(told).toHaveLength(1));
      expect(told[0]).toMatchObject({ tabId, title: "Groceries", ended: false });
      await act(test.service, callable, batch, context);
      await act(test.service, callable, batch, context);
      expect(reads).toHaveLength(1);
      expect(told).toHaveLength(3);
      // The agent moves to another window of the app, which has no tab: the first tab is left.
      test.outcomes.push({
        kind: "ok",
        value: {
          observation: observation({
            window: { ...observation().window!, ref: "window-2", windowId: otherWindowId },
          }),
        },
      });
      await observe(test.service, callable, context);
      expect(told.at(-1)).toMatchObject({ tabId, ended: true });
      await vi.waitFor(() => expect(reads).toHaveLength(2));
      expect(reads[1]).toMatchObject({ windowId: otherWindowId });
      // Nothing is told for a window without a tab, and nothing is read again for it.
      await act(test.service, callable, { ...batch, window: "window-2" }, context);
      expect(told).toHaveLength(4);
      expect(reads).toHaveLength(2);
    });
  });

  it("keeps the locked Mac in inventory without claiming its apps are ready", async () => {
    test.machines.push({
      name: "Studio",
      platform: "darwin",
      runnerId,
      status: { ...macosApp(), macSession: "locked" },
    });
    await expect(test.service.eligibleMachines(ownerUserId, "macos-app")).resolves.toMatchObject([
      { name: "Studio", ready: false, state: "unavailable", macSession: "locked" },
    ]);
  });

  it("lists only the Macs this person owns that report computer use ready", async () => {
    const other = createId("runner");
    test.machines.push(
      { name: "Alex's Mac", platform: "darwin", runnerId, status: macosApp() },
      { name: "Studio Mac", platform: "darwin", runnerId: other, status: null },
    );

    await expect(test.service.eligibleMachines(ownerUserId, "macos-app")).resolves.toEqual([
      { name: "Alex's Mac", ready: true, state: "ready", runnerId, deviceId: runnerId },
      { name: "Studio Mac", ready: false, state: "unavailable", runnerId: other, deviceId: other },
    ]);
  });
});

describe("ComputerUseService helper wire fixtures", () => {
  // The Runner forwards the helper's answer untouched, so the exact bytes the
  // Swift side is tested against are the bytes this side has to read.
  const wire = JSON.parse(
    readFileSync(
      new URL(
        "../../../desktop/native/computer-use/Tests/Fixtures/helper-wire.json",
        import.meta.url,
      ),
      "utf8",
    ),
  ) as { readonly results: Record<string, unknown> };

  it("reads session.observe as the helper's result envelope", async () => {
    const test = harness();
    test.outcomes.push({ kind: "ok", value: wire.results["session.observe"] as never });

    const observed = await observe(test.service, callable, context);

    expect(observed.snapshot).toBe("9f2c41ab7e0d5638");
    expect(macAppIdentityOf(observed.app)?.bundleId).toBe("com.apple.Notes");
    expect(observed.elementCount).toBe(5);
  });

  it("refuses a valid bind reply for a different opaque identity", async () => {
    const fixture = harness();
    fixture.outcomes.push({ kind: "ok", value: wire.results["session.bind"] as never });
    const lease = await fixture.service.prepare(callable, context);
    try {
      const sent = await fixture.service.sendWindowOperation(lease, callable, "bind", {
        windowId: "win_00000000-0000-4000-8000-000000000099",
      });
      await expect(sent.settle()).rejects.toThrow("different window");
    } finally {
      fixture.service.release(lease);
    }
  });

  it("reads session.act as the same envelope", async () => {
    const test = harness();
    test.outcomes.push({ kind: "ok", value: wire.results["session.act"] as never });

    const observed = await act(
      test.service,
      callable,
      { actions: [{ keys: "Escape", type: "key" as const }], snapshot: "obs-1" },
      context,
    );

    expect(observed.observation).toBeNull();
    expect(observed.performed).toEqual(expect.any(Array));
  });

  it("reads app.resolve as its result envelope", async () => {
    const test = harness();
    test.outcomes.push({ kind: "ok", value: wire.results["app.resolve"] as never });

    await expect(test.service.resolveApp({ app: "Chrome", runnerId })).resolves.toMatchObject({
      allowed: true,
      identity: { bundleId: "com.google.Chrome" },
      risk: "elevated",
    });
  });

  it("reads apps.installed as its result envelope", async () => {
    const test = harness();
    test.outcomes.push({ kind: "ok", value: wire.results["apps.installed"] as never });

    const apps = await test.service.installedApps(runnerId, ownerUserId, {
      query: "",
      limit: 50,
      offset: 0,
      icons: false,
    });

    expect(apps.apps.map(({ identity }) => macAppIdentityOf(identity)?.bundleId)).toEqual([
      "com.apple.Notes",
      "com.google.Chrome",
    ]);
  });

  it("refuses a bare observation, which is not what the Runner sends", async () => {
    const test = harness();
    test.outcomes.push({ kind: "ok", value: observation() as never });

    await expect(observe(test.service, callable, context)).rejects.toMatchObject({
      code: "failed",
    });
  });
});

describe("ComputerUseService session lifetime", () => {
  it("opens one session for two concurrent first calls on one Mac", async () => {
    const test = harness();

    await Promise.all([
      observe(test.service, callable, context),
      observe(test.service, callable, context),
    ]);

    expect(test.sent).toHaveLength(2);
    expect(new Set(test.sent.map(({ sessionId }) => sessionId)).size).toBe(1);
    expect(test.service.sessionsForRunner(runnerId)).toHaveLength(1);
  });

  it("closes a session the Mac may already hold when the first call fails", async () => {
    const test = harness();
    test.outcomes.push({
      code: "unsupported",
      kind: "error",
      message: "The Mac is locked; ask the person to unlock it.",
      retryable: false,
    });

    await expect(observe(test.service, callable, context)).rejects.toMatchObject({
      code: "unsupported",
    });

    // The Runner opens the session before the observe it was asked for, so the
    // Mac can be holding one this side has already given up on.
    await vi.waitFor(() => expect(test.sent.at(-1)?.operation).toBe("close"));
    expect(test.sent.at(-1)?.sessionId).toBe(test.sent[0]?.sessionId);
    expect(test.service.sessionsForRunner(runnerId)[0]).toBeUndefined();
  });

  it("closes an unused session after its first app is busy", async () => {
    const test = harness();
    test.outcomes.push({
      code: "busy",
      kind: "error",
      message: "This Mac is already in use by an agent.",
      retryable: true,
    });

    await expect(observe(test.service, callable, context)).rejects.toMatchObject({ code: "busy" });

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(test.sent.map(({ operation }) => operation)).toEqual(["observe", "close"]);
  });

  it("closes a session whose Run ended while its first call was in flight", async () => {
    const test = harness();
    // The first observe never answers, so the record is unconfirmed the whole
    // time the Run is ending — which is exactly when the Mac may hold it.
    let release!: () => void;
    test.pending.push(
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );

    const call = observe(test.service, callable, context).catch(() => undefined);
    await vi.waitFor(() => expect(test.sent).toHaveLength(1));

    test.service.closeForRun(context.runId);

    await vi.waitFor(() => expect(test.sent.at(-1)?.operation).toBe("close"));
    expect(test.sent.at(-1)?.sessionId).toBe(test.sent[0]?.sessionId);
    release();
    await call;
  });

  it("does not dispatch after the Run ends while the first call reads its title", async () => {
    let resolveTitle!: (title: string | null) => void;
    let active = true;
    const test = harness({
      runIsActive: async () => active,
      threadTitle: () =>
        new Promise((resolve) => {
          resolveTitle = resolve;
        }),
    });

    const call = observe(test.service, callable, context);
    await vi.waitFor(() => expect(resolveTitle).toBeTypeOf("function"));
    active = false;
    test.service.closeForRun(context.runId);
    resolveTitle("Tidy the notes");

    await expect(call).rejects.toMatchObject({
      code: "failed",
      message: "This task's computer-use authority has ended.",
    });
    expect(test.sent).toHaveLength(0);
  });

  it("closes an existing helper session when the authoritative Run check turns terminal", async () => {
    let active = true;
    const test = harness({ runIsActive: async () => active });
    await observe(test.service, callable, context);
    active = false;

    await expect(observe(test.service, callable, context)).rejects.toMatchObject({
      code: "failed",
      message: "This task's computer-use authority has ended.",
    });

    await vi.waitFor(() => expect(test.sent.at(-1)?.operation).toBe("close"));
    expect(test.service.sessionsForRunner(runnerId)[0]).toBeUndefined();
  });

  it("keeps the session when its authority cannot be checked for a moment", async () => {
    let storeAnswers = true;
    const test = harness({
      grantCheck: async () => {
        if (!storeAnswers) throw new Error("connection terminated unexpectedly");
      },
    });
    await observe(test.service, callable, context);
    const before = test.sent.length;
    storeAnswers = false;

    await expect(observe(test.service, callable, context)).rejects.toMatchObject({
      code: "failed",
      retryable: true,
    });
    expect(test.sent.slice(before).map(({ operation }) => operation)).toEqual([]);
    expect(test.service.sessionsForRunner(runnerId)).toHaveLength(1);

    storeAnswers = true;
    await observe(test.service, callable, context);
    expect(test.sent.slice(before).map(({ operation }) => operation)).toEqual(["observe"]);
  });

  it("counts only completed actions and keeps Mac acts observation-free", async () => {
    const test = harness();
    await observe(test.service, callable, context);
    test.outcomes.push({
      kind: "ok",
      value: {
        error: { code: "failed", message: "The second action failed." },
        performed: ["Waited 10 ms"],
      },
    });

    const dispatched = await sendAct(
      test.service,
      callable,
      {
        actions: [
          { keys: "Escape", type: "key" as const },
          { keys: "Escape", type: "key" as const },
        ],
        snapshot: "obs-1",
      },
      context,
    );
    const result = await dispatched.settle();

    expect(result).toMatchObject({
      error: { code: "failed" },
      observation: null,
      performed: ["Waited 10 ms"],
    });
    expect(test.service.sessionsForRunner(runnerId)[0]?.actionCount).toBe(1);
  });

  it("does not apply a late action result to the replacement session", async () => {
    const test = harness();
    await observe(test.service, callable, context);
    let release!: () => void;
    test.pending.push(
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );
    test.outcomes.push({
      kind: "ok",
      value: { error: null, performed: ["Waited 10 ms"] },
    });
    const old = await sendAct(
      test.service,
      callable,
      { actions: [{ keys: "Escape", type: "key" as const }], snapshot: "obs-1" },
      context,
    );
    test.service.closeForConnection(runnerId, { appKey: "com.apple.notes", kind: "app" });
    await observe(test.service, callable, context);

    release();
    // The batch may have run before the session ended here, so nobody may
    // assume it did not.
    await expect(old.settle()).rejects.toMatchObject({
      code: "outcome-unknown",
      message: "Computer use for this task on Alex's Mac ended before this answer arrived.",
    });
    expect(test.service.sessionsForRunner(runnerId)[0]?.actionCount).toBe(0);
  });

  it("makes an embedded stopped result sticky for the Run and Mac", async () => {
    const test = harness();
    await observe(test.service, callable, context);
    test.outcomes.push({
      kind: "ok",
      value: {
        error: { code: "stopped-by-user", message: "Stopped from the Mac." },
        performed: [],
      },
    });

    const dispatched = await sendAct(
      test.service,
      callable,
      { actions: [{ keys: "Escape", type: "key" as const }], snapshot: "obs-1" },
      context,
    );
    await expect(dispatched.settle()).resolves.toMatchObject({
      error: { code: "stopped-by-user" },
    });
    await expect(observe(test.service, callable, context)).rejects.toMatchObject({
      code: "stopped-by-user",
    });
  });

  it("treats an unreadable act result as outcome unknown", async () => {
    const test = harness();
    test.outcomes.push({ kind: "ok", value: { observation: observation() } });

    await expect(
      act(
        test.service,
        callable,
        { actions: [{ keys: "Escape", type: "key" as const }], snapshot: "obs-1" },
        context,
      ),
    ).rejects.toMatchObject({ code: "outcome-unknown" });
  });

  it("cannot read an act result that counts actions instead of describing them", async () => {
    const test = harness();
    test.outcomes.push({
      kind: "ok",
      value: { completedActions: 1, error: null, observation: observation() },
    });

    await expect(
      act(
        test.service,
        callable,
        { actions: [{ keys: "Escape", type: "key" as const }], snapshot: "obs-1" },
        context,
      ),
    ).rejects.toMatchObject({ code: "outcome-unknown" });
  });

  it("reports a failing expiry sweep rather than losing it", async () => {
    const onError = vi.fn();
    const test = harness({
      expireSetupRequests: async () => {
        throw new Error("the database is away");
      },
      onError,
    });

    test.service.sweep();

    await vi.waitFor(() => expect(onError).toHaveBeenCalledOnce());
  });
});

describe("ComputerUseService thread and run scoping", () => {
  it("stops only the selected task on the selected Mac from another client", async () => {
    const test = harness();
    const otherMac = { ...callable, runnerId: createId("runner"), runnerName: "Office Mac" };
    const otherTask = otherRun();
    try {
      await observe(test.service, callable, context);
      await observe(test.service, otherMac, context);
      await observe(test.service, { ...callable, app: calendar }, otherTask);
      const target = test.service
        .sessionsForRunner(runnerId)
        .find((session) => session.runId === context.runId);
      if (!target) throw new Error("The target session was not opened.");
      const remote = test.service.sessionsForRunner(otherMac.runnerId)[0];
      const before = test.sent.length;

      await test.service.stop(target.sessionId, ownerUserId);

      expect(test.sent.slice(before)).toEqual([
        expect.objectContaining({
          operation: "close",
          runnerId,
          runId: context.runId,
          sessionId: target.sessionId,
        }),
      ]);
      expect(test.service.sessionsForRunner(runnerId).map((session) => session.runId)).toEqual([
        otherTask.runId,
      ]);
      expect(test.service.sessionsForRunner(otherMac.runnerId)).toEqual([remote]);
      await expect(observe(test.service, callable, context)).rejects.toMatchObject({
        code: "stopped-by-user",
      });
      await expect(observe(test.service, otherMac, context)).resolves.toMatchObject({
        snapshot: "obs-1",
      });
      await expect(
        observe(test.service, { ...callable, app: calendar }, otherTask),
      ).resolves.toMatchObject({ snapshot: "obs-1" });
    } finally {
      await test.service.shutdown();
    }
  });

  it("reserves Locked Use for a Run even when a binding has a task owner", async () => {
    const test = harness();
    await observe(test.service, callable, {
      kind: "binding",
      bindingGeneration: 0,
      runId: createId("run"),
      owner: { kind: "task", threadId: context.threadId },
      assertActive: async () => {},
    });
    expect(test.sent[0]?.operation).toBe("observe");
    expect(test.sent[0]).not.toHaveProperty("allowLockedUse");
  });

  it("keys sessions by (runId, runnerId)", async () => {
    const test = harness();
    const second = otherRun();
    test.outcomes.push({
      kind: "ok",
      value: { observation: observation() },
    });
    await observe(test.service, callable, context);
    const otherRunner = createId("runner") as RunnerId;
    await observe(test.service, { ...callable, runnerId: otherRunner }, second);

    expect(test.service.sessionsForRunner(runnerId)[0]?.runId).toBe(context.runId);
    expect(test.service.sessionsForRunner(otherRunner)[0]?.runId).toBe(second.runId);
    expect(test.sent.map(({ sessionId }) => sessionId)).toHaveLength(2);
    expect(new Set(test.sent.map(({ sessionId }) => sessionId)).size).toBe(2);
    expect(test.sent[0]?.runId).toBe(context.runId as RunId);
    expect(test.sent[0]).toMatchObject({ allowLockedUse: true });
  });
});

describe("per-app sessions", () => {
  it("allows two Runs on different apps without disclosing the busy app holder", async () => {
    const test = harness({
      threadTitle: async (id) => (id === context.threadId ? "Tidy the notes" : "Plan the week"),
    });
    const second = { ...context, runId: createId("run"), threadId: createId("thread") };
    const third = { ...context, runId: createId("run"), threadId: createId("thread") };
    await observe(test.service, { ...callable, app: calendar }, second);
    await observe(test.service, callable, context);
    expect(test.service.sessionsForRunner(runnerId)).toHaveLength(2);
    expect(test.sent[1]?.threadTitle).toBe("Tidy the notes");
    expect(test.service.holders(runnerId)).toEqual(
      new Map([
        [computerAppIdentityKey(calendar), { runId: second.runId }],
        [computerAppIdentityKey(callable.app), { runId: context.runId }],
      ]),
    );
    test.outcomes.push({
      kind: "error",
      code: "busy",
      message: "This app is already being used by another task.",
      retryable: false,
    });
    await expect(observe(test.service, callable, third)).rejects.toMatchObject({
      code: "busy",
      message:
        "This app is already being used by another task. Continue with other work, or tell the person it is busy; do not retry in a loop.",
    });
    expect(test.service.sessionsForRunner(runnerId)).toHaveLength(2);
    // Busy on a new app leaves the existing Calendar session alive.
    test.outcomes.push({
      kind: "error",
      code: "busy",
      message: "This app is already being used by another task.",
      retryable: false,
    });
    await expect(observe(test.service, callable, second)).rejects.toMatchObject({ code: "busy" });
    expect(
      test.service.sessionsForRunner(runnerId).find(({ runId }) => runId === second.runId)?.apps,
    ).toEqual([calendar]);
    await test.service.shutdown();
  });

  it("handles every stopped event from one pill Stop and fences all affected Runs", async () => {
    const test = harness();
    const second = { ...context, runId: createId("run"), threadId: createId("thread") };
    await observe(test.service, callable, context);
    await observe(test.service, { ...callable, app: calendar }, second);
    for (const { sessionId } of test.service.sessionsForRunner(runnerId)) {
      test.service.handleHelperEvent(runnerId, {
        event: "session.stopped",
        params: { sessionId, reason: "user" },
      });
    }
    expect(test.service.sessionsForRunner(runnerId)).toEqual([]);
    await expect(observe(test.service, callable, context)).rejects.toMatchObject({
      code: "stopped-by-user",
    });
    await expect(
      observe(test.service, { ...callable, app: calendar }, second),
    ).rejects.toMatchObject({ code: "stopped-by-user" });
    await test.service.shutdown();
  });
});

describe("act observation binding", () => {
  it.each([undefined, null, ""])("refuses snapshot %s before sending", async (snapshot) => {
    const test = harness();
    await expect(
      act(
        test.service,
        callable,
        {
          actions: [{ type: "wait", ms: 1 }],
          ...(snapshot === undefined ? {} : { snapshot }),
        },
        context,
      ),
    ).rejects.toMatchObject({ code: "failed" });
    expect(test.sent).toEqual([]);
    await test.service.shutdown();
  });
});

describe("ComputerUseService call lifecycle", () => {
  it("reports a Stop on the Mac while preparing the next call", async () => {
    const test = harness();
    try {
      await observe(test.service, callable, context);
      const sessionId = test.service.sessionsForRunner(runnerId)[0]!.sessionId;
      const preparing = test.service.prepare(callable, context);
      test.service.handleHelperEvent(runnerId, {
        event: "session.stopped",
        params: { sessionId, reason: "user" },
      });
      await expect(preparing).rejects.toMatchObject({ code: "stopped-by-user" });
    } finally {
      await test.service.shutdown();
    }
  });

  it("reads the title while readying a call and reasserts authority immediately before dispatch", async () => {
    const runIsActive = vi.fn(async () => true);
    const threadTitle = vi.fn(async () => "Tidy the notes");
    const test = harness({ runIsActive, threadTitle });

    const lease = await test.service.prepare(callable, context);
    expect(runIsActive).toHaveBeenCalledOnce();
    expect(threadTitle).toHaveBeenCalledOnce();

    const sent = await test.service.sendWindowOperation(lease, callable, "observe", {
      window: "window-1",
      includeScreenshot: true,
    });
    expect(runIsActive).toHaveBeenCalledTimes(2);
    expect(threadTitle).toHaveBeenCalledOnce();
    await sent.settle();
    await test.service.shutdown();
  });

  it("sends each call's one deadline on the frame", async () => {
    const test = harness();
    await observe(test.service, callable, context);
    await act(
      test.service,
      callable,
      { actions: [{ keys: "Escape", type: "key" as const }], snapshot: "obs-1" },
      context,
    );

    expect(test.sent.map(({ timeoutMs }) => timeoutMs)).toEqual([
      computerUseDeadlineMs.observe,
      computerUseDeadlineMs.act,
    ]);
    expect(Math.max(computerUseDeadlineMs.observe, computerUseDeadlineMs.act)).toBeLessThanOrEqual(
      computerUseMaxTimeoutMs,
    );
    await test.service.shutdown();
  });

  it("hands the caller's cancellation to the frame and ends only that session when it fires", async () => {
    const test = harness();
    await observe(test.service, callable, context);
    const controller = new AbortController();
    test.outcomes.push({
      abandoned: "cancelled",
      code: "outcome-unknown",
      kind: "error",
      message: "The request was cancelled.",
      retryable: false,
    });

    let answer!: () => void;
    test.pending.push(
      new Promise<void>((resolve) => {
        answer = resolve;
      }),
    );
    const pending = act(
      test.service,
      callable,
      { actions: [{ text: "milk", type: "type" }], snapshot: "obs-1" },
      context,
      controller.signal,
    );
    await vi.waitFor(() => expect(test.sent.some((frame) => frame.operation === "act")).toBe(true));
    const forwarded = test.sent.find((frame) => frame.operation === "act")?.signal;
    expect(forwarded?.aborted).toBe(false);
    controller.abort();
    expect(forwarded?.aborted).toBe(true);
    answer();
    await expect(pending).rejects.toMatchObject({ code: "outcome-unknown", retryable: false });
    await vi.waitFor(() => expect(test.sent.at(-1)?.operation).toBe("close"));
    expect(test.service.sessionsForRunner(runnerId)).toEqual([]);
    // Unlike Stop, the Run may use the Mac again: the next call opens anew.
    await expect(observe(test.service, callable, context)).resolves.toMatchObject({
      snapshot: "obs-1",
    });
    await test.service.shutdown();
  });

  it.each(["bind", "windows"] as const)(
    "keeps an abandoned Mac %s that could launch unknown",
    async (operation) => {
      const fixture = harness();
      try {
        fixture.outcomes.push({
          abandoned: "deadline",
          code: "failed",
          kind: "error",
          message: "That computer did not answer in time.",
          retryable: true,
        });
        const lease = await fixture.service.prepare(callable, context);
        const sent = await fixture.service.sendWindowOperation(
          lease,
          callable,
          operation,
          operation === "bind" ? { windowId: null } : {},
        );
        await expect(sent.settle()).rejects.toMatchObject({
          code: "outcome-unknown",
          message: "That computer did not answer in time.",
          retryable: false,
        });
      } finally {
        await fixture.service.shutdown();
      }
    },
  );

  it("asks for a fresh observation when a read is given up on", async () => {
    const test = harness();
    test.outcomes.push({
      abandoned: "deadline",
      code: "failed",
      kind: "error",
      message: "That computer did not answer in time.",
      retryable: true,
    });

    await expect(observe(test.service, callable, context)).rejects.toMatchObject({
      code: "failed",
      message:
        "That computer did not answer in time. Observe the app again before deciding what to do next.",
    });
    await test.service.shutdown();
  });

  it("leaves a session with a call in flight to the idle sweep's next pass", async () => {
    const test = harness();
    await observe(test.service, callable, context);
    let answer!: () => void;
    test.pending.push(
      new Promise<void>((resolve) => {
        answer = resolve;
      }),
    );
    const inFlight = act(
      test.service,
      callable,
      { actions: [{ keys: "Escape", type: "key" as const }], snapshot: "obs-1" },
      context,
    );
    await vi.waitFor(() => expect(test.sent.at(-1)?.operation).toBe("act"));

    test.now += 11 * 60 * 1_000;
    test.service.sweepIdle();
    expect(test.service.sessionsForRunner(runnerId)).toHaveLength(1);

    answer();
    await expect(inFlight).resolves.toMatchObject({
      observation: null,
      performed: ["Waited 10 ms"],
    });
    expect(test.sent.some(({ operation }) => operation === "close")).toBe(false);
    await test.service.shutdown();
  });

  it("tells the model to observe again when the Mac no longer holds the session", async () => {
    const test = harness();
    await observe(test.service, callable, context);
    test.outcomes.push({
      code: "no-session",
      kind: "error",
      message: "No such session.",
      retryable: false,
    });

    await expect(observe(test.service, callable, context)).rejects.toMatchObject({
      code: "no-session",
      message:
        "Computer use for this task on Alex's Mac ended before this call ran. Observe the app again to continue.",
    });
    await test.service.shutdown();
  });

  it("opens a fresh session after the Mac ends one on its own, without calling it a Stop", async () => {
    const test = harness();
    await observe(test.service, callable, context);
    const ended = test.service.sessionsForRunner(runnerId)[0]?.sessionId;
    if (!ended) throw new Error("The session was not opened.");

    // A hop whose wait ran out closes that one session and says so this way.
    test.service.handleHelperEvent(runnerId, {
      event: "session.stopped",
      params: { reason: "app-quit", sessionId: ended },
    });

    expect(test.service.sessionsForRunner(runnerId)).toEqual([]);
    await expect(observe(test.service, callable, context)).resolves.toMatchObject({
      snapshot: "obs-1",
    });
    expect(test.sent.at(-1)?.sessionId).not.toBe(ended);
    await test.service.shutdown();
  });

  it("forgets a readied session whose call never sent", async () => {
    const test = harness();

    const lease = await test.service.prepare(callable, context);
    test.service.release(lease);
    const next = await test.service.prepare(callable, context);

    expect(next.sessionId).not.toBe(lease.sessionId);
    test.service.release(next);
    expect(test.sent).toEqual([]);
    await test.service.shutdown();
  });

  it("names each refused field and says how to fix the batch", async () => {
    const test = harness();

    await expect(
      act(
        test.service,
        callable,
        {
          actions: [
            { keys: "Escape", type: "key" as const },
            { button: "left", count: 1, type: "click" },
          ],
          snapshot: "obs-1",
        },
        context,
      ),
    ).rejects.toMatchObject({
      code: "failed",
      message: expect.stringMatching(
        /^Those actions are not usable — actions\[1\]\.[a-z]+: .+\. Correct those fields as computer_use describes, observe this window again, and act on its snapshot\.$/u,
      ),
    });
    expect(test.sent).toEqual([]);
    await test.service.shutdown();
  });

  it("says what a scroll's amount means and its range when one is out of it", async () => {
    const test = harness();

    await expect(
      act(
        test.service,
        callable,
        {
          actions: [{ amount: 650, direction: "down", target: { x: 150, y: 650 }, type: "scroll" }],
          snapshot: "obs-1",
        },
        context,
      ),
    ).rejects.toMatchObject({
      code: "failed",
      message:
        "Those actions are not usable — actions[0].amount: a scroll's amount is how many steps it scrolls (three lines each in a Mac app, one swipe each on a phone), a whole number from 1 to 20. Correct those fields as computer_use describes, observe this window again, and act on its snapshot.",
    });
    expect(test.sent).toEqual([]);
    await test.service.shutdown();
  });
});

/*
 * A phone is held whole by one Run, and this Host decides that before a
 * frame leaves. What goes wrong otherwise:
 * - a second Run's frame reaches a busy phone, which can only say "busy"
 *   without naming whose task holds it;
 * - two Runs both find the phone free when their calls interleave;
 * - a first frame that never reached the phone, or that it refused, keeps
 *   the phone reserved for a session that does not exist, until the idle sweep;
 * - a forgotten hold blocks every other task for a Mac's ten minutes;
 * - releasing frees nothing, or fails a task that held nothing;
 * - taking the phone's access back leaves its session running, or ends
 *   another Workspace's;
 * - a Mac's actions, or an unbounded batch, reach the phone; a Mac-shaped
 *   answer is read as a phone's;
 * - a frame to a phone names an app or omits its definition, or a frame to a
 *   Mac gains a definition it never had;
 * - watching the phone renews the hold.
 */
describe("display sessions on an Android phone", () => {
  const phoneId = createId("runner");
  type DisplayCallable = ComputerUseMachine &
    Extract<ComputerUseTarget, { readonly kind: "display" }>;
  const phone: DisplayCallable = {
    access: "read-write",
    definitionId: "android-phone",
    kind: "display",
    ownerUserId,
    runnerId: phoneId,
    runnerName: "Pixel 8",
  };

  async function observePhone(
    service: ComputerUseService,
    on: ComputerUseContext,
  ): Promise<PhoneDisplayObservation> {
    const lease = await service.prepare(phone, on);
    let sent;
    try {
      sent = await service.sendObserve(lease, phone, true);
    } finally {
      service.release(lease);
    }
    const result = await sent.settle();
    if (result.error) throw result.error;
    if (result.kind !== "display" || !result.observation) throw new Error("Expected a phone.");
    return result.observation;
  }

  async function actOnPhone(service: ComputerUseService, params: unknown, on = context) {
    const lease = await service.prepare(phone, on);
    try {
      return await service.sendAct(lease, phone, params, true);
    } finally {
      service.release(lease);
    }
  }

  function titled() {
    return harness({
      threadTitle: async (id) => (id === context.threadId ? "Reply to the driver" : "Order lunch"),
    });
  }

  it("reports the phone holder without changing tab membership", async () => {
    const test = harness();
    await observePhone(test.service, context);
    await observePhone(test.service, context);
    expect(test.service.nativeTargetUsers(context.requestedBy, phoneId)).toEqual([
      { taskId: context.threadId },
    ]);
  });

  // Failure mode: "12 actions so far" on the phone's page stops while the agent goes on.
  it("keeps the count its owner watches moving, at most once in two seconds", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const test = harness();
      const tap = async () => {
        const sent = await actOnPhone(test.service, {
          actions: [{ type: "wait", ms: 10 }],
          observationId: "phone-obs-1",
        });
        return sent.settle();
      };
      await observePhone(test.service, context);
      test.onSessionsChanged.mockClear();
      const published: (number | undefined)[] = [];
      test.onSessionsChanged.mockImplementation(() => {
        published.push(test.service.sessionsForRunner(phoneId)[0]?.actionCount);
      });

      test.outcomes.push({
        kind: "ok",
        value: {
          error: { code: "stale-observation", message: "Observe the phone again." },
          observation: phoneObservation(),
          performed: [],
        },
      });
      expect((await tap()).error?.code).toBe("stale-observation");
      expect(published).toEqual([]);

      await tap();
      await tap();
      await tap();
      expect(published).toEqual([1]);
      // The last of a burst is said too, though nothing follows it.
      await vi.advanceTimersByTimeAsync(2_000);
      expect(published).toEqual([1, 3]);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(published).toEqual([1, 3]);
      await test.service.shutdown();
    } finally {
      vi.useRealTimers();
    }
  });

  it("lets the phone go when the first Run's frame never reached it", async () => {
    const test = titled();
    test.outcomes.push({
      code: "offline",
      kind: "error",
      message: "That computer is offline.",
      retryable: true,
    });
    await expect(observePhone(test.service, context)).rejects.toMatchObject({ code: "offline" });

    const second = { ...context, runId: createId("run"), threadId: createId("thread") };
    await expect(observePhone(test.service, second)).resolves.toMatchObject({
      observationId: "phone-obs-1",
    });
    // Nothing reached the phone the first time, so there was nothing to close.
    expect(test.sent.map(({ operation }) => operation)).toEqual(["observe", "observe"]);
    await test.service.shutdown();
  });

  it("lets the phone go, and closes what the phone may hold, when the phone refuses the first frame", async () => {
    const test = titled();
    test.outcomes.push({
      code: "permission-required",
      kind: "error",
      message: "The Opensteer accessibility service is off.",
      retryable: false,
    });
    await expect(observePhone(test.service, context)).rejects.toMatchObject({
      code: "permission-required",
    });
    await vi.waitFor(() =>
      expect(test.sent.map(({ operation }) => operation)).toEqual(["observe", "close"]),
    );
    expect(test.sent[1]).toMatchObject({ app: null, definitionId: "android-phone" });

    const second = { ...context, runId: createId("run"), threadId: createId("thread") };
    await expect(observePhone(test.service, second)).resolves.toMatchObject({
      observationId: "phone-obs-1",
    });
    await test.service.shutdown();
  });

  /**
   * The phone can receive another old-session observe before its unsolicited
   * Stop reaches the Host. Forgetting the record alone strands that reopened
   * hold; the matching Close must be admitted before the next Run observes.
   */
  it("acknowledges a phone's local Stop with a matching Close before the next holder", async () => {
    const test = titled();
    await observePhone(test.service, context);
    const [held] = test.service.sessionsForRunner(phoneId);
    if (!held) throw new Error("The phone session was not opened.");
    test.service.handleHelperEvent(phoneId, {
      event: "session.stopped",
      params: { reason: "user", sessionId: held.sessionId },
    });
    expect(test.service.sessionsForRunner(phoneId)).toEqual([]);
    await expect(observePhone(test.service, context)).rejects.toMatchObject({
      code: "stopped-by-user",
    });
    const next = otherRun();
    await observePhone(test.service, next);
    expect(test.sent.map(({ operation, runId }) => [operation, runId])).toEqual([
      ["observe", context.runId],
      ["close", context.runId],
      ["observe", next.runId],
    ]);
    expect(test.sent[1]).toMatchObject({
      app: null,
      definitionId: "android-phone",
      sessionId: held.sessionId,
    });
    // A repeated old Stop has no authority over the next holder.
    test.service.handleHelperEvent(phoneId, {
      event: "session.stopped",
      params: { reason: "user", sessionId: held.sessionId },
    });
    expect(test.service.sessionsForRunner(phoneId).map(({ runId }) => runId)).toEqual([next.runId]);
    expect(test.sent).toHaveLength(3);
    await test.service.shutdown();
  });

  /**
   * The phone's stream can drop before its owner's Stop is reported, and the
   * Host forgets every session of a computer whose stream is gone. The phone
   * names the Run in the Stop it sends again on its next stream, so the Stop
   * still holds for that Run here, durably, and for nobody else.
   */
  it("holds a phone owner's Stop that arrives after the Host forgot its session", async () => {
    const stops = durableStops();
    const test = harness({ stops: stops.ledger() });
    await observePhone(test.service, context);
    const [held] = test.service.sessionsForRunner(phoneId);
    if (!held) throw new Error("The phone session was not opened.");
    test.service.forgetRunner(phoneId);

    test.service.handleHelperEvent(phoneId, {
      event: "session.stopped",
      params: { reason: "user", runId: context.runId, sessionId: held.sessionId },
    });

    await vi.waitFor(() =>
      expect([...stops.rows.values()]).toEqual([{ runId: context.runId, runnerId: phoneId }]),
    );
    await expect(observePhone(test.service, context)).rejects.toMatchObject({
      code: "stopped-by-user",
    });
    await observePhone(test.service, otherRun());
    await test.service.shutdown();
  });

  it.each(["run", "runner"] as const)(
    "keeps colliding session IDs separate when the %s differs, including failed-write retries",
    async (difference) => {
      const stops = durableStops();
      const ledger = stops.ledger();
      const firstWrite = Promise.withResolvers<void>();
      const secondWrite = Promise.withResolvers<void>();
      const onError = vi.fn();
      const record = vi
        .fn(ledger.record)
        .mockImplementationOnce(async (runId, runnerId) => {
          await firstWrite.promise;
          await ledger.record(runId, runnerId);
        })
        .mockImplementationOnce(async (runId, runnerId) => {
          await secondWrite.promise;
          await ledger.record(runId, runnerId);
        });
      const test = harness({ onError, stops: { ...ledger, record } });
      const sessionId = mintComputerUseSessionId();
      const first = { runId: context.runId, runnerId: phoneId, sessionId };
      const second = {
        runId: difference === "run" ? createId("run") : context.runId,
        runnerId: difference === "runner" ? createId("runner") : phoneId,
        sessionId,
      };
      const report = (stop: typeof first) =>
        test.service.handleHelperEvent(stop.runnerId, {
          event: "session.stopped",
          params: { reason: "user", runId: stop.runId, sessionId: stop.sessionId },
        });

      report(first);
      report(second);
      report(first);
      expect(record).toHaveBeenCalledTimes(2);
      expect(test.acknowledged).toEqual([]);

      firstWrite.resolve();
      await vi.waitFor(() => expect(test.acknowledged).toEqual([first]));
      expect([...stops.rows.values()]).toEqual([{ runId: first.runId, runnerId: first.runnerId }]);
      secondWrite.reject(new Error("Temporary second Stop-ledger outage"));
      await vi.waitFor(() => expect(onError).toHaveBeenCalled());
      expect(test.acknowledged).toEqual([first]);

      test.service.sweep();
      await vi.waitFor(() => expect(test.acknowledged).toEqual([first, second]));
      expect(record).toHaveBeenCalledTimes(3);
      expect([...stops.rows.values()]).toEqual([
        { runId: first.runId, runnerId: first.runnerId },
        { runId: second.runId, runnerId: second.runnerId },
      ]);
      await test.service.shutdown();
    },
  );

  it("retries a forgotten phone Stop the ledger could not record, and only then acknowledges it", async () => {
    const stops = flakyStops(1);
    const test = harness({ onError: () => undefined, stops: stops.ledger() });
    await observePhone(test.service, context);
    const [held] = test.service.sessionsForRunner(phoneId);
    if (!held) throw new Error("The phone session was not opened.");
    test.service.forgetRunner(phoneId);

    test.service.handleHelperEvent(phoneId, {
      event: "session.stopped",
      params: { reason: "user", runId: context.runId, sessionId: held.sessionId },
    });
    await vi.waitFor(() => expect(stops.rows.size).toBe(0));
    expect(test.acknowledged).toEqual([]);
    // Held here already: the Run may not use the phone meanwhile.
    await expect(observePhone(test.service, context)).rejects.toMatchObject({
      code: "stopped-by-user",
    });

    test.service.sweep();
    await vi.waitFor(() =>
      expect(test.acknowledged).toEqual([
        { runId: context.runId, runnerId: phoneId, sessionId: held.sessionId },
      ]),
    );
    expect([...stops.rows.values()]).toEqual([{ runId: context.runId, runnerId: phoneId }]);
    await test.service.shutdown();
  });

  it("acknowledges a phone's Stop for a session it still holds once recorded, and again when re-sent", async () => {
    const stops = durableStops();
    const test = harness({ stops: stops.ledger() });
    await observePhone(test.service, context);
    const [held] = test.service.sessionsForRunner(phoneId);
    if (!held) throw new Error("The phone session was not opened.");
    const stopped = {
      event: "session.stopped",
      params: { reason: "user", runId: context.runId, sessionId: held.sessionId },
    } as const;

    test.service.handleHelperEvent(phoneId, stopped);
    await vi.waitFor(() => expect(test.acknowledged).toHaveLength(1));
    expect([...stops.rows.values()]).toEqual([{ runId: context.runId, runnerId: phoneId }]);

    // The acknowledgement was lost with its stream; the phone reports the Stop again.
    test.service.handleHelperEvent(phoneId, stopped);
    await vi.waitFor(() => expect(test.acknowledged).toHaveLength(2));
    expect(test.acknowledged[1]).toEqual({
      runId: context.runId,
      runnerId: phoneId,
      sessionId: held.sessionId,
    });
    await test.service.shutdown();
  });

  it("holds nothing for a forgotten phone session that ended on its own", async () => {
    const stops = durableStops();
    const test = harness({ stops: stops.ledger() });
    await observePhone(test.service, context);
    const [held] = test.service.sessionsForRunner(phoneId);
    if (!held) throw new Error("The phone session was not opened.");
    test.service.forgetRunner(phoneId);

    test.service.handleHelperEvent(phoneId, {
      event: "session.stopped",
      params: { reason: "app-quit", runId: context.runId, sessionId: held.sessionId },
    });

    await observePhone(test.service, context);
    expect(stops.rows.size).toBe(0);
    await test.service.shutdown();
  });

  it("ends a phone session when its access is taken back, in that Workspace only", async () => {
    const test = harness();
    await observePhone(test.service, context);

    test.service.closeForConnection(phoneId, { appKey: "com.apple.notes", kind: "app" });
    expect(test.service.sessionsForRunner(phoneId)).toHaveLength(1);
    test.service.closeForConnection(phoneId, { definitionId: "android-phone", kind: "display" });
    expect(test.service.sessionsForRunner(phoneId)).toEqual([]);
    await vi.waitFor(() => expect(test.sent.at(-1)).toMatchObject({ operation: "close" }));
    await test.service.shutdown();
  });

  it("judges a phone's batch by the phone's actions and counts what it performed", async () => {
    const test = harness();
    await observePhone(test.service, context);

    await expect(
      actOnPhone(test.service, {
        actions: [{ target: { index: 1 }, type: "click" }],
        observationId: "phone-obs-1",
      }),
    ).rejects.toMatchObject({
      code: "failed",
      message: expect.stringContaining("observe the phone again, and act on its observationId"),
    });
    await expect(
      actOnPhone(test.service, {
        actions: Array.from({ length: 9 }, () => ({ ms: 5_000, type: "wait" })),
        observationId: "phone-obs-1",
      }),
    ).rejects.toMatchObject({ code: "failed", message: expect.stringContaining("40000 ms") });
    expect(test.sent.map(({ operation }) => operation)).toEqual(["observe"]);

    const sent = await actOnPhone(test.service, {
      actions: [{ type: "wake" }, { target: { index: 1 }, type: "tap" }],
      observationId: "phone-obs-1",
    });
    await expect(sent.settle()).resolves.toMatchObject({
      error: null,
      kind: "display",
      performed: ["Waited 10 ms", "Waited 10 ms"],
    });
    expect(test.sent.at(-1)).toMatchObject({
      app: null,
      definitionId: "android-phone",
      operation: "act",
      params: {
        actions: [{ type: "wake" }, { count: 1, target: { index: 1 }, type: "tap" }],
        includeScreenshot: true,
        observationId: "phone-obs-1",
      },
    });
    expect(test.service.sessionsForRunner(phoneId)).toEqual([
      expect.objectContaining({ actionCount: 2, apps: [], display: true, runId: context.runId }),
    ]);
    await test.service.shutdown();
  });

  it("leaves the first phone hold unknown when its answer has the Mac's shape", async () => {
    const test = harness();
    test.outcomes.push({ kind: "ok", value: { observation: observation() } });

    await expect(observePhone(test.service, context)).rejects.toMatchObject({
      code: "outcome-unknown",
      message:
        "That phone answered with an observation this Host cannot read. Update Opensteer Screen Control there over USB.",
    });
    await test.service.shutdown();
  });

  it.each(["idle", "runner", "shutdown"] as const)(
    "ends display demand once on %s teardown",
    async (cause) => {
      const test = harness();
      await observePhone(test.service, context);
      const session = test.service.sessionsForRunner(phoneId)[0]!;
      if (cause === "idle") {
        test.now += 181_000;
        test.service.sweepIdle();
      }
      if (cause === "runner") test.service.forgetRunner(phoneId);
      await test.service.shutdown();
      expect(test.onSessionEnded).toHaveBeenCalledExactlyOnceWith(session.sessionId);
    },
  );
  // Display failures: wrong session/effective owner; passive renewal; input DB reads;
  // renewal after a session ended; revocation not detected by periodic admission.
  it("refuses display admission after effective ownership changes", async () => {
    const test = harness({ owner: createId("user") });
    await observePhone(test.service, context);
    const session = test.service.sessionsForRunner(phoneId)[0]!;
    await expect(
      test.service.authorizeDisplay(session.sessionId, ownerUserId),
    ).rejects.toMatchObject({
      constructor: ComputerUseError,
      code: "unsupported",
      message: "Only this computer's owner can do that.",
    });
    await test.service.shutdown();
  });
  it.each(["session", "machine"] as const)(
    "refuses a viewer through the real service's %s owner gate",
    async (gate) => {
      const stranger = createId("user");
      const test = harness(gate === "machine" ? { owner: stranger } : {});
      await observePhone(test.service, context);
      const session = test.service.sessionsForRunner(phoneId)[0]!;
      const displayStream = vi.fn(() => null);
      const hub = new DisplayStreamHub({
        computerUse: test.service,
        computerViews: {
          authorizeDisplay: async () => {
            throw new Error("No owner lease");
          },
          isDisplayLive: () => false,
          endDisplaySource: () => undefined,
        },
        computerApps: {
          displayStream,
          sendDisplay: vi.fn(async () => false),
        },
        nativeCaptures: { resolve: vi.fn(), capture: () => null, subscribe: () => () => undefined },
        authenticator: { issueDisplayDataTicket: vi.fn(), verifyDisplayDataTicket: vi.fn() },
      });
      try {
        await expect(
          hub.attachViewer(
            { kind: "task-session", sessionId: session.sessionId },
            gate === "session" ? stranger : ownerUserId,
            {} as WebSocket,
          ),
        ).rejects.toMatchObject({
          constructor: ComputerUseError,
          code: "unsupported",
          message: "Only this computer's owner can do that.",
          retryable: false,
        });
        expect(displayStream).not.toHaveBeenCalled();
      } finally {
        hub.close();
        await test.service.shutdown();
      }
    },
  );
  it("authorizes display ownership and live grants without renewing passive demand", async () => {
    let active = true;
    const test = harness({ runIsActive: async () => active });
    await observePhone(test.service, context);
    const session = test.service.sessionsForRunner(phoneId)[0]!;
    await expect(
      test.service.authorizeDisplay(session.sessionId, createId("user")),
    ).rejects.toMatchObject({
      constructor: ComputerUseError,
      code: "unsupported",
      message: "Only this computer's owner can do that.",
    });
    test.now += 120_000;
    await expect(test.service.authorizeDisplay(session.sessionId, ownerUserId)).resolves.toEqual({
      deviceId: phoneId,
      route: undefined,
    });
    test.now += 61_000;
    test.service.sweepIdle();
    expect(test.service.isDisplaySessionLive(session.sessionId, phoneId)).toBe(false);
    await observePhone(test.service, context);
    const next = test.service.sessionsForRunner(phoneId)[0]!;
    test.now += 120_000;
    expect(test.service.noteOwnerActivity(next.sessionId)).toBeUndefined();
    test.now += 61_000;
    test.service.sweepIdle();
    expect(test.service.isDisplaySessionLive(next.sessionId, phoneId)).toBe(true);
    active = false;
    await expect(test.service.authorizeDisplay(next.sessionId, ownerUserId)).rejects.toMatchObject({
      constructor: ComputerUseError,
      code: "failed",
      message: "This task's computer-use authority has ended.",
    });
    expect(() => test.service.noteOwnerActivity(next.sessionId)).toThrow(
      "That phone session has ended.",
    );
    expect(test.service.isDisplaySessionLive(next.sessionId, phoneId)).toBe(false);
    await test.service.shutdown();
  });

  it("renews owner input synchronously without consulting the grant store", async () => {
    const grant = vi.fn(async () => true);
    const test = harness({ runIsActive: grant });
    await observePhone(test.service, context);
    const session = test.service.sessionsForRunner(phoneId)[0]!;
    grant.mockClear();
    test.now += 120_000;
    expect(test.service.noteOwnerActivity(session.sessionId)).toBeUndefined();
    expect(grant).not.toHaveBeenCalled();
    test.now += 61_000;
    test.service.sweepIdle();
    expect(test.service.isDisplaySessionLive(session.sessionId, phoneId)).toBe(true);
    test.service.forgetRunner(phoneId);
    expect(() => test.service.noteOwnerActivity(session.sessionId)).toThrow(
      "That phone session has ended.",
    );
    await test.service.shutdown();
  });

  it("lists phones for the phone definition and Macs for the Mac's", async () => {
    const test = harness();
    test.machines.push(
      { name: "Alex's Mac", platform: "darwin", runnerId, status: macosApp() },
      {
        name: "Pixel 8",
        platform: "android",
        runnerId: phoneId,
        status: {
          definitionId: "android-phone",
          operations: [
            {
              detail: "Paused on the phone",
              operation: "observe",
              remedy: null,
              state: "unavailable",
            },
          ],
        },
      },
    );

    await expect(test.service.eligibleMachines(ownerUserId, "android-phone")).resolves.toEqual([
      {
        name: "Pixel 8",
        ready: false,
        runnerId: phoneId,
        deviceId: phoneId,
        definitionId: "android-phone",
        state: "unavailable",
      },
    ]);
    await expect(test.service.eligibleMachines(ownerUserId, "macos-app")).resolves.toEqual([
      { name: "Alex's Mac", ready: true, runnerId, deviceId: runnerId, state: "ready" },
    ]);
  });
});

// No batch may leave the Host until every saved field is sealed and all live fences still hold.
describe("saved login batch admission", () => {
  const receiver = {
    version: 1 as const,
    connectionId: "receiver-1",
    connectionGeneration: 1,
    publicKey: "B" + "A".repeat(86),
  };
  const loginRef = "lgn_" + "1".repeat(32);
  const savedActions = [
    { type: "type", text: { loginRef, field: "username" } },
    { type: "type", text: { loginRef, field: "password" } },
  ];
  function authority() {
    return {
      validateLease: vi.fn(() => true),
      seal: vi.fn<NonNullable<ComputerUseServiceOptions["passwords"]>["seal"]>(async (input) => ({
        type: "login.seal.result",
        status: "sealed",
        envelope: {
          binding: input.binding,
          senderPublicKey: receiver.publicKey,
          salt: "A".repeat(43),
          nonce: "A".repeat(16),
          ciphertext: "",
          tag: "A".repeat(22),
        },
      })),
    };
  }
  it.each(["validation", "sealing"])(
    "reports a Stop on the Mac during saved login %s",
    async (step) => {
      const passwords = authority();
      const test = harness({ passwords, loginReceiver: () => receiver });
      try {
        await observe(test.service, callable, context);
        const sessionId = test.service.sessionsForRunner(runnerId)[0]!.sessionId;
        const stop = () =>
          test.service.handleHelperEvent(runnerId, {
            event: "session.stopped",
            params: { sessionId, reason: "user" },
          });
        if (step === "validation") {
          passwords.validateLease.mockImplementationOnce(() => {
            stop();
            return true;
          });
        } else {
          const seal = passwords.seal.getMockImplementation()!;
          passwords.seal.mockImplementationOnce(async (input) => {
            stop();
            return seal(input);
          });
        }
        await expect(
          sendAct(test.service, callable, { snapshot: "obs-1", actions: savedActions }, context),
        ).rejects.toMatchObject({ code: "stopped-by-user" });
        expect(test.sent.map(({ operation }) => operation)).toEqual(["observe"]);
      } finally {
        await test.service.shutdown();
      }
    },
  );
  for (const kind of ["app", "display"] as const) {
    const firstAction =
      kind === "app"
        ? { type: "click", target: { index: 0 }, button: "left", count: 1 }
        : { type: "tap", target: { index: 0 }, count: 1 };
    const actions = [firstAction, ...savedActions];
    const batch =
      kind === "app"
        ? { window: "window-1", snapshot: "obs-1", actions }
        : { observationId: "obs-1", actions };
    const target: ComputerUseTarget =
      kind === "app"
        ? callable
        : { kind: "display", access: "read-write", definitionId: "android-phone" };
    it(`${kind}: refuses old hops before an early visible action`, async () => {
      const passwords = authority();
      const h = harness({ passwords });
      try {
        const lease = await h.service.prepare(callable, context);
        await expect(h.service.sendAct(lease, target, batch, false)).rejects.toMatchObject({
          code: "unsupported",
          message: expect.stringMatching(/update/i),
        });
        expect(h.sent).toEqual([]);
        expect(passwords.seal).not.toHaveBeenCalled();
      } finally {
        await h.service.shutdown();
      }
    });
    it(`${kind}: sends ciphertext with reserved act identity only after all fields seal`, async () => {
      const passwords = authority();
      const macRunner = createId("runner");
      const h = harness({ passwords, loginReceiver: () => receiver, loginVault: () => macRunner });
      try {
        const lease = await h.service.prepare(callable, context);
        const sent = await h.service.sendAct(lease, target, batch, false);
        const result = await sent.settle();
        // A Mac app types only a login its own Mac's vault released; a phone app only one
        // approved for an app, never a browser tab's.
        for (const [validated] of passwords.validateLease.mock.calls as unknown as [object][])
          expect(validated).toMatchObject(
            kind === "app" ? { vaultRunnerId: macRunner } : { approvedForApp: true },
          );
        expect(passwords.validateLease).toHaveBeenCalled();
        expect(result.performed).toEqual([
          "Waited 10 ms",
          "Typed saved username",
          "Typed saved password",
        ]);
        expect(passwords.seal).toHaveBeenCalledTimes(2);
        const frame = h.sent[0]!;
        expect(frame.params.loginContext).toEqual({ runId: context.runId, actId: frame.requestId });
        expect(frame.params.actions).toEqual([
          actions[0],
          expect.objectContaining({ text: { sealed: expect.any(Object) } }),
          expect.objectContaining({ text: { sealed: expect.any(Object) } }),
        ]);
        expect(JSON.stringify(frame)).not.toContain(loginRef);
        expect(passwords.seal.mock.calls[0]?.[0]).toMatchObject({
          deploymentId: deploymentId,
          binding: {
            runId: context.runId,
            sessionId: lease.sessionId,
            actId: frame.requestId,
            actionIndex: 1,
            field: "username",
          },
        });
      } finally {
        await h.service.shutdown();
      }
    });
    for (const failure of [
      "lease",
      "second-seal",
      "receiver-replaced",
      "run-ended",
      "lease-revoked",
      "aborted",
      "expired",
    ] as const) {
      it(`${kind}: ${failure} performs no actions`, async () => {
        const passwords = authority();
        let key = receiver;
        let active = true;
        const abort = new AbortController();
        const h = harness({ passwords, loginReceiver: () => key, runIsActive: async () => active });
        if (failure === "lease") passwords.validateLease.mockReturnValue(false);
        const seal = passwords.seal.getMockImplementation()!;
        passwords.seal.mockImplementation(async (input) => {
          if (failure === "second-seal" && input.binding.field === "password")
            return { type: "login.seal.result", status: "denied" };
          const result = await seal(input);
          if (failure === "receiver-replaced") key = { ...receiver, connectionGeneration: 2 };
          if (failure === "run-ended") active = false;
          if (failure === "lease-revoked") passwords.validateLease.mockReturnValue(false);
          if (failure === "aborted") abort.abort();
          if (failure === "expired") h.now += 60_000;
          return result;
        });
        try {
          const lease = await h.service.prepare(callable, context);
          await expect(
            h.service.sendAct(lease, target, batch, false, abort.signal),
          ).rejects.toBeInstanceOf(ComputerUseError);
          expect(h.sent.filter((frame) => frame.operation === "act")).toEqual([]);
        } finally {
          await h.service.shutdown();
        }
      });
    }
  }
});

it("keeps two screen Device holds and Stops independent from each other and Mac apps", async () => {
  const first = DeviceIdSchema.parse(createId("device"));
  const second = DeviceIdSchema.parse(createId("device"));
  const stops = durableStops();
  const host = harness({ stops: stops.ledger() });
  const phoneTarget = {
    kind: "display" as const,
    definitionId: "iphone-screen" as const,
    access: "read-write" as const,
  };
  const use = async (deviceId: typeof first, on = context) => {
    const lease = await host.service.prepare({ deviceId, deviceName: "iPhone", ownerUserId }, on);
    try {
      const sent = await host.service.sendObserve(lease, phoneTarget, false);
      await sent.settle();
      return sent.sessionId;
    } finally {
      host.service.release(lease);
    }
  };
  try {
    const firstSession = await use(first);
    await use(second);
    await observe(host.service, callable, context);
    host.service.handleHelperEvent(runnerId, {
      event: "session.stopped",
      params: { sessionId: firstSession, runId: context.runId, reason: "user" },
    });
    expect(stops.rows.size).toBe(0);
    expect(host.service.sessionsForRunner(first)).toHaveLength(1);
    const other = { ...context, runId: createId("run"), threadId: createId("thread") };
    await expect(use(first, other)).rejects.toMatchObject({ code: "busy" });
    await host.service.stop(firstSession, ownerUserId);
    await expect(use(first)).rejects.toThrow(/stopped/);
    await use(second);
    expect(host.service.sessionsForRunner(runnerId)).toHaveLength(1);
    expect([...stops.rows.values()]).toEqual([{ runId: context.runId, runnerId: first }]);
    host.service.forgetDevice(first);
    await expect(use(first)).rejects.toThrow(/stopped/);
    const restarted = harness({ stops: stops.ledger() });
    try {
      await expect(
        restarted.service.prepare({ deviceId: first, deviceName: "iPhone", ownerUserId }, context),
      ).rejects.toThrow(/stopped/);
    } finally {
      await restarted.service.shutdown();
    }
  } finally {
    await host.service.shutdown();
  }
});

it("validates a no-session Stop's captured driver and retires pending acknowledgements on Device removal", async () => {
  const deviceId = DeviceIdSchema.parse(createId("device"));
  const { RunnerAuxiliaryFrameFenceSchema } = await import("@opensteer/protocol");
  const route = {
    deviceId,
    runnerId,
    role: "screen" as const,
    generation: 4,
    relayed: true,
    auxiliaryFence: RunnerAuxiliaryFrameFenceSchema.parse({
      runnerId,
      module: "integrations",
      bootId: `rbt_${globalThis.crypto.randomUUID()}`,
      auxiliaryStreamId: `rax_${globalThis.crypto.randomUUID()}`,
      connectionGeneration: 1,
      connectionId: `rcn_${globalThis.crypto.randomUUID()}`,
      connectionLeaseId: `rls_${globalThis.crypto.randomUUID()}`,
    }),
  };
  let finish!: () => void;
  const waiting = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const record = vi.fn(async () => waiting);
  const host = harness({
    hub: {
      routeCurrent: (candidate) => candidate.generation === 4 && candidate.deviceId === deviceId,
    },
    stops: { initial: [], clear: async () => undefined, record },
  });
  const event = {
    event: "session.stopped" as const,
    params: {
      sessionId: mintComputerUseSessionId(),
      runId: context.runId,
      reason: "user" as const,
    },
  };
  try {
    host.service.handleHelperEvent(deviceId, event, { ...route, generation: 3 });
    expect(record).not.toHaveBeenCalled();
    host.service.handleHelperEvent(deviceId, event, route);
    expect(record).toHaveBeenCalledWith(context.runId, deviceId);
    host.service.forgetDevice(deviceId, true);
    finish();
    await withTimeout(waiting, 1_000, {
      timeoutError: () => new Error("The held Stop write never settled"),
    });
    await Promise.resolve();
    expect(host.acknowledged).toEqual([]);
  } finally {
    finish();
    await host.service.shutdown();
  }
});

it("lists only the matching display definition and excludes the iPhone data app", async () => {
  const host = harness();
  const operation = { operation: "observe", state: "ready" as const, detail: null, remedy: null };
  const screen = DeviceIdSchema.parse(createId("device"));
  host.machines.push(
    { name: "iPhone app", platform: "ios", runnerId: createId("runner"), status: null },
    {
      name: "Screen",
      platform: "ios",
      runnerId: screen,
      definitionId: "iphone-screen",
      status: { definitionId: "iphone-screen", operations: [operation] },
    },
    {
      name: "Android",
      platform: "android",
      runnerId: createId("runner"),
      status: { definitionId: "android-phone", operations: [operation] },
    },
  );
  try {
    expect(
      (await host.service.eligibleMachines(ownerUserId, "iphone-screen")).map(({ name }) => name),
    ).toEqual(["Screen"]);
    expect(
      (await host.service.eligibleMachines(ownerUserId, "android-phone")).map(({ name }) => name),
    ).toEqual(["Android"]);
  } finally {
    await host.service.shutdown();
  }
});

describe("iPhone agent readiness", () => {
  function iphone() {
    const deviceId = DeviceIdSchema.parse(createId("device"));
    const route = {
      deviceId,
      runnerId,
      role: "screen" as const,
      generation: 1,
      relayed: true,
      auxiliaryFence: RunnerAuxiliaryFrameFenceSchema.parse({
        runnerId,
        module: "integrations",
        bootId: `rbt_${crypto.randomUUID()}`,
        auxiliaryStreamId: `rax_${crypto.randomUUID()}`,
        connectionGeneration: 1,
        connectionId: `rcn_${crypto.randomUUID()}`,
        connectionLeaseId: `rls_${crypto.randomUUID()}`,
      }),
    };
    const status: RunnerIntegrationsDeviceStatus = {
      ...route.auxiliaryFence,
      module: "integrations",
      type: "runner.integrations.device-status",
      deviceId,
      driverGeneration: 1,
      definitionId: "iphone-screen",
      availability: { state: "ready", reason: null },
      operations: ["observe", "act", "close", "installed_apps"].map((operation) => ({
        operation,
        state: "ready",
        detail: null,
        remedy: null,
      })),
      actions: ["tap", "navigate", "launch", "wait"],
      navigationButtons: [{ id: "home", label: "Home" }],
      wake: false,
      lock: false,
      displayVersion: null,
      ownerViewVersion: null,
      inputVersion: null,
      powerVersion: null,
    };
    let current = status;
    const host = harness({
      hub: {
        captureRoute: async () => route,
        routeCurrent: () => true,
        deviceStatus: () => current,
      },
    });
    const callable = { deviceId, deviceName: "iPhone", ownerUserId };
    const target = {
      kind: "display",
      definitionId: "iphone-screen",
      access: "read-write",
    } as const;
    const dispatch = async (
      operation: (lease: ComputerUseLease) => Promise<ComputerUseDispatch>,
    ) => {
      const lease = await host.service.prepare(callable, context);
      try {
        return await (await operation(lease)).settle();
      } finally {
        host.service.release(lease);
      }
    };
    return {
      host,
      status,
      setStatus: (next: RunnerIntegrationsDeviceStatus) => {
        current = next;
      },
      act: (actions: unknown) =>
        dispatch((lease) =>
          host.service.sendAct(lease, target, { observationId: "phone-obs-1", actions }, false),
        ),
      unlock: () =>
        dispatch((lease) =>
          host.service.sendAct(
            lease,
            target,
            { observationId: null, actions: [{ type: "unlock" }] },
            false,
          ),
        ),
      observe: () => dispatch((lease) => host.service.sendObserve(lease, target, false)),
    };
  }

  it("asks for an update when an older Mac cannot read the unlock", async () => {
    const f = iphone();
    try {
      f.host.outcomes.push({
        kind: "error",
        code: "failed",
        message: "The phone action parameters are invalid.",
        retryable: false,
      });
      await expect(f.unlock()).rejects.toMatchObject({
        code: "unsupported",
        message: expect.stringContaining("update Opensteer on the Mac that drives it"),
      });
    } finally {
      await f.host.service.shutdown();
    }
  });

  it("taps, navigates and launches with production capabilities and no owner input stream", async () => {
    const f = iphone();
    try {
      const result = await f.act([
        { type: "tap", target: { x: 10, y: 20 } },
        { type: "navigate", to: "home" },
        { type: "launch", appId: "example.app" },
      ]);
      expect(result.error).toBeNull();
      expect(f.host.sent[0]?.params).toMatchObject({
        actions: [{ type: "tap" }, { type: "navigate" }, { type: "launch" }],
      });
      f.setStatus({
        ...f.status,
        inputVersion: 1,
        operations: f.status.operations.map((operation) => ({
          ...operation,
          state: operation.operation === "act" ? "unavailable" : "ready",
        })),
      });
      // An old input status cannot veto dispatch. The assigned driver validates the snapshot.
      expect((await f.act([{ type: "navigate", to: "home" }])).error).toBeNull();
      f.setStatus({ ...f.status, actions: ["wait"] });
      expect((await f.act([{ type: "tap", target: { x: 10, y: 20 } }])).error).toBeNull();
      expect(f.host.sent).toHaveLength(3);
    } finally {
      await f.host.service.shutdown();
    }
  });

  it("marks only the first iPhone observation as capable of taking a hold", async () => {
    const f = iphone();
    try {
      expect((await f.observe()).error).toBeNull();
      expect((await f.observe()).error).toBeNull();
      expect(f.host.sent.map(({ phoneHold }) => phoneHold)).toEqual([true, undefined]);
    } finally {
      await f.host.service.shutdown();
    }
  });

  it.each(["locked", "protected"] as const)(
    "observes again after %s without replacing the driver",
    async (kind) => {
      const f = iphone();
      f.setStatus({
        ...f.status,
        availability: { state: "unavailable", reason: { kind } },
        operations: f.status.operations.map((operation) => ({
          ...operation,
          state: "unavailable",
        })),
      });
      try {
        expect((await f.observe()).error).toBeNull();
        expect((await f.act([{ type: "navigate", to: "home" }])).error).toBeNull();
        expect(f.host.sent.map(({ operation }) => operation)).toEqual(["observe", "act"]);
      } finally {
        await f.host.service.shutdown();
      }
    },
  );

  it("fires onAuthorityRevoked on real detach but not on roam, and triggers stale-observe failover only for offline/device-offline with ignoreRunId", async () => {
    const { RunnerAuxiliaryFrameFenceSchema } = await import("@opensteer/protocol");
    const deviceId = DeviceIdSchema.parse(createId("device"));
    const route = {
      deviceId,
      runnerId,
      role: "screen" as const,
      generation: 1,
      relayed: true,
      auxiliaryFence: RunnerAuxiliaryFrameFenceSchema.parse({
        runnerId,
        module: "integrations",
        bootId: `rbt_${globalThis.crypto.randomUUID()}`,
        auxiliaryStreamId: `rax_${globalThis.crypto.randomUUID()}`,
        connectionGeneration: 1,
        connectionId: `rcn_${globalThis.crypto.randomUUID()}`,
        connectionLeaseId: `rls_${globalThis.crypto.randomUUID()}`,
      }),
    };
    const revoked: RunId[] = [];
    const failoverCalls: Array<{
      deviceId: string;
      options?: {
        readonly excludeRunnerId?: string | undefined;
        readonly ignoreRunId?: string | undefined;
        readonly waitForReadyMs?: number | undefined;
      };
    }> = [];
    const status: RunnerIntegrationsDeviceStatus = {
      ...route.auxiliaryFence,
      module: "integrations",
      type: "runner.integrations.device-status",
      deviceId,
      driverGeneration: 1,
      definitionId: "iphone-screen",
      availability: { state: "ready", reason: null },
      operations: ["observe", "act", "close", "installed_apps"].map((operation) => ({
        operation,
        state: "ready",
        detail: null,
        remedy: null,
      })),
      actions: ["tap", "navigate", "launch", "wait"],
      navigationButtons: [{ id: "home", label: "Home" }],
      wake: false,
      lock: false,
      displayVersion: null,
      ownerViewVersion: null,
      inputVersion: null,
      powerVersion: null,
    };
    const host = harness({
      onAuthorityRevoked: (authority) => revoked.push(authority.runId),
      hub: {
        captureRoute: async () => route,
        routeCurrent: () => true,
        deviceStatus: () => status,
        ensureScreenDriverReachable: async (id, options) => {
          failoverCalls.push({ deviceId: id, ...(options ? { options } : {}) });
          return false;
        },
      },
    });
    const callablePhone = { deviceId, deviceName: "iPhone", ownerUserId };
    const phoneTarget = {
      kind: "display",
      definitionId: "iphone-screen",
      access: "read-write",
    } as const;
    try {
      const lease = await host.service.prepare(callablePhone, context);
      try {
        await (await host.service.sendObserve(lease, phoneTarget, false)).settle();
      } finally {
        host.service.release(lease);
      }
      expect(host.service.sessionsForRunner(deviceId)).toHaveLength(1);

      // Roam (`authorityRevoked: false`): forgets session without firing onAuthorityRevoked.
      host.service.forgetDriver(route, false);
      expect(host.service.sessionsForRunner(deviceId)).toEqual([]);
      expect(revoked).toEqual([]);

      // Real detach (`authorityRevoked: true`, default): fires onAuthorityRevoked.
      const lease2 = await host.service.prepare(callablePhone, context);
      try {
        await (await host.service.sendObserve(lease2, phoneTarget, false)).settle();
      } finally {
        host.service.release(lease2);
      }
      host.service.forgetDriver(route, true);
      expect(host.service.sessionsForRunner(deviceId)).toEqual([]);
      expect(revoked).toEqual([context.runId]);

      // Broad `failed` on observe must NOT trigger exclude failover; `device-offline` MUST pass excludeRunnerId + ignoreRunId.
      failoverCalls.length = 0;
      const leaseFailed = await host.service.prepare(callablePhone, context);
      host.outcomes.push({
        kind: "error",
        code: "failed",
        message: "Unexpected app crash",
        retryable: true,
      });
      try {
        await expect(
          (await host.service.sendObserve(leaseFailed, phoneTarget, false)).settle(),
        ).rejects.toThrow(/Unexpected app crash/);
      } finally {
        host.service.release(leaseFailed);
      }
      expect(failoverCalls.filter((call) => call.options?.excludeRunnerId !== undefined)).toEqual(
        [],
      );

      const leaseOffline = await host.service.prepare(callablePhone, context);
      host.outcomes.push({
        kind: "error",
        code: "device-offline",
        message: "iPhone disconnected",
        retryable: true,
      });
      try {
        await expect(
          (await host.service.sendObserve(leaseOffline, phoneTarget, false)).settle(),
        ).rejects.toThrow(/disconnected/);
      } finally {
        host.service.release(leaseOffline);
      }
      expect(failoverCalls).toContainEqual({
        deviceId,
        options: { excludeRunnerId: runnerId, ignoreRunId: context.runId },
      });
    } finally {
      await host.service.shutdown();
    }
  });
});

describe("Physical Input Seat", () => {
  const keyBatch = { actions: [{ keys: "Escape", type: "key" as const }], snapshot: "obs-1" };
  /** A Windows or Linux computer whose driver drives the person's own pointer and keyboard. */
  function sharedDesktop() {
    return harness({ hub: { inputSeatRequired: () => true } });
  }

  it("takes one seat for the acting Run, scoped to the one app it acts in", async () => {
    const test = sharedDesktop();
    await observe(test.service, callable, context);
    // Seeing an app never takes the seat.
    expect(test.service.inputSeat(runnerId)).toBeNull();
    await act(test.service, callable, keyBatch, context);
    const seat = test.service.inputSeat(runnerId);
    expect(seat).toMatchObject({
      state: "held",
      holder: { runId: context.runId },
      consent: { scope: "app", appKey: computerAppIdentityKey(callable.app) },
    });
    expect(
      Date.parse(seat!.consent!.expiresAt) - Date.parse(seat!.consent!.grantedAt),
    ).toBeLessThanOrEqual(physicalInputSeatMaxLeaseMs);
    expect(test.service.holders(runnerId).get(computerUseInputSeatHolderKey)).toEqual({
      runId: context.runId,
    });

    // The same app keeps the same lease; another app takes a new one, never a wider one.
    await act(test.service, callable, keyBatch, context);
    expect(test.service.inputSeat(runnerId)?.leaseId).toBe(seat!.leaseId);
    await act(test.service, { ...callable, app: calendar }, keyBatch, context);
    const next = test.service.inputSeat(runnerId);
    expect(next?.leaseId).not.toBe(seat!.leaseId);
    expect(next?.consent).toMatchObject({
      scope: "app",
      appKey: computerAppIdentityKey(calendar),
    });
  });

  it("refuses another Run's act while the seat is held, before anything is sent", async () => {
    const test = sharedDesktop();
    await act(test.service, callable, keyBatch, context);
    const sentBefore = test.sent.length;
    const second = otherRun();
    await expect(
      act(test.service, { ...callable, app: calendar }, keyBatch, second),
    ).rejects.toMatchObject({
      code: "busy",
      message: expect.stringContaining("Nothing was performed."),
    });
    expect(test.sent.slice(sentBefore).filter(({ operation }) => operation === "act")).toEqual([]);
    // Seeing still works while another task holds the pointer.
    await observe(test.service, { ...callable, app: calendar }, second);
    expect(test.service.inputSeat(runnerId)?.holder?.runId).toBe(context.runId);
  });

  it("frees the seat when the holding session ends, and when its consent expires", async () => {
    const test = sharedDesktop();
    await act(test.service, callable, keyBatch, context);
    await test.service.releaseSession(context, runnerId);
    expect(test.service.inputSeat(runnerId)).toBeNull();
    expect(test.service.holders(runnerId).has(computerUseInputSeatHolderKey)).toBe(false);

    const second = otherRun();
    await act(test.service, { ...callable, app: calendar }, keyBatch, second);
    expect(test.service.inputSeat(runnerId)?.holder?.runId).toBe(second.runId);
    test.now += physicalInputSeatMaxLeaseMs + 1;
    expect(test.service.inputSeat(runnerId)).toBeNull();
  });

  const paint = {
    platform: "windows",
    kind: "desktop",
    appUserModelId: null,
    packageFamily: null,
    executableIdentity: "c:\\windows\\system32\\mspaint.exe",
    publisherIdentity: "CN=Microsoft Corporation, O=Microsoft Corporation, C=US",
    displayName: "Paint",
  } as const;
  const notepad = {
    ...paint,
    executableIdentity: "c:\\windows\\system32\\notepad.exe",
    displayName: "Notepad",
  } as const;
  const windowsApp = (app: AppCallable["app"]): AppCallable => ({ ...callable, app });

  it("names a Windows app whose key passes 255 characters by a bounded key every client reads", async () => {
    const { service } = harness();
    const tool = { ...paint, executableIdentity: `c:\\tools\\${"a".repeat(400)}\\tool.exe` };
    expect(computerAppIdentityKey(tool).length).toBeGreaterThan(255);
    await act(service, windowsApp(tool), keyBatch, context);
    const [session] = service.sessionsForRunner(runnerId);
    const wireKey = computerUseSessionAppKey(tool);
    expect(session).toMatchObject({ apps: [], desktopApps: [tool], actingAppKeys: [wireKey] });
    // What the Host sends is what a released client reads.
    expect(ComputerUseSessionSummarySchema.safeParse(session).success).toBe(true);
    // A task Watch names that app by the same key, and the Host finds it by it.
    expect(service.isDisplaySessionLive(session!.sessionId, runnerId, wireKey)).toBe(true);
    await expect(
      service.authorizeDisplay(session!.sessionId, ownerUserId, wireKey),
    ).resolves.toBeDefined();
    expect(
      service.isDisplaySessionLive(session!.sessionId, runnerId, computerAppIdentityKey(paint)),
    ).toBe(false);
  });

  it("moves one task's seat from app A to app B on Windows, and refuses a second task app B", async () => {
    const test = sharedDesktop();
    await act(test.service, windowsApp(paint), keyBatch, context);
    expect(test.service.inputSeat(runnerId)?.consent?.appKey).toBe(computerAppIdentityKey(paint));
    // App B in the same task: the seat moves, nothing deadlocks on the task's own lease.
    await act(test.service, windowsApp(notepad), keyBatch, context);
    expect(test.service.inputSeat(runnerId)).toMatchObject({
      holder: { runId: context.runId },
      consent: { appKey: computerAppIdentityKey(notepad) },
    });
    const sentBefore = test.sent.length;
    await expect(
      act(test.service, windowsApp(notepad), keyBatch, otherRun()),
    ).rejects.toMatchObject({ code: "busy" });
    expect(test.sent.slice(sentBefore).filter(({ operation }) => operation === "act")).toEqual([]);
  });

  it("undoes a seat take when the act is refused, and keeps one whose outcome is unknown", async () => {
    const test = sharedDesktop();
    test.outcomes.push({
      kind: "error",
      code: "busy",
      message: "Another task is using the pointer and keyboard. Nothing was performed.",
      retryable: true,
    });
    await expect(act(test.service, windowsApp(paint), keyBatch, context)).rejects.toMatchObject({
      code: "busy",
    });
    expect(test.service.inputSeat(runnerId)).toBeNull();

    // A refused move to app B leaves the seat on app A, as the driver still has it.
    await act(test.service, windowsApp(paint), keyBatch, context);
    const held = test.service.inputSeat(runnerId);
    test.outcomes.push({
      kind: "error",
      code: "unsupported",
      message: "Refused.",
      retryable: false,
    });
    await expect(act(test.service, windowsApp(notepad), keyBatch, context)).rejects.toBeDefined();
    expect(test.service.inputSeat(runnerId)).toEqual(held);

    // An act that may have happened keeps its take.
    test.outcomes.push({
      kind: "error",
      code: "outcome-unknown",
      message: "This may already have happened.",
      retryable: false,
    });
    await expect(act(test.service, windowsApp(notepad), keyBatch, context)).rejects.toBeDefined();
    expect(test.service.inputSeat(runnerId)?.consent?.appKey).toBe(computerAppIdentityKey(notepad));
  });

  it("undoes a seat take when the driver's answer refuses a stale observation, so another task can act", async () => {
    const test = sharedDesktop();
    // The driver answers a stale observation as a result naming it, with nothing performed.
    test.outcomes.push({
      kind: "ok",
      value: {
        error: { code: "stale-observation", message: "The window changed. Observe it again." },
        performed: [],
      },
    });
    await expect(act(test.service, windowsApp(paint), keyBatch, context)).rejects.toMatchObject({
      code: "stale-observation",
    });
    expect(test.service.inputSeat(runnerId)).toBeNull();
    const second = otherRun();
    await act(test.service, windowsApp(notepad), keyBatch, second);
    expect(test.service.inputSeat(runnerId)).toMatchObject({
      holder: { runId: second.runId },
      consent: { appKey: computerAppIdentityKey(notepad) },
    });

    // A batch that completed an action before failing reached the app: its take stays.
    await test.service.releaseSession(second, runnerId);
    test.outcomes.push({
      kind: "ok",
      value: {
        error: { code: "failed", message: "The second action failed." },
        performed: ["Waited 10 ms"],
      },
    });
    await expect(act(test.service, windowsApp(paint), keyBatch, context)).rejects.toMatchObject({
      code: "failed",
    });
    expect(test.service.inputSeat(runnerId)?.consent?.appKey).toBe(computerAppIdentityKey(paint));
  });

  it("adopts the driver's lease and expiry, and lets go of a seat the driver has since freed", async () => {
    let reported: PhysicalInputSeatLease | null = null;
    const test = harness({
      hub: { inputSeatRequired: () => true, reportedInputSeat: () => reported },
    });
    await act(test.service, windowsApp(paint), keyBatch, context);
    const sessionId = test.sent.at(-1)!.sessionId;
    const taken = test.service.inputSeat(runnerId)!;
    const driverLease = "00000000-0000-4000-8000-0000000000d1";
    const grantedAt = new Date(test.now + 5).toISOString();
    const expiresAt = new Date(test.now + 60_000).toISOString();
    reported = {
      leaseId: driverLease,
      graphicalSessionId: "windows:1",
      state: "held",
      holder: { sessionId, runId: context.runId },
      consent: { scope: "app", appKey: computerAppIdentityKey(paint), grantedAt, expiresAt },
      since: grantedAt,
    };
    expect(test.service.inputSeat(runnerId)).toMatchObject({
      leaseId: driverLease,
      consent: { expiresAt },
      holder: { sessionId },
    });
    expect(taken.leaseId).not.toBe(driverLease);
    // The driver's expiry is the seat's: past it, the seat is free here too.
    test.now += 60_001;
    expect(test.service.inputSeat(runnerId)).toBeNull();

    // A seat the driver reports free after this Host took it no longer blocks another task.
    await act(test.service, windowsApp(paint), keyBatch, context);
    reported = {
      leaseId: null,
      graphicalSessionId: "windows:1",
      state: "yielded",
      holder: null,
      consent: null,
      since: new Date(test.now + 1).toISOString(),
      reason: "person-input",
    };
    expect(test.service.inputSeat(runnerId)).toBeNull();
    // Another task takes it after that report, which says nothing about the new take.
    test.now += 10;
    await act(test.service, windowsApp(notepad), keyBatch, otherRun());
    expect(test.service.inputSeat(runnerId)?.consent?.appKey).toBe(computerAppIdentityKey(notepad));
  });

  it("keeps its own take over a driver report older than it", async () => {
    const test = harness({
      hub: {
        inputSeatRequired: () => true,
        reportedInputSeat: () => ({
          leaseId: null,
          graphicalSessionId: "windows:1",
          state: "free",
          holder: null,
          consent: null,
          since: new Date(0).toISOString(),
          reason: "released",
        }),
      },
    });
    await act(test.service, windowsApp(paint), keyBatch, context);
    expect(test.service.inputSeat(runnerId)?.holder?.runId).toBe(context.runId);
    await expect(
      act(test.service, windowsApp(notepad), keyBatch, otherRun()),
    ).rejects.toMatchObject({ code: "busy" });
  });

  it("releases a refused act's seat even after concurrent driver adoption and same-millisecond free", async () => {
    let reported: PhysicalInputSeatLease | null = null;
    let releaseAct!: () => void;
    const actInFlight = new Promise<void>((resolve) => {
      releaseAct = resolve;
    });
    const test = harness({
      hub: {
        inputSeatRequired: () => true,
        reportedInputSeat: () => reported,
      },
    });
    test.pending.push(actInFlight);
    test.outcomes.push({
      kind: "ok",
      value: {
        error: {
          code: "stale-observation",
          message: "The window changed since it was observed.",
        },
        performed: [],
      },
    });
    const pendingAct = act(test.service, windowsApp(paint), keyBatch, context);
    await vi.waitFor(() =>
      expect(test.sent.some((message) => message.operation === "act")).toBe(true),
    );
    const sessionId = test.sent.find((message) => message.operation === "act")!.sessionId;
    const sameMs = new Date(test.now).toISOString();
    // Concurrent status report adopts the driver's held lease before the act settles.
    reported = {
      leaseId: "00000000-0000-4000-8000-0000000000d9",
      graphicalSessionId: "windows:1",
      state: "held",
      holder: { sessionId, runId: context.runId },
      consent: {
        scope: "app",
        appKey: computerAppIdentityKey(paint),
        grantedAt: sameMs,
        expiresAt: new Date(test.now + 60_000).toISOString(),
      },
      since: sameMs,
    };
    expect(test.service.inputSeat(runnerId)?.leaseId).toBe("00000000-0000-4000-8000-0000000000d9");
    // Now the act refuses with stale-observation (nothing performed) and driver reports free in same ms.
    reported = {
      leaseId: null,
      graphicalSessionId: "windows:1",
      state: "free",
      holder: null,
      consent: null,
      since: sameMs,
      reason: "released",
    };
    releaseAct();
    await expect(pendingAct).rejects.toMatchObject({ code: "stale-observation" });
    expect(test.service.inputSeat(runnerId)).toBeNull();
    // A second task immediately acquires the seat instead of receiving busy.
    await act(test.service, windowsApp(notepad), keyBatch, otherRun());
    expect(test.service.inputSeat(runnerId)?.consent?.appKey).toBe(computerAppIdentityKey(notepad));
  });

  it("never takes a seat on a Mac, where apps are operated in the background", async () => {
    const test = harness();
    await act(test.service, callable, keyBatch, context);
    await act(test.service, { ...callable, app: calendar }, keyBatch, otherRun());
    expect(test.service.inputSeat(runnerId)).toBeNull();
    expect(test.service.holders(runnerId).has(computerUseInputSeatHolderKey)).toBe(false);
  });
});
