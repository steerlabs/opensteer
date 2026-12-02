import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  telemetryEventsPath,
  type TelemetryBatchRequest,
} from "@opensteer/control-plane-protocol/telemetry";
import {
  registerTelemetryRoutes,
  type TelemetryIngestStore,
  type TelemetryRouteDependencies,
} from "./telemetry-routes.js";

function validBatch(overrides: Partial<TelemetryBatchRequest> = {}): TelemetryBatchRequest {
  return {
    schemaVersion: 1,
    installId: "a".repeat(32),
    appVersion: "0.1.219",
    releaseChannel: "stable",
    platform: "darwin",
    arch: "arm64",
    osVersion: "15.2",
    events: [
      {
        eventId: "11111111-1111-4111-8111-111111111111",
        occurredAt: "2026-12-02T20:00:00.000Z",
        name: "app_started",
        properties: { firstLaunch: true, openedAtLogin: false },
      },
    ],
    ...overrides,
  };
}

function buildTestServer(options: TelemetryRouteDependencies) {
  const app = Fastify({ logger: false });
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof z.ZodError) {
      void reply
        .status(400)
        .send({ error: { code: "bad_request", message: "Request is invalid" } });
      return;
    }
    void reply.status(500).send({ error: { code: "internal", message: "Internal error" } });
  });
  registerTelemetryRoutes(app, options);
  return app;
}

describe("control-plane telemetry routes", () => {
  const apps: Array<ReturnType<typeof buildTestServer>> = [];

  afterEach(async () => {
    await Promise.all(apps.splice(0).map((app) => app.close()));
  });

  it("accepts a valid batch, forwards only newly inserted events, and sets no-store", async () => {
    const seen = new Set<string>();
    const store: TelemetryIngestStore = {
      async ingestBatch(batch) {
        const insertedEvents = batch.events.filter((event) => {
          if (seen.has(event.eventId)) return false;
          seen.add(event.eventId);
          return true;
        });
        return { accepted: insertedEvents.length, insertedEvents };
      },
    };
    const forward = vi.fn(async () => undefined);
    const app = buildTestServer({ store, forwarder: { forward } });
    apps.push(app);

    const first = await app.inject({
      method: "POST",
      url: telemetryEventsPath,
      payload: validBatch(),
    });
    expect(first.statusCode).toBe(202);
    expect(first.headers["cache-control"]).toBe("no-store");
    expect(first.json()).toEqual({ accepted: 1 });
    expect(forward).toHaveBeenCalledTimes(1);

    const replay = await app.inject({
      method: "POST",
      url: telemetryEventsPath,
      payload: validBatch(),
    });
    expect(replay.statusCode).toBe(202);
    expect(replay.json()).toEqual({ accepted: 0 });
    expect(forward).toHaveBeenCalledTimes(1);
  });

  it("validates per event so unknown future events do not drop valid events in the same batch", async () => {
    const received: TelemetryBatchRequest[] = [];
    const store: TelemetryIngestStore = {
      async ingestBatch(batch) {
        received.push(batch);
        return { accepted: batch.events.length, insertedEvents: batch.events };
      },
    };
    const app = buildTestServer({ store });
    apps.push(app);

    const response = await app.inject({
      method: "POST",
      url: telemetryEventsPath,
      payload: {
        ...validBatch(),
        events: [
          {
            eventId: "11111111-1111-4111-8111-111111111111",
            occurredAt: "2026-12-02T20:00:00.000Z",
            name: "app_active",
            properties: {},
          },
          {
            eventId: "22222222-2222-4222-8222-222222222222",
            occurredAt: "2026-12-02T20:00:01.000Z",
            name: "future_event_from_newer_client",
            properties: { version: 2 },
          },
        ],
      },
    });
    expect(response.statusCode).toBe(202);
    expect(response.json()).toEqual({ accepted: 1 });
    expect(received).toHaveLength(1);
    expect(received[0]!.events.map((event) => event.name)).toEqual(["app_active"]);
  });

  it("rejects batches containing only invalid or PII events with 400", async () => {
    const ingestBatch = vi.fn();
    const app = buildTestServer({ store: { ingestBatch } });
    apps.push(app);

    const response = await app.inject({
      method: "POST",
      url: telemetryEventsPath,
      payload: {
        ...validBatch(),
        events: [
          {
            eventId: "11111111-1111-4111-8111-111111111111",
            occurredAt: "2026-12-02T20:00:00.000Z",
            name: "app_started",
            properties: {
              firstLaunch: true,
              openedAtLogin: false,
              prompt: "do not store me",
            },
          },
        ],
      },
    });
    expect(response.statusCode).toBe(400);
    expect(ingestBatch).not.toHaveBeenCalled();
  });

  it("does not fail ingest when the optional PostHog forwarder rejects", async () => {
    const store: TelemetryIngestStore = {
      async ingestBatch(batch) {
        return { accepted: batch.events.length, insertedEvents: batch.events };
      },
    };
    const onForwardError = vi.fn();
    const forwardError = new Error("upstream unavailable");
    const app = buildTestServer({
      store,
      forwarder: {
        async forward() {
          throw forwardError;
        },
      },
      onForwardError,
    });
    apps.push(app);

    const response = await app.inject({
      method: "POST",
      url: telemetryEventsPath,
      payload: validBatch(),
    });
    expect(response.statusCode).toBe(202);
    expect(response.json()).toEqual({ accepted: 1 });
    await Promise.resolve();
    expect(onForwardError).toHaveBeenCalledWith(forwardError);
  });

  it("rate limits per installId, per source IP across forged installIds, and daily row budget", async () => {
    let nowMs = Date.parse("2026-12-02T20:00:00.000Z");
    const store: TelemetryIngestStore = {
      async ingestBatch(batch) {
        return { accepted: batch.events.length, insertedEvents: batch.events };
      },
    };
    const app = buildTestServer({
      store,
      now: () => new Date(nowMs),
      limits: {
        maxBatchesPerInstallPerWindow: 2,
        maxBatchesPerSourcePerWindow: 3,
        maxGlobalBatchesPerWindow: 100,
        maxDailyEventsPerReplica: 4,
      },
    });
    apps.push(app);

    // Same installId hits its per-install limit of 2.
    for (let i = 0; i < 2; i += 1) {
      const response = await app.inject({
        method: "POST",
        url: telemetryEventsPath,
        headers: { "x-forwarded-for": "198.51.100.10" },
        payload: validBatch({ installId: "a".repeat(32) }),
      });
      expect(response.statusCode).toBe(202);
    }
    const installLimited = await app.inject({
      method: "POST",
      url: telemetryEventsPath,
      headers: { "x-forwarded-for": "198.51.100.10" },
      payload: validBatch({ installId: "a".repeat(32) }),
    });
    expect(installLimited.statusCode).toBe(429);

    // A different installId from the same IP gets one more batch, then hits per-source cap of 3.
    const sameIpOtherInstall = await app.inject({
      method: "POST",
      url: telemetryEventsPath,
      headers: { "x-forwarded-for": "198.51.100.10" },
      payload: validBatch({ installId: "b".repeat(32) }),
    });
    expect(sameIpOtherInstall.statusCode).toBe(202);

    const sourceLimited = await app.inject({
      method: "POST",
      url: telemetryEventsPath,
      headers: { "x-forwarded-for": "198.51.100.10" },
      payload: validBatch({ installId: "c".repeat(32) }),
    });
    expect(sourceLimited.statusCode).toBe(429);

    // A fresh source IP gets one more batch (4th total event today), then daily cap of 4 blocks.
    const otherIp = await app.inject({
      method: "POST",
      url: telemetryEventsPath,
      headers: { "x-forwarded-for": "198.51.100.11" },
      payload: validBatch({ installId: "d".repeat(32) }),
    });
    expect(otherIp.statusCode).toBe(202);

    const dailyBudgetLimited = await app.inject({
      method: "POST",
      url: telemetryEventsPath,
      headers: { "x-forwarded-for": "198.51.100.12" },
      payload: validBatch({ installId: "e".repeat(32) }),
    });
    expect(dailyBudgetLimited.statusCode).toBe(429);

    // Advancing to the next UTC day resets both the sliding window and daily budget.
    nowMs = Date.parse("2026-12-03T00:00:01.000Z");
    const nextDay = await app.inject({
      method: "POST",
      url: telemetryEventsPath,
      headers: { "x-forwarded-for": "198.51.100.10" },
      payload: validBatch({ installId: "a".repeat(32) }),
    });
    expect(nextDay.statusCode).toBe(202);
  });

  it("ignores spoofed proxy headers and cf-connecting-ip while trusting GKE Gateway/Caddy X-Forwarded-For", async () => {
    const store: TelemetryIngestStore = {
      async ingestBatch(batch) {
        return { accepted: batch.events.length, insertedEvents: batch.events };
      },
    };
    const app = buildTestServer({
      store,
      limits: {
        maxBatchesPerInstallPerWindow: 10,
        maxBatchesPerSourcePerWindow: 2,
        maxGlobalBatchesPerWindow: 100,
        maxDailyEventsPerReplica: 100,
      },
    });
    apps.push(app);

    // Direct public client rotating x-forwarded-for is still limited by its real peer IP.
    for (let i = 0; i < 2; i += 1) {
      const response = await app.inject({
        method: "POST",
        url: telemetryEventsPath,
        remoteAddress: "203.0.113.55",
        headers: { "x-forwarded-for": `198.51.100.${i + 1}` },
        payload: validBatch({ installId: `${i}`.repeat(32) }),
      });
      expect(response.statusCode).toBe(202);
    }
    const spoofedBlocked = await app.inject({
      method: "POST",
      url: telemetryEventsPath,
      remoteAddress: "203.0.113.55",
      headers: { "x-forwarded-for": "198.51.100.99" },
      payload: validBatch({ installId: "9".repeat(32) }),
    });
    expect(spoofedBlocked.statusCode).toBe(429);

    // Even behind edge-router (RFC1918 peer), a client rotating cf-connecting-ip cannot bypass
    // per-source limits: X-Forwarded-For from GKE Gateway + Caddy is the sole source of truth.
    for (let i = 0; i < 2; i += 1) {
      const response = await app.inject({
        method: "POST",
        url: telemetryEventsPath,
        remoteAddress: "10.10.1.12",
        headers: {
          "cf-connecting-ip": `198.51.100.${100 + i}`,
          "x-forwarded-for": "198.51.100.44, 10.10.1.5",
        },
        payload: validBatch({ installId: `${i + 2}`.repeat(32) }),
      });
      expect(response.statusCode).toBe(202);
    }
    const cfSpoofBlocked = await app.inject({
      method: "POST",
      url: telemetryEventsPath,
      remoteAddress: "10.10.1.12",
      headers: {
        "cf-connecting-ip": "198.51.100.199",
        "x-forwarded-for": "198.51.100.44, 10.10.1.5",
      },
      payload: validBatch({ installId: "8".repeat(32) }),
    });
    expect(cfSpoofBlocked.statusCode).toBe(429);

    // Distinct clients forwarded by a trusted GCP proxy peer get independent buckets,
    // and spoofed left-side hops in X-Forwarded-For are ignored in favor of the rightmost public hop.
    for (let i = 0; i < 3; i += 1) {
      const response = await app.inject({
        method: "POST",
        url: telemetryEventsPath,
        remoteAddress: "35.191.1.10",
        headers: { "x-forwarded-for": `198.51.100.1, 198.51.100.${20 + i}, 10.10.1.5` },
        payload: validBatch({ installId: `${i + 4}`.repeat(32) }),
      });
      expect(response.statusCode).toBe(202);
    }
  });
});
