/** Effect-only host lifecycle. These privileged operations are not mounted on the SDK HTTP API. */
import { Context, Data, Effect } from "effect";
import type { ScheduledRun } from "./schedules.ts";
import type { AppId, OwnerId, StorageError, VersionId } from "./shared.ts";

/** Authorize the saved actor against current product membership and app/account access before every dispatch. */
export interface ScheduleAuthority {
  readonly app: AppId;
  readonly owner: OwnerId;
  /** The schedule's actor; null for an app schedule, which an app manager enabled for the app. */
  readonly actor: string | null;
  readonly phase: "start" | "resume";
}
export interface ScheduleInvocation {
  readonly run: ScheduledRun;
  readonly version: VersionId;
  readonly tool: string;
  readonly input: unknown;
  /** An accepted approval already held in the engine when the Home adopted schedule admission. */
  readonly approvedLegacyRun?: true;
}

/** Product-owned admission around the SDK's normal scheduled tool dispatch. */
export interface ScheduleDispatch {
  readonly decided: (
    runs: readonly Pick<ScheduledRun, "id" | "app" | "name">[],
  ) => Effect.Effect<readonly string[], StorageError>;
  readonly execute: <A, E, R>(
    invocation: ScheduleInvocation,
    operation: Effect.Effect<A, E, R>,
  ) => Effect.Effect<
    | { readonly status: "ran"; readonly response: A }
    | { readonly status: "wait" | "decline" | "denied" | "stale" },
    E | StorageError,
    R
  >;
  readonly settled: (run: ScheduledRun) => Effect.Effect<void, StorageError>;
}

export class ScheduleAccessRevoked extends Data.TaggedError("ScheduleAccessRevoked") {}
/** A host owns the named runner for its whole lifetime. Recovery requires the old runner to have stopped. */
export interface ScheduleDispatcher {
  readonly tick: (options: {
    readonly runner: string;
    readonly maxCandidates: number;
    readonly dispatch?: ScheduleDispatch;
    readonly authorize: (target: ScheduleAuthority) => Effect.Effect<void, Error>;
    /** Host-owned admission gate. Skip the effect when full, leaving the occurrence unclaimed for the next wake. */
    readonly execute: (
      operation: Effect.Effect<void, StorageError>,
    ) => Effect.Effect<void, StorageError>;
  }) => Effect.Effect<void, StorageError>;
  readonly recover: (
    runner: string,
    dispatch?: ScheduleDispatch,
  ) => Effect.Effect<void, StorageError>;
  readonly nextWake: Effect.Effect<Date | null, StorageError>;
}

/** Optional host observer runs after a terminal transition commits, without payloads or credentials. */
export const ScheduleObservation = Context.Reference<{
  readonly completed: (
    run: Pick<
      ScheduledRun,
      "id" | "scheduleId" | "app" | "owner" | "status" | "startedAt" | "finishedAt"
    >,
  ) => Effect.Effect<void>;
}>("pluginEngine/ScheduleObservation", { defaultValue: () => ({ completed: () => Effect.void }) });
