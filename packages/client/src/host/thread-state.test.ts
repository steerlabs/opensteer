import { expect, it, vi } from "vitest";
import { createId, idleTaskWork, ModelSelectionSchema, SequenceSchema } from "@opensteer/core";
import { MockHostClient } from "../mock/mock-host-client.js";
import { reviewHostAction } from "./action-review.js";
import { withThreadState } from "./optimistic-command-patches.js";
import { heldThread, taskDoneQuestion } from "./task-list.js";
import type { ThreadSummary } from "./client.js";
import { ThreadStateProjection } from "./thread-state.js";

it("retains return hints across stale pages and clears them when the next scoped Task revision clears them", () => {
  const projection = new ThreadStateProjection();
  const thread = {
    id: createId("thread"),
    status: "idle",
    inputQueuePaused: false,
    pendingRequests: 0,
    updatedAt: "2026-01-01T00:00:00.000Z",
  } as unknown as ThreadSummary;
  const hint = {
    eligible: true,
    eligibleAt: 123,
    sourceRunId: createId("run"),
    sessionRevision: "session:1:2",
  };
  projection.reconcile({ ...thread, returnHint: hint }, SequenceSchema.parse("2"));
  expect(projection.reconcile(thread, SequenceSchema.parse("1")).returnHint).toEqual(hint);
  projection.reconcile({ ...thread, returnHint: null }, SequenceSchema.parse("3"));
  expect(projection.reconcile(thread, SequenceSchema.parse("2")).returnHint).toBeNull();
});

it("clears an agent hold when the message leaves the queue, even if an older page arrives", () => {
  const projection = new ThreadStateProjection();
  const waiting = {
    id: createId("thread"),
    status: "idle",
    queuedForAgent: "Helper",
    latestRunStatus: "interrupted",
    updatedAt: "2026-01-01T00:00:00.000Z",
  } as unknown as ThreadSummary;
  projection.reconcile(waiting, SequenceSchema.parse("1"));
  projection.reconcile({ ...waiting, queuedForAgent: null }, SequenceSchema.parse("2"));
  expect(projection.reconcile(waiting, SequenceSchema.parse("1")).queuedForAgent).toBeNull();
});

it("uses work's feed sequence independently of the row revision", () => {
  const projection = new ThreadStateProjection();
  const thread = {
    id: createId("thread"),
    title: "Task",
    status: "idle",
    work: idleTaskWork,
    pendingRequests: 0,
    updatedAt: "2026-01-01T00:00:00.000Z",
  } as unknown as ThreadSummary;
  const delegated = { ...idleTaskWork, tasks: { ...idleTaskWork.tasks, working: 2 } };
  const original = SequenceSchema.parse("1");
  const olderPage = SequenceSchema.parse("2");
  const push = SequenceSchema.parse("3");
  projection.reconcile(thread, original, undefined, {}, original);
  projection.reconcile({ ...thread, work: delegated }, original, undefined, {}, push);
  expect(projection.reconcile(thread, olderPage, undefined, undefined, olderPage).work).toBe(
    delegated,
  );
  expect(projection.reconcile(thread, push).work).toBe(delegated);
  const clear = SequenceSchema.parse("4");
  expect(projection.reconcile(thread, original, undefined, {}, clear).work).toBe(idleTaskWork);
});

it("keeps a newer origin ending when an older task detail arrives", () => {
  const projection = new ThreadStateProjection();
  const thread = {
    id: createId("thread"),
    status: "running",
    pendingRequests: 0,
    updatedAt: "2026-01-01T00:00:00.000Z",
    originConnectionId: "mcn_fixture",
  } as unknown as ThreadSummary;
  const active = { ...thread, endedOrigin: null };
  projection.reconcile(active, SequenceSchema.parse("1"));
  projection.reconcile(
    { ...thread, status: "idle", endedOrigin: "agent" },
    SequenceSchema.parse("2"),
  );
  expect(projection.view(active)).toMatchObject({ endedOrigin: "agent" });
  expect(projection.reconcile(active, SequenceSchema.parse("1"))).toMatchObject({
    endedOrigin: "agent",
  });
});

it("fills in fields omitted by the command response from the same revision's socket change", () => {
  const projection = new ThreadStateProjection();
  const thread = {
    id: createId("thread"),
    status: "idle",
    doneAt: null,
    pendingRequests: 0,
    updatedAt: "2026-01-01T00:00:00.000Z",
  } as unknown as ThreadSummary;
  const originConnectionId = "mcn_fixture";
  const hint = {
    eligible: true,
    eligibleAt: 123,
    sourceRunId: createId("run"),
    sessionRevision: "session:1:2",
  };
  projection.reconcile(
    {
      ...thread,
      originConnectionId,
      returnHint: hint,
      retry: { attempt: 1, message: "Retrying", status: "retrying" },
      runQueued: true,
      personWaiting: true,
    },
    SequenceSchema.parse("1"),
  );
  const done = { ...thread, doneAt: "2026-01-02T00:00:00.000Z", returnHint: null };
  const sequence = SequenceSchema.parse("2");
  projection.reconcile(done, sequence);
  const full = {
    ...done,
    returnHint: hint,
    retry: null,
    endedOrigin: "agent",
    runQueued: false,
    personWaiting: false,
    originConnectionId,
    revision: sequence,
  } as const;
  expect(projection.reconcile(full, sequence)).toMatchObject({
    doneAt: done.doneAt,
    originConnectionId,
    returnHint: null,
    retry: null,
    endedOrigin: "agent",
    runQueued: false,
  });
  expect(projection.reconcile(done, sequence)).toMatchObject({
    ...full,
    returnHint: null,
  });
});

it("accepts icon and color from compact shell rows and updates them on newer revisions", () => {
  const projection = new ThreadStateProjection();
  const thread = {
    id: createId("thread"),
    title: "Task",
    icon: null,
    color: null,
    status: "idle",
    inputQueuePaused: false,
    pendingRequests: 0,
    updatedAt: "2026-01-01T00:00:00.000Z",
  } as unknown as ThreadSummary;
  const initial = projection.reconcile(
    { ...thread, icon: null, color: "blue" },
    SequenceSchema.parse("1"),
    undefined,
    { icon: null, color: "blue" },
  );
  expect(initial.icon).toBeNull();
  expect(initial.color).toBe("blue");

  const named = projection.reconcile(
    { ...thread, title: "Book flights", icon: "plane", color: "blue" },
    SequenceSchema.parse("2"),
    undefined,
    { icon: "plane", color: "blue" },
  );
  expect(named.icon).toBe("plane");
  expect(named.color).toBe("blue");
  expect(projection.view(thread)).toMatchObject({
    title: "Book flights",
    icon: "plane",
    color: "blue",
  });
});

it("preserves previously known icon and color when a pre-mark compact shell row omits them", () => {
  const projection = new ThreadStateProjection();
  const thread = {
    id: createId("thread"),
    title: "Task",
    icon: "calendar",
    color: "teal",
    status: "idle",
    inputQueuePaused: false,
    pendingRequests: 0,
    updatedAt: "2026-01-01T00:00:00.000Z",
  } as unknown as ThreadSummary;
  projection.reconcile(thread, SequenceSchema.parse("5"));

  const preMarkUpdate = projection.reconcile(
    { ...thread, title: "Updated", icon: null, color: null },
    SequenceSchema.parse("6"),
    undefined,
    { inputQueuePaused: false },
  );
  expect(preMarkUpdate.title).toBe("Updated");
  expect(preMarkUpdate.icon).toBe("calendar");
  expect(preMarkUpdate.color).toBe("teal");
  expect(projection.view({ ...thread, icon: null, color: null })).toMatchObject({
    icon: "calendar",
    color: "teal",
  });
});

it("warns on Mac Done after the phone turns a previously opened task into a chat", async () => {
  const mac = new MockHostClient({ latencyMs: 0 });
  try {
    const base = mac.getSnapshot();
    const state = new ThreadStateProjection();
    const parked = state.reconcile(
      {
        ...base.threads[0]!,
        id: createId("thread"),
        title: "Plan a trip",
        purpose: "task",
        status: "idle",
        pendingRequests: 0,
        chat: false,
        doneAt: null,
        work: idleTaskWork,
      },
      SequenceSchema.parse("1"),
    );
    let snapshot = { ...base, connection: "connected" as const, threads: [parked] };
    vi.spyOn(mac, "getSnapshot").mockImplementation(() => snapshot);
    const action = { kind: "task-done", threadId: parked.id, done: true } as const;
    const perform = vi.fn(async () => true);
    const oldReview = reviewHostAction(mac, action, perform)!;
    expect(oldReview?.current()).toBe(true);
    const question = () => taskDoneQuestion(heldThread(snapshot, parked.id)!);
    expect(question()).toBeNull();
    const fromPhone = (chat: boolean, revision: string) => {
      const row = state.reconcile(
        { ...parked, chat, revision },
        SequenceSchema.parse(revision),
        undefined,
        {},
      );
      const entry = { thread: row, lastReply: null, failure: null };
      snapshot = withThreadState(
        { ...snapshot, tasks: { entries: [entry], window: base.tasks!.window } },
        (thread) => state.view(thread),
      );
      expect(snapshot.tasks!.entries[0]!.thread.chat).toBe(chat);
    };
    fromPhone(true, "2");
    expect(question()?.detail).toMatch(/automations pause/i);
    expect(await oldReview.confirm()).toBe(false);
    const chatReview = reviewHostAction(mac, action, perform)!;
    expect(chatReview.current()).toBe(true);
    fromPhone(false, "3");
    expect(question()).toBeNull();
    expect(await chatReview.confirm()).toBe(false);
    expect(perform).not.toHaveBeenCalled();
  } finally {
    mac.dispose();
  }
});

function taskFixture(): ThreadSummary {
  const at = "2026-01-01T00:00:00.000Z";
  return {
    id: createId("thread"),
    title: "Trip",
    purpose: "task",
    status: "idle",
    doneAt: null,
    doneReason: null,
    icon: null,
    color: null,
    lastVisitedAt: null,
    latestRunCompletedAt: null,
    askedAt: at,
    createdAt: at,
    updatedAt: at,
    environmentId: createId("environment"),
    harnessInstanceId: createId("harnessInstance"),
    providerSessionId: null,
    accessMode: "approval-required",
    continuationIdentity: null,
    modelSelection: ModelSelectionSchema.parse({
      providerId: "unknown",
      modelId: "unknown",
      options: {},
    }),
    harnessLabel: "",
    runnerLabel: "",
    modelLabel: "",
    inputQueuePaused: false,
    parentThreadId: null,
    pendingRequests: 0,
    work: idleTaskWork,
    listed: true,
    unread: false,
  };
}

it("preserves omitted facts and applies explicit clears to the detail and page", () => {
  const state = new ThreadStateProjection();
  const olderHome: ThreadSummary = {
    ...taskFixture(),
    status: "failed",
    title: "Travel",
    pendingRequests: 1,
  };
  const original: ThreadSummary = {
    ...olderHome,
    title: "Trip",
    icon: "plane",
    color: "blue",
    folder: "work",
    pinned: true,
    groupId: "travel",
    chat: true,
    failureCode: "provider_error",
    retry: { attempt: 1, message: "Retrying", status: "retrying" },
    pendingRequests: 3,
  };
  state.reconcile(original, SequenceSchema.parse("1"));
  const page = state.reconcile(olderHome, SequenceSchema.parse("2"), undefined, {});
  expect(page).toMatchObject({ ...original, title: "Travel", pendingRequests: 1 });
  const clear = {
    chat: false,
    pinned: false,
    groupId: null,
    folder: null,
    icon: null,
    retry: null,
    failureCode: null,
  };
  state.reconcile({ ...page, ...clear }, SequenceSchema.parse("3"), undefined, {
    icon: null,
    retry: null,
  });
  expect(state.view(original)).toMatchObject(clear);
  const client = new MockHostClient({ latencyMs: 0 });
  try {
    const base = client.getSnapshot();
    const entry = { thread: page, lastReply: "Page preview", failure: null, failureCode: "old" };
    const result = withThreadState(
      { ...base, threads: [original], tasks: { entries: [entry], window: base.tasks!.window } },
      (thread) => state.view(thread),
    );
    expect(result.threads[0]).toMatchObject({ ...clear, pendingRequests: 3 });
    expect(result.tasks.entries[0]).toMatchObject({
      thread: { ...clear, pendingRequests: 1 },
      lastReply: "Page preview",
      failureCode: null,
    });
  } finally {
    client.dispose();
  }
  expect(state.reconcile(original, SequenceSchema.parse("1"))).toMatchObject({
    ...clear,
    pendingRequests: 3,
  });
});

it.each([true, false])("fills equal-revision gaps with the compact row first %s", (first) => {
  const state = new ThreadStateProjection();
  const revision = SequenceSchema.parse("2");
  const base = taskFixture();
  const row = () => state.reconcile({ ...base, chat: true }, revision, undefined, {});
  const reply = () => state.reconcile({ ...base, folder: "travel" }, revision);
  const order = first ? [row, reply] : [reply, row];
  for (const accept of order) accept();
  expect(state.view(base)).toMatchObject({ chat: true, folder: "travel" });
});

it("keeps a held task's work sequence when more than 128 other tasks leave the list", () => {
  const state = new ThreadStateProjection();
  const row = { ...taskFixture(), work: { ...idleTaskWork, commands: 1 } };
  const cut = SequenceSchema.parse("2");
  state.reconcile(row, cut, undefined, {}, cut);
  for (let n = 0; n < 130; n++) state.reconcile({ ...row, id: createId("thread") }, cut);
  state.retainLoaded([row]);
  const stopped = { ...row, work: idleTaskWork };
  state.reconcile(stopped, SequenceSchema.parse("1"), undefined, {}, SequenceSchema.parse("3"));
  expect(state.view(row).work).toEqual(idleTaskWork);
  expect(state.reconcile(row, cut, undefined, {}, cut).work).toEqual(idleTaskWork);
});

it("does not carry a quiet reason over a Done time from a Home without reasons", () => {
  const state = new ThreadStateProjection();
  const { doneReason: _reason, ...older } = taskFixture();
  const row = { ...older, doneAt: "2026-01-01T00:00:00.000Z" };
  state.reconcile({ ...row, doneReason: "quiet" }, SequenceSchema.parse("1"));
  expect(state.reconcile(row as ThreadSummary, SequenceSchema.parse("2")).doneReason).toBeNull();
});
