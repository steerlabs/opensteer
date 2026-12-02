import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { TelemetryBatchRequest } from "@opensteer/control-plane-protocol/telemetry";
import { sql, type Kysely } from "kysely";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createControlPlaneDatabase } from "../database/database.js";
import { migrateControlPlaneToLatest } from "../database/migrations.js";
import type { ControlPlaneDatabaseSchema } from "../database/schema.js";
import { ControlPlaneTelemetryStore, clampOccurredAt } from "./telemetry-store.js";

const databaseUrl = process.env.OPENSTEER_CONTROL_PLANE_TEST_DATABASE_URL;
// Skipped when no PostgreSQL test database URL is configured in the environment.
const integration = databaseUrl ? describe : describe.skip;

describe("clampOccurredAt", () => {
  it("clamps skewed client timestamps into the allowed window", () => {
    const now = new Date("2026-12-02T20:00:00.000Z");
    expect(clampOccurredAt("2030-01-01T00:00:00.000Z", now).toISOString()).toBe(
      "2026-12-02T20:05:00.000Z",
    );
    expect(clampOccurredAt("2020-01-01T00:00:00.000Z", now).toISOString()).toBe(
      "2026-11-02T20:00:00.000Z",
    );
    expect(clampOccurredAt("2026-12-02T19:55:00.000Z", now).toISOString()).toBe(
      "2026-12-02T19:55:00.000Z",
    );
  });
});

integration("ControlPlaneTelemetryStore", () => {
  const databaseName = `opensteer_cp_telemetry_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
  let maintenance: Pool;
  let database: Kysely<ControlPlaneDatabaseSchema>;
  let store: ControlPlaneTelemetryStore;

  function urlForDatabase(name: string): string {
    const url = new URL(databaseUrl ?? "postgres://unconfigured");
    url.pathname = `/${name}`;
    return url.toString();
  }

  beforeAll(async () => {
    maintenance = new Pool({ connectionString: urlForDatabase("postgres") });
    await maintenance.query(`drop database if exists ${databaseName}`);
    await maintenance.query(`create database ${databaseName}`);
    database = createControlPlaneDatabase({
      connectionString: urlForDatabase(databaseName),
      maxConnections: 2,
    });
    await migrateControlPlaneToLatest(database);
    store = new ControlPlaneTelemetryStore(database);
  });

  afterAll(async () => {
    await database?.destroy();
    await maintenance?.query(`drop database if exists ${databaseName}`);
    await maintenance?.end();
  });

  it("ingests idempotently and purges rows past retention", async () => {
    const now = new Date("2026-12-02T20:00:00.000Z");
    const batch: TelemetryBatchRequest = {
      schemaVersion: 1,
      installId: "0123456789abcdef0123456789abcdef",
      appVersion: "0.1.219",
      releaseChannel: "stable",
      platform: "darwin",
      arch: "arm64",
      osVersion: "15.2",
      events: [
        {
          eventId: "11111111-1111-4111-8111-111111111111",
          occurredAt: "2026-12-02T19:59:00.000Z",
          name: "app_started",
          properties: { firstLaunch: true, openedAtLogin: false },
        },
        {
          eventId: "22222222-2222-4222-8222-222222222222",
          occurredAt: "2026-12-02T19:59:30.000Z",
          name: "personal_boot",
          properties: {
            outcome: "ready",
            step: "ready",
            durationBucket: "2s_5s",
          },
        },
      ],
    };

    const first = await store.ingestBatch(batch, now);
    expect(first.accepted).toBe(2);
    expect(first.insertedEvents).toHaveLength(2);
    expect(first.insertedEvents[0]?.occurredAt).toBe("2026-12-02T19:59:00.000Z");

    // Skewed future timestamp is clamped both in Postgres and in returned insertedEvents (for PostHog).
    const skewed = await store.ingestBatch(
      {
        ...batch,
        events: [
          {
            eventId: "44444444-4444-4444-8444-444444444444",
            occurredAt: "2030-01-01T00:00:00.000Z",
            name: "app_active",
            properties: {},
          },
        ],
      },
      now,
    );
    expect(skewed.accepted).toBe(1);
    expect(skewed.insertedEvents[0]?.occurredAt).toBe("2026-12-02T20:05:00.000Z");

    const replay = await store.ingestBatch(batch, now);
    expect(replay.accepted).toBe(0);
    expect(replay.insertedEvents).toHaveLength(0);

    const oldNow = new Date("2026-01-01T00:00:00.000Z");
    await store.ingestBatch(
      {
        ...batch,
        events: [
          {
            eventId: "33333333-3333-4333-8333-333333333333",
            occurredAt: "2026-01-01T00:00:00.000Z",
            name: "feature_used",
            properties: { feature: "browser" },
          },
        ],
      },
      oldNow,
    );

    const deleted = await store.purgeExpired(now, 180);
    expect(deleted).toBe(1);

    const remaining = await database
      .selectFrom("telemetryEvents")
      .select(["eventId", "eventName", "properties"])
      .orderBy("eventId")
      .execute();
    expect(remaining).toEqual([
      {
        eventId: "11111111-1111-4111-8111-111111111111",
        eventName: "app_started",
        properties: { firstLaunch: true, openedAtLogin: false },
      },
      {
        eventId: "22222222-2222-4222-8222-222222222222",
        eventName: "personal_boot",
        properties: { outcome: "ready", step: "ready", durationBucket: "2s_5s" },
      },
      {
        eventId: "44444444-4444-4444-8444-444444444444",
        eventName: "app_active",
        properties: {},
      },
    ]);
  });

  it("executes every query in scripts/metrics-queries.sql and enforces ordered onboarding funnel semantics", async () => {
    await database.deleteFrom("telemetryEvents").execute();
    const now = new Date();
    const baseMs = now.getTime() - 60_000;
    const at = (offsetMs: number) => new Date(baseMs + offsetMs).toISOString();

    // Install A completes the full ordered funnel.
    await store.ingestBatch(
      {
        schemaVersion: 1,
        installId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        appVersion: "0.1.219",
        releaseChannel: "stable",
        platform: "darwin",
        arch: "arm64",
        osVersion: "15.2",
        events: [
          {
            eventId: randomUUID(),
            occurredAt: at(0),
            name: "app_started",
            properties: { firstLaunch: true, openedAtLogin: false },
          },
          {
            eventId: randomUUID(),
            occurredAt: at(2_000),
            name: "personal_boot",
            properties: { outcome: "ready", step: "ready", durationBucket: "2s_5s" },
          },
          {
            eventId: randomUUID(),
            occurredAt: at(4_000),
            name: "onboarding_step",
            properties: { step: "ai", action: "viewed" },
          },
          {
            eventId: randomUUID(),
            occurredAt: at(6_000),
            name: "onboarding_step",
            properties: { step: "ai", action: "completed" },
          },
          {
            eventId: randomUUID(),
            occurredAt: at(8_000),
            name: "onboarding_step",
            properties: { step: "permissions_choose", action: "completed" },
          },
          {
            eventId: randomUUID(),
            occurredAt: at(10_000),
            name: "onboarding_finished",
            properties: {
              aiReadyCountBucket: "1",
              permissionsGrantedCount: 2,
              phoneMode: "connect",
              phonePaired: true,
            },
          },
          {
            eventId: randomUUID(),
            occurredAt: at(12_000),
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
      },
      now,
    );

    // Install B has a completed run WITHOUT completing onboarding — must not count in funnel step 7.
    await store.ingestBatch(
      {
        schemaVersion: 1,
        installId: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        appVersion: "0.1.219",
        releaseChannel: "stable",
        platform: "darwin",
        arch: "arm64",
        osVersion: "15.2",
        events: [
          {
            eventId: randomUUID(),
            occurredAt: at(0),
            name: "app_started",
            properties: { firstLaunch: true, openedAtLogin: false },
          },
          {
            eventId: randomUUID(),
            occurredAt: at(5_000),
            name: "run_finished",
            properties: {
              accessMode: "auto",
              driverKind: "codex",
              durationBucket: "lt_5s",
              outcome: "completed",
              provider: "openai",
              surface: "task",
            },
          },
        ],
      },
      now,
    );

    const scriptPath = path.resolve(import.meta.dirname, "../../../../scripts/metrics-queries.sql");
    const contents = await readFile(scriptPath, "utf8");
    const statements = contents
      .split(";")
      .map((statement) =>
        statement
          .split("\n")
          .filter((line) => !line.trim().startsWith("--"))
          .join("\n")
          .trim(),
      )
      .filter((statement) => statement.length > 0);

    expect(statements.length).toBeGreaterThanOrEqual(12);
    const results: Array<readonly Record<string, unknown>[]> = [];
    for (const statement of statements) {
      const result = await sql.raw<Record<string, unknown>>(statement).execute(database);
      results.push(result.rows);
    }

    // Query 3 (4th statement, index 3) is the ordered onboarding funnel.
    // Kysely's CamelCasePlugin converts SQL snake_case aliases to camelCase.
    expect(results[3]).toEqual([
      {
        firstLaunch: "2",
        bootReady: "1",
        aiViewed: "1",
        aiCompleted: "1",
        permissionsChosen: "1",
        onboardingFinished: "1",
        phonePaired: "1",
        firstCompletedRun: "1",
      },
    ]);
  });
});
