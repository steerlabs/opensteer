import { describe, expect, it, vi } from "vitest";
import type { TelemetryBatchRequest } from "@opensteer/control-plane-protocol/telemetry";
import { PostHogTelemetryForwarder } from "./posthog-forwarder.js";

describe("PostHogTelemetryForwarder", () => {
  it("posts IP-stripped events to /batch/ with installId as distinct_id", async () => {
    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify({ status: 1 }), { status: 200 }),
    );
    const forwarder = new PostHogTelemetryForwarder({
      apiKey: "phc_test_key",
      host: new URL("https://us.i.posthog.com"),
      fetch: fetchMock as unknown as typeof fetch,
    });
    const batch: TelemetryBatchRequest = {
      schemaVersion: 1,
      installId: "f".repeat(32),
      appVersion: "0.1.219",
      releaseChannel: "stable",
      platform: "darwin",
      arch: "arm64",
      osVersion: "15.2",
      events: [
        {
          eventId: "11111111-1111-4111-8111-111111111111",
          occurredAt: "2026-12-02T20:00:00.000Z",
          name: "onboarding_step",
          properties: { step: "ai", action: "viewed" },
        },
      ],
    };

    await forwarder.forward(batch, batch.events);

    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0] as unknown as [URL, RequestInit];
    expect(url.toString()).toBe("https://us.i.posthog.com/batch/");
    expect(init.method).toBe("POST");
    expect(typeof init.body).toBe("string");
    const body = JSON.parse(init.body as string) as {
      api_key: string;
      batch: Array<{ event: string; distinct_id: string; properties: Record<string, unknown> }>;
    };
    expect(body.api_key).toBe("phc_test_key");
    expect(body.batch).toEqual([
      {
        uuid: "11111111-1111-4111-8111-111111111111",
        event: "onboarding_step",
        distinct_id: "f".repeat(32),
        timestamp: "2026-12-02T20:00:00.000Z",
        properties: {
          $insert_id: "11111111-1111-4111-8111-111111111111",
          $geoip_disable: true,
          $ip: null,
          app_version: "0.1.219",
          release_channel: "stable",
          platform: "darwin",
          arch: "arm64",
          os_version: "15.2",
          step: "ai",
          action: "viewed",
        },
      },
    ]);
  });

  it("throws when PostHog returns a non-OK status", async () => {
    const fetchMock = vi.fn(async () => new Response("error", { status: 503 }));
    const forwarder = new PostHogTelemetryForwarder({
      apiKey: "phc_test_key",
      host: new URL("https://us.i.posthog.com"),
      fetch: fetchMock as unknown as typeof fetch,
    });
    const batch: TelemetryBatchRequest = {
      schemaVersion: 1,
      installId: "f".repeat(32),
      appVersion: "0.1.219",
      releaseChannel: "stable",
      platform: "darwin",
      arch: "arm64",
      osVersion: "15.2",
      events: [
        {
          eventId: "11111111-1111-4111-8111-111111111111",
          occurredAt: "2026-12-02T20:00:00.000Z",
          name: "feature_used",
          properties: { feature: "browser" },
        },
      ],
    };

    await expect(forwarder.forward(batch, batch.events)).rejects.toThrow("HTTP 503");
  });
});
