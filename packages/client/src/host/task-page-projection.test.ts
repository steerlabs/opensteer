import {
  createId,
  harnessUsageLimitFailureCode,
  idleTaskWork,
  SequenceSchema,
} from "@opensteer/core";
import { describe, expect, it } from "vitest";
import { MockHostClient } from "../mock/mock-host-client.js";
import type { TaskEntry, ThreadSummary } from "./client.js";
import { taskList, taskRowLabel } from "./task-list.js";
import { ThreadStateProjection } from "./thread-state.js";

describe("task page projection", () => {
  it("shows a scheduled resume on a task page that gives the reset time without a failure code", () => {
    const base = new MockHostClient({ latencyMs: 0 }).getSnapshot();
    const { failureCode: _code, ...template } = base.threads[0]!;
    const resetAt = "2026-10-15T15:00:00.000Z";
    const entry: TaskEntry = {
      failure: "Limit reached.",
      lastReply: null,
      thread: {
        ...template,
        id: createId("thread"),
        title: "Review changes",
        status: "failed",
        work: idleTaskWork,
        pendingRequests: 0,
        doneAt: null,
        chat: false,
        latestRunCompletedAt: "2026-10-15T11:00:00.000Z",
        lastVisitedAt: "2026-10-15T11:30:00.000Z",
        markedUnreadAt: null,
        latestDirectMessageAt: null,
        usageLimitResetAt: resetAt,
        limitRecovery: { runId: createId("run"), resetAt, autoResume: true },
      },
    };
    const list = taskList({
      ...base,
      tasks: { entries: [entry], window: base.tasks!.window },
      activeTasks: [],
      doneTasks: {},
      waitingRequests: [],
      threadVisits: {},
    });
    expect(list.open).toHaveLength(1);
    const row = list.open[0]!;
    expect(taskRowLabel(row, Date.parse("2026-10-15T12:00:00.000Z"))).toContain("resumes ");
    expect(row).toMatchObject({
      failureCode: harnessUsageLimitFailureCode,
      usageLimit: { resetAt, scheduled: true },
      line: "Limited",
    });
  });

  it("returns a woken task to its group and clears manual unread when a refreshed page omits cleared timestamps", () => {
    const base = new MockHostClient({ latencyMs: 0 }).getSnapshot();
    const projection = new ThreadStateProjection();
    const group = { id: createId("taskGroup"), name: "Trip", orderKey: "8" };
    const until = "2026-10-15T10:00:00.000Z";
    const task: ThreadSummary = {
      ...base.threads[0]!,
      id: createId("thread"),
      status: "idle",
      work: idleTaskWork,
      pendingRequests: 0,
      groupId: group.id,
      pinned: false,
      chat: false,
      doneAt: null,
      lastVisitedAt: "2026-10-15T09:00:00.000Z",
      latestRunCompletedAt: "2026-10-15T08:00:00.000Z",
      latestDirectMessageAt: null,
    };
    const page = (thread: ThreadSummary, at: string) => {
      const entry: TaskEntry = { thread, failure: null, lastReply: null };
      const sequence = SequenceSchema.parse(at);
      const current = projection.reconcile(thread, sequence, undefined, entry, sequence);
      return taskList({
        ...base,
        threads: [],
        threadVisits: {},
        waitingRequests: [],
        activeTasks: [],
        doneTasks: {},
        taskGroups: [group],
        tasks: { entries: [{ ...entry, thread: current }], window: base.tasks!.window },
      });
    };

    const before = page({ ...task, snoozedUntil: until }, "1");
    expect(before.snoozed.map((row) => row.threadId)).toEqual([task.id]);

    // tasks.page leaves null reminder times off the wire. This page is newer than the snooze.
    const woken = page({ ...task, snoozedUntil: undefined, markedUnreadAt: until }, "2");
    expect(woken.groups[0]?.rows).toMatchObject([{ threadId: task.id, unread: true }]);
    expect(woken.snoozed).toEqual([]);

    // Once cleared, tasks.page also omits markedUnreadAt.
    const cleared = page({ ...task, snoozedUntil: undefined, markedUnreadAt: undefined }, "3");
    expect(projection.view(task).markedUnreadAt).toBeNull();
    expect(cleared.groups[0]?.rows).toMatchObject([{ threadId: task.id, unread: false }]);
  });
});
