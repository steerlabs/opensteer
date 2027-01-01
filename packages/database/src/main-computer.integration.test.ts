import { sql } from "kysely";
import { expect } from "vitest";
import {
  admitExecution,
  assertHomeMayStartWork,
  commandHolds,
  commandRule,
  homeWaitingReason,
} from "./index.js";
import { commandRow, type CommandRow } from "@opensteer/protocol/command-table";
import {
  ensureMainComputerRow,
  endLease,
  mainComputerStatus,
  readMainComputer,
  recordClockWrong,
  recordDeclinedCloudComputer,
  recordLeaseRenewed,
  recordPaused,
  recordSuperseded,
  recordTransferCompleted,
  sealMainComputer,
  unsealMainComputer,
  writeMainComputerChange,
} from "./main-computer-store.js";
import {
  describeStore,
  pendingEvent,
  testContinuationIdentity,
  testMessagingRunnerId,
  testModelSelection,
} from "./store.integration.test-support.js";
import { readPersonalShellSnapshot } from "./snapshot-store.js";
import { settleSealedHomeWork } from "./deployment-adoption.js";
import {
  moveStopKey,
  readHomeDatabaseBytes,
  readHomeWorkInFlight,
  mainComputerTargetGone,
  resolveMainComputerTarget,
} from "./main-computer-store.js";
import { createId, DeviceIdSchema, ThreadAccessModeSchema, type DeviceId } from "@opensteer/core";
import { machineAccessPolicyDefault } from "@opensteer/protocol";
import type { MainComputerStatus } from "@opensteer/protocol/personal-sync";
import { jsonValue } from "./store-primitives.js";

const hour = 60 * 60 * 1_000;

describeStore("The main computer's one fact: may this Home start work", (it) => {
  it("leaves an unnamed task alone across restart until this Home may work again", async ({
    storeFixture,
  }) => {
    const { database, store, startRunFixture } = storeFixture;
    const { threadId } = await startRunFixture("title-after-restart");
    await database
      .updateTable("threads")
      .where("id", "=", threadId)
      .set({ titleSource: "provisional" })
      .execute();
    const names = async () =>
      (await store.listThreadNamingCandidates()).some(({ id }) => id === threadId);
    const input = () => store.getThreadNamingInput(threadId);
    const renew = () =>
      recordLeaseRenewed(database, {
        leaseUntil: new Date(Date.now() + hour),
        renewedAt: new Date(),
      });
    // Self-hosted, with no main-computer row.
    expect(await names()).toBe(true);
    expect(await input()).toMatchObject({ threadId });
    await ensureMainComputerRow(database);
    await renew();
    expect(await input()).toMatchObject({ threadId });
    // Restart clears even an unexpired lease. Neither a scan nor an already queued title can run.
    await endLease(database);
    expect(await names()).toBe(false);
    expect(await input()).toBeNull();
    // A late renewal, on a Mac or a Cloud Computer, lets that same job go ahead.
    await renew();
    expect(await names()).toBe(true);
    expect(await input()).toMatchObject({ threadId });
    await sealMainComputer(database, { transferId: "title-move", at: new Date() });
    expect(await input()).toBeNull();
  });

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
    await expect(
      admitExecution(database, { ownerUserId: fixture.userId, subject: { kind: "person" } }),
    ).rejects.toMatchObject({
      reason: homeWaitingReason,
      standing: "waiting-to-confirm",
    });
    await expect(
      admitExecution(database, {
        ownerUserId: fixture.userId,
        subject: { kind: "person" },
        allowWhileHomeHeld: true,
      }),
    ).resolves.toMatchObject({ actor: "person" });
    // Held, and a pause only once the Account was asked.
    expect(mainComputerStatus(await readMainComputer(database))?.state).toBe("ok");
    await recordPaused(database, { at: new Date(), leaseTaken: false });
    expect(mainComputerStatus(await readMainComputer(database))?.state).toBe("waiting-to-confirm");

    // A renewed lease lets it go on by itself.
    await recordLeaseRenewed(database, {
      leaseUntil: new Date(Date.now() + hour),
      renewedAt: new Date(),
    });
    expect(await listed()).toBe(true);
    await assertHomeMayStartWork(database);

    // The lease ends early (a monotonic clock said so).
    await endLease(database);
    expect(await listed()).toBe(false);
    await recordLeaseRenewed(database, {
      leaseUntil: new Date(Date.now() + hour),
      renewedAt: new Date(),
    });

    // Sealed: held; unsealed by another transfer: still held; by its own: free again.
    const sealedAt = new Date(Date.now() - 300_000);
    await sealMainComputer(database, { transferId: "transfer-1", at: sealedAt });
    await sealMainComputer(database, { transferId: "transfer-1", at: new Date() });
    expect(await listed()).toBe(false);
    const sealed = await readMainComputer(database);
    expect(sealed?.sealedAt).toEqual(sealedAt);
    expect(mainComputerStatus(sealed, sealedAt.getTime() + 300_000)).toMatchObject({
      state: "moving",
      pausedForMs: 300_000,
    });
    expect(mainComputerStatus(sealed, sealedAt.getTime() - 1)?.pausedForMs).toBe(0);
    await expect(
      sealMainComputer(database, { transferId: "transfer-2", at: new Date() }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(await unsealMainComputer(database, "transfer-2")).toBe(false);
    expect(await listed()).toBe(false);
    expect(await unsealMainComputer(database, "transfer-1")).toBe(true);
    expect(await listed()).toBe(true);
    expect(mainComputerStatus(await readMainComputer(database))).not.toHaveProperty("pausedForMs");
    const next = new Date();
    await sealMainComputer(database, { transferId: "transfer-2", at: next });
    expect((await readMainComputer(database))?.sealedAt).toEqual(next);
    expect(await unsealMainComputer(database, "transfer-2")).toBe(true);

    // Moved: final, whatever is written after.
    await recordSuperseded(database, { epoch: 2, at: new Date() });
    await recordLeaseRenewed(database, {
      leaseUntil: new Date(Date.now() + hour),
      renewedAt: new Date(),
    });
    expect(await listed()).toBe(false);
    expect(mainComputerStatus(await readMainComputer(database))).toEqual({
      state: "moved",
      lastBackupAt: null,
      backingUp: false,
      change: null,
      target: null,
    });
    const after = await database
      .selectFrom("runs")
      .innerJoin("commands", "commands.runId", "runs.id")
      .select(["runs.status", "commands.status as commandStatus"])
      .where("runs.id", "=", run.id)
      .executeTakeFirstOrThrow();
    expect(after).toEqual({ status: "queued", commandStatus: "pending" });
  });

  it("clears an ended lease, so no clock set back later finds it current", async ({
    storeFixture,
  }) => {
    const { database, createRunFixture } = storeFixture;
    await createRunFixture("main-computer-ended");
    await ensureMainComputerRow(database);
    const renewedAt = new Date();
    const lease = { leaseUntil: new Date(renewedAt.getTime() + hour), renewedAt };
    expect(await recordLeaseRenewed(database, lease)).toMatchObject({
      leaseUntil: lease.leaseUntil,
      pausedAt: null,
    });
    await expect(assertHomeMayStartWork(database)).resolves.toBeUndefined();

    // Ended (a Host start, or its clock): gone, not shortened, and not yet a pause.
    await endLease(database);
    const ended = await readMainComputer(database);
    expect(ended?.leaseUntil).toBeNull();
    expect(mainComputerStatus(ended)?.state).toBe("ok");
    await expect(assertHomeMayStartWork(database)).rejects.toMatchObject({
      reason: homeWaitingReason,
    });

    // Refused for its time: the apps say to check the date and time while it waits.
    await recordPaused(database, { at: new Date(), leaseTaken: false });
    await recordClockWrong(database, new Date());
    expect(mainComputerStatus(await readMainComputer(database))).toMatchObject({
      state: "waiting-to-confirm",
      clockWrong: true,
    });
    await recordClockWrong(database, null);
    expect(mainComputerStatus(await readMainComputer(database))?.clockWrong).toBeUndefined();
  });

  it("forgets the move's archive key and download token once moved, and still names where it went", async ({
    storeFixture,
  }) => {
    const { database, createRunFixture } = storeFixture;
    await createRunFixture("main-computer-moved");
    await ensureMainComputerRow(database);
    await sealMainComputer(database, { transferId: "transfer-1", at: new Date() });
    await writeMainComputerChange(database, {
      step: "waiting",
      target: { kind: "device", deviceId: "device-1", name: "Studio Mac" },
      transferId: "transfer-1",
      archiveId: "archive-1",
      dataKey: Buffer.alloc(32, 7).toString("base64"),
      downloadToken: `otd_${"D".repeat(43)}`,
      sizeBytes: 1024,
      fraction: 1,
    });

    await recordSuperseded(database, { epoch: 2, at: new Date() });
    const moved = await readMainComputer(database);
    expect(moved?.change).toEqual({
      step: "waiting",
      target: { kind: "device", deviceId: "device-1", name: "Studio Mac" },
      transferId: "transfer-1",
      archiveId: "archive-1",
      sizeBytes: 1024,
      fraction: 1,
    });
    expect(mainComputerStatus(moved)).toMatchObject({
      state: "moved",
      target: { kind: "mac", name: "Studio Mac" },
    });

    // Recorded again (another lease answer): nothing to forget, nothing breaks.
    await recordSuperseded(database, { epoch: 3, at: new Date() });
    expect((await readMainComputer(database))?.supersededEpoch).toBe(2);
    // And no lease is ever recorded here again.
    expect(
      await recordLeaseRenewed(database, { leaseUntil: new Date(), renewedAt: new Date() }),
    ).toBeUndefined();
  });

  it("tells every app each change it shows, as it happens or when it resumes, and nothing else", async ({
    storeFixture,
  }) => {
    const { database, createRunFixture } = storeFixture;
    const { userId } = await createRunFixture("main-computer-feed");
    const shell = async (afterSequence?: string) => {
      const { deploymentId, epoch } = await database
        .selectFrom("clientSyncState")
        .select(["deploymentId", "epoch"])
        .executeTakeFirstOrThrow();
      return readPersonalShellSnapshot(database, {
        viewerId: userId,
        ...(afterSequence === undefined
          ? {}
          : {
              cursor: { deploymentId, epoch, viewerId: userId, scopeKey: "shell", afterSequence },
            }),
      });
    };
    let { sequence } = (await shell()).state;
    let held: unknown;
    /** The states an app that last heard `sequence` is told of once `write` is done. */
    const told = async (write: Promise<unknown>) => {
      await write;
      const [resumed, fresh] = [await shell(sequence), await shell()];
      if (resumed.kind !== "replay" || fresh.kind !== "snapshot") throw new Error("not resumed");
      sequence = resumed.state.sequence;
      const rows = resumed.commits
        .flatMap(({ changes }) => changes)
        .filter(({ entityKind }) => entityKind === "main-computer");
      for (const row of rows) held = row.value;
      // Resuming always ends where reading everything again would, aside from live pause elapsed ms.
      const stripElapsed = (value: unknown) => {
        if (!value || typeof value !== "object") return value;
        const { pausedForMs: _, ...rest } = value as MainComputerStatus;
        return rest;
      };
      expect(stripElapsed(held)).toEqual(stripElapsed(fresh.snapshot.mainComputer));
      if (fresh.snapshot.mainComputer?.state === "moving") {
        const fromReplay = (held as MainComputerStatus | undefined)?.pausedForMs;
        expect(fromReplay).toEqual(expect.any(Number));
        expect(fresh.snapshot.mainComputer.pausedForMs).toBeGreaterThanOrEqual(fromReplay!);
      }
      return rows.map(({ value }) => (value as MainComputerStatus).state);
    };
    const renew = (leaseUntil = new Date(Date.now() + hour)) =>
      recordLeaseRenewed(database, { leaseUntil, renewedAt: new Date() });
    const pause = (leaseTaken = false) => recordPaused(database, { at: new Date(), leaseTaken });
    const move = (change: Readonly<Record<string, unknown>>) =>
      writeMainComputerChange(database, {
        target: { kind: "device", name: "Studio Mac" },
        ...change,
      });

    // Signed in, and held until its first lease: no pause.
    expect(await told(ensureMainComputerRow(database))).toEqual(["ok"]);
    expect(await told(ensureMainComputerRow(database))).toEqual([]);
    expect(await told(pause())).toEqual(["waiting-to-confirm"]);
    expect(await told(pause())).toEqual([]);
    expect(await told(renew())).toEqual(["ok"]);
    // Every five minutes, with nothing to say.
    expect(await told(renew())).toEqual([]);
    // Run out, then cleared: work waits at once, and the apps hear only of a pause.
    expect(await told(renew(new Date(Date.now() - hour)))).toEqual([]);
    await expect(assertHomeMayStartWork(database)).rejects.toMatchObject({
      reason: homeWaitingReason,
    });
    expect(await told(endLease(database))).toEqual([]);
    expect(await told(pause())).toEqual(["waiting-to-confirm"]);
    expect(await told(recordClockWrong(database, new Date()))).toEqual(["waiting-to-confirm"]);
    expect(held).toMatchObject({ clockWrong: true });
    expect(await told(recordClockWrong(database, null))).toEqual(["waiting-to-confirm"]);
    expect(await told(pause(true))).toEqual(["waiting-to-confirm"]);
    expect(held).toMatchObject({ startedElsewhere: true });
    expect(await told(pause())).toEqual(["waiting-to-confirm"]);
    expect(held).not.toHaveProperty("startedElsewhere");
    expect(await told(renew())).toEqual(["ok"]);

    // A move, step by step.
    expect(await told(move({ step: "beginning" }))).toEqual(["ok"]);
    expect(await told(sealMainComputer(database, { transferId: "t", at: new Date() }))).toEqual([
      "moving",
    ]);
    expect(await told(sealMainComputer(database, { transferId: "t", at: new Date() }))).toEqual([]);
    expect(await told(move({ step: "backing-up", fraction: 0.5 }))).toEqual(["moving"]);
    expect(held).toMatchObject({ change: { step: "backing-up", fraction: 0.5 } });
    expect(await told(recordDeclinedCloudComputer(database, "cc_other"))).toEqual([]);
    expect(await told(unsealMainComputer(database, "t"))).toEqual(["ok"]);
    expect(await told(writeMainComputerChange(database, null))).toEqual(["ok"]);
    expect(await told(recordSuperseded(database, { epoch: 2, at: new Date() }))).toEqual(["moved"]);
    expect(await told(recordSuperseded(database, { epoch: 3, at: new Date() }))).toEqual([]);
  });

  it("reports no backup, whatever an earlier release recorded", async ({ storeFixture }) => {
    const { database, createRunFixture } = storeFixture;
    await createRunFixture("main-computer-backup");
    await ensureMainComputerRow(database);
    await recordLeaseRenewed(database, {
      leaseUntil: new Date(Date.now() + hour),
      renewedAt: new Date(),
    });
    await database
      .updateTable("mainComputer")
      .set({ lastBackupAt: new Date(), backupStartedAt: new Date() })
      .execute();
    expect(mainComputerStatus(await readMainComputer(database))).toMatchObject({
      state: "ok",
      lastBackupAt: null,
      backingUp: false,
    });
  });

  it("says by its own size how long a switch pauses agents", async ({ storeFixture }) => {
    const { database, createRunFixture } = storeFixture;
    await createRunFixture("main-computer-pause");
    await ensureMainComputerRow(database);
    const row = (await readMainComputer(database))!;
    // This made-up Home is small.
    expect(mainComputerStatus(row)!.pause).toBe("minute");
    const pause = (databaseBytes: string) => mainComputerStatus({ ...row, databaseBytes })!.pause;
    expect(pause("999999999")).toBe("minute");
    expect(pause("1000000000")).toBe("minutes");
    // Once it moved there is nothing to wait for here.
    await recordSuperseded(database, { epoch: 2, at: new Date() });
    expect(mainComputerStatus(await readMainComputer(database))).not.toHaveProperty("pause");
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

  it("holds active watches while the Home may not start work, and resumes them once it may", async ({
    storeFixture,
  }) => {
    const { database, triggers, createRunFixture } = storeFixture;
    const fixture = await createRunFixture("main-computer-watch");
    const created = await triggers.create({
      actorThreadId: null,
      anchorThreadId: fixture.threadId,
      createdBy: fixture.userId,
      idempotencyKey: "main-computer-watch",
      name: "Inbox watch",
      script: { interpreter: null, text: "console.log('watch')" },
      source: { kind: "watch" },
    });
    const reconcile = () =>
      triggers.reconcileWatchesForRunner({
        earlierBootsContained: true,
        environmentId: fixture.environmentId,
        leaseExpiresAt: new Date(Date.now() + hour),
        runnerBootId: "boot_1",
        runnerConnectionGeneration: 1,
        runnerId: fixture.runnerId,
      });

    await ensureMainComputerRow(database);
    const held = await reconcile();
    expect(held.activations).toEqual([]);
    const activationRow = await database
      .selectFrom("triggerWatchActivations")
      .select(["id", "desired", "executionGeneration", "revisionId"])
      .where("triggerId", "=", created.trigger.id)
      .executeTakeFirstOrThrow();
    expect(activationRow.desired).toBe("active");
    await expect(
      triggers.assertActiveWatchBinding({
        activationId: activationRow.id,
        anchorThreadId: fixture.threadId,
        createdBy: fixture.userId,
        environmentId: fixture.environmentId,
        executionGeneration: Number(activationRow.executionGeneration),
        revisionId: activationRow.revisionId,
        triggerId: created.trigger.id,
      }),
    ).rejects.toMatchObject({ code: "forbidden" });

    await recordLeaseRenewed(database, {
      leaseUntil: new Date(Date.now() + hour),
      renewedAt: new Date(),
    });
    const active = await reconcile();
    expect(active.activations.map((entry) => entry.activation.triggerId)).toEqual([
      created.trigger.id,
    ]);
    await expect(
      triggers.assertActiveWatchBinding({
        activationId: active.activations[0]!.activation.id,
        anchorThreadId: fixture.threadId,
        createdBy: fixture.userId,
        environmentId: fixture.environmentId,
        executionGeneration: active.activations[0]!.activation.executionGeneration,
        revisionId: active.activations[0]!.activation.revisionId,
        triggerId: created.trigger.id,
      }),
    ).resolves.toBeUndefined();
  });

  it("marks a run that was queued on time but waited for its computer to wake up", async ({
    storeFixture,
  }) => {
    const { createRunFixture, store, triggers } = storeFixture;
    const fixture = await createRunFixture("late-handoff");
    const due = new Date(Date.now() - 10 * 60_000);
    const { trigger } = await triggers.create({
      actorThreadId: null,
      anchorThreadId: fixture.threadId,
      createdBy: fixture.userId,
      idempotencyKey: "late-handoff",
      name: "Waiting for the computer",
      script: { interpreter: null, text: "console.log('ok')" },
      source: { kind: "schedule", schedule: { at: due.toISOString(), kind: "at" } },
    });
    const [queued] = (await triggers.claimDueSchedules(due)).occurrences;
    expect(queued?.ranLate).toBeUndefined();
    await store.claimCommand(queued!.commandId, "wake");
    await triggers.startExecution({
      commandId: queued!.commandId,
      runnerBootId: "wake",
      runnerId: fixture.runnerId,
    });
    const detail = await triggers.getForOwner(trigger.id, fixture.userId, 1);
    expect(detail?.occurrences[0]).toMatchObject({ status: "running", ranLate: true });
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
      activeDeliveries: 0,
    });
    const settled = await database
      .selectFrom("runs")
      .select(["status", "failure"])
      .where("id", "=", fixture.run.id)
      .executeTakeFirstOrThrow();
    expect(settled.status).toBe("failed");
    expect(settled.failure).toMatchObject({ code: "execution_termination_unproven" });
  });

  for (const forMove of [true, false])
    it(`${forMove ? "lets a Run stopped for a move go on, told what it was doing" : "ends a Run a person stopped"}`, async ({
      storeFixture,
    }) => {
      const { database, store, startRunFixture } = storeFixture;
      const f = await startRunFixture("main-computer-stop");
      const report = (
        event: Pick<Parameters<typeof pendingEvent>[0], "ordinal" | "type" | "data">,
      ) =>
        store.commitRunnerEvent({
          environmentId: f.environmentId,
          runnerBootId: f.runnerBootId,
          runnerId: f.runnerId,
          event: pendingEvent({
            environmentId: f.environmentId,
            bindingGeneration: f.bindingGeneration,
            runId: f.run.id,
            threadId: f.threadId,
            ...event,
          } as Parameters<typeof pendingEvent>[0]),
        });
      await report({
        ordinal: 1,
        type: "tool.started",
        data: {
          callId: "mail",
          tool: { namespace: "claude", name: "Bash" },
          arguments: { command: "send-the-report --to ada" },
        },
      });
      await store.enqueueRunnerControl({
        type: "run.interrupt",
        idempotencyKey: "main-computer-stop",
        keepQueueRunning: true,
        ...(forMove ? { forMove } : {}),
        requestedBy: f.userId,
        runId: f.run.id,
        threadId: f.threadId,
      });
      await report({ ordinal: 2, type: "run.interrupted", data: { status: "interrupted" } });
      expect((await readHomeWorkInFlight(database)).runs).toEqual([]);
      const run = await database
        .selectFrom("runs")
        .select(["status", "interruptedCause"])
        .where("id", "=", f.run.id)
        .executeTakeFirstOrThrow();
      expect(run).toEqual({ status: forMove ? "queued" : "interrupted", interruptedCause: null });
      const notes = JSON.stringify(
        await database
          .selectFrom("messages")
          .select("content")
          .where("threadId", "=", f.threadId)
          .where("kind", "=", "continuation")
          .execute(),
      );
      if (!forMove) return expect(notes).toBe("[]");
      expect(notes).toContain("to switch to another computer");
      // What it had begun may have happened: it is told so, and what it was.
      expect(notes).toContain("check before repeating anything with side effects");
      expect(notes).toContain("send-the-report --to ada");
    });

  it("stops an agent again in the next pause of the same move, after it went on in between", async ({
    storeFixture,
  }) => {
    const { database, store, startRunFixture } = storeFixture;
    const f = await startRunFixture("main-computer-second-pause");
    await ensureMainComputerRow(database);
    await recordLeaseRenewed(database, {
      leaseUntil: new Date(Date.now() + hour),
      renewedAt: new Date(),
    });
    const transferId = "transfer-twice";
    let bindingGeneration = f.bindingGeneration;
    for (const ordinal of [1, 2]) {
      await sealMainComputer(database, { transferId, at: new Date() });
      const { runs } = await readHomeWorkInFlight(database);
      expect(runs).toMatchObject([{ runId: f.run.id, bindingGeneration }]);
      const stop = () =>
        store.enqueueRunnerControl({
          type: "run.interrupt",
          idempotencyKey: moveStopKey(transferId, runs[0]!),
          keepQueueRunning: true,
          forMove: true,
          requestedBy: f.userId,
          runId: f.run.id,
          threadId: f.threadId,
        });
      // A pause that is tried again asks for the same stop.
      expect(await stop()).toMatchObject({ wasDuplicate: false });
      expect(await stop()).toMatchObject({ wasDuplicate: true });
      await store.commitRunnerEvent({
        environmentId: f.environmentId,
        runnerBootId: f.runnerBootId,
        runnerId: f.runnerId,
        event: pendingEvent({
          environmentId: f.environmentId,
          bindingGeneration,
          runId: f.run.id,
          threadId: f.threadId,
          ordinal,
          type: "run.interrupted",
          data: { status: "interrupted" },
        }),
      });
      expect((await readHomeWorkInFlight(database)).runs).toEqual([]);
      const { status } = await database
        .selectFrom("runs")
        .select("status")
        .where("id", "=", f.run.id)
        .executeTakeFirstOrThrow();
      expect(status).toBe("queued");
      if (ordinal === 2) break;
      // The last files took too long: everybody goes on until the next pause.
      await unsealMainComputer(database, transferId);
      const execute = (await store.listPendingCommands()).find(
        ({ runId, type }) => runId === f.run.id && type === "run.execute",
      )!;
      expect(await store.claimCommand(execute.id, "second-pause-dispatcher")).not.toBeNull();
      ({ bindingGeneration } = await store.acquireExecutionBinding({
        bindingLeaseExpiresAt: new Date(Date.now() + 60_000),
        continuationIdentity: testContinuationIdentity,
        harnessInstanceId: f.harnessInstance.id,
        leaseTokenHash: "second-pause-lease",
        runnerBootId: f.runnerBootId,
        runnerId: f.runnerId,
        runId: f.run.id,
        threadId: f.threadId,
      }));
    }
  });

  it("ends a Run stopped for a move when nothing can take its place, and records its report", async ({
    storeFixture,
  }) => {
    const { database, store, startRunFixture } = storeFixture;
    const f = await startRunFixture("main-computer-refused");
    await store.enqueueRunnerControl({
      type: "run.interrupt",
      idempotencyKey: "main-computer-refused",
      keepQueueRunning: true,
      forMove: true,
      requestedBy: f.userId,
      runId: f.run.id,
      threadId: f.threadId,
    });
    await sql`create function refuse_replacement() returns trigger language plpgsql as $$
      begin raise check_violation; end $$`.execute(database);
    await sql`create trigger refuse_replacement before insert on commands
      for each row when (new.type = 'run.execute' and new.run_id = ${sql.lit(f.run.id)})
      execute function refuse_replacement()`.execute(database);
    // Its lease is good: were the report not recorded, the Runner would send it again without end.
    expect(
      await store.commitRunnerEvent({
        environmentId: f.environmentId,
        runnerBootId: f.runnerBootId,
        runnerId: f.runnerId,
        event: pendingEvent({
          environmentId: f.environmentId,
          bindingGeneration: f.bindingGeneration,
          runId: f.run.id,
          threadId: f.threadId,
          ordinal: 1,
          type: "run.interrupted",
          data: { status: "interrupted" },
        }),
      }),
    ).toMatchObject({ throughOrdinal: 1, replayed: false });
    expect(
      await database
        .selectFrom("runs")
        .select(["status", "interruptedCause"])
        .where("id", "=", f.run.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ status: "interrupted", interruptedCause: "lease-lost" });
    expect((await readHomeWorkInFlight(database)).runs).toEqual([]);
  });

  it("never finishes a task's delegation as failed when the seal could not confirm its Run stopped", async ({
    storeFixture,
  }) => {
    const { database, store, startRunFixture } = storeFixture;
    const f = await startRunFixture("main-computer-delegation");
    const worker = await store.delegateThread({
      accessMode: f.thread.accessMode,
      createdBy: f.userId,
      environmentId: f.environmentId,
      harnessInstanceId: f.harnessInstance.id,
      idempotencyKey: "main-computer-delegation",
      modelSelection: testModelSelection,
      origin: { kind: "run", parentRunId: f.run.id, parentThreadId: f.thread.id },
      task: [{ type: "text", text: "Send the report" }],
      title: "Send the report",
    });
    await store.claimCommand(worker.command.id, "main-computer-delegation-dispatcher");
    const binding = await store.acquireExecutionBinding({
      bindingLeaseExpiresAt: new Date(Date.now() + 60_000),
      continuationIdentity: testContinuationIdentity,
      harnessInstanceId: f.harnessInstance.id,
      leaseTokenHash: "main-computer-delegation-lease",
      runnerBootId: f.runnerBootId,
      runnerId: f.runnerId,
      runId: worker.run.id,
      threadId: worker.thread.id,
    });
    await store.commitRunnerEvent({
      environmentId: f.environmentId,
      runnerBootId: f.runnerBootId,
      runnerId: f.runnerId,
      event: pendingEvent({
        environmentId: f.environmentId,
        bindingGeneration: binding.bindingGeneration,
        runId: worker.run.id,
        threadId: worker.thread.id,
        ordinal: 0,
        type: "run.started",
        data: { status: "running" },
      }),
    });
    await ensureMainComputerRow(database);
    await sealMainComputer(database, { transferId: "transfer-delegation", at: new Date() });
    await settleSealedHomeWork(database, {
      links: { threadUrl: (threadId) => `http://localhost/tasks/${threadId}` },
      liveOperationIds: new Set(),
    });
    // The worker's Run ends as an unproven stop, holding its task, as a Runner lost mid-action.
    const run = await database
      .selectFrom("runs")
      .select(["status", "failure"])
      .where("id", "=", worker.run.id)
      .executeTakeFirstOrThrow();
    expect(run).toMatchObject({
      status: "failed",
      failure: { code: "execution_termination_unproven" },
    });
    const thread = await database
      .selectFrom("threads")
      .select("unconfirmedStopRunId")
      .where("id", "=", worker.thread.id)
      .executeTakeFirstOrThrow();
    expect(thread.unconfirmedStopRunId).toBe(worker.run.id);
    // Whoever reads the delegation never reads a definite failure: it may have finished.
    const delegation = await database
      .selectFrom("delegations")
      .select(["status", "resultText", "finishedAt"])
      .where("id", "=", worker.assignment.id)
      .executeTakeFirstOrThrow();
    expect(delegation).toEqual({ status: "open", resultText: null, finishedAt: null });
  });

  it("sends no chat reply and keeps no chat message once sealed, and settles a send it cannot confirm as unknown", async ({
    storeFixture,
  }) => {
    const { database, insertChannelDelivery } = storeFixture;
    const { channels, configured, conversationId } =
      await storeFixture.createChannelDeliveryFixture("main-computer-chat");
    const status = async (id: string) =>
      (
        await database
          .selectFrom("bridgeDeliveries")
          .select("status")
          .where("id", "=", id as never)
          .executeTakeFirstOrThrow()
      ).status;
    await ensureMainComputerRow(database);
    await recordLeaseRenewed(database, {
      leaseUntil: new Date(Date.now() + hour),
      renewedAt: new Date(),
    });
    const first = await insertChannelDelivery({
      accountId: configured.account.id,
      conversationId,
      status: "pending",
    });
    // Claimed before the seal, about to start after it: it goes back to wait, unsent.
    const claimed = (await channels.claimDelivery(testMessagingRunnerId))!;
    expect(claimed.delivery.id).toBe(first);
    expect((await readHomeWorkInFlight(database)).activeDeliveries).toBe(1);
    await sealMainComputer(database, { transferId: "transfer-chat", at: new Date() });
    await expect(
      channels.startDeliveryAttempt(claimed.delivery.id, claimed.claimToken),
    ).rejects.toMatchObject({ reason: homeWaitingReason });
    expect(await status(first)).toBe("pending");
    expect(await channels.claimDelivery(testMessagingRunnerId)).toBeNull();
    expect((await readHomeWorkInFlight(database)).activeDeliveries).toBe(0);
    // A message from the chat is not kept: the provider gives it to the next computer.
    const ingressBefore = await database
      .selectFrom("channelIngressEvents")
      .select((eb) => eb.fn.countAll().as("count"))
      .executeTakeFirstOrThrow();
    await expect(
      channels.commitIngress(configured.connection.id, {
        accountExternalId: configured.account.externalAccountId,
        actor: { displayName: "Tim", externalUserId: "U-OWNER" },
        content: [{ text: "Hello", type: "text" }],
        conversation: {
          displayName: null,
          externalConversationId: "D-main-computer-chat",
          externalScopeId: "T-main-computer-chat",
          externalThreadId: null,
          type: "dm",
        },
        eventId: "evt-sealed",
        occurredAt: new Date().toISOString(),
        provider: "slack",
        providerMessageId: "evt-sealed",
        trigger: "direct-message",
      }),
    ).rejects.toMatchObject({ reason: homeWaitingReason, standing: "moving" });
    expect(
      await database
        .selectFrom("channelIngressEvents")
        .select((eb) => eb.fn.countAll().as("count"))
        .executeTakeFirstOrThrow(),
    ).toEqual(ingressBefore);

    // Unsealed, a send starts; sealed again while it is out, the seal waits for it, and one
    // never confirmed settles as unknown, never sent again.
    await unsealMainComputer(database, "transfer-chat");
    const again = (await channels.claimDelivery(testMessagingRunnerId))!;
    await channels.startDeliveryAttempt(again.delivery.id, again.claimToken);
    await sealMainComputer(database, { transferId: "transfer-chat-2", at: new Date() });
    expect((await readHomeWorkInFlight(database)).activeDeliveries).toBe(1);
    await settleSealedHomeWork(database, {
      links: { threadUrl: (threadId) => `http://localhost/tasks/${threadId}` },
      liveOperationIds: new Set(),
    });
    expect(await status(first)).toBe("unknown");
    expect((await readHomeWorkInFlight(database)).activeDeliveries).toBe(0);
    await unsealMainComputer(database, "transfer-chat-2");
    expect(await channels.claimDelivery(testMessagingRunnerId)).toBeNull();
  });

  it("moves only to another of this Opensteer's Macs, or another Cloud Computer", async ({
    storeFixture,
  }) => {
    const { database, createRunFixture } = storeFixture;
    const fixture = await createRunFixture("main-computer-target");
    const device = async (input: {
      readonly name: string;
      readonly kind: "computer" | "phone";
      readonly platform: "macos" | "windows" | "linux" | "ios";
      readonly removed?: boolean;
    }): Promise<DeviceId> => {
      const id = DeviceIdSchema.parse(createId("device"));
      await database
        .insertInto("devices")
        .values({
          id,
          deploymentId: fixture.deploymentId,
          ownerKind: "user",
          ownerUserId: fixture.userId,
          name: input.name,
          kind: input.kind,
          platform: input.platform,
          form: input.kind === "phone" ? "phone" : "laptop",
          accessPolicy: jsonValue(machineAccessPolicyDefault),
          ...(input.removed ? { removedAt: new Date() } : {}),
        })
        .execute();
      return id;
    };
    const studio = await device({ name: "Studio Mac", kind: "computer", platform: "macos" });
    const desk = await device({ name: "Desk PC", kind: "computer", platform: "windows" });
    const box = await device({ name: "Build box", kind: "computer", platform: "linux" });
    const phone = await device({ name: "iPhone", kind: "phone", platform: "ios" });
    const gone = await device({
      name: "Old Mac",
      kind: "computer",
      platform: "macos",
      removed: true,
    });
    const here = await device({ name: "This Mac", kind: "computer", platform: "macos" });
    const main = await database
      .selectFrom("runners")
      .select("id")
      .where("kind", "=", "main")
      .where("revokedAt", "is", null)
      .executeTakeFirstOrThrow();
    {
      await database
        .updateTable("deviceDrivers")
        .set({ detachedAt: new Date() })
        .where("runnerId", "=", main.id)
        .where("role", "=", "self")
        .execute();
      await database
        .insertInto("deviceDrivers")
        .values({ deviceId: here, role: "self", runnerId: main.id, generation: 1 })
        .execute();
    }

    await expect(
      resolveMainComputerTarget(database, { kind: "device", deviceId: studio }, {}),
    ).resolves.toEqual({ kind: "device", deviceId: studio, name: "Studio Mac" });
    // Opensteer can move to any computer its app runs on.
    await expect(
      resolveMainComputerTarget(database, { kind: "device", deviceId: desk }, {}),
    ).resolves.toEqual({ kind: "device", deviceId: desk, name: "Desk PC" });
    await expect(
      resolveMainComputerTarget(database, { kind: "device", deviceId: box }, {}),
    ).resolves.toEqual({ kind: "device", deviceId: box, name: "Build box" });
    await expect(
      resolveMainComputerTarget(database, { kind: "device", deviceId: phone }, {}),
    ).rejects.toMatchObject({
      code: "conflict",
      message: "Only a Mac, Windows PC or Linux computer can become the main computer.",
    });
    await expect(
      resolveMainComputerTarget(database, { kind: "device", deviceId: gone }, {}),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(
      resolveMainComputerTarget(database, { kind: "device", deviceId: here }, {}),
    ).rejects.toMatchObject({
      code: "conflict",
      message: "This Mac is already the main computer.",
    });
    await expect(
      resolveMainComputerTarget(
        database,
        { kind: "cloud-computer", computerId: "cc_here" },
        { cloudComputerId: "cc_here" },
      ),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(
      resolveMainComputerTarget(database, { kind: "cloud-computer", computerId: "cc_new" }, {}),
    ).resolves.toEqual({ kind: "cloud-computer", computerId: "cc_new" });
    // What a move under way asks of its target.
    for (const [target, isGone] of [
      [{ kind: "device", deviceId: studio }, false],
      [{ kind: "device", deviceId: gone }, true],
      [{ kind: "cloud-computer" }, false],
    ] as const)
      expect(await mainComputerTargetGone(database, target)).toBe(isGone);
    expect(await readHomeDatabaseBytes(database)).toBeGreaterThan(0);
  });

  it("hides and refuses mainComputer.* for every agent caller", () => {
    const personOnlyCommands = [
      "mainComputer.change.notNow",
      "mainComputer.change.start",
      "mainComputer.change.cancel",
      "mainComputer.restore.resume",
    ] as const;
    for (const type of personOnlyCommands) {
      const row = commandRow(type) as CommandRow;
      for (const mode of ThreadAccessModeSchema.options) {
        expect(commandHolds(type, { scope: null, grant: null, mode })).toBe(false);
        expect(
          commandHolds(type, { scope: "everything", grant: { scope: "everything" }, mode }),
        ).toBe(false);
        for (const connection of [null, { grant: "everything" }] as const) {
          expect(commandRule(row, 0, { connection, mode, ownWork: true, reach: true })).toEqual({
            answer: "not_found",
            unavailable: "person-only",
          });
        }
      }
    }
  });

  it("holds all work while a target transfer completion is pending, then installs the credential and starts work only once a lease is renewed", async ({
    storeFixture,
  }) => {
    const { database, store, createRunFixture, enqueueHumanTrigger } = storeFixture;
    const fixture = await createRunFixture("main-computer-complete");
    const { command } = await enqueueHumanTrigger({
      content: [{ type: "text", text: "Wait for transfer completion" }],
      idempotencyKey: "main-computer-complete",
      requestedBy: fixture.userId,
      threadId: fixture.threadId,
    });
    const now = new Date();
    await database
      .insertInto("personalRemoteAccountLink")
      .values({
        singletonKey: "opensteer-account",
        challengeId: "chl_old",
        grantId: "grt_old",
        issuer: "https://account.example",
        hostCredential: "",
        linkGeneration: "1",
        state: "activating",
        subject: "acc_owner",
        linkedAt: now,
        updatedAt: now,
      })
      .execute();
    await database
      .insertInto("mainComputer")
      .values({
        singletonKey: "primary",
        leaseUntil: new Date(now.getTime() + hour),
        pendingCompletionTransferId: "trf_target",
        pendingCompletionToken: "tok_target_secret",
        change: null,
      })
      .execute();

    // Even if leaseUntil were set, pending completion holds everything as waiting-to-confirm.
    expect(mainComputerStatus(await readMainComputer(database))?.state).toBe("waiting-to-confirm");
    expect((await store.listPendingCommands()).some(({ id }) => id === command.id)).toBe(false);
    await expect(assertHomeMayStartWork(database)).rejects.toMatchObject({
      reason: homeWaitingReason,
      standing: "waiting-to-confirm",
    });

    const completed = await recordTransferCompleted(database, {
      transferId: "trf_target",
      deploymentCredential: "cred_new_target",
    });
    expect(completed).toBe(true);
    const row = await readMainComputer(database);
    expect(row?.pendingCompletionTransferId).toBeNull();
    expect(row?.pendingCompletionToken).toBeNull();
    // The credential is installed, but work starts only under a lease the Account renews.
    await expect(assertHomeMayStartWork(database)).rejects.toMatchObject({
      reason: homeWaitingReason,
    });
    await recordLeaseRenewed(database, {
      leaseUntil: new Date(now.getTime() + hour),
      renewedAt: now,
    });
    expect(mainComputerStatus(await readMainComputer(database))?.state).toBe("ok");
    const link = await database
      .selectFrom("personalRemoteAccountLink")
      .select(["hostCredential", "state", "issuer", "subject"])
      .where("singletonKey", "=", "opensteer-account")
      .executeTakeFirstOrThrow();
    expect(link).toEqual({
      hostCredential: "cred_new_target",
      state: "active",
      issuer: "https://account.example",
      subject: "acc_owner",
    });
    expect((await store.listPendingCommands()).some(({ id }) => id === command.id)).toBe(true);
    await expect(assertHomeMayStartWork(database)).resolves.toBeUndefined();
  });
});
