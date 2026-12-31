import {
  HarnessIdSchema,
  createId,
  harnessUsageLimitFailureCode,
  type EnvironmentId,
  type HarnessInstanceId,
} from "@opensteer/core";
import type { HarnessInstanceRecord } from "@opensteer/database";
import { HarnessInstanceCatalogSchema, type HarnessInstanceCatalog } from "@opensteer/protocol";
import { describe, expect, it, vi } from "vitest";
import {
  HarnessCatalogReconciliationOwner,
  RunnerStartupCatalogRetryScheduler,
  createStartupReadyCatalogStore,
  harnessCatalogAuthRetryMs,
  harnessCatalogMaxAgeMs,
  harnessCatalogRetryMs,
  inspectHarnessCatalogsAfterUsageLimit,
  reconcileHarnessCatalogs,
  recaptureInvalidatedHarnessCatalog,
  harnessInspectionDefinition,
  inspectAndRecordHarnessCatalogs,
  createHarnessCatalogConvergence,
  type HarnessCatalogConvergenceStore,
  type HarnessCatalogInspector,
} from "./harness-catalogs.js";
import { OpensteerError } from "@opensteer/core";
const harnessInstanceId = createId("harnessInstance");
const harnessEnvironmentId = createId("environment");
const harness: HarnessInstanceRecord = {
  config: {},
  driverKind: HarnessIdSchema.parse("codex"),
  enabled: true,
  environmentId: harnessEnvironmentId,
  id: harnessInstanceId,
  isDefault: true,
  name: "Codex",
  providedBy: null,
  removedAt: null,
  runtimeRevision: 1,
  sourceId: "openai",
  stateKind: "isolated",
};
function readyCatalog(): HarnessInstanceCatalog {
  return HarnessInstanceCatalogSchema.parse({
    continuationIdentity: {
      continuationKey: "runner:v1:gloDaTsWIkNBQ7kNDmrhYJ4LgXV9NgDqGfcuVjZ08-Y",
      driverKind: "codex",
    },
    driverKind: "codex",
    harnessInstanceId,
    models: [
      {
        displayName: "GPT-5.6 Sol",
        isDefault: true,
        modelId: "gpt-5.6-sol",
        options: [],
        providerId: "openai",
      },
    ],
    status: "ready",
    steering: false,
  });
}
function errorCatalog(): HarnessInstanceCatalog {
  return HarnessInstanceCatalogSchema.parse({
    detail: "The AI engine could not be inspected",
    driverKind: "codex",
    harnessInstanceId,
    models: [],
    status: "error",
  });
}
function convergence(options: {
  readonly capturedAt?: Date;
  readonly harnesses?: readonly HarnessInstanceRecord[];
  readonly stored?: HarnessInstanceCatalog | null;
}) {
  const recorded: HarnessInstanceCatalog[][] = [];
  const revisions: ReadonlyMap<HarnessInstanceId, number>[] = [];
  // Stored before the reconcile under test starts its clock, as a real observation is.
  const capturedAt = options.capturedAt ?? new Date();
  const inspectHarnesses = vi.fn<HarnessCatalogInspector["inspectHarnesses"]>(async () => [
    readyCatalog(),
  ]);
  const catalogs: HarnessCatalogConvergenceStore = {
    listHarnessCatalogs: async () =>
      options.stored
        ? [
            {
              capturedAt,
              catalog: options.stored,
              environmentId: harnessEnvironmentId,
              harnessInstanceId,
            },
          ]
        : [],
    listHarnessInstances: async () => options.harnesses ?? [harness],
    recordHarnessCatalogs: async ({ catalogs: captured, expectedRevisions }) => {
      recorded.push([...captured]);
      revisions.push(expectedRevisions);
      return captured;
    },
  };
  return {
    catalogs,
    inspectHarnesses,
    recorded,
    revisions,
  };
}
describe("harness catalog convergence", () => {
  it("observes only the subset the recorder actually persisted", async () => {
    const { catalogs, inspectHarnesses } = convergence({
      stored: null,
    });
    catalogs.recordHarnessCatalogs = async () => [];
    const onCommitted = vi.fn();
    await reconcileHarnessCatalogs({
      catalogs,
      connectedEnvironmentIds: [harnessEnvironmentId],
      runners: { inspectHarnesses, connectionGenerationFor: () => 1 },
      signal: AbortSignal.timeout(1_000),
      onCommitted,
    });
    expect(onCommitted).toHaveBeenCalledExactlyOnceWith(harnessEnvironmentId, []);
  });
  it("captures the catalog an attached work location never managed to report", async () => {
    const environmentId = harnessEnvironmentId;
    const { catalogs, inspectHarnesses, recorded, revisions } = convergence({
      stored: null,
    });
    await reconcileHarnessCatalogs({
      catalogs,
      connectedEnvironmentIds: [environmentId],
      runners: { inspectHarnesses, connectionGenerationFor: () => 1 },
      signal: AbortSignal.timeout(1_000),
    });
    expect(inspectHarnesses).toHaveBeenCalledTimes(1);
    expect(inspectHarnesses.mock.calls[0]?.[0]).toBe(environmentId);
    expect(recorded).toEqual([[readyCatalog()]]);
    expect(revisions).toEqual([new Map([[harnessInstanceId, harness.runtimeRevision]])]);
  });
  it("answers when the oldest ready catalog goes stale, so a deadline can refresh it", async () => {
    const now = Date.now();
    const { catalogs, inspectHarnesses } = convergence({
      capturedAt: new Date(now - 10 * 60_000),
      stored: readyCatalog(),
    });
    await expect(
      reconcileHarnessCatalogs({
        catalogs,
        connectedEnvironmentIds: [harnessEnvironmentId],
        now,
        runners: { inspectHarnesses, connectionGenerationFor: () => 1 },
        signal: AbortSignal.timeout(1_000),
      }),
    ).resolves.toMatchObject({ staleAt: new Date(now - 10 * 60_000 + harnessCatalogMaxAgeMs) });
    expect(inspectHarnesses).not.toHaveBeenCalled();
  });
  it("asks again thirty seconds after inspecting an error", async () => {
    const now = Date.now();
    const { catalogs, inspectHarnesses } = convergence({ stored: null });
    inspectHarnesses.mockResolvedValueOnce([errorCatalog()]);
    await expect(
      reconcileHarnessCatalogs({
        catalogs,
        connectedEnvironmentIds: [harnessEnvironmentId],
        now,
        runners: { inspectHarnesses, connectionGenerationFor: () => 1 },
        signal: AbortSignal.timeout(1_000),
      }),
    ).resolves.toMatchObject({ staleAt: new Date(now + harnessCatalogRetryMs) });
  });
  it("leaves convergence owed after an invalidation whose recapture fails", async () => {
    let stored: HarnessInstanceCatalog | null = {
      ...errorCatalog(),
      status: "authentication-required",
      subProviders: [],
      detail: "Sign in to use this engine",
    };
    const settled = convergence({ stored });
    // Sign-in required is settled: convergence alone would never ask again.
    await reconcileHarnessCatalogs({
      catalogs: settled.catalogs,
      connectedEnvironmentIds: [harnessEnvironmentId],
      runners: { inspectHarnesses: settled.inspectHarnesses, connectionGenerationFor: () => 1 },
      signal: AbortSignal.timeout(1_000),
    });
    expect(settled.inspectHarnesses).not.toHaveBeenCalled();
    const onFailed = vi.fn();
    await recaptureInvalidatedHarnessCatalog({
      catalogs: settled.catalogs,
      connectionGeneration: 1,
      environmentIds: [harnessEnvironmentId],
      harnessInstanceId,
      runners: {
        connectionGenerationFor: () => 1,
        inspectHarnesses: vi.fn(async () => {
          throw new Error("Runner did not answer");
        }),
      },
      signal: AbortSignal.timeout(1_000),
      store: {
        getHarnessInstance: async () => harness,
        discardHarnessCatalog: async () => {
          stored = null;
        },
      },
      onCaptured: vi.fn(),
      onFailed,
    });
    expect(onFailed).toHaveBeenCalledTimes(1);
    // What the woken convergence then finds: no stored catalog, so it asks.
    const after = convergence({ stored });
    await reconcileHarnessCatalogs({
      catalogs: after.catalogs,
      connectedEnvironmentIds: [harnessEnvironmentId],
      runners: { inspectHarnesses: after.inspectHarnesses, connectionGenerationFor: () => 1 },
      signal: AbortSignal.timeout(1_000),
    });
    expect(after.inspectHarnesses).toHaveBeenCalledTimes(1);
  });
  describe("the convergence owner after an invalidation", () => {
    function manual() {
      let now = Date.now();
      const timers = new Set<{ at: number; run: () => void }>();
      return {
        clock: {
          now: () => now,
          schedule(run: () => void, milliseconds: number) {
            const timer = { at: now + milliseconds, run };
            timers.add(timer);
            return () => timers.delete(timer);
          },
        },
        armed: () => [...timers].map((timer) => timer.at - now),
        advance(milliseconds: number) {
          now += milliseconds;
          for (const timer of [...timers].filter((t) => t.at <= now)) {
            timers.delete(timer);
            timer.run();
          }
        },
      };
    }
    const signIn = {
      ...errorCatalog(),
      status: "authentication-required" as const,
      subProviders: [],
      detail: "Sign in to use this engine",
    };
    it("uses the live retry deadline for stored and newly inspected failures, until invalidated", async () => {
      const time = manual();
      const stored = convergence({
        capturedAt: new Date(time.clock.now()),
        stored: errorCatalog(),
      });
      let retryAt = time.clock.now() + 60_000;
      const reset = vi.fn(() => {
        retryAt = time.clock.now() + harnessCatalogRetryMs;
      });
      stored.inspectHarnesses
        .mockImplementationOnce(async () => {
          retryAt = time.clock.now() + 120_000;
          return [errorCatalog()];
        })
        .mockResolvedValue([errorCatalog()]);
      const owner = createHarnessCatalogConvergence({
        catalogs: stored.catalogs,
        runners: {
          connectionGenerationFor: () => 1,
          harnessCatalogRetryAt: () => retryAt,
          resetHarnessCatalogBackoff: reset,
          inspectHarnesses: stored.inspectHarnesses,
        },
        captureTimeoutMs: 1_000,
        connectedEnvironmentIds: async () => [harnessEnvironmentId],
        onCommitted: vi.fn(),
        onError: vi.fn(),
        clock: time.clock,
      });
      try {
        owner.wake();
        await owner.settled();
        expect(time.armed()).toEqual([60_000]);
        time.advance(30_000);
        owner.wake();
        await owner.settled();
        expect(stored.inspectHarnesses).not.toHaveBeenCalled();
        time.advance(30_000);
        await owner.settled();
        time.advance(119_999);
        await owner.settled();
        expect(stored.inspectHarnesses).toHaveBeenCalledTimes(1);
        owner.owe(harness.id);
        await owner.settled();
        expect(reset).toHaveBeenCalledExactlyOnceWith(harnessEnvironmentId, harness.id);
        expect(stored.inspectHarnesses).toHaveBeenCalledTimes(2);
        expect(time.armed()).toEqual([harnessCatalogRetryMs]);
      } finally {
        await owner.close();
      }
    });
    it.each([
      ["signed out", signIn, 1],
      ["ready", readyCatalog(), 1],
      ["failing, once more", errorCatalog(), 2],
      ["failing without an answer, once more", null, 2],
      ["failed after it was ready, once more", errorCatalog(), 1],
      ["awaited by a message", signIn, 3],
      ["still preparing", { ...signIn, status: "preparing" as const }, 3],
    ])(
      "looks at an engine of a computer that sleeps when idle only when owed: %s",
      async (name, catalog, looks) => {
        const time = manual();
        const retained = name.startsWith("failed after");
        const stored = convergence({
          capturedAt: new Date(time.clock.now()),
          stored: retained || catalog === null ? readyCatalog() : catalog,
        });
        // As the registry counts them.
        let failures = retained ? 1 : 0;
        stored.inspectHarnesses.mockImplementation(async () => {
          if (catalog === null) throw new Error("The engine did not answer");
          failures = catalog.status === "error" ? failures + 1 : 0;
          return [catalog];
        });
        const owner = createHarnessCatalogConvergence({
          catalogs: stored.catalogs,
          runners: {
            connectionGenerationFor: () => 1,
            harnessFailedOnce: () => failures === 1,
            resetHarnessCatalogBackoff: () => (failures = 0),
            inspectHarnesses: stored.inspectHarnesses,
          },
          captureTimeoutMs: 1_000,
          connectedEnvironmentIds: async () => [harnessEnvironmentId],
          sleepsWhenIdle: () => true,
          awaited: () => new Set(name.startsWith("awaited") ? [harnessInstanceId] : []),
          onCommitted: vi.fn(),
          onError: vi.fn(),
          clock: time.clock,
        });
        try {
          if (!retained) owner.owe(harnessInstanceId);
          else owner.wake();
          await owner.settled();
          for (const minutes of [10, 45, 45]) {
            time.advance(minutes * 60_000);
            await owner.settled();
            // Another computer's clock runs the same pass.
            owner.wake();
            await owner.settled();
          }
          if (looks < 3) expect(stored.inspectHarnesses).toHaveBeenCalledTimes(looks);
          else expect(stored.inspectHarnesses.mock.calls.length).toBeGreaterThanOrEqual(looks);
        } finally {
          await owner.close();
        }
      },
    );
    it("re-arms a long deadline when a manual refresh starts a new failure sequence", async () => {
      const time = manual();
      const stored = convergence({
        capturedAt: new Date(time.clock.now()),
        stored: errorCatalog(),
      });
      const catalogs = createStartupReadyCatalogStore(stored.catalogs, {
        onTransientErrorSuppressed: vi.fn(),
      });
      let retryAt = time.clock.now() + harnessCatalogMaxAgeMs;
      const runners = {
        connectionGenerationFor: () => 1,
        harnessCatalogRetryAt: () => retryAt,
        inspectHarnesses: async () => {
          retryAt = time.clock.now() + harnessCatalogRetryMs;
          return [errorCatalog()];
        },
      };
      const owner = createHarnessCatalogConvergence({
        catalogs,
        runners,
        captureTimeoutMs: 1_000,
        connectedEnvironmentIds: async () => [harnessEnvironmentId],
        onCommitted: vi.fn(),
        onError: vi.fn(),
        clock: time.clock,
      });
      try {
        owner.wake();
        await owner.settled();
        expect(time.armed()).toHaveLength(1);
        await inspectAndRecordHarnessCatalogs({
          catalogs,
          environmentId: harnessEnvironmentId,
          fresh: true,
          harnesses: [harnessInspectionDefinition(harness)],
          runners,
          signal: AbortSignal.timeout(1_000),
        });
        await owner.settled();
        expect(time.armed()).toEqual([harnessCatalogRetryMs]);
      } finally {
        await owner.close();
      }
    });
    it("keeps a refresh's short retry that fails while a pass is reading", async () => {
      const time = manual();
      const stored = convergence({});
      const listeners = new Set<
        (environmentId: EnvironmentId, catalog: HarnessInstanceCatalog) => void
      >();
      let record = {
        capturedAt: new Date(time.clock.now()),
        catalog: readyCatalog(),
        environmentId: harnessEnvironmentId,
        harnessInstanceId,
      };
      let refreshPending = true;
      const catalogs: HarnessCatalogConvergenceStore = {
        ...stored.catalogs,
        listHarnessCatalogs: async () => {
          const read = [record];
          if (refreshPending) {
            // A manual refresh fails right after this pass read the account as ready.
            refreshPending = false;
            record = { ...record, capturedAt: new Date(time.clock.now()), catalog: errorCatalog() };
            for (const listener of listeners) listener(harnessEnvironmentId, record.catalog);
          }
          return read;
        },
        onUnsettledCatalog: (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      };
      const owner = createHarnessCatalogConvergence({
        catalogs,
        runners: {
          connectionGenerationFor: () => 1,
          harnessCatalogRetryAt: () => time.clock.now() + harnessCatalogRetryMs,
          inspectHarnesses: stored.inspectHarnesses,
        },
        captureTimeoutMs: 1_000,
        connectedEnvironmentIds: async () => [harnessEnvironmentId],
        onCommitted: vi.fn(),
        onError: vi.fn(),
        clock: time.clock,
      });
      try {
        owner.wake();
        await owner.settled();
        expect(time.armed()).toEqual([harnessCatalogRetryMs]);
      } finally {
        await owner.close();
      }
    });
    it("owes a recapture when the invalidation fails before its discard", async () => {
      const time = manual();
      const stored = convergence({ stored: signIn });
      const owner = createHarnessCatalogConvergence({
        catalogs: stored.catalogs,
        runners: { inspectHarnesses: stored.inspectHarnesses, connectionGenerationFor: () => 1 },
        captureTimeoutMs: 1_000,
        connectedEnvironmentIds: async () => [harnessEnvironmentId],
        onCommitted: vi.fn(),
        onError: vi.fn(),
        clock: time.clock,
      });
      await recaptureInvalidatedHarnessCatalog({
        catalogs: stored.catalogs,
        connectionGeneration: 1,
        environmentIds: [harnessEnvironmentId],
        harnessInstanceId,
        runners: { inspectHarnesses: stored.inspectHarnesses, connectionGenerationFor: () => 1 },
        signal: AbortSignal.timeout(1_000),
        store: {
          getHarnessInstance: async () => {
            throw new Error("database connection lost");
          },
          discardHarnessCatalog: vi.fn(),
        },
        onCaptured: vi.fn(),
        onFailed: () => owner.owe(harnessInstanceId),
      });
      await owner.settled();
      // The stored answer still says sign-in required, but the invalidation is honoured.
      expect(stored.inspectHarnesses).toHaveBeenCalledTimes(1);
      await owner.close();
    });
    it("keeps a debt when the Runner leaves before answering: an empty answer is not a capture", async () => {
      const time = manual();
      const stored = convergence({ stored: signIn });
      // The registry answers an empty list once the environment's Runner has gone.
      stored.inspectHarnesses.mockResolvedValueOnce([]);
      const owner = createHarnessCatalogConvergence({
        catalogs: stored.catalogs,
        runners: { inspectHarnesses: stored.inspectHarnesses, connectionGenerationFor: () => 1 },
        captureTimeoutMs: 1_000,
        connectedEnvironmentIds: async () => [harnessEnvironmentId],
        onCommitted: vi.fn(),
        onError: vi.fn(),
        clock: time.clock,
      });
      owner.owe(harnessInstanceId);
      await owner.settled();
      expect(stored.recorded).toEqual([]);
      // The pass failed and backs off; the debt is still there for the retry.
      expect(time.armed()).toEqual([5_000]);
      time.advance(5_000);
      await owner.settled();
      expect(stored.inspectHarnesses).toHaveBeenCalledTimes(2);
      expect(stored.recorded).toHaveLength(1);
      await owner.close();
    });
    it("records a capture under the connection generation that answered", async () => {
      const stored = convergence({ stored: null });
      const record = vi.fn(stored.catalogs.recordHarnessCatalogs);
      await inspectAndRecordHarnessCatalogs({
        catalogs: { recordHarnessCatalogs: record },
        environmentId: harnessEnvironmentId,
        harnesses: [harnessInspectionDefinition(harness)],
        runners: { inspectHarnesses: stored.inspectHarnesses, connectionGenerationFor: () => 7 },
        signal: AbortSignal.timeout(1_000),
      });
      expect(record).toHaveBeenCalledWith(expect.objectContaining({ connectionGeneration: 7 }));
      // With no connection there is no authority to record anything.
      await expect(
        inspectAndRecordHarnessCatalogs({
          catalogs: { recordHarnessCatalogs: record },
          environmentId: harnessEnvironmentId,
          harnesses: [harnessInspectionDefinition(harness)],
          runners: {
            inspectHarnesses: stored.inspectHarnesses,
            connectionGenerationFor: () => undefined,
          },
          signal: AbortSignal.timeout(1_000),
        }),
      ).rejects.toThrow("not connected");
    });
    it("clears a committed profile's debt even when another Runner fails in the same pass", async () => {
      const time = manual();
      const otherEnvironment = createId("environment");
      const other: HarnessInstanceRecord = {
        ...harness,
        environmentId: otherEnvironment,
        id: createId("harnessInstance"),
      };
      const inspectHarnesses = vi.fn<HarnessCatalogInspector["inspectHarnesses"]>(
        async (environmentId) => {
          if (environmentId === otherEnvironment) throw new Error("Computer disconnected");
          return [readyCatalog()];
        },
      );
      // Both stored answers say sign-in required: only a debt makes a pass ask.
      const catalogs: HarnessCatalogConvergenceStore = {
        listHarnessCatalogs: async () =>
          [harness, other].map((record) => ({
            capturedAt: new Date(time.clock.now()),
            catalog: { ...signIn, harnessInstanceId: record.id },
            environmentId: record.environmentId,
            harnessInstanceId: record.id,
          })),
        listHarnessInstances: async () => [harness, other],
        recordHarnessCatalogs: async ({ catalogs: captured }) => captured,
      };
      const owner = createHarnessCatalogConvergence({
        catalogs,
        runners: { inspectHarnesses, connectionGenerationFor: () => 1 },
        captureTimeoutMs: 1_000,
        connectedEnvironmentIds: async () => [harnessEnvironmentId, otherEnvironment],
        onCommitted: vi.fn(),
        onError: vi.fn(),
        clock: time.clock,
      });
      // The failing Runner's debt first: its pass is still running when A's
      // debt arrives, so the rerun owes both and fails on B.
      owner.owe(other.id);
      owner.owe(harnessInstanceId);
      await owner.settled();
      expect(time.armed()).toHaveLength(1);
      time.advance(time.armed()[0]!);
      await owner.settled();
      const asked = inspectHarnesses.mock.calls.map(([environmentId]) => environmentId);
      // A's capture committed in the failing pass: the backoff retry asks only for B.
      expect(asked.filter((id) => id === harnessEnvironmentId)).toHaveLength(1);
      expect(asked.filter((id) => id === otherEnvironment)).toHaveLength(3);
      await owner.close();
    });
    it("keeps a newer invalidation owed when an older pass finishes after it", async () => {
      const time = manual();
      const stored = convergence({ stored: signIn });
      const recording = Promise.withResolvers<void>();
      const reached = Promise.withResolvers<void>();
      const record = stored.catalogs.recordHarnessCatalogs.bind(stored.catalogs);
      let held = true;
      stored.catalogs.recordHarnessCatalogs = async (input) => {
        if (held) {
          held = false;
          reached.resolve();
          await recording.promise;
        }
        return record(input);
      };
      const owner = createHarnessCatalogConvergence({
        catalogs: stored.catalogs,
        runners: { inspectHarnesses: stored.inspectHarnesses, connectionGenerationFor: () => 1 },
        captureTimeoutMs: 1_000,
        connectedEnvironmentIds: async () => [harnessEnvironmentId],
        onCommitted: vi.fn(),
        onError: vi.fn(),
        clock: time.clock,
      });
      owner.owe(harnessInstanceId);
      await reached.promise;
      // A second invalidation fails while the first pass is still recording.
      owner.owe(harnessInstanceId);
      recording.resolve();
      await owner.settled();
      // The older pass did not clear the newer debt: the profile is asked again.
      expect(stored.inspectHarnesses).toHaveBeenCalledTimes(2);
      await owner.close();
    });
    it("arms a deadline after a recapture that comes back unsettled", async () => {
      const time = manual();
      const stored = convergence({
        capturedAt: new Date(time.clock.now()),
        stored: { ...errorCatalog(), status: "preparing", detail: "Preparing Codex…" },
      });
      const owner = createHarnessCatalogConvergence({
        catalogs: stored.catalogs,
        runners: { inspectHarnesses: stored.inspectHarnesses, connectionGenerationFor: () => 1 },
        captureTimeoutMs: 1_000,
        connectedEnvironmentIds: async () => [harnessEnvironmentId],
        onCommitted: vi.fn(),
        onError: vi.fn(),
        clock: time.clock,
      });
      // What the invalidation's capture callback does with the preparing answer it recorded.
      owner.wake();
      await owner.settled();
      expect(time.armed()).toEqual([harnessCatalogRetryMs]);
      time.advance(harnessCatalogRetryMs);
      await owner.settled();
      expect(stored.inspectHarnesses).toHaveBeenCalledTimes(1);
      await owner.close();
    });
  });
  it("re-inspects a stored error once its retry time has passed, and not right after it was recorded", async () => {
    const now = Date.now();
    const fresh = convergence({ capturedAt: new Date(now - 1_000), stored: errorCatalog() });
    // The capture that recorded it just asked; asking again at once only rewrites it.
    await expect(
      reconcileHarnessCatalogs({
        catalogs: fresh.catalogs,
        connectedEnvironmentIds: [harnessEnvironmentId],
        now,
        runners: { inspectHarnesses: fresh.inspectHarnesses, connectionGenerationFor: () => 1 },
        signal: AbortSignal.timeout(1_000),
      }),
    ).resolves.toMatchObject({ staleAt: new Date(now - 1_000 + harnessCatalogRetryMs) });
    expect(fresh.inspectHarnesses).not.toHaveBeenCalled();
    const { catalogs, inspectHarnesses } = convergence({
      capturedAt: new Date(now - harnessCatalogRetryMs),
      stored: errorCatalog(),
    });
    await reconcileHarnessCatalogs({
      now,
      catalogs,
      connectedEnvironmentIds: [harnessEnvironmentId],
      runners: { inspectHarnesses, connectionGenerationFor: () => 1 },
      signal: AbortSignal.timeout(1_000),
    });
    expect(inspectHarnesses).toHaveBeenCalledTimes(1);
  });
  it("keeps sign-in required fresh within the auth retry interval and rechecks once elapsed", async () => {
    const now = Date.now();
    const fresh = convergence({
      capturedAt: new Date(now - 40_000),
      stored: {
        ...errorCatalog(),
        status: "authentication-required",
        subProviders: [],
        detail: "Sign in to use this engine",
      },
    });
    await expect(
      reconcileHarnessCatalogs({
        catalogs: fresh.catalogs,
        connectedEnvironmentIds: [harnessEnvironmentId],
        now,
        runners: { inspectHarnesses: fresh.inspectHarnesses, connectionGenerationFor: () => 1 },
        signal: AbortSignal.timeout(1_000),
      }),
    ).resolves.toMatchObject({ staleAt: new Date(now - 40_000 + harnessCatalogAuthRetryMs) });
    expect(fresh.inspectHarnesses).not.toHaveBeenCalled();

    const stale = convergence({
      capturedAt: new Date(now - harnessCatalogAuthRetryMs - 1_000),
      stored: {
        ...errorCatalog(),
        status: "authentication-required",
        subProviders: [],
        detail: "Sign in to use this engine",
      },
    });
    await reconcileHarnessCatalogs({
      catalogs: stale.catalogs,
      connectedEnvironmentIds: [harnessEnvironmentId],
      now,
      runners: { inspectHarnesses: stale.inspectHarnesses, connectionGenerationFor: () => 1 },
      signal: AbortSignal.timeout(1_000),
    });
    expect(stale.inspectHarnesses).toHaveBeenCalledTimes(1);
    expect(stale.recorded).toEqual([[readyCatalog()]]);
  });
  it("converges a preparing catalog to the Runner's completed result", async () => {
    const { catalogs, inspectHarnesses, recorded } = convergence({
      capturedAt: new Date(Date.now() - harnessCatalogRetryMs),
      stored: {
        ...errorCatalog(),
        status: "preparing",
        detail: "Preparing Codex…",
      },
    });
    await reconcileHarnessCatalogs({
      catalogs,
      connectedEnvironmentIds: [harnessEnvironmentId],
      runners: { inspectHarnesses, connectionGenerationFor: () => 1 },
      signal: AbortSignal.timeout(1_000),
    });
    expect(inspectHarnesses).toHaveBeenCalledTimes(1);
    expect(recorded).toEqual([[readyCatalog()]]);
  });
  it("does not re-inspect a fresh ready catalog", async () => {
    const { catalogs, inspectHarnesses } = convergence({
      stored: readyCatalog(),
    });
    await reconcileHarnessCatalogs({
      catalogs,
      connectedEnvironmentIds: [harnessEnvironmentId],
      runners: { inspectHarnesses, connectionGenerationFor: () => 1 },
      signal: AbortSignal.timeout(1_000),
    });
    expect(inspectHarnesses).not.toHaveBeenCalled();
  });
  it("ignores an AI engine that is turned off", async () => {
    const { catalogs, inspectHarnesses } = convergence({
      harnesses: [
        {
          ...harness,
          enabled: false,
        },
      ],
      stored: null,
    });
    await reconcileHarnessCatalogs({
      catalogs,
      connectedEnvironmentIds: [harnessEnvironmentId],
      runners: { inspectHarnesses, connectionGenerationFor: () => 1 },
      signal: AbortSignal.timeout(1_000),
    });
    expect(inspectHarnesses).not.toHaveBeenCalled();
  });
  it.each([harnessCatalogMaxAgeMs, harnessCatalogMaxAgeMs + 1, -1])(
    "refreshes ready catalogs whose capture age is %i milliseconds",
    async (age) => {
      const now = Date.now();
      const { catalogs, inspectHarnesses, recorded } = convergence({
        capturedAt: new Date(now - age),
        stored: readyCatalog(),
      });
      await reconcileHarnessCatalogs({
        catalogs,
        connectedEnvironmentIds: [harnessEnvironmentId],
        now,
        runners: { inspectHarnesses, connectionGenerationFor: () => 1 },
        signal: AbortSignal.timeout(1_000),
      });
      expect(inspectHarnesses).toHaveBeenCalledTimes(1);
      expect(recorded).toEqual([[readyCatalog()]]);
    },
  );
  it("keeps a catalog just inside its freshness window", async () => {
    const now = Date.now();
    const { catalogs, inspectHarnesses } = convergence({
      capturedAt: new Date(now - harnessCatalogMaxAgeMs + 1),
      stored: readyCatalog(),
    });
    await reconcileHarnessCatalogs({
      catalogs,
      connectedEnvironmentIds: [harnessEnvironmentId],
      now,
      runners: { inspectHarnesses, connectionGenerationFor: () => 1 },
      signal: AbortSignal.timeout(1_000),
    });
    expect(inspectHarnesses).not.toHaveBeenCalled();
  });
  it("refreshes other computers even if one inspection fails", async () => {
    const other = createId("environment");
    const { catalogs, inspectHarnesses } = convergence({
      harnesses: [
        harness,
        {
          ...harness,
          environmentId: other,
          id: createId("harnessInstance"),
        },
      ],
    });
    inspectHarnesses.mockImplementation(async (environmentId) => {
      if (environmentId === harnessEnvironmentId) throw new Error("Computer disconnected");
      return [];
    });
    await expect(
      reconcileHarnessCatalogs({
        catalogs,
        connectedEnvironmentIds: [harnessEnvironmentId, other],
        runners: { inspectHarnesses, connectionGenerationFor: () => 1 },
        signal: AbortSignal.timeout(1_000),
      }),
    ).rejects.toThrow("AI model catalog refresh failed");
    expect(inspectHarnesses).toHaveBeenCalledTimes(2);
  });
});
describe("mutation-owned harness catalog reconciliation", () => {
  it("retains A's inspection when adding B discards the in-flight desired set", async () => {
    const first = Promise.withResolvers<readonly HarnessInstanceCatalog[]>();
    const secondHarness = {
      ...harness,
      id: createId("harnessInstance"),
      name: "B",
    };
    let current = [harness];
    const stored = new Map<HarnessInstanceId, HarnessInstanceCatalog>();
    const reconcileHarnesses = vi.fn(
      async (
        _environmentId: EnvironmentId,
        _desired: readonly unknown[],
        _signal: AbortSignal,
        inspect?: readonly HarnessInstanceId[],
      ) => {
        if (reconcileHarnesses.mock.calls.length === 1) return await first.promise;
        return (inspect ?? []).map((id) => ({
          ...readyCatalog(),
          harnessInstanceId: id,
        }));
      },
    );
    const owner = new HarnessCatalogReconciliationOwner({
      catalogs: {
        listHarnessInstances: async () => current,
        recordHarnessCatalogs: async ({ catalogs }) => {
          for (const catalog of catalogs) stored.set(catalog.harnessInstanceId, catalog);
          return catalogs;
        },
      },
      onError: (environmentId, error) => {
        throw new Error(`${environmentId}: ${String(error)}`);
      },
      runners: {
        isAvailable: () => true,
        connectionGenerationFor: () => 1,
        reconcileHarnesses,
      },
    });
    try {
      owner.schedule(harnessEnvironmentId, [harness.id]);
      await vi.waitFor(() => expect(reconcileHarnesses).toHaveBeenCalledTimes(1));
      current = [harness, secondHarness];
      owner.schedule(harnessEnvironmentId, [secondHarness.id]);
      first.resolve([readyCatalog()]);
      await vi.waitFor(() => expect([...stored.keys()]).toEqual([harness.id, secondHarness.id]));
      expect(reconcileHarnesses.mock.calls[1]?.[1]).toHaveLength(2);
      expect(reconcileHarnesses.mock.calls[1]?.[3]).toEqual([harness.id, secondHarness.id]);
    } finally {
      first.resolve([]);
      await owner.close();
    }
  });
  it("coalesces changes behind an active pass and rereads the complete desired set", async () => {
    const first = Promise.withResolvers<readonly HarnessInstanceCatalog[]>();
    let current = [harness];
    const reconcileHarnesses = vi
      .fn()
      .mockImplementationOnce(async () => await first.promise)
      .mockImplementationOnce(async () => []);
    const recordHarnessCatalogs = vi.fn(
      async ({ catalogs }: { readonly catalogs: readonly HarnessInstanceCatalog[] }) => catalogs,
    );
    const owner = new HarnessCatalogReconciliationOwner({
      catalogs: {
        listHarnessInstances: async () => current,
        recordHarnessCatalogs,
      },
      onError: () => undefined,
      runners: {
        isAvailable: () => true,
        connectionGenerationFor: () => 1,
        reconcileHarnesses,
      },
    });
    owner.schedule(harnessEnvironmentId);
    await vi.waitFor(() => expect(reconcileHarnesses).toHaveBeenCalledTimes(1));
    current = [
      {
        ...harness,
        enabled: false,
      },
    ];
    owner.schedule(harnessEnvironmentId, []);
    owner.schedule(harnessEnvironmentId, [harness.id]);
    first.resolve([readyCatalog()]);
    await vi.waitFor(() => expect(reconcileHarnesses).toHaveBeenCalledTimes(2));
    expect(reconcileHarnesses.mock.calls.map(([, desired]) => desired)).toEqual([
      [
        expect.objectContaining({
          id: harnessInstanceId,
        }),
      ],
      [],
    ]);
    expect(recordHarnessCatalogs).toHaveBeenCalledTimes(1);
    expect(reconcileHarnesses.mock.calls[1]?.[3]).toBeUndefined();
    expect(recordHarnessCatalogs).toHaveBeenCalledWith({
      catalogs: [],
      inspectedAt: expect.any(Number),
      connectionGeneration: 1,
      environmentId: harnessEnvironmentId,
      expectedRevisions: new Map(),
    });
    await owner.close();
  });
  it("cancels an active pass when its Host closes", async () => {
    let operationSignal: AbortSignal | undefined;
    const reconcileHarnesses = vi.fn(
      async (
        _environmentId: EnvironmentId,
        _harnesses: readonly unknown[],
        signal: AbortSignal,
      ) => {
        operationSignal = signal;
        await new Promise<void>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          });
        });
        return [];
      },
    );
    const owner = new HarnessCatalogReconciliationOwner({
      catalogs: {
        listHarnessInstances: async () => [harness],
        recordHarnessCatalogs: async ({ catalogs }) => catalogs,
      },
      onError: () => undefined,
      runners: {
        isAvailable: () => true,
        connectionGenerationFor: () => 1,
        reconcileHarnesses,
      },
    });
    owner.schedule(harnessEnvironmentId);
    await vi.waitFor(() => expect(reconcileHarnesses).toHaveBeenCalledTimes(1));
    await owner.close();
    expect(operationSignal?.aborted).toBe(true);
  });
  it("does not dispatch after shutdown begins during the durable inventory read", async () => {
    const inventory = Promise.withResolvers<readonly HarnessInstanceRecord[]>();
    const listHarnessInstances = vi.fn(async () => await inventory.promise);
    const reconcileHarnesses = vi.fn(async () => []);
    const owner = new HarnessCatalogReconciliationOwner({
      catalogs: {
        listHarnessInstances,
        recordHarnessCatalogs: async ({ catalogs }) => catalogs,
      },
      onError: () => undefined,
      runners: {
        isAvailable: () => true,
        connectionGenerationFor: () => 1,
        reconcileHarnesses,
      },
    });
    owner.schedule(harnessEnvironmentId);
    await vi.waitFor(() => expect(listHarnessInstances).toHaveBeenCalledTimes(1));
    const closing = owner.close();
    inventory.resolve([harness]);
    await closing;
    expect(reconcileHarnesses).not.toHaveBeenCalled();
  });
  it("gates convergence on confirmed reconciliation and retries the complete desired set on error (H3)", async () => {
    const secondId = createId("harnessInstance");
    const secondHarness: HarnessInstanceRecord = { ...harness, id: secondId, isDefault: false };
    let attempts = 0;
    const reconcileHarnesses = vi.fn(
      async (
        _environmentId: EnvironmentId,
        desired: readonly { id: HarnessInstanceId }[],
        _signal: AbortSignal,
        inspect?: readonly HarnessInstanceId[],
      ) => {
        attempts += 1;
        const targets = inspect ?? desired.map((item) => item.id);
        return targets.map((id) =>
          attempts <= 2
            ? HarnessInstanceCatalogSchema.parse({
                detail: "Reconcile failed",
                driverKind: harness.driverKind,
                harnessInstanceId: id,
                models: [],
                status: "error" as const,
              })
            : { ...readyCatalog(), harnessInstanceId: id },
        );
      },
    );
    const owner = new HarnessCatalogReconciliationOwner({
      catalogs: {
        listHarnessInstances: async () => [harness, secondHarness],
        recordHarnessCatalogs: async ({ catalogs }) => catalogs,
      },
      onError: () => undefined,
      retryBaseMs: 5,
      retryMaxMs: 20,
      runners: {
        isAvailable: () => true,
        connectionGenerationFor: () => 1,
        reconcileHarnesses,
      },
    });
    const inspectHarnesses = vi.fn(async () => [readyCatalog()]);
    try {
      // First convergence pass: reconciliation fails on both probed profiles -> plain
      // inspectHarnesses MUST NOT run while reconciliation is unconfirmed.
      const firstPass = await reconcileHarnessCatalogs({
        catalogs: {
          listHarnessCatalogs: async () => [],
          listHarnessInstances: async () => [harness, secondHarness],
          recordHarnessCatalogs: async ({ catalogs }) => catalogs,
        },
        connectedEnvironmentIds: [harnessEnvironmentId],
        ensureReconciled: (envId) => owner.ensureReconciled(envId),
        runners: { connectionGenerationFor: () => 1, inspectHarnesses },
        signal: AbortSignal.timeout(1_000),
      });
      expect(inspectHarnesses).not.toHaveBeenCalled();
      expect(firstPass.staleAt).not.toBeNull();

      // Subsequent pass: reconciliation succeeds on full desired set -> remaining profile inspects.
      await reconcileHarnessCatalogs({
        catalogs: {
          listHarnessCatalogs: async () => [],
          listHarnessInstances: async () => [harness, secondHarness],
          recordHarnessCatalogs: async ({ catalogs }) => catalogs,
        },
        connectedEnvironmentIds: [harnessEnvironmentId],
        ensureReconciled: (envId) => owner.ensureReconciled(envId),
        runners: { connectionGenerationFor: () => 1, inspectHarnesses },
        signal: AbortSignal.timeout(1_000),
      });
      expect(reconcileHarnesses.mock.calls.at(-1)?.[1].map((item) => item.id)).toEqual([
        harness.id,
        secondId,
      ]);
      expect(inspectHarnesses).toHaveBeenCalledTimes(1);
    } finally {
      await owner.close();
    }
  });
  it("never replays a stale desired profile set when an admin adds a profile during startup sync (H4)", async () => {
    const addedId = createId("harnessInstance");
    const addedHarness: HarnessInstanceRecord = { ...harness, id: addedId, isDefault: false };
    let profiles: readonly HarnessInstanceRecord[] = [harness];
    const firstSyncEntered = Promise.withResolvers<void>();
    const releaseFirstSync = Promise.withResolvers<void>();
    const reconciledSets: HarnessInstanceId[][] = [];
    const owner = new HarnessCatalogReconciliationOwner({
      catalogs: {
        listHarnessInstances: async () => profiles,
        recordHarnessCatalogs: async ({ catalogs }) => catalogs,
      },
      onError: () => undefined,
      runners: {
        isAvailable: () => true,
        connectionGenerationFor: () => 1,
        reconcileHarnesses: async (_env, desired, _signal, inspect) => {
          reconciledSets.push(desired.map((item) => item.id));
          if (reconciledSets.length === 1) {
            firstSyncEntered.resolve();
            await releaseFirstSync.promise;
          }
          const targets = inspect ?? desired.map((item) => item.id);
          return targets.map((id) => ({ ...readyCatalog(), harnessInstanceId: id }));
        },
      },
    });
    try {
      const sync = owner.syncDefinitions(harnessEnvironmentId);
      await firstSyncEntered.promise;
      // Admin adds a second profile while startup fast sync is in flight.
      profiles = [harness, addedHarness];
      owner.schedule(harnessEnvironmentId, [addedId]);
      releaseFirstSync.resolve();
      await sync;
      const verified = await owner.ensureReconciled(harnessEnvironmentId);
      expect(verified.reconciled).toBe(true);
      expect(reconciledSets.at(-1)).toEqual([harness.id, addedId]);
    } finally {
      releaseFirstSync.resolve();
      await owner.close();
    }
  });
  it("preserves the model list without retrying while stopped and reconciles again on resume", async () => {
    let stopped = true;
    let attempts = 0;
    const inventory = vi.fn(async () => [harness]);
    const recorded: HarnessInstanceCatalog[] = [];
    const owner = new HarnessCatalogReconciliationOwner({
      catalogs: {
        listHarnessInstances: inventory,
        recordHarnessCatalogs: async ({ catalogs }) => {
          recorded.push(...catalogs);
          return catalogs;
        },
      },
      onError: () => undefined,
      retryBaseMs: 5,
      retryMaxMs: 20,
      runners: {
        isAvailable: () => true,
        areAgentsStopped: () => stopped,
        connectionGenerationFor: () => (stopped ? 1 : 2),
        isReconciliationConfirmed: () => !stopped && attempts > 0,
        reconcileHarnesses: async () => {
          attempts++;
          if (stopped) throw new Error("Agents are stopped on this computer");
          return [readyCatalog()];
        },
      },
    });
    try {
      expect((await owner.ensureReconciled(harnessEnvironmentId)).reconciled).toBe(false);
      expect(inventory).not.toHaveBeenCalled();
      await owner.syncDefinitions(harnessEnvironmentId);
      expect(recorded).toEqual([]);
      expect(inventory).not.toHaveBeenCalled();
      expect(attempts).toBe(0);
      stopped = false;
      expect((await owner.ensureReconciled(harnessEnvironmentId)).reconciled).toBe(true);
      expect(attempts).toBe(1);
      expect(recorded.map((r) => r.status)).toEqual(["ready"]);
    } finally {
      await owner.close();
    }
  });

  it("retries empty-environment reconciliation with bounded backoff when explicit acknowledgement fails (H3)", async () => {
    let attempts = 0;
    let confirmed = false;
    const owner = new HarnessCatalogReconciliationOwner({
      catalogs: {
        listHarnessInstances: async () => [],
        recordHarnessCatalogs: async ({ catalogs }) => catalogs,
      },
      onError: () => undefined,
      retryBaseMs: 5,
      retryMaxMs: 20,
      runners: {
        isAvailable: () => true,
        isReconciliationConfirmed: () => confirmed,
        connectionGenerationFor: () => 1,
        reconcileHarnesses: async (_env, desired) => {
          expect(desired).toEqual([]);
          attempts += 1;
          if (attempts === 1) {
            confirmed = false;
            throw new Error("Runner failed to reconcile AI engine profiles");
          }
          confirmed = true;
          return [];
        },
      },
    });
    try {
      const first = await owner.ensureReconciled(harnessEnvironmentId);
      expect(first.reconciled).toBe(false);
      await vi.waitFor(() => expect(attempts).toBeGreaterThanOrEqual(2));
      const second = await owner.ensureReconciled(harnessEnvironmentId);
      expect(second.reconciled).toBe(true);
    } finally {
      await owner.close();
    }
  });
  it("enforces bounded reconciliation deadlines so hanging reconciliations never stall startup or convergence (H3)", async () => {
    const observedSignals: AbortSignal[] = [];
    const owner = new HarnessCatalogReconciliationOwner({
      catalogs: {
        listHarnessInstances: async () => [harness],
        recordHarnessCatalogs: async ({ catalogs }) => catalogs,
      },
      onError: () => undefined,
      reconcileTimeoutMs: 40,
      retryBaseMs: 500,
      retryMaxMs: 1_000,
      runners: {
        isAvailable: () => true,
        connectionGenerationFor: () => 1,
        reconcileHarnesses: async (_env, _desired, signal) => {
          observedSignals.push(signal);
          return await new Promise<readonly HarnessInstanceCatalog[]>((_resolve, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          });
        },
      },
    });
    try {
      await owner.syncDefinitions(harnessEnvironmentId, AbortSignal.timeout(150));
      expect(observedSignals.length).toBeGreaterThanOrEqual(1);
      await vi.waitFor(() => expect(observedSignals[0]?.aborted).toBe(true));

      await expect(
        reconcileHarnessCatalogs({
          catalogs: {
            listHarnessCatalogs: async () => [],
            listHarnessInstances: async () => [harness],
            recordHarnessCatalogs: async ({ catalogs }) => catalogs,
          },
          connectedEnvironmentIds: [harnessEnvironmentId],
          ensureReconciled: (envId, signal) => owner.ensureReconciled(envId, signal),
          runners: {
            connectionGenerationFor: () => 1,
            inspectHarnesses: vi.fn(async () => []),
          },
          signal: AbortSignal.timeout(30),
        }),
      ).rejects.toThrow();
    } finally {
      await owner.close();
    }
  });
  it("preserves all requested profile inspections across failed reconciliation retries and transient inventory read errors (H3)", async () => {
    const p2: HarnessInstanceRecord = {
      ...harness,
      id: createId("harnessInstance"),
      isDefault: false,
    };
    const p3: HarnessInstanceRecord = {
      ...harness,
      id: createId("harnessInstance"),
      isDefault: false,
    };
    let listCalls = 0;
    const inspectedBatches: (readonly HarnessInstanceId[] | undefined)[] = [];
    let confirmed = false;
    const owner = new HarnessCatalogReconciliationOwner({
      catalogs: {
        listHarnessInstances: async () => {
          listCalls += 1;
          // Simulate a transient DB read error on the first retry attempt after reconcile failure.
          if (listCalls === 2) throw new Error("transient inventory read failure");
          return [harness, p2, p3];
        },
        recordHarnessCatalogs: async ({ catalogs }) => catalogs,
      },
      onError: () => undefined,
      retryBaseMs: 5,
      retryMaxMs: 20,
      runners: {
        isAvailable: () => true,
        isReconciliationConfirmed: () => confirmed,
        connectionGenerationFor: () => 1,
        reconcileHarnesses: async (_env, desired, _signal, inspect) => {
          inspectedBatches.push(inspect);
          if (inspectedBatches.length === 1) {
            confirmed = false;
            throw new Error("initial reconcile failed");
          }
          confirmed = true;
          const targets = inspect ?? desired.map((item) => item.id);
          return targets.map((id) => ({ ...readyCatalog(), harnessInstanceId: id }));
        },
      },
    });
    try {
      owner.schedule(harnessEnvironmentId, [harness.id, p2.id, p3.id]);
      await vi.waitFor(() => expect(inspectedBatches).toHaveLength(2));
      // The retry after BOTH the reconcile error AND the transient inventory read failure
      // must still inspect all 3 requested profiles (never degrading to a 1-profile probe).
      expect(inspectedBatches[1]).toEqual([harness.id, p2.id, p3.id]);
      expect((await owner.ensureReconciled(harnessEnvironmentId)).reconciled).toBe(true);
    } finally {
      await owner.close();
    }
  });
  it("respects the catalog retry deadline when a legacy Runner returns only errors", async () => {
    vi.useFakeTimers();
    const reconcileHarnesses = vi.fn(async () => [errorCatalog()]);
    const owner = new HarnessCatalogReconciliationOwner({
      catalogs: convergence({}).catalogs,
      onError: vi.fn(),
      runners: {
        isAvailable: () => true,
        connectionGenerationFor: () => 1,
        harnessCatalogRetryAt: () => Date.now() + 60_000,
        reconcileHarnesses,
      },
    });
    try {
      expect((await owner.ensureReconciled(harnessEnvironmentId)).reconciled).toBe(false);
      await vi.advanceTimersByTimeAsync(59_999);
      expect(reconcileHarnesses).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(reconcileHarnesses).toHaveBeenCalledTimes(2);
    } finally {
      await owner.close();
      vi.useRealTimers();
    }
  });
  it("stops asking a computer that sleeps when idle once a few tries have failed", async () => {
    vi.useFakeTimers();
    const reconcileHarnesses = vi.fn(async () => {
      throw new Error("The computer did not answer");
    });
    const owner = new HarnessCatalogReconciliationOwner({
      catalogs: convergence({}).catalogs,
      onError: vi.fn(),
      runners: { isAvailable: () => true, connectionGenerationFor: () => 1, reconcileHarnesses },
      sleepsWhenIdle: () => true,
    });
    try {
      owner.schedule(harnessEnvironmentId);
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      expect(reconcileHarnesses).toHaveBeenCalledTimes(4);
      owner.schedule(harnessEnvironmentId);
      await vi.advanceTimersByTimeAsync(1);
      expect(reconcileHarnesses).toHaveBeenCalledTimes(5);
    } finally {
      await owner.close();
      vi.useRealTimers();
    }
  });
  it("computes convergence staleAt deadlines for verification-only captures (H3)", async () => {
    const now = Date.parse("2026-04-01T12:00:00.000Z");
    for (const status of ["ready", "preparing"] as const) {
      const capturedCatalog: HarnessInstanceCatalog =
        status === "ready"
          ? readyCatalog()
          : HarnessInstanceCatalogSchema.parse({
              detail: "Preparing Codex home",
              driverKind: harness.driverKind,
              harnessInstanceId: harness.id,
              models: [],
              status: "preparing",
            });
      const owner = new HarnessCatalogReconciliationOwner({
        catalogs: {
          listHarnessInstances: async () => [harness],
          recordHarnessCatalogs: async ({ catalogs }) => catalogs,
        },
        onError: () => undefined,
        runners: {
          isAvailable: () => true,
          isReconciliationConfirmed: () => true,
          connectionGenerationFor: () => 1,
          reconcileHarnesses: async () => [capturedCatalog],
        },
      });
      try {
        const convergenceResult = await reconcileHarnessCatalogs({
          catalogs: {
            listHarnessCatalogs: async () => [],
            listHarnessInstances: async () => [harness],
            recordHarnessCatalogs: async ({ catalogs }) => catalogs,
          },
          connectedEnvironmentIds: [harnessEnvironmentId],
          ensureReconciled: (envId, signal) => owner.ensureReconciled(envId, signal),
          now,
          runners: {
            connectionGenerationFor: () => 1,
            inspectHarnesses: vi.fn(async () => []),
          },
          signal: AbortSignal.timeout(1_000),
        });
        expect(convergenceResult.staleAt?.getTime()).toBe(
          now + (status === "ready" ? harnessCatalogMaxAgeMs : harnessCatalogRetryMs),
        );
      } finally {
        await owner.close();
      }
    }
  });
  it("routes legacy startup reconciliation through the owner so concurrent admin edits are never overwritten (H4)", async () => {
    const addedId = createId("harnessInstance");
    const addedHarness: HarnessInstanceRecord = { ...harness, id: addedId, isDefault: false };
    let profiles: readonly HarnessInstanceRecord[] = [harness];
    const adminStarted = Promise.withResolvers<void>();
    const releaseAdmin = Promise.withResolvers<void>();
    const reconciledSets: HarnessInstanceId[][] = [];
    const owner = new HarnessCatalogReconciliationOwner({
      catalogs: {
        listHarnessInstances: async () => profiles,
        recordHarnessCatalogs: async ({ catalogs }) => catalogs,
      },
      onError: () => undefined,
      runners: {
        isAvailable: () => true,
        connectionGenerationFor: () => 1,
        reconcileHarnesses: async (_env, desired) => {
          reconciledSets.push(desired.map((item) => item.id));
          if (reconciledSets.length === 1) {
            adminStarted.resolve();
            await releaseAdmin.promise;
          }
          return desired.map((item) => ({ ...readyCatalog(), harnessInstanceId: item.id }));
        },
      },
    });
    try {
      // Admin adds second profile while an earlier reconciliation is active; legacy startup
      // calling reconcileNow reads live Postgres desired definitions and never replays `[harness]`.
      owner.schedule(harnessEnvironmentId, "all");
      await adminStarted.promise;
      profiles = [harness, addedHarness];
      const legacyStartup = owner.reconcileNow(
        harnessEnvironmentId,
        "all",
        AbortSignal.timeout(2_000),
      );
      releaseAdmin.resolve();
      const captured = await legacyStartup;
      expect(reconciledSets.at(-1)).toEqual([harness.id, addedId]);
      expect(captured.map((item) => item.harnessInstanceId)).toEqual([harness.id, addedId]);
    } finally {
      releaseAdmin.resolve();
      await owner.close();
    }
  });
  it("deduplicates coalesced startup error observations and clears display retention on invalidation discard (M1)", async () => {
    const persistedWrites: HarnessInstanceCatalog[][] = [];
    const owed: HarnessInstanceId[] = [];
    const baseStore: HarnessCatalogConvergenceStore = {
      listHarnessCatalogs: async () => [],
      listHarnessInstances: async () => [harness],
      recordHarnessCatalogs: async ({ catalogs }) => {
        persistedWrites.push([...catalogs]);
        return catalogs;
      },
    };
    const store = createStartupReadyCatalogStore(baseStore, {
      onTransientErrorSuppressed: (id) => owed.push(id),
    });
    store.preserveReadyCatalog(harness.id, 1);

    const sharedError = HarnessInstanceCatalogSchema.parse({
      detail: "Transient startup error",
      driverKind: harness.driverKind,
      harnessInstanceId: harness.id,
      models: [],
      status: "error",
    });
    const recordInput = {
      inspectedAt: Date.now(),
      catalogs: [sharedError],
      connectionGeneration: 1,
      environmentId: harnessEnvironmentId,
      expectedRevisions: new Map([[harness.id, harness.runtimeRevision]]),
    };
    // Both startup SWR and coalesced dispatch record the SAME wire error object:
    // display retention survives and owes convergence once.
    expect(await store.recordHarnessCatalogs(recordInput)).toEqual([sharedError]);
    expect(await store.recordHarnessCatalogs(recordInput)).toEqual([sharedError]);
    expect(persistedWrites).toEqual([]);
    expect(owed).toEqual([harness.id]);

    // A distinct subsequent error observation (from fresh convergence retry) persists honestly.
    const distinctError = HarnessInstanceCatalogSchema.parse({
      detail: "Still failing on fresh retry",
      driverKind: harness.driverKind,
      harnessInstanceId: harness.id,
      models: [],
      status: "error",
    });
    await store.recordHarnessCatalogs({ ...recordInput, catalogs: [distinctError] });
    expect(persistedWrites).toEqual([[distinctError]]);

    // Re-preserve ready catalog, then trigger invalidation recapture returning error:
    // invalidation discards the saved catalog AND clears preservation so the error persists.
    store.preserveReadyCatalog(harness.id, 1);
    const invalidationError = HarnessInstanceCatalogSchema.parse({
      detail: "Broken after invalidation",
      driverKind: harness.driverKind,
      harnessInstanceId: harness.id,
      models: [],
      status: "error",
    });
    await recaptureInvalidatedHarnessCatalog({
      catalogs: store,
      connectionGeneration: 1,
      environmentIds: [harnessEnvironmentId],
      harnessInstanceId: harness.id,
      onCaptured: () => undefined,
      onFailed: () => undefined,
      runners: {
        connectionGenerationFor: () => 1,
        inspectHarnesses: async () => [invalidationError],
      },
      signal: AbortSignal.timeout(1_000),
      store: {
        discardHarnessCatalog: async () => undefined,
        getHarnessInstance: async () => harness,
      },
    });
    expect(persistedWrites).toEqual([[distinctError], [invalidationError]]);
  });
  it("merges failed retry inspections into concurrently queued dirty work when a wake overtakes a failed reconciliation (H3)", async () => {
    const pB: HarnessInstanceRecord = {
      ...harness,
      id: createId("harnessInstance"),
      isDefault: false,
    };
    const pC: HarnessInstanceRecord = {
      ...harness,
      id: createId("harnessInstance"),
      isDefault: false,
    };
    const firstEntered = Promise.withResolvers<void>();
    const failFirst = Promise.withResolvers<void>();
    const inspectedBatches: (readonly HarnessInstanceId[] | undefined)[] = [];
    let confirmed = false;
    const owner = new HarnessCatalogReconciliationOwner({
      catalogs: {
        listHarnessInstances: async () => [harness, pB, pC],
        recordHarnessCatalogs: async ({ catalogs }) => catalogs,
      },
      onError: () => undefined,
      retryBaseMs: 500,
      retryMaxMs: 1_000,
      runners: {
        isAvailable: () => true,
        isReconciliationConfirmed: () => confirmed,
        connectionGenerationFor: () => 1,
        reconcileHarnesses: async (_env, desired, _signal, inspect) => {
          inspectedBatches.push(inspect);
          if (inspectedBatches.length === 1) {
            firstEntered.resolve();
            await failFirst.promise;
            throw new Error("first reconciliation failed");
          }
          confirmed = true;
          const targets = inspect ?? desired.map((item) => item.id);
          return targets.map((id) => ({ ...readyCatalog(), harnessInstanceId: id }));
        },
      },
    });
    try {
      owner.schedule(harnessEnvironmentId, [harness.id, pB.id]);
      await firstEntered.promise;
      // Queue [C] while [A, B] is still running, then fail [A, B].
      owner.schedule(harnessEnvironmentId, [pC.id]);
      failFirst.resolve();
      await vi.waitFor(() => expect(inspectedBatches).toHaveLength(2));
      // The immediate follow-up drain must merge failed [A, B] into queued [C] -> [A, B, C].
      expect(inspectedBatches[1]).toEqual([harness.id, pB.id, pC.id]);
    } finally {
      failFirst.resolve();
      await owner.close();
    }
  });
  it("schedules recovery retry when ensureReconciled hits a transient inventory read error outside #drain (H3)", async () => {
    let failNextList = false;
    let reconcileCalls = 0;
    const owner = new HarnessCatalogReconciliationOwner({
      catalogs: {
        listHarnessInstances: async () => {
          if (failNextList) {
            failNextList = false;
            throw new Error("transient postgres read error");
          }
          return [harness];
        },
        recordHarnessCatalogs: async ({ catalogs }) => catalogs,
      },
      onError: () => undefined,
      retryBaseMs: 5,
      retryMaxMs: 20,
      runners: {
        isAvailable: () => true,
        isReconciliationConfirmed: () => true,
        connectionGenerationFor: () => 1,
        reconcileHarnesses: async () => {
          reconcileCalls += 1;
          return [readyCatalog()];
        },
      },
    });
    try {
      expect((await owner.ensureReconciled(harnessEnvironmentId)).reconciled).toBe(true);
      expect(reconcileCalls).toBe(1);
      failNextList = true;
      await expect(owner.ensureReconciled(harnessEnvironmentId)).rejects.toThrow(
        "transient postgres read error",
      );
      // Bounded retry must automatically run and re-confirm reconciliation once inventory recovers.
      await vi.waitFor(() => expect(reconcileCalls).toBeGreaterThanOrEqual(2));
      expect((await owner.ensureReconciled(harnessEnvironmentId)).reconciled).toBe(true);
    } finally {
      await owner.close();
    }
  });
  it("prevents superseded connection-generation invalidations from clearing newer startup retention or recapturing (M1)", async () => {
    const persistedWrites: HarnessInstanceCatalog[][] = [];
    const owed: HarnessInstanceId[] = [];
    const store = createStartupReadyCatalogStore(
      {
        listHarnessCatalogs: async () => [],
        listHarnessInstances: async () => [harness],
        recordHarnessCatalogs: async ({ catalogs }) => {
          persistedWrites.push([...catalogs]);
          return catalogs;
        },
      },
      { onTransientErrorSuppressed: (id) => owed.push(id) },
    );
    // Connection generation 2 is live and has a preserved ready display catalog.
    store.preserveReadyCatalog(harness.id, 2);
    const discardHarnessCatalog = vi.fn(async () => undefined);
    const inspectHarnesses = vi.fn(async () => [readyCatalog()]);

    // Delayed invalidation from superseded generation 1 must be ignored completely.
    await recaptureInvalidatedHarnessCatalog({
      catalogs: store,
      connectionGeneration: 1,
      environmentIds: [harnessEnvironmentId],
      harnessInstanceId: harness.id,
      onCaptured: vi.fn(),
      onFailed: vi.fn(),
      runners: {
        connectionGenerationFor: () => 2,
        inspectHarnesses,
      },
      signal: AbortSignal.timeout(1_000),
      store: {
        discardHarnessCatalog,
        getHarnessInstance: async () => harness,
      },
    });
    expect(discardHarnessCatalog).not.toHaveBeenCalled();
    expect(inspectHarnesses).not.toHaveBeenCalled();

    // Generation 2 retention must still be intact for its first transient error.
    const transientError = HarnessInstanceCatalogSchema.parse({
      detail: "Transient gen-2 startup error",
      driverKind: harness.driverKind,
      harnessInstanceId: harness.id,
      models: [],
      status: "error",
    });
    await store.recordHarnessCatalogs({
      inspectedAt: Date.now(),
      catalogs: [transientError],
      connectionGeneration: 2,
      environmentId: harnessEnvironmentId,
      expectedRevisions: new Map([[harness.id, harness.runtimeRevision]]),
    });
    expect(persistedWrites).toEqual([]);
    expect(owed).toEqual([harness.id]);
  });
  it("keeps per-caller inspection collectors isolated when a sibling caller times out (H3)", async () => {
    const reconcileEntered = Promise.withResolvers<void>();
    const releaseReconcile = Promise.withResolvers<void>();
    const owner = new HarnessCatalogReconciliationOwner({
      catalogs: {
        listHarnessInstances: async () => [harness],
        recordHarnessCatalogs: async ({ catalogs }) => catalogs,
      },
      onError: () => undefined,
      runners: {
        isAvailable: () => true,
        isReconciliationConfirmed: () => true,
        connectionGenerationFor: () => 1,
        reconcileHarnesses: async () => {
          reconcileEntered.resolve();
          await releaseReconcile.promise;
          return [readyCatalog()];
        },
      },
    });
    try {
      const caller1Abort = new AbortController();
      const caller1 = owner.reconcileNow(harnessEnvironmentId, "all", caller1Abort.signal);
      await reconcileEntered.promise;
      const caller2 = owner.ensureReconciled(harnessEnvironmentId, AbortSignal.timeout(2_000));
      // Caller 1 aborts/times out while Caller 2 is still awaiting the same in-flight reconciliation.
      caller1Abort.abort(new Error("caller1 timeout"));
      await expect(caller1).rejects.toThrow("caller1 timeout");

      releaseReconcile.resolve();
      const verified = await caller2;
      expect(verified.reconciled).toBe(true);
      expect(verified.inspectedIds.has(harness.id)).toBe(true);
      expect(verified.inspectedCatalogs).toEqual([readyCatalog()]);
    } finally {
      releaseReconcile.resolve();
      await owner.close();
    }
  });
  it("ignores delayed clearEnvironment calls from a superseded connection generation so replacement retries survive (H3)", async () => {
    let currentGeneration = 2;
    let attempts = 0;
    let confirmed = false;
    const owner = new HarnessCatalogReconciliationOwner({
      catalogs: {
        listHarnessInstances: async () => [],
        recordHarnessCatalogs: async ({ catalogs }) => catalogs,
      },
      onError: () => undefined,
      retryBaseMs: 15,
      retryMaxMs: 30,
      runners: {
        isAvailable: () => true,
        isReconciliationConfirmed: () => confirmed,
        connectionGenerationFor: () => currentGeneration,
        reconcileHarnesses: async () => {
          attempts += 1;
          if (attempts === 1) {
            confirmed = false;
            throw new Error("gen-2 initial empty reconcile failed");
          }
          confirmed = true;
          return [];
        },
      },
    });
    try {
      const first = await owner.ensureReconciled(harnessEnvironmentId);
      expect(first.reconciled).toBe(false);
      // Delayed generation-1 disconnect calls clearEnvironment(env, 1) while gen 2 is active.
      owner.clearEnvironment(harnessEnvironmentId, 1);
      // Generation 2's bounded retry timer must NOT be cancelled and must succeed.
      await vi.waitFor(() => expect(attempts).toBeGreaterThanOrEqual(2));
      expect((await owner.ensureReconciled(harnessEnvironmentId)).reconciled).toBe(true);
    } finally {
      currentGeneration = 0;
      await owner.close();
    }
  });
  it("retries initial startup inventory failures with generation-scoped backoff and fences delayed clears (H3)", async () => {
    const scheduler = new RunnerStartupCatalogRetryScheduler({ retryBaseMs: 5, retryMaxMs: 20 });
    try {
      let currentGeneration = 1;
      let gen1Runs = 0;
      let gen2Runs = 0;
      // Gen 1 initial inventory fails -> schedules retry -> succeeds.
      scheduler.schedule({
        attempt: 0,
        connectionGeneration: 1,
        isCurrent: () => currentGeneration === 1,
        onError: () => undefined,
        run: async () => {
          gen1Runs += 1;
        },
        runnerId: "runner-1",
      });
      await vi.waitFor(() => expect(gen1Runs).toBe(1));

      // Gen 2 fails initial inventory and schedules a retry; delayed Gen 1 clear must not cancel it.
      currentGeneration = 2;
      scheduler.schedule({
        attempt: 0,
        connectionGeneration: 2,
        isCurrent: () => currentGeneration === 2,
        onError: () => undefined,
        run: async () => {
          gen2Runs += 1;
        },
        runnerId: "runner-1",
      });
      scheduler.clear("runner-1", 1);
      await vi.waitFor(() => expect(gen2Runs).toBe(1));

      // Superseded Gen 2 retry must not run once Gen 3 clears it.
      let gen2LateRan = false;
      scheduler.schedule({
        attempt: 0,
        connectionGeneration: 2,
        isCurrent: () => currentGeneration === 2,
        onError: () => undefined,
        run: async () => {
          gen2LateRan = true;
        },
        runnerId: "runner-1",
      });
      currentGeneration = 3;
      scheduler.clear("runner-1", 3);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(gen2LateRan).toBe(false);
    } finally {
      scheduler.close();
    }
  });
  it("does not confirm a replacement connection via fast-path verification when reconnect races desired-set read (H3)", async () => {
    let currentGeneration = 1;
    let holdSecondRead = false;
    const secondReadEntered = Promise.withResolvers<void>();
    const releaseSecondRead = Promise.withResolvers<void>();
    const reconcileGenerations: number[] = [];
    const owner = new HarnessCatalogReconciliationOwner({
      catalogs: {
        listHarnessInstances: async () => {
          if (holdSecondRead) {
            holdSecondRead = false;
            secondReadEntered.resolve();
            await releaseSecondRead.promise;
          }
          return [harness];
        },
        recordHarnessCatalogs: async ({ catalogs }) => catalogs,
      },
      onError: () => undefined,
      runners: {
        isAvailable: () => true,
        isReconciliationConfirmed: () => true,
        connectionGenerationFor: () => currentGeneration,
        reconcileHarnesses: async () => {
          reconcileGenerations.push(currentGeneration);
          return [readyCatalog()];
        },
      },
    });
    try {
      // Confirm generation 1 first.
      expect((await owner.ensureReconciled(harnessEnvironmentId)).reconciled).toBe(true);
      expect(reconcileGenerations).toEqual([1]);

      // Start fast-path verification under generation 1; while reading desired profiles,
      // Runner reconnects on generation 2. Must NOT short-circuit confirm generation 2!
      holdSecondRead = true;
      const verifying = owner.ensureReconciled(harnessEnvironmentId);
      await secondReadEntered.promise;
      currentGeneration = 2;
      releaseSecondRead.resolve();
      const result = await verifying;
      expect(result.reconciled).toBe(true);
      expect(reconcileGenerations).toEqual([1, 2]);
    } finally {
      releaseSecondRead.resolve();
      await owner.close();
    }
  });
  it("does not let an older connection generation's non-error observation clear newer startup display retention (M1)", async () => {
    const persistedWrites: HarnessInstanceCatalog[][] = [];
    const owed: HarnessInstanceId[] = [];
    const store = createStartupReadyCatalogStore(
      {
        listHarnessCatalogs: async () => [],
        listHarnessInstances: async () => [harness],
        recordHarnessCatalogs: async ({ catalogs, connectionGeneration }) => {
          // Simulate Postgres refusing stale gen-1 write once gen-2 is live.
          if (connectionGeneration < 2) return [];
          persistedWrites.push([...catalogs]);
          return catalogs;
        },
      },
      { onTransientErrorSuppressed: (id) => owed.push(id) },
    );
    store.preserveReadyCatalog(harness.id, 2);

    // Delayed generation-1 non-error observation arrives after generation 2 preserved ready display.
    await store.recordHarnessCatalogs({
      inspectedAt: Date.now(),
      catalogs: [readyCatalog()],
      connectionGeneration: 1,
      environmentId: harnessEnvironmentId,
      expectedRevisions: new Map([[harness.id, harness.runtimeRevision]]),
    });

    // Generation 2's first transient error must STILL be suppressed and owe convergence!
    const gen2Error = HarnessInstanceCatalogSchema.parse({
      detail: "Transient gen-2 error",
      driverKind: harness.driverKind,
      harnessInstanceId: harness.id,
      models: [],
      status: "error",
    });
    await store.recordHarnessCatalogs({
      inspectedAt: Date.now(),
      catalogs: [gen2Error],
      connectionGeneration: 2,
      environmentId: harnessEnvironmentId,
      expectedRevisions: new Map([[harness.id, harness.runtimeRevision]]),
    });
    expect(persistedWrites).toEqual([]);
    expect(owed).toEqual([harness.id]);
  });
  it("fences lastReady retention by runtimeRevision and ignores rejected stale ready writes", async () => {
    let liveRevision = 2;
    const persistedWrites: {
      readonly catalogs: readonly HarnessInstanceCatalog[];
      readonly retained: boolean | undefined;
    }[] = [];
    const owed: HarnessInstanceId[] = [];
    const unsettled: HarnessInstanceCatalog[] = [];
    const store = createStartupReadyCatalogStore(
      {
        listHarnessCatalogs: async () => [],
        listHarnessInstances: async () => [{ ...harness, runtimeRevision: liveRevision }],
        recordHarnessCatalogs: async ({ catalogs, expectedRevisions, retention }) => {
          const accepted = catalogs.filter(
            (catalog) => expectedRevisions.get(catalog.harnessInstanceId) === liveRevision,
          );
          if (accepted.length > 0) {
            persistedWrites.push({
              catalogs: accepted,
              retained: retention?.get(harness.id)?.retained,
            });
          }
          return accepted;
        },
      },
      { onTransientErrorSuppressed: (id) => owed.push(id) },
    );
    store.onUnsettledCatalog?.((_envId, catalog) => unsettled.push(catalog));

    // Stale revision-1 ready write arrives after revision 2 is live -> rejected by store.
    const rejectedReady = await store.recordHarnessCatalogs({
      inspectedAt: Date.now(),
      catalogs: [readyCatalog()],
      connectionGeneration: 1,
      environmentId: harnessEnvironmentId,
      expectedRevisions: new Map([[harness.id, 1]]),
    });
    expect(rejectedReady).toEqual([]);

    // Revision-2 error MUST NOT resurrect the rejected revision-1 ready catalog!
    const rev2Error = HarnessInstanceCatalogSchema.parse({
      detail: "Endpoint unreachable",
      driverKind: harness.driverKind,
      harnessInstanceId: harness.id,
      models: [],
      status: "error",
    });
    await store.recordHarnessCatalogs({
      inspectedAt: Date.now(),
      catalogs: [rev2Error],
      connectionGeneration: 1,
      environmentId: harnessEnvironmentId,
      expectedRevisions: new Map([[harness.id, 2]]),
    });
    expect(persistedWrites).toEqual([{ catalogs: [rev2Error], retained: undefined }]);

    // Now revision 2 commits a real ready catalog, then hits one transient error ->
    // retains models with `retained: true`, does NOT owe immediate reinspection,
    // and notifies `onUnsettled` so convergence waits for the 30s retry window.
    await store.recordHarnessCatalogs({
      inspectedAt: Date.now(),
      catalogs: [readyCatalog()],
      connectionGeneration: 1,
      environmentId: harnessEnvironmentId,
      expectedRevisions: new Map([[harness.id, 2]]),
    });
    // Explicit refresh of a ready account preserves lastReady when clearRetained is false.
    store.clearPreservedReadyCatalog(harness.id, undefined, { clearRetained: false });
    const firstTransient = HarnessInstanceCatalogSchema.parse({
      detail: "Transient timeout",
      driverKind: harness.driverKind,
      harnessInstanceId: harness.id,
      models: [],
      status: "error",
    });
    const firstReturn = await store.recordHarnessCatalogs({
      inspectedAt: Date.now(),
      catalogs: [firstTransient],
      connectionGeneration: 1,
      environmentId: harnessEnvironmentId,
      expectedRevisions: new Map([[harness.id, 2]]),
    });
    expect(firstReturn).toEqual([firstTransient]);
    expect(persistedWrites.at(-1)).toMatchObject({
      catalogs: [{ status: "ready", detail: "Transient timeout" }],
      retained: true,
    });
    expect(owed).toEqual([]);
    expect(unsettled.at(-1)).toEqual(firstTransient);

    // Revision bump to 3: revision 3's error MUST NOT retain revision 2's models!
    liveRevision = 3;
    const rev3Error = HarnessInstanceCatalogSchema.parse({
      detail: "Bad new endpoint",
      driverKind: harness.driverKind,
      harnessInstanceId: harness.id,
      models: [],
      status: "error",
    });
    await store.recordHarnessCatalogs({
      inspectedAt: Date.now(),
      catalogs: [rev3Error],
      connectionGeneration: 1,
      environmentId: harnessEnvironmentId,
      expectedRevisions: new Map([[harness.id, 3]]),
    });
    expect(persistedWrites.at(-1)).toEqual({ catalogs: [rev3Error], retained: undefined });
  });
  it("fences invalidation stale-read retries to the originating connection generation so retries never migrate across reconnects (M1)", async () => {
    let currentGeneration = 1;
    const inspectGenerations: number[] = [];
    const recordedGenerations: number[] = [];
    const onCaptured = vi.fn();
    const onFailed = vi.fn();
    await recaptureInvalidatedHarnessCatalog({
      catalogs: {
        recordHarnessCatalogs: async ({ catalogs, connectionGeneration }) => {
          recordedGenerations.push(connectionGeneration);
          return catalogs;
        },
      },
      connectionGeneration: 1,
      environmentIds: [harnessEnvironmentId],
      harnessInstanceId: harness.id,
      onCaptured,
      onFailed,
      runners: {
        connectionGenerationFor: () => currentGeneration,
        inspectHarnesses: async () => {
          inspectGenerations.push(currentGeneration);
          // First attempt under generation 1 hits stale-read while Runner reconnects on generation 2.
          currentGeneration = 2;
          throw new OpensteerError({
            code: "conflict",
            message: "Harness catalog changed while it was being read",
            reason: "harness-catalog-stale-read",
            retryable: true,
          });
        },
      },
      signal: AbortSignal.timeout(1_000),
      store: {
        discardHarnessCatalog: async () => undefined,
        getHarnessInstance: async () => harness,
      },
    });
    expect(inspectGenerations).toEqual([1]);
    expect(recordedGenerations).toEqual([]);
    expect(onCaptured).not.toHaveBeenCalled();
    expect(onFailed).not.toHaveBeenCalled();
  });
  it("does not confirm a replacement connection via slow-path verification when reconnect races post-reconcile desired-set read (H3)", async () => {
    let currentGeneration = 1;
    let listCalls = 0;
    const postReadEntered = Promise.withResolvers<void>();
    const releasePostRead = Promise.withResolvers<void>();
    const owner = new HarnessCatalogReconciliationOwner({
      catalogs: {
        listHarnessInstances: async () => {
          listCalls += 1;
          // Calls 1 & 2 happen inside #drain (before & after reconcile).
          // Call 3 is the slow-path postDesired read in ensureReconciled.
          if (listCalls === 3) {
            postReadEntered.resolve();
            await releasePostRead.promise;
          }
          return [harness];
        },
        recordHarnessCatalogs: async ({ catalogs }) => catalogs,
      },
      onError: () => undefined,
      runners: {
        isAvailable: () => true,
        isReconciliationConfirmed: () => true,
        connectionGenerationFor: () => currentGeneration,
        reconcileHarnesses: async () => [readyCatalog()],
      },
    });
    try {
      const verifying = owner.ensureReconciled(harnessEnvironmentId);
      await postReadEntered.promise;
      // Runner reconnects on generation 2 while slow-path postDesired read is awaited.
      currentGeneration = 2;
      releasePostRead.resolve();
      const result = await verifying;
      expect(result.reconciled).toBe(false);
    } finally {
      releasePostRead.resolve();
      await owner.close();
    }
  });
  it("calls onFailed when Runner disconnects after returning an invalidation inspection before recording (M1)", async () => {
    let currentGeneration: number | undefined = 1;
    const onCaptured = vi.fn();
    const onFailed = vi.fn();
    const recordHarnessCatalogs = vi.fn(
      async ({ catalogs }: { readonly catalogs: readonly HarnessInstanceCatalog[] }) => catalogs,
    );
    await recaptureInvalidatedHarnessCatalog({
      catalogs: { recordHarnessCatalogs },
      connectionGeneration: 1,
      environmentIds: [harnessEnvironmentId],
      harnessInstanceId: harness.id,
      onCaptured,
      onFailed,
      runners: {
        connectionGenerationFor: () => currentGeneration,
        inspectHarnesses: async () => {
          // Runner disconnects right as its inspection answer returns, before recording.
          currentGeneration = undefined;
          return [readyCatalog()];
        },
      },
      signal: AbortSignal.timeout(1_000),
      store: {
        discardHarnessCatalog: async () => undefined,
        getHarnessInstance: async () => harness,
      },
    });
    expect(recordHarnessCatalogs).not.toHaveBeenCalled();
    expect(onCaptured).not.toHaveBeenCalled();
    expect(onFailed).toHaveBeenCalledTimes(1);
  });
});
describe("harness catalog re-inspection after a usage limit", () => {
  it("re-reads only the Run's account, even with another account of the same engine", async () => {
    const { catalogs, inspectHarnesses, recorded } = convergence({
      harnesses: [
        { ...harness, id: createId("harnessInstance") },
        { ...harness, isDefault: false },
      ],
      stored: readyCatalog(),
    });
    await inspectHarnessCatalogsAfterUsageLimit({
      catalogs,
      environmentId: harnessEnvironmentId,
      failureCode: harnessUsageLimitFailureCode,
      harnessInstanceId,
      runners: { inspectHarnesses, connectionGenerationFor: () => 1 },
      signal: AbortSignal.timeout(1_000),
    });
    expect(inspectHarnesses).toHaveBeenCalledTimes(1);
    expect(inspectHarnesses.mock.calls[0]?.[0]).toBe(harnessEnvironmentId);
    expect(inspectHarnesses.mock.calls[0]?.[1].map(({ id }) => id)).toEqual([harnessInstanceId]);
    expect(inspectHarnesses.mock.calls[0]?.[3]).toEqual({ fresh: true });
    expect(recorded).toEqual([[readyCatalog()]]);
  });
  it("skips a disabled account without falling back to a sibling", async () => {
    const { catalogs, inspectHarnesses } = convergence({
      harnesses: [
        { ...harness, enabled: false },
        { ...harness, id: createId("harnessInstance") },
      ],
    });
    await inspectHarnessCatalogsAfterUsageLimit({
      catalogs,
      environmentId: harnessEnvironmentId,
      failureCode: harnessUsageLimitFailureCode,
      harnessInstanceId,
      runners: { inspectHarnesses, connectionGenerationFor: () => 1 },
      signal: AbortSignal.timeout(1_000),
    });
    expect(inspectHarnesses).not.toHaveBeenCalled();
  });
  it("leaves every other failure alone", async () => {
    const { catalogs, inspectHarnesses } = convergence({
      stored: readyCatalog(),
    });
    for (const failureCode of ["codex_harness_error", undefined]) {
      await inspectHarnessCatalogsAfterUsageLimit({
        catalogs,
        environmentId: harnessEnvironmentId,
        failureCode,
        harnessInstanceId,
        runners: { inspectHarnesses, connectionGenerationFor: () => 1 },
        signal: AbortSignal.timeout(1_000),
      });
    }
    expect(inspectHarnesses).not.toHaveBeenCalled();
  });
});
