import type { Clock } from "@opensteer/shared/clock";
import { DeadlineDrain } from "@opensteer/shared/deadlineDrain";
import {
  HarnessIdSchema,
  OpensteerError,
  harnessCatalogEntry,
  harnessDriverLabel,
  harnessUsageLimitFailureCode,
  type EnvironmentId,
  type HarnessInstanceId,
} from "@opensteer/core";
import type { HarnessInstanceRecord, OpensteerStore } from "@opensteer/database";
import { type HarnessInstanceCatalog, type HostToRunnerMessage } from "@opensteer/protocol";

export type HarnessInspectionDefinitions = Extract<
  HostToRunnerMessage,
  { readonly type: "host.reconcile-harnesses" }
>["harnesses"];

/** The Runner connection a catalog answer comes from: its authority to write. */
interface HarnessCatalogSource {
  /** The current connection generation for the environment; undefined when none is connected. */
  connectionGenerationFor(environmentId: EnvironmentId): number | undefined;
  harnessCatalogRetryAt?(
    environmentId: EnvironmentId,
    catalog: HarnessInstanceCatalog,
  ): number | undefined;
}

/** A read of some profiles. Nothing it does can retire one. */
export interface HarnessCatalogInspector extends HarnessCatalogSource {
  resetHarnessCatalogBackoff?(environmentId: EnvironmentId, id: HarnessInstanceId): void;
  harnessFailedOnce?(environmentId: EnvironmentId, id: HarnessInstanceId): boolean;
  cachedHarnessCatalog?(
    environmentId: EnvironmentId,
    harness: HarnessInspectionDefinitions[number],
  ): HarnessInstanceCatalog | undefined;
  inspectHarnesses(
    environmentId: EnvironmentId,
    harnesses: HarnessInspectionDefinitions,
    signal: AbortSignal,
    options?: {
      readonly fresh?: boolean;
      readonly priority?: "interactive" | "background";
    },
  ): Promise<readonly HarnessInstanceCatalog[]>;
}

/** The environment's Runner went away before it answered: nothing was captured. */
function catalogUnavailable(): OpensteerError {
  return new OpensteerError({
    code: "conflict",
    message: "The computer is not connected, so its AI models could not be read.",
    retryable: true,
  });
}

/**
 * The destructive direction, kept a separate capability so that a caller
 * holding a partial list cannot reach it by passing a flag. Every reconciler
 * must hand over the environment's complete enabled set.
 */
interface HarnessCatalogReconciliationRunner extends HarnessCatalogSource {
  reconcileHarnesses(
    environmentId: EnvironmentId,
    harnesses: HarnessInspectionDefinitions,
    signal: AbortSignal,
    inspect?: readonly HarnessInstanceId[],
  ): Promise<readonly HarnessInstanceCatalog[]>;
  isAvailable(environmentId: EnvironmentId): boolean;
  areAgentsStopped?(environmentId: EnvironmentId): boolean;
  isReconciliationConfirmed?(
    environmentId: EnvironmentId,
    harnesses: HarnessInspectionDefinitions,
  ): boolean;
}

export interface HarnessCatalogRecorder {
  recordHarnessCatalogs(input: {
    /** Home time before the Runner read fences evidence against later provider refusals. */
    readonly inspectedAt: number;
    readonly catalogs: readonly HarnessInstanceCatalog[];
    readonly environmentId: EnvironmentId;
    readonly expectedRevisions: ReadonlyMap<HarnessInstanceId, number>;
    /** The Runner connection that supplied the answer; refused unless still current. */
    readonly connectionGeneration: number;
    readonly retention?: ReadonlyMap<
      HarnessInstanceId,
      { readonly lastReadyAt?: Date | null; readonly retained: boolean }
    >;
  }): Promise<readonly HarnessInstanceCatalog[]>;
  /**
   * Clears any startup-preserved ready display catalog once the durable row is
   * discarded. When `connectionGeneration` is provided, only clears retention
   * from that generation or older so a superseded connection cannot drop newer retention.
   * Pass `{ clearRetained: false }` during an explicit refresh of a ready account
   * so a single transient probe failure still retains the last-good models.
   */
  clearPreservedReadyCatalog?(
    harnessInstanceId: HarnessInstanceId,
    connectionGeneration?: number,
    options?: { readonly clearRetained?: boolean },
  ): void;
}

interface HarnessCatalogReader {
  listHarnessCatalogs(
    environmentIds: readonly EnvironmentId[],
    harnessInstanceIds?: readonly HarnessInstanceId[],
    options?: { readonly recorded?: boolean },
  ): Promise<
    readonly {
      readonly capturedAt: Date;
      readonly catalog: HarnessInstanceCatalog;
      readonly environmentId: EnvironmentId;
      readonly harnessInstanceId: HarnessInstanceId;
      readonly lastReadyAt?: Date | null | undefined;
      readonly retained?: boolean | undefined;
    }[]
  >;
}

export const harnessCatalogMaxAgeMs = 30 * 60 * 1_000;
/**
 * First retry for a failed inspection, retained catalog, or lost preparation
 * report. The Runner registry backs off repeated failures.
 */
export const harnessCatalogRetryMs = 30_000;
/**
 * Automatic recheck interval for `authentication-required`. External CLI
 * logins (e.g. `fx login`, `claude auth login`) happen outside Opensteer, so
 * sign-in-required is never treated as permanently settled.
 */
export const harnessCatalogAuthRetryMs = 2 * 60 * 1_000;
/** Minimum freshness floor for non-forced picker-open revalidation. */
export const harnessCatalogRevalidateFloorMs = 15_000;

export interface HarnessCatalogInventoryStore extends HarnessCatalogRecorder {
  listHarnessInstances(options?: {
    readonly environmentIds?: readonly EnvironmentId[];
    readonly limit?: number;
  }): Promise<readonly HarnessInstanceRecord[]>;
}

export interface HarnessCatalogConvergenceStore
  extends HarnessCatalogInventoryStore, HarnessCatalogReader {
  onUnsettledCatalog?(
    listener: (environmentId: EnvironmentId, catalog: HarnessInstanceCatalog) => void,
  ): () => void;
}

export function harnessInspectionDefinition(
  harness: HarnessInstanceRecord,
): HarnessInspectionDefinitions[number] {
  return {
    config: harness.config,
    driverKind: harness.driverKind,
    id: harness.id,
    name: harness.name,
    runtimeRevision: harness.runtimeRevision,
    sourceId: harness.sourceId,
    stateKind: harness.stateKind,
  };
}

/**
 * The only way a live inspection becomes durable state. Every path that asks a
 * Runner what its AI engines can do goes through here, so the stored catalog is
 * tied to the inspected profile revision and no path keeps a private copy.
 * Nothing inspects for the sake of capture: capture rides along with the
 * inspections the system already had reason to make.
 */
export async function inspectAndRecordHarnessCatalogs(options: {
  readonly catalogs: HarnessCatalogRecorder;
  readonly environmentId: EnvironmentId;
  readonly harnesses: HarnessInspectionDefinitions;
  readonly runners: HarnessCatalogInspector;
  readonly signal: AbortSignal;
  readonly fresh?: boolean;
  readonly inspectedAt?: number;
  readonly priority?: "interactive" | "background";
  /**
   * When set (e.g. invalidation recapture), fences the inspection and durable
   * write to this exact connection generation: if a newer connection has
   * already superseded it, returns `[]` without querying or recording there.
   */
  readonly expectedConnectionGeneration?: number;
}): Promise<readonly HarnessInstanceCatalog[]> {
  // Read before asking: a reply that a newer connection superseded is refused
  // at the write, never recorded under the newer connection's authority.
  const connectionGeneration = options.runners.connectionGenerationFor(options.environmentId);
  if (connectionGeneration === undefined) throw catalogUnavailable();
  if (
    options.expectedConnectionGeneration !== undefined &&
    connectionGeneration !== options.expectedConnectionGeneration
  ) {
    return [];
  }
  const inspectOptions =
    options.fresh !== undefined || options.priority !== undefined
      ? [
          {
            ...(options.fresh !== undefined ? { fresh: options.fresh } : {}),
            ...(options.priority !== undefined ? { priority: options.priority } : {}),
          },
        ]
      : [];
  const inspectedAt = options.inspectedAt ?? Date.now();
  const catalogs = await options.runners.inspectHarnesses(
    options.environmentId,
    options.harnesses,
    options.signal,
    ...inspectOptions,
  );
  // The registry answers an empty list once the Runner has gone: not a capture.
  if (catalogs.length < options.harnesses.length) throw catalogUnavailable();
  if (options.expectedConnectionGeneration !== undefined) {
    const postInspectGeneration = options.runners.connectionGenerationFor(options.environmentId);
    if (postInspectGeneration === undefined) throw catalogUnavailable();
    if (postInspectGeneration !== options.expectedConnectionGeneration) return [];
  }
  return options.catalogs.recordHarnessCatalogs({
    inspectedAt,
    catalogs,
    environmentId: options.environmentId,
    connectionGeneration,
    expectedRevisions: new Map(
      options.harnesses.map(({ id, runtimeRevision }) => [id, runtimeRevision]),
    ),
  });
}

/**
 * The owner that keeps every connected profile's catalog converged. It runs
 * after each Runner registration and invalidation, and at the earliest
 * deadline a pass reports. A profile a Runner invalidated is owed
 * a fresh capture, whatever its stored answer says, until a pass records one.
 */
export function createHarnessCatalogConvergence(options: {
  readonly connectedEnvironmentIds: () => Promise<readonly EnvironmentId[]>;
  readonly catalogs: HarnessCatalogConvergenceStore;
  readonly runners: HarnessCatalogInspector;
  readonly ensureReconciled?: (
    environmentId: EnvironmentId,
    signal?: AbortSignal,
  ) => Promise<HarnessReconciliationVerification>;
  readonly captureTimeoutMs: number;
  readonly onCommitted: (
    environmentId: EnvironmentId,
    catalogs: readonly HarnessInstanceCatalog[],
  ) => void;
  readonly onError: (error: unknown) => void;
  readonly clock?: Clock;
  readonly sleepsWhenIdle?: (environmentId: EnvironmentId) => boolean;
  readonly awaited?: () => ReadonlySet<HarnessInstanceId>;
}) {
  // Each owed profile carries the number of the invalidation that owes it, so a
  // pass clears only the debt it started with, never a newer one.
  const owed = new Map<HarnessInstanceId, number>();
  // Looks in a row that brought no answer, which only a computer that sleeps when idle counts.
  const missed = new Map<HarnessInstanceId, number>();
  let invalidations = 0;
  let scheduledAt: number | undefined;
  // A pass arms from what it read; a retry recorded after that read must run it again.
  let passing = false;
  const drain = new DeadlineDrain({
    ...(options.clock ? { clock: options.clock } : {}),
    onError: options.onError,
    drain: async () => {
      passing = true;
      try {
        return await pass();
      } finally {
        passing = false;
      }
    },
  });
  async function pass() {
    const started = new Map(owed);
    const reinspect = new Set(started.keys());
    const discharge = (id: HarnessInstanceId) => {
      if (started.has(id) && owed.get(id) === started.get(id)) owed.delete(id);
    };
    const connectedEnvironmentIds = await options.connectedEnvironmentIds();
    const { awaited, sleepsWhenIdle } = options;
    const convergence = await reconcileHarnessCatalogs({
      catalogs: options.catalogs,
      connectedEnvironmentIds,
      ...(sleepsWhenIdle && connectedEnvironmentIds.some(sleepsWhenIdle)
        ? { sleepsWhenIdle, awaited: awaited?.(), missed }
        : {}),
      ...(options.ensureReconciled ? { ensureReconciled: options.ensureReconciled } : {}),
      reinspect,
      runners: options.runners,
      signal: AbortSignal.timeout(options.captureTimeoutMs),
      ...(options.clock ? { now: options.clock.now() } : {}),
      onCommitted: options.onCommitted,
      // Discharged per profile as each capture commits, so one Runner's
      // failure in this pass leaves only its own profiles owed.
      onRecorded: (ids) => {
        for (const id of ids) {
          missed.delete(id);
          discharge(id);
        }
      },
      onMissed: (id) => {
        const misses = (missed.get(id) ?? 0) + 1;
        missed.set(id, misses);
        if (misses > 1) discharge(id);
      },
    });
    scheduledAt = convergence.staleAt?.getTime() ?? Infinity;
    return convergence.staleAt;
  }
  // A manual refresh or sign-in can shorten a retry while the old timer is armed.
  const unsubscribe = options.catalogs.onUnsettledCatalog?.((environmentId, catalog) => {
    missed.delete(catalog.harnessInstanceId);
    const now = options.clock?.now() ?? Date.now();
    const retryAt =
      options.runners.harnessCatalogRetryAt?.(environmentId, catalog) ??
      now + harnessCatalogRetryMs;
    if (passing || (scheduledAt !== undefined && retryAt < scheduledAt)) drain.wake();
  });
  return {
    wake: () => drain.wake(),
    /** A recapture after invalidation failed: the next pass asks for it regardless. */
    owe(harnessInstanceId: HarnessInstanceId) {
      owed.set(harnessInstanceId, ++invalidations);
      missed.delete(harnessInstanceId);
      drain.wake();
    },
    settled: () => drain.settled(),
    close: () => {
      unsubscribe?.();
      return drain.close();
    },
  };
}

/**
 * A Runner said a profile's catalog changed: drop the stored answer and ask
 * again. Every exit leaves convergence armed: a failure (before or after the
 * discard) owes the profile a fresh capture, and a captured answer wakes it so
 * an unsettled one is looked at again at its deadline.
 */
export async function recaptureInvalidatedHarnessCatalog(options: {
  readonly harnessInstanceId: HarnessInstanceId;
  readonly environmentIds: readonly EnvironmentId[];
  /** The invalidating connection; its discard is refused once a newer one exists. */
  readonly connectionGeneration: number;
  readonly store: {
    getHarnessInstance(id: HarnessInstanceId): Promise<HarnessInstanceRecord | null | undefined>;
    discardHarnessCatalog(
      environmentId: EnvironmentId,
      id: HarnessInstanceId,
      connectionGeneration: number,
    ): Promise<unknown>;
  };
  readonly catalogs: HarnessCatalogRecorder;
  readonly runners: HarnessCatalogInspector;
  readonly signal: AbortSignal;
  readonly onCaptured: (
    environmentId: EnvironmentId,
    catalogs: readonly HarnessInstanceCatalog[],
  ) => void;
  readonly onFailed: (error: unknown) => void;
}): Promise<void> {
  try {
    const harness = await options.store.getHarnessInstance(options.harnessInstanceId);
    if (
      !harness ||
      !harness.enabled ||
      harness.removedAt !== null ||
      !options.environmentIds.includes(harness.environmentId)
    )
      return;
    const currentGeneration = options.runners.connectionGenerationFor(harness.environmentId);
    if (currentGeneration !== undefined && currentGeneration !== options.connectionGeneration) {
      return;
    }
    options.catalogs.clearPreservedReadyCatalog?.(harness.id, options.connectionGeneration);
    await options.store.discardHarnessCatalog(
      harness.environmentId,
      harness.id,
      options.connectionGeneration,
    );
    const postDiscardGeneration = options.runners.connectionGenerationFor(harness.environmentId);
    if (
      postDiscardGeneration !== undefined &&
      postDiscardGeneration !== options.connectionGeneration
    ) {
      return;
    }
    const captured = await inspectAndRecordInvalidatedHarnessCatalog({
      catalogs: options.catalogs,
      environmentId: harness.environmentId,
      expectedConnectionGeneration: options.connectionGeneration,
      harnesses: [harnessInspectionDefinition(harness)],
      runners: options.runners,
      signal: options.signal,
    });
    if (captured.length > 0) {
      options.onCaptured(harness.environmentId, captured);
    }
  } catch (error) {
    options.onFailed(error);
  }
}

/** An invalidation may race the inspection it prompted; recapture only that stale read. */
export async function inspectAndRecordInvalidatedHarnessCatalog(options: {
  readonly catalogs: HarnessCatalogRecorder;
  readonly environmentId: EnvironmentId;
  readonly expectedConnectionGeneration?: number;
  readonly harnesses: HarnessInspectionDefinitions;
  readonly runners: HarnessCatalogInspector;
  readonly signal: AbortSignal;
}): Promise<readonly HarnessInstanceCatalog[]> {
  for (;;) {
    options.signal.throwIfAborted();
    if (options.expectedConnectionGeneration !== undefined) {
      const currentGeneration = options.runners.connectionGenerationFor(options.environmentId);
      if (
        currentGeneration !== undefined &&
        currentGeneration !== options.expectedConnectionGeneration
      ) {
        return [];
      }
    }
    try {
      return await inspectAndRecordHarnessCatalogs({ ...options, fresh: true });
    } catch (error) {
      if (
        !(error instanceof OpensteerError) ||
        error.code !== "conflict" ||
        error.reason !== "harness-catalog-stale-read" ||
        !error.retryable
      ) {
        throw error;
      }
    }
  }
}

export interface HarnessReconciliationVerification {
  readonly reconciled: boolean;
  readonly inspectedIds: ReadonlySet<HarnessInstanceId>;
  readonly inspectedCatalogs: readonly HarnessInstanceCatalog[];
}

interface PendingReconciliationRequest {
  inspect: "all" | Set<HarnessInstanceId>;
  verify: boolean;
}

interface ScheduledReconciliationRetry {
  inspect: "all" | Set<HarnessInstanceId>;
  readonly timer: ReturnType<typeof setTimeout>;
}

const defaultReconciliationRetryBaseMs = 1_000;
const defaultReconciliationRetryMaxMs = 30_000;
const defaultReconciliationTimeoutMs = 30_000;

function mergeReconciliationInspect(
  left: "all" | ReadonlySet<HarnessInstanceId> | readonly HarnessInstanceId[] | undefined,
  right: "all" | ReadonlySet<HarnessInstanceId> | readonly HarnessInstanceId[] | undefined,
): "all" | Set<HarnessInstanceId> {
  if (left === "all" || right === "all") return "all";
  return new Set([...(left ?? []), ...(right ?? [])]);
}

async function awaitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) throw signal.reason ?? new Error("Aborted");
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error("Aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/**
 * Centralizes startup display-catalog retention across every recording path
 * (startup SWR, first-turn dispatch, convergence, admin refresh, invalidation).
 *
 * Keeps a pre-restart `"ready"` display catalog in Postgres across the first
 * transient startup error observation (even when multiple coalesced callers
 * report that same wire error object) while returning the live error to callers
 * and immediately owing convergence a fresh retry. Any distinct subsequent error
 * observation, expiry, non-error observation, or explicit catalog discard drops
 * retention so genuine failures are persisted honestly.
 */
export function createStartupReadyCatalogStore<TStore extends HarnessCatalogConvergenceStore>(
  store: TStore,
  options: {
    readonly filter?: (
      environmentId: EnvironmentId,
      catalog: HarnessInstanceCatalog,
    ) => HarnessInstanceCatalog | undefined;
    readonly onTransientErrorSuppressed: (harnessInstanceId: HarnessInstanceId) => void;
    readonly now?: () => number;
    readonly ttlMs?: number;
  },
): HarnessCatalogConvergenceStore & {
  preserveReadyCatalog(harnessInstanceId: HarnessInstanceId, connectionGeneration: number): void;
  clearPreservedReadyCatalog(
    harnessInstanceId: HarnessInstanceId,
    connectionGeneration?: number,
    options?: { readonly clearRetained?: boolean },
  ): void;
} {
  const now = options.now ?? (() => Date.now());
  const ttlMs = options.ttlMs ?? 30_000;
  let onUnsettled:
    ((environmentId: EnvironmentId, catalog: HarnessInstanceCatalog) => void) | undefined;
  const preserved = new Map<
    HarnessInstanceId,
    {
      readonly connectionGeneration: number;
      readonly expiresAt: number;
      suppressedObservation?: HarnessInstanceCatalog;
    }
  >();
  const lastReady = new Map<
    HarnessInstanceId,
    {
      readonly catalog: Extract<HarnessInstanceCatalog, { status: "ready" }>;
      readonly capturedAt: Date;
      readonly connectionGeneration: number;
      readonly runtimeRevision: number | undefined;
      suppressedObservation?: HarnessInstanceCatalog;
    }
  >();
  return {
    onUnsettledCatalog(listener) {
      onUnsettled = listener;
      return () => {
        if (onUnsettled === listener) onUnsettled = undefined;
      };
    },
    preserveReadyCatalog(harnessInstanceId: HarnessInstanceId, connectionGeneration: number): void {
      preserved.set(harnessInstanceId, {
        connectionGeneration,
        expiresAt: now() + ttlMs,
      });
    },
    clearPreservedReadyCatalog(
      harnessInstanceId: HarnessInstanceId,
      connectionGeneration?: number,
      clearOptions?: { readonly clearRetained?: boolean },
    ): void {
      const clearRetained = clearOptions?.clearRetained !== false;
      if (connectionGeneration === undefined) {
        preserved.delete(harnessInstanceId);
        if (clearRetained) lastReady.delete(harnessInstanceId);
        return;
      }
      const entry = preserved.get(harnessInstanceId);
      if (entry && entry.connectionGeneration <= connectionGeneration) {
        preserved.delete(harnessInstanceId);
      }
      if (clearRetained) {
        const readyEntry = lastReady.get(harnessInstanceId);
        if (readyEntry && readyEntry.connectionGeneration <= connectionGeneration) {
          lastReady.delete(harnessInstanceId);
        }
      }
    },
    async recordHarnessCatalogs(input) {
      const filter = options.filter;
      if (filter)
        input = {
          ...input,
          catalogs: input.catalogs.flatMap((item) => filter(input.environmentId, item) ?? []),
        };
      const currentNow = now();
      const startupSuppressedIds = new Set<HarnessInstanceId>();
      const retainedObservations = new Map<HarnessInstanceId, HarnessInstanceCatalog>();
      const toPersist: HarnessInstanceCatalog[] = [];
      const retention = new Map<
        HarnessInstanceId,
        { readonly lastReadyAt?: Date | null; readonly retained: boolean }
      >();
      for (const catalog of input.catalogs) {
        const entry = preserved.get(catalog.harnessInstanceId);
        const readyEntry = lastReady.get(catalog.harnessInstanceId);
        const expectedRevision = input.expectedRevisions.get(catalog.harnessInstanceId);
        if (
          catalog.status === "error" &&
          entry &&
          entry.connectionGeneration === input.connectionGeneration &&
          entry.expiresAt > currentNow
        ) {
          if (entry.suppressedObservation === undefined) {
            entry.suppressedObservation = catalog;
            startupSuppressedIds.add(catalog.harnessInstanceId);
            options.onTransientErrorSuppressed(catalog.harnessInstanceId);
            continue;
          }
          if (entry.suppressedObservation === catalog) {
            // Same wire observation reported by a coalesced sibling caller (e.g.
            // startup SWR + first-turn dispatch): keep display retention intact.
            startupSuppressedIds.add(catalog.harnessInstanceId);
            continue;
          }
          // A distinct subsequent error observation after the first suppressed one
          // confirms a genuine failure: clear startup preservation and persist honestly.
          preserved.delete(catalog.harnessInstanceId);
          toPersist.push(catalog);
        } else if (
          (catalog.status === "error" || catalog.status === "unavailable") &&
          readyEntry &&
          readyEntry.connectionGeneration === input.connectionGeneration &&
          readyEntry.runtimeRevision === expectedRevision
        ) {
          if (readyEntry.suppressedObservation === undefined) {
            // First transient error/unavailable after a ready catalog for the same
            // `(connectionGeneration, runtimeRevision)`: keep the last-good ready
            // model list visible with `retained: true`. Do not call
            // `onTransientErrorSuppressed` (which owes an immediate reinspection and
            // would bypass the 30s retry window); `onUnsettled` below arms
            // convergence for `capturedAt + harnessCatalogRetryMs`.
            retainedObservations.set(catalog.harnessInstanceId, catalog);
            toPersist.push({
              ...readyEntry.catalog,
              detail: catalog.detail,
            });
            retention.set(catalog.harnessInstanceId, {
              lastReadyAt: readyEntry.capturedAt,
              retained: true,
            });
            continue;
          }
          if (readyEntry.suppressedObservation === catalog) {
            startupSuppressedIds.add(catalog.harnessInstanceId);
            continue;
          }
          // Second distinct failure confirms a real outage: persist honestly.
          toPersist.push(catalog);
        } else {
          if (
            entry &&
            ((catalog.status !== "error" &&
              entry.connectionGeneration <= input.connectionGeneration) ||
              entry.expiresAt <= currentNow)
          ) {
            preserved.delete(catalog.harnessInstanceId);
          }
          toPersist.push(catalog);
        }
      }
      const persisted =
        toPersist.length > 0
          ? await store.recordHarnessCatalogs({
              ...input,
              catalogs: toPersist,
              ...(retention.size > 0 ? { retention } : {}),
            })
          : [];
      const persistedById = new Map(
        persisted.map((catalog) => [catalog.harnessInstanceId, catalog]),
      );
      // Update `lastReady` ONLY from catalogs accepted by the durable store's
      // `(connectionGeneration, runtimeRevision)` fence so a rejected stale
      // write can never populate or resurrect retained models.
      for (const catalog of persisted) {
        const retainedError = retainedObservations.get(catalog.harnessInstanceId);
        if (retainedError) {
          const readyEntry = lastReady.get(catalog.harnessInstanceId);
          if (
            readyEntry &&
            readyEntry.connectionGeneration === input.connectionGeneration &&
            readyEntry.runtimeRevision === input.expectedRevisions.get(catalog.harnessInstanceId)
          ) {
            readyEntry.suppressedObservation = retainedError;
          }
          onUnsettled?.(input.environmentId, retainedError);
          continue;
        }
        if (catalog.status === "ready") {
          const { signInAgeMs: _signInAgeMs, ...snapshot } = catalog;
          lastReady.set(catalog.harnessInstanceId, {
            capturedAt: new Date(currentNow),
            catalog: snapshot,
            connectionGeneration: input.connectionGeneration,
            runtimeRevision: input.expectedRevisions.get(catalog.harnessInstanceId),
          });
        } else {
          const readyEntry = lastReady.get(catalog.harnessInstanceId);
          if (readyEntry && readyEntry.connectionGeneration <= input.connectionGeneration) {
            // Confirmed non-ready (`authentication-required`, `preparing`, or
            // confirmed second error/unavailable) drops retained models immediately.
            lastReady.delete(catalog.harnessInstanceId);
          }
          onUnsettled?.(input.environmentId, catalog);
        }
      }
      if (startupSuppressedIds.size === 0 && retainedObservations.size === 0) return persisted;
      return input.catalogs.flatMap((catalog) => {
        if (startupSuppressedIds.has(catalog.harnessInstanceId)) return [catalog];
        const saved = persistedById.get(catalog.harnessInstanceId);
        if (!saved) return [];
        const retainedError = retainedObservations.get(catalog.harnessInstanceId);
        // Dispatch/callers receive the real transient error while durable display stays retained.
        return retainedError ? [retainedError] : [saved];
      });
    },
    listHarnessInstances: store.listHarnessInstances.bind(store),
    // The keeper of the records: what holds now would have it inspect and drop good ones.
    listHarnessCatalogs: (environmentIds) =>
      store.listHarnessCatalogs(environmentIds, undefined, { recorded: true }),
  };
}

/**
 * Single per-environment owner for desired-profile reconciliation across
 * startup (both selective and legacy Runners), administration mutations, and
 * failed-reconciliation recovery.
 *
 * One worker per environment rereads the live desired set from Postgres before
 * and after every synchronization, enforces bounded reconciliation deadlines,
 * tracks explicit acknowledgement per `(connectionGeneration, desiredFingerprint)`,
 * and retries the complete desired set (preserving pending inspections) with
 * bounded exponential backoff if any step fails.
 */
export class HarnessCatalogReconciliationOwner {
  readonly #catalogs: HarnessCatalogInventoryStore;
  readonly #dirty = new Map<EnvironmentId, PendingReconciliationRequest>();
  readonly #lifetime = new AbortController();
  readonly #onCommitted:
    | ((environmentId: EnvironmentId, catalogs: readonly HarnessInstanceCatalog[]) => void)
    | undefined;
  readonly #onError: (environmentId: EnvironmentId, error: unknown) => void;
  readonly #operations = new Map<EnvironmentId, Promise<void>>();
  readonly #reconciled = new Map<
    EnvironmentId,
    { readonly connectionGeneration: number; readonly fingerprint: string }
  >();
  readonly #reconcileTimeoutMs: number;
  readonly #retryAttempts = new Map<EnvironmentId, number>();
  readonly #retryBaseMs: number;
  readonly #retryMaxMs: number;
  readonly #retryTimers = new Map<EnvironmentId, ScheduledReconciliationRetry>();
  readonly #runners: HarnessCatalogReconciliationRunner;
  readonly #sleepsWhenIdle: (environmentId: EnvironmentId) => boolean;
  readonly #activeInspected = new Map<
    EnvironmentId,
    Set<Map<HarnessInstanceId, HarnessInstanceCatalog>>
  >();

  constructor(options: {
    readonly catalogs: HarnessCatalogInventoryStore;
    readonly onCommitted?: (
      environmentId: EnvironmentId,
      catalogs: readonly HarnessInstanceCatalog[],
    ) => void;
    readonly onError: (environmentId: EnvironmentId, error: unknown) => void;
    readonly reconcileTimeoutMs?: number;
    readonly retryBaseMs?: number;
    readonly retryMaxMs?: number;
    readonly runners: HarnessCatalogReconciliationRunner;
    /** There a failure is tried again a few times only: every try keeps it awake. */
    readonly sleepsWhenIdle?: (environmentId: EnvironmentId) => boolean;
  }) {
    this.#catalogs = options.catalogs;
    this.#onCommitted = options.onCommitted;
    this.#onError = options.onError;
    this.#reconcileTimeoutMs = options.reconcileTimeoutMs ?? defaultReconciliationTimeoutMs;
    this.#retryBaseMs = options.retryBaseMs ?? defaultReconciliationRetryBaseMs;
    this.#retryMaxMs = options.retryMaxMs ?? defaultReconciliationRetryMaxMs;
    this.#runners = options.runners;
    this.#sleepsWhenIdle = options.sleepsWhenIdle ?? (() => false);
  }

  schedule(
    environmentId: EnvironmentId,
    inspect: "all" | readonly HarnessInstanceId[] = "all",
  ): void {
    if (this.#lifetime.signal.aborted) return;
    this.#enqueue(environmentId, inspect, inspect === "all" || inspect.length > 0);
    if (!this.#operations.has(environmentId)) this.#start(environmentId);
  }

  /**
   * Synchronizes the live desired profile set to the Runner without blocking on
   * cold CLI inspection (`inspect: []`), serialized through the environment's
   * single reconciliation owner so startup never races admin edits.
   */
  async syncDefinitions(environmentId: EnvironmentId, signal?: AbortSignal): Promise<void> {
    if (this.#lifetime.signal.aborted || signal?.aborted) return;
    this.#enqueue(environmentId, [], false);
    if (!this.#operations.has(environmentId)) this.#start(environmentId);
    const operation = this.#operations.get(environmentId);
    if (operation) {
      await awaitWithSignal(
        operation.catch(() => undefined),
        signal,
      ).catch(() => undefined);
    }
  }

  /**
   * Synchronizes and inspects the live desired profile set synchronously through
   * the environment's single reconciliation owner (used for legacy Runners that
   * lack selective reconciliation so startup never replays a stale snapshot).
   */
  #attachCollector(
    environmentId: EnvironmentId,
    collector: Map<HarnessInstanceId, HarnessInstanceCatalog>,
  ): () => void {
    let collectors = this.#activeInspected.get(environmentId);
    if (!collectors) {
      collectors = new Set();
      this.#activeInspected.set(environmentId, collectors);
    }
    collectors.add(collector);
    return () => {
      const current = this.#activeInspected.get(environmentId);
      if (!current) return;
      current.delete(collector);
      if (current.size === 0) this.#activeInspected.delete(environmentId);
    };
  }

  #recordForCollectors(
    environmentId: EnvironmentId,
    catalogs: readonly HarnessInstanceCatalog[],
  ): void {
    const collectors = this.#activeInspected.get(environmentId);
    if (!collectors) return;
    for (const collector of collectors) {
      for (const catalog of catalogs) collector.set(catalog.harnessInstanceId, catalog);
    }
  }

  async reconcileNow(
    environmentId: EnvironmentId,
    inspect: "all" | readonly HarnessInstanceId[] = "all",
    signal?: AbortSignal,
  ): Promise<readonly HarnessInstanceCatalog[]> {
    if (this.#lifetime.signal.aborted) return [];
    signal?.throwIfAborted();
    const collected = new Map<HarnessInstanceId, HarnessInstanceCatalog>();
    const detachCollector = this.#attachCollector(environmentId, collected);
    try {
      this.#enqueue(environmentId, inspect, true);
      if (!this.#operations.has(environmentId)) this.#start(environmentId);
      while (this.#operations.has(environmentId)) {
        const operation = this.#operations.get(environmentId);
        if (!operation) break;
        await awaitWithSignal(operation, signal);
      }
      return [...collected.values()];
    } finally {
      detachCollector();
    }
  }

  /**
   * Ensures the Runner has explicitly acknowledged the latest desired profile
   * set for the current connection generation before plain per-profile
   * inspections proceed. If reconciliation fails, schedules bounded-backoff
   * retries of the complete desired set and reports `{ reconciled: false }`.
   */
  async ensureReconciled(
    environmentId: EnvironmentId,
    signal?: AbortSignal,
  ): Promise<HarnessReconciliationVerification> {
    if (this.#lifetime.signal.aborted || !this.#canReconcile(environmentId)) {
      return { reconciled: false, inspectedIds: new Set(), inspectedCatalogs: [] };
    }
    signal?.throwIfAborted();
    const connectionGeneration = this.#runners.connectionGenerationFor(environmentId);
    if (connectionGeneration === undefined) {
      return { reconciled: false, inspectedIds: new Set(), inspectedCatalogs: [] };
    }
    const readDesiredOrRetry = async (): Promise<HarnessInspectionDefinitions> => {
      try {
        return await awaitWithSignal(this.#desired(environmentId), signal);
      } catch (error) {
        if (!this.#lifetime.signal.aborted && !signal?.aborted) {
          this.#reconciled.delete(environmentId);
          this.#scheduleRetry(environmentId, new Set());
        }
        throw error;
      }
    };
    const confirmed = this.#reconciled.get(environmentId);
    if (
      confirmed?.connectionGeneration === connectionGeneration &&
      !this.#dirty.has(environmentId) &&
      !this.#operations.has(environmentId) &&
      !this.#retryTimers.has(environmentId)
    ) {
      const desired = await readDesiredOrRetry();
      if (this.#lifetime.signal.aborted) {
        return { reconciled: false, inspectedIds: new Set(), inspectedCatalogs: [] };
      }
      const postReadGeneration = this.#runners.connectionGenerationFor(environmentId);
      if (postReadGeneration === undefined || !this.#canReconcile(environmentId)) {
        return { reconciled: false, inspectedIds: new Set(), inspectedCatalogs: [] };
      }
      const currentConfirmed = this.#reconciled.get(environmentId);
      if (
        postReadGeneration === connectionGeneration &&
        currentConfirmed?.connectionGeneration === postReadGeneration &&
        currentConfirmed.fingerprint === definitionsFingerprint(desired) &&
        !this.#dirty.has(environmentId) &&
        !this.#operations.has(environmentId) &&
        !this.#retryTimers.has(environmentId)
      ) {
        return { reconciled: true, inspectedIds: new Set(), inspectedCatalogs: [] };
      }
    }
    const inspected = new Map<HarnessInstanceId, HarnessInstanceCatalog>();
    const detachCollector = this.#attachCollector(environmentId, inspected);
    try {
      this.#enqueue(environmentId, [], true);
      if (!this.#operations.has(environmentId)) this.#start(environmentId);
      while (this.#operations.has(environmentId)) {
        const operation = this.#operations.get(environmentId);
        if (!operation) break;
        await awaitWithSignal(
          operation.catch(() => undefined),
          signal,
        );
      }
      const postGeneration = this.#runners.connectionGenerationFor(environmentId);
      const inspectedIds = new Set(inspected.keys());
      const inspectedCatalogs = [...inspected.values()];
      if (
        postGeneration === undefined ||
        !this.#canReconcile(environmentId) ||
        this.#lifetime.signal.aborted
      ) {
        return { reconciled: false, inspectedIds, inspectedCatalogs };
      }
      const postDesired = await readDesiredOrRetry();
      const finalGeneration = this.#runners.connectionGenerationFor(environmentId);
      if (
        finalGeneration === undefined ||
        !this.#canReconcile(environmentId) ||
        this.#lifetime.signal.aborted
      ) {
        return { reconciled: false, inspectedIds, inspectedCatalogs };
      }
      const postFingerprint = definitionsFingerprint(postDesired);
      return {
        reconciled:
          finalGeneration === postGeneration &&
          this.#isReconciled(environmentId, finalGeneration, postFingerprint) &&
          !this.#dirty.has(environmentId) &&
          !this.#operations.has(environmentId) &&
          !this.#retryTimers.has(environmentId),
        inspectedIds,
        inspectedCatalogs,
      };
    } finally {
      detachCollector();
    }
  }

  clearEnvironment(environmentId: EnvironmentId, connectionGeneration?: number): void {
    if (connectionGeneration !== undefined) {
      const currentGeneration = this.#runners.connectionGenerationFor(environmentId);
      if (currentGeneration !== undefined && currentGeneration > connectionGeneration) {
        return;
      }
    }
    this.#clearRetryTimer(environmentId);
    this.#reconciled.delete(environmentId);
    this.#retryAttempts.delete(environmentId);
  }

  async close(): Promise<void> {
    this.#lifetime.abort(new Error("Harness catalog reconciliation is closing"));
    for (const scheduled of this.#retryTimers.values()) clearTimeout(scheduled.timer);
    this.#retryTimers.clear();
    await Promise.allSettled(this.#operations.values());
    this.#dirty.clear();
    this.#reconciled.clear();
    this.#retryAttempts.clear();
    this.#activeInspected.clear();
  }

  #enqueue(
    environmentId: EnvironmentId,
    inspect: "all" | readonly HarnessInstanceId[],
    verify: boolean,
  ): void {
    const retry = this.#retryTimers.get(environmentId);
    this.#clearRetryTimer(environmentId);
    const pending = this.#dirty.get(environmentId);
    const nextInspect = mergeReconciliationInspect(
      mergeReconciliationInspect(retry?.inspect, pending?.inspect),
      inspect,
    );
    this.#dirty.set(environmentId, {
      inspect: nextInspect,
      verify: (pending?.verify ?? false) || retry !== undefined || verify,
    });
  }

  // The Runner stays connected for other modules when the person stops agents.
  // Resume wakes reconciliation, so backing off here would just poll indefinitely.
  #canReconcile(environmentId: EnvironmentId): boolean {
    return (
      this.#runners.isAvailable(environmentId) && !this.#runners.areAgentsStopped?.(environmentId)
    );
  }

  #isReconciled(
    environmentId: EnvironmentId,
    connectionGeneration: number,
    fingerprint: string,
  ): boolean {
    const confirmed = this.#reconciled.get(environmentId);
    return (
      confirmed !== undefined &&
      confirmed.connectionGeneration === connectionGeneration &&
      confirmed.fingerprint === fingerprint
    );
  }

  #markReconciled(
    environmentId: EnvironmentId,
    connectionGeneration: number,
    fingerprint: string,
  ): void {
    this.#reconciled.set(environmentId, { connectionGeneration, fingerprint });
    this.#retryAttempts.delete(environmentId);
    this.#clearRetryTimer(environmentId);
  }

  #clearRetryTimer(environmentId: EnvironmentId): void {
    const scheduled = this.#retryTimers.get(environmentId);
    if (scheduled !== undefined) {
      clearTimeout(scheduled.timer);
      this.#retryTimers.delete(environmentId);
    }
  }

  #scheduleRetry(
    environmentId: EnvironmentId,
    inspect: "all" | ReadonlySet<HarnessInstanceId>,
    failedProbes: readonly HarnessInstanceCatalog[] = [],
  ): void {
    if (this.#lifetime.signal.aborted || !this.#canReconcile(environmentId)) return;
    const existing = this.#retryTimers.get(environmentId);
    if (existing) {
      existing.inspect = mergeReconciliationInspect(existing.inspect, inspect);
      return;
    }
    const attempt = this.#retryAttempts.get(environmentId) ?? 0;
    if (attempt >= 3 && this.#sleepsWhenIdle(environmentId)) {
      this.#retryAttempts.delete(environmentId);
      return;
    }
    this.#retryAttempts.set(environmentId, attempt + 1);
    let delayMs = Math.min(this.#retryMaxMs, this.#retryBaseMs * 2 ** Math.min(attempt, 10));
    // A legacy Runner can answer every probe with an error without confirming reconciliation.
    if (failedProbes.length > 0) {
      const retryAt = Math.min(
        ...failedProbes.map(
          (catalog) => this.#runners.harnessCatalogRetryAt?.(environmentId, catalog) ?? 0,
        ),
      );
      delayMs = Math.max(delayMs, retryAt - Date.now());
    }
    const scheduled: ScheduledReconciliationRetry = {
      inspect: mergeReconciliationInspect(undefined, inspect),
      timer: setTimeout(() => {
        const current = this.#retryTimers.get(environmentId);
        if (current !== scheduled) return;
        this.#retryTimers.delete(environmentId);
        if (this.#lifetime.signal.aborted || !this.#canReconcile(environmentId)) return;
        this.#enqueue(
          environmentId,
          current.inspect === "all" ? "all" : [...current.inspect],
          true,
        );
        if (!this.#operations.has(environmentId)) this.#start(environmentId);
      }, delayMs),
    };
    scheduled.timer.unref();
    this.#retryTimers.set(environmentId, scheduled);
  }

  #start(environmentId: EnvironmentId): void {
    const operation = this.#drain(environmentId);
    this.#operations.set(environmentId, operation);
    void operation.then(
      () => this.#finish(environmentId, operation),
      (error: unknown) => {
        if (!this.#lifetime.signal.aborted) this.#onError(environmentId, error);
        this.#finish(environmentId, operation);
      },
    );
  }

  #finish(environmentId: EnvironmentId, operation: Promise<void>): void {
    if (this.#operations.get(environmentId) !== operation) return;
    this.#operations.delete(environmentId);
    if (this.#dirty.has(environmentId) && !this.#lifetime.signal.aborted) {
      this.#start(environmentId);
    }
  }

  async #drain(environmentId: EnvironmentId): Promise<void> {
    while (this.#dirty.has(environmentId)) {
      const queuedRequest = this.#dirty.get(environmentId)!;
      this.#dirty.delete(environmentId);
      const retry = this.#retryTimers.get(environmentId);
      this.#clearRetryTimer(environmentId);
      const request: PendingReconciliationRequest = {
        inspect: mergeReconciliationInspect(retry?.inspect, queuedRequest.inspect),
        verify: queuedRequest.verify || retry !== undefined,
      };
      if (!this.#canReconcile(environmentId)) {
        this.#reconciled.delete(environmentId);
        this.#retryAttempts.delete(environmentId);
        continue;
      }
      try {
        const desired = await this.#desired(environmentId);
        if (this.#lifetime.signal.aborted) return;
        const connectionGeneration = this.#runners.connectionGenerationFor(environmentId);
        if (connectionGeneration === undefined || !this.#canReconcile(environmentId)) {
          this.#reconciled.delete(environmentId);
          this.#retryAttempts.delete(environmentId);
          continue;
        }
        const desiredFingerprint = definitionsFingerprint(desired);
        const requestedInspect = request.inspect;
        let inspectIds: "all" | readonly HarnessInstanceId[];
        if (requestedInspect === "all") {
          inspectIds = "all";
        } else {
          const validIds = desired
            .filter((harness) => requestedInspect.has(harness.id))
            .map((harness) => harness.id);
          if (
            validIds.length === 0 &&
            request.verify &&
            desired.length > 0 &&
            !this.#isReconciled(environmentId, connectionGeneration, desiredFingerprint)
          ) {
            const attempt = this.#retryAttempts.get(environmentId) ?? 0;
            inspectIds = [desired[attempt % desired.length]!.id];
          } else {
            inspectIds = validIds;
          }
        }
        const inspectedAt = Date.now();
        const catalogs = await this.#runners.reconcileHarnesses(
          environmentId,
          desired,
          AbortSignal.any([this.#lifetime.signal, AbortSignal.timeout(this.#reconcileTimeoutMs)]),
          ...(inspectIds === "all" ? [] : [inspectIds]),
        );
        if (this.#lifetime.signal.aborted) return;
        const current = await this.#desired(environmentId);
        if (this.#lifetime.signal.aborted) return;
        if (!this.#canReconcile(environmentId)) continue;
        if (!sameHarnessDefinitions(desired, current)) {
          this.#reconciled.delete(environmentId);
          this.#enqueue(
            environmentId,
            request.inspect === "all" ? "all" : [...request.inspect],
            request.verify,
          );
          continue;
        }
        const recorded = await this.#catalogs.recordHarnessCatalogs({
          inspectedAt,
          catalogs,
          environmentId,
          connectionGeneration,
          expectedRevisions: new Map(
            desired.map(({ id, runtimeRevision }) => [id, runtimeRevision]),
          ),
        });
        if (recorded.length > 0) {
          this.#recordForCollectors(environmentId, recorded);
          this.#onCommitted?.(environmentId, recorded);
        } else if (desired.length === 0 && inspectIds === "all") {
          this.#onCommitted?.(environmentId, []);
        }
        if (
          !this.#canReconcile(environmentId) ||
          this.#runners.connectionGenerationFor(environmentId) !== connectionGeneration
        ) {
          this.#reconciled.delete(environmentId);
          continue;
        }
        if (this.#runners.isReconciliationConfirmed?.(environmentId, desired) === true) {
          this.#markReconciled(environmentId, connectionGeneration, desiredFingerprint);
          continue;
        }
        if (desired.length === 0) {
          this.#markReconciled(environmentId, connectionGeneration, desiredFingerprint);
          continue;
        }
        const probedNonEmpty = inspectIds === "all" || inspectIds.length > 0;
        if (!probedNonEmpty) {
          // Fast `inspect: []` sync leaves `#reconciled` unconfirmed on legacy Runners
          // until a non-empty probe proves the Runner accepted `desired`.
          continue;
        }
        if (catalogs.some((catalog) => catalog.status !== "error")) {
          this.#markReconciled(environmentId, connectionGeneration, desiredFingerprint);
          continue;
        }
        // Single probe returned `status: "error"`. Try one sibling profile (preferring another
        // driverKind) if available so one broken CLI doesn't mask a healthy reconciliation.
        const failedProbes = [...catalogs];
        const probedIds = new Set(inspectIds === "all" ? desired.map((h) => h.id) : inspectIds);
        const probedDriverKinds = new Set(
          desired.filter((h) => probedIds.has(h.id)).map((h) => h.driverKind),
        );
        const sibling =
          desired.find((h) => !probedIds.has(h.id) && !probedDriverKinds.has(h.driverKind)) ??
          desired.find((h) => !probedIds.has(h.id));
        if (sibling) {
          const siblingInspectedAt = Date.now();
          const siblingCatalogs = await this.#runners.reconcileHarnesses(
            environmentId,
            desired,
            AbortSignal.any([this.#lifetime.signal, AbortSignal.timeout(this.#reconcileTimeoutMs)]),
            [sibling.id],
          );
          if (this.#lifetime.signal.aborted) return;
          const afterSibling = await this.#desired(environmentId);
          if (this.#lifetime.signal.aborted) return;
          if (!sameHarnessDefinitions(desired, afterSibling)) {
            this.#reconciled.delete(environmentId);
            this.#enqueue(
              environmentId,
              request.inspect === "all" ? "all" : [...request.inspect],
              request.verify,
            );
            continue;
          }
          if (siblingCatalogs.length > 0) {
            const recordedSibling = await this.#catalogs.recordHarnessCatalogs({
              inspectedAt: siblingInspectedAt,
              catalogs: siblingCatalogs,
              environmentId,
              connectionGeneration,
              expectedRevisions: new Map(
                desired.map(({ id, runtimeRevision }) => [id, runtimeRevision]),
              ),
            });
            this.#recordForCollectors(environmentId, recordedSibling);
            this.#onCommitted?.(environmentId, recordedSibling);
          }
          if (siblingCatalogs.some((catalog) => catalog.status !== "error")) {
            this.#markReconciled(environmentId, connectionGeneration, desiredFingerprint);
            continue;
          }
          failedProbes.push(...siblingCatalogs);
        }
        this.#reconciled.delete(environmentId);
        this.#scheduleRetry(environmentId, request.inspect, failedProbes);
      } catch (error) {
        if (this.#lifetime.signal.aborted) return;
        this.#reconciled.delete(environmentId);
        if (this.#runners.areAgentsStopped?.(environmentId)) continue;
        this.#scheduleRetry(environmentId, request.inspect);
        throw error;
      }
    }
  }

  async #desired(environmentId: EnvironmentId): Promise<HarnessInspectionDefinitions> {
    return (await this.#catalogs.listHarnessInstances({ environmentIds: [environmentId] }))
      .filter((candidate) => candidate.enabled)
      .sort((a, b) => Number(b.isDefault) - Number(a.isDefault))
      .map(harnessInspectionDefinition);
  }
}

/**
 * Generation-scoped bounded-backoff retry scheduler for initial Runner startup
 * inventory preparation (default-profile seeding, inventory/catalog reads, and
 * initial sync). Ensures a transient database failure during `onRegistered`
 * never leaves previously recorded catalogs stuck
 * without reconciliation or recapture, while superseding connections,
 * disconnects, and Host shutdown cancel stale timers immediately.
 */
export class RunnerStartupCatalogRetryScheduler {
  readonly #timers = new Map<
    string,
    { readonly connectionGeneration: number; readonly timer: ReturnType<typeof setTimeout> }
  >();
  readonly #retryBaseMs: number;
  readonly #retryMaxMs: number;
  #closed = false;

  constructor(options?: { readonly retryBaseMs?: number; readonly retryMaxMs?: number }) {
    this.#retryBaseMs = options?.retryBaseMs ?? defaultReconciliationRetryBaseMs;
    this.#retryMaxMs = options?.retryMaxMs ?? defaultReconciliationRetryMaxMs;
  }

  schedule(input: {
    readonly runnerId: string;
    readonly connectionGeneration: number;
    readonly attempt: number;
    /** Instead of the backoff for this attempt. */
    readonly afterMs?: number;
    readonly isCurrent: () => boolean;
    readonly run: (nextAttempt: number) => Promise<void>;
    readonly onError: (error: unknown) => void;
  }): void {
    if (this.#closed || !input.isCurrent()) return;
    const existing = this.#timers.get(input.runnerId);
    if (existing) {
      if (existing.connectionGeneration > input.connectionGeneration) return;
      clearTimeout(existing.timer);
      this.#timers.delete(input.runnerId);
    }
    const delayMs =
      input.afterMs ??
      Math.min(this.#retryMaxMs, this.#retryBaseMs * 2 ** Math.min(input.attempt, 10));
    const entry = {
      connectionGeneration: input.connectionGeneration,
      timer: setTimeout(() => {
        if (this.#timers.get(input.runnerId) === entry) {
          this.#timers.delete(input.runnerId);
        }
        if (this.#closed || !input.isCurrent()) return;
        void input.run(input.attempt + 1).catch((error: unknown) => {
          if (!this.#closed) input.onError(error);
        });
      }, delayMs),
    };
    entry.timer.unref();
    this.#timers.set(input.runnerId, entry);
  }

  clear(runnerId: string, connectionGeneration?: number): void {
    const existing = this.#timers.get(runnerId);
    if (!existing) return;
    if (
      connectionGeneration !== undefined &&
      existing.connectionGeneration > connectionGeneration
    ) {
      return;
    }
    clearTimeout(existing.timer);
    this.#timers.delete(runnerId);
  }

  close(): void {
    this.#closed = true;
    for (const entry of this.#timers.values()) clearTimeout(entry.timer);
    this.#timers.clear();
  }
}

function definitionsFingerprint(definitions: HarnessInspectionDefinitions): string {
  return [...definitions]
    .sort((left, right) => left.id.localeCompare(right.id))
    .map((definition) => `${definition.id}:${definition.runtimeRevision}`)
    .join(",");
}

function sameHarnessDefinitions(
  left: HarnessInspectionDefinitions,
  right: HarnessInspectionDefinitions,
): boolean {
  if (left.length !== right.length) return false;
  const currentRevisions = new Map(
    right.map((candidate) => [candidate.id, candidate.runtimeRevision]),
  );
  return left.every(
    (candidate) => currentRevisions.get(candidate.id) === candidate.runtimeRevision,
  );
}

/**
 * A Run refused for want of plan capacity is the freshest thing this Host will
 * ever hear about that account's remaining usage, and the stored catalog now
 * contradicts it. Re-inspect that account right then.
 *
 * Nothing else covers this moment: dispatch and sign-in refresh a catalog only
 * when they already had a Runner round-trip to make, and periodic convergence
 * refreshes ready catalogs only every thirty minutes. This event needs an
 * immediate inspection so the account's usage display catches up with the Run.
 */
export async function inspectHarnessCatalogsAfterUsageLimit(options: {
  readonly catalogs: HarnessCatalogInventoryStore;
  readonly environmentId: EnvironmentId;
  readonly failureCode: string | undefined;
  readonly harnessInstanceId: HarnessInstanceId;
  readonly runners: HarnessCatalogInspector;
  readonly signal: AbortSignal;
}): Promise<void> {
  const { environmentId, failureCode, harnessInstanceId } = options;
  if (failureCode !== harnessUsageLimitFailureCode) return;
  const harness = (
    await options.catalogs.listHarnessInstances({ environmentIds: [environmentId] })
  ).find((candidate) => candidate.id === harnessInstanceId);
  if (!harness?.enabled || harness.removedAt !== null || harness.environmentId !== environmentId)
    return;
  await inspectAndRecordHarnessCatalogs({
    catalogs: options.catalogs,
    environmentId,
    fresh: true,
    harnesses: [harnessInspectionDefinition(harness)],
    runners: options.runners,
    signal: options.signal,
  });
}

/**
 * Converges the captured catalogs toward the one thing they are for: an answer
 * to "which models run here" that survives the Runner going away.
 *
 * Capture on connect is a latency optimization, not the guarantee — one dropped
 * inspection would otherwise leave an environment with no catalog until the
 * next reconnect. This pass closes that loop: it re-inspects exactly the
 * profiles that have no settled answer yet, and ready catalogs older than
 * thirty minutes. Provider inventories change independently of profile
 * configuration; dispatch and sign-in are not the only reasons to look again.
 * Sign-in required is settled: only an explicit refresh, profile change, sign-in
 * action or Runner invalidation may ask it again, never this pass.
 *
 * Every look counts as use where a computer sleeps when nobody uses it. There this pass never
 * looks by the clock, except at an engine still preparing, one a message waits for, and once more
 * after a first failure: its Runner connecting, an opened model list and a message whose saved
 * answer is too old each ask themselves.
 *
 * Returns when the next catalog needs looking at, so the caller can arm a
 * deadline instead of polling.
 */
export async function reconcileHarnessCatalogs(options: {
  readonly catalogs: HarnessCatalogConvergenceStore;
  readonly connectedEnvironmentIds: readonly EnvironmentId[];
  readonly ensureReconciled?: (
    environmentId: EnvironmentId,
    signal?: AbortSignal,
  ) => Promise<HarnessReconciliationVerification>;
  readonly runners: HarnessCatalogInspector;
  readonly signal: AbortSignal;
  readonly now?: number;
  readonly sleepsWhenIdle?: (environmentId: EnvironmentId) => boolean;
  /** The profiles whose sign-in a message waits for. */
  readonly awaited?: ReadonlySet<HarnessInstanceId> | undefined;
  /** How often in a row a look brought no answer; `onMissed` counts one more. */
  readonly missed?: ReadonlyMap<HarnessInstanceId, number>;
  readonly onMissed?: (harnessInstanceId: HarnessInstanceId) => void;
  /** Profiles a Runner invalidated whose recapture is still owed, whatever is stored. */
  readonly reinspect?: ReadonlySet<HarnessInstanceId>;
  readonly onCommitted?: (
    environmentId: EnvironmentId,
    catalogs: readonly HarnessInstanceCatalog[],
  ) => void;
  /**
   * Each profile's capture as it commits, before the pass settles: another
   * Runner failing later in the same pass does not undo this one.
   */
  readonly onRecorded?: (harnessInstanceIds: readonly HarnessInstanceId[]) => void;
}): Promise<HarnessCatalogConvergence> {
  if (options.connectedEnvironmentIds.length === 0) return { staleAt: null, inspected: new Set() };
  const now = options.now ?? Date.now();
  const [harnesses, stored] = await Promise.all([
    options.catalogs.listHarnessInstances({ environmentIds: options.connectedEnvironmentIds }),
    options.catalogs.listHarnessCatalogs(options.connectedEnvironmentIds),
  ]);
  const captured = new Map(stored.map((record) => [record.harnessInstanceId, record]));
  const pending = new Map<EnvironmentId, HarnessInspectionDefinitions[number][]>();
  const connected = new Set(options.connectedEnvironmentIds);
  const recorded = new Set<HarnessInstanceId>();
  const next: { staleAt: number | null } = { staleAt: null };
  const lookAgainAt = (at: number) => {
    next.staleAt = next.staleAt === null ? at : Math.min(next.staleAt, at);
  };
  const deadline = (
    environmentId: EnvironmentId,
    catalog: HarnessInstanceCatalog,
    capturedAt: number,
    retained = false,
  ) => {
    if (catalog.status === "authentication-required") {
      return (
        options.runners.harnessCatalogRetryAt?.(environmentId, catalog) ??
        capturedAt + harnessCatalogAuthRetryMs
      );
    }
    if (catalog.status === "ready") {
      return capturedAt + (retained ? harnessCatalogRetryMs : harnessCatalogMaxAgeMs);
    }
    if (catalog.status === "preparing") return capturedAt + harnessCatalogRetryMs;
    return (
      options.runners.harnessCatalogRetryAt?.(environmentId, catalog) ??
      capturedAt + harnessCatalogRetryMs
    );
  };
  const givenUp = (id: HarnessInstanceId) => (options.missed?.get(id) ?? 0) > 1;
  const rests = (
    environmentId: EnvironmentId,
    id: HarnessInstanceId,
    status?: HarnessInstanceCatalog["status"],
  ) =>
    options.sleepsWhenIdle?.(environmentId) === true &&
    status !== "preparing" &&
    !options.awaited?.has(id) &&
    (givenUp(id) || options.runners.harnessFailedOnce?.(environmentId, id) !== true);
  const miss = (environmentId: EnvironmentId, definitions: HarnessInspectionDefinitions) => {
    if (options.sleepsWhenIdle?.(environmentId))
      for (const { id } of definitions) options.onMissed?.(id);
  };
  const lookAgain = (environmentId: EnvironmentId, catalog: HarnessInstanceCatalog) => {
    if (rests(environmentId, catalog.harnessInstanceId, catalog.status)) return;
    const at = deadline(environmentId, catalog, now);
    if (at !== null) lookAgainAt(at);
  };
  for (const harness of harnesses) {
    if (!harness.enabled || harness.removedAt !== null || !connected.has(harness.environmentId)) {
      continue;
    }
    const record = captured.get(harness.id);
    if (options.reinspect?.has(harness.id)) {
      options.runners.resetHarnessCatalogBackoff?.(harness.environmentId, harness.id);
    } else if (rests(harness.environmentId, harness.id, record?.catalog.status)) {
      continue;
    } else if (record?.environmentId === harness.environmentId) {
      const capturedAt = record.capturedAt.getTime();
      const at = deadline(harness.environmentId, record.catalog, capturedAt, record.retained);
      if (at === null) continue;
      if (capturedAt <= now && now < at) {
        lookAgainAt(at);
        continue;
      }
    }
    const definitions = pending.get(harness.environmentId) ?? [];
    definitions.push(harnessInspectionDefinition(harness));
    pending.set(harness.environmentId, definitions);
  }
  const results = await Promise.allSettled(
    [...pending].map(async ([environmentId, definitions]) => {
      let remaining = definitions;
      if (options.ensureReconciled) {
        const verified = await options.ensureReconciled(environmentId, options.signal);
        for (const id of verified.inspectedIds) recorded.add(id);
        if (verified.inspectedIds.size > 0) {
          options.onRecorded?.([...verified.inspectedIds]);
        }
        for (const catalog of verified.inspectedCatalogs) {
          lookAgain(environmentId, catalog);
        }
        if (!verified.reconciled) {
          miss(environmentId, definitions);
          if (definitions.some(({ id }) => !givenUp(id))) lookAgainAt(now + harnessCatalogRetryMs);
          return;
        }
        remaining = definitions.filter((definition) => !verified.inspectedIds.has(definition.id));
        if (remaining.length === 0) return;
      }
      const catalogs = await inspectAndRecordHarnessCatalogs({
        inspectedAt: now,
        catalogs: options.catalogs,
        environmentId,
        // A missing durable observation may follow failed invalidation
        // recapture. Never restore the superseded answer from the live cache.
        fresh: true,
        priority: "background",
        harnesses: remaining,
        runners: options.runners,
        signal: options.signal,
      });
      // Only a committed capture discharges a profile's debt.
      for (const catalog of catalogs) recorded.add(catalog.harnessInstanceId);
      options.onRecorded?.(catalogs.map(({ harnessInstanceId }) => harnessInstanceId));
      for (const catalog of catalogs) lookAgain(environmentId, catalog);
      options.onCommitted?.(environmentId, catalogs);
    }),
  );
  [...pending].forEach(([environmentId, definitions], index) => {
    if (results[index]?.status === "rejected") miss(environmentId, definitions);
  });
  const failures = results.flatMap((result) =>
    result.status === "rejected" ? [result.reason] : [],
  );
  if (failures.length > 0) throw new AggregateError(failures, "AI model catalog refresh failed");
  return {
    staleAt: next.staleAt === null ? null : new Date(next.staleAt),
    inspected: recorded,
  };
}

/**
 * Seeds the first default account for each available, non-downloaded engine on
 * an environment that has never had an account for that driver (including
 * removed tombstones). Called on Runner connection startup and on explicit
 * environment-wide refresh so newly installed engines appear without manual
 * setup while removed accounts stay removed.
 */
export async function ensureDefaultHarnesses(
  store: Pick<OpensteerStore, "company" | "createHarnessInstance" | "listHarnessInstances">,
  environmentId: EnvironmentId,
  runner: {
    readonly harnessDrivers: readonly {
      readonly driverKind: string;
      readonly readiness?: string;
      readonly sources?: readonly {
        readonly sourceId: string;
        readonly fields?: readonly {
          readonly required?: boolean | undefined;
          readonly defaultValue?: string | undefined;
        }[];
        readonly stateKinds: readonly ("ambient" | "isolated")[];
      }[];
    }[];
  },
): Promise<void> {
  // Nothing of the person's could run here now; the next computer to connect asks again.
  if (store.company.policy?.only.has("accounts")) return;
  const everExisted = await store.listHarnessInstances({
    environmentIds: [environmentId],
    includeRemoved: true,
  });
  for (const driver of runner.harnessDrivers) {
    if (driver.readiness === "unavailable") continue;
    // Inspecting a downloaded engine installs it. Wait for someone to add
    // an account before fetching a runtime on a newly connected computer.
    if (harnessCatalogEntry(driver.driverKind)?.runtime.shape === "downloaded") continue;
    // An account has to name a source, and only the engine can say which ones
    // it drives. A driver that declares none is one this Host cannot seed an
    // account for, so it waits rather than inventing an answer.
    const source = driver.sources?.[0];
    // A registry entry or endpoint must be chosen by the owner. Never invent a
    // selection or trigger an installation just because a Runner connected.
    if (!source || source.fields?.some((field) => field.required !== false && !field.defaultValue))
      continue;
    const sourceId = source.sourceId;
    // The person's own sign-in where this computer offers it: an engine that
    // runs the person's own install offers it only where that install is, so
    // a computer without one starts with an Opensteer-managed account instead.
    const stateKind = (["ambient", "isolated"] as const).find((kind) =>
      source.stateKinds.includes(kind),
    );
    if (!stateKind) continue;
    if (
      everExisted.some(
        (instance) =>
          instance.driverKind === driver.driverKind &&
          (stateKind === "isolated" || instance.stateKind === "ambient"),
      )
    ) {
      continue;
    }
    await store.createHarnessInstance({
      config: {},
      driverKind: HarnessIdSchema.parse(driver.driverKind),
      environmentId,
      name: harnessDriverLabel(driver.driverKind),
      sourceId,
      stateKind,
    });
  }
}

export interface HarnessCatalogConvergence {
  /**
   * Earliest ready refresh, preparation check, or failed inspection retry.
   * Sign-in required waits for the person.
   */
  readonly staleAt: Date | null;
  /** The profiles whose capture this pass committed. */
  readonly inspected: ReadonlySet<HarnessInstanceId>;
}
