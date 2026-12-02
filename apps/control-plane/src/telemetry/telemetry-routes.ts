import { createHmac, randomBytes } from "node:crypto";
import { isIP } from "node:net";
import {
  TelemetryBatchEnvelopeSchema,
  TelemetryBatchResponseSchema,
  TelemetryEventSchema,
  telemetryEventsPath,
  telemetryMaxBatchBytes,
  type TelemetryBatchRequest,
  type TelemetryEvent,
} from "@opensteer/control-plane-protocol/telemetry";
import type { FastifyInstance, FastifyRequest } from "fastify";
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

function isTrustedIngressProxyIp(address: string): boolean {
  const normalized = address.startsWith("::ffff:") ? address.slice("::ffff:".length) : address;
  if (normalized === "::1" || normalized === "127.0.0.1" || normalized.startsWith("127.")) {
    return true;
  }
  if (normalized.startsWith("10.") || normalized.startsWith("192.168.")) return true;
  if (normalized.startsWith("172.")) {
    const second = Number(normalized.split(".")[1]);
    return Number.isInteger(second) && second >= 16 && second <= 31;
  }
  // Google Cloud External HTTP(S) Load Balancer proxy ranges (35.191.0.0/16, 130.211.0.0/22).
  if (normalized.startsWith("35.191.")) return true;
  if (normalized.startsWith("130.211.")) {
    const third = Number(normalized.split(".")[2]);
    return Number.isInteger(third) && third >= 0 && third <= 3;
  }
  const lower = normalized.toLowerCase();
  return lower.startsWith("fc") || lower.startsWith("fd") || lower.startsWith("fe80:");
}

function requestSourceAddress(request: FastifyRequest): string | undefined {
  const peerIp = isIP(request.ip) !== 0 ? request.ip : undefined;
  // Only trust X-Forwarded-For when the direct TCP peer is a trusted private,
  // loopback, or GCP load-balancer proxy. Production accounts.opensteer.com
  // sits directly behind GKE Gateway (which replaces X-Forwarded-For with the
  // transport client IP) and edge-router (Caddy), never Cloudflare — so ignore
  // cf-connecting-ip and select the rightmost non-proxy hop.
  if (peerIp && isTrustedIngressProxyIp(peerIp)) {
    const forwarded = request.headers["x-forwarded-for"];
    const raw = Array.isArray(forwarded) ? forwarded.join(",") : forwarded;
    if (typeof raw === "string") {
      const hops = raw
        .split(",")
        .map((entry) => entry.trim())
        .filter((entry) => isIP(entry) !== 0);
      for (let index = hops.length - 1; index >= 0; index -= 1) {
        if (!isTrustedIngressProxyIp(hops[index]!)) return hops[index];
      }
      if (hops.length > 0) return hops[hops.length - 1];
    }
  }
  return peerIp;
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

  app.post(telemetryEventsPath, { bodyLimit: telemetryMaxBatchBytes }, async (request, reply) => {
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
  });
}
