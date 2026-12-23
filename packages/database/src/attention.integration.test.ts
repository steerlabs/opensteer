import { createId } from "@opensteer/core";
import { expect } from "vitest";
import { describeStore, pendingEvent } from "./store.integration.test-support.js";
import type { UserId } from "@opensteer/core";
import { authorizedSyncState, withPersonalSyncRead } from "./personal-sync-store.js";

describeStore("personal computer attention", (it) => {
  it("counts all pending Requests and finds unread published results outside the task page without mutation locks", async ({
    storeFixture: f,
  }) => {
    const task = await f.startRunFixture("attention-result");
    const counts = (userId: UserId = task.userId) =>
      withPersonalSyncRead(f.database, async (tx) => {
        const { pendingRequestCount, unreadTaskCount } = await authorizedSyncState(tx, userId);
        return { pendingRequestCount, unreadTaskCount };
      });
    expect(await counts()).toEqual({ pendingRequestCount: 0, unreadTaskCount: 0 });
    for (let i = 0; i < 3; i++) {
      await f.store.requests.create({
        callId: `attention-request-${i}`,
        kind: "browser.access",
        mode: "durable",
        originatingRunId: task.run.id,
        originatingThreadId: task.thread.id,
        requestedBy: task.userId,
        requiredActor: "requester",
        payload: {
          kind: "browser.access",
          reason: "Read a source",
          suggestion: { kind: "user_choice" },
        },
        presentation: {
          kind: "external",
          title: "Choose a profile",
          subject: { kind: "task", id: task.thread.id },
        },
      });
    }
    await f.store.commitRunnerEvent({
      environmentId: task.environmentId,
      runnerId: task.runnerId,
      runnerBootId: task.runnerBootId,
      event: pendingEvent({
        type: "assistant.message",
        environmentId: task.environmentId,
        threadId: task.thread.id,
        runId: task.run.id,
        bindingGeneration: task.bindingGeneration,
        ordinal: 1,
        data: { messageId: createId("message"), content: [{ type: "text", text: "Result ready" }] },
      }),
    });
    await f.store.commitRunnerEvent({
      environmentId: task.environmentId,
      runnerId: task.runnerId,
      runnerBootId: task.runnerBootId,
      event: pendingEvent({
        type: "run.completed",
        environmentId: task.environmentId,
        threadId: task.thread.id,
        runId: task.run.id,
        bindingGeneration: task.bindingGeneration,
        ordinal: 2,
        data: { status: "completed" },
      }),
    });
    const { thread: newest } = await f.store.createThread({
      createdBy: task.userId,
      environmentId: task.environmentId,
      harnessInstanceId: task.harnessInstance.id,
      modelSelection: task.thread.modelSelection,
      title: "Newest task",
      idempotencyKey: "newest-task",
    });
    await f.database
      .updateTable("threads")
      .set({ updatedAt: new Date(new Date(newest.updatedAt).getTime() - 1) })
      .where("id", "=", task.thread.id)
      .execute();
    const page = await f.store.ownerThreadPageForOwner({ ownerId: task.userId, maxItems: 1 });
    expect(page.threads.map((thread) => thread.id)).not.toContain(task.thread.id);
    expect(await counts()).toEqual({ pendingRequestCount: 3, unreadTaskCount: 1 });
    const completed = await f.database
      .selectFrom("runs")
      .select("completedAt")
      .where("id", "=", task.run.id)
      .executeTakeFirstOrThrow();
    await f.store.notificationState.visit({
      threadId: task.thread.id,
      userId: task.userId,
      visitedAt: completed.completedAt!.toISOString(),
    });
    expect(await counts()).toEqual({ pendingRequestCount: 3, unreadTaskCount: 0 });
    const stranger = await f.store.createUser("Other person");
    await expect(counts(stranger)).rejects.toMatchObject({
      code: "forbidden",
    });
  });
});
