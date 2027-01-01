import type { CommandId, TriggerId, TriggerOccurrenceId, TriggerRevisionId } from "@opensteer/core";
import { sql } from "kysely";
import { expect, vi } from "vitest";
import { AutomationFailureStore } from "./automation-failure-store.js";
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
  it("runs the saved one-time script when a repeating run was queued at conversion", async ({
    storeFixture: f,
  }) => {
    const fixture = await f.createRunFixture("repeat-to-once");
    const { trigger, revision } = await f.triggers.create({
      actorThreadId: null,
      anchorThreadId: fixture.threadId,
      createdBy: fixture.userId,
      idempotencyKey: "repeat-to-once",
      name: "Last check",
      script: { interpreter: null, text: "console.log('check')" },
      source: {
        kind: "schedule",
        schedule: { kind: "cron", expression: "* * * * *", timezone: "UTC" },
      },
    });
    const first = (await f.triggers.claimDueSchedules(new Date(trigger.nextFireAt!)))
      .occurrences[0]!;
    const at = new Date(Date.now() + 120_000);
    const finalScript = { interpreter: null, text: "console.log('final')" };
    const changed = await f.triggers.update({
      actorThreadId: null,
      triggerId: trigger.id,
      ownerId: fixture.userId,
      expectedRevisionId: revision.id,
      name: "Final check",
      script: finalScript,
      source: { kind: "schedule", schedule: { kind: "at", at: at.toISOString() } },
    });
    expect(changed.trigger.nextFireAt).toBe(at.toISOString());
    await f.triggers.claimDueSchedules(at);
    const queued = await f.store.claimNextCommand(fixture.environmentId, "wake");
    const { occurrence, script } = await f.triggers.loadDispatchContext(queued!.command.id);
    expect(script).toEqual(finalScript);
    expect(occurrence.revisionId).toBe(changed.revision.id);
    await runClaimedOccurrence(f, fixture, occurrence.commandId, occurrence.id, "wake");
    expect(await f.store.claimNextCommand(fixture.environmentId, "again")).toBeNull();
    const ended = await f.triggers.getForOwner(trigger.id, fixture.userId, 10);
    expect(ended?.occurrences.find((run) => run.id === first.id)?.status).toBe("canceled");
    expect(ended?.trigger.status).toBe("archived");
  });

  for (const handoff of [true, false]) {
    it(`refuses a move back to an elapsed time after restart (handoff ${handoff})`, async ({
      storeFixture: f,
    }) => {
      const fixture = await f.createRunFixture("back-elapsed");
      const first = new Date(Date.now() + (handoff ? -1_000 : 60_000));
      const later = new Date(Date.now() + 120_000);
      const { trigger, revision } = await createReminder(f, fixture, "back-elapsed", first);
      if (handoff) {
        const old = (await f.triggers.claimDueSchedules(first)).occurrences[0]!;
        await f.store.claimCommand(old.commandId, "initial");
        await f.triggers.startExecution({
          runnerId: fixture.runnerId,
          runnerBootId: "start",
          commandId: old.commandId,
        });
      }
      const moved = await moveReminder(f, fixture, trigger.id, revision.id, later);
      expect(moved.trigger.nextFireAt).toBe(later.toISOString());
      await f.store.recoverCommandsAfterHostRestart();
      await f.triggers.attachRunnerFirings({
        runnerId: fixture.runnerId,
        runnerBootId: "restart",
        dispatchingOccurrenceIds: [],
        firings: [],
      });
      const hold = pauseAfterLock(
        f.database,
        (node) => node.includes('"name":"triggers"') && node.includes("ForNoKeyUpdate"),
      );
      const save = moveReminder(
        f,
        fixture,
        trigger.id,
        moved.revision.id,
        first,
        new TriggerStore(hold.database),
      );
      try {
        await hold.reached;
        // In the no-handoff case the time was valid on submission but passes while saving.
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(first.getTime() + 1_000);
        hold.release();
        await expect(save).rejects.toMatchObject({
          code: "bad_request",
          reason: "reminder-time-passed",
          message: "That time has passed. Choose a later time.",
        });
      } finally {
        hold.release();
        vi.useRealTimers();
      }
      const saved = await f.triggers.getForOwner(trigger.id, fixture.userId, 1);
      expect(saved?.revision.id).toBe(moved.revision.id);
      expect(saved?.trigger.nextFireAt).toBe(later.toISOString());
      await f.triggers.claimDueSchedules(later);
      const detail = await f.triggers.getForOwner(trigger.id, fixture.userId, 10);
      expect(detail?.trigger).toMatchObject({ status: "active", nextFireAt: null });
      expect(detail?.occurrences.filter((r) => r.status !== "canceled")).toMatchObject([
        { status: "pending", revisionId: moved.revision.id },
      ]);
    });
  }

  it("keeps exactly one run through accepted and refused changes to an active reminder", async ({
    storeFixture: f,
  }) => {
    const fixture = await f.createRunFixture("one-plan");
    const due = new Date(Date.now() - 1_000);
    const past = new Date(due.getTime() - 1_000);
    const later = new Date(Date.now() + 60_000);
    const { trigger, revision } = await createReminder(f, fixture, "one-plan", due);
    const expectPlan = async (at: Date, revisionId: TriggerRevisionId) => {
      const detail = (await f.triggers.getForOwner(trigger.id, fixture.userId, 10))!;
      expect(detail.trigger.status).toBe("active");
      expect(detail.revision.id).toBe(revisionId);
      const times = detail.occurrences.flatMap(({ status, event }) =>
        (status === "pending" || status === "running") && event.source.kind === "schedule"
          ? [event.source.scheduledFor]
          : [],
      );
      if (detail.trigger.nextFireAt) times.push(detail.trigger.nextFireAt);
      expect(times).toEqual([at.toISOString()]);
    };

    // An edit carrying the original time must preserve a tick Home has yet to claim.
    const same = await moveReminder(f, fixture, trigger.id, revision.id, due);
    await expectPlan(due, same.revision.id);
    await f.triggers.claimDueSchedules();
    await expect(
      moveReminder(f, fixture, trigger.id, same.revision.id, past),
    ).rejects.toMatchObject({ reason: "reminder-time-passed" });
    await expectPlan(due, same.revision.id);

    const moved = await moveReminder(f, fixture, trigger.id, same.revision.id, later);
    await expectPlan(later, moved.revision.id);
    const [queued] = (await f.triggers.claimDueSchedules(later)).occurrences;
    await f.store.claimCommand(queued!.commandId, "starting");
    await f.triggers.startExecution({
      commandId: queued!.commandId,
      runnerId: fixture.runnerId,
      runnerBootId: "starting",
    });
    await expect(
      moveReminder(f, fixture, trigger.id, moved.revision.id, due),
    ).rejects.toMatchObject({ reason: "reminder-time-passed" });
    await expectPlan(later, moved.revision.id);
    const unchanged = await moveReminder(f, fixture, trigger.id, moved.revision.id, later);
    await expectPlan(later, unchanged.revision.id);
  });

  it("runs only the moved time after the first handoff was refused", async ({
    storeFixture: f,
  }) => {
    const fixture = await f.createRunFixture("refused");
    const first = new Date(Date.now() - 1_000);
    const later = new Date(Date.now() + 60_000);
    const { trigger, revision } = await createReminder(f, fixture, "refused", first);
    const old = (await f.triggers.claimDueSchedules(first)).occurrences[0]!;
    await f.store.claimCommand(old.commandId, "before");
    await f.triggers.startExecution({
      commandId: old.commandId,
      runnerBootId: "before",
      runnerId: fixture.runnerId,
    });
    // The reminder moves while Home is preparing the command, before it sends anything.
    const moved = await moveReminder(f, fixture, trigger.id, revision.id, later);
    const scheduled = (await f.triggers.claimDueSchedules(later)).occurrences[0]!;
    expect(scheduled.revisionId).toBe(moved.revision.id);
    await f.store.retryCommand(old.commandId, new Error("offline"), { provenNotStarted: true });
    const ran = [];
    for (const boot of ["wake", "again"]) {
      const claim = await f.store.claimNextCommand(fixture.environmentId, boot);
      if (!claim) break;
      const run = [old, scheduled].find((r) => r.commandId === claim.command.id)!;
      const result = await runClaimedOccurrence(f, fixture, run.commandId, run.id, boot);
      expect(result?.status).toBe("succeeded");
      ran.push(run.event.source);
    }
    expect(ran).toEqual([scheduled.event.source]);
  });

  it("does not tell the task a moved reminder will never run again on its own", async ({
    storeFixture: f,
  }) => {
    const fixture = await f.createRunFixture("moved-notice");
    const first = new Date(Date.now() - 1_000);
    const later = new Date(Date.now() + 60_000);
    const { trigger, revision } = await createReminder(f, fixture, "moved-notice", first);
    const old = (await f.triggers.claimDueSchedules(first)).occurrences[0]!;
    const runner = { runnerId: fixture.runnerId, runnerBootId: "boot" };
    await f.store.claimCommand(old.commandId, "before");
    await f.triggers.startExecution({ ...runner, commandId: old.commandId });
    await f.store.markCommandFrameSent(old.commandId);
    await moveReminder(f, fixture, trigger.id, revision.id, later);
    const attached = await f.triggers.attachRunnerFirings({
      ...runner,
      dispatchingOccurrenceIds: [],
      firings: [],
    });
    expect(attached.settledUnknownCount).toBe(1);
    const history = await f.triggers.getForOwner(trigger.id, fixture.userId, 1);
    expect(history?.occurrences[0]).toMatchObject({ id: old.id, status: "unknown" });
    const notices = await new AutomationFailureStore(f.database).listDue();
    const due = await f.triggers.claimDueSchedules(later);
    expect(due.occurrences).toHaveLength(1);
    // This reason tells the task it was the only scheduled run and suggests Run now.
    expect(notices).not.toContainEqual(
      expect.objectContaining({
        triggerId: trigger.id,
        reason: "outcome-unknown",
      }),
    );
  });

  it("keeps a moved reminder live when an older success arrives during its run", async ({
    storeFixture: f,
  }) => {
    const fixture = await f.createRunFixture("later-proof");
    const first = new Date(Date.now() - 1_000);
    const later = new Date(Date.now() + 60_000);
    const { trigger, revision } = await createReminder(f, fixture, "later-proof", first);
    const old = (await f.triggers.claimDueSchedules(first)).occurrences[0]!;
    const runner = { runnerId: fixture.runnerId, runnerBootId: "boot" };
    await f.store.claimCommand(old.commandId, "before");
    const earlier = await f.triggers.startExecution({ ...runner, commandId: old.commandId });
    await f.store.markCommandFrameSent(old.commandId);
    await moveReminder(f, fixture, trigger.id, revision.id, later);
    const attached = await f.triggers.attachRunnerFirings({
      ...runner,
      dispatchingOccurrenceIds: [],
      firings: [],
    });
    expect(attached.settledUnknownCount).toBe(1);
    const next = (await f.triggers.claimDueSchedules(later)).occurrences[0]!;
    await f.store.claimCommand(next.commandId, "after");
    const current = await f.triggers.startExecution({ ...runner, commandId: next.commandId });
    await f.store.markCommandFrameSent(next.commandId);
    const scope = {
      ...runner,
      occurrenceId: next.id,
      executionGeneration: current.executionGeneration,
    };
    expect(await f.triggers.activeFiringCapabilityScope(scope)).not.toBeNull();
    await f.triggers.completeExecution({
      ...runner,
      executionGeneration: earlier.executionGeneration,
      output: {
        completedAt: new Date().toISOString(),
        error: null,
        exitCode: 0,
        occurrenceId: old.id,
        result: null,
        status: "succeeded",
        stderr: "",
        stdout: "",
      },
    });
    const detail = await f.triggers.getForOwner(trigger.id, fixture.userId, 10);
    expect(detail?.occurrences.find((run) => run.id === next.id)?.status).toBe("running");
    expect.soft(detail?.trigger.status).toBe("active");
    expect(await f.triggers.activeFiringCapabilityScope(scope)).not.toBeNull();
  });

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

    // The new time arrives before the first run reports back.
    const dueAgain = await f.triggers.claimDueSchedules(tomorrow);
    expect(dueAgain.occurrences).toHaveLength(1);
    const waiting = dueAgain.occurrences[0]!;
    expect(await f.store.claimNextCommand(fixture.environmentId, "still-running")).toBeNull();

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
    const reminder = await f.triggers.getForOwner(created.trigger.id, fixture.userId, 10);
    expect(reminder?.trigger.status).toBe("active");
    const next = await f.store.claimNextCommand(fixture.environmentId, "after-first");
    expect(next?.command.id).toBe(waiting.commandId);
    await runClaimedOccurrence(f, fixture, waiting.commandId, waiting.id, "after-first");
    const finished = await f.triggers.getForOwner(created.trigger.id, fixture.userId, 10);
    expect(finished?.trigger.status).toBe("archived");
  });

  it("keeps the scheduled reminder when an earlier manual run finishes after it came due", async ({
    storeFixture: f,
  }) => {
    const fixture = await f.createRunFixture("manual-before-due");
    const at = new Date(Date.now() + 60_000);
    const created = await createReminder(f, fixture, "manual-before-due", at);
    const manual = await f.triggers.enqueueManual({
      actorThreadId: null,
      ownerId: fixture.userId,
      triggerId: created.trigger.id,
    });
    const due = await f.triggers.claimDueSchedules(at);
    expect(due.occurrences).toHaveLength(1);
    const first = await f.store.claimNextCommand(fixture.environmentId, "first");
    expect(first?.command.id).toBe(manual.commandId);
    await runClaimedOccurrence(f, fixture, manual.commandId, manual.id, "first");
    const reminder = await f.triggers.getForOwner(created.trigger.id, fixture.userId, 10);
    expect(reminder?.trigger.status).toBe("active");
    const next = await f.store.claimNextCommand(fixture.environmentId, "scheduled");
    const scheduled = due.occurrences[0]!;
    expect(next?.command.id).toBe(scheduled.commandId);
    await runClaimedOccurrence(f, fixture, scheduled.commandId, scheduled.id, "scheduled");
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
