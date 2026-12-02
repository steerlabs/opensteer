import Fastify from "fastify";
import websocket from "@fastify/websocket";
import WebSocket from "ws";
import { once } from "node:events";
import { createId } from "@opensteer/core";
import type { DatabaseSchema } from "@opensteer/database";
import { apiVersionHeaders } from "@opensteer/deployment-authority";
import { DesktopSupervisorOutputSchema } from "@opensteer/protocol/desktop-supervisor";
import { withTimeout } from "@opensteer/shared/withTimeout";
import type { Kysely } from "kysely";
import { describe, expect, it, vi } from "vitest";
import { LocalBootstrapService } from "../runtime/local-bootstrap.js";
import { installPersonalVersionGate } from "../server/host-api-registration.js";
import type { PersonalRemoteAdministration } from "./personal-remote-administration.js";
import { registerPersonalRemoteExecutor } from "./personal-remote-administration-routes.js";
import { PersonalTelemetryRelay, emitRunFinishedTelemetry } from "./personal-telemetry.js";

function mockRunDatabase(
  row:
    | {
        readonly status: string;
        readonly accessMode: string;
        readonly startedAt: Date | null;
        readonly createdAt: Date;
        readonly completedAt: Date | null;
        readonly voiceSessionId: string | null;
        readonly replyTarget: unknown;
        readonly modelSelection: unknown;
        readonly purpose: string;
        readonly driverKind: string | null;
        readonly sourceId: string | null;
      }
    | undefined,
): Kysely<DatabaseSchema> {
  const query = {
    innerJoin: () => query,
    leftJoin: () => query,
    select: () => query,
    where: () => query,
    executeTakeFirst: async () => row,
  };
  return {
    selectFrom: () => query,
  } as unknown as Kysely<DatabaseSchema>;
}

describe("PersonalTelemetryRelay", () => {
  it("forwards every feature_used call so Desktop owns daily deduplication, isolates listener errors, and deduplicates runs by runId", () => {
    const relay = new PersonalTelemetryRelay();
    const seen: unknown[] = [];

    expect(relay.hasListeners()).toBe(false);
    relay.emitFeature("browser");

    const unsubscribeBroken = relay.subscribe(() => {
      throw new Error("boom");
    });
    const unsubscribe = relay.subscribe((payload) => {
      seen.push(payload);
    });
    expect(relay.hasListeners()).toBe(true);

    relay.emitFeature("browser");
    relay.emitFeature("browser");
    relay.emit({
      name: "ai_account_linked",
      properties: { driverKind: "claude", provider: "anthropic", stateKind: "ambient" },
    });

    expect(seen).toEqual([
      { name: "feature_used", properties: { feature: "browser" } },
      { name: "feature_used", properties: { feature: "browser" } },
      {
        name: "ai_account_linked",
        properties: { driverKind: "claude", provider: "anthropic", stateKind: "ambient" },
      },
    ]);

    const runId = createId("run");
    expect(relay.markRunEmitted(runId)).toBe(true);
    expect(relay.markRunEmitted(runId)).toBe(false);

    unsubscribeBroken();
    unsubscribe();
    expect(relay.hasListeners()).toBe(false);
    relay.close();
    expect(relay.hasListeners()).toBe(false);
  });

  it("emits run_finished from durable run rows with surface, provider, duration, and once-per-runId deduplication", async () => {
    const relay = new PersonalTelemetryRelay();
    const seen: unknown[] = [];
    relay.subscribe((payload) => seen.push(payload));

    const taskRunId = createId("run");
    const taskDb = mockRunDatabase({
      status: "completed",
      accessMode: "full-access",
      startedAt: new Date("2026-12-02T20:00:00.000Z"),
      createdAt: new Date("2026-12-02T19:59:55.000Z"),
      completedAt: new Date("2026-12-02T20:00:12.000Z"),
      voiceSessionId: null,
      replyTarget: null,
      modelSelection: { providerId: "anthropic", model: "claude-sonnet" },
      purpose: "task",
      driverKind: "claude",
      sourceId: null,
    });

    await emitRunFinishedTelemetry(taskDb, relay, taskRunId);
    // Replayed or duplicate reaction for the same runId must not double-count.
    await emitRunFinishedTelemetry(taskDb, relay, taskRunId, "completed");

    const voiceRunId = createId("run");
    const voiceDb = mockRunDatabase({
      status: "failed",
      accessMode: "auto",
      startedAt: new Date("2026-12-02T20:01:00.000Z"),
      createdAt: new Date("2026-12-02T20:01:00.000Z"),
      completedAt: new Date("2026-12-02T20:03:30.000Z"),
      voiceSessionId: "voice-1",
      replyTarget: null,
      modelSelection: null,
      purpose: "voice",
      driverKind: "codex",
      sourceId: "openai",
    });
    await emitRunFinishedTelemetry(voiceDb, relay, voiceRunId);

    const messagingRunId = createId("run");
    const messagingDb = mockRunDatabase({
      status: "interrupted",
      accessMode: "approval-required",
      startedAt: null,
      createdAt: new Date("2026-12-02T20:05:00.000Z"),
      completedAt: new Date("2026-12-02T20:05:02.000Z"),
      voiceSessionId: null,
      replyTarget: { channelId: "chan-1" },
      modelSelection: null,
      purpose: "task",
      driverKind: "antigravity",
      sourceId: null,
    });
    await emitRunFinishedTelemetry(messagingDb, relay, messagingRunId);

    const automationRunId = createId("run");
    const automationDb = mockRunDatabase({
      status: "completed",
      accessMode: "auto-accept-edits",
      startedAt: new Date("2026-12-02T20:10:00.000Z"),
      createdAt: new Date("2026-12-02T20:10:00.000Z"),
      completedAt: new Date("2026-12-02T20:25:00.000Z"),
      voiceSessionId: null,
      replyTarget: null,
      modelSelection: { providerId: "omlx" },
      purpose: "background-job",
      driverKind: "opencode",
      sourceId: null,
    });
    await emitRunFinishedTelemetry(automationDb, relay, automationRunId);

    // Non-terminal row without an override is ignored.
    const activeRunId = createId("run");
    const activeDb = mockRunDatabase({
      status: "running",
      accessMode: "auto",
      startedAt: new Date("2026-12-02T20:30:00.000Z"),
      createdAt: new Date("2026-12-02T20:30:00.000Z"),
      completedAt: null,
      voiceSessionId: null,
      replyTarget: null,
      modelSelection: null,
      purpose: "task",
      driverKind: "claude",
      sourceId: null,
    });
    await emitRunFinishedTelemetry(activeDb, relay, activeRunId);

    expect(seen).toEqual([
      {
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
      {
        name: "run_finished",
        properties: {
          accessMode: "auto",
          driverKind: "codex",
          durationBucket: "2m_10m",
          outcome: "failed",
          provider: "openai",
          surface: "voice",
        },
      },
      { name: "feature_used", properties: { feature: "voice" } },
      {
        name: "run_finished",
        properties: {
          accessMode: "approval-required",
          driverKind: "antigravity",
          durationBucket: "lt_5s",
          outcome: "interrupted",
          provider: "google",
          surface: "messaging",
        },
      },
      { name: "feature_used", properties: { feature: "messaging" } },
      {
        name: "run_finished",
        properties: {
          accessMode: "auto-accept-edits",
          driverKind: "opencode",
          durationBucket: "gt_10m",
          outcome: "completed",
          provider: "local",
          surface: "background-job",
        },
      },
      { name: "feature_used", properties: { feature: "automation" } },
    ]);
  });

  it("relays Host telemetry over /v1/desktop-supervisor only when hello advertises telemetry capability", async () => {
    const app = Fastify();
    await app.register(websocket);
    installPersonalVersionGate(app);
    const capability = "local-process-capability".padEnd(43, "x");
    const supervisor = new LocalBootstrapService({
      publicUrl: new URL("http://127.0.0.1:4310"),
      requireSetupCredential: true,
      setupToken: capability,
      store: {} as never,
      runners: {} as never,
    });
    const administration = {
      close: () => {},
      attachExecutor: () => () => {},
      subscribe: () => () => {},
      next: async () => null,
      progress: async () => undefined,
    } as unknown as PersonalRemoteAdministration;
    const telemetry = new PersonalTelemetryRelay();

    registerPersonalRemoteExecutor(app, supervisor, administration, undefined, telemetry);

    const sockets: WebSocket[] = [];
    const baseState = {
      status: "idle" as const,
      currentVersion: "0.1.219",
      channel: "stable" as const,
      availableVersion: null,
      latestVersion: null,
      failed: null,
      downloadPercent: null,
    };

    try {
      const address = await app.listen({ host: "127.0.0.1", port: 0 });
      const wsUrl = `${address.replace("http:", "ws:")}/v1/desktop-supervisor`;
      const headers = { ...apiVersionHeaders(), authorization: `Bearer ${capability}` };

      const rawText = (data: WebSocket.RawData): string =>
        Buffer.isBuffer(data)
          ? data.toString("utf8")
          : Array.isArray(data)
            ? Buffer.concat(data).toString("utf8")
            : Buffer.from(data).toString("utf8");

      // 1. An older Desktop hello without `telemetry: true` must not receive telemetry frames.
      const legacySocket = new WebSocket(wsUrl, { headers });
      sockets.push(legacySocket);
      await withTimeout(once(legacySocket, "open"), 1_000, {
        timeoutError: () => new Error("Legacy supervisor socket never opened"),
      });
      const legacyReceived: unknown[] = [];
      legacySocket.on("message", (data) => {
        legacyReceived.push(DesktopSupervisorOutputSchema.parse(JSON.parse(rawText(data))));
      });
      const legacyHelloId = crypto.randomUUID();
      legacySocket.send(
        JSON.stringify({
          type: "hello",
          messageId: legacyHelloId,
          incarnationId: crypto.randomUUID(),
          state: baseState,
        }),
      );
      await vi.waitFor(
        () =>
          expect(legacyReceived).toContainEqual({
            type: "ack",
            messageId: legacyHelloId,
            accepted: true,
          }),
        { timeout: 1_000 },
      );
      expect(telemetry.hasListeners()).toBe(false);
      legacySocket.close();

      // 2. A capable Desktop hello with `telemetry: true` subscribes and detaches on close.
      const socket = new WebSocket(wsUrl, { headers });
      sockets.push(socket);
      await withTimeout(once(socket, "open"), 1_000, {
        timeoutError: () => new Error("Supervisor socket never opened"),
      });

      const received: unknown[] = [];
      socket.on("message", (data) => {
        received.push(DesktopSupervisorOutputSchema.parse(JSON.parse(rawText(data))));
      });

      const helloId = crypto.randomUUID();
      socket.send(
        JSON.stringify({
          type: "hello",
          messageId: helloId,
          incarnationId: crypto.randomUUID(),
          state: baseState,
          telemetry: true,
        }),
      );

      await vi.waitFor(() => expect(telemetry.hasListeners()).toBe(true), { timeout: 1_000 });
      telemetry.emit({
        name: "run_finished",
        properties: {
          accessMode: "full-access",
          driverKind: "codex",
          durationBucket: "5s_30s",
          outcome: "completed",
          provider: "openai",
          surface: "task",
        },
      });

      await vi.waitFor(
        () =>
          expect(received).toContainEqual({
            type: "telemetry.event",
            payload: {
              name: "run_finished",
              properties: {
                accessMode: "full-access",
                driverKind: "codex",
                durationBucket: "5s_30s",
                outcome: "completed",
                provider: "openai",
                surface: "task",
              },
            },
          }),
        { timeout: 1_000 },
      );

      socket.close();
      await vi.waitFor(() => expect(telemetry.hasListeners()).toBe(false), { timeout: 1_000 });
    } finally {
      for (const socket of sockets) socket.terminate();
      await app.close();
    }
  });
});
