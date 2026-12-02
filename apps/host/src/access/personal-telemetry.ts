import {
  HostTelemetryPayloadSchema,
  bucketRunDurationMs,
  normalizeTelemetryAccessMode,
  normalizeTelemetryDriverKind,
  normalizeTelemetryProvider,
  type HostTelemetryPayload,
  type TelemetryFeature,
  type TelemetryRunOutcome,
  type TelemetryRunSurface,
} from "@opensteer/control-plane-protocol/telemetry";
import type { RunId } from "@opensteer/core";
import type { DatabaseSchema } from "@opensteer/database";
import type { Kysely } from "kysely";

export type PersonalTelemetryListener = (payload: HostTelemetryPayload) => void;

const maxTrackedRunIds = 10_000;

/**
 * In-memory coarse telemetry relay from a local Personal Host to an attached
 * Desktop supervisor. The Host itself never sends telemetry over the network:
 * when no Desktop supervisor is listening (tests, CLI, self-hosted team
 * servers), every call is a zero-cost no-op.
 *
 * Daily per-feature deduplication is owned by the Desktop telemetry service so
 * always-on Hosts emit fresh daily feature usage across UTC day rollovers.
 */
export class PersonalTelemetryRelay {
  readonly #listeners = new Set<PersonalTelemetryListener>();
  readonly #emittedRunIds = new Set<RunId>();
  readonly #linkedHarnesses = new Set<string>();
  #closed = false;

  hasListeners(): boolean {
    return !this.#closed && this.#listeners.size > 0;
  }

  subscribe(listener: PersonalTelemetryListener): () => void {
    if (this.#closed) return () => {};
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /**
   * Marks a run ID as emitted, returning false if it was already emitted by
   * this Host process so replays or duplicate reactions never double-count.
   */
  markRunEmitted(runId: RunId): boolean {
    if (this.#emittedRunIds.has(runId)) return false;
    if (this.#emittedRunIds.size >= maxTrackedRunIds) {
      const oldest = this.#emittedRunIds.values().next().value;
      if (oldest !== undefined) this.#emittedRunIds.delete(oldest);
    }
    this.#emittedRunIds.add(runId);
    return true;
  }

  /**
   * Marks a harness instance as linked once per Host process so creating and
   * immediately authenticating an isolated account does not double-count.
   */
  markHarnessLinked(harnessId: string): boolean {
    if (this.#linkedHarnesses.has(harnessId)) return false;
    if (this.#linkedHarnesses.size >= maxTrackedRunIds) {
      const oldest = this.#linkedHarnesses.values().next().value;
      if (oldest !== undefined) this.#linkedHarnesses.delete(oldest);
    }
    this.#linkedHarnesses.add(harnessId);
    return true;
  }

  emit(payload: HostTelemetryPayload): void {
    if (!this.hasListeners()) return;
    const parsed = HostTelemetryPayloadSchema.safeParse(payload);
    if (!parsed.success) return;
    for (const listener of this.#listeners) {
      try {
        listener(parsed.data);
      } catch {
        // Telemetry delivery must never disturb Host work.
      }
    }
  }

  emitFeature(feature: TelemetryFeature): void {
    this.emit({ name: "feature_used", properties: { feature } });
  }

  close(): void {
    this.#closed = true;
    this.#listeners.clear();
  }
}

export async function emitRunFinishedTelemetry(
  database: Kysely<DatabaseSchema>,
  relay: PersonalTelemetryRelay,
  runId: RunId,
  outcomeOverride?: TelemetryRunOutcome,
): Promise<void> {
  if (!relay.hasListeners()) return;
  const row = await database
    .selectFrom("runs")
    .innerJoin("threads", "threads.id", "runs.threadId")
    .leftJoin("harnessInstances", "harnessInstances.id", "runs.harnessInstanceId")
    .select([
      "runs.status",
      "runs.accessMode",
      "runs.startedAt",
      "runs.createdAt",
      "runs.completedAt",
      "runs.voiceSessionId",
      "runs.replyTarget",
      "runs.modelSelection",
      "threads.purpose",
      "harnessInstances.driverKind",
      "harnessInstances.sourceId",
    ])
    .where("runs.id", "=", runId)
    .executeTakeFirst();
  if (!row) return;

  const outcome: TelemetryRunOutcome | null =
    row.status === "completed" || row.status === "failed" || row.status === "interrupted"
      ? row.status
      : (outcomeOverride ?? null);
  if (!outcome) return;
  if (!relay.markRunEmitted(runId)) return;

  const startAt = row.startedAt ?? row.createdAt;
  const endAt = row.completedAt ?? new Date();
  const durationMs = Math.max(0, new Date(endAt).getTime() - new Date(startAt).getTime());
  const modelProvider =
    row.modelSelection &&
    typeof row.modelSelection === "object" &&
    "providerId" in row.modelSelection &&
    typeof row.modelSelection.providerId === "string"
      ? row.modelSelection.providerId
      : null;
  const driverKind = normalizeTelemetryDriverKind(row.driverKind);
  const provider = normalizeTelemetryProvider(modelProvider ?? row.sourceId, row.driverKind);
  const surface: TelemetryRunSurface =
    row.voiceSessionId !== null || row.purpose === "voice"
      ? "voice"
      : row.replyTarget !== null
        ? "messaging"
        : row.purpose === "background-job"
          ? "background-job"
          : row.purpose === "task"
            ? "task"
            : "other";

  relay.emit({
    name: "run_finished",
    properties: {
      accessMode: normalizeTelemetryAccessMode(row.accessMode),
      driverKind,
      durationBucket: bucketRunDurationMs(durationMs),
      outcome,
      provider,
      surface,
    },
  });

  if (surface === "voice") relay.emitFeature("voice");
  else if (surface === "messaging") relay.emitFeature("messaging");
  else if (surface === "background-job") relay.emitFeature("automation");
}
