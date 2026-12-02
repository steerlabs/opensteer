import type { Clock } from "@opensteer/shared/clock";
import { DeadlineDrain } from "../runtime/deadline-drain.js";
import {
  OpensteerError,
  harnessUsageLimitFailureCode,
  type EnvironmentId,
  type HarnessInstanceId,
} from "@opensteer/core";
import type { HarnessInstanceRecord } from "@opensteer/database";
import type { HarnessInstanceCatalog, HostToRunnerMessage } from "@opensteer/protocol";

export type HarnessInspectionDefinitions = Extract<
  HostToRunnerMessage,
  { readonly type: "host.reconcile-harnesses" }
>["harnesses"];

/** The Runner connection a catalog answer comes from: its authority to write. */
interface HarnessCatalogSource {
  /** The current connection generation for the environment; undefined when none is connected. */
  connectionGenerationFor(environmentId: EnvironmentId): number | undefined;
}

/** A read of some profiles. Nothing it does can retire one. */
export interface HarnessCatalogInspector extends HarnessCatalogSource {
  cachedHarnessCatalog?(
    environmentId: EnvironmentId,
    harness: HarnessInspectionDefinitions[number],
  ): HarnessInstanceCatalog | undefined;
  inspectHarnesses(
    environmentId: EnvironmentId,
    harnesses: HarnessInspectionDefinitions,
    signal: AbortSignal,
    options?: { readonly fresh: boolean },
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
interface HarnessCatalogReconciler extends HarnessCatalogSource {
  reconcileHarnesses(
    environmentId: EnvironmentId,
    harnesses: HarnessInspectionDefinitions,
    signal: AbortSignal,
    inspect?: readonly HarnessInstanceId[],
  ): Promise<readonly HarnessInstanceCatalog[]>;
}

interface HarnessCatalogReconciliationRunner extends HarnessCatalogReconciler {
  isAvailable(environmentId: EnvironmentId): boolean;
}

export interface HarnessCatalogRecorder {
  recordHarnessCatalogs(input: {
    readonly catalogs: readonly HarnessInstanceCatalog[];
    readonly environmentId: EnvironmentId;
    readonly expectedRevisions: ReadonlyMap<HarnessInstanceId, number>;
    /** The Runner connection that supplied the answer; refused unless still current. */
    readonly connectionGeneration: number;
  }): Promise<readonly HarnessInstanceCatalog[]>;
}

interface HarnessCatalogReader {
  listHarnessCatalogs(environmentIds: readonly EnvironmentId[]): Promise<
    readonly {
      readonly capturedAt: Date;
      readonly catalog: HarnessInstanceCatalog;
      readonly environmentId: EnvironmentId;
      readonly harnessInstanceId: HarnessInstanceId;
    }[]
  >;
}

export const harnessCatalogMaxAgeMs = 30 * 60 * 1_000;
/**
 * How long a preparing, unavailable or error answer stands before it is asked
 * again. The capture that recorded it just asked; a Runner reports finished
 * preparation itself, so this is only the backstop for a lost report.
 */
export const harnessCatalogRetryMs = 30_000;

export interface HarnessCatalogInventoryStore extends HarnessCatalogRecorder {
  listHarnessInstances(options?: {
    readonly environmentIds?: readonly EnvironmentId[];
    readonly limit?: number;
  }): Promise<readonly HarnessInstanceRecord[]>;
}

export interface HarnessCatalogConvergenceStore
  extends HarnessCatalogInventoryStore, HarnessCatalogReader {}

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
}): Promise<readonly HarnessInstanceCatalog[]> {
  // Read before asking: a reply that a newer connection superseded is refused
  // at the write, never recorded under the newer connection's authority.
  const connectionGeneration = options.runners.connectionGenerationFor(options.environmentId);
  if (connectionGeneration === undefined) throw catalogUnavailable();
  const catalogs = await options.runners.inspectHarnesses(
    options.environmentId,
    options.harnesses,
    options.signal,
    ...(options.fresh ? [{ fresh: true }] : []),
  );
  // The registry answers an empty list once the Runner has gone: not a capture.
  if (catalogs.length < options.harnesses.length) throw catalogUnavailable();
  return options.catalogs.recordHarnessCatalogs({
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
 * deadline a pass reports (a ready catalog at 30 minutes, an unsettled one at
 * 30 seconds); a failed pass backs off. A profile a Runner invalidated is owed
 * a fresh capture, whatever its stored answer says, until a pass records one.
 */
export function createHarnessCatalogConvergence(options: {
  readonly connectedEnvironmentIds: () => Promise<readonly EnvironmentId[]>;
  readonly catalogs: HarnessCatalogConvergenceStore;
  readonly runners: HarnessCatalogInspector;
  readonly captureTimeoutMs: number;
  readonly onCommitted: (
    environmentId: EnvironmentId,
    catalogs: readonly HarnessInstanceCatalog[],
  ) => void;
  readonly onError: (error: unknown) => void;
  readonly clock?: Clock;
}) {
  // Each owed profile carries the number of the invalidation that owes it, so a
  // pass clears only the debt it started with, never a newer one.
  const owed = new Map<HarnessInstanceId, number>();
  let invalidations = 0;
  const drain = new DeadlineDrain({
    ...(options.clock ? { clock: options.clock } : {}),
    onError: options.onError,
    drain: async () => {
      const started = new Map(owed);
      const reinspect = new Set(started.keys());
      const convergence = await reconcileHarnessCatalogs({
        catalogs: options.catalogs,
        connectedEnvironmentIds: await options.connectedEnvironmentIds(),
        reinspect,
        runners: options.runners,
        signal: AbortSignal.timeout(options.captureTimeoutMs),
        ...(options.clock ? { now: options.clock.now() } : {}),
        onCommitted: options.onCommitted,
        // Discharged per profile as each capture commits, so one Runner's
        // failure in this pass leaves only its own profiles owed.
        onRecorded: (ids) => {
          for (const id of ids)
            if (started.has(id) && owed.get(id) === started.get(id)) owed.delete(id);
        },
      });
      return convergence.staleAt;
    },
  });
  return {
    wake: () => drain.wake(),
    /** A recapture after invalidation failed: the next pass asks for it regardless. */
    owe(harnessInstanceId: HarnessInstanceId) {
      owed.set(harnessInstanceId, ++invalidations);
      drain.wake();
    },
    settled: () => drain.settled(),
    close: () => drain.close(),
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
    await options.store.discardHarnessCatalog(
      harness.environmentId,
      harness.id,
      options.connectionGeneration,
    );
    const captured = await inspectAndRecordInvalidatedHarnessCatalog({
      catalogs: options.catalogs,
      environmentId: harness.environmentId,
      harnesses: [harnessInspectionDefinition(harness)],
      runners: options.runners,
      signal: options.signal,
    });
    options.onCaptured(harness.environmentId, captured);
  } catch (error) {
    options.onFailed(error);
  }
}

/** An invalidation may race the inspection it prompted; recapture only that stale read. */
export async function inspectAndRecordInvalidatedHarnessCatalog(options: {
  readonly catalogs: HarnessCatalogRecorder;
  readonly environmentId: EnvironmentId;
  readonly harnesses: HarnessInspectionDefinitions;
  readonly runners: HarnessCatalogInspector;
  readonly signal: AbortSignal;
}): Promise<readonly HarnessInstanceCatalog[]> {
  for (;;) {
    options.signal.throwIfAborted();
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

/**
 * The one way an environment's desired profile set reaches its Runner. The
 * caller passes the complete enabled set — anything absent from it is retired
 * on the Runner — and the answer is captured on the same path every read uses.
 */
export async function reconcileAndRecordHarnessCatalogs(options: {
  readonly catalogs: HarnessCatalogRecorder;
  readonly environmentId: EnvironmentId;
  readonly harnesses: HarnessInspectionDefinitions;
  readonly runners: HarnessCatalogReconciler;
  readonly signal: AbortSignal;
  /** The registering connection; nothing is recorded once a newer one exists. */
  readonly connectionGeneration: number;
}): Promise<readonly HarnessInstanceCatalog[]> {
  const catalogs = await options.runners.reconcileHarnesses(
    options.environmentId,
    options.harnesses,
    options.signal,
  );
  return options.catalogs.recordHarnessCatalogs({
    catalogs,
    environmentId: options.environmentId,
    connectionGeneration: options.connectionGeneration,
    expectedRevisions: new Map(
      options.harnesses.map(({ id, runtimeRevision }) => [id, runtimeRevision]),
    ),
  });
}

/**
 * Owns desired-profile convergence independently of the mutation request that
 * changed the durable set. One worker per environment rereads that set after
 * every change, so overlapping mutations cannot publish stale full-set writes
 * to the Runner or keep an HTTP response open during native catalog startup.
 */
export class HarnessCatalogReconciliationOwner {
  readonly #catalogs: HarnessCatalogInventoryStore;
  readonly #dirty = new Map<EnvironmentId, "all" | ReadonlySet<HarnessInstanceId>>();
  readonly #lifetime = new AbortController();
  readonly #onError: (environmentId: EnvironmentId, error: unknown) => void;
  readonly #operations = new Map<EnvironmentId, Promise<void>>();
  readonly #runners: HarnessCatalogReconciliationRunner;

  constructor(options: {
    readonly catalogs: HarnessCatalogInventoryStore;
    readonly onError: (environmentId: EnvironmentId, error: unknown) => void;
    readonly runners: HarnessCatalogReconciliationRunner;
  }) {
    this.#catalogs = options.catalogs;
    this.#onError = options.onError;
    this.#runners = options.runners;
  }

  schedule(
    environmentId: EnvironmentId,
    inspect: "all" | readonly HarnessInstanceId[] = "all",
  ): void {
    if (this.#lifetime.signal.aborted) return;
    const pending = this.#dirty.get(environmentId);
    this.#dirty.set(
      environmentId,
      pending === "all" || inspect === "all" ? "all" : new Set([...(pending ?? []), ...inspect]),
    );
    if (!this.#operations.has(environmentId)) this.#start(environmentId);
  }

  async close(): Promise<void> {
    this.#lifetime.abort(new Error("Harness catalog reconciliation is closing"));
    await Promise.allSettled(this.#operations.values());
    this.#dirty.clear();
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
      const inspect = this.#dirty.get(environmentId)!;
      this.#dirty.delete(environmentId);
      if (!this.#runners.isAvailable(environmentId)) continue;
      const desired = await this.#desired(environmentId);
      if (this.#lifetime.signal.aborted) return;
      const connectionGeneration = this.#runners.connectionGenerationFor(environmentId);
      if (connectionGeneration === undefined) continue;
      const catalogs = await this.#runners.reconcileHarnesses(
        environmentId,
        desired,
        this.#lifetime.signal,
        ...(inspect === "all"
          ? []
          : [desired.filter((harness) => inspect.has(harness.id)).map((harness) => harness.id)]),
      );
      if (this.#lifetime.signal.aborted) return;
      const current = await this.#desired(environmentId);
      if (this.#lifetime.signal.aborted) return;
      if (!sameHarnessDefinitions(desired, current)) {
        this.schedule(environmentId, inspect === "all" ? "all" : [...inspect]);
        continue;
      }
      await this.#catalogs.recordHarnessCatalogs({
        catalogs,
        environmentId,
        connectionGeneration,
        expectedRevisions: new Map(desired.map(({ id, runtimeRevision }) => [id, runtimeRevision])),
      });
    }
  }

  async #desired(environmentId: EnvironmentId): Promise<HarnessInspectionDefinitions> {
    return (await this.#catalogs.listHarnessInstances({ environmentIds: [environmentId] }))
      .filter((candidate) => candidate.enabled)
      .map(harnessInspectionDefinition);
  }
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
 * contradicts it. So the failure is treated as evidence and the environment is
 * re-inspected right then.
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
  readonly runners: HarnessCatalogInspector;
  readonly signal: AbortSignal;
}): Promise<void> {
  const { environmentId, failureCode } = options;
  if (failureCode !== harnessUsageLimitFailureCode) return;
  const harnesses = (
    await options.catalogs.listHarnessInstances({ environmentIds: [environmentId] })
  ).filter((harness) => harness.enabled);
  if (harnesses.length === 0) return;
  await inspectAndRecordHarnessCatalogs({
    catalogs: options.catalogs,
    environmentId,
    fresh: true,
    harnesses: harnesses.map(harnessInspectionDefinition),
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
 * Returns when the next catalog needs looking at, so the caller can arm a
 * deadline instead of polling.
 */
export async function reconcileHarnessCatalogs(options: {
  readonly catalogs: HarnessCatalogConvergenceStore;
  readonly connectedEnvironmentIds: readonly EnvironmentId[];
  readonly runners: HarnessCatalogInspector;
  readonly signal: AbortSignal;
  readonly now?: number;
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
  const lookAgain = (status: HarnessInstanceCatalog["status"], capturedAt: number) => {
    if (status === "ready") lookAgainAt(capturedAt + harnessCatalogMaxAgeMs);
    else if (status !== "authentication-required") lookAgainAt(capturedAt + harnessCatalogRetryMs);
  };
  for (const harness of harnesses) {
    if (!harness.enabled || harness.removedAt !== null || !connected.has(harness.environmentId)) {
      continue;
    }
    const record = captured.get(harness.id);
    const age = record ? now - record.capturedAt.getTime() : 0;
    if (
      !options.reinspect?.has(harness.id) &&
      record?.environmentId === harness.environmentId &&
      (record.catalog.status === "authentication-required" ||
        (age >= 0 &&
          age <
            (record.catalog.status === "ready" ? harnessCatalogMaxAgeMs : harnessCatalogRetryMs)))
    ) {
      lookAgain(record.catalog.status, record.capturedAt.getTime());
      continue;
    }
    const definitions = pending.get(harness.environmentId) ?? [];
    definitions.push(harnessInspectionDefinition(harness));
    pending.set(harness.environmentId, definitions);
  }
  const results = await Promise.allSettled(
    [...pending].map(([environmentId, definitions]) => {
      const capture = inspectAndRecordHarnessCatalogs({
        catalogs: options.catalogs,
        environmentId,
        // A missing durable observation may follow failed invalidation
        // recapture. Never restore the superseded answer from the live cache.
        fresh: true,
        harnesses: definitions,
        runners: options.runners,
        signal: options.signal,
      });
      return capture.then((catalogs) => {
        // Only a committed capture discharges a profile's debt.
        for (const catalog of catalogs) recorded.add(catalog.harnessInstanceId);
        options.onRecorded?.(catalogs.map(({ harnessInstanceId }) => harnessInstanceId));
        for (const catalog of catalogs) lookAgain(catalog.status, now);
        options.onCommitted?.(environmentId, catalogs);
      });
    }),
  );
  const failures = results.flatMap((result) =>
    result.status === "rejected" ? [result.reason] : [],
  );
  if (failures.length > 0) throw new AggregateError(failures, "AI model catalog refresh failed");
  return {
    staleAt: next.staleAt === null ? null : new Date(next.staleAt),
    inspected: recorded,
  };
}

export interface HarnessCatalogConvergence {
  /**
   * When a connected environment's catalog needs looking at again: a ready one
   * at thirty minutes old, any other unsettled answer thirty seconds after it
   * was recorded. Sign-in required waits for the person.
   */
  readonly staleAt: Date | null;
  /** The profiles whose capture this pass committed. */
  readonly inspected: ReadonlySet<HarnessInstanceId>;
}
