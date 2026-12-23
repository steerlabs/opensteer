import {
  telemetryRetentionDays,
  type TelemetryBatchRequest,
  type TelemetryEvent,
} from "@opensteer/control-plane-protocol/telemetry";
import { sql, type Kysely } from "kysely";
import type { ControlPlaneDatabaseSchema } from "../database/schema.js";

const maxEventPastAgeMs = 30 * 24 * 60 * 60 * 1_000;
const maxEventFutureSkewMs = 5 * 60 * 1_000;
const dayMs = 24 * 60 * 60 * 1_000;

export interface IngestedTelemetryBatch {
  readonly accepted: number;
  readonly insertedEvents: readonly TelemetryEvent[];
}

export class ControlPlaneTelemetryStore {
  readonly #database: Kysely<ControlPlaneDatabaseSchema>;

  constructor(database: Kysely<ControlPlaneDatabaseSchema>) {
    this.#database = database;
  }

  async ingestBatch(
    batch: TelemetryBatchRequest,
    now: Date = new Date(),
  ): Promise<IngestedTelemetryBatch> {
    const receivedAt = now;
    const prepared = batch.events.map((event) => {
      const occurredAt = clampOccurredAt(event.occurredAt, receivedAt);
      return {
        clampedEvent: { ...event, occurredAt: occurredAt.toISOString() },
        row: {
          eventId: event.eventId,
          installId: batch.installId,
          eventName: event.name,
          appVersion: batch.appVersion,
          releaseChannel: batch.releaseChannel,
          platform: batch.platform,
          arch: batch.arch,
          osVersion: batch.osVersion,
          properties: JSON.stringify(event.properties),
          occurredAt,
          receivedAt,
        },
      };
    });

    const inserted = await this.#database
      .insertInto("telemetryEvents")
      .values(prepared.map((entry) => entry.row))
      .onConflict((oc) => oc.column("eventId").doNothing())
      .returning("eventId")
      .execute();

    const insertedIds = new Set(inserted.map((row) => row.eventId));
    const insertedEvents = prepared
      .filter((entry) => insertedIds.has(entry.clampedEvent.eventId))
      .map((entry) => entry.clampedEvent);
    return { accepted: inserted.length, insertedEvents };
  }

  async purgeExpired(
    now: Date = new Date(),
    retentionDays: number = telemetryRetentionDays,
    batchLimit = 5_000,
  ): Promise<number> {
    const cutoff = new Date(now.getTime() - retentionDays * dayMs);
    return this.#database.transaction().execute(async (tx) => {
      const expired = await tx
        .selectFrom("telemetryEvents")
        .select("eventId")
        .where("receivedAt", "<", cutoff)
        .orderBy("receivedAt")
        .orderBy("eventId")
        .limit(batchLimit)
        // FOR UPDATE: concurrent retention sweeps delete the oldest batch first.
        .forUpdate()
        .execute();
      if (!expired.length) return 0;
      const result = await tx
        .deleteFrom("telemetryEvents")
        .where(sql<boolean>`event_id = any(${expired.map(({ eventId }) => eventId)}::uuid[])`)
        .executeTakeFirst();
      return Number(result.numDeletedRows);
    });
  }
}

export function clampOccurredAt(occurredAtIso: string, now: Date): Date {
  const parsed = new Date(occurredAtIso);
  const minMs = now.getTime() - maxEventPastAgeMs;
  const maxMs = now.getTime() + maxEventFutureSkewMs;
  const clampedMs = Math.min(maxMs, Math.max(minMs, parsed.getTime()));
  return new Date(clampedMs);
}
