import { createHmac, randomBytes } from "node:crypto";
import { requestSourceAddress } from "../server/request-source-address.js";
import {
  TelemetryBatchEnvelopeSchema,
  TelemetryBatchResponseSchema,
  TelemetryEventSchema,
  telemetryEventsPath,
  telemetryMaxBatchBytes,
  type TelemetryBatchRequest,
  type TelemetryEvent,
} from "@opensteer/control-plane-protocol/telemetry";
import type { FastifyInstance } from "fastify";
import type { TelemetryForwarder } from "./posthog-forwarder.js";
import type { IngestedTelemetryBatch } from "./telemetry-store.js";

const rateWindowMs = 10 * 60 * 1_000;
const keyRotationMs = 60 * 60 * 1_000;
const maxBatchesPerInstallPerWindow = 40;
const maxBatchesPerSourcePerWindow = 60;
const maxTrackedKeys = 20_000;
const maxGlobalBatchesPerWindow = 1_000;
const maxDailyEventsPerReplica = 100_000;

export interface TelemetryIngestStore {
  ingestBatch(batch: TelemetryBatchRequest, now?: Date): Promise<IngestedTelemetryBatch>;
}

export interface TelemetryRouteDependencies {
  readonly store: TelemetryIngestStore;
  readonly forwarder?: TelemetryForwarder;
  readonly now?: () => Date;
  readonly onForwardError?: (error: unknown) => void;
  readonly limits?: {
    readonly maxBatchesPerInstallPerWindow?: number;
    readonly maxBatchesPerSourcePerWindow?: number;
    readonly maxGlobalBatchesPerWindow?: number;
    readonly maxDailyEventsPerReplica?: number;
  };
}

class KeyedWindowCounter {
  readonly #entries = new Map<string, number[]>();
  readonly #limit: number;

  constructor(limit: number) {
    this.#limit = limit;
  }

  hasCapacity(key: string, nowMs: number): boolean {
    const cutoff = nowMs - rateWindowMs;
    const timestamps = this.#entries.get(key);
    if (!timestamps) return true;
    let drop = 0;
    while (drop < timestamps.length && timestamps[drop]! <= cutoff) drop += 1;
    if (drop > 0) timestamps.splice(0, drop);
    return timestamps.length < this.#limit;
  }

  record(key: string, nowMs: number): void {
    const timestamps = this.#entries.get(key);
    if (timestamps) {
      timestamps.push(nowMs);
      return;
    }
    const cutoff = nowMs - rateWindowMs;
    if (this.#entries.size >= maxTrackedKeys) {
      this.#evictExpired(cutoff);
      if (this.#entries.size >= maxTrackedKeys) {
        const oldest = this.#entries.keys().next().value;
        if (oldest !== undefined) this.#entries.delete(oldest);
      }
    }
    this.#entries.set(key, [nowMs]);
  }

  clear(): void {
    this.#entries.clear();
  }

  #evictExpired(cutoff: number): void {
    for (const [key, timestamps] of this.#entries) {
      if (timestamps.length === 0 || timestamps[timestamps.length - 1]! <= cutoff) {
        this.#entries.delete(key);
      }
    }
  }
}

/**
 * Protects the Account database from abuse without ever storing or logging raw
 * IP addresses: source IPs are keyed via an ephemeral in-memory HMAC rotated
 * hourly, alongside per-install, global sliding-window, and daily row caps.
 */
class TelemetryRateLimiter {
  readonly #perInstall: KeyedWindowCounter;
  readonly #perSource: KeyedWindowCounter;
  readonly #globalWindow: number[] = [];
  readonly #maxGlobalBatches: number;
  readonly #maxDailyEvents: number;
  #hmacKey = randomBytes(32);
  #keyCreatedAtMs = 0;
  #dailyBucket = "";
  #dailyEvents = 0;

  constructor(limits: TelemetryRouteDependencies["limits"] = {}) {
    this.#perInstall = new KeyedWindowCounter(
      limits.maxBatchesPerInstallPerWindow ?? maxBatchesPerInstallPerWindow,
    );
    this.#perSource = new KeyedWindowCounter(
      limits.maxBatchesPerSourcePerWindow ?? maxBatchesPerSourcePerWindow,
    );
    this.#maxGlobalBatches = limits.maxGlobalBatchesPerWindow ?? maxGlobalBatchesPerWindow;
    this.#maxDailyEvents = limits.maxDailyEventsPerReplica ?? maxDailyEventsPerReplica;
  }

  allow(input: {
    readonly installId: string;
    readonly sourceAddress: string | undefined;
    readonly eventCount: number;
    readonly now: Date;
  }): boolean {
    const nowMs = input.now.getTime();
    const dayKey = input.now.toISOString().slice(0, 10);
    if (this.#dailyBucket !== dayKey) {
      this.#dailyBucket = dayKey;
      this.#dailyEvents = 0;
    }
    if (this.#dailyEvents + input.eventCount > this.#maxDailyEvents) return false;

    const cutoff = nowMs - rateWindowMs;
    let drop = 0;
    while (drop < this.#globalWindow.length && this.#globalWindow[drop]! <= cutoff) drop += 1;
    if (drop > 0) this.#globalWindow.splice(0, drop);
    if (this.#globalWindow.length >= this.#maxGlobalBatches) return false;

    const sourceKey = input.sourceAddress
      ? this.#ephemeralSourceKey(input.sourceAddress, nowMs)
      : undefined;
    if (sourceKey && !this.#perSource.hasCapacity(sourceKey, nowMs)) return false;
    if (!this.#perInstall.hasCapacity(input.installId, nowMs)) return false;

    if (sourceKey) this.#perSource.record(sourceKey, nowMs);
    this.#perInstall.record(input.installId, nowMs);
    this.#globalWindow.push(nowMs);
    this.#dailyEvents += input.eventCount;
    return true;
  }

  #ephemeralSourceKey(sourceAddress: string, nowMs: number): string {
    if (this.#keyCreatedAtMs === 0 || nowMs - this.#keyCreatedAtMs >= keyRotationMs) {
      this.#hmacKey = randomBytes(32);
      this.#keyCreatedAtMs = nowMs;
      this.#perSource.clear();
    }
    return createHmac("sha256", this.#hmacKey).update(sourceAddress).digest("hex").slice(0, 16);
  }
}

/**
 * Anonymous telemetry ingest endpoint. Validates the envelope strictly and
 * validates each event individually so forward-compatible desktop releases do
 * not lose valid events when adding a new event type. Never stores IP
 * addresses, User-Agent, cookies, or authorization headers.
 */
export function registerTelemetryRoutes(
  app: FastifyInstance,
  dependencies: TelemetryRouteDependencies,
): void {
  const rateLimiter = new TelemetryRateLimiter(dependencies.limits);
  const now = dependencies.now ?? (() => new Date());

  app.post(
    telemetryEventsPath,
    { config: { browser: "action" }, bodyLimit: telemetryMaxBatchBytes },
    async (request, reply) => {
      const envelope = TelemetryBatchEnvelopeSchema.parse(request.body);
      const validEvents: TelemetryEvent[] = [];
      for (const candidate of envelope.events) {
        const parsed = TelemetryEventSchema.safeParse(candidate);
        if (parsed.success) validEvents.push(parsed.data);
      }
      if (validEvents.length === 0) {
        void reply.code(400).header("cache-control", "no-store");
        return { error: { code: "bad_request", message: "Request is invalid" } };
      }

      const batch: TelemetryBatchRequest = { ...envelope, events: validEvents };
      const current = now();
      if (
        !rateLimiter.allow({
          installId: batch.installId,
          sourceAddress: requestSourceAddress(request),
          eventCount: batch.events.length,
          now: current,
        })
      ) {
        void reply.code(429).header("cache-control", "no-store");
        return { error: { code: "rate_limited", message: "Too many telemetry batches" } };
      }

      const ingested = await dependencies.store.ingestBatch(batch, current);
      if (dependencies.forwarder && ingested.insertedEvents.length > 0) {
        void dependencies.forwarder
          .forward(batch, ingested.insertedEvents)
          .catch((error: unknown) => {
            if (dependencies.onForwardError) dependencies.onForwardError(error);
            else request.log.warn({ err: error }, "Telemetry sink forward failed");
          });
      }

      void reply.code(202).header("cache-control", "no-store");
      return TelemetryBatchResponseSchema.parse({ accepted: ingested.accepted });
    },
  );
}
