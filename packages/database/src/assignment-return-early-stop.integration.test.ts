import { expect } from "vitest";
import {
  describeStore,
  pendingEvent,
  testModelSelection,
  type StoreFixture,
} from "./store.integration.test-support.js";

async function queueReturnedAssignmentRun(
  storeFixture: StoreFixture,
  suffix: string,
  options: { readonly chat?: boolean; readonly second?: boolean } = {},
) {
  const { startRunFixture, store, runDelegatedTurn, database } = storeFixture;
  const fixture = await startRunFixture(suffix);
  if (options.chat)
    await store.setThreadChat({
      threadId: fixture.thread.id,
      requestedBy: fixture.userId,
      chat: true,
      idempotencyKey: `${suffix}-chat`,
    });
  const delegate = (key: string) =>
    store.delegateThread({
      accessMode: "auto",
      createdBy: fixture.userId,
      environmentId: fixture.environmentId,
      harnessInstanceId: fixture.harnessInstance.id,
      idempotencyKey: `${suffix}-${key}`,
      modelSelection: testModelSelection,
      origin: {
        kind: "run",
        parentRunId: fixture.run.id,
        parentThreadId: fixture.thread.id,
      },
      task: [{ text: "Gather the findings", type: "text" }],
      title: "Helper task",
    });
  const delegated = await delegate("child");
  const second = options.second ? await delegate("second") : undefined;
  await store.commitRunnerEvent({
    environmentId: fixture.environmentId,
    event: pendingEvent({
      bindingGeneration: fixture.bindingGeneration,
      data: { status: "completed" },
      environmentId: fixture.environmentId,
      ordinal: 1,
      runId: fixture.run.id,
      threadId: fixture.thread.id,
      type: "run.completed",
    }),
    runnerBootId: fixture.runnerBootId,
    runnerId: fixture.runnerId,
  });
  await runDelegatedTurn(fixture, delegated.run, {
    end: "completed",
    replies: ["All findings gathered"],
    suffix: `${suffix}-child`,
  });
  await store.drainAssignmentReturn(delegated.assignment.id);
  const returned = await database
    .selectFrom("threadInputs")
    .select(["messageId", "state", "runId"])
    .where("threadId", "=", fixture.thread.id)
    .where("idempotencyKey", "=", `assignment-return:${delegated.assignment.id}`)
    .executeTakeFirstOrThrow();
  expect(returned).toMatchObject({ state: "pending", runId: null });
  const waitingRun = await database
    .selectFrom("runs")
    .select(["id", "seedInputId", "status"])
    .where("threadId", "=", fixture.thread.id)
    .where("status", "=", "queued")
    .executeTakeFirstOrThrow();
  expect(waitingRun.seedInputId).toBe(returned.messageId);
  const executeCommand = await database
    .selectFrom("commands")
    .select(["id", "status"])
    .where("runId", "=", waitingRun.id)
    .where("type", "=", "run.execute")
    .executeTakeFirstOrThrow();
  expect(executeCommand.status).toBe("pending");
  return { fixture, returned, waitingRun, executeCommand, second };
}

describeStore("stopping an unsent helper-return Run", (it) => {
  it("keeps a returned helper result pending when its queued Run is stopped before claim", async ({
    storeFixture,
  }) => {
    const { store, database } = storeFixture;
    const { fixture, returned, waitingRun } = await queueReturnedAssignmentRun(
      storeFixture,
      "early-stop-queued",
    );

    const stopped = await store.enqueueRunnerControl({
      idempotencyKey: "early-stop-queued-interrupt",
      requestedBy: fixture.userId,
      runId: waitingRun.id,
      threadId: fixture.thread.id,
      type: "run.interrupt",
    });
    expect(stopped.command.status).toBe("succeeded");

    expect(
      await database
        .selectFrom("threadInputs")
        .select(["cancelReason", "runId", "state", "steerCommandId"])
        .where("messageId", "=", returned.messageId)
        .executeTakeFirstOrThrow(),
    ).toEqual({
      cancelReason: null,
      runId: null,
      state: "pending",
      steerCommandId: null,
    });
    expect(
      await database
        .selectFrom("messages")
        .select("runId")
        .where("id", "=", returned.messageId)
        .executeTakeFirstOrThrow(),
    ).toEqual({ runId: null });
    expect(
      await database
        .selectFrom("threads")
        .select("inputQueuePaused")
        .where("id", "=", fixture.thread.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ inputQueuePaused: true });
    expect(
      await database
        .selectFrom("runs")
        .select("id")
        .where("threadId", "=", fixture.thread.id)
        .where("status", "=", "queued")
        .execute(),
    ).toEqual([]);

    const latestQueueEntry = await database
      .selectFrom("clientChanges")
      .select(["operation"])
      .where("scopeKey", "=", `thread:${fixture.thread.id}`)
      .where("entityKind", "=", "queue-entry")
      .where("entityId", "=", returned.messageId)
      .orderBy("sequence", "desc")
      .orderBy("ordinal", "desc")
      .limit(1)
      .executeTakeFirstOrThrow();
    expect(latestQueueEntry).toEqual({ operation: "upsert" });

    const resumed = await store.resumeThreadInputQueue({
      idempotencyKey: "early-stop-queued-resume",
      requestedBy: fixture.userId,
      threadId: fixture.thread.id,
    });
    expect(resumed.thread.inputQueuePaused).toBe(false);

    const queuedRuns = await database
      .selectFrom("runs")
      .select(["id", "seedInputId", "status"])
      .where("threadId", "=", fixture.thread.id)
      .where("status", "=", "queued")
      .execute();
    expect(queuedRuns).toHaveLength(1);
    expect(queuedRuns[0]).toMatchObject({
      seedInputId: returned.messageId,
      status: "queued",
    });
    expect(queuedRuns[0]!.id).not.toBe(waitingRun.id);
  });

  it("keeps a returned helper result pending when its Run is stopped after claimCommand", async ({
    storeFixture,
  }) => {
    const { store, database } = storeFixture;
    const { fixture, returned, waitingRun, executeCommand } = await queueReturnedAssignmentRun(
      storeFixture,
      "early-stop-claimed",
    );

    const claimed = await store.claimCommand(executeCommand.id, "early-stop-claimed-dispatcher");
    expect(claimed).not.toBeNull();
    expect(
      await database
        .selectFrom("threadInputs")
        .select(["runId", "state"])
        .where("messageId", "=", returned.messageId)
        .executeTakeFirstOrThrow(),
    ).toEqual({ runId: waitingRun.id, state: "claimed" });
    expect(
      await database
        .selectFrom("messages")
        .select("runId")
        .where("id", "=", returned.messageId)
        .executeTakeFirstOrThrow(),
    ).toEqual({ runId: waitingRun.id });

    const stopped = await store.enqueueRunnerControl({
      idempotencyKey: "early-stop-claimed-interrupt",
      requestedBy: fixture.userId,
      runId: waitingRun.id,
      threadId: fixture.thread.id,
      type: "run.interrupt",
    });
    expect(stopped.command.status).toBe("succeeded");

    expect(
      await database
        .selectFrom("threadInputs")
        .select(["cancelReason", "runId", "state", "steerCommandId"])
        .where("messageId", "=", returned.messageId)
        .executeTakeFirstOrThrow(),
    ).toEqual({
      cancelReason: null,
      runId: null,
      state: "pending",
      steerCommandId: null,
    });
    expect(
      await database
        .selectFrom("messages")
        .select("runId")
        .where("id", "=", returned.messageId)
        .executeTakeFirstOrThrow(),
    ).toEqual({ runId: null });
    expect(
      await database
        .selectFrom("threads")
        .select("inputQueuePaused")
        .where("id", "=", fixture.thread.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ inputQueuePaused: true });
    expect(
      await database
        .selectFrom("runs")
        .select("id")
        .where("threadId", "=", fixture.thread.id)
        .where("status", "=", "queued")
        .execute(),
    ).toEqual([]);

    const latestQueueEntry = await database
      .selectFrom("clientChanges")
      .select(["operation"])
      .where("scopeKey", "=", `thread:${fixture.thread.id}`)
      .where("entityKind", "=", "queue-entry")
      .where("entityId", "=", returned.messageId)
      .orderBy("sequence", "desc")
      .orderBy("ordinal", "desc")
      .limit(1)
      .executeTakeFirstOrThrow();
    expect(latestQueueEntry).toEqual({ operation: "upsert" });

    const resumed = await store.resumeThreadInputQueue({
      idempotencyKey: "early-stop-claimed-resume",
      requestedBy: fixture.userId,
      threadId: fixture.thread.id,
    });
    expect(resumed.thread.inputQueuePaused).toBe(false);

    const queuedRuns = await database
      .selectFrom("runs")
      .select(["id", "seedInputId", "status"])
      .where("threadId", "=", fixture.thread.id)
      .where("status", "=", "queued")
      .execute();
    expect(queuedRuns).toHaveLength(1);
    expect(queuedRuns[0]).toMatchObject({
      seedInputId: returned.messageId,
      status: "queued",
    });
    expect(queuedRuns[0]!.id).not.toBe(waitingRun.id);
  });

  it.for(["in a chat", "from a linked chat"] as const)(
    "keeps a returned helper result for the next message when the stop holds no queue (%s)",
    async (where, { storeFixture }) => {
      const { store, database } = storeFixture;
      const chat = where === "in a chat";
      const { fixture, returned, waitingRun } = await queueReturnedAssignmentRun(
        storeFixture,
        `early-stop-${chat ? "chat" : "linked"}`,
        { chat },
      );
      const threadId = fixture.thread.id;
      const stop = {
        type: "thread.stop" as const,
        idempotencyKey: "early-stop",
        threadId,
        requestedBy: fixture.userId,
        subject: { kind: "person" as const },
        authoritySource: {
          kind: "user-session" as const,
          userId: fixture.userId,
          ...(chat ? {} : { chat: { occurredAt: new Date().toISOString() } }),
        },
      };
      const { threadIds } = await store.taskStopScope(stop);
      expect(await store.stopTask(stop, new Set(threadIds))).not.toBeNull();

      expect(
        await database
          .selectFrom("threadInputs")
          .select(["cancelReason", "policy", "runId", "state"])
          .where("messageId", "=", returned.messageId)
          .executeTakeFirstOrThrow(),
      ).toEqual({ cancelReason: null, policy: "report", runId: null, state: "pending" });
      expect(
        await database
          .selectFrom("threads")
          .select("inputQueuePaused")
          .where("id", "=", threadId)
          .executeTakeFirstOrThrow(),
      ).toEqual({ inputQueuePaused: false });
      // Nothing starts by itself after the Stop.
      expect(
        await database
          .selectFrom("runs")
          .select(["id", "status"])
          .where("threadId", "=", threadId)
          .orderBy("runOrdinal")
          .execute(),
      ).toEqual([
        { id: fixture.run.id, status: "completed" },
        { id: waitingRun.id, status: "interrupted" },
      ]);
    },
  );

  it("adds a second helper's result to the one a stop gave back", async ({ storeFixture }) => {
    const { store, database, runDelegatedTurn } = storeFixture;
    const { fixture, returned, waitingRun, second } = await queueReturnedAssignmentRun(
      storeFixture,
      "early-stop-second",
      { second: true },
    );
    await store.enqueueRunnerControl({
      idempotencyKey: "early-stop-second-interrupt",
      requestedBy: fixture.userId,
      runId: waitingRun.id,
      threadId: fixture.thread.id,
      type: "run.interrupt",
    });
    await runDelegatedTurn(fixture, second!.run, {
      end: "completed",
      replies: ["The rest of the findings"],
      suffix: "early-stop-second-turn",
    });
    await store.drainAssignmentReturn(second!.assignment.id);
    expect(
      await database
        .selectFrom("delegations")
        .select(["resultMessageId", "resultStatus"])
        .where("id", "=", second!.assignment.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ resultMessageId: returned.messageId, resultStatus: "delivered" });
  });

  it("holds a result that a stop gave back when a linked chat stops the task again", async ({
    storeFixture,
  }) => {
    const { store, database } = storeFixture;
    const { fixture, returned, waitingRun } = await queueReturnedAssignmentRun(
      storeFixture,
      "early-stop-again",
    );
    const threadId = fixture.thread.id;
    await store.enqueueRunnerControl({
      idempotencyKey: "early-stop-again-interrupt",
      requestedBy: fixture.userId,
      runId: waitingRun.id,
      threadId,
      type: "run.interrupt",
    });
    // The person let the queue go on, and its turn has not come yet.
    await database
      .updateTable("threads")
      .set({ inputQueuePaused: false, inputQueuePausedBy: null })
      .where("id", "=", threadId)
      .execute();
    const stop = {
      type: "thread.stop" as const,
      idempotencyKey: "early-stop-again",
      threadId,
      requestedBy: fixture.userId,
      subject: { kind: "person" as const },
      authoritySource: {
        kind: "user-session" as const,
        userId: fixture.userId,
        chat: { occurredAt: new Date().toISOString() },
      },
    };
    const { threadIds } = await store.taskStopScope(stop);
    expect(await store.stopTask(stop, new Set(threadIds))).not.toBeNull();
    expect(
      await database
        .selectFrom("threads")
        .select("inputQueuePaused")
        .where("id", "=", threadId)
        .executeTakeFirstOrThrow(),
    ).toEqual({ inputQueuePaused: true });
    expect(
      await database
        .selectFrom("threadInputs")
        .select(["policy", "state"])
        .where("messageId", "=", returned.messageId)
        .executeTakeFirstOrThrow(),
    ).toEqual({ policy: "queue", state: "pending" });
  });
});
