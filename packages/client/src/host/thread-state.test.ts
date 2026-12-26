import { expect, it } from "vitest";
import { createId, idleTaskWork, SequenceSchema } from "@opensteer/core";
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
