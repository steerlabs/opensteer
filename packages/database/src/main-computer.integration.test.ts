import { expect } from "vitest";
import { assertHomeMayStartWork, homeWaitingReason } from "./index.js";
import {
  ensureMainComputerRow,
  endLease,
  mainComputerStatus,
  readMainComputer,
  recordLeaseRenewed,
  recordSuperseded,
  sealMainComputer,
  unsealMainComputer,
} from "./main-computer-store.js";
import { describeStore } from "./store.integration.test-support.js";
import { settleSealedHomeWork } from "./deployment-adoption.js";
import { readHomeWorkInFlight } from "./main-computer-store.js";

const hour = 60 * 60 * 1_000;

describeStore("The main computer's one fact: may this Home start work", (it) => {
  it("holds queued Runs, never fails them, while the lease is out, sealed or moved, and lets them go after", async ({
    storeFixture,
  }) => {
    const { database, store, createRunFixture, enqueueHumanTrigger } = storeFixture;
    const fixture = await createRunFixture("main-computer-hold");
    const { command, run } = await enqueueHumanTrigger({
      content: [{ type: "text", text: "Held while the lease is out" }],
      idempotencyKey: "main-computer-hold",
      requestedBy: fixture.userId,
      threadId: fixture.threadId,
    });
    const listed = async () =>
      (await store.listPendingCommands()).some(({ id }) => id === command.id);

    // A Home without the row (on its own server) always may.
    expect(await listed()).toBe(true);
    await expect(assertHomeMayStartWork(database)).resolves.toBeUndefined();

    // Account-managed with no lease yet: waits to confirm.
    await ensureMainComputerRow(database);
    expect(await listed()).toBe(false);
    expect(await store.claimCommand(command.id, "held-dispatcher")).toBeNull();
    await expect(assertHomeMayStartWork(database)).rejects.toMatchObject({
      reason: homeWaitingReason,
      standing: "waiting-to-confirm",
      retryable: true,
    });
    expect(mainComputerStatus(await readMainComputer(database), new Date())?.state).toBe(
      "waiting-to-confirm",
    );

    // A renewed lease lets it go on by itself.
    await recordLeaseRenewed(database, {
      leaseUntil: new Date(Date.now() + hour),
      renewedAt: new Date(),
    });
    expect(await listed()).toBe(true);
    await assertHomeMayStartWork(database);

    // The lease ends early (a monotonic clock said so).
    await endLease(database, new Date());
    expect(await listed()).toBe(false);
    await recordLeaseRenewed(database, {
      leaseUntil: new Date(Date.now() + hour),
      renewedAt: new Date(),
    });

    // Sealed: held; unsealed by another transfer: still held; by its own: free again.
    await sealMainComputer(database, { transferId: "transfer-1", at: new Date() });
    expect(await listed()).toBe(false);
    expect(mainComputerStatus(await readMainComputer(database), new Date())?.state).toBe("moving");
    await expect(
      sealMainComputer(database, { transferId: "transfer-2", at: new Date() }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(await unsealMainComputer(database, "transfer-2")).toBe(false);
    expect(await listed()).toBe(false);
    expect(await unsealMainComputer(database, "transfer-1")).toBe(true);
    expect(await listed()).toBe(true);

    // Moved: final, whatever is written after.
    await recordSuperseded(database, { epoch: 2, at: new Date() });
    await recordLeaseRenewed(database, {
      leaseUntil: new Date(Date.now() + hour),
      renewedAt: new Date(),
    });
    expect(await listed()).toBe(false);
    expect(mainComputerStatus(await readMainComputer(database), new Date())).toEqual({
      state: "moved",
      lastBackupAt: null,
      backingUp: false,
      change: null,
    });
    const after = await database
      .selectFrom("runs")
      .innerJoin("commands", "commands.runId", "runs.id")
      .select(["runs.status", "commands.status as commandStatus"])
      .where("runs.id", "=", run.id)
      .executeTakeFirstOrThrow();
    expect(after).toEqual({ status: "queued", commandStatus: "pending" });
  });

  it("fires no schedule while the Home may not start work, and fires it once it may", async ({
    storeFixture,
  }) => {
    const { database, triggers, createRunFixture } = storeFixture;
    const fixture = await createRunFixture("main-computer-schedule");
    const created = await triggers.create({
      actorThreadId: null,
      anchorThreadId: fixture.threadId,
      createdBy: fixture.userId,
      idempotencyKey: "main-computer-schedule",
      name: "Morning",
      script: { interpreter: null, text: "console.log('ok')" },
      source: {
        kind: "schedule",
        schedule: { expression: "0 9 * * *", kind: "cron", timezone: "UTC" },
      },
    });
    const due = new Date(Date.now() - 60_000);
    await database
      .updateTable("triggers")
      .set({ nextFireAt: due })
      .where("id", "=", created.trigger.id)
      .execute();
    await ensureMainComputerRow(database);
    expect((await triggers.claimDueSchedules(new Date())).occurrences).toEqual([]);
    expect(await triggers.nextScheduleAt()).toBeNull();
    await recordLeaseRenewed(database, {
      leaseUntil: new Date(Date.now() + hour),
      renewedAt: new Date(),
    });
    expect((await triggers.nextScheduleAt())?.toISOString()).toBe(due.toISOString());
    const fired = await triggers.claimDueSchedules(new Date());
    expect(fired.occurrences.map((occurrence) => occurrence.triggerId)).toEqual([
      created.trigger.id,
    ]);
    expect(fired.occurrences[0]?.ranLate).toBeUndefined();
  });

  it("marks a run that starts more than a few minutes late, and skips one more than a day overdue with one note", async ({
    storeFixture,
  }) => {
    const { database, triggers, createRunFixture } = storeFixture;
    const fixture = await createRunFixture("main-computer-late");
    const schedule = (suffix: string) =>
      triggers.create({
        actorThreadId: null,
        anchorThreadId: fixture.threadId,
        createdBy: fixture.userId,
        idempotencyKey: `late-${suffix}`,
        name: `Late ${suffix}`,
        script: { interpreter: null, text: "console.log('ok')" },
        source: {
          kind: "schedule",
          schedule: { expression: "0 9 * * *", kind: "cron", timezone: "UTC" },
        },
      });
    const late = await schedule("late");
    const overdue = await schedule("overdue");
    const now = new Date();
    await database
      .updateTable("triggers")
      .set({ nextFireAt: new Date(now.getTime() - 10 * 60_000) })
      .where("id", "=", late.trigger.id)
      .execute();
    await database
      .updateTable("triggers")
      .set({ nextFireAt: new Date(now.getTime() - 3 * 24 * hour) })
      .where("id", "=", overdue.trigger.id)
      .execute();
    const claimed = await triggers.claimDueSchedules(now);
    expect(claimed.occurrences.map(({ triggerId, ranLate }) => ({ triggerId, ranLate }))).toEqual([
      { triggerId: late.trigger.id, ranLate: true },
    ]);
    expect(
      (
        await database
          .selectFrom("triggerOccurrences")
          .select("ranLate")
          .where("triggerId", "=", late.trigger.id)
          .executeTakeFirstOrThrow()
      ).ranLate,
    ).toBe(true);
    const skipped = await database
      .selectFrom("triggers")
      .select(["nextFireAt", "status"])
      .where("id", "=", overdue.trigger.id)
      .executeTakeFirstOrThrow();
    expect(skipped.status).toBe("active");
    expect(skipped.nextFireAt!.getTime()).toBeGreaterThan(now.getTime());
    expect(
      await database
        .selectFrom("automationFailureNotices")
        .select("reason")
        .where("triggerId", "=", overdue.trigger.id)
        .execute(),
    ).toEqual([{ reason: "skipped-overdue" }]);
    expect(
      await database
        .selectFrom("triggerOccurrences")
        .select("id")
        .where("triggerId", "=", overdue.trigger.id)
        .execute(),
    ).toEqual([]);
  });
  it("settles a sealed Home's Run that could not be proven stopped as unknown, leaving nothing in flight", async ({
    storeFixture,
  }) => {
    const { database, startRunFixture } = storeFixture;
    const fixture = await startRunFixture("main-computer-seal");
    await database
      .updateTable("runs")
      .set({ status: "running" })
      .where("id", "=", fixture.run.id)
      .execute();
    await ensureMainComputerRow(database);
    await sealMainComputer(database, { transferId: "transfer-seal", at: new Date() });
    expect((await readHomeWorkInFlight(database)).runs.map(({ runId }) => runId)).toEqual([
      fixture.run.id,
    ]);
    await settleSealedHomeWork(database, {
      links: { threadUrl: (threadId) => `http://localhost/tasks/${threadId}` },
      liveOperationIds: new Set(),
    });
    expect(await readHomeWorkInFlight(database)).toEqual({
      runs: [],
      runningOccurrences: 0,
      dispatchedCommands: 0,
      openOperations: 0,
    });
    const settled = await database
      .selectFrom("runs")
      .select(["status", "failure"])
      .where("id", "=", fixture.run.id)
      .executeTakeFirstOrThrow();
    expect(settled.status).toBe("failed");
    expect(settled.failure).toMatchObject({ code: "execution_termination_unproven" });
  });
});
