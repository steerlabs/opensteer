import { createId } from "@opensteer/core";
import { expect, test } from "vitest";
import {
  MainComputerStatusSchema,
  PersonalShellSnapshotSchema,
  scopedPersonalApiVersion,
  type personalShellEntityKinds,
  TaskWorkViewSchema,
  ScopedClientMessageSchema,
  ScopedHostMessageSchema,
} from "./personal-sync.js";

test("a switch keeps its status with or without a readable pause time", () => {
  const moving = {
    state: "moving",
    backingUp: false,
    lastBackupAt: null,
    change: { step: "waiting-for-other-computer" },
    pause: "minute",
    startedAt: "2026-12-27T15:05:00.000Z",
  };
  for (const pausedForMs of [0, 300_000]) {
    const current = { ...moving, pausedForMs };
    expect(MainComputerStatusSchema.parse(current)).toEqual(current);
  }
  expect(MainComputerStatusSchema.parse(moving)).toEqual(moving);
  for (const invalid of ["300000", -1, 0.5, null])
    expect(MainComputerStatusSchema.parse({ ...moving, pausedForMs: invalid })).toEqual(moving);
});

test("states a whole version on attach and requires a generation on scoped frames", () => {
  const attach = {
    type: "client.attach",
    apiVersion: scopedPersonalApiVersion,
    generation: 1,
    interests: ["settings"],
    installed: { settings: "2" },
  };
  expect(ScopedClientMessageSchema.safeParse(attach).success).toBe(true);
  // Which versions are served is the socket's to say (personal-socket.test.ts).
  for (const stated of [0, 79.5, "79"])
    expect(ScopedClientMessageSchema.safeParse({ ...attach, apiVersion: stated }).success).toBe(
      false,
    );
  expect(ScopedClientMessageSchema.safeParse({ ...attach, extra: true }).success).toBe(false);
  expect(
    ScopedClientMessageSchema.safeParse({
      ...attach,
      installed: { settings: "9223372036854775808" },
    }).success,
  ).toBe(false);
  const reply = {
    type: "host.synchronized",
    subscriptionId: "shell",
    scope: { kind: "shell" },
    throughSequence: "1",
  };
  expect(ScopedHostMessageSchema.safeParse(reply).success).toBe(false);
  expect(ScopedHostMessageSchema.safeParse({ ...reply, generation: 1 }).success).toBe(true);
});

test("a change frame cannot mix commits or carry a body through an item preview", () => {
  const frame = {
    type: "host.changes",
    subscriptionId: "detail:0",
    generation: 1,
    scope: { kind: "thread", threadId: createId("thread") },
    fromSequence: "1",
    throughSequence: "3",
    changes: [
      { operation: "remove", entityKind: "item", entityId: "one", sequence: "2", ordinal: 0 },
      { operation: "remove", entityKind: "item", entityId: "two", sequence: "3", ordinal: 0 },
    ],
  };
  expect(ScopedHostMessageSchema.safeParse(frame).success).toBe(false);
  expect(ScopedHostMessageSchema.safeParse({ ...frame, changes: [frame.changes[1]] }).success).toBe(
    true,
  );
  expect(
    ScopedHostMessageSchema.safeParse({
      ...frame,
      changes: [{ ...frame.changes[1], value: { body: "private" } }],
    }).success,
  ).toBe(false);
});

test("rejects a change addressed to a sibling node or a different item ID", () => {
  const threadId = createId("thread");
  const nodeId = createId("executionNode");
  const item = {
    kind: "tool",
    id: "tool:scope",
    toolCallId: "scope",
    step: { kind: "other", effect: "write" },
    revision: "2",
    position: "1",
    runId: createId("run"),
    attemptId: createId("runAttempt"),
    nodeId,
    isTurnStart: false,
    createdAt: "2026-01-01T00:00:00.000Z",
    view: { status: "completed" },
  };
  const row = {
    operation: "upsert",
    entityKind: "item",
    entityId: item.id,
    sequence: "2",
    ordinal: 0,
    value: item,
  };
  const frame = {
    type: "host.changes",
    subscriptionId: "detail:0",
    generation: 1,
    scope: { kind: "node", threadId, nodeId },
    fromSequence: "1",
    throughSequence: "2",
    changes: [row],
  };
  expect(ScopedHostMessageSchema.safeParse(frame).success).toBe(true);
  expect(ScopedHostMessageSchema.safeParse({ ...frame, subscriptionId: "shell" }).success).toBe(
    false,
  );
  expect(
    ScopedHostMessageSchema.safeParse({
      ...frame,
      scope: { ...frame.scope, nodeId: createId("executionNode") },
    }).success,
  ).toBe(false);
  expect(
    ScopedHostMessageSchema.safeParse({ ...frame, changes: [{ ...row, entityId: "tool:other" }] })
      .success,
  ).toBe(false);
});

test("reads a task work phase a later Home adds as none, keeping its counts", () => {
  expect(
    TaskWorkViewSchema.parse({
      phase: "some-later-phase",
      subagents: 2,
      commands: 1,
      tasks: { working: 1, needsYou: 0, stalled: 0, later: 3 },
      later: true,
    }),
  ).toEqual({
    phase: "none",
    subagents: 2,
    commands: 1,
    tasks: { working: 1, needsYou: 0, stalled: 0 },
  });
});

test("everything an app keeps of the shell is told to it when it changes", () => {
  // An app reads the snapshot once, then keeps it and resumes from it. A field that changes with
  // nothing to tell the app stays wrong on its screen, so a new one needs a kind of row too.
  const toldBy = {
    deploymentId: "never changes",
    viewerId: "never changes",
    epoch: "a new snapshot",
    session: "a new connection",
    tasks: "task",
    activeTaskIds: "task",
    activeNextBefore: "task",
    groupedNextBefore: "task",
    ungroupedNextBefore: "task",
    recentTaskIds: "task",
    nextBefore: "task",
    taskCounts: "task",
    visits: "visit",
    attention: "attention",
    attentionHasMore: "shellProgress",
    counts: "shellProgress",
    mainComputer: "main-computer",
  } satisfies Record<
    keyof typeof PersonalShellSnapshotSchema.shape,
    | (typeof personalShellEntityKinds)[number]
    | "shellProgress"
    | "a new connection"
    | "a new snapshot"
    | "never changes"
  >;
  expect(Object.keys(toldBy).toSorted()).toEqual(
    Object.keys(PersonalShellSnapshotSchema.shape).toSorted(),
  );
});
