import { expect } from "vitest";
import { describeStore, pendingEvent } from "./store.integration.test-support.js";
import { changeTaskHistory } from "./task-history.js";

describeStore("deferred agent self-Done and task reminders", (it) => {
  it("clears a task's reminder when the running agent marks its own task Done at Run end", async ({
    storeFixture: f,
  }) => {
    const task = await f.startRunFixture("self-done-reminder");
    const { environmentId, threadId, runnerId, runnerBootId, runId, bindingGeneration, userId } =
      task;
    const until = new Date(Date.now() + 3_600_000);

    await changeTaskHistory(f.database, userId, {
      type: "thread.reminder",
      threadId,
      until: until.toISOString(),
      idempotencyKey: "snooze-before-self-done",
    });
    const requested = await f.store.setThreadDone({
      done: true,
      actorRunId: runId,
      threadId,
      requestedBy: userId,
      idempotencyKey: "agent-self-done",
    });
    expect(requested.doneWhenRunEnds).toBe(true);
    expect(requested.thread.doneAt).toBeNull();

    await f.store.commitRunnerEvent({
      environmentId,
      runnerId,
      runnerBootId,
      event: pendingEvent({
        environmentId,
        threadId,
        runId,
        bindingGeneration,
        ordinal: 1,
        type: "run.completed",
        data: { status: "completed" },
      }),
    });

    const settled = await f.database
      .selectFrom("threads")
      .select(["doneAt", "doneBy", "snoozedUntil"])
      .where("id", "=", threadId)
      .executeTakeFirstOrThrow();
    expect(settled.doneAt).toBeInstanceOf(Date);
    expect(settled.doneBy).toBe("agent");
    expect(settled.snoozedUntil).toBeNull();

    const reopened = await f.store.setThreadDone({
      done: false,
      threadId,
      requestedBy: userId,
      idempotencyKey: "reopen-after-self-done",
    });
    expect(reopened.thread.doneAt).toBeNull();
    const afterReopen = await f.database
      .selectFrom("threads")
      .select(["doneAt", "snoozedUntil"])
      .where("id", "=", threadId)
      .executeTakeFirstOrThrow();
    expect(afterReopen).toEqual({ doneAt: null, snoozedUntil: null });
  });

  it("keeps a task's reminder on ordinary Run completion without self-Done", async ({
    storeFixture: f,
  }) => {
    const task = await f.startRunFixture("ordinary-complete-reminder");
    const { environmentId, threadId, runnerId, runnerBootId, runId, bindingGeneration, userId } =
      task;
    const until = new Date(Date.now() + 3_600_000);

    await changeTaskHistory(f.database, userId, {
      type: "thread.reminder",
      threadId,
      until: until.toISOString(),
      idempotencyKey: "snooze-ordinary-complete",
    });

    await f.store.commitRunnerEvent({
      environmentId,
      runnerId,
      runnerBootId,
      event: pendingEvent({
        environmentId,
        threadId,
        runId,
        bindingGeneration,
        ordinal: 1,
        type: "run.completed",
        data: { status: "completed" },
      }),
    });

    const settled = await f.database
      .selectFrom("threads")
      .select(["doneAt", "snoozedUntil"])
      .where("id", "=", threadId)
      .executeTakeFirstOrThrow();
    expect(settled.doneAt).toBeNull();
    expect(settled.snoozedUntil).toEqual(until);
  });

  it("keeps a task's reminder when queued work stops deferred self-Done from applying", async ({
    storeFixture: f,
  }) => {
    const task = await f.startRunFixture("blocked-self-done-reminder");
    const { environmentId, threadId, runnerId, runnerBootId, runId, bindingGeneration, userId } =
      task;
    const until = new Date(Date.now() + 3_600_000);

    await changeTaskHistory(f.database, userId, {
      type: "thread.reminder",
      threadId,
      until: until.toISOString(),
      idempotencyKey: "snooze-blocked-self-done",
    });
    await f.store.setThreadDone({
      done: true,
      actorRunId: runId,
      threadId,
      requestedBy: userId,
      idempotencyKey: "agent-self-done-blocked",
    });
    await f.store.enqueueThreadInput({
      requestedBy: userId,
      threadId,
      source: { kind: "human" },
      policy: "queue",
      content: [{ type: "text", text: "One more thing" }],
      idempotencyKey: "queue-blocks-self-done",
    });

    await f.store.commitRunnerEvent({
      environmentId,
      runnerId,
      runnerBootId,
      event: pendingEvent({
        environmentId,
        threadId,
        runId,
        bindingGeneration,
        ordinal: 1,
        type: "run.completed",
        data: { status: "completed" },
      }),
    });

    const settled = await f.database
      .selectFrom("threads")
      .select(["doneAt", "snoozedUntil"])
      .where("id", "=", threadId)
      .executeTakeFirstOrThrow();
    expect(settled.doneAt).toBeNull();
    expect(settled.snoozedUntil).toEqual(until);
  });
});
