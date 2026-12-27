import {
  createId,
  harnessUsageLimitFailureCode,
  threadReportBatchMaxEntries,
} from "@opensteer/core";
import { createDatabase } from "./connection.js";
import { settleRestoredWork } from "./deployment-adoption.js";
import { expect } from "vitest";
import { startPersonalQueuedRunFixture } from "./personal-run-fixture.test-support.js";
import { ofNoCompany } from "./company.test-support.js";
import {
  describeStore,
  pendingEvent,
  type StoreFixture,
} from "./store.integration.test-support.js";
import { TriggerStore } from "./trigger-store.js";

async function standingTask({ store, database, createRunFixture }: StoreFixture) {
  const parent = await createRunFixture("briefing");
  const triggers = new TriggerStore(database);
  const { trigger } = await triggers.create({
    actorThreadId: null,
    anchorThreadId: parent.threadId,
    createdBy: parent.userId,
    idempotencyKey: "briefing",
    name: "Daily brief",
    ownTask: true,
    script: { interpreter: null, text: "console.log('ok')" },
    source: {
      kind: "schedule",
      schedule: { kind: "cron", expression: "0 9 * * *", timezone: "UTC" },
    },
  });
  const threadId = trigger.anchorThreadId;
  const runner = { runnerBootId: "fixture-boot", runnerId: parent.runnerId };
  const firing = async (key?: string) => {
    const next = await triggers.nextScheduleAt();
    const [occurrence] = (await triggers.claimDueSchedules(next!)).occurrences;
    const { id, commandId } = occurrence!;
    await store.claimCommand(commandId, id);
    const { executionGeneration } = await triggers.startExecution({ commandId, ...runner });
    const send = (text = "Prepare the brief") =>
      store.enqueueThreadInput({
        threadId,
        requestedBy: parent.userId,
        content: [{ type: "text", text }],
        idempotencyKey: key ?? id,
        policy: "queue",
        source: { kind: "trigger", occurrenceId: id },
      });
    const complete = () =>
      triggers.completeExecution({
        executionGeneration,
        ...runner,
        output: {
          occurrenceId: id,
          completedAt: new Date().toISOString(),
          error: null,
          exitCode: 0,
          result: null,
          status: "succeeded",
          stderr: "",
          stdout: "",
        },
      });
    return { send, complete };
  };
  const wake = async () => {
    const check = await firing();
    const input = await check.send();
    await check.complete();
    return input;
  };
  const followUp = () =>
    store.enqueueThreadInput({
      threadId,
      requestedBy: parent.userId,
      source: { kind: "human" },
      policy: "queue",
      content: [{ type: "text", text: "A follow-up" }],
      idempotencyKey: "follow-up",
    });
  const first = await wake();
  const started = await startPersonalQueuedRunFixture(store, first.run!.id);
  const finish = (
    event: Pick<Parameters<typeof pendingEvent>[0], "type" | "data">,
    { runId, bindingGeneration } = started,
  ) =>
    store.commitRunnerEvent({
      ...runner,
      environmentId: parent.environmentId,
      event: pendingEvent({
        threadId,
        runId,
        bindingGeneration,
        environmentId: parent.environmentId,
        ordinal: 1,
        ...event,
      } as Parameters<typeof pendingEvent>[0]),
    });
  const runs = () =>
    database
      .selectFrom("runs")
      .select(["status", "seedInputId"])
      .where("threadId", "=", threadId)
      .orderBy("runOrdinal")
      .execute();
  return { first, finish, firing, followUp, runs, wake, threadId, owner: parent.userId };
}

describeStore("an automation's own task", (it) => {
  it.for(["empty", "waiting", "stopped"] as const)(
    "repairs an old engine hold at startup with the queue %s",
    async (state, { storeFixture: f }) => {
      const task = await standingTask(f);
      await task.finish({
        type: "run.interrupted",
        data: { status: "interrupted", cause: "engine-retired" },
      });
      // An earlier Home put the hold on the interrupted task before the next wake.
      await f.database
        .updateTable("threads")
        .set({
          inputQueuePaused: true,
          inputQueuePausedBy: state === "stopped" ? task.owner : null,
        })
        .where("id", "=", task.threadId)
        .execute();
      const waiting = state === "empty" ? null : await task.wake();
      await f.store.recoverThreadWorkQueues();
      await f.store.recoverThreadWorkQueues();
      const next = waiting ?? (await task.wake());
      expect(await task.runs()).toEqual([
        { status: "interrupted", seedInputId: task.first.message.id },
        ...(state === "stopped" ? [] : [{ status: "queued", seedInputId: next.message.id }]),
      ]);
    },
  );

  const limit = {
    type: "run.failed",
    data: {
      status: "failed",
      code: harnessUsageLimitFailureCode,
      message: "Usage limit reached",
      retryable: false,
    },
  } as const;

  it("gives a merged wake its own receipt when a command already has its key", async ({
    storeFixture: f,
  }) => {
    const task = await standingTask(f);
    const waiting = await task.wake();
    const { idempotencyKey } = await f.database
      .selectFrom("commands")
      .select("idempotencyKey")
      .where("runId", "=", task.first.run!.id)
      .where("type", "=", "run.execute")
      .executeTakeFirstOrThrow();
    const check = await task.firing(idempotencyKey);
    expect((await check.send()).message.id).toBe(waiting.message.id);
    await task.finish(limit);
    expect((await check.send()).message.id).toBe(waiting.message.id);
    expect(await task.runs()).toHaveLength(1);
    await expect(check.send("Different work")).rejects.toMatchObject({ code: "conflict" });
    await check.complete();
  });

  it("keeps a later limit hold when a merged wake retries after losing its answer", async ({
    storeFixture: f,
  }) => {
    const task = await standingTask(f);
    const waiting = await task.wake();
    const check = await task.firing();
    expect((await check.send()).message.id).toBe(waiting.message.id);
    await task.finish(limit);
    expect((await check.send()).message.id).toBe(waiting.message.id);
    expect(
      (await f.store.getThreadInputQueue({ threadId: task.threadId, requestedBy: task.owner }))
        .paused,
    ).toBe(true);
    expect(await task.runs()).toHaveLength(1);
    await check.complete();
    expect((await task.wake()).message.id).toBe(waiting.message.id);
    expect(await task.runs()).toHaveLength(2);
  });

  it("replays a lost receipt for a merged wake after the next Run hits the limit again", async ({
    storeFixture: f,
  }) => {
    const task = await standingTask(f);
    const waiting = await task.wake();
    await task.finish(limit);
    const check = await task.firing();
    const merged = await check.send();
    expect(merged.message.id).toBe(waiting.message.id);
    const second = await startPersonalQueuedRunFixture(f.store, merged.run!.id);
    await task.followUp();
    await task.finish(limit, second);
    expect(await task.runs()).toHaveLength(2);
    const replay = await check.send();
    expect(replay.message.id).toBe(waiting.message.id);
    expect(await task.runs()).toHaveLength(2);
    await expect(check.send("Different work")).rejects.toMatchObject({ code: "conflict" });
    await check.complete();
    await task.wake();
    expect(await task.runs()).toHaveLength(3);
  });

  it.for([
    "retired engine",
    "limit",
    "limit with a full report batch",
    "limit, full batch and live edit lease",
  ] as const)(
    "warns the next Run or keeps its hold after restoring from a backup (%s)",
    async (cause, { storeFixture: f }) => {
      const task = await standingTask(f);
      const leased = cause === "limit, full batch and live edit lease";
      if (cause !== "retired engine") {
        if (leased) {
          const { message } = await task.followUp();
          await f.store.takeThreadInputLease({
            threadId: task.threadId,
            requestedBy: task.owner,
            messageId: message.id,
            deviceLabel: "Phone",
            sessionId: createId("authSession"),
            leaseId: "before-backup",
            takeOver: false,
          });
        } else await task.wake();
        await task.finish({
          type: "run.failed",
          data: {
            status: "failed",
            code: harnessUsageLimitFailureCode,
            message: "Usage limit reached",
            retryable: false,
          },
        });
      } else {
        await task.finish({
          type: "run.interrupted",
          data: { status: "interrupted", cause: "engine-retired" },
        });
        await f.database
          .updateTable("threads")
          .set({ inputQueuePaused: true })
          .where("id", "=", task.threadId)
          .execute();
        await task.wake();
      }
      const crowded = leased || cause === "limit with a full report batch";
      if (crowded) {
        for (let i = 0; i < threadReportBatchMaxEntries; i++) {
          await f.store.enqueueThreadInput({
            threadId: task.threadId,
            requestedBy: task.owner,
            policy: "report",
            source: { kind: "human" },
            content: [{ type: "text", text: "An earlier report" }],
            idempotencyKey: "report-" + i,
          });
        }
      }
      const db = ofNoCompany(
        createDatabase({ connectionString: f.databaseUrl, maxConnections: 2 }),
      );
      try {
        await settleRestoredWork(db, new Date());
      } finally {
        await db.destroy();
      }
      if (leased) {
        expect(
          await f.database
            .selectFrom("threadInputs")
            .select("messageId")
            .where("threadId", "=", task.threadId)
            .where("editLeaseId", "is not", null)
            .execute(),
        ).toEqual([]);
      }
      await f.store.recoverThreadWorkQueues();
      if (cause !== "retired engine") {
        if (!crowded) expect(await task.runs()).toHaveLength(1);
        await task.wake();
      }
      const queue = await f.store.getThreadInputQueue({
        requestedBy: task.owner,
        threadId: task.threadId,
      });
      expect(queue.paused).toBe(crowded);
      const next = await f.database
        .selectFrom("runs")
        .innerJoin("commands", "commands.runId", "runs.id")
        .select(["runs.id", "commands.id as commandId"])
        .where("runs.threadId", "=", task.threadId)
        .where("runs.status", "=", "queued")
        .where("commands.type", "=", "run.execute")
        .executeTakeFirstOrThrow();
      const claim = await f.store.claimCommand(next.commandId, "restored");
      expect(claim === null).toBe(crowded);
      if (crowded) return;
      expect(
        await f.database
          .selectFrom("threadInputs")
          .select("messageId")
          .where("threadId", "=", task.threadId)
          .where("idempotencyKey", "like", "restored-from-backup:%")
          .where("runId", "=", next.id)
          .execute(),
      ).toHaveLength(1);
    },
  );

  it("takes its next wake after a shared engine was retired without replaying the interrupted Run", async ({
    storeFixture,
  }) => {
    const task = await standingTask(storeFixture);
    await task.finish({
      type: "run.interrupted",
      data: { status: "interrupted", cause: "engine-retired" },
    });
    const next = await task.wake();
    expect(await task.runs()).toEqual([
      { status: "interrupted", seedInputId: task.first.message.id },
      { status: "queued", seedInputId: next.message.id },
    ]);
  });

  it.for(["absent", "expired", "future", "future with no backlog"] as const)(
    "uses the next wake when the account's reset is %s, waiting for a future reset",
    async (reset, { storeFixture }) => {
      const task = await standingTask(storeFixture);
      const waiting = reset === "future with no backlog" ? undefined : await task.wake();
      await task.finish({
        type: "run.failed",
        data: {
          status: "failed",
          code: harnessUsageLimitFailureCode,
          retryable: false,
          message: "Usage limit reached",
          ...(reset === "absent"
            ? {}
            : {
                usageLimitResetAt: new Date(
                  Date.now() + (reset === "expired" ? -1 : 1) * 3600000,
                ).toISOString(),
              }),
        },
      });
      // Do not spend the whole queue trying an empty account.
      expect(await task.runs()).toHaveLength(1);
      const next = await task.wake();
      if (waiting) expect(next.message.id).toBe(waiting.message.id);
      expect(await task.runs()).toEqual([
        { status: "failed", seedInputId: task.first.message.id },
        ...(reset.startsWith("future") ? [] : [{ status: "queued", seedInputId: next.message.id }]),
      ]);
    },
  );
});
