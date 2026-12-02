import { describe, expect, it } from "vitest";
import {
  TelemetryBatchEnvelopeSchema,
  TelemetryBatchRequestSchema,
  TelemetryEventSchema,
  bucketBootDurationMs,
  bucketRunDurationMs,
  bucketTelemetryCount,
  coarseOsVersion,
  normalizeTelemetryConnectedAgentKind,
  normalizeTelemetryDriverKind,
  normalizeTelemetryProvider,
} from "./telemetry.js";

const validInstallId = "a".repeat(32);
const validEventId = "11111111-1111-4111-8111-111111111111";
const validOccurredAt = "2026-12-02T20:00:00.000Z";

describe("telemetry protocol schema", () => {
  it("accepts a valid strict batch of coarse events", () => {
    const parsed = TelemetryBatchRequestSchema.parse({
      schemaVersion: 1,
      installId: validInstallId,
      appVersion: "0.1.219",
      releaseChannel: "stable",
      platform: "darwin",
      arch: "arm64",
      osVersion: "15.2",
      events: [
        {
          eventId: validEventId,
          occurredAt: validOccurredAt,
          name: "app_started",
          properties: { firstLaunch: true, openedAtLogin: false },
        },
        {
          eventId: "22222222-2222-4222-8222-222222222222",
          occurredAt: validOccurredAt,
          name: "run_finished",
          properties: {
            accessMode: "full-access",
            driverKind: "claude",
            durationBucket: "5s_30s",
            outcome: "completed",
            provider: "anthropic",
            surface: "task",
          },
        },
      ],
    });

    expect(parsed.events).toHaveLength(2);
    expect(parsed.installId).toBe(validInstallId);
  });

  it("supports app_active, phonePaired, remote_approval, and envelope-only forward-compatible parsing", () => {
    const active = TelemetryEventSchema.parse({
      eventId: validEventId,
      occurredAt: validOccurredAt,
      name: "app_active",
      properties: {},
    });
    expect(active.name).toBe("app_active");

    const finished = TelemetryEventSchema.parse({
      eventId: validEventId,
      occurredAt: validOccurredAt,
      name: "onboarding_finished",
      properties: {
        aiReadyCountBucket: "1",
        permissionsGrantedCount: 2,
        phoneMode: "connect",
        phonePaired: true,
      },
    });
    expect(finished.name).toBe("onboarding_finished");
    if (finished.name === "onboarding_finished") {
      expect(finished.properties.phonePaired).toBe(true);
    }

    const approval = TelemetryEventSchema.parse({
      eventId: validEventId,
      occurredAt: validOccurredAt,
      name: "feature_used",
      properties: { feature: "remote_approval" },
    });
    expect(approval.name).toBe("feature_used");
    if (approval.name === "feature_used") {
      expect(approval.properties.feature).toBe("remote_approval");
    }

    const envelope = TelemetryBatchEnvelopeSchema.parse({
      schemaVersion: 1,
      installId: validInstallId,
      appVersion: "0.2.0",
      releaseChannel: "stable",
      platform: "darwin",
      arch: "arm64",
      osVersion: "15.2",
      events: [
        {
          eventId: validEventId,
          occurredAt: validOccurredAt,
          name: "future_event",
          properties: { flag: true },
        },
      ],
    });
    expect(envelope.events).toHaveLength(1);
    expect(TelemetryEventSchema.safeParse(envelope.events[0]).success).toBe(false);
  });

  it("rejects unknown fields on both the batch envelope and event properties", () => {
    expect(() =>
      TelemetryBatchRequestSchema.parse({
        schemaVersion: 1,
        installId: validInstallId,
        appVersion: "0.1.219",
        releaseChannel: "stable",
        platform: "darwin",
        arch: "arm64",
        osVersion: "15.2",
        email: "user@example.com",
        events: [
          {
            eventId: validEventId,
            occurredAt: validOccurredAt,
            name: "app_started",
            properties: { firstLaunch: true, openedAtLogin: false },
          },
        ],
      }),
    ).toThrow();

    expect(() =>
      TelemetryEventSchema.parse({
        eventId: validEventId,
        occurredAt: validOccurredAt,
        name: "runtime_error",
        properties: {
          component: "desktop",
          code: "startup_failed",
          stack: "/Users/alice/secret.ts:12",
        },
      }),
    ).toThrow();
  });

  it("rejects malformed install IDs, build-level OS versions, and oversized batches", () => {
    expect(() =>
      TelemetryBatchRequestSchema.parse({
        schemaVersion: 1,
        installId: "not-a-32-char-hex-hash",
        appVersion: "0.1.219",
        releaseChannel: "stable",
        platform: "darwin",
        arch: "arm64",
        osVersion: "15.2",
        events: [
          {
            eventId: validEventId,
            occurredAt: validOccurredAt,
            name: "feature_used",
            properties: { feature: "browser" },
          },
        ],
      }),
    ).toThrow();

    expect(() =>
      TelemetryBatchRequestSchema.parse({
        schemaVersion: 1,
        installId: validInstallId,
        appVersion: "0.1.219",
        releaseChannel: "stable",
        platform: "darwin",
        arch: "arm64",
        osVersion: "15.2.1-24C101",
        events: [
          {
            eventId: validEventId,
            occurredAt: validOccurredAt,
            name: "feature_used",
            properties: { feature: "browser" },
          },
        ],
      }),
    ).toThrow();

    expect(() =>
      TelemetryBatchRequestSchema.parse({
        schemaVersion: 1,
        installId: validInstallId,
        appVersion: "0.1.219",
        releaseChannel: "stable",
        platform: "darwin",
        arch: "arm64",
        osVersion: "15.2",
        events: Array.from({ length: 51 }, (_, index) => ({
          eventId: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
          occurredAt: validOccurredAt,
          name: "feature_used" as const,
          properties: { feature: "browser" as const },
        })),
      }),
    ).toThrow();
  });

  it("normalizes drivers, providers, connected agents, OS versions, and duration buckets", () => {
    expect(normalizeTelemetryDriverKind("Claude")).toBe("claude");
    expect(normalizeTelemetryDriverKind("unknown-engine")).toBe("other");

    expect(normalizeTelemetryProvider("anthropic")).toBe("anthropic");
    expect(normalizeTelemetryProvider("github-copilot")).toBe("github");
    expect(normalizeTelemetryProvider("compatible-endpoint")).toBe("local");
    expect(normalizeTelemetryProvider("omlx")).toBe("local");
    expect(normalizeTelemetryProvider(undefined, "codex")).toBe("openai");
    expect(normalizeTelemetryProvider("custom-corp-gateway")).toBe("other");

    expect(normalizeTelemetryConnectedAgentKind("ChatGPT Desktop")).toBe("chatgpt");
    expect(normalizeTelemetryConnectedAgentKind("Claude")).toBe("claude");
    expect(normalizeTelemetryConnectedAgentKind("Cursor")).toBe("cursor");
    expect(normalizeTelemetryConnectedAgentKind("My Internal Agent")).toBe("custom_mcp");
    expect(normalizeTelemetryConnectedAgentKind("")).toBe("other");

    expect(coarseOsVersion("15.2.1 (24C101)")).toBe("15.2");
    expect(coarseOsVersion("24.3.0")).toBe("24.3");
    expect(coarseOsVersion("invalid")).toBe("0.0");

    expect(bucketBootDurationMs(500)).toBe("lt_2s");
    expect(bucketBootDurationMs(3_500)).toBe("2s_5s");
    expect(bucketBootDurationMs(9_000)).toBe("5s_15s");
    expect(bucketBootDurationMs(35_000)).toBe("15s_60s");
    expect(bucketBootDurationMs(90_000)).toBe("gt_60s");

    expect(bucketRunDurationMs(1_000)).toBe("lt_5s");
    expect(bucketRunDurationMs(12_000)).toBe("5s_30s");
    expect(bucketRunDurationMs(65_000)).toBe("30s_2m");
    expect(bucketRunDurationMs(300_000)).toBe("2m_10m");
    expect(bucketRunDurationMs(900_000)).toBe("gt_10m");

    expect(bucketTelemetryCount(0)).toBe("0");
    expect(bucketTelemetryCount(1)).toBe("1");
    expect(bucketTelemetryCount(4)).toBe("2_plus");
  });
});
