import type { CommandId, TriggerId, TriggerOccurrenceId, TriggerRevisionId } from "@opensteer/core";
import { sql } from "kysely";
import { expect } from "vitest";
import { pauseAfterLock } from "./lock-race.test-support.js";
import { OpensteerStore } from "./store.js";
import { describeStore, type StoreFixture } from "./store.integration.test-support.js";
import { TriggerStore } from "./trigger-store.js";

type RunFixture = Awaited<ReturnType<StoreFixture["createRunFixture"]>>;

const ONE_DAY_MS = 24 * 60 * 60_000;

function createReminder(f: StoreFixture, fixture: RunFixture, suffix: string, at: Date) {
  return f.triggers.create({
    actorThreadId: null,
    anchorThreadId: fixture.threadId,
    createdBy: fixture.userId,
    idempotencyKey: `moved-reminder-${suffix}`,
    name: `Reminder ${suffix}`,
    script: {
      interpreter: null,
      text: "console.log('remind')",
    },
    source: {
      kind: "schedule",
      schedule: {
        at: at.toISOString(),
        kind: "at",
      },
    },
  });
}

function moveReminder(
  f: StoreFixture,
  fixture: RunFixture,
  triggerId: TriggerId,
  expectedRevisionId: TriggerRevisionId,
  at: Date,
  triggers: TriggerStore = f.triggers,
) {
  return triggers.update({
    actorThreadId: null,
    expectedRevisionId,
    ownerId: fixture.userId,
    source: {
      kind: "schedule",
      schedule: {
        at: at.toISOString(),
        kind: "at",
      },
    },
    triggerId,
  });
}

async function runClaimedOccurrence(
  f: StoreFixture,
  fixture: RunFixture,
  commandId: CommandId,
  occurrenceId: TriggerOccurrenceId,
  suffix: string,
) {
  const runnerBootId = `boot-${suffix}`;
  const started = await f.triggers.startExecution({
    commandId,
    runnerBootId,
    runnerId: fixture.runnerId,
  });
  await f.store.markCommandFrameSent(commandId);
  return f.triggers.completeExecution({
    executionGeneration: started.executionGeneration,
    output: {
      completedAt: new Date().toISOString(),
      error: null,
      exitCode: 0,
      occurrenceId,
      result: { ok: true },
      status: "succeeded",
      stderr: "",
      stdout: "remind\n",
    },
    runnerBootId,
    runnerId: fixture.runnerId,
  });
}

async function waitForLockOn(f: StoreFixture, tableName: string) {
  await expect
    .poll(
      async () =>
        (
          await sql<{ query: string }>`
            select query from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock'
          `.execute(f.database)
        ).rows.some(({ query }) => query.includes(tableName)),
      { timeout: 5_000 },
    )
    .toBe(true);
}

describeStore("Moved one-time reminders", (it) => {
  it("drops a waiting scheduled run on move so a waking computer runs it once tomorrow", async ({
    storeFixture: f,
  }) => {
    const fixture = await f.createRunFixture("moved-once");
    const today = new Date(Date.now() + 60_000);
    const tomorrow = new Date(Date.now() + ONE_DAY_MS);
    const created = await createReminder(f, fixture, "once", today);

    // Due while the computer is asleep: one scheduled run waits in the queue.
    const dueToday = await f.triggers.claimDueSchedules(new Date(today.getTime() + 1_000));
    expect(dueToday.occurrences).toHaveLength(1);
    const waitingToday = dueToday.occurrences[0]!;
    expect(waitingToday.status).toBe("pending");
    expect((await f.store.listPendingCommands()).map(({ id }) => id)).toContain(
      waitingToday.commandId,
    );

    const moved = await moveReminder(f, fixture, created.trigger.id, created.revision.id, tomorrow);
    expect(moved.trigger.nextFireAt).toBe(tomorrow.toISOString());

    // The computer wakes up after the move: nothing runs today and no failure alert is raised.
    expect(await f.store.listPendingCommands()).toEqual([]);
    expect(await f.store.claimNextCommand(fixture.environmentId, "wake-today")).toBeNull();
    expect(await f.store.claimCommand(waitingToday.commandId, "wake-today-direct")).toBeNull();
    const afterMove = await f.triggers.getForOwner(created.trigger.id, fixture.userId, 10);
    expect(afterMove?.occurrences).toHaveLength(1);
    expect(afterMove?.occurrences[0]).toMatchObject({
      id: waitingToday.id,
      sent: false,
      status: "canceled",
    });
    expect(
      await f.database
        .selectFrom("automationFailureNotices")
        .select("id")
        .where("triggerId", "=", created.trigger.id)
        .execute(),
    ).toEqual([]);

    // Tomorrow arrives: it queues under the new revision and runs once.
    const dueTomorrow = await f.triggers.claimDueSchedules(new Date(tomorrow.getTime() + 1_000));
    expect(dueTomorrow.occurrences).toHaveLength(1);
    const waitingTomorrow = dueTomorrow.occurrences[0]!;
    expect(waitingTomorrow.revisionId).toBe(moved.revision.id);

    const claimed = await f.store.claimNextCommand(fixture.environmentId, "wake-tomorrow");
    expect(claimed?.command.id).toBe(waitingTomorrow.commandId);
    const completed = await runClaimedOccurrence(
      f,
      fixture,
      claimed!.command.id,
      waitingTomorrow.id,
      "tomorrow",
    );
    expect(completed?.status).toBe("succeeded");

    expect(await f.store.claimNextCommand(fixture.environmentId, "wake-after")).toBeNull();
    expect(
      (await f.triggers.claimDueSchedules(new Date(tomorrow.getTime() + 60_000))).occurrences,
    ).toEqual([]);
    const finalDetail = await f.triggers.getForOwner(created.trigger.id, fixture.userId, 10);
    expect(finalDetail?.trigger.status).toBe("archived");
    expect(finalDetail?.occurrences.filter(({ status }) => status === "succeeded")).toHaveLength(1);
    expect(finalDetail?.occurrences.filter(({ status }) => status === "canceled")).toHaveLength(1);
  });

  it("keeps a run whose command was already sent to its computer", async ({ storeFixture: f }) => {
    const fixture = await f.createRunFixture("moved-sent");
    const today = new Date(Date.now() + 60_000);
    const tomorrow = new Date(Date.now() + ONE_DAY_MS);
    const created = await createReminder(f, fixture, "sent", today);

    const dueToday = await f.triggers.claimDueSchedules(new Date(today.getTime() + 1_000));
    const waitingToday = dueToday.occurrences[0]!;
    const claimed = await f.store.claimNextCommand(fixture.environmentId, "already-sent");
    expect(claimed?.command.id).toBe(waitingToday.commandId);
    const started = await f.triggers.startExecution({
      commandId: waitingToday.commandId,
      runnerBootId: "boot-sent",
      runnerId: fixture.runnerId,
    });
    await f.store.markCommandFrameSent(waitingToday.commandId);

    const moved = await moveReminder(f, fixture, created.trigger.id, created.revision.id, tomorrow);
    expect(moved.trigger.nextFireAt).toBe(tomorrow.toISOString());

    const afterMove = await f.triggers.getForOwner(created.trigger.id, fixture.userId, 10);
    expect(afterMove?.occurrences[0]).toMatchObject({
      id: waitingToday.id,
      sent: true,
      status: "running",
    });
    const commandRow = await f.database
      .selectFrom("commands")
      .select(["frameSentAt", "status"])
      .where("id", "=", waitingToday.commandId)
      .executeTakeFirstOrThrow();
    expect(commandRow.status).toBe("dispatched");
    expect(commandRow.frameSentAt).not.toBeNull();

    const completed = await f.triggers.completeExecution({
      executionGeneration: started.executionGeneration,
      output: {
        completedAt: new Date().toISOString(),
        error: null,
        exitCode: 0,
        occurrenceId: waitingToday.id,
        result: { ok: true },
        status: "succeeded",
        stderr: "",
        stdout: "sent\n",
      },
      runnerBootId: "boot-sent",
      runnerId: fixture.runnerId,
    });
    expect(completed?.status).toBe("succeeded");
  });

  it("keeps a waiting Run now when the reminder is moved", async ({ storeFixture: f }) => {
    const fixture = await f.createRunFixture("moved-manual");
    const today = new Date(Date.now() + 60_000);
    const tomorrow = new Date(Date.now() + ONE_DAY_MS);
    const created = await createReminder(f, fixture, "manual", today);

    const manual = await f.triggers.enqueueManual({
      actorThreadId: null,
      ownerId: fixture.userId,
      triggerId: created.trigger.id,
    });
    const dueToday = await f.triggers.claimDueSchedules(new Date(today.getTime() + 1_000));
    const scheduled = dueToday.occurrences[0]!;

    const moved = await moveReminder(f, fixture, created.trigger.id, created.revision.id, tomorrow);
    expect(moved.trigger.nextFireAt).toBe(tomorrow.toISOString());

    const afterMove = await f.triggers.getForOwner(created.trigger.id, fixture.userId, 10);
    const byId = new Map(afterMove?.occurrences.map((row) => [row.id, row]));
    expect(byId.get(manual.id)?.status).toBe("pending");
    expect(byId.get(scheduled.id)?.status).toBe("canceled");

    const claimed = await f.store.claimNextCommand(fixture.environmentId, "wake-manual");
    expect(claimed?.command.id).toBe(manual.commandId);
    expect(await f.store.claimNextCommand(fixture.environmentId, "wake-manual-2")).toBeNull();
  });

  it("handles moving a reminder twice and runs once at the final time", async ({
    storeFixture: f,
  }) => {
    const fixture = await f.createRunFixture("moved-twice");
    const t1 = new Date(Date.now() + 60_000);
    const t2 = new Date(Date.now() + ONE_DAY_MS);
    const t3 = new Date(Date.now() + 2 * ONE_DAY_MS);
    const t4 = new Date(Date.now() + 3 * ONE_DAY_MS);

    const twice = await createReminder(f, fixture, "twice", t1);
    const firstDue = await f.triggers.claimDueSchedules(new Date(t1.getTime() + 1_000));
    expect(firstDue.occurrences).toHaveLength(1);

    const moved1 = await moveReminder(f, fixture, twice.trigger.id, twice.revision.id, t2);
    const moved2 = await moveReminder(f, fixture, twice.trigger.id, moved1.revision.id, t3);
    expect(moved2.trigger.nextFireAt).toBe(t3.toISOString());

    const secondDue = await f.triggers.claimDueSchedules(new Date(t3.getTime() + 1_000));
    expect(secondDue.occurrences).toHaveLength(1);
    const moved3 = await moveReminder(f, fixture, twice.trigger.id, moved2.revision.id, t4);
    expect(moved3.trigger.nextFireAt).toBe(t4.toISOString());
    expect(await f.store.claimNextCommand(fixture.environmentId, "wake-between")).toBeNull();

    const finalDue = await f.triggers.claimDueSchedules(new Date(t4.getTime() + 1_000));
    expect(finalDue.occurrences).toHaveLength(1);
    const finalClaim = await f.store.claimNextCommand(fixture.environmentId, "wake-final");
    expect(finalClaim?.command.id).toBe(finalDue.occurrences[0]!.commandId);
    await runClaimedOccurrence(
      f,
      fixture,
      finalClaim!.command.id,
      finalDue.occurrences[0]!.id,
      "twice-final",
    );
    const twiceDetail = await f.triggers.getForOwner(twice.trigger.id, fixture.userId, 10);
    expect(twiceDetail?.occurrences.filter(({ status }) => status === "succeeded")).toHaveLength(1);
    expect(twiceDetail?.occurrences.filter(({ status }) => status === "canceled")).toHaveLength(2);
  });

  it("locks occurrences before the automation on move without deadlock", async ({
    storeFixture: f,
  }) => {
    const fixture = await f.createRunFixture("moved-lock-order");
    const today = new Date(Date.now() + 60_000);
    const tomorrow = new Date(Date.now() + ONE_DAY_MS);
    const created = await createReminder(f, fixture, "lock-edge", today);
    const waiting = (await f.triggers.claimDueSchedules(new Date(today.getTime() + 1_000)))
      .occurrences[0]!;

    const edgeBarrier = pauseAfterLock(f.database, (node) => node.includes("trigger_occurrences"));
    const peer = edgeBarrier.database.transaction().execute(async (transaction) => {
      await sql`
        select id from trigger_occurrences where id = ${waiting.id} for no key update
      `.execute(transaction);
      await sql`
        select id from triggers where id = ${created.trigger.id} for no key update
      `.execute(transaction);
    });
    void peer.catch(() => undefined);
    let edgeMove: ReturnType<TriggerStore["update"]> | undefined;
    try {
      await edgeBarrier.reached;
      edgeMove = moveReminder(f, fixture, created.trigger.id, created.revision.id, tomorrow);
      void edgeMove.catch(() => undefined);
      await waitForLockOn(f, "trigger_occurrences");
      edgeBarrier.release();
      await Promise.all([peer, edgeMove]);
      expect(edgeBarrier.conflicts).toEqual([]);
    } finally {
      edgeBarrier.release();
      await Promise.allSettled([peer, ...(edgeMove ? [edgeMove] : [])]);
    }
    expect(await f.store.claimNextCommand(fixture.environmentId, "wake-after-edge")).toBeNull();
  });

  for (const first of ["wake", "move"] as const) {
    it(`races move against a waking computer (${first} first) without double run`, async ({
      storeFixture: f,
    }) => {
      const fixture = await f.createRunFixture(`moved-race-${first}`);
      const today = new Date(Date.now() + 60_000);
      const tomorrow = new Date(Date.now() + ONE_DAY_MS);
      const created = await createReminder(f, fixture, `race-${first}`, today);
      const waiting = (await f.triggers.claimDueSchedules(new Date(today.getTime() + 1_000)))
        .occurrences[0]!;

      const barrier = pauseAfterLock(
        f.database,
        (node) => node.includes('"name":"triggers"') && node.includes("ForNoKeyUpdate"),
      );
      let wakeClaim: ReturnType<OpensteerStore["claimNextCommand"]> | undefined;
      let move: ReturnType<TriggerStore["update"]> | undefined;
      try {
        if (first === "wake") {
          const wakeStore = new OpensteerStore(barrier.database);
          wakeClaim = wakeStore.claimNextCommand(fixture.environmentId, "race-wake-first");
          void wakeClaim.catch(() => undefined);
          await barrier.reached;
          move = moveReminder(f, fixture, created.trigger.id, created.revision.id, tomorrow);
          void move.catch(() => undefined);
        } else {
          const moveTriggers = new TriggerStore(barrier.database);
          move = moveReminder(
            f,
            fixture,
            created.trigger.id,
            created.revision.id,
            tomorrow,
            moveTriggers,
          );
          void move.catch(() => undefined);
          await barrier.reached;
          wakeClaim = f.store.claimNextCommand(fixture.environmentId, "race-move-first");
          void wakeClaim.catch(() => undefined);
        }
        await waitForLockOn(f, "client_sync_state");
        barrier.release();
        const [claimed, moved] = await Promise.all([wakeClaim, move]);
        expect(barrier.conflicts).toEqual([]);
        expect(moved.trigger.nextFireAt).toBe(tomorrow.toISOString());
        if (first === "wake") {
          expect(claimed?.command.id).toBe(waiting.commandId);
          await expect(
            f.triggers.startExecution({
              commandId: claimed!.command.id,
              runnerBootId: "race-boot-wake",
              runnerId: fixture.runnerId,
            }),
          ).rejects.toMatchObject({ code: "conflict" });
        } else {
          expect(claimed).toBeNull();
        }
      } finally {
        barrier.release();
        await Promise.allSettled([...(wakeClaim ? [wakeClaim] : []), ...(move ? [move] : [])]);
      }

      const dueTomorrow = await f.triggers.claimDueSchedules(new Date(tomorrow.getTime() + 1_000));
      expect(dueTomorrow.occurrences).toHaveLength(1);
      const next = dueTomorrow.occurrences[0]!;
      const tomorrowClaim = await f.store.claimNextCommand(
        fixture.environmentId,
        `race-next-${first}`,
      );
      expect(tomorrowClaim?.command.id).toBe(next.commandId);
      await runClaimedOccurrence(
        f,
        fixture,
        tomorrowClaim!.command.id,
        next.id,
        `race-done-${first}`,
      );
      const detail = await f.triggers.getForOwner(created.trigger.id, fixture.userId, 10);
      expect(detail?.occurrences.filter(({ status }) => status === "succeeded")).toHaveLength(1);
      expect(detail?.occurrences.filter(({ status }) => status === "canceled")).toHaveLength(1);
    });
  }

  it("leaves a waiting scheduled run alone on edits that do not change the time", async ({
    storeFixture: f,
  }) => {
    const fixture = await f.createRunFixture("moved-rename");
    const today = new Date(Date.now() + 60_000);
    const created = await createReminder(f, fixture, "rename", today);

    const dueToday = await f.triggers.claimDueSchedules(new Date(today.getTime() + 1_000));
    const waitingToday = dueToday.occurrences[0]!;

    const renamed = await f.triggers.update({
      actorThreadId: null,
      expectedRevisionId: created.revision.id,
      name: "Renamed reminder",
      ownerId: fixture.userId,
      triggerId: created.trigger.id,
    });
    expect(renamed.trigger.name).toBe("Renamed reminder");

    const sameTime = await f.triggers.update({
      actorThreadId: null,
      expectedRevisionId: renamed.revision.id,
      name: "Renamed with unchanged time",
      ownerId: fixture.userId,
      source: {
        kind: "schedule",
        schedule: {
          at: today.toISOString(),
          kind: "at",
        },
      },
      triggerId: created.trigger.id,
    });
    expect(sameTime.trigger.name).toBe("Renamed with unchanged time");

    const afterEdit = await f.triggers.getForOwner(created.trigger.id, fixture.userId, 10);
    expect(afterEdit?.occurrences).toHaveLength(1);
    expect(afterEdit?.occurrences[0]).toMatchObject({
      id: waitingToday.id,
      status: "pending",
    });

    const claimed = await f.store.claimNextCommand(fixture.environmentId, "wake-after-rename");
    expect(claimed?.command.id).toBe(waitingToday.commandId);
  });
});
