import { randomUUID } from "node:crypto";
import { expect } from "vitest";
import { describeStore } from "./store.integration.test-support.js";

describeStore("manual runs and schedule payloads", (it) => {
  it("uses the current schedule payload when a manual run omits one, including while paused", async ({
    storeFixture: f,
  }) => {
    const fixture = await f.createRunFixture("manual-schedule-payload");
    const created = await f.triggers.create({
      actorThreadId: null,
      anchorThreadId: fixture.threadId,
      createdBy: fixture.userId,
      idempotencyKey: "schedule-with-payload",
      name: "Daily report",
      script: { interpreter: null, text: "console.log('ok')" },
      source: {
        kind: "schedule",
        schedule: {
          expression: "0 9 * * *",
          kind: "cron",
          payload: { report: "daily", limit: 10 },
          timezone: "UTC",
        },
      },
    });

    const first = await f.triggers.enqueueManual({
      actorThreadId: null,
      ownerId: fixture.userId,
      triggerId: created.trigger.id,
    });
    expect(first.event.source).toEqual({ kind: "manual" });
    expect(first.event.payload).toEqual({ report: "daily", limit: 10 });

    await f.triggers.cancelPendingOccurrences(fixture.userId, {
      actorThreadId: null,
      triggerId: created.trigger.id,
    });

    // Updating the schedule's payload supplies the new revision's payload on later manual runs,
    // including a manual run while paused.
    await f.triggers.update({
      actorThreadId: null,
      expectedRevisionId: created.revision.id,
      ownerId: fixture.userId,
      source: {
        kind: "schedule",
        schedule: {
          expression: "0 9 * * *",
          kind: "cron",
          payload: { report: "weekly" },
          timezone: "UTC",
        },
      },
      triggerId: created.trigger.id,
    });
    await f.triggers.setStatus({
      actorThreadId: null,
      ownerId: fixture.userId,
      status: "paused",
      triggerId: created.trigger.id,
    });

    const whilePaused = await f.triggers.enqueueManual({
      actorThreadId: null,
      idempotencyKey: "paused-manual",
      ownerId: fixture.userId,
      triggerId: created.trigger.id,
    });
    expect(whilePaused.event.source).toEqual({ kind: "manual" });
    expect(whilePaused.event.payload).toEqual({ report: "weekly" });

    // An idempotent retry keeps the original occurrence across pause/resume.
    await f.triggers.setStatus({
      actorThreadId: null,
      ownerId: fixture.userId,
      status: "active",
      triggerId: created.trigger.id,
    });
    const retry = await f.triggers.enqueueManual({
      actorThreadId: null,
      idempotencyKey: "paused-manual",
      ownerId: fixture.userId,
      triggerId: created.trigger.id,
    });
    expect(retry.id).toBe(whilePaused.id);
    expect(retry.event.payload).toEqual({ report: "weekly" });
  });

  it("keeps an explicit manual payload intact, including null and falsy values", async ({
    storeFixture: f,
  }) => {
    const fixture = await f.createRunFixture("manual-explicit-payload");
    const created = await f.triggers.create({
      actorThreadId: null,
      anchorThreadId: fixture.threadId,
      createdBy: fixture.userId,
      idempotencyKey: "schedule-override-payload",
      name: "Override report",
      script: { interpreter: null, text: "console.log('ok')" },
      source: {
        kind: "schedule",
        schedule: {
          expression: "0 9 * * *",
          kind: "cron",
          payload: { report: "daily" },
          timezone: "UTC",
        },
      },
    });

    for (const explicit of [{ report: "adhoc" }, null, "", 0, false] as const) {
      const occurrence = await f.triggers.enqueueManual({
        actorThreadId: null,
        ownerId: fixture.userId,
        payload: explicit,
        triggerId: created.trigger.id,
      });
      expect(occurrence.event.source).toEqual({ kind: "manual" });
      expect(occurrence.event.payload).toEqual(explicit);
      await f.triggers.cancelPendingOccurrences(fixture.userId, {
        actorThreadId: null,
        triggerId: created.trigger.id,
      });
    }
  });

  it("preserves falsy schedule payloads and stores null when none is configured", async ({
    storeFixture: f,
  }) => {
    const fixture = await f.createRunFixture("manual-falsy-and-empty");
    const falsySchedule = await f.triggers.create({
      actorThreadId: null,
      anchorThreadId: fixture.threadId,
      createdBy: fixture.userId,
      idempotencyKey: "schedule-falsy-payload",
      name: "Falsy payload",
      script: { interpreter: null, text: "console.log('ok')" },
      source: {
        kind: "schedule",
        schedule: {
          expression: "0 9 * * *",
          kind: "cron",
          payload: false,
          timezone: "UTC",
        },
      },
    });
    const emptySchedule = await f.triggers.create({
      actorThreadId: null,
      anchorThreadId: fixture.threadId,
      createdBy: fixture.userId,
      idempotencyKey: "schedule-empty-payload",
      name: "No payload",
      script: { interpreter: null, text: "console.log('ok')" },
      source: {
        kind: "schedule",
        schedule: {
          expression: "0 9 * * *",
          kind: "cron",
          timezone: "UTC",
        },
      },
    });
    const webhook = await f.triggers.create({
      actorThreadId: null,
      anchorThreadId: fixture.threadId,
      createdBy: fixture.userId,
      idempotencyKey: "webhook-manual-payload",
      name: "Webhook",
      script: { interpreter: null, text: "console.log('ok')" },
      source: { kind: "webhook" },
      webhookRouteKey: `whk_${randomUUID().replaceAll("-", "")}`,
    });

    const falsyRun = await f.triggers.enqueueManual({
      actorThreadId: null,
      ownerId: fixture.userId,
      triggerId: falsySchedule.trigger.id,
    });
    expect(falsyRun.event.payload).toBe(false);

    const emptyRun = await f.triggers.enqueueManual({
      actorThreadId: null,
      ownerId: fixture.userId,
      triggerId: emptySchedule.trigger.id,
    });
    expect(emptyRun.event.payload).toBeNull();

    const webhookRun = await f.triggers.enqueueManual({
      actorThreadId: null,
      ownerId: fixture.userId,
      triggerId: webhook.trigger.id,
    });
    expect(webhookRun.event.payload).toBeNull();
  });
});
