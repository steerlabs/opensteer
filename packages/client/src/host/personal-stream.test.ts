import { decisionForTest } from "../test-support/reviewed-request.js";
import { createId, idleTaskWork, SequenceSchema, TabSchema } from "@opensteer/core";
import { afterEach, describe, expect, it, test, vi } from "vitest";
import {
  personalChangesFrameMaxBytes,
  type ScopedClientMessage,
} from "@opensteer/protocol/personal-sync";
import type { PersonalResourceRevisions } from "@opensteer/protocol/resources";
import type { TranscriptItem, TranscriptOrderCursor } from "@opensteer/protocol/transcript";
import { MockPersonalHost, MockPersonalSocket } from "../mock/mock-personal-host.js";
import { MockHostClient } from "../mock/mock-host-client.js";
import { reviewHostAction } from "./action-review.js";
import { HttpHostClient } from "./host-session-client.js";
import type { ClientLifecycle } from "./lifecycle.js";
import {
  createPersonalStreamCache,
  personalCacheFormat,
  type PersonalStreamCheckpoint,
  type CheckpointQuietGate,
  type PersonalStreamCache,
} from "./personal-stream-cache.js";
import { memoryCheckpointStorage } from "../test-support/memory-checkpoint-storage.js";
import {
  ScopedPersonalStream,
  scopeKey,
  type PersonalResourcePort,
} from "./scoped-personal-stream.js";
import { FencedReads } from "./fenced-reads.js";
import { ScopedThreadReader, TranscriptBodies } from "./scoped-thread-reader.js";
import { nodeTranscriptCard } from "./transcript-item-view.js";
import { detailThread } from "../test-support/scoped-transcript-fixture.js";
import { mainDoneTasks, type HostClient } from "./client.js";
import {
  doneTaskList,
  heldThread,
  listedRowThreadId,
  taskList,
  taskDoneQuestion,
  threadRequester,
} from "./task-list.js";

const deploymentId = createId("deployment");
const viewerId = createId("user");
const session = {
  sessionId: createId("authSession"),
  sessionSurface: "canonical" as const,
  user: {
    id: viewerId,
    displayName: "Owner",
    email: "owner@example.test",
    image: null,
    emailVerified: true,
    disabledAt: null,
  },
  can: { createTasks: true, useVoice: true, manageComputers: true, managePrivateResources: true },
};
const epoch = crypto.randomUUID();
const threadId = createId("thread");
const runId = createId("run");
const messageId = createId("message");
const requestId = createId("request");
const nodeId = createId("executionNode");
const time = "2026-11-17T18:00:00.000Z";
const threadScope = { kind: "thread", threadId } as const;
const shellScope = { kind: "shell" } as const;
const task = {
  id: threadId,
  title: "Fixture",
  revision: "1",
  status: "running",
  purpose: "task",
  askedAt: time,
  doneAt: null,
  doneReason: null,
  pendingRequestCount: 0,
  lastReplyPreview: null,
  failurePreview: null,
  latestRunCompletedAt: null,
  environmentId: createId("environment"),
  harnessInstanceId: createId("harnessInstance"),
  runQueued: false,
} as const;
const item = {
  id: messageId,
  messageId,
  kind: "message",
  revision: "1",
  position: "1",
  runId,
  attemptId: null,
  nodeId: null,
  isTurnStart: false,
  createdAt: time,
  view: { preview: "A" },
} satisfies TranscriptItem;
const counts = {
  pendingRequestCount: 0,
  pendingRequestsRevision: "0",
  needsYouCount: 0,
  unreadTaskCount: 0,
};
const shellLists = {
  activeTaskIds: [],
  activeNextBefore: null,
  recentTaskIds: [],
  nextBefore: null,
  taskCounts: { active: 0, open: 0 },
};
const cursor: TranscriptOrderCursor = {
  deploymentId,
  viewerId,
  epoch,
  threadId,
  nodeId: null,
  beforeId: item.id,
  beforePosition: item.position,
};

function fixture(cache?: PersonalStreamCache, resources?: PersonalResourcePort) {
  const stream = new ScopedPersonalStream(cache, resources, undefined, undefined);
  const sent: ScopedClientMessage[] = [];
  const detail = stream.detail(threadScope);
  stream.select(threadScope);
  stream.attach((frame) => sent.push(frame));
  const attach = sent[0] as Extract<ScopedClientMessage, { type: "client.attach" }>;
  const shell = {
    scope: shellScope,
    subscriptionId: "shell" as const,
    generation: attach.generation,
  };
  const address = {
    scope: attach.selected!.scope,
    subscriptionId: attach.selected!.subscriptionId,
    generation: attach.selected!.generation,
  };
  const shellSnapshot = (throughSequence = "1", replacementEpoch = epoch) => ({
    ...shell,
    type: "host.snapshot" as const,
    throughSequence,
    snapshot: {
      deploymentId,
      viewerId,
      epoch: replacementEpoch,
      session,
      tasks: [task],
      attention: [],
      attentionHasMore: false,
      visits: [],
      counts,
      ...shellLists,
    },
  });
  const detailSnapshot = (items: TranscriptItem[] = [item]) => ({
    ...address,
    type: "host.snapshot" as const,
    throughSequence: "1",
    snapshot: {
      thread: detailThread(task),
      items,
      activeItems: [],
      pendingRequests: [],
      nextBefore: cursor,
    },
  });
  function syncShell(status: "running" | "idle" = "running") {
    const frame = shellSnapshot();
    expect(
      stream.receive({ ...frame, snapshot: { ...frame.snapshot, tasks: [{ ...task, status }] } }),
    ).toBe(true);
    expect(stream.receive({ ...shell, type: "host.synchronized", throughSequence: "1" })).toBe(
      true,
    );
  }
  function syncDetail() {
    expect(stream.receive(detailSnapshot())).toBe(true);
    expect(stream.receive({ ...address, type: "host.synchronized", throughSequence: "1" })).toBe(
      true,
    );
  }
  return {
    stream,
    sent,
    shell,
    address,
    detail,
    shellSnapshot,
    detailSnapshot,
    syncShell,
    syncDetail,
  };
}

afterEach(() => vi.useRealTimers());

test("buffers selected detail until shell authority is synchronized and rejects oversized or misaddressed frames", () => {
  const f = fixture();
  f.syncDetail();
  expect(f.detail.transcript.getSnapshot().items.size).toBe(0);
  expect(f.sent.some((frame) => frame.type === "client.ack")).toBe(false);
  expect(f.stream.receive({ ...f.detailSnapshot(), subscriptionId: "shell" })).toBe(false);
  expect(f.stream.receive(f.detailSnapshot([{ ...item, nodeId }]))).toBe(false);
  const big = Array.from({ length: 10 }, (_, index) => ({
    ...item,
    id: String(index),
    text: "a".repeat(120 * 1024),
  }));
  const oversized = f.detailSnapshot(big);
  // The Host measures encoded frames; the client checks the bytes it received.
  expect(() =>
    f.stream.receive(oversized, new TextEncoder().encode(JSON.stringify(oversized)).length),
  ).toThrow("exceeds its encoded limit");
  f.syncShell();
  expect(f.detail.transcript.getSnapshot().items.get(item.id)).toEqual(item);
  expect(
    f.sent.filter((frame) => frame.type === "client.ack").map((frame) => frame.subscriptionId),
  ).toEqual(["shell", f.address.subscriptionId]);
});

test("rejects details ahead of the cut and installs an entire mixed commit before acknowledging it", () => {
  const f = fixture();
  f.syncShell();
  f.syncDetail();
  const ahead = f.detailSnapshot();
  expect(
    f.stream.receive({
      ...ahead,
      snapshot: { ...ahead.snapshot, thread: { ...detailThread(task), revision: "2" } },
    }),
  ).toBe(false);
  const notices = vi.fn();
  f.detail.transcript.subscribe(notices);
  expect(
    f.stream.receive({
      ...f.address,
      type: "host.changes",
      fromSequence: "1",
      throughSequence: "2",
      changes: [
        {
          entityKind: "thread",
          entityId: threadId,
          ordinal: 0,
          sequence: "2",
          operation: "upsert",
          value: { ...detailThread(task), title: "Renamed", revision: "2" },
        },
        {
          entityKind: "run-queue",
          entityId: threadId,
          ordinal: 1,
          sequence: "2",
          operation: "upsert",
          value: { revision: "2", paused: true, runs: [], steerRunId: null, inputs: [] },
        },
        {
          entityKind: "request",
          entityId: requestId,
          ordinal: 2,
          sequence: "2",
          operation: "upsert",
          value: {
            id: requestId,
            revision: "2",
            status: "pending",
            kind: "person.question",
            title: "Question",
            threadId,
          },
        },
        { entityKind: "item", entityId: item.id, ordinal: 3, sequence: "2", operation: "remove" },
      ],
    }),
  ).toBe(true);
  expect(notices).toHaveBeenCalledTimes(1);
  const state = f.detail.transcript.getSnapshot();
  expect(state.through).toBe("2");
  expect(state.snapshot?.thread.title).toBe("Renamed");
  expect(state.snapshot?.queue?.paused).toBe(true);
  expect(state.snapshot?.pendingRequests[0]?.id).toBe(requestId);
  expect(state.items.has(item.id)).toBe(false);
  expect(f.sent.at(-1)).toMatchObject({ type: "client.ack", throughSequence: "2" });
});

test("keeps its session with a Home that sends a task, a row and an item it cannot read", () => {
  const f = fixture();
  const later = createId("thread");
  const shell = f.shellSnapshot();
  // A newer Home: a task in a status this app has no case for, named in a window too.
  expect(
    f.stream.receive({
      ...shell,
      snapshot: {
        ...shell.snapshot,
        tasks: [task, { ...task, id: later, status: "a-later-status" }],
        activeTaskIds: [later, threadId],
      },
    }),
  ).toBe(true);
  expect(f.stream.receive({ ...f.shell, type: "host.synchronized", throughSequence: "1" })).toBe(
    true,
  );
  expect([...f.stream.shell.getSnapshot().tasks.keys()]).toEqual([threadId]);

  const read = f.detailSnapshot();
  const detail = {
    ...read,
    snapshot: {
      ...read.snapshot,
      items: [item, { ...item, id: createId("message"), kind: "a-later-kind" }],
    },
  };
  expect(f.stream.receive(detail)).toBe(true);
  expect(f.stream.receive({ ...f.address, type: "host.synchronized", throughSequence: "1" })).toBe(
    true,
  );
  expect([...f.detail.transcript.getSnapshot().items.keys()]).toEqual([item.id]);

  // One commit: a row of a kind this app does not know, a value it cannot read of a kind it does,
  // then a row it reads. The first is left out, the second is that item's removal (as its absence
  // from the next snapshot would be), the third lands, and the whole commit is acknowledged.
  expect(
    f.stream.receive({
      ...f.address,
      type: "host.changes",
      fromSequence: "1",
      throughSequence: "2",
      changes: [
        {
          entityKind: "a-later-entity",
          entityId: "later:1",
          ordinal: 0,
          sequence: "2",
          operation: "upsert",
          value: { anything: true },
        },
        {
          entityKind: "item",
          entityId: item.id,
          ordinal: 1,
          sequence: "2",
          operation: "upsert",
          value: { ...item, revision: "2", kind: "a-later-kind" },
        },
        {
          entityKind: "thread",
          entityId: threadId,
          ordinal: 2,
          sequence: "2",
          operation: "upsert",
          value: { ...detailThread(task), title: "Renamed", revision: "2" },
        },
      ],
    }),
  ).toBe(true);
  const state = f.detail.transcript.getSnapshot();
  expect(state.through).toBe("2");
  expect(state.snapshot?.thread.title).toBe("Renamed");
  expect(state.items.has(item.id)).toBe(false);
  expect(f.sent.at(-1)).toMatchObject({ type: "client.ack", throughSequence: "2" });
});

test("still refuses a frame whose own address, order or task it cannot read", () => {
  const f = fixture();
  f.syncShell();
  const detail = f.detailSnapshot();
  // The scope's own task is not a thing to leave out.
  expect(
    f.stream.receive({
      ...detail,
      snapshot: { ...detail.snapshot, thread: { ...detailThread(task), status: "a-later-status" } },
    }),
  ).toBe(false);
  f.syncDetail();
  const row = {
    entityKind: "thread",
    entityId: threadId,
    ordinal: 0,
    sequence: "2",
    operation: "upsert",
    value: { ...detailThread(task), revision: "2" },
  };
  const changes = { ...f.address, type: "host.changes", fromSequence: "1", changes: [row] };
  expect(f.stream.receive({ ...changes, throughSequence: "not-a-sequence" })).toBe(false);
  expect(f.stream.receive({ ...changes, throughSequence: "2", later: true })).toBe(false);
  // A row it cannot read is still held to the commit's sequence and order before it is left out.
  const later = { ...row, entityKind: "a-later-entity", entityId: "later:1" };
  for (const rows of [
    [
      { ...later, sequence: "3" },
      { ...row, ordinal: 1 },
    ],
    [row, { ...later, ordinal: 0 }],
    [
      { ...later, ordinal: undefined },
      { ...row, ordinal: 1 },
    ],
  ])
    expect(f.stream.receive({ ...changes, throughSequence: "2", changes: rows })).toBe(false);
  // The scope's own task, in a status this app has no case for.
  expect(
    f.stream.receive({
      ...changes,
      throughSequence: "2",
      changes: [{ ...row, value: { ...row.value, status: "a-later-status" } }],
    }),
  ).toBe(false);
  // A row this app can read but that belongs to another scope is a broken Home, not a newer one.
  expect(
    f.stream.receive({
      ...changes,
      throughSequence: "2",
      changes: [{ ...row, entityKind: "task", value: { ...task, revision: "2" } }],
    }),
  ).toBe(false);
});

test("restores resource watches on shell repair and ignores revisions for an old generation", () => {
  const changed: PersonalResourceRevisions[] = [];
  const f = fixture(undefined, {
    interests: () => ({ interests: ["machine"], installed: { machine: "2" } }),
    changed: (revisions) => changed.push(revisions),
  });
  expect(f.sent[0]).toMatchObject({ interests: ["machine"], installed: { machine: "2" } });
  f.syncShell();
  const frame = { type: "host.resource", subscriptionId: "shell" } as const;
  f.stream.receive({ ...frame, generation: f.shell.generation, revisions: { machine: "3" } });
  expect(changed).toEqual([{ machine: "3" }]);
  // A frame that does not follow the held cut resubscribes the shell and restates the watch.
  f.stream.receive({
    ...f.shell,
    type: "host.changes",
    fromSequence: "2",
    throughSequence: "3",
    changes: [],
  });
  const watch = f.sent.at(-1) as Extract<ScopedClientMessage, { type: "client.resources.watch" }>;
  expect(watch).toMatchObject({
    type: "client.resources.watch",
    interests: ["machine"],
    installed: { machine: "2" },
  });
  expect(watch.generation).toBeGreaterThan(f.shell.generation);
  f.stream.receive({ ...frame, generation: f.shell.generation, revisions: { machine: "4" } });
  expect(changed).toEqual([{ machine: "3" }]);
});

test("background cancels detail reads and foreground resumes its still-observed scopes", () => {
  const f = fixture();
  f.syncShell();
  f.syncDetail();
  const controller = f.detail.controller!;
  const other = { kind: "thread", threadId: createId("thread") } as const;
  const release = f.stream.observe(other);
  f.stream.setBackground(true);
  expect(controller.signal.aborted).toBe(true);
  expect(f.sent.filter(({ type }) => type === "client.unsubscribe")).toHaveLength(2);
  release();
  const start = f.sent.length;
  f.stream.setBackground(false);
  expect(f.sent.slice(start)).toEqual([
    expect.objectContaining({
      type: "client.subscribe",
      scope: threadScope,
      cursor: expect.objectContaining({ afterSequence: "1" }),
    }),
  ]);
});

test("drops an item read overtaken by a durable removal", async () => {
  const f = fixture();
  f.syncShell();
  f.syncDetail();
  const point = Promise.withResolvers<unknown>();
  const rpc = {
    "transcript.item.get": vi.fn(() => point.promise),
  } as unknown as import("@opensteer/protocol").HostApiClient;
  const reader = new ScopedThreadReader(f.detail, rpc, new TranscriptBodies());
  const read = reader.body(item.id);
  f.stream.receive({
    ...f.address,
    type: "host.changes",
    fromSequence: "1",
    throughSequence: "2",
    changes: [
      { entityKind: "item", entityId: item.id, operation: "remove", sequence: "2", ordinal: 0 },
    ],
  });
  point.resolve({
    ok: true,
    data: { item, body: { kind: "text", text: "gone" }, truncated: false },
  });
  expect(await read).toBeUndefined();
  reader.dispose();
});

test("reviews the exact pending Request revision and drops the reviewed card when its revision changes", async () => {
  const f = fixture();
  f.syncShell();
  f.syncDetail();
  const earlier = Promise.withResolvers<unknown>();
  const later = Promise.withResolvers<unknown>();
  const readRequests = vi
    .fn()
    .mockReturnValueOnce(earlier.promise)
    .mockReturnValueOnce(later.promise);
  const rpc = {
    "thread.requests.list": readRequests,
    "thread.inputQueue.get": async () => ({
      ok: true,
      data: { threadId, revision: "1", paused: false, steerRunId: null, items: [] },
    }),
  } as unknown as import("@opensteer/protocol").HostApiClient;
  const reader = new ScopedThreadReader(f.detail, rpc, new TranscriptBodies());
  const change = (fromSequence: string, throughSequence: string) =>
    f.stream.receive({
      ...f.address,
      type: "host.changes",
      fromSequence,
      throughSequence,
      changes: [
        {
          entityKind: "request",
          entityId: requestId,
          ordinal: 0,
          sequence: throughSequence,
          operation: "upsert",
          value: {
            id: requestId,
            revision: throughSequence,
            status: "pending",
            kind: "person.question",
            title: "Question",
            threadId,
          },
        },
      ],
    });
  const result = (callId: string, revision: string) => ({
    ok: true,
    data: {
      threadId,
      reviewedRevisions: { [requestId]: revision },
      requests: [{ id: requestId, originatingThreadId: threadId, status: "pending", callId }],
    },
  });
  expect(change("1", "2")).toBe(true);
  expect(readRequests).toHaveBeenNthCalledWith(
    1,
    { threadId, review: [{ id: requestId, revision: "2" }] },
    expect.anything(),
  );
  earlier.resolve(result("first", "2"));
  await vi.waitFor(() => expect(reader.getSnapshot().requests[0]?.callId).toBe("first"));

  expect(change("2", "3")).toBe(true);
  expect(reader.getSnapshot().requests).toEqual([]);
  expect(readRequests).toHaveBeenNthCalledWith(
    2,
    { threadId, review: [{ id: requestId, revision: "3" }] },
    expect.anything(),
  );
  later.resolve(result("updated", "3"));
  await vi.waitFor(() => expect(reader.getSnapshot().requests[0]?.callId).toBe("updated"));
  reader.dispose();
});

test("a failed Request read tries again while the Request stays pending, and stops with the scope", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const f = fixture();
  f.syncShell();
  f.syncDetail();
  const readRequests = vi
    .fn()
    // The RPC client answers a lost connection, as any failure, with a result.
    .mockResolvedValueOnce({
      ok: false,
      error: { code: "unavailable", message: "Connection lost", retryable: true },
    })
    .mockResolvedValueOnce({
      ok: false,
      error: { code: "internal", message: "Busy", retryable: true },
    })
    .mockResolvedValue({
      ok: true,
      data: {
        threadId,
        reviewedRevisions: { [requestId]: "2" },
        requests: [{ id: requestId, originatingThreadId: threadId, status: "pending" }],
      },
    });
  const rpc = {
    "thread.requests.list": readRequests,
  } as unknown as import("@opensteer/protocol").HostApiClient;
  const reader = new ScopedThreadReader(f.detail, rpc, new TranscriptBodies());
  f.stream.receive({
    ...f.address,
    type: "host.changes",
    fromSequence: "1",
    throughSequence: "2",
    changes: [
      {
        entityKind: "request",
        entityId: requestId,
        ordinal: 0,
        sequence: "2",
        operation: "upsert",
        value: {
          id: requestId,
          revision: "2",
          status: "pending",
          kind: "person.question",
          title: "Question",
          threadId,
        },
      },
    ],
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(reader.getSnapshot().requests).toEqual([]);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(readRequests).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(readRequests).toHaveBeenCalledTimes(3);
  expect(reader.getSnapshot().requests.map(({ id }) => id)).toEqual([requestId]);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(readRequests).toHaveBeenCalledTimes(3);
  reader.dispose();
  expect(vi.getTimerCount()).toBe(0);
});

test("subscriptions opt into deferred work and never send anchors or client.anchor", async () => {
  const f = fixture();
  f.syncShell();
  f.syncDetail();
  const initialAttach = f.sent[0] as Extract<ScopedClientMessage, { type: "client.attach" }>;
  expect(initialAttach.type).toBe("client.attach");
  expect(initialAttach.selected?.acceptDeferredWork).toBe(true);
  expect(initialAttach.selected?.anchorItemId).toBeUndefined();

  f.stream.setBackground(true);
  f.stream.setBackground(false);
  const resubscribe = f.sent.at(-1) as Extract<ScopedClientMessage, { type: "client.subscribe" }>;
  expect(resubscribe.type).toBe("client.subscribe");
  expect(resubscribe.acceptDeferredWork).toBe(true);
  expect(resubscribe.anchorItemId).toBeUndefined();
  expect(f.sent.some((frame) => frame.type === "client.anchor")).toBe(false);
});

test("pages read for a chat leave gaps, which the whole transcript and a jump read again without", async () => {
  const f = fixture();
  f.syncShell();
  f.syncDetail();
  const cut = f.detail.transcript.getSnapshot();
  const start = cut.snapshot!.nextBefore;
  expect(start).not.toBeNull();
  const older = (id: string, position: string) => ({
    ...item,
    id,
    messageId: createId("message"),
    position,
    isTurnStart: true,
  });
  const said = older("said", "-9");
  const own = older("own", "-4");
  const page = (items: readonly unknown[], hasMore: boolean) => ({
    ok: true,
    data: {
      kind: "page",
      threadId,
      nodeId: null,
      revision: "1",
      hasMore,
      nextBefore: hasMore ? { ...start!, beforeId: "said", beforePosition: "-9" } : null,
      nextAfter: null,
      items,
    },
  });
  const read = vi.fn(async (input: { readonly view?: string }) =>
    input.view === "chat" ? page([said], true) : page([said, own], false),
  );
  const reader = new ScopedThreadReader(
    f.detail,
    { "thread.items.page": read } as unknown as import("@opensteer/protocol").HostApiClient,
    new TranscriptBodies(),
  );
  const held = () => f.detail.transcript.getSnapshot().ids;
  await reader.loadEarlier({ chat: true });
  expect(read.mock.lastCall![0]).toMatchObject({ view: "chat", before: start });
  expect(held()).toContain("said");

  // The whole transcript goes back to where the gaps begin, and reads on from there.
  reader.showWhole();
  expect(held()).toEqual(cut.ids);
  expect(f.detail.transcript.getSnapshot().snapshot!.nextBefore).toEqual(start);
  reader.showWhole();
  expect(held()).toEqual(cut.ids);

  // So does a page still on its way: it brings no gaps back when it lands.
  let land = (_page: ReturnType<typeof page>): void => undefined;
  read.mockImplementationOnce(() => new Promise((resolve) => (land = resolve)));
  const late = reader.loadEarlier({ chat: true });
  reader.showWhole();
  land(page([said], true));
  await expect(late).resolves.toBe(false);
  expect(held()).toEqual(cut.ids);

  // A jump finds what the chat passed over.
  await reader.loadEarlier({ chat: true });
  await expect(reader.loadEarlier({ throughItemId: own.messageId })).resolves.toBe(true);
  expect(read.mock.lastCall![0]).toMatchObject({ before: start });
  expect(read.mock.lastCall![0].view).toBeUndefined();
  expect(held()).toEqual(expect.arrayContaining(["said", "own"]));
  reader.dispose();
});

test("a page read across a new history epoch cuts the scope again and reads on from the new cut", async () => {
  const f = fixture();
  f.syncShell();
  f.syncDetail();
  const earlier = {
    ...item,
    id: "earlier",
    messageId: createId("message"),
    position: "0",
    isTurnStart: true,
  };
  const read = vi
    .fn()
    .mockResolvedValueOnce({ ok: true, data: { kind: "history-reset" } })
    .mockResolvedValueOnce({
      ok: true,
      data: {
        kind: "page",
        threadId,
        nodeId: null,
        revision: "1",
        hasMore: false,
        nextBefore: null,
        nextAfter: null,
        items: [earlier],
      },
    });
  const reader = new ScopedThreadReader(
    f.detail,
    { "thread.items.page": read } as unknown as import("@opensteer/protocol").HostApiClient,
    new TranscriptBodies(),
  );
  const subscribed = f.sent.length;
  const paging = reader.loadEarlier();
  await vi.waitFor(() =>
    expect(f.sent.slice(subscribed).some((frame) => frame.type === "client.subscribe")).toBe(true),
  );
  const subscribe = f.sent.findLast((frame) => frame.type === "client.subscribe") as Extract<
    ScopedClientMessage,
    { type: "client.subscribe" }
  >;
  expect(subscribe.anchorItemId).toBeUndefined();
  expect(subscribe.acceptDeferredWork).toBe(true);
  const address = {
    scope: subscribe.scope,
    subscriptionId: subscribe.subscriptionId,
    generation: subscribe.generation,
  };
  f.stream.receive({ ...f.detailSnapshot(), ...address });
  f.stream.receive({ ...address, type: "host.synchronized", throughSequence: "1" });
  await expect(paging).resolves.toBe(true);
  expect(read).toHaveBeenCalledTimes(2);
  expect(f.detail.transcript.getSnapshot().historyIds).toEqual([earlier.id, item.id]);
  reader.dispose();
});

test("Find reads a distant message in one page and keeps the live tail separate", async () => {
  const f = fixture();
  f.syncShell();
  const cut = f.detailSnapshot([{ ...item, position: "20000" }]);
  expect(
    f.stream.receive({
      ...cut,
      snapshot: { ...cut.snapshot, nextBefore: { ...cursor, beforePosition: "20000" } },
    }),
  ).toBe(true);
  expect(f.stream.receive({ ...f.address, type: "host.synchronized", throughSequence: "1" })).toBe(
    true,
  );
  const around = { ...item, id: "linked", messageId: createId("message"), position: "2" };
  const edge = { ...cursor, beforeId: around.id, beforePosition: around.position };
  const beside = (position: string) => ({
    ...around,
    id: position,
    position,
    messageId: createId("message"),
  });
  const before = beside("1"),
    after = beside("3");
  const page = (row: TranscriptItem, anchor: boolean) => ({
    ok: true,
    data: {
      kind: "page",
      threadId,
      nodeId: null,
      revision: "1",
      hasMore: anchor,
      nextBefore: anchor ? edge : null,
      nextAfter: anchor ? edge : null,
      items: [row],
      anchorItemId: anchor ? around.id : null,
    },
  });
  const read = vi
    .fn()
    .mockResolvedValueOnce(page(around, true))
    .mockResolvedValueOnce(page(before, false))
    .mockResolvedValueOnce(page(after, false));
  const reader = new ScopedThreadReader(
    f.detail,
    { "thread.items.page": read } as unknown as import("@opensteer/protocol").HostApiClient,
    new TranscriptBodies(),
  );
  const tail = reader.getSnapshot().entries;
  const top = f.detail.transcript.getSnapshot().snapshot?.nextBefore;
  await expect(reader.readMessageContext({ messageId: around.messageId })).resolves.toBe(true);
  expect(read).toHaveBeenCalledTimes(1);
  expect(read.mock.calls[0]![0]).toEqual({ threadId, aroundMessageId: around.messageId });
  const context = () => reader.getSnapshot().messageContext;
  expect(context()?.entries.map((x) => x.id)).toEqual([around.messageId]);
  await reader.readMessageContext("earlier");
  await reader.readMessageContext("later");
  expect(read.mock.calls[1]![0]).toEqual({ threadId, before: edge });
  expect(read.mock.calls[2]![0]).toEqual({ threadId, after: edge });
  expect(context()?.entries.map((x) => x.id)).toEqual([
    before.messageId,
    around.messageId,
    after.messageId,
  ]);
  // A second hit on this page stays available even if the next network read would fail.
  await expect(reader.readMessageContext({ messageId: after.messageId })).resolves.toBe(true);
  expect(context()?.messageId).toBe(after.messageId);
  await expect(reader.readMessageContext({ messageId: around.messageId })).resolves.toBe(true);
  expect(read).toHaveBeenCalledTimes(3);
  expect(context()).toMatchObject({ earlier: false, later: false });
  expect(reader.getSnapshot().entries).toBe(tail);
  expect(f.detail.transcript.getSnapshot().snapshot?.nextBefore).toEqual(top);
  // Incoming work continues at the foot. An edit or withdrawal reaches the other page too.
  const next = {
    ...item,
    id: "fresh",
    messageId: createId("message"),
    position: "20001",
    revision: "2",
  };
  const update = (id: string, value?: TranscriptItem) => ({
    entityKind: "item",
    entityId: id,
    ...(value ? { operation: "upsert", value } : { operation: "remove" }),
  });
  f.stream.receive({
    ...f.address,
    type: "host.changes",
    fromSequence: "1",
    throughSequence: "2",
    changes: [
      update(next.id, next),
      update(around.id, { ...around, revision: "2", view: { preview: "Changed" } }),
      update(before.id),
    ].map((row, ordinal) => ({ ...row, ordinal, sequence: "2" })),
  });
  expect(context()?.entries.map((x) => x.id)).toEqual([around.messageId, after.messageId]);
  expect(context()?.entries[0]).toMatchObject({ body: "Changed" });
  expect(reader.getSnapshot().entries.at(-1)?.id).toBe(next.messageId);
  f.stream.receive({
    ...f.address,
    type: "host.changes",
    fromSequence: "2",
    throughSequence: "3",
    changes: [{ ...update(before.id, { ...before, revision: "3" }), ordinal: 0, sequence: "3" }],
  });
  expect(context()?.entries.map((x) => x.id)).toEqual([
    before.messageId,
    around.messageId,
    after.messageId,
  ]);
  f.stream.receive({
    ...f.address,
    type: "host.changes",
    fromSequence: "3",
    throughSequence: "4",
    changes: [
      {
        ...update(after.id, { ...after, revision: "4", position: "20002" }),
        ordinal: 0,
        sequence: "4",
      },
    ],
  });
  expect(context()?.entries.map((x) => x.id)).toEqual([before.messageId, around.messageId]);
  const other = beside("4");
  expect(await reader.readMessageContext({ messageId: other.messageId }, () => false)).toBe(false);
  expect(context()?.messageId).toBe(around.messageId);
  const pending = Promise.withResolvers<ReturnType<typeof page>>();
  read.mockImplementationOnce(() => pending.promise);
  const cancelled = reader.readMessageContext({ messageId: other.messageId });
  await reader.readMessageContext(null);
  pending.resolve(page(other, false));
  expect(await cancelled).toBe(false);
  expect(context()).toBeUndefined();
  read.mockResolvedValueOnce(page(item, false));
  await expect(reader.readMessageContext({ messageId: around.messageId })).rejects.toMatchObject({
    code: "not_found",
  });
  expect(context()).toBeUndefined();
  reader.dispose();
});

test("a link opened while the scope resubscribes waits for its cut and extends backward to the target", async () => {
  const f = fixture();
  f.syncShell();
  f.syncDetail();
  const linked = { ...item, id: "linked", messageId: createId("message"), position: "0" };
  const read = vi.fn().mockResolvedValue({
    ok: true,
    data: {
      kind: "page",
      threadId,
      nodeId: null,
      revision: "1",
      hasMore: false,
      nextBefore: null,
      nextAfter: null,
      items: [linked],
    },
  });
  const reader = new ScopedThreadReader(
    f.detail,
    { "thread.items.page": read } as unknown as import("@opensteer/protocol").HostApiClient,
    new TranscriptBodies(),
  );
  f.stream.setBackground(true);
  const jump = reader.loadEarlier({ throughItemId: linked.messageId });
  f.stream.setBackground(false);
  const subscribe = f.sent.at(-1) as Extract<ScopedClientMessage, { type: "client.subscribe" }>;
  const address = {
    scope: subscribe.scope,
    subscriptionId: subscribe.subscriptionId,
    generation: subscribe.generation,
  };
  expect(read).not.toHaveBeenCalled();
  f.stream.receive({ ...f.detailSnapshot(), ...address });
  f.stream.receive({ ...address, type: "host.synchronized", throughSequence: "1" });
  await expect(jump).resolves.toBe(true);
  expect(read).toHaveBeenCalledTimes(1);
  expect(read.mock.calls[0]?.[0]).toMatchObject({
    throughItemId: linked.messageId,
    acceptDeferredWork: true,
  });
  expect(f.detail.transcript.getSnapshot().historyIds).toEqual([linked.id, item.id]);
  reader.dispose();
});

test("a live reset keeps only the streams it names: every other stream's text and held frame goes", () => {
  const f = fixture();
  f.syncShell();
  f.syncDetail();
  const attemptId = createId("runAttempt");
  const kept = { runId, streamId: "kept" };
  const dropped = { runId: createId("run"), streamId: "dropped" };
  const live = (stream: { runId: string; streamId: string }, itemId: string, after = "1") =>
    f.stream.receive({
      ...f.address,
      type: "host.live",
      handle: 1,
      liveBootId: "00000000-0000-4000-8000-000000000001",
      attemptId,
      bindingGeneration: 1,
      ...stream,
      itemId,
      afterSequence: after,
      update: { operation: "replace", text: "words", offset: 0, totalLength: 5, incomplete: false },
    } as never);
  live(kept, "node:a");
  live(dropped, "node:b");
  // A frame past the cut waits for it; its stream is not one the reset names.
  live({ runId: dropped.runId, streamId: "later" }, "node:c", "2");
  expect(f.detail.text.get("node:b")?.text).toBe("words");
  expect(f.stream.receive({ ...f.address, type: "host.live-reset", open: [kept] } as never)).toBe(
    true,
  );
  expect(f.detail.text.get("node:a")?.text).toBe("words");
  expect(f.detail.text.get("node:b")).toBeUndefined();
  f.stream.receive({
    ...f.address,
    type: "host.changes",
    fromSequence: "1",
    throughSequence: "2",
    changes: [],
  });
  expect(f.detail.text.get("node:c"), "a held frame of a closed stream applied").toBeUndefined();
});

test.each(["history", "context"])(
  "reads a %s page again when the change journal overflowed",
  async (kind) => {
    const f = fixture();
    f.syncShell();
    f.syncDetail();
    const linked = { ...item, id: "linked", messageId: createId("message"), position: "0" };
    const answers: ((value: unknown) => void)[] = [];
    const read = vi.fn(() => new Promise((resolve) => answers.push(resolve)));
    const reader = new ScopedThreadReader(
      f.detail,
      { "thread.items.page": read } as unknown as import("@opensteer/protocol").HostApiClient,
      new TranscriptBodies(),
    );
    const page = {
      ok: true,
      data: {
        kind: "page",
        threadId,
        nodeId: null,
        revision: "1",
        hasMore: false,
        nextBefore: null,
        nextAfter: null,
        items: [linked, item],
      },
    };
    let settled = false;
    const jump = (
      kind === "context"
        ? reader.readMessageContext({ messageId: linked.messageId })
        : reader.loadEarlier({ throughItemId: linked.messageId })
    ).then(() => (settled = true));
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    // More changes land while the page flies than the store keeps for it.
    for (let frame = 0; frame < 16; frame++) {
      const accepted = f.stream.receive({
        ...f.address,
        type: "host.changes",
        fromSequence: String(1 + frame),
        throughSequence: String(2 + frame),
        changes: Array.from({ length: 128 }, (_, index) => ({
          entityKind: "item",
          entityId: `busy:${frame}:${index}`,
          operation: "upsert",
          sequence: String(2 + frame),
          ordinal: index,
          value: {
            ...item,
            id: `busy:${frame}:${index}`,
            messageId: createId("message"),
            position: String(10 + frame * 128 + index),
          },
        })),
      } as never);
      expect(accepted).toBe(true);
    }
    answers[0]!(page);
    await vi.waitFor(() =>
      expect(answers, "the refused page was never read again").toHaveLength(2),
    );
    expect(settled).toBe(false);
    answers[1]!(page);
    await jump;
    const state = f.detail.transcript.getSnapshot();
    expect((kind === "context" ? state.messageContext : state)?.items.has(linked.id)).toBe(true);
    reader.dispose();
  },
);

describe("backward history extension and deferred work", () => {
  it("extends backward across multiple pages until a turn boundary arrives", async () => {
    const f = fixture();
    f.syncShell();
    f.syncDetail();
    const middle = {
      ...item,
      id: "middle",
      messageId: createId("message"),
      position: "0",
      isTurnStart: false,
    };
    const start = {
      ...item,
      id: "start",
      messageId: createId("message"),
      position: "-1",
      isTurnStart: true,
    };
    const read = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        data: {
          kind: "page",
          threadId,
          nodeId: null,
          revision: "1",
          hasMore: true,
          nextBefore: { ...cursor, beforeId: middle.id, beforePosition: middle.position },
          items: [middle],
        },
      })
      .mockResolvedValueOnce({
        ok: true,
        data: {
          kind: "page",
          threadId,
          nodeId: null,
          revision: "1",
          hasMore: false,
          nextBefore: null,
          items: [start],
        },
      });
    const reader = new ScopedThreadReader(
      f.detail,
      { "thread.items.page": read } as unknown as import("@opensteer/protocol").HostApiClient,
      new TranscriptBodies(),
    );
    await expect(reader.loadEarlier()).resolves.toBe(true);
    expect(read).toHaveBeenCalledTimes(2);
    expect(f.detail.transcript.getSnapshot().historyIds).toEqual([start.id, middle.id, item.id]);
    expect(f.detail.transcript.getSnapshot().expanded).toBe(true);
    expect(f.detail.transcript.canResume()).toBe(true);
    expect(f.detail.transcript.canCheckpoint()).toBe(false);
    reader.dispose();
  });

  it("extends backward through a target message, rejects when missing, and lets a newer call supersede", async () => {
    const f = fixture();
    f.syncShell();
    f.syncDetail();
    const targetA = { ...item, id: "target-a", messageId: createId("message"), position: "-1" };
    const targetB = { ...item, id: "target-b", messageId: createId("message"), position: "-2" };
    const pending: {
      query: { throughItemId?: string };
      resolve: (value: unknown) => void;
      reject: (error: unknown) => void;
    }[] = [];
    const read = vi.fn(
      (query: { throughItemId?: string }) =>
        new Promise((resolve, reject) => pending.push({ query, resolve, reject })),
    );
    const reader = new ScopedThreadReader(
      f.detail,
      { "thread.items.page": read } as unknown as import("@opensteer/protocol").HostApiClient,
      new TranscriptBodies(),
    );
    const first = reader.loadEarlier({ throughItemId: targetA.messageId });
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    const second = reader.loadEarlier({ throughItemId: targetB.messageId });
    pending[0]!.reject(new TypeError("connection lost"));
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    expect(pending[1]!.query.throughItemId).toBe(targetB.messageId);
    pending[1]!.resolve({
      ok: true,
      data: {
        kind: "page",
        threadId,
        nodeId: null,
        revision: "1",
        hasMore: false,
        nextBefore: null,
        items: [targetB, targetA],
      },
    });
    await expect(first).resolves.toBe(false);
    await expect(second).resolves.toBe(true);
    expect(f.detail.transcript.getSnapshot().historyIds).toEqual([targetB.id, targetA.id, item.id]);

    // Missing target rejects with not_found when history is already exhausted.
    await expect(reader.loadEarlier({ throughItemId: createId("message") })).rejects.toMatchObject({
      code: "not_found",
    });
    reader.dispose();
  });

  it("hydrates multi-page deferred work independently without detaching the live tail", async () => {
    const f = fixture();
    f.syncShell();
    const { messageId: _messageId, ...base } = item;
    const anchor: TranscriptItem = {
      ...base,
      kind: "tool",
      id: "tool:1",
      position: "1",
      toolCallId: "call-1",
      step: { kind: "other", effect: "write" } as const,
      view: { status: "done" },
      deferredWork: { itemCount: 2, startedAt: time, endedAt: time },
    };
    const hidden2: TranscriptItem = {
      ...base,
      kind: "tool",
      id: "tool:2",
      position: "2",
      toolCallId: "call-2",
      step: { kind: "other", effect: "write" } as const,
      view: { status: "done" },
    };
    const hidden3: TranscriptItem = {
      ...base,
      kind: "tool",
      id: "tool:3",
      position: "3",
      toolCallId: "call-3",
      step: { kind: "other", effect: "write" } as const,
      view: { status: "done" },
    };
    const reply: TranscriptItem = { ...item, id: "reply", position: "4" };
    f.stream.receive(f.detailSnapshot([anchor, reply]));
    f.stream.receive({ ...f.address, type: "host.synchronized", throughSequence: "1" });
    const read = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        data: {
          kind: "page",
          threadId,
          nodeId: null,
          revision: "1",
          hasMore: true,
          nextBefore: { ...cursor, beforeId: hidden3.id, beforePosition: hidden3.position },
          items: [hidden3],
        },
      })
      .mockResolvedValueOnce({
        ok: true,
        data: {
          kind: "page",
          threadId,
          nodeId: null,
          revision: "1",
          hasMore: false,
          nextBefore: null,
          items: [anchor, hidden2],
        },
      });
    const reader = new ScopedThreadReader(
      f.detail,
      { "thread.items.page": read } as unknown as import("@opensteer/protocol").HostApiClient,
      new TranscriptBodies(),
    );
    await expect(reader.loadDeferredWork(anchor.id)).resolves.toBe(true);
    expect(read).toHaveBeenCalledTimes(2);
    expect(read.mock.calls[0]?.[0]).toMatchObject({ view: "work", workAnchorId: anchor.id });
    expect(read.mock.calls[1]?.[0]).toMatchObject({
      view: "work",
      workAnchorId: anchor.id,
      before: { beforeId: hidden3.id, beforePosition: hidden3.position },
    });
    const state = f.detail.transcript.getSnapshot();
    expect(state.historyIds).toEqual([anchor.id, hidden2.id, hidden3.id, reply.id]);
    const hydratedAnchor = state.items.get(anchor.id);
    expect(hydratedAnchor?.kind === "tool" && hydratedAnchor.deferredWork).toBeUndefined();
    expect(state.expanded).toBe(true);
    reader.dispose();
  });
});

describe("deferred work asked for again while it is read", () => {
  const { messageId: _messageId, ...base } = item;
  const step = (id: string, position: string, folded = false): TranscriptItem => ({
    ...base,
    kind: "tool",
    id,
    position,
    toolCallId: id,
    step: { kind: "other", effect: "write" },
    view: { status: "done" },
    ...(folded ? { deferredWork: { itemCount: 1, startedAt: time, endedAt: time } } : {}),
  });
  /** Each stretch's first step, which stands for the whole stretch, and the step it folds away. */
  const stretches = ["1", "4", "7"].map((position) => ({
    anchor: step(`tool:${position}`, position, true),
    hidden: step(`tool:${position}:hidden`, String(Number(position) + 1)),
    note: { ...item, id: `note:${position}`, position: String(Number(position) + 2) },
  }));
  const [first, second, third] = stretches as [
    (typeof stretches)[number],
    (typeof stretches)[number],
    (typeof stretches)[number],
  ];

  /** A task with three folded stretches, and every read of them held until the test answers it. */
  function folded() {
    const f = fixture();
    f.syncShell();
    const cut = f.detailSnapshot(stretches.flatMap(({ anchor, note }) => [anchor, note]));
    f.stream.receive(cut);
    f.stream.receive({ ...f.address, type: "host.synchronized", throughSequence: "1" });
    const reads: {
      anchorId: string;
      signal: AbortSignal | undefined;
      answer(...items: TranscriptItem[]): void;
      fail(error: unknown): void;
    }[] = [];
    const readAgain = Promise.withResolvers<void>();
    const page = (
      input: { workAnchorId: string },
      options?: { signal?: AbortSignal },
    ): Promise<unknown> =>
      new Promise((resolve, reject) => {
        reads.push({
          anchorId: input.workAnchorId,
          signal: options?.signal,
          answer: (...items) =>
            resolve({
              ok: true,
              data: {
                kind: "page",
                threadId,
                nodeId: null,
                revision: "1",
                hasMore: false,
                nextBefore: null,
                items,
              },
            }),
          fail: reject,
        });
        if (reads.length === 2) readAgain.resolve();
      });
    const reader = new ScopedThreadReader(
      f.detail,
      { "thread.items.page": page } as unknown as import("@opensteer/protocol").HostApiClient,
      new TranscriptBodies(),
    );
    const holds = (id: string) => f.detail.transcript.getSnapshot().items.has(id);
    const change = (sequence: number, ...changes: object[]) =>
      expect(
        f.stream.receive({
          ...f.address,
          type: "host.changes",
          fromSequence: String(sequence - 1),
          throughSequence: String(sequence),
          changes: changes.map((value, ordinal) => ({
            entityKind: "item",
            sequence: String(sequence),
            ordinal,
            ...value,
          })),
        } as never),
      ).toBe(true);
    return { ...f, cut, reads, readAgain: readAgain.promise, reader, holds, change };
  }

  it("reads every stretch once and side by side, though each answer asks for the rest again", async () => {
    const { reads, reader, holds } = folded();
    const asked = stretches.map(({ anchor }) => reader.loadDeferredWork(anchor.id));
    expect(reads.map(({ anchorId }) => anchorId)).toEqual(stretches.map(({ anchor }) => anchor.id));
    const waiting = new Set(stretches.keys());
    // The second answers first: no stretch waits for another.
    for (const index of [1, 0, 2]) {
      const { anchor, hidden } = stretches[index]!;
      reads[index]!.answer(anchor, hidden);
      await expect(asked[index]).resolves.toBe(true);
      expect(holds(hidden.id)).toBe(true);
      waiting.delete(index);
      for (const rest of waiting) {
        expect(holds(stretches[rest]!.hidden.id)).toBe(false);
        asked.push(reader.loadDeferredWork(stretches[rest]!.anchor.id));
      }
      expect(reads).toHaveLength(3);
    }
    expect(await Promise.all(asked)).toEqual([true, true, true, true, true, true]);
    expect(reads).toHaveLength(3);
    reader.dispose();
  });

  it("reads anew for a cut that folds the stretch again just as its read has ended", async () => {
    const { reads, reader, holds, stream, cut } = folded();
    const request = vi.spyOn(FencedReads.prototype, "request");
    const old = reader.loadDeferredWork(first.anchor.id);
    const ended = request.mock.results[0]!.value as Promise<void>;
    request.mockRestore();
    reads[0]!.answer(first.anchor, first.hidden);
    await ended;
    expect(holds(first.hidden.id)).toBe(true);
    expect(stream.receive({ ...cut, throughSequence: "2" })).toBe(true);
    expect(holds(first.hidden.id)).toBe(false);
    const fresh = reader.loadDeferredWork(first.anchor.id);
    expect(reads).toHaveLength(2);
    // The old read's entry goes now, and must not take the new one with it.
    await expect(old).resolves.toBe(true);
    const joined = reader.loadDeferredWork(first.anchor.id);
    expect(reads).toHaveLength(2);
    reads[1]!.answer(first.anchor, first.hidden);
    await expect(Promise.all([fresh, joined])).resolves.toEqual([true, true]);
    expect(holds(first.hidden.id)).toBe(true);
    reader.dispose();
  });

  it("tells everyone who asked that it failed, and reads anew on a retry", async () => {
    const { reads, reader, holds } = folded();
    const asked = [first, first, second].map(({ anchor }) => reader.loadDeferredWork(anchor.id));
    expect(reads).toHaveLength(2);
    reads[0]!.fail(new TypeError("connection lost"));
    await expect(asked[0]).rejects.toThrow("connection lost");
    await expect(asked[1]).rejects.toThrow("connection lost");
    const retried = [first, second].map(({ anchor }) => reader.loadDeferredWork(anchor.id));
    expect(reads.map(({ anchorId }) => anchorId)).toEqual([
      first.anchor.id,
      second.anchor.id,
      first.anchor.id,
    ]);
    reads[1]!.answer(second.anchor, second.hidden);
    reads[2]!.answer(first.anchor, first.hidden);
    await expect(Promise.all([asked[2], ...retried])).resolves.toEqual([true, true, true]);
    expect(holds(first.hidden.id) && holds(second.hidden.id)).toBe(true);
    reader.dispose();
  });

  it("reads anew for a task left and opened again at once, and keeps the old read's page out", async () => {
    const { reads, reader, holds } = folded();
    const left = reader.loadDeferredWork(first.anchor.id);
    reader.park();
    const opened = reader.loadDeferredWork(first.anchor.id);
    await expect(left).resolves.toBe(false);
    expect(reads).toHaveLength(2);
    expect(reads[0]!.signal?.aborted).toBe(true);
    reads[0]!.answer(first.anchor, third.hidden);
    // The old read has ended by now, which must not make the new one forgotten.
    const again = reader.loadDeferredWork(first.anchor.id);
    expect(reads).toHaveLength(2);
    reads[1]!.answer(first.anchor, first.hidden);
    await expect(Promise.all([opened, again])).resolves.toEqual([true, true]);
    expect(holds(first.hidden.id)).toBe(true);
    expect(holds(third.hidden.id)).toBe(false);
    const ended = reader.loadDeferredWork(second.anchor.id);
    reader.dispose();
    await expect(ended).resolves.toBe(false);
    await expect(reader.loadDeferredWork(second.anchor.id)).resolves.toBe(false);
    expect(reads).toHaveLength(3);
  });

  it("reads a stretch again whose page a burst of changes made stale, for everyone who asked", async () => {
    const { reads, readAgain, reader, holds, change } = folded();
    const asked = [reader.loadDeferredWork(first.anchor.id)];
    // More changes than the store keeps for a read under way.
    for (let frame = 0; frame < 16; frame++)
      change(
        2 + frame,
        ...Array.from({ length: 128 }, (_, index) => {
          const id = `busy:${frame}:${index}`;
          const position = String(20 + frame * 128 + index);
          return {
            entityId: id,
            operation: "upsert",
            value: { ...item, id, messageId: createId("message"), position },
          };
        }),
      );
    asked.push(reader.loadDeferredWork(first.anchor.id));
    reads[0]!.answer(first.anchor, third.hidden);
    await readAgain;
    expect(holds(third.hidden.id)).toBe(false);
    asked.push(reader.loadDeferredWork(first.anchor.id));
    reads[1]!.answer(first.anchor, first.hidden);
    await expect(Promise.all(asked)).resolves.toEqual([true, true, true]);
    expect(reads).toHaveLength(2);
    expect(holds(first.hidden.id)).toBe(true);
    reader.dispose();
  });

  it("reads again after a repair and installs only the page of the new cut", async () => {
    const { reads, readAgain, reader, holds, stream, cut } = folded();
    const asked = [reader.loadDeferredWork(first.anchor.id)];
    expect(stream.receive({ ...cut, throughSequence: "2" })).toBe(true);
    asked.push(reader.loadDeferredWork(first.anchor.id));
    reads[0]!.answer(first.anchor, third.hidden);
    await readAgain;
    reads[1]!.answer(first.anchor, first.hidden);
    await expect(Promise.all(asked)).resolves.toEqual([true, true]);
    expect(holds(first.hidden.id)).toBe(true);
    expect(holds(third.hidden.id)).toBe(false);
    reader.dispose();
  });

  it("installs nothing for a stretch removed meanwhile, and leaves the others alone", async () => {
    const { reads, reader, holds, change } = folded();
    const removed = [first, first].map(({ anchor }) => reader.loadDeferredWork(anchor.id));
    const kept = reader.loadDeferredWork(second.anchor.id);
    change(2, { entityId: first.anchor.id, operation: "remove" });
    reads[0]!.answer(first.anchor, first.hidden);
    reads[1]!.answer(second.anchor, second.hidden);
    await expect(Promise.all([...removed, kept])).resolves.toEqual([false, false, true]);
    expect(holds(first.anchor.id) || holds(first.hidden.id)).toBe(false);
    await expect(reader.loadDeferredWork(first.anchor.id)).resolves.toBe(false);
    expect(reads).toHaveLength(2);
    reader.dispose();
  });

  it("keeps the words that arrive while it is read", async () => {
    const { reads, reader, detail, change } = folded();
    const asked = [reader.loadDeferredWork(first.anchor.id)];
    const words = { ...item, id: "words", messageId: createId("message"), position: "12" };
    const upsert = (sequence: number, preview: string) =>
      change(sequence, {
        entityId: words.id,
        operation: "upsert",
        value: { ...words, revision: String(sequence), view: { preview } },
      });
    upsert(2, "The next");
    asked.push(reader.loadDeferredWork(first.anchor.id));
    upsert(3, "The next answer");
    reads[0]!.answer(first.anchor, first.hidden);
    await expect(Promise.all(asked)).resolves.toEqual([true, true]);
    const { items, historyIds } = detail.transcript.getSnapshot();
    expect(items.get(words.id)?.view.preview).toBe("The next answer");
    expect(historyIds.slice(0, 2)).toEqual([first.anchor.id, first.hidden.id]);
    expect(historyIds.at(-1)).toBe(words.id);
    expect(reads).toHaveLength(1);
    reader.dispose();
  });
});

test("a conversation's Request reads under churn wait for quiet like every other read, and land once it comes", async () => {
  const f = fixture();
  f.syncShell();
  f.syncDetail();
  const requestId = createId("request");
  const reads: ((value: unknown) => void)[] = [];
  const list = vi.fn(() => new Promise((resolve) => reads.push(resolve)));
  const reader = new ScopedThreadReader(
    f.detail,
    { "thread.requests.list": list } as unknown as import("@opensteer/protocol").HostApiClient,
    new TranscriptBodies(),
  );
  const pend = (revision: number) =>
    f.stream.receive({
      ...f.address,
      type: "host.changes",
      fromSequence: String(revision - 1),
      throughSequence: String(revision),
      changes: [
        {
          entityKind: "request",
          entityId: requestId,
          ordinal: 0,
          sequence: String(revision),
          operation: "upsert",
          value: {
            id: requestId,
            revision: String(revision),
            status: "pending",
            kind: "person.question",
            title: "Question",
            threadId,
          },
        },
      ],
    } as never);
  const answer = () => {
    for (const resolve of reads.splice(0))
      resolve({
        ok: true,
        data: {
          threadId,
          requests: [],
          window: { byteCount: 0, hasMore: false, itemCount: 0, nextBefore: null },
        },
      });
  };
  vi.useFakeTimers();
  try {
    // The Request changes every 50 ms while each read is out: faster than a read answers.
    for (let revision = 2; revision < 22; revision++) {
      pend(revision);
      await vi.advanceTimersByTimeAsync(50);
      answer();
    }
    expect(list.mock.calls.length, "every change restarted the Request read").toBeLessThan(6);
    // Quiet again: it reads once more for the current Request.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(reads.length).toBe(1);
  } finally {
    reader.dispose();
  }
});

test("bounds explicitly loaded bodies", () => {
  const bodies = new TranscriptBodies();
  const big = {
    item,
    threadId,
    nodeId: null,
    body: { kind: "text" as const, text: "🦊".repeat(200_000) },
    truncated: false,
  };
  for (let index = 0; index < 10; index++) bodies.put(String(index), big);
  expect(bodies.get("0", "1")).toBeUndefined();
  expect(bodies.get("9", "1")).toBe(big);
});

test("carries a scoped task update into held rows and drops old task pages after a cursor reset", async () => {
  const mock = new MockHostClient({ latencyMs: 0 });
  const done = mock
    .getSnapshot()
    .threads.find(({ status, listed }) => listed && status === "idle")!;
  await mock.setTaskDone(done.id, true);
  const page = await mock.rpc["tasks.page"]({ done: true, limit: 50 });
  if (!page.ok) throw new Error("The Done task fixture is missing.");
  page.data.asOfSequence = SequenceSchema.parse("900");
  const row = page.data.tasks.find(({ thread }) => thread.id === done.id)!;
  row.thread.pendingRequests = 0;
  const late = Promise.withResolvers<Response>();
  let reads = 0;
  const fetch = vi.fn<typeof globalThis.fetch>(async (input) => {
    if (!new URL(String(input)).pathname.endsWith("/tasks.page"))
      return new Response(null, { status: 404 });
    if (reads++ === 0) return Response.json(page);
    return late.promise;
  });
  let socket: MockPersonalSocket;
  let address = { subscriptionId: "shell" as const, scope: shellScope, generation: 0 };
  let head = "900";
  let status: "running" | "idle" = "running";
  const client = new HttpHostClient({
    baseUrl: "http://scoped-host",
    fetch,
    capabilities: [],
    webSocketFactory: () =>
      (socket = new MockPersonalSocket((raw) => {
        const frame = JSON.parse(raw) as ScopedClientMessage;
        if (frame.type !== "client.attach" && frame.type !== "client.subscribe") return;
        if (frame.type === "client.subscribe" && frame.scope.kind !== "shell") return;
        address = { ...address, generation: frame.generation };
        cut();
        socket.deliver({ ...address, type: "host.synchronized", throughSequence: head });
      })),
  });
  const cut = () =>
    socket.deliver({
      ...address,
      type: "host.snapshot",
      throughSequence: head,
      snapshot: {
        deploymentId,
        viewerId,
        epoch,
        session,
        tasks: [{ ...task, status, revision: head }],
        attention: [],
        attentionHasMore: false,
        visits: [],
        counts,
        ...shellLists,
      },
    });
  try {
    await client.load();
    await client.loadDoneTasks();
    const doneRow = () =>
      Object.values(client.getSnapshot().doneTasks)
        .flatMap(({ entries }) => entries)
        .find(({ thread }) => thread.id === done.id)?.thread;
    expect(doneRow()?.status).toBe("idle");
    head = "901";
    socket!.deliver({
      ...address,
      type: "host.changes",
      fromSequence: "900",
      throughSequence: head,
      changes: [
        {
          entityKind: "task",
          entityId: done.id,
          ordinal: 0,
          sequence: head,
          operation: "upsert",
          value: {
            ...task,
            id: row.thread.id,
            title: row.thread.title,
            revision: head,
            status: "failed",
            inputQueuePaused: true,
            doneAt: row.thread.doneAt,
            pendingRequestCount: 1,
          },
        },
      ],
    });
    expect(doneRow()).toMatchObject({
      status: "failed",
      inputQueuePaused: true,
      pendingRequests: 0,
    });

    const request = client.loadDoneTasks();
    await vi.waitFor(() => expect(reads, "The old task page never started").toBe(2));
    head = "2";
    status = "idle";
    // The Host's history moved back: it repairs the shell inline with an older cut.
    cut();
    expect(client.getSnapshot().tasks?.entries[0]?.thread.status).toBe("idle");
    late.resolve(Response.json(page));
    await request;
    expect(doneRow()).toBeUndefined();
    expect(client.getSnapshot().connection).toBe("connected");
  } finally {
    late.resolve(Response.json(page));
    client.dispose();
    mock.dispose();
  }
});

test("refreshes a loaded Done window after a hidden shell replacement, once on replay", async () => {
  const mock = new MockHostClient({ latencyMs: 0 });
  const host = new MockPersonalHost(mock);
  let foreground = () => {};
  let background = () => {};
  const lifecycle: ClientLifecycle = {
    getSnapshot: () => ({ network: "online", visibility: "foreground" }),
    onForeground: (listener) => {
      foreground = listener;
      return () => {};
    },
    onBackground: (listener) => {
      background = listener;
      return () => {};
    },
    onNetworkChange: () => () => {},
  };
  let reads = 0;
  const client = new HttpHostClient({
    baseUrl: "http://scoped-host",
    capabilities: [],
    lifecycle,
    fetch: (input, init) => {
      if (new URL(String(input)).pathname.endsWith("/tasks.page")) reads++;
      return host.fetch(input, init);
    },
    webSocketFactory: host.connect,
  });
  try {
    await client.load();
    await client.loadDoneTasks();
    expect(reads).toBe(1);
    background();
    host.repairShell();
    expect(client.getSnapshot().connection).toBe("connected");
    expect(reads).toBe(1);

    foreground();
    await client.load();
    await vi.waitFor(() => expect(reads, "the Done window was never refreshed").toBe(2));

    background();
    foreground();
    await client.load();
    expect(reads).toBe(2);
  } finally {
    client.dispose();
    host.dispose();
  }
});

test("a foreground probe answered by frames rather than its pong still resumes the conversation", async () => {
  vi.useFakeTimers();
  const mock = new MockHostClient({ latencyMs: 0 });
  const host = new MockPersonalHost(mock);
  let foreground = () => {};
  let background = () => {};
  const lifecycle: ClientLifecycle = {
    getSnapshot: () => ({ network: "online", visibility: "foreground" }),
    onForeground: (listener) => {
      foreground = listener;
      return () => {};
    },
    onBackground: (listener) => {
      background = listener;
      return () => {};
    },
    onNetworkChange: () => () => {},
  };
  // A slow link: the pong to the foreground probe never comes back in time.
  let holdPong = false;
  const subscribes: string[] = [];
  const connect = () => {
    const socket = host.connect();
    const send = socket.send.bind(socket);
    socket.send = (data) => {
      const frame = JSON.parse(String(data)) as { type: string; subscriptionId?: string };
      if (holdPong && frame.type === "client.ping") return;
      if (frame.type === "client.subscribe" && frame.subscriptionId !== "shell")
        subscribes.push(frame.subscriptionId!);
      send(data);
    };
    return socket;
  };
  const client = new HttpHostClient({
    baseUrl: "http://scoped-host",
    capabilities: [],
    lifecycle,
    fetch: host.fetch,
    webSocketFactory: connect,
    // A client that watches its socket's liveness, as the apps do.
    realtimeLiveness: { idleMs: 60_000, deadlineMs: 10_000 },
  });
  try {
    await client.load();
    const task = mock.getSnapshot().threads.find(({ listed }) => listed)!;
    client.activateThread(task.id);
    await vi.advanceTimersByTimeAsync(0);
    expect(subscribes).toHaveLength(1);
    // In the background the conversation's subscription is let go.
    background();
    holdPong = true;
    foreground();
    await vi.advanceTimersByTimeAsync(100);
    // Work arrives over the socket while the pong is still out: the socket is alive.
    await mock.dispatch({
      type: "thread.sendMessage",
      threadId: task.id,
      content: [{ type: "text", text: "Arrives while the pong is slow" }],
      delivery: "queue",
      idempotencyKey: "probe-progress",
    });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(subscribes, "the conversation was never resumed").toHaveLength(2);
    expect(client.getSnapshot().connection).toBe("connected");
  } finally {
    client.dispose();
    host.dispose();
  }
});

/** Saves one synchronized shell and selected-thread cut, as a previous run of the app would. */
test("uses no timers or network reads when an attached personal client is idle", async () => {
  vi.useFakeTimers();
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockRejectedValue(new Error("Unexpected idle read"));
  let socket: MockPersonalSocket;
  const connect = () =>
    (socket = new MockPersonalSocket((raw) => {
      const message = JSON.parse(raw) as ScopedClientMessage;
      if (message.type !== "client.attach") return;
      const address = {
        subscriptionId: "shell" as const,
        scope: shellScope,
        generation: message.generation,
      };
      socket.deliver({
        ...address,
        type: "host.snapshot",
        throughSequence: "0",
        snapshot: {
          deploymentId,
          viewerId,
          epoch,
          session,
          tasks: [],
          attention: [],
          attentionHasMore: false,
          visits: [],
          counts,
          ...shellLists,
        },
      });
      socket.deliver({ ...address, type: "host.synchronized", throughSequence: "0" });
    }));
  const client = new HttpHostClient({
    baseUrl: "http://scoped-host",
    webSocketFactory: connect,
    fetch,
    capabilities: [],
  });
  try {
    await client.load();
    expect(client.getSnapshot().connection).toBe("connected");
    const frames = socket!.sent.length;
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(fetch).not.toHaveBeenCalled();
    expect(socket!.sent).toHaveLength(frames);
  } finally {
    client.dispose();
  }
});

test("keeps reading a catalog a screen still shows after a hand watch ends", async () => {
  const host = new MockPersonalHost();
  const environment = host.client.getSnapshot().environments[0]!;
  const account = createId("harnessInstance");
  const model = (modelId: string) => ({
    modelId,
    providerId: "openai",
    displayName: modelId,
    isDefault: false,
    options: [],
  });
  const reply = (revision: string, modelId: string, next: string | null) =>
    Response.json({
      ok: true,
      data: {
        revision,
        next,
        data: {
          kind: "harness-catalog",
          environments: [
            {
              ...environment,
              harnessCatalogs: [
                {
                  status: "ready",
                  driverKind: "codex",
                  harnessInstanceId: account,
                  continuationIdentity: {
                    driverKind: "codex",
                    continuationKey: "runner:v1:gloDaTsWIkNBQ7kNDmrhYJ4LgXV9NgDqGfcuVjZ08-Y",
                  },
                  models: [model(modelId)],
                },
              ],
            },
          ],
        },
      },
    });
  const secondPage = Promise.withResolvers<void>();
  let secondPageSignal: AbortSignal | null | undefined;
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    const { kind, cursor } = JSON.parse(url.searchParams.get("input") ?? "{}");
    if (url.pathname !== "/v1/rpc/resources.detail.get" || kind !== "harness-catalog")
      return host.fetch(input, init);
    if (!cursor) return reply(String(host.client.getSnapshot().revision), "first-model", "next");
    secondPageSignal ??= init?.signal;
    return secondPage.promise.then(() =>
      reply(String(host.client.getSnapshot().revision), "second-model", null),
    );
  };
  const client = new HttpHostClient({
    baseUrl: "http://scoped-host",
    fetch,
    webSocketFactory: host.connect,
    capabilities: [],
  });
  const release = client.watchPersonalResource("harness-catalog", () => {});
  const models = () =>
    client
      .getSnapshot()
      .environments.find(({ id }) => id === environment.id)
      ?.harnessCatalogs.find(({ harnessInstanceId }) => harnessInstanceId === account)
      ?.models.map(({ modelId }) => modelId);
  try {
    await client.load();
    await vi.waitFor(
      () => {
        expect(secondPageSignal).toBeDefined();
      },
      { timeout: 1000 },
    );
    // Half an inventory never paints: the first page waits for the rest.
    expect(models()).toBeUndefined();
    // The screen read `environments`, which keeps its catalog watched for this viewer.
    release();
    expect(secondPageSignal?.aborted).toBe(false);
    secondPage.resolve();
    await vi.waitFor(() => expect(models()).toEqual(["first-model", "second-model"]), {
      timeout: 1000,
    });
  } finally {
    client.dispose();
    host.dispose();
  }
});

test("retains stale tab inventory until replacement and keeps its independent layout", async () => {
  const tab = TabSchema.parse({
    tabId: "page",
    kind: "page",
    title: "Page",
    computer: { computerId: createId("runner"), name: "Mac" },
    groupId: null,
    state: "open",
    openedBy: "person",
    usedBy: [],
    createdAt: time,
    updatedAt: time,
    url: "https://example.test/",
    profile: null,
  });
  const tabsByPage = ["page", "next", "third", "fourth", "fifth"].map((tabId) =>
    TabSchema.parse({ ...tab, tabId }),
  );
  const layout = {
    revision: 1,
    items: tabsByPage.map(({ tabId }) => ({ kind: "tab" as const, tabId })),
  };
  let socket: MockPersonalSocket;
  let generation = 0;
  let pushed = false;
  const replacement = Promise.withResolvers<Response>();
  const fetch = vi.fn<typeof globalThis.fetch>(async (url) => {
    const { kind, cursor } = JSON.parse(new URL(String(url)).searchParams.get("input")!);
    if (pushed && kind === "tab") return replacement.promise;
    const page = Number(cursor ?? 0);
    const next = kind === "tab" && page + 1 < tabsByPage.length ? String(page + 1) : null;
    return Response.json({
      ok: true,
      data: {
        revision: "1",
        data: {
          kind,
          tabs: {
            tabs: kind === "tab" ? [tabsByPage[page]] : [],
            layout,
            complete: !next,
          },
        },
        next,
      },
    });
  });
  const client = new HttpHostClient({
    baseUrl: "http://scoped-host",
    fetch,
    capabilities: [],
    webSocketFactory: () =>
      (socket = new MockPersonalSocket((raw) => {
        const frame = JSON.parse(raw) as ScopedClientMessage;
        if (frame.type !== "client.attach") return;
        generation = frame.generation;
        const address = { generation, scope: shellScope, subscriptionId: "shell" as const };
        socket.deliver({
          ...address,
          type: "host.snapshot",
          throughSequence: "1",
          snapshot: {
            deploymentId,
            viewerId,
            epoch,
            session,
            tasks: [],
            attention: [],
            attentionHasMore: false,
            visits: [],
            counts,
            ...shellLists,
          },
        });
        socket.deliver({ ...address, type: "host.synchronized", throughSequence: "1" });
        socket.deliver({
          type: "host.resource",
          subscriptionId: "shell",
          generation,
          revisions: { tab: "1", "tab-layout": "1" },
        });
      })),
  });
  const releaseTab = client.watchPersonalResource("tab", () => {});
  const releaseLayout = client.watchPersonalResource("tab-layout", () => {});
  const tabs = client.getSnapshot().tabs;
  try {
    await client.load();
    await vi.waitFor(() => {
      expect([...tabs.rows.keys()]).toEqual(tabsByPage.map(({ tabId }) => tabId));
      expect(tabs.complete).toBe(true);
      expect(tabs.layout).toEqual(layout);
    });
    const held = tabs.get(tab.tabId);
    pushed = true;
    socket!.deliver({
      type: "host.resource",
      subscriptionId: "shell",
      generation,
      revisions: { tab: "2" },
    });
    expect(tabs.get(tab.tabId)).toBe(held);
    expect(tabs.complete).toBe(false);
    expect(tabs.layout).toEqual(layout);

    replacement.resolve(
      Response.json({
        ok: true,
        data: {
          revision: "2",
          data: { kind: "tab", tabs: { tabs: [], layout, complete: true } },
          next: null,
        },
      }),
    );
    await vi.waitFor(() => {
      expect(tabs.get(tab.tabId)).toBeUndefined();
      expect(tabs.complete).toBe(true);
      expect(tabs.layout).toEqual(layout);
    });
  } finally {
    releaseTab();
    releaseLayout();
    client.dispose();
  }
});

test.each(["message", "reasoning"] as const)(
  "keeps provisional %s in its original slot and lets the durable text win",
  async (kind) => {
    const f = fixture();
    f.syncShell();
    f.stream.receive(f.detailSnapshot([]));
    f.stream.receive({ ...f.address, type: "host.synchronized", throughSequence: "1" });
    const attemptId = createId("runAttempt");
    const { messageId: _messageId, ...base } = item;
    const face =
      kind === "message"
        ? { ...item, attemptId, view: {} }
        : {
            ...base,
            kind,
            id: "thought",
            attemptId,
            blockId: "thought",
            bindingGeneration: 1,
            view: {},
          };
    const final = { ...face, revision: "3", view: { preview: "The authoritative text." } };
    const tool = {
      ...base,
      kind: "tool" as const,
      id: "search",
      toolCallId: "search",
      step: { kind: "other", effect: "write" } as const,
      position: "2",
      revision: "2",
      view: { status: "done" },
    };
    type Rpc = import("@opensteer/protocol").HostApiClient;
    const rpc = {
      "thread.inputQueue.get": async () => ({
        ok: true,
        data: { threadId, revision: "1", paused: false, steerRunId: null, items: [] },
      }),
      "thread.items.page": async () => ({
        ok: true,
        data: {
          kind: "page",
          threadId,
          nodeId: null,
          revision: "3",
          items: [final, tool],
          nextBefore: null,
          hasMore: false,
        },
      }),
    } as unknown as Rpc;
    const reader = new ScopedThreadReader(f.detail, rpc, new TranscriptBodies());
    const address = {
      ...f.address,
      type: "host.live" as const,
      handle: 1,
      liveBootId: crypto.randomUUID(),
      runId,
      attemptId,
      bindingGeneration: 1,
      streamId: "draft",
      itemId: face.id,
      afterSequence: "1",
    };
    const upsert = (value: TranscriptItem, fromSequence: string) =>
      f.stream.receive({
        ...f.address,
        type: "host.changes",
        fromSequence,
        throughSequence: value.revision,
        changes: [
          {
            operation: "upsert",
            entityKind: "item",
            entityId: value.id,
            sequence: value.revision,
            ordinal: 0,
            value,
          },
        ],
      });
    try {
      if (kind === "reasoning") {
        f.stream.receive({
          ...address,
          item: face,
          update: { operation: "append", totalLength: 0, offset: 0, text: "" },
        });
        expect(reader.getSnapshot().entries).toEqual([]);
      }
      expect(
        f.stream.receive({
          ...address,
          ...(kind === "message" ? { item: face } : {}),
          update: { operation: "append", totalLength: 2, offset: 0, text: "🦊" },
        }),
      ).toBe(true);
      upsert(tool, "1");
      const draft = reader.getSnapshot().entries;
      expect(draft.map(({ id }) => id)).toEqual([face.id, tool.id]);
      expect(draft[0]).toMatchObject(
        kind === "message" ? { streaming: true } : { state: "streaming" },
      );
      f.stream.receive({
        ...address,
        update: { operation: "append", totalLength: 3, offset: 2, text: "!" },
      });
      expect(f.detail.text.get(face.id)?.text).toBe("🦊!");
      expect(reader.getSnapshot().entries).toBe(draft);
      if (kind === "message") upsert(final, "2");
      else await reader.loadEarlier();
      const settled = reader.getSnapshot().entries;
      expect(settled.map(({ id }) => id)).toEqual([face.id, tool.id]);
      expect(settled[0]).toMatchObject(
        kind === "message"
          ? { body: "The authoritative text." }
          : { state: "done", text: "The authoritative text." },
      );
      expect(settled[0]).not.toHaveProperty("streaming", true);
      expect(settled[1]).toBe(draft[1]);
      f.stream.receive({ ...address, afterSequence: "2", update: { operation: "close" } });
      f.stream.receive({
        ...address,
        update: {
          operation: "replace",
          text: "stale",
          offset: 0,
          totalLength: 5,
          incomplete: false,
        },
      });
      expect(f.detail.text.get(face.id)).toBeUndefined();
    } finally {
      reader.dispose();
    }
  },
);

test("keeps the latest publication and distinct place markers across overlapping pages", () => {
  const f = fixture();
  const { messageId: _messageId, ...base } = item;
  const pluginId = "app_11111111-1111-4111-8111-111111111111";
  const publication = {
    ...base,
    kind: "plugin" as const,
    id: `plugin:${pluginId}`,
    pluginId,
    position: "4",
    view: { title: "Budget 3" },
  };
  const middle = {
    ...base,
    kind: "place" as const,
    id: "place:middle",
    position: "2",
    place: {
      tabId: TabSchema.shape.tabId.parse("page"),
      title: "Between publications",
      site: null,
    },
  };
  const revisited = { ...middle, id: "place:revisited", position: "3" };
  f.syncShell();
  f.stream.receive(f.detailSnapshot([revisited, publication]));
  f.stream.receive({ ...f.address, type: "host.synchronized", throughSequence: "1" });
  const page = {
    kind: "page" as const,
    threadId,
    nodeId: null,
    items: [
      { ...publication, revision: "0", position: "1", view: { title: "Budget 1" } },
      middle,
      revisited,
    ],
    revision: "1",
    hasMore: false,
    nextBefore: null,
  };
  const { generation } = f.detail.transcript.getSnapshot();
  const from = f.detail.transcript.getSnapshot().snapshot!.nextBefore!;
  expect(f.detail.transcript.installPage(page, generation, { mode: "earlier", from })).toBe(
    "installed",
  );
  // The same page again continues an edge the window no longer has: it answers nothing.
  expect(f.detail.transcript.installPage(page, generation, { mode: "earlier", from })).toBe(
    "moved",
  );
  const state = f.detail.transcript.getSnapshot();
  expect(state.ids).toEqual([middle.id, revisited.id, publication.id]);
  expect(state.items.get(publication.id)).toEqual(publication);
  expect(state.items.get(revisited.id)).toEqual(revisited);
});

test("leaves out an item with raw tool text in its feed preview while keeping the stable tool identity", () => {
  const f = fixture();
  f.syncShell();
  const tool = {
    ...item,
    id: "tool:1",
    kind: "tool" as const,
    toolCallId: "1",
    step: { kind: "other", effect: "write" } as const,
    view: { status: "done", preview: "synthetic-private-marker" },
  };
  const { messageId: _messageId, ...toolOnly } = tool;
  // An item this app cannot read is left out, so the text never reaches the store.
  expect(f.stream.receive(f.detailSnapshot([toolOnly]))).toBe(true);
  expect(f.detail.transcript.getSnapshot().items.size).toBe(0);
  const safe = { ...toolOnly, view: { status: "done" } };
  expect(f.stream.receive(f.detailSnapshot([safe]))).toBe(true);
  expect(f.detail.transcript.getSnapshot().items.get(safe.id)).toEqual(safe);
});

test("keeps the eight most recently shown inactive tasks whole while they fit the text budget", () => {
  const f = fixture();
  f.syncShell();
  f.syncDetail();
  const scopes = Array.from({ length: 12 }, () => ({
    kind: "thread" as const,
    threadId: createId("thread"),
  }));
  // Each window is far past the old 2 MiB budget for every inactive task together.
  const text = "x".repeat(16 * 1024);
  const details = scopes.map((scope) => {
    const release = f.stream.observe(scope);
    const address = f.sent.at(-1) as Extract<ScopedClientMessage, { type: "client.subscribe" }>;
    const snapshot = f.detailSnapshot(
      Array.from({ length: 50 }, (_, index) => ({
        ...item,
        id: String(index),
        position: String(index + 1),
        text,
      })),
    ).snapshot;
    const at = { subscriptionId: address.subscriptionId, generation: address.generation, scope };
    expect(
      f.stream.receive({
        ...at,
        type: "host.snapshot",
        throughSequence: "1",
        snapshot: {
          ...snapshot,
          thread: detailThread({ ...task, id: scope.threadId }),
          nextBefore: null,
        },
      }),
    ).toBe(true);
    f.stream.receive({ ...at, type: "host.synchronized", throughSequence: "1" });
    const store = f.stream.detail(scope);
    expect(store.transcript.getSnapshot().items.size).toBe(50);
    release();
    return store;
  });
  const kept = details.map((detail, index) => f.stream.peekDetail(scopes[index]!) === detail);
  expect(kept).toEqual([...Array<boolean>(4).fill(false), ...Array<boolean>(8).fill(true)]);
  for (const detail of details.slice(4))
    expect(detail.transcript.getSnapshot().items.size).toBe(50);
  expect(f.detail.transcript.getSnapshot().items.get(item.id)?.id).toBe(item.id);
});

test("tells its owner whenever it lets an inactive task go", () => {
  const released = vi.fn();
  const stream = new ScopedPersonalStream(undefined, undefined, undefined, released);
  const sent: ScopedClientMessage[] = [];
  stream.attach((frame) => sent.push(frame));
  const scopes = Array.from({ length: 3 }, () => ({
    kind: "thread" as const,
    threadId: createId("thread"),
  }));
  // Observed and released without a cut: an empty inactive scope is let go at once.
  for (const scope of scopes) stream.observe(scope)();
  expect(released).toHaveBeenCalledTimes(3);
  for (const scope of scopes) expect(stream.peekDetail(scope)).toBeUndefined();
});

test("past the text budget keeps only the two most recently shown inactive tasks", () => {
  const f = fixture();
  f.syncShell();
  f.syncDetail();
  const scopes = Array.from({ length: 4 }, () => ({
    kind: "thread" as const,
    threadId: createId("thread"),
  }));
  // Each window holds about 6M characters of inline text: two together pass 12M, three 18M.
  const text = "x".repeat(120 * 1024);
  const details = scopes.map((scope) => {
    const release = f.stream.observe(scope);
    const address = f.sent.at(-1) as Extract<ScopedClientMessage, { type: "client.subscribe" }>;
    const at = { subscriptionId: address.subscriptionId, generation: address.generation, scope };
    const snapshot = f.detailSnapshot(
      Array.from({ length: 50 }, (_, index) => ({
        ...item,
        id: String(index),
        position: String(index + 1),
        text,
      })),
    ).snapshot;
    expect(
      f.stream.receive({
        ...at,
        type: "host.snapshot",
        throughSequence: "1",
        snapshot: {
          ...snapshot,
          thread: detailThread({ ...task, id: scope.threadId }),
          nextBefore: null,
        },
      }),
    ).toBe(true);
    f.stream.receive({ ...at, type: "host.synchronized", throughSequence: "1" });
    const store = f.stream.detail(scope);
    release();
    return store;
  });
  expect(details.map((detail, index) => f.stream.peekDetail(scopes[index]!) === detail)).toEqual([
    false,
    false,
    true,
    true,
  ]);
});

test("a catch-up left before it is synchronized is dropped: the kept rows are the last ones shown", () => {
  const f = fixture();
  f.syncShell();
  f.syncDetail();
  f.stream.select(undefined);
  f.stream.select(threadScope);
  const next = f.sent.findLast((frame) => frame.type === "client.subscribe") as Extract<
    ScopedClientMessage,
    { type: "client.subscribe" }
  >;
  const at = {
    subscriptionId: next.subscriptionId,
    generation: next.generation,
    scope: next.scope,
  };
  const shown = f.detail.transcript.getSnapshot();
  const notices = vi.fn();
  f.detail.transcript.subscribe(notices);
  f.stream.receive({
    ...at,
    type: "host.changes",
    fromSequence: "1",
    throughSequence: "2",
    changes: [
      {
        entityKind: "item",
        entityId: "partial",
        ordinal: 0,
        sequence: "2",
        operation: "upsert",
        value: { ...item, id: "partial", revision: "2", position: "2" },
      },
    ],
  });
  // Left again before the Host says it is caught up.
  f.stream.select(undefined);
  const kept = f.detail.transcript.getSnapshot();
  expect(kept.items.has("partial")).toBe(false);
  expect(kept.items).toBe(shown.items);
  expect(kept.through).toBe("1");
  expect(notices).toHaveBeenCalledTimes(1);
  // The next visit resumes from what was shown, so the Host replays the commit whole.
  f.stream.select(threadScope);
  const again = f.sent.findLast((frame) => frame.type === "client.subscribe") as Extract<
    ScopedClientMessage,
    { type: "client.subscribe" }
  >;
  expect(again.cursor?.afterSequence).toBe("1");
});

test("a long catch-up copies the transcript once and preserves every snapshot read along the way", () => {
  const f = fixture(createPersonalStreamCache(memoryCheckpointStorage()));
  f.syncShell();
  f.syncDetail();
  f.stream.select(undefined);
  f.stream.select(threadScope);
  const { subscriptionId, generation, scope } = f.sent.at(-1) as Subscribe;
  const store = f.detail.transcript;
  const shown = store.getSnapshot();
  const replay = (index: number) => {
    const id = `row-${index}`;
    const revision = String(index + 1);
    return f.stream.receive({
      type: "host.changes",
      subscriptionId,
      generation,
      scope,
      fromSequence: String(index),
      throughSequence: revision,
      changes: [
        {
          operation: "upsert",
          entityKind: "item",
          entityId: id,
          sequence: revision,
          ordinal: 0,
          value: { ...item, id, revision, position: revision },
        },
      ],
    });
  };
  // Count full walks of the retained rows, independently of the speed of the test machine.
  let walks = 0;
  const iterate = Map.prototype[Symbol.iterator];
  const watch = vi.spyOn(Map.prototype, Symbol.iterator).mockImplementation(function (
    this: Map<unknown, unknown>,
  ) {
    if (this.has(item.id)) walks++;
    return iterate.call(this);
  });
  try {
    for (let index = 1; index <= 100; index++) replay(index);
  } finally {
    watch.mockRestore();
  }
  const during = store.getSnapshot();
  expect(during.items.size).toBe(101);
  expect(walks).toBeLessThanOrEqual(1);
  replay(101);
  replay(102);
  expect(store.getSnapshot().items.size).toBe(103);
  expect(during.items.size).toBe(101);
  expect(during.ids.at(-1)).toBe("row-100");
  expect(during.historyIds).toEqual(during.ids);
  f.stream.select(undefined);
  expect(store.getSnapshot().items).toBe(shown.items);
  expect([...shown.items.keys()]).toEqual([item.id]);
  expect(shown.ids).toEqual([item.id]);
  expect(shown.historyIds).toEqual([item.id]);
  f.stream.clear(false);
});

test("publishes a resubscription's catch-up once, whole, when it is synchronized", () => {
  const f = fixture();
  f.syncShell();
  f.syncDetail();
  // Leave the task and come back: it resumes from its cursor with its rows still drawn.
  f.stream.select(undefined);
  f.stream.select(threadScope);
  const next = f.sent.findLast((frame) => frame.type === "client.subscribe") as Extract<
    ScopedClientMessage,
    { type: "client.subscribe" }
  >;
  expect(next.cursor?.afterSequence).toBe("1");
  const at = {
    subscriptionId: next.subscriptionId,
    generation: next.generation,
    scope: next.scope,
  };
  expect(f.detail.transcript.getSnapshot()).toMatchObject({ synchronized: false });
  expect(f.detail.transcript.getSnapshot().items.has(item.id)).toBe(true);
  const notices = vi.fn();
  f.detail.transcript.subscribe(notices);
  const commits = 100;
  for (let index = 1; index <= commits; index++) {
    const id = `replayed-${index}`;
    expect(
      f.stream.receive({
        ...at,
        type: "host.changes",
        fromSequence: String(index),
        throughSequence: String(index + 1),
        changes: [
          {
            entityKind: "item",
            entityId: id,
            ordinal: 0,
            sequence: String(index + 1),
            operation: "upsert",
            value: { ...item, id, revision: String(index + 1), position: String(index + 1) },
          },
        ],
      }),
    ).toBe(true);
  }
  // Each commit is applied and acknowledged, but nothing renders a half-caught-up task.
  expect(notices).not.toHaveBeenCalled();
  expect(f.detail.transcript.getSnapshot().items.size).toBe(commits + 1);
  expect(f.sent.filter((frame) => frame.type === "client.ack").at(-1)).toMatchObject({
    throughSequence: String(commits + 1),
  });
  f.stream.receive({ ...at, type: "host.synchronized", throughSequence: String(commits + 1) });
  expect(notices).toHaveBeenCalledTimes(1);
  expect(f.detail.transcript.getSnapshot()).toMatchObject({
    synchronized: true,
    through: String(commits + 1),
  });
  // Once synchronized, each change is published as it lands.
  f.stream.receive({
    ...at,
    type: "host.changes",
    fromSequence: String(commits + 1),
    throughSequence: String(commits + 2),
    changes: [
      {
        entityKind: "item",
        entityId: item.id,
        ordinal: 0,
        sequence: String(commits + 2),
        operation: "remove",
      },
    ],
  });
  expect(notices).toHaveBeenCalledTimes(2);
});

test("publishes a subscription's first snapshot with its synchronization, not before", () => {
  const f = fixture();
  f.syncShell();
  const notices = vi.fn();
  f.detail.transcript.subscribe(notices);
  f.stream.receive(f.detailSnapshot());
  expect(notices).not.toHaveBeenCalled();
  f.stream.receive({ ...f.address, type: "host.synchronized", throughSequence: "1" });
  expect(notices).toHaveBeenCalledTimes(1);
  expect(f.detail.transcript.getSnapshot().items.get(item.id)?.id).toBe(item.id);
});

test("keeps the waiting-message tray from queue values and reads only entries the cut left out", async () => {
  const f = fixture();
  f.syncShell();
  const waiting = (id: string, preview: string) => ({
    message: {
      id: id as import("@opensteer/core").MessageId,
      revision: 0,
      author: { kind: "human" as const, principalId: viewerId, displayName: "Owner" },
      createdAt: time,
      preview,
      truncated: false,
    },
    input: {
      messageId: id as import("@opensteer/core").MessageId,
      state: "pending" as const,
      queueRank: "1",
    },
    ask: null,
    canEdit: true,
    canCancel: true,
    canMove: true,
    canSteer: false,
    lease: null,
  });
  const a = createId("message");
  const b = createId("message");
  const c = createId("message");
  const queue = (revision: string, inputs: string[]) => ({
    revision,
    runs: [],
    paused: false,
    steerRunId: null,
    inputs: inputs as import("@opensteer/core").MessageId[],
  });
  const snapshot = f.detailSnapshot();
  f.stream.receive({
    ...snapshot,
    snapshot: { ...snapshot.snapshot, queue: queue("1", [a, b]), inputQueue: [waiting(a, "A")] },
  });
  f.stream.receive({ ...f.address, type: "host.synchronized", throughSequence: "1" });
  const read = vi.fn(async () => ({
    ok: true as const,
    data: {
      threadId,
      revision: "1",
      paused: false,
      steerRunId: null,
      items: [waiting(a, "stale A"), waiting(b, "B")],
    },
  }));
  const reader = new ScopedThreadReader(
    f.detail,
    { "thread.inputQueue.get": read } as unknown as import("@opensteer/protocol").HostApiClient,
    new TranscriptBodies(),
  );
  try {
    // The cut had room for A only; one read fills B and never overrides the pushed A.
    await vi.waitFor(() =>
      expect(reader.getSnapshot().inputQueue?.items.map(({ message }) => message.preview)).toEqual([
        "A",
        "B",
      ]),
    );
    const trays: (readonly string[] | null)[] = [];
    reader.subscribe(() =>
      trays.push(
        reader.getSnapshot().inputQueue?.items.map(({ message }) => message.preview) ?? null,
      ),
    );
    f.stream.receive({
      ...f.address,
      type: "host.changes",
      fromSequence: "1",
      throughSequence: "2",
      changes: [
        {
          entityKind: "queue-entry",
          entityId: c,
          operation: "upsert",
          sequence: "2",
          ordinal: 0,
          value: waiting(c, "C"),
        },
        {
          entityKind: "run-queue",
          entityId: threadId,
          operation: "upsert",
          sequence: "2",
          ordinal: 1,
          value: queue("2", [c, a]),
        },
        { entityKind: "queue-entry", entityId: b, operation: "remove", sequence: "2", ordinal: 2 },
      ],
    });
    expect(trays).toEqual([["C", "A"]]);
    expect(read).toHaveBeenCalledTimes(1);
  } finally {
    reader.dispose();
  }
});

test("does not install a history page that contains another node's item", async () => {
  const f = fixture();
  f.syncShell();
  f.syncDetail();
  const wrong = { ...item, nodeId, revision: "2", view: { preview: "Wrong scope" } };
  const read = vi.fn().mockResolvedValue({
    ok: true,
    data: {
      kind: "page",
      threadId,
      nodeId: null,
      items: [wrong],
      revision: "2",
      nextBefore: null,
      hasMore: false,
    },
  });
  const reader = new ScopedThreadReader(
    f.detail,
    { "thread.items.page": read } as unknown as import("@opensteer/protocol").HostApiClient,
    new TranscriptBodies(),
    false,
  );
  try {
    await expect(reader.loadEarlier()).rejects.toThrow("scope");
    expect(f.detail.transcript.getSnapshot().items.get(item.id)?.view.preview).toBe("A");
  } finally {
    reader.dispose();
  }
});

test("pages a node across a missed window and ignores a released holder's earlier read", async () => {
  const f = fixture();
  f.syncShell();
  f.syncDetail();
  const scope = { kind: "node", threadId, nodeId } as const;
  const release = f.stream.observe(scope);
  const subscription = f.sent.at(-1);
  if (subscription?.type !== "client.subscribe" || subscription.scope.kind !== "node")
    throw new Error("Missing node subscription");
  const address = {
    scope,
    subscriptionId: subscription.subscriptionId,
    generation: subscription.generation,
  };
  const { messageId: _messageId, ...base } = item;
  const lines = Array.from({ length: 107 }, (_, index) => ({
    ...base,
    kind: "node-message" as const,
    id: `line:${index + 1}`,
    position: String(index + 1),
    nodeId,
    ...(index === 6 ? { isTurnStart: true } : {}),
    view: { preview: `Message ${index + 1}` },
  }));
  const boundary = (row: (typeof lines)[number]) => ({
    ...cursor,
    nodeId,
    beforeId: row.id,
    beforePosition: row.position,
  });
  f.stream.receive({
    ...f.detailSnapshot([lines.at(-1)!]),
    ...address,
    snapshot: {
      ...f.detailSnapshot([lines.at(-1)!]).snapshot,
      nextBefore: boundary(lines.at(-1)!),
    },
  });
  f.stream.receive({ ...address, type: "host.synchronized", throughSequence: "1" });
  type Rpc = import("@opensteer/protocol").HostApiClient;
  const held = Promise.withResolvers<Awaited<ReturnType<Rpc["node.items.page"]>>>();
  const page = (from: number, end: number): Awaited<ReturnType<Rpc["node.items.page"]>> => ({
    ok: true,
    data: {
      kind: "page",
      threadId,
      nodeId,
      revision: "1",
      items: lines.slice(from, end),
      hasMore: from !== 0,
      nextBefore: from === 0 ? null : boundary(lines[from]!),
    },
  });
  const read = vi
    .fn<Rpc["node.items.page"]>()
    .mockReturnValueOnce(held.promise)
    .mockResolvedValueOnce(page(6, 106))
    .mockResolvedValueOnce(page(0, 6));
  const detail = f.stream.detail(scope);
  const rpc = { "node.items.page": read } as unknown as Rpc;
  const previous = new ScopedThreadReader(detail, rpc, new TranscriptBodies(), false);
  const current = new ScopedThreadReader(detail, rpc, new TranscriptBodies(), false);
  try {
    const pending = previous.loadEarlier();
    previous.dispose();
    held.resolve(page(6, 106));
    await pending;
    expect(detail.transcript.getSnapshot().ids).toEqual([lines.at(-1)!.id]);
    await current.loadEarlier();
    expect(detail.transcript.getSnapshot().snapshot?.nextBefore).toEqual(boundary(lines[6]!));
    await current.loadEarlier();
    const state = detail.transcript.getSnapshot();
    expect(state.snapshot?.nextBefore).toBeNull();
    expect(state.ids.map((id) => nodeTranscriptCard(state.items.get(id)!))).toEqual(
      lines.map((row) => expect.objectContaining({ id: row.id, text: row.view.preview })),
    );
    expect(read.mock.calls.map(([request]) => request.nodeId)).toEqual([nodeId, nodeId, nodeId]);
  } finally {
    previous.dispose();
    current.dispose();
    release();
  }
});

test("rejects a valid changes object padded past its encoded frame cap", () => {
  const stream = new ScopedPersonalStream();
  const frame = JSON.stringify({
    type: "host.changes",
    scope: threadScope,
    subscriptionId: "detail:0",
    generation: 1,
    fromSequence: "1",
    throughSequence: "2",
    changes: [],
  });
  const padded = frame.padEnd(personalChangesFrameMaxBytes + 1);
  expect(stream.receive(JSON.parse(frame), frame.length)).toBe(true);
  expect(stream.receive(JSON.parse(frame), personalChangesFrameMaxBytes)).toBe(true);
  expect(() => stream.receive(JSON.parse(padded), padded.length)).toThrow(/encoded limit/);
});

type Subscribe = Extract<ScopedClientMessage, { type: "client.subscribe" }>;
type DetailAddress = Pick<Subscribe, "scope" | "subscriptionId" | "generation">;

/** A Host that answers attach and subscribe with a cut, and lets a test push commits. */
function scriptedHost(
  options: {
    readonly session?: () => typeof session;
    readonly tasks?: readonly object[];
    readonly items?: TranscriptItem[];
    readonly lists?: Readonly<Record<string, unknown>>;
  } = {},
) {
  let tasks = (options.tasks ?? [task]) as (typeof task)[];
  let lists = options.lists;
  const items = options.items ?? [item];
  const sent: ScopedClientMessage[] = [];
  let socket!: MockPersonalSocket;
  let head = 1;
  let shell = { subscriptionId: "shell" as const, scope: shellScope, generation: 0 };
  const details = new Map<string, DetailAddress>();
  const delivered = new Map<string, string>();
  const shellCut = (synchronized = true) => {
    const viewer = options.session?.() ?? session;
    delivered.set("shell", String(head));
    socket.deliver({
      ...shell,
      type: "host.snapshot",
      throughSequence: String(head),
      snapshot: {
        deploymentId,
        viewerId: viewer.user.id,
        epoch,
        session: viewer,
        tasks,
        attention: [],
        attentionHasMore: false,
        visits: [],
        counts,
        ...shellLists,
        ...(lists as typeof shellLists | undefined),
      },
    });
    if (synchronized)
      socket.deliver({ ...shell, type: "host.synchronized", throughSequence: String(head) });
  };
  const detailCut = ({ scope, subscriptionId, generation }: DetailAddress) => {
    if (scope.kind !== "thread" || subscriptionId === "shell") return;
    const address = { scope, subscriptionId, generation };
    details.set(scope.threadId, address);
    delivered.set(scope.threadId, String(head));
    socket.deliver({
      ...address,
      type: "host.snapshot",
      throughSequence: String(head),
      snapshot: {
        thread: detailThread(
          tasks.find(({ id }) => id === scope.threadId) ?? { ...task, id: scope.threadId },
        ),
        items,
        activeItems: [],
        pendingRequests: [],
        nextBefore: null,
        queue: { revision: "1", runs: [], paused: false, steerRunId: null, inputs: [] },
        inputQueue: [],
      },
    });
    socket.deliver({ ...address, type: "host.synchronized", throughSequence: String(head) });
  };
  const connect = () =>
    (socket = new MockPersonalSocket((raw) => {
      const frame = JSON.parse(raw) as ScopedClientMessage;
      sent.push(frame);
      if (frame.type === "client.attach") {
        shell = { ...shell, generation: frame.generation };
        queueMicrotask(() => {
          shellCut();
          if (frame.selected) detailCut(frame.selected);
        });
      }
      if (frame.type === "client.subscribe")
        queueMicrotask(() => {
          if (frame.subscriptionId === "shell") {
            shell = { ...shell, generation: frame.generation };
            shellCut();
          } else detailCut(frame);
        });
    }));
  return {
    connect,
    sent,
    socket: () => socket,
    head: () => String(head),
    details,
    /** The Host could not replay the shell: an inline snapshot of these rows, on the same generation. */
    repairShell(next: readonly object[], nextLists?: Readonly<Record<string, unknown>>) {
      tasks = next as (typeof task)[];
      lists = nextLists ?? lists;
      head++;
      shellCut(false);
    },
    /** Delivers one commit to the shell and/or a detail scope. */
    commit(
      shellChanges: readonly unknown[],
      detail?: { threadId: string; changes: readonly unknown[] },
    ) {
      head++;
      const through = String(head);
      const rows = (changes: readonly unknown[]) =>
        changes.map((change, ordinal) => ({
          ...(change as object),
          sequence: through,
          ordinal,
        }));
      // Each subscription's feed chains from the last commit it was sent.
      if (shellChanges.length) {
        socket.deliver({
          ...shell,
          type: "host.changes",
          fromSequence: delivered.get("shell") ?? "1",
          throughSequence: through,
          changes: rows(shellChanges),
        } as never);
        delivered.set("shell", through);
      }
      const address = detail && details.get(detail.threadId);
      if (address) {
        socket.deliver({
          ...address,
          type: "host.changes",
          fromSequence: delivered.get(detail.threadId) ?? "1",
          throughSequence: through,
          changes: rows(detail.changes),
        } as never);
        delivered.set(detail.threadId, through);
      }
      return through;
    },
    live(threadId: string, itemId: string, text: string, offset = 0) {
      const address = details.get(threadId)!;
      socket.deliver({
        ...address,
        type: "host.live",
        handle: 1,
        liveBootId: "00000000-0000-4000-8000-000000000001",
        runId,
        attemptId: createId("runAttempt"),
        bindingGeneration: 1,
        streamId: "reply",
        itemId,
        afterSequence: String(head),
        update: { operation: "append", text, offset, totalLength: offset + text.length },
      } as never);
    },
  };
}

function scriptedClient(host: ReturnType<typeof scriptedHost>, fetch?: typeof globalThis.fetch) {
  return new HttpHostClient({
    baseUrl: "http://scoped-host",
    webSocketFactory: host.connect,
    capabilities: [],
    fetch:
      fetch ??
      (async () =>
        Response.json({
          ok: false,
          error: { code: "not_found", message: "Unavailable", retryable: false },
        })),
  });
}

test("a Home opened during setup refreshes task and voice availability once settings arrive", async () => {
  let opened = false;
  const host = scriptedHost({
    session: () => ({
      ...session,
      can: { ...session.can, createTasks: opened, useVoice: opened },
    }),
  });
  const seed = new MockHostClient({ latencyMs: 0 }).getSnapshot();
  const client = scriptedClient(host, async (input) => {
    if (!new URL(String(input)).pathname.endsWith("/resources.detail.get"))
      return new Response(null, { status: 404 });
    return Response.json({
      ok: true,
      data: {
        revision: "1",
        data: {
          kind: "settings",
          settings: seed.personalSettings,
          quietTaskDays: seed.quietTaskDays,
          executionPreferences: seed.executionPreferences,
        },
        next: null,
      },
    });
  });
  try {
    await client.load();
    await vi.waitFor(() => expect(client.getSnapshot().can?.createTasks).toBe(false));
    opened = true;
    await client.refresh({ resources: ["settings"] });
    expect(client.getSnapshot().personalSettings).not.toBeNull();
    await vi.waitFor(() => expect(client.getSnapshot().can).toEqual(session.can));
    await client.refresh({ resources: ["settings"] });
    expect(host.sent.filter((frame) => frame.type === "client.subscribe")).toHaveLength(1);
  } finally {
    client.dispose();
  }
});

test("a shell repair with the same capabilities keeps them, and a changed one replaces them", async () => {
  let can = { ...session.can };
  const host = scriptedHost({ session: () => ({ ...session, can: { ...can } }) });
  const client = scriptedClient(host, async () =>
    Response.json({
      ok: false,
      error: { code: "not_found", message: "Unavailable", retryable: false },
    }),
  );
  try {
    await client.load();
    await vi.waitFor(() => expect(client.getSnapshot().can).toEqual(can));
    const seen = new Set([client.getSnapshot().can]);
    client.subscribe(() => seen.add(client.getSnapshot().can));
    // The same values in a fresh object: not a change.
    await client.refresh();
    await vi.waitFor(() =>
      expect(host.sent.filter((frame) => frame.type === "client.subscribe")).toHaveLength(1),
    );
    can = { ...can, useVoice: !can.useVoice };
    await client.refresh();
    await vi.waitFor(() => expect(client.getSnapshot().can?.useVoice).toBe(can.useVoice));
    // Cuts apply in order, so the first repair had been applied before the second.
    expect(seen.size).toBe(2);
  } finally {
    client.dispose();
  }
});

test("a shell repair on an open socket keeps the connection, its reconnect work and live text", async () => {
  const host = scriptedHost();
  const fetch = vi.fn<typeof globalThis.fetch>(async () =>
    Response.json({
      ok: false,
      error: { code: "not_found", message: "Unavailable", retryable: false },
    }),
  );
  const client = scriptedClient(host, fetch);
  try {
    client.activateThread(threadId);
    await client.load();
    await vi.waitFor(() =>
      expect(client.getThreadTranscript(threadId)?.getSnapshot().synchronized).toBe(true),
    );
    const connections: string[] = [];
    client.subscribe(() => connections.push(client.getSnapshot().connection));
    const reads = fetch.mock.calls.length;
    const repaired = client.refresh();
    host.live(threadId, "live-reply", "Hello");
    await repaired;
    await vi.waitFor(() =>
      expect(
        host.sent.filter((frame) => frame.type === "client.subscribe"),
        "the shell repair was never sent",
      ).toHaveLength(1),
    );
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    expect(client.getThreadItemText(threadId)?.get("live-reply")?.text).toBe("Hello");
    expect(connections.every((connection) => connection === "connected")).toBe(true);
    expect(fetch.mock.calls.length).toBe(reads);
  } finally {
    client.dispose();
  }
});

test("a task shown again draws its kept rows at once from the same reader, until the stream lets it go", async () => {
  const others = Array.from({ length: 9 }, () => ({ ...task, id: createId("thread") }));
  const host = scriptedHost({ tasks: [task, ...others] });
  const client = scriptedClient(host);
  const synchronized = (id: string) =>
    vi.waitFor(() => expect(client.getThreadTranscript(id)?.getSnapshot().synchronized).toBe(true));
  try {
    client.activateThread(threadId);
    await client.load();
    await synchronized(threadId);
    const reader = client.getThreadTranscript(threadId)!;
    client.activateThread(others[0]!.id);
    await synchronized(others[0]!.id);
    // Before the task is shown again, its first frame already has its rows.
    const parked = client.getThreadTranscript(threadId);
    expect(parked).toBe(reader);
    expect(parked?.getSnapshot().entries.map(({ id }) => id)).toContain(item.id);
    expect(parked?.getSnapshot().synchronized).toBe(false);
    client.activateThread(threadId);
    expect(client.getThreadTranscript(threadId)).toBe(reader);
    await synchronized(threadId);
    // Past the tasks the stream keeps, the reader goes with its scope.
    for (const other of others) {
      client.activateThread(other.id);
      await synchronized(other.id);
    }
    expect(client.getThreadTranscript(threadId)).toBeUndefined();
  } finally {
    client.dispose();
  }
});

test("reads a task's browser usage only once its subscription is synchronized", async () => {
  const host = scriptedHost();
  const reads: string[] = [];
  const client = scriptedClient(host, async (input, init) => {
    const name = new URL(String(input)).pathname.slice("/v1/rpc/".length);
    if (name === "thread.browserUsage.get") {
      const body = JSON.parse(String(init?.body ?? "{}")) as { threadId: string };
      reads.push(body.threadId);
      return Response.json({ ok: true, data: { threadId: body.threadId, uses: [] } });
    }
    return Response.json({
      ok: false,
      error: { code: "not_found", message: "Unavailable", retryable: false },
    });
  });
  const synchronized = () =>
    vi.waitFor(() =>
      expect(client.getThreadTranscript(threadId)?.getSnapshot().synchronized).toBe(true),
    );
  try {
    client.activateThread(threadId);
    await client.load();
    await synchronized();
    await vi.waitFor(() => expect(reads).toHaveLength(1));
    // Shown again: the subscription is not synchronized until the Host's cut arrives (a
    // microtask later), and a notice landing meanwhile starts no read the Host could not
    // follow up; the synchronized subscription reads the usage whole, once.
    client.deactivateThread(threadId);
    client.activateThread(threadId);
    expect(client.getThreadTranscript(threadId)?.getSnapshot().synchronized).toBe(false);
    host.socket().deliver({ type: "host.browser-usage-changed", threadIds: [threadId] } as never);
    expect(reads).toHaveLength(1);
    await synchronized();
    await vi.waitFor(() => expect(reads).toHaveLength(2));
  } finally {
    client.dispose();
  }
});

test("an early detail past the buffer is set aside and resubscribed after the shell cut", () => {
  const f = fixture();
  f.stream.receive(f.detailSnapshot());
  for (let sequence = 1; sequence <= 130; sequence++)
    f.stream.receive({
      ...f.address,
      type: "host.changes",
      fromSequence: String(sequence),
      throughSequence: String(sequence + 1),
      changes: [],
    });
  expect(f.sent.filter((frame) => frame.type === "client.subscribe")).toHaveLength(0);
  f.syncShell();
  expect(f.sent.filter((frame) => frame.type === "client.subscribe")).toMatchObject([
    { subscriptionId: f.address.subscriptionId, scope: threadScope },
  ]);
  expect(f.detail.transcript.getSnapshot().items.size).toBe(0);
});

const upsert = (entityKind: string, entityId: string, value: unknown) => ({
  operation: "upsert",
  entityKind,
  entityId,
  value,
});

// Failure mode: a helper promoted to the top level shows in the sidebar, but the copy this
// client held while it was nested still names its old parent, so the sidebar highlights the
// parent for it and its header leads back there.
test.each(["a shell change", "a new shell cut"] as const)(
  "a nested Thread promoted to the sidebar leaves its old parent wherever it is held, by %s",
  async (path) => {
    const host = scriptedHost();
    const client = scriptedClient(host);
    const helper = createId("thread");
    const synchronized = (id: string) =>
      vi.waitFor(() =>
        expect(client.getThreadTranscript(id)?.getSnapshot().synchronized).toBe(true),
      );
    const helperRow = { ...task, id: helper, title: "Helper" };
    const nested = (revision: string) => {
      const row = detailThread(helperRow);
      return {
        ...row,
        revision,
        thread: {
          ...row.thread,
          listed: false,
          parentThreadId: threadId,
          lineageRootThreadId: threadId,
        },
      };
    };
    try {
      client.activateThread(helper);
      await client.load();
      await synchronized(helper);
      host.commit([], { threadId: helper, changes: [upsert("thread", helper, nested("2"))] });
      await vi.waitFor(() =>
        expect(heldThread(client.getSnapshot(), helper)?.parentThreadId).toBe(threadId),
      );
      // The person goes back to the parent; the helper's copy stays held but its scope is not shown.
      client.activateThread(threadId);
      await synchronized(threadId);
      expect(listedRowThreadId(client.getSnapshot(), helper)).toBe(threadId);
      // Pushed as one row, or with every sidebar row when the Host cannot replay the shell.
      if (path === "a shell change")
        host.commit([upsert("task", helper, { ...helperRow, revision: "3" })]);
      else host.repairShell([task, { ...helperRow, revision: "3" }]);
      await vi.waitFor(() =>
        expect(taskList(client.getSnapshot()).open.map((row) => row.threadId)).toContain(helper),
      );
      expect(heldThread(client.getSnapshot(), helper)).toMatchObject({
        listed: true,
        parentThreadId: null,
      });
      expect(listedRowThreadId(client.getSnapshot(), helper)).toBe(helper);
      expect(threadRequester(client.getSnapshot(), helper)).toBeNull();
    } finally {
      client.dispose();
    }
  },
);

test("a whole Run arrives as values: no resubscribe after attach and no connection change", async () => {
  const host = scriptedHost({ tasks: [{ ...task, status: "idle" }] });
  const client = scriptedClient(host);
  try {
    client.activateThread(threadId);
    await client.load();
    await vi.waitFor(() =>
      expect(client.getThreadTranscript(threadId)?.getSnapshot().synchronized).toBe(true),
    );
    const subscribes = () => host.sent.filter((frame) => frame.type === "client.subscribe").length;
    const attached = subscribes();
    const connections = new Set<string>();
    client.subscribe(() => connections.add(client.getSnapshot().connection));
    const reader = client.getThreadTranscript(threadId)!;
    let revision = 1;
    const row = (status: "running" | "idle", extra: object = {}) => ({
      ...task,
      status,
      revision: String(++revision),
      ...extra,
    });
    const queue = (runs: object[], inputs: string[]) => ({
      revision: String(revision),
      runs,
      paused: false,
      steerRunId: null,
      inputs,
    });
    const run = (status: string) => ({
      id: runId,
      revision: String(revision),
      status,
      finishing: false,
      createdAt: time,
      runOrdinal: 1,
    });
    const tool = (status: string) => ({
      ...item,
      kind: "tool",
      id: "tool-1",
      toolCallId: "call-1",
      step: { kind: "other", effect: "write" } as const,
      position: "2",
      revision: String(revision),
      messageId: undefined,
      view: { status },
    });
    const node = (status: string) => ({
      ...item,
      kind: "node",
      id: "node:1",
      executionNodeId: nodeId,
      position: "3",
      revision: String(revision),
      messageId: undefined,
      view: { status },
    });
    const waitingId = createId("message");
    const waiting = {
      message: {
        id: waitingId,
        revision: 0,
        author: { kind: "human", principalId: viewerId, displayName: "Owner" },
        createdAt: time,
        preview: "Next",
        truncated: false,
      },
      input: { messageId: waitingId, state: "pending", queueRank: "1" },
      ask: null,
      canEdit: true,
      canCancel: true,
      canMove: true,
      canSteer: true,
      lease: null,
    };
    const strip = <T extends object>(value: T) => JSON.parse(JSON.stringify(value)) as T;
    /** Whether the person waits for the Run under way, in the list and in the open task. */
    const personWaiting = () => [
      client.getSnapshot().activeTasks[0]?.thread.personWaiting,
      client.getSnapshot().threads.find(({ id }) => id === threadId)?.personWaiting,
    ];
    // The Run starts, on its own.
    let next = row("running", { personWaiting: false });
    host.commit([upsert("task", threadId, next)], {
      threadId,
      changes: [
        upsert("thread", threadId, detailThread(next)),
        upsert("run-queue", threadId, queue([run("running")], [])),
      ],
    });
    expect(client.getSnapshot().activeTasks.map(({ thread }) => thread.id)).toEqual([threadId]);
    expect(reader.getSnapshot().runQueue).toMatchObject([{ id: runId, status: "running" }]);
    // A tool and a subagent run, and the person queues a message.
    revision++;
    host.commit([], {
      threadId,
      changes: [
        upsert("item", "tool-1", strip(tool("running"))),
        upsert("item", "node:1", strip(node("running"))),
      ],
    });
    revision++;
    host.commit([], {
      threadId,
      changes: [
        upsert("queue-entry", waitingId, waiting),
        upsert("run-queue", threadId, queue([run("running")], [waitingId])),
      ],
    });
    expect(reader.getSnapshot().inputQueue?.items.map(({ message }) => message.id)).toEqual([
      waitingId,
    ]);
    revision++;
    host.commit([], {
      threadId,
      changes: [
        upsert("item", "node:1", strip(node("done"))),
        upsert("item", "tool-1", strip(tool("done"))),
      ],
    });
    // The Run takes the queued message, and finishes.
    expect(personWaiting()).toEqual([false, false]);
    next = row("running", { personWaiting: true });
    host.commit([upsert("task", threadId, next)], {
      threadId,
      changes: [upsert("thread", threadId, detailThread(next))],
    });
    expect(personWaiting()).toEqual([true, true]);
    next = row("idle", { latestRunCompletedAt: time, personWaiting: false });
    host.commit([upsert("task", threadId, next)], {
      threadId,
      changes: [
        upsert("thread", threadId, detailThread(next)),
        upsert("run-queue", threadId, queue([], [])),
        { operation: "remove", entityKind: "queue-entry", entityId: waitingId },
      ],
    });
    expect(client.getSnapshot().activeTasks).toEqual([]);
    expect(reader.getSnapshot()).toMatchObject({ runQueue: [], inputQueue: { items: [] } });
    expect(reader.getSnapshot().entries.map(({ id }) => id)).toEqual([item.id, "tool-1", "node:1"]);
    expect(subscribes()).toBe(attached);
    expect([...connections]).toEqual(["connected"]);
  } finally {
    client.dispose();
  }
});

test("every running task stays listed while others finish, and loaded task pages survive a change", async () => {
  const running = Array.from({ length: 12 }, (_, index) => ({
    ...task,
    id: createId("thread"),
    title: `Task ${index + 1}`,
    askedAt: new Date(Date.parse(time) - index * 60_000).toISOString(),
  }));
  const settled = Array.from({ length: 25 }, (_, index) => ({
    ...task,
    id: createId("thread"),
    title: `Settled ${index + 1}`,
    status: "idle" as const,
    askedAt: new Date(Date.parse(time) - (index + 20) * 60_000).toISOString(),
  }));
  const host = scriptedHost({
    tasks: [...running, ...settled],
    lists: {
      activeTaskIds: running.map(({ id }) => id),
      recentTaskIds: [...running, ...settled].slice(0, 25).map(({ id }) => id),
      nextBefore: "older",
    },
  });
  const older = createId("thread");
  const pages: unknown[] = [];
  const client = scriptedClient(host, async (input) => {
    const url = new URL(String(input));
    if (!url.pathname.endsWith("/tasks.page")) return new Response(null, { status: 404 });
    pages.push(JSON.parse(url.searchParams.get("input") ?? "{}"));
    const listed = new MockHostClient({ latencyMs: 0 }).getSnapshot().threads[0]!;
    return Response.json({
      ok: true,
      data: {
        asOfSequence: host.head(),
        tasks: [
          {
            thread: {
              ...detailThread({ ...task, id: older, title: "Older", status: "idle" }).thread,
              askedAt: "2026-11-01T00:00:00.000Z",
              environmentId: listed.environmentId,
            },
            lastReply: null,
            failure: null,
          },
        ],
        window: { nextBefore: null, hasMore: false, totalItems: 1, byteCount: 0, itemCount: 1 },
      },
    });
  });
  try {
    await client.load();
    expect(client.getSnapshot().activeTasks).toHaveLength(12);
    await client.loadEarlierTasks();
    expect(pages).toEqual([{ before: "older", limit: 50 }]);
    const ids = () => client.getSnapshot().tasks?.entries.map(({ thread }) => thread.id) ?? [];
    expect(ids()).toContain(older);
    host.commit(
      running.slice(0, 10).map((row, index) =>
        upsert("task", row.id, {
          ...row,
          status: "idle",
          revision: "2",
          latestRunCompletedAt: time,
          title: `Finished ${index}`,
        }),
      ),
    );
    expect(client.getSnapshot().activeTasks.map(({ thread }) => thread.id)).toEqual(
      running.slice(10).map(({ id }) => id),
    );
    expect(ids()).toContain(older);
    expect(ids()).toHaveLength(12 + 25 + 1);
    expect(host.sent.filter((frame) => frame.type === "client.subscribe")).toEqual([]);
    expect(pages).toHaveLength(1);
  } finally {
    client.dispose();
  }
});

test("keeps a visit that arrives before its task", () => {
  const f = fixture();
  f.syncShell();
  const later = createId("thread");
  const commit = (fromSequence: string, change: object) =>
    f.stream.receive({
      ...f.shell,
      type: "host.changes",
      fromSequence,
      throughSequence: String(Number(fromSequence) + 1),
      changes: [{ ...change, sequence: String(Number(fromSequence) + 1), ordinal: 0 }],
    });
  commit("1", upsert("visit", later, { threadId: later, lastVisitedAt: time, revision: "2" }));
  commit("2", upsert("task", later, { ...task, id: later, revision: "3" }));
  const state = f.stream.shell.getSnapshot();
  expect(state.tasks.has(later)).toBe(true);
  expect(state.visits.get(later)?.lastVisitedAt).toBe(time);
});

test("acknowledges live text about every 32 KiB so a long reply keeps flowing, and stops once unobserved", () => {
  const f = fixture();
  f.syncShell();
  f.syncDetail();
  const chunk = "x".repeat(4000);
  const attempt = createId("runAttempt");
  let offset = 0;
  const live = () => {
    f.stream.receive({
      ...f.address,
      type: "host.live",
      handle: 1,
      liveBootId: "00000000-0000-4000-8000-000000000001",
      runId,
      attemptId: attempt,
      bindingGeneration: 1,
      streamId: "reply",
      itemId: "live-reply",
      afterSequence: "1",
      update: { operation: "append", text: chunk, offset, totalLength: offset + chunk.length },
    });
    offset += chunk.length;
  };
  const acks = () => f.sent.filter((frame) => frame.type === "client.ack").length;
  const before = acks();
  for (let index = 0; index < 160; index++) live();
  // 640 KB of text, far past the Host's 256 KiB pause, arrived and was acknowledged as it came.
  expect(f.detail.text.get("live-reply")?.totalLength).toBe(offset);
  expect(acks() - before).toBeGreaterThanOrEqual(18);
  // Compact text frames for the named stream spend the same credit, by their wire bytes.
  const compact = acks();
  for (let index = 0; index < 40; index++) {
    const frame = { type: "host.text", h: 1, o: offset, n: offset + chunk.length, t: chunk };
    f.stream.receive(frame, JSON.stringify(frame).length);
    offset += chunk.length;
  }
  expect(f.detail.text.get("live-reply")?.totalLength).toBe(offset);
  expect(acks() - compact).toBeGreaterThanOrEqual(4);
  f.stream.setBackground(true);
  const background = acks();
  for (let index = 0; index < 20; index++) live();
  expect(acks()).toBe(background);
  f.stream.setBackground(false);
  f.stream.select(undefined);
  const released = acks();
  for (let index = 0; index < 20; index++) live();
  expect(acks()).toBe(released);
});

test("Done sees the chat made on a phone after the Mac left its detail", async () => {
  const parked = { ...task, status: "idle" as const, chat: false };
  const host = scriptedHost({ tasks: [parked] });
  const mac = scriptedClient(host);
  try {
    mac.activateThread(threadId);
    await mac.load();
    await vi.waitFor(() =>
      expect(mac.getThreadTranscript(threadId)?.getSnapshot().synchronized).toBe(true),
    );
    mac.deactivateThread(threadId);
    const question = () => taskDoneQuestion(heldThread(mac.getSnapshot(), threadId)!);
    expect(mac.getSnapshot().threads.some((t) => t.id === threadId)).toBe(true);
    expect(question()).toBeNull();
    const review = reviewHostAction(mac, { kind: "task-done", threadId, done: true });
    expect(review?.current()).toBe(true);
    host.commit([upsert("task", threadId, { ...parked, revision: "2", chat: true })]);
    expect(mac.getSnapshot().tasks!.entries[0]!.thread.chat).toBe(true);
    expect(question()?.detail).toMatch(/automations pause/i);
    expect(review?.current()).toBe(false);
    host.commit([upsert("task", threadId, { ...parked, revision: "3" })]);
    expect(question()).toBeNull();
    expect(review?.current()).toBe(false);
  } finally {
    mac.dispose();
  }
});

test("same-revision work pushes move an idle task into and out of the active list", async () => {
  const settled = { ...task, status: "idle" as const };
  const host = scriptedHost({ tasks: [settled] });
  const client = scriptedClient(host);
  try {
    client.activateThread(threadId);
    await client.load();
    await vi.waitFor(() =>
      expect(client.getThreadTranscript(threadId)?.getSnapshot().synchronized).toBe(true),
    );
    expect(client.getSnapshot().activeTasks).toEqual([]);
    const work = { ...idleTaskWork, tasks: { ...idleTaskWork.tasks, working: 2 } };
    const row = { ...settled, work };
    host.commit([upsert("task", threadId, row)], {
      threadId,
      changes: [upsert("thread", threadId, detailThread(row))],
    });
    expect(client.getSnapshot().activeTasks).toMatchObject([
      { thread: { id: threadId, revision: settled.revision, status: "idle", work } },
    ]);
    expect(heldThread(client.getSnapshot(), threadId)?.work).toEqual(work);
    host.repairShell([settled]);
    expect(client.getSnapshot().activeTasks).toEqual([]);
    expect(heldThread(client.getSnapshot(), threadId)?.work).toEqual(idleTaskWork);
  } finally {
    client.dispose();
  }
});

test("shows a task's new return hint from its republished thread value, with no read", async () => {
  const host = scriptedHost({ tasks: [{ ...task, status: "idle" }] });
  const fetch = vi.fn<typeof globalThis.fetch>(async () =>
    Response.json({
      ok: false,
      error: { code: "not_found", message: "Unavailable", retryable: false },
    }),
  );
  const client = scriptedClient(host, fetch);
  try {
    client.activateThread(threadId);
    await client.load();
    await vi.waitFor(() =>
      expect(client.getThreadTranscript(threadId)?.getSnapshot().synchronized).toBe(true),
    );
    const reads = fetch.mock.calls.length;
    const hint = { eligible: true, sessionRevision: "7", sourceRunId: runId, eligibleAt: 1_000 };
    const value = detailThread({ ...task, status: "idle" as const, revision: "2" });
    host.commit([], {
      threadId,
      changes: [
        upsert("thread", threadId, { ...value, thread: { ...value.thread, returnHint: hint } }),
      ],
    });
    expect(client.getSnapshot().threads.find(({ id }) => id === threadId)?.returnHint).toEqual(
      hint,
    );
    expect(fetch.mock.calls.length).toBe(reads);
    expect(host.sent.filter((frame) => frame.type === "client.subscribe")).toEqual([]);
  } finally {
    client.dispose();
  }
});

test("an open task carries each republished revision, so its activity is read again when only that moves", async () => {
  // Real Home: a connected agent's call refused before anything was sent republished its task,
  // yet the open task kept showing the call "Running…": the open task's summary had no revision.
  const host = scriptedHost({ tasks: [{ ...task, status: "idle" }] });
  const fetch = vi.fn<typeof globalThis.fetch>(async () =>
    Response.json({
      ok: false,
      error: { code: "not_found", message: "Unavailable", retryable: false },
    }),
  );
  const client = scriptedClient(host, fetch);
  try {
    client.activateThread(threadId);
    await client.load();
    await vi.waitFor(() =>
      expect(client.getThreadTranscript(threadId)?.getSnapshot().synchronized).toBe(true),
    );
    const revisionShown = () =>
      client.getSnapshot().threads.find(({ id }) => id === threadId)?.revision;
    for (const revision of ["2", "3"]) {
      const value = detailThread({ ...task, status: "idle" as const, revision });
      host.commit([], { threadId, changes: [upsert("thread", threadId, value)] });
      expect(revisionShown()).toBe(revision);
    }
  } finally {
    client.dispose();
  }
});

test("opening a task reads each follow-up once, beside its snapshot, and the family's open work only when the newest page is not all of it", async () => {
  const calls: string[] = [];
  const fetch = vi.fn<typeof globalThis.fetch>(async (input) => {
    const url = new URL(String(input));
    const name = url.pathname.slice("/v1/rpc/".length);
    calls.push(name);
    if (name === "thread.assignments.list")
      return Response.json({
        ok: true,
        data: {
          assignments: [],
          threadId,
          window: { byteCount: 0, hasMore: false, itemCount: 0, nextBefore: null, totalItems: 0 },
        },
      });
    return Response.json(
      { ok: false, error: { code: "not_found", message: "Unavailable", retryable: false } },
      { status: 404 },
    );
  });
  let socket: MockPersonalSocket;
  let detailSent = 0;
  const connect = () =>
    (socket = new MockPersonalSocket((raw) => {
      const message = JSON.parse(raw) as ScopedClientMessage;
      const deliverDetail = (
        subscription: Pick<
          Extract<ScopedClientMessage, { type: "client.subscribe" }>,
          "scope" | "subscriptionId" | "generation"
        >,
      ) => {
        const address = {
          scope: subscription.scope,
          subscriptionId: subscription.subscriptionId,
          generation: subscription.generation,
          throughSequence: "1",
        };
        detailSent++;
        socket.deliver({
          ...address,
          type: "host.snapshot",
          snapshot: {
            thread: detailThread(task),
            items: [item],
            activeItems: [],
            pendingRequests: [],
            nextBefore: null,
          },
        } as never);
        socket.deliver({ ...address, type: "host.synchronized" } as never);
      };
      queueMicrotask(() => {
        if (message.type === "client.subscribe") deliverDetail(message);
        if (message.type !== "client.attach") return;
        const shell = {
          scope: shellScope,
          subscriptionId: "shell" as const,
          generation: message.generation,
          throughSequence: "1",
        };
        socket.deliver({
          ...shell,
          type: "host.snapshot",
          snapshot: {
            deploymentId,
            viewerId,
            epoch,
            session,
            tasks: [task],
            attention: [],
            attentionHasMore: false,
            visits: [],
            counts,
            ...shellLists,
          },
        });
        socket.deliver({ ...shell, type: "host.synchronized" });
      });
    }));
  const client = new HttpHostClient({
    baseUrl: "http://scoped-host",
    fetch,
    webSocketFactory: connect,
    capabilities: [],
  });
  try {
    await client.load();
    calls.length = 0;
    client.activateThread(threadId);
    await vi.waitFor(() => expect(detailSent).toBe(1));
    await vi.waitFor(() => expect(calls).toContain("thread.browserUsage.get"));
    expect(calls.sort()).toEqual([
      "thread.assignments.list",
      "thread.browserUsage.get",
      "triggers.list",
    ]);
  } finally {
    client.dispose();
  }
});

test("a conversation's browsers that could not be read say so in the app's words, never the failure's text", async () => {
  const calls: string[] = [];
  const fetch = vi.fn<typeof globalThis.fetch>(async (input) => {
    const url = new URL(String(input));
    const name = url.pathname.slice("/v1/rpc/".length);
    calls.push(name);
    if (name === "thread.assignments.list")
      return Response.json({
        ok: true,
        data: {
          assignments: [],
          threadId,
          window: { byteCount: 0, hasMore: false, itemCount: 0, nextBefore: null, totalItems: 0 },
        },
      });
    if (name === "thread.browserUsage.get")
      return Response.json(
        {
          ok: false,
          error: {
            code: "bad_request",
            message: "Request is invalid: runIds.0: Invalid string",
            reason: "invalid-request",
            retryable: false,
          },
        },
        { status: 400 },
      );
    return Response.json(
      { ok: false, error: { code: "not_found", message: "Unavailable", retryable: false } },
      { status: 404 },
    );
  });
  let socket: MockPersonalSocket;
  let detailSent = 0;
  const connect = () =>
    (socket = new MockPersonalSocket((raw) => {
      const message = JSON.parse(raw) as ScopedClientMessage;
      const deliverDetail = (
        subscription: Pick<
          Extract<ScopedClientMessage, { type: "client.subscribe" }>,
          "scope" | "subscriptionId" | "generation"
        >,
      ) => {
        const address = {
          scope: subscription.scope,
          subscriptionId: subscription.subscriptionId,
          generation: subscription.generation,
          throughSequence: "1",
        };
        detailSent++;
        socket.deliver({
          ...address,
          type: "host.snapshot",
          snapshot: {
            thread: detailThread(task),
            items: [item],
            activeItems: [],
            pendingRequests: [],
            nextBefore: null,
          },
        } as never);
        socket.deliver({ ...address, type: "host.synchronized" } as never);
      };
      queueMicrotask(() => {
        if (message.type === "client.subscribe") deliverDetail(message);
        if (message.type !== "client.attach") return;
        const shell = {
          scope: shellScope,
          subscriptionId: "shell" as const,
          generation: message.generation,
          throughSequence: "1",
        };
        socket.deliver({
          ...shell,
          type: "host.snapshot",
          snapshot: {
            deploymentId,
            viewerId,
            epoch,
            session,
            tasks: [task],
            attention: [],
            attentionHasMore: false,
            visits: [],
            counts,
            ...shellLists,
          },
        });
        socket.deliver({ ...shell, type: "host.synchronized" });
      });
    }));
  const client = new HttpHostClient({
    baseUrl: "http://scoped-host",
    fetch,
    webSocketFactory: connect,
    capabilities: [],
  });
  try {
    await client.load();
    calls.length = 0;
    client.activateThread(threadId);
    await vi.waitFor(() => expect(detailSent).toBe(1));
    await vi.waitFor(() =>
      expect(client.getSnapshot().browserUsage?.[threadId]?.loading).toBe(false),
    );
    expect(client.getSnapshot().browserUsage?.[threadId]?.error).toBe(
      "Could not load this conversation’s browsers.",
    );
  } finally {
    client.dispose();
  }
});

test("a repaired task drops an open assignment its reread no longer returns, and a read in flight across the repair installs nothing", async () => {
  const seed = Object.values(new MockHostClient({ latencyMs: 0 }).getSnapshot().assignments)[0]!;
  const finished = {
    ...seed,
    id: createId("delegation"),
    parentThreadId: threadId,
    status: "open" as const,
  };
  const stale = {
    ...seed,
    id: createId("delegation"),
    parentThreadId: threadId,
    status: "open" as const,
  };
  const lists: ((assignments: (typeof seed)[]) => void)[] = [];
  const fetch = vi.fn<typeof globalThis.fetch>(async (input) => {
    const name = new URL(String(input)).pathname.slice("/v1/rpc/".length);
    if (name === "thread.assignments.list") {
      const assignments = await new Promise<(typeof seed)[]>((resolve) => lists.push(resolve));
      return Response.json({
        ok: true,
        data: {
          assignments,
          threadId,
          window: {
            byteCount: 0,
            hasMore: false,
            itemCount: assignments.length,
            nextBefore: null,
            totalItems: assignments.length,
          },
        },
      });
    }
    return Response.json(
      { ok: false, error: { code: "not_found", message: "Unavailable", retryable: false } },
      { status: 404 },
    );
  });
  let socket: MockPersonalSocket;
  let detail: Extract<ScopedClientMessage, { type: "client.subscribe" }> | undefined;
  const deliverDetail = () => {
    const address = {
      scope: detail!.scope,
      subscriptionId: detail!.subscriptionId,
      generation: detail!.generation,
      throughSequence: "1",
    };
    socket.deliver({
      ...address,
      type: "host.snapshot",
      snapshot: {
        thread: detailThread(task),
        items: [item],
        activeItems: [],
        pendingRequests: [],
        nextBefore: null,
      },
    } as never);
    socket.deliver({ ...address, type: "host.synchronized" } as never);
  };
  const connect = () =>
    (socket = new MockPersonalSocket((raw) => {
      const message = JSON.parse(raw) as ScopedClientMessage;
      queueMicrotask(() => {
        if (message.type === "client.subscribe") {
          detail = message;
          deliverDetail();
        }
        if (message.type !== "client.attach") return;
        const shell = {
          scope: shellScope,
          subscriptionId: "shell" as const,
          generation: message.generation,
          throughSequence: "1",
        };
        socket.deliver({
          ...shell,
          type: "host.snapshot",
          snapshot: {
            deploymentId,
            viewerId,
            epoch,
            session,
            tasks: [task],
            attention: [],
            attentionHasMore: false,
            visits: [],
            counts,
            ...shellLists,
          },
        });
        socket.deliver({ ...shell, type: "host.synchronized" });
      });
    }));
  const client = new HttpHostClient({
    baseUrl: "http://scoped-host",
    fetch,
    webSocketFactory: connect,
  });
  const held = () => Object.keys(client.getSnapshot().assignments).sort();
  try {
    await client.load();
    client.activateThread(threadId);
    await vi.waitFor(() => expect(lists).toHaveLength(1));
    lists[0]!([finished]);
    await vi.waitFor(() => expect(held()).toEqual([finished.id]));
    // A repair while the task is open: the feed's update that finished the assignment was skipped.
    deliverDetail();
    await vi.waitFor(() => expect(lists).toHaveLength(2));
    // A second repair lands while that reread flies: its answer is from before it, and is not installed.
    deliverDetail();
    lists[1]!([finished, stale]);
    await vi.waitFor(() => expect(lists).toHaveLength(3));
    expect(held()).toEqual([finished.id]);
    lists[2]!([]);
    await vi.waitFor(() => expect(held()).toEqual([]));
  } finally {
    client.dispose();
  }
});

test("a resubscribed task reads its assignments again; one pushed while that read flies is kept though the read omits it", async () => {
  const seed = Object.values(new MockHostClient({ latencyMs: 0 }).getSnapshot().assignments)[0]!;
  const finished = {
    ...seed,
    id: createId("delegation"),
    parentThreadId: threadId,
    status: "open" as const,
  };
  const fresh = {
    ...seed,
    id: createId("delegation"),
    parentThreadId: threadId,
    status: "open" as const,
    revision: 5,
  };
  const lists: ((assignments: (typeof seed)[]) => void)[] = [];
  const fetch = vi.fn<typeof globalThis.fetch>(async (input) => {
    const name = new URL(String(input)).pathname.slice("/v1/rpc/".length);
    if (name === "thread.assignments.list") {
      const assignments = await new Promise<(typeof seed)[]>((resolve) => lists.push(resolve));
      return Response.json({
        ok: true,
        data: {
          assignments,
          threadId,
          window: {
            byteCount: 0,
            hasMore: false,
            itemCount: assignments.length,
            nextBefore: null,
            totalItems: assignments.length,
          },
        },
      });
    }
    return Response.json(
      { ok: false, error: { code: "not_found", message: "Unavailable", retryable: false } },
      { status: 404 },
    );
  });
  let socket: MockPersonalSocket;
  let detail: Extract<ScopedClientMessage, { type: "client.subscribe" }> | undefined;
  const deliverDetail = () => {
    const address = {
      scope: detail!.scope,
      subscriptionId: detail!.subscriptionId,
      generation: detail!.generation,
      throughSequence: "1",
    };
    socket.deliver({
      ...address,
      type: "host.snapshot",
      snapshot: {
        thread: detailThread(task),
        items: [item],
        activeItems: [],
        pendingRequests: [],
        nextBefore: null,
      },
    } as never);
    socket.deliver({ ...address, type: "host.synchronized" } as never);
  };
  const connect = () =>
    (socket = new MockPersonalSocket((raw) => {
      const message = JSON.parse(raw) as ScopedClientMessage;
      queueMicrotask(() => {
        if (message.type === "client.ping")
          socket.deliver({ type: "host.pong", nonce: message.nonce } as never);
        if (message.type === "client.subscribe") {
          detail = message;
          deliverDetail();
        }
        if (message.type !== "client.attach") return;
        const shell = {
          scope: shellScope,
          subscriptionId: "shell" as const,
          generation: message.generation,
          throughSequence: "1",
        };
        socket.deliver({
          ...shell,
          type: "host.snapshot",
          snapshot: {
            deploymentId,
            viewerId,
            epoch,
            session,
            tasks: [task],
            attention: [],
            attentionHasMore: false,
            visits: [],
            counts,
            ...shellLists,
          },
        });
        socket.deliver({ ...shell, type: "host.synchronized" });
      });
    }));
  let foreground = () => {};
  let background = () => {};
  const lifecycle: ClientLifecycle = {
    getSnapshot: () => ({ network: "online", visibility: "foreground" }),
    onForeground: (listener) => ((foreground = listener), () => {}),
    onBackground: (listener) => ((background = listener), () => {}),
    onNetworkChange: () => () => {},
  };
  const client = new HttpHostClient({
    baseUrl: "http://scoped-host",
    fetch,
    lifecycle,
    webSocketFactory: connect,
  });
  const held = () => Object.keys(client.getSnapshot().assignments).sort();
  try {
    await client.load();
    client.activateThread(threadId);
    await vi.waitFor(() => expect(lists).toHaveLength(1));
    lists[0]!([finished]);
    await vi.waitFor(() => expect(held()).toEqual([finished.id]));
    // The app goes away and comes back: a new subscription, which may have skipped the change
    // that finished the assignment.
    background();
    foreground();
    await vi.waitFor(() =>
      expect(lists, "the new subscription never read assignments").toHaveLength(2),
    );
    // While that read flies, another assignment is handed out and pushed.
    socket!.deliver({
      scope: detail!.scope,
      subscriptionId: detail!.subscriptionId,
      generation: detail!.generation,
      type: "host.changes",
      fromSequence: "1",
      throughSequence: "2",
      changes: [
        {
          entityKind: "assignment",
          entityId: fresh.id,
          operation: "upsert",
          sequence: "2",
          ordinal: 0,
          value: fresh,
        },
      ],
    } as never);
    await vi.waitFor(() => expect(held()).toEqual([finished.id, fresh.id].sort()));
    // The read's answer is from before that push: the finished one goes, the new one stays.
    lists[1]!([]);
    await vi.waitFor(() => expect(held()).toEqual([fresh.id]));
  } finally {
    client.dispose();
  }
});

test("a subagent progress tick notifies only that row's text subscriber, not the task view", () => {
  const f = fixture();
  f.syncShell();
  f.syncDetail();
  const reader = new ScopedThreadReader(f.detail, {} as never, new TranscriptBodies());
  const entries = reader.getSnapshot().entries;
  const view = vi.fn();
  const row = vi.fn();
  const other = vi.fn();
  reader.subscribe(view);
  f.detail.text.subscribe("node:a", row);
  f.detail.text.subscribe("node:b", other);
  const attemptId = createId("runAttempt");
  for (let tick = 1; tick <= 5; tick++)
    f.stream.receive({
      ...f.address,
      type: "host.live",
      handle: 1,
      liveBootId: "00000000-0000-4000-8000-000000000001",
      runId,
      attemptId,
      bindingGeneration: 1,
      streamId: "progress",
      itemId: "node:a",
      afterSequence: "1",
      update: {
        operation: "replace",
        text: `step ${tick}`,
        offset: 0,
        totalLength: 6,
        incomplete: false,
      },
    });
  expect(f.detail.text.get("node:a")?.text).toBe("step 5");
  expect(row).toHaveBeenCalledTimes(5);
  expect(other).not.toHaveBeenCalled();
  expect(view).not.toHaveBeenCalled();
  expect(reader.getSnapshot().entries).toBe(entries);
  reader.dispose();
});

test("reads handle frames through the stream its host.live named, repairs a gap by its identity and drops a replaced generation's handles", () => {
  const f = fixture();
  f.syncShell();
  f.syncDetail();
  const attempt = createId("runAttempt");
  const name = (address: typeof f.address, handle: number, text: string) =>
    f.stream.receive({
      ...address,
      type: "host.live",
      handle,
      liveBootId: "00000000-0000-4000-8000-000000000001",
      runId,
      attemptId: attempt,
      bindingGeneration: 1,
      streamId: "reply",
      itemId: "live-reply",
      afterSequence: "1",
      update: {
        operation: "replace",
        text,
        offset: 0,
        totalLength: text.length,
        incomplete: false,
      },
    });
  const text = () => f.detail.text.get("live-reply")?.text;
  name(f.address, 7, "Hel");
  expect(f.stream.receive({ type: "host.text", h: 7, o: 3, n: 5, t: "lo" })).toBe(true);
  expect(text()).toBe("Hello");
  // A handle this socket never named is not anyone's stream.
  expect(f.stream.receive({ type: "host.text", h: 99, o: 5, n: 6, t: "!" })).toBe(true);
  expect(text()).toBe("Hello");

  // A lost append leaves a gap; the repair asks for the stream the handle named.
  f.stream.receive({ type: "host.text", h: 7, o: 9, n: 12, t: "rld" });
  expect(f.sent.at(-1)).toEqual({
    type: "client.live.resync",
    subscriptionId: f.address.subscriptionId,
    generation: f.address.generation,
    runId,
    streamIds: ["reply"],
  });
  expect(text()).toBe("Hello");

  // A new generation mid-stream: the old handle no longer reaches the scope.
  f.stream.select(undefined);
  f.stream.select(threadScope);
  const subscribe = f.sent.findLast((frame) => frame.type === "client.subscribe");
  if (subscribe?.type !== "client.subscribe" || subscribe.scope.kind !== "thread")
    throw new Error("The detail did not resubscribe");
  const next = {
    subscriptionId: subscribe.subscriptionId as typeof f.address.subscriptionId,
    generation: subscribe.generation,
    scope: subscribe.scope,
  };
  expect(next.generation).toBeGreaterThan(f.address.generation);
  f.stream.receive({
    ...next,
    type: "host.snapshot",
    throughSequence: "1",
    snapshot: f.detailSnapshot().snapshot,
  });
  f.stream.receive({ ...next, type: "host.synchronized", throughSequence: "1" });
  f.stream.receive({ type: "host.text", h: 7, o: 0, n: 3, t: "old", incomplete: false });
  expect(text()).toBeUndefined();
  name(next, 8, "Hello wor");
  f.stream.receive({ type: "host.text", h: 8, o: 9, n: 11, t: "ld" });
  expect(text()).toBe("Hello world");
});

/** Open or Done tasks as `tasks.page` lists them: the full Thread view of each. */
function taskPageResponse(
  host: ReturnType<typeof scriptedHost>,
  rows: readonly {
    id: string;
    askedAt: string;
    groupId?: string;
    doneAt?: string | null;
    title?: string;
    status?: "idle" | "running";
    doneReason?: "quiet" | null;
    pendingRequestCount?: number;
    runQueued?: boolean;
  }[],
  window: { nextBefore: string | null; totalItems?: number },
) {
  const environmentId = new MockHostClient({ latencyMs: 0 }).getSnapshot().threads[0]!
    .environmentId;
  return Response.json({
    ok: true,
    data: {
      asOfSequence: host.head(),
      tasks: rows.map((row) => ({
        thread: {
          ...detailThread({
            ...task,
            id: row.id as typeof task.id,
            title: row.title ?? "Older",
            status: row.status ?? "idle",
            doneAt: (row.doneAt ?? null) as null,
          }).thread,
          doneReason: row.doneReason ?? null,
          pendingRequests: row.pendingRequestCount ?? 0,
          askedAt: row.askedAt,
          groupId: row.groupId ?? null,
          environmentId,
        },
        lastReply: null,
        failure: null,
        ...(row.runQueued === undefined ? {} : { runQueued: row.runQueued }),
      })),
      window: {
        nextBefore: window.nextBefore,
        hasMore: window.nextBefore !== null,
        ...(window.totalItems === undefined ? {} : { totalItems: window.totalItems }),
        byteCount: 0,
        itemCount: rows.length,
      },
    },
  });
}

const minutesBefore = (minutes: number) =>
  new Date(Date.parse(time) - minutes * 60_000).toISOString();

describe("task lists from the shell and its pages", () => {
  it("drops a late page and its Request count after the viewer changes", async () => {
    let reader = session;
    const row = { ...task, status: "idle" as const, pendingRequestCount: 4, chat: true };
    const host = scriptedHost({ tasks: [row], session: () => reader });
    const waiting = Promise.withResolvers<Response>();
    const started = Promise.withResolvers<void>();
    const client = scriptedClient(host, async (input) => {
      if (!new URL(String(input)).pathname.endsWith("/tasks.page"))
        return new Response(null, { status: 404 });
      started.resolve();
      return waiting.promise;
    });
    try {
      await client.load();
      const held = () => heldThread(client.getSnapshot(), threadId);
      expect(held()).toMatchObject({ chat: true, pendingRequests: 4 });
      const old = client.loadDoneTasks();
      await started.promise;
      const late = taskPageResponse(host, [{ ...row, doneAt: time }], { nextBefore: null });
      reader = {
        ...session,
        user: { ...session.user, id: createId("user") },
        sessionId: createId("authSession"),
      };
      host.repairShell([{ ...task, status: "idle", pendingRequestCount: 1 }]);
      waiting.resolve(late);
      await old;
      expect(client.getSnapshot().user?.id).toBe(reader.user.id);
      expect(held()).toMatchObject({ doneAt: null, pendingRequests: 1 });
      expect(held()?.chat).toBeUndefined();
      expect(client.getSnapshot().doneTasks[mainDoneTasks]).toBeUndefined();
    } finally {
      client.dispose();
    }
  });

  it("adds earlier and Done pages to the person's open and Done lists, each task once", async () => {
    const openId = createId("thread");
    const doneId = createId("thread");
    const ordinaryId = createId("thread");
    const earlierDoneId = createId("thread");
    const recent = Array.from({ length: 25 }, (_, index) => ({
      ...task,
      id: createId("thread"),
      askedAt: minutesBefore(index),
      status: "idle" as const,
    }));
    const host = scriptedHost({
      tasks: recent,
      lists: { recentTaskIds: recent.map(({ id }) => id), nextBefore: "older" },
    });
    const requests: unknown[] = [];
    const client = new HttpHostClient({
      baseUrl: "http://scoped-host",
      webSocketFactory: host.connect,
      capabilities: [],
      fetch: async (input) => {
        const url = new URL(String(input));
        if (!url.pathname.endsWith("/tasks.page")) return new Response(null, { status: 404 });
        const page = JSON.parse(url.searchParams.get("input") ?? "{}");
        requests.push(page);
        const done = page.done === true;
        return taskPageResponse(
          host,
          [
            {
              id: done ? doneId : openId,
              askedAt: minutesBefore(25),
              doneAt: done ? time : null,
            },
            {
              id: done ? earlierDoneId : ordinaryId,
              askedAt: minutesBefore(26),
              // Done a minute before the other, so Done reads it second.
              doneAt: done ? minutesBefore(1) : null,
            },
          ],
          { nextBefore: null, totalItems: 2 },
        );
      },
    });
    try {
      await client.load();
      expect(requests).toEqual([]);
      await client.loadEarlierTasks();
      await client.loadDoneTasks();
      expect(requests).toEqual([
        expect.objectContaining({ before: "older" }),
        expect.objectContaining({ done: true }),
      ]);
      const snapshot = client.getSnapshot();
      expect(snapshot.tasks?.entries.map(({ thread }) => thread.id)).toContain(openId);
      expect(snapshot.doneTasks[mainDoneTasks]?.entries.map(({ thread }) => thread.id)).toContain(
        doneId,
      );
      expect(taskList(snapshot).open.map(({ threadId }) => threadId)).toEqual([
        ...recent.map(({ id }) => id),
        openId,
        ordinaryId,
      ]);
      expect(doneTaskList(snapshot)?.rows.map(({ threadId }) => threadId)).toEqual([
        doneId,
        earlierDoneId,
      ]);
    } finally {
      client.dispose();
    }
  });

  it("refills the settled list when synchronization arrives, counting settled tasks only", async () => {
    // 25 newer Runs at work, and the Host's settled window of only three.
    const active = Array.from({ length: 25 }, (_, index) => ({
      ...task,
      id: createId("thread"),
      askedAt: minutesBefore(index),
    }));
    const settled = Array.from({ length: 3 }, (_, index) => ({
      ...task,
      id: createId("thread"),
      status: "idle" as const,
      askedAt: minutesBefore(100 + index),
    }));
    const host = scriptedHost({
      tasks: [...active, ...settled],
      lists: {
        activeTaskIds: active.map(({ id }) => id),
        recentTaskIds: settled.map(({ id }) => id),
        nextBefore: "settled-cursor",
      },
    });
    const pages: unknown[] = [];
    const client = scriptedClient(host, async (input) => {
      const url = new URL(String(input));
      if (!url.pathname.endsWith("/tasks.page")) return new Response(null, { status: 404 });
      pages.push(JSON.parse(url.searchParams.get("input") ?? "{}"));
      return taskPageResponse(
        host,
        Array.from({ length: 22 }, (_, index) => ({
          id: createId("thread"),
          askedAt: minutesBefore(200 + index),
        })),
        { nextBefore: null, totalItems: 25 },
      );
    });
    try {
      await client.load();
      await vi.waitFor(() => expect(pages, "the settled list was never refilled").toHaveLength(1));
      expect(pages[0]).toEqual({ before: "settled-cursor", limit: 50 });
      await vi.waitFor(() => expect(client.getSnapshot().tasks?.entries).toHaveLength(50));
    } finally {
      client.dispose();
    }
  });

  it.each([null, "members", "rollback", "oldSettings", "retry"])(
    "keeps group paging separate from Show more (%s)",
    async (groupedNextBefore) => {
      const settled = Array.from({ length: 25 }, (_, index) => ({
        ...task,
        id: createId("thread"),
        status: "idle" as const,
        askedAt: minutesBefore(index),
      }));
      const host = scriptedHost({
        tasks: settled,
        lists: {
          recentTaskIds: settled.map(({ id }) => id),
          nextBefore: "ordinary",
          groupedNextBefore,
          ungroupedNextBefore: groupedNextBefore === "oldSettings" ? null : "loose",
        },
      });
      const seed = new MockHostClient({ latencyMs: 0 }).getSnapshot();
      const sales = { id: createId("taskGroup"), name: "Sales", orderKey: "8" };
      const member = { id: createId("thread"), askedAt: minutesBefore(2_000), groupId: sales.id };
      const loose = { id: createId("thread"), askedAt: minutesBefore(26) };
      const reads: string[] = [];
      const active = Promise.withResolvers<void>();
      const refresh = Promise.withResolvers<void>();
      const client = scriptedClient(host, async (input) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith("/resources.detail.get"))
          return Response.json({
            ok: true,
            data: {
              revision: "1",
              data: {
                kind: "settings",
                settings: seed.personalSettings,
                quietTaskDays: seed.quietTaskDays,
                executionPreferences: seed.executionPreferences,
                ...(groupedNextBefore === "oldSettings" ? {} : { taskGroups: [sales] }),
              },
              next: null,
            },
          });
        if (!url.pathname.endsWith("/tasks.page")) return new Response(null, { status: 404 });
        const before = JSON.parse(url.searchParams.get("input") ?? "{}").before as string;
        reads.push(before);
        if (before === "active") await active.promise;
        if (before === "repair") await refresh.promise;
        if (before === "retry")
          return taskPageResponse(host, [member], { nextBefore: "page2", totalItems: 2 });
        if (before === "page2") {
          if (reads.filter((r) => r === "page2").length === 1)
            return Response.json({
              ok: false,
              error: { code: "internal", message: "Busy", retryable: true },
            });
          return taskPageResponse(host, [{ ...member, id: createId("thread") }], {
            nextBefore: null,
            totalItems: 2,
          });
        }
        if (before === "rollback")
          return Response.json({
            ok: false,
            error: { code: "bad_request", message: "Invalid cursor.", retryable: false },
          });
        return taskPageResponse(
          host,
          before === "members" || before === "repair"
            ? [member]
            : [loose, ...(before === "ordinary" ? [member] : [])],
          {
            nextBefore: null,
            totalItems: 27,
          },
        );
      });
      try {
        await client.load();
        expect(reads).toEqual([]);
        await client.refresh({ resources: ["settings"] });
        const list = () => taskList(client.getSnapshot());
        if (groupedNextBefore === "oldSettings") {
          expect(list().hasMore).toBe(true);
          await client.loadEarlierTasks();
          expect(reads).toEqual(["ordinary"]);
          expect(list().open.some((row) => row.threadId === member.id)).toBe(true);
          return;
        }
        if (groupedNextBefore === "retry") {
          await vi.waitFor(() => expect(list().groups[0]?.rows).toHaveLength(2), { timeout: 4000 });
          expect(reads).toEqual(["retry", "page2", "page2"]);
          return;
        }
        await vi.waitFor(() =>
          expect(list().groups[0]?.rows.map(({ threadId }) => threadId)).toEqual(
            groupedNextBefore ? [member.id] : [],
          ),
        );
        if (groupedNextBefore === "rollback") {
          expect(reads).toEqual(["rollback", "ordinary"]);
          expect(list().hasMore).toBe(false);
          return;
        }
        expect(reads).toEqual(groupedNextBefore ? ["members"] : []);
        expect(list().hasMoreGroups).toBe(false);
        expect(list().hasMore).toBe(true);
        if (groupedNextBefore) {
          host.repairShell(settled, {
            recentTaskIds: settled.map(({ id }) => id),
            nextBefore: "ordinary",
            groupedNextBefore: "repair",
            ungroupedNextBefore: "loose",
            activeNextBefore: "active",
          });
          await vi.waitFor(() =>
            expect(reads).toEqual(expect.arrayContaining(["active", "repair"])),
          );
          expect(list().groups[0]?.rows.map((row) => row.threadId)).toEqual([member.id]);
          expect(list().hasMoreGroups).toBe(true);
          refresh.resolve();
          active.resolve();
          await vi.waitFor(() => expect(list().hasMoreGroups).toBe(false));
        }
        await client.loadEarlierTasks();
        expect(reads.at(-1)).toBe("loose");
        expect(list().open.filter(({ threadId }) => threadId === member.id)).toHaveLength(
          groupedNextBefore ? 1 : 0,
        );
        expect(list().open.some(({ threadId }) => threadId === loose.id)).toBe(true);
        if (groupedNextBefore === "members") {
          const entries = () => client.getSnapshot().tasks!.entries;
          const unchanged = entries().find(({ thread }) => thread.id === settled[0]!.id);
          const pin = (pinned: boolean) =>
            host.commit([
              upsert("task", member.id, {
                ...task,
                ...member,
                status: "idle",
                revision: String(Number(host.head()) + 1),
                pinned,
                groupId: pinned ? null : sales.id,
              }),
            ]);
          pin(true);
          expect(entries()[0]!.thread.id).toBe(member.id);
          expect(entries().filter(({ thread }) => thread.id === member.id)).toHaveLength(1);
          pin(false);
          expect(entries().at(-1)!.thread.id).toBe(member.id);
          expect(entries().find(({ thread }) => thread.id === settled[0]!.id)).toBe(unchanged);
          expect(list().groups[0]?.rows.map((row) => row.threadId)).toEqual([member.id]);
        }
      } finally {
        client.dispose();
      }
    },
  );

  it("reads groups from an older Home using ordinary open pages", async () => {
    const settled = Array.from({ length: 25 }, (_, index) => ({
      ...task,
      id: createId("thread"),
      status: "idle" as const,
      askedAt: minutesBefore(index),
    }));
    const host = scriptedHost({
      tasks: settled,
      lists: { recentTaskIds: settled.map(({ id }) => id), nextBefore: "page-0" },
    });
    const seed = new MockHostClient({ latencyMs: 0 }).getSnapshot();
    const sales = { id: createId("taskGroup"), name: "Sales", orderKey: "8" };
    let taskGroups: readonly object[] = [];
    let revision = 0;
    const reads: string[] = [];
    const pages = [0, 1, 2].map((page) =>
      Array.from({ length: 50 }, (_, index) => ({
        id: createId("thread"),
        askedAt: minutesBefore(1_000 + page * 50 + index),
        ...(index === 49 ? { groupId: sales.id } : {}),
      })),
    );
    const client = scriptedClient(host, async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/resources.detail.get"))
        return Response.json({
          ok: true,
          data: {
            revision: String(++revision),
            data: {
              kind: "settings",
              settings: seed.personalSettings,
              quietTaskDays: seed.quietTaskDays,
              executionPreferences: seed.executionPreferences,
              taskGroups,
            },
            next: null,
          },
        });
      if (!url.pathname.endsWith("/tasks.page")) return new Response(null, { status: 404 });
      const before = JSON.parse(url.searchParams.get("input") ?? "{}").before as string;
      reads.push(before);
      const page = Number(before.split("-")[1]);
      return taskPageResponse(host, pages[page]!, {
        nextBefore: page < 2 ? `page-${page + 1}` : null,
        totalItems: 175,
      });
    });
    const listed = () => client.getSnapshot().tasks?.entries.length;
    try {
      await client.load();
      await client.refresh({ resources: ["settings"] });
      expect(client.getSnapshot().taskGroups).toEqual([]);
      expect(reads).toEqual([]);
      taskGroups = [sales];
      await client.refresh({ resources: ["settings"] });
      await vi.waitFor(() =>
        expect(client.getSnapshot().tasks?.entries, "the list was never read whole").toHaveLength(
          175,
        ),
      );
      expect(reads).toEqual(["page-0", "page-1", "page-2"]);
      expect(client.getSnapshot().tasks?.window.hasMore).toBe(false);
      const checkAllTasks = () => {
        const { open, groups } = taskList(client.getSnapshot());
        expect(groups[0]?.rows.map((row) => row.threadId)).toEqual(
          pages.map((page) => page[49]!.id),
        );
        expect(open.map((row) => row.threadId).sort()).toEqual(
          [...settled, ...pages.flat()].map((row) => row.id).sort(),
        );
      };
      checkAllTasks();

      // The Host repairs the shell: the list is read whole again, and never shrinks meanwhile.
      reads.length = 0;
      const lengths = new Set<number | undefined>();
      const stop = client.subscribe(() => lengths.add(listed()));
      host.repairShell(settled);
      await vi.waitFor(() => expect(reads).toEqual(["page-0", "page-1", "page-2"]));
      await vi.waitFor(() => expect(client.getSnapshot().tasks?.window.hasMore).toBe(false));
      stop();
      expect([...lengths]).toEqual([175]);
      checkAllTasks();

      // Another device finished all but five of them: the rest leave, with no page to replace them.
      const left = settled.slice(0, 5);
      host.repairShell(left, { recentTaskIds: left.map(({ id }) => id), nextBefore: null });
      await vi.waitFor(() => expect(listed(), "finished tasks stayed listed").toBe(5));
    } finally {
      client.dispose();
    }
  });

  it("lists every running task, paging those past the shell's active window", async () => {
    const shown = Array.from({ length: 2 }, (_, index) => ({
      ...task,
      id: createId("thread"),
      askedAt: minutesBefore(index),
    }));
    const host = scriptedHost({
      tasks: shown,
      lists: { activeTaskIds: shown.map(({ id }) => id), activeNextBefore: "active-0" },
    });
    const pages: unknown[] = [];
    const more = Array.from({ length: 3 }, (_, index) => ({
      id: createId("thread"),
      askedAt: minutesBefore(10 + index),
      status: "running" as const,
    }));
    const client = scriptedClient(host, async (input) => {
      const url = new URL(String(input));
      if (!url.pathname.endsWith("/tasks.page")) return new Response(null, { status: 404 });
      pages.push(JSON.parse(url.searchParams.get("input") ?? "{}"));
      return taskPageResponse(host, more, { nextBefore: null, totalItems: 5 });
    });
    try {
      await client.load();
      await vi.waitFor(() =>
        expect(client.getSnapshot().activeTasks, "the active page never arrived").toHaveLength(5),
      );
      expect(pages).toEqual([{ active: true, before: "active-0", limit: 50 }]);
    } finally {
      client.dispose();
    }
  });

  it("keeps the newest tasks however many pages are loaded, and rereads them after a shell repair", async () => {
    const settled = Array.from({ length: 25 }, (_, index) => ({
      ...task,
      id: createId("thread"),
      status: "idle" as const,
      askedAt: minutesBefore(index),
    }));
    const lists = { recentTaskIds: settled.map(({ id }) => id), nextBefore: "page-0" };
    const host = scriptedHost({ tasks: settled, lists });
    const reads: string[] = [];
    const pageIds = Array.from({ length: 300 }, () => createId("thread"));
    const client = scriptedClient(host, async (input) => {
      const url = new URL(String(input));
      if (!url.pathname.endsWith("/tasks.page")) return new Response(null, { status: 404 });
      const before = JSON.parse(url.searchParams.get("input") ?? "{}").before as string;
      reads.push(before);
      const page = Number(before.split("-")[1]);
      return taskPageResponse(
        host,
        Array.from({ length: 25 }, (_, index) => ({
          id: pageIds[page * 25 + index]!,
          askedAt: minutesBefore(1_000 + page * 25 + index),
        })),
        { nextBefore: page < 11 ? `page-${page + 1}` : null, totalItems: 325 },
      );
    });
    try {
      await client.load();
      for (let page = 0; page < 12; page++) await client.loadEarlierTasks();
      const ids = () => client.getSnapshot().tasks?.entries.map(({ thread }) => thread.id) ?? [];
      expect(ids()).toHaveLength(325);
      expect(ids()[0]).toBe(settled[0]!.id);
      // The Host repairs the shell inline: the loaded window stays on screen and is read again.
      reads.length = 0;
      host.repairShell(settled, lists);
      expect(ids()).toHaveLength(325);
      await vi.waitFor(() =>
        expect(reads, "the loaded window was not read again").toEqual(
          Array.from({ length: 12 }, (_, page) => `page-${page}`),
        ),
      );
      await vi.waitFor(() => expect(ids()).toHaveLength(325));
    } finally {
      client.dispose();
    }
  });

  it("pages every running task past the shell's window, however many continuations", async () => {
    const shown = { ...task, id: createId("thread") };
    const host = scriptedHost({
      tasks: [shown],
      lists: { activeTaskIds: [shown.id], activeNextBefore: "active-0" },
    });
    const reads: string[] = [];
    const client = scriptedClient(host, async (input) => {
      const url = new URL(String(input));
      if (!url.pathname.endsWith("/tasks.page")) return new Response(null, { status: 404 });
      const before = JSON.parse(url.searchParams.get("input") ?? "{}").before as string;
      reads.push(before);
      const page = Number(before.split("-")[1]);
      return taskPageResponse(
        host,
        Array.from({ length: 3 }, (_, index) => ({
          id: createId("thread"),
          askedAt: minutesBefore(10 + page * 3 + index),
          status: "running" as const,
          // A Run waits on its account getting ready: the page says so beside the Thread.
          runQueued: index === 0,
        })),
        { nextBefore: page < 2 ? `active-${page + 1}` : null, totalItems: 10 },
      );
    });
    try {
      await client.load();
      await vi.waitFor(() =>
        expect(client.getSnapshot().activeTasks, "the active pages stopped early").toHaveLength(10),
      );
      expect(reads).toEqual(["active-0", "active-1", "active-2"]);
      expect(
        client.getSnapshot().activeTasks.filter(({ thread }) => thread.runQueued),
        "a continued task lost its queued-account reason",
      ).toHaveLength(3);
    } finally {
      client.dispose();
    }
  });

  it("keeps the open and active lists right as pushed rows change, move and leave, one at a time", async () => {
    const rows = Array.from({ length: 20 }, (_, index) => ({
      ...task,
      id: createId("thread"),
      status: (index % 3 === 0 ? "running" : "idle") as "running" | "idle",
      askedAt: minutesBefore(index * 2),
    }));
    const lists = {
      recentTaskIds: rows.filter(({ status }) => status !== "running").map(({ id }) => id),
      activeTaskIds: rows.filter(({ status }) => status === "running").map(({ id }) => id),
    };
    const host = scriptedHost({ tasks: rows, lists });
    const client = scriptedClient(host);
    let seed = 5;
    const next = (limit: number) => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed % limit;
    };
    const statuses = ["running", "waiting", "idle", "failed"] as const;
    type Row = Omit<(typeof rows)[number], "status" | "doneAt" | "revision"> & {
      readonly status: string;
      readonly doneAt: string | null;
      readonly revision: string;
    };
    const current = new Map<string, Row>(rows.map((row) => [row.id, row]));
    try {
      await client.load();
      for (let step = 0; step < 150; step++) {
        const id = [...current.keys()][next(current.size)]!;
        const row = current.get(id)!;
        if (current.size > 5 && next(8) === 0) {
          // Archived or deleted: the Host removes the row.
          current.delete(id);
          host.commit([{ entityKind: "task", entityId: id, operation: "remove" } as never]);
          continue;
        }
        const revision = String(10 + step);
        const status = statuses[next(statuses.length)]!;
        const changed = {
          ...row,
          revision,
          status,
          // Some changes move the task in the order, as a new ask would.
          askedAt: next(4) === 0 ? minutesBefore(next(200)) : row.askedAt,
          // Only a settled task can be Done.
          doneAt: (status === "idle" || status === "failed") && next(4) === 0 ? time : null,
        };
        current.set(id, changed);
        host.commit([upsert("task", id, changed)]);
        const snapshot = client.getSnapshot();
        const open = snapshot.tasks!.entries.map(({ thread }) => thread);
        const label = `step ${step}`;
        // Sorted in task order, with no task twice.
        for (let index = 1; index < open.length; index++)
          expect(
            open[index - 1]!.askedAt > open[index]!.askedAt ||
              (open[index - 1]!.askedAt === open[index]!.askedAt &&
                open[index - 1]!.id > open[index]!.id),
            label,
          ).toBe(true);
        // Exactly the open tasks the client holds.
        const expected = [...current.values()]
          .filter(({ doneAt }) => doneAt === null)
          .map(({ id: task }) => task)
          .sort();
        expect(open.map(({ id: task }) => task).sort(), label).toEqual(expected);
        expect(
          snapshot.activeTasks.map(({ thread }) => thread.id),
          label,
        ).toEqual(
          open
            .filter(({ status }) => status === "running" || status === "waiting")
            .map(({ id: task }) => task),
        );
      }
    } finally {
      client.dispose();
    }
  });

  it("a task page dropped for a newer cut leaves no trace in the task's state", async () => {
    const settled = Array.from({ length: 25 }, (_, index) => ({
      ...task,
      id: createId("thread"),
      status: "idle" as const,
      askedAt: minutesBefore(index),
    }));
    const lists = { recentTaskIds: settled.map(({ id }) => id), nextBefore: "page-0" };
    const host = scriptedHost({ tasks: settled, lists });
    const older = createId("thread");
    const answers: ((response: Response) => void)[] = [];
    const client = scriptedClient(host, async (input) => {
      const url = new URL(String(input));
      if (!url.pathname.endsWith("/tasks.page")) return new Response(null, { status: 404 });
      return new Promise<Response>((resolve) => answers.push(resolve));
    });
    /** The page, answered as of `asOf`: the older task at work, or settled. */
    const page = async (asOf: string, status: "running" | "idle") => {
      const response = taskPageResponse(
        host,
        [{ id: older, askedAt: minutesBefore(1_000), status }],
        { nextBefore: null, totalItems: 1 },
      );
      const body = (await response.json()) as { data: { asOfSequence: string } };
      body.data.asOfSequence = asOf;
      return Response.json(body);
    };
    try {
      await client.load();
      const loading = client.loadEarlierTasks();
      await vi.waitFor(() => expect(answers).toHaveLength(1));
      host.repairShell(settled, lists);
      // An answer read against the replaced cut, far ahead of the next: it must not be recorded.
      answers[0]!(await page("900", "running"));
      await vi.waitFor(() => expect(answers).toHaveLength(2));
      answers[1]!(await page(host.head(), "idle"));
      await loading;
      const shown = client.getSnapshot().tasks?.entries.find(({ thread }) => thread.id === older);
      expect(shown?.thread.status, "a dropped page's state outranked the current one").toBe("idle");
    } finally {
      client.dispose();
    }
  });

  it("a Load earlier in flight across a shell repair still reads to the depth asked for", async () => {
    const settled = Array.from({ length: 25 }, (_, index) => ({
      ...task,
      id: createId("thread"),
      status: "idle" as const,
      askedAt: minutesBefore(index),
    }));
    const lists = { recentTaskIds: settled.map(({ id }) => id), nextBefore: "page-0" };
    const host = scriptedHost({ tasks: settled, lists });
    const answers: ((response: Response) => void)[] = [];
    const pageIds = Array.from({ length: 100 }, () => createId("thread"));
    const page = (index: number) =>
      taskPageResponse(
        host,
        Array.from({ length: 25 }, (_, row) => ({
          id: pageIds[index * 25 + row]!,
          askedAt: minutesBefore(1_000 + index * 25 + row),
        })),
        { nextBefore: index < 3 ? `page-${index + 1}` : null, totalItems: 125 },
      );
    const client = scriptedClient(host, async (input) => {
      const url = new URL(String(input));
      if (!url.pathname.endsWith("/tasks.page")) return new Response(null, { status: 404 });
      return new Promise<Response>((resolve) => answers.push(resolve));
    });
    try {
      await client.load();
      const loading = client.loadEarlierTasks();
      await vi.waitFor(() => expect(answers).toHaveLength(1));
      host.repairShell(settled, lists);
      answers[0]!(page(0));
      // The page read before the repair is read again from the new cut, to the same depth.
      for (let index = 0; index < 2; index++) {
        await vi.waitFor(() => expect(answers.length).toBe(index + 2));
        answers[index + 1]!(page(index));
      }
      await loading;
      expect(client.getSnapshot().tasks?.entries).toHaveLength(75);
    } finally {
      client.dispose();
    }
  });

  it("Done follows pushed moves even when the first page is in flight", async () => {
    const quiet = { ...task, id: createId("thread"), status: "idle" as const };
    const older = {
      id: createId("thread"),
      askedAt: minutesBefore(500),
      doneAt: minutesBefore(400),
    };
    const host = scriptedHost({ tasks: [quiet], lists: { recentTaskIds: [quiet.id] } });
    const answers: ((response: Response) => void)[] = [];
    const client = scriptedClient(host, async (input) => {
      const url = new URL(String(input));
      if (!url.pathname.endsWith("/tasks.page")) return new Response(null, { status: 404 });
      return new Promise<Response>((resolve) => answers.push(resolve));
    });
    const done = () => Object.values(client.getSnapshot().doneTasks)[0];
    try {
      await client.load();
      const opening = client.loadDoneTasks();
      await vi.waitFor(() => expect(answers, "the Done page was never read").toHaveLength(1));
      // The task goes quietly to Done after the page's cut, before its answer arrives.
      host.commit([
        upsert("task", quiet.id, { ...quiet, revision: "2", doneAt: time, doneReason: "quiet" }),
      ]);
      answers[0]!(taskPageResponse(host, [older], { nextBefore: null, totalItems: 1 }));
      // The page from before the move is not shown: Done is read again.
      await vi.waitFor(() => expect(answers, "Done was never read again").toHaveLength(2));
      expect(done()).toBeUndefined();
      const current = [
        { id: quiet.id, askedAt: quiet.askedAt, doneAt: time, doneReason: "quiet" as const },
        older,
      ];
      answers[1]!(taskPageResponse(host, current, { nextBefore: null, totalItems: 2 }));
      await opening;
      expect(done()!.entries.find(({ thread }) => thread.id === quiet.id)?.thread.doneReason).toBe(
        "quiet",
      );

      // An edit to a Done task moves nothing.
      host.commit([
        upsert("task", older.id, {
          ...task,
          id: older.id,
          status: "idle",
          revision: "3",
          askedAt: older.askedAt,
          doneAt: older.doneAt,
          title: "Renamed",
        }),
      ]);
      expect(done()!.entries.map(({ thread }) => thread.id)).toEqual([quiet.id, older.id]);
      // A task reopened elsewhere leaves Done at once.
      host.commit([upsert("task", quiet.id, { ...quiet, revision: "4", doneAt: null })]);
      expect(done()!.entries.some(({ thread }) => thread.id === quiet.id)).toBe(false);
      expect(answers).toHaveLength(2);
    } finally {
      client.dispose();
    }
  });
  describe("marking tasks Done while the Done list is slow", () => {
    const refusal = (retryable: boolean) =>
      Response.json({
        ok: false,
        error: { code: "internal", message: "Unavailable", retryable },
      });

    /**
     * A Home with five open tasks and more in Done than one page, whose answers to Done and to its
     * list wait. The open tasks are the shell's own rows, or known from a page read past them.
     */
    async function slowDone(known: "the shell" | "a page" = "the shell") {
      const tasks = Array.from({ length: 5 }, (_, index) => ({
        ...task,
        id: createId("thread"),
        status: "idle" as const,
        askedAt: minutesBefore(100 + index),
        doneAt: null as string | null,
      }));
      const older = Array.from({ length: 50 }, (_, index) => ({
        id: createId("thread"),
        askedAt: minutesBefore(900 + index),
        doneAt: minutesBefore(400 + index),
      }));
      const inShell = known === "the shell";
      const lists = {
        recentTaskIds: inShell ? tasks.map(({ id }) => id) : [],
        nextBefore: inShell ? null : "open-1",
      };
      const host = scriptedHost({ tasks: inShell ? tasks : [], lists });
      const reads: ((response: Response) => void)[] = [];
      const commands: ((response: Response) => void)[] = [];
      const rows = () => tasks.map(({ id, askedAt, doneAt }) => ({ id, askedAt, doneAt }));
      /** The Done list as the Home holds it now. */
      const page = () =>
        taskPageResponse(host, [...rows().filter(({ doneAt }) => doneAt), ...older], {
          nextBefore: "done-1",
          totalItems: older.length,
        });
      const client = scriptedClient(host, async (input) => {
        const { pathname, searchParams } = new URL(String(input));
        if (pathname.endsWith("/commands.dispatch"))
          return new Promise<Response>((resolve) => commands.push(resolve));
        if (!pathname.endsWith("/tasks.page")) return new Response(null, { status: 404 });
        const query = JSON.parse(searchParams.get("input") ?? "{}");
        if (!query.done) return taskPageResponse(host, rows(), { nextBefore: null });
        if (query.limit === 1) return page();
        return new Promise<Response>((resolve) => reads.push(resolve));
      });
      const upserted = (at: number) =>
        upsert("task", tasks[at]!.id, {
          ...tasks[at]!,
          revision: String(Number(host.head()) + 1),
        });
      const push = (at: number, doneAt: string | null) => {
        tasks[at]!.doneAt = doneAt;
        host.commit([upserted(at)]);
      };
      /** The Home's answer to the Done or Reopen it has waited longest with. */
      const confirm = (at: number, doneAt: string | null, asOfSequence: string) => {
        tasks[at]!.doneAt = doneAt;
        commands.shift()!(
          Response.json({
            ok: true,
            data: {
              type: "thread.done.set",
              thread: detailThread({ ...tasks[at]!, doneAt: doneAt as null }).thread,
              asOfSequence,
              wasDuplicate: false,
            },
          }),
        );
      };
      /** How often each of the five is in the open list and in Done. */
      const listed = () => {
        const snapshot = client.getSnapshot();
        const open = snapshot.tasks!.entries.filter(({ thread }) => !thread.doneAt);
        const done = doneTaskList(snapshot)!.rows;
        return {
          open: tasks.map(({ id }) => open.filter(({ thread }) => thread.id === id).length),
          done: tasks.map(({ id }) => done.filter(({ threadId }) => threadId === id).length),
        };
      };
      await client.load();
      const opening = client.loadDoneTasks();
      await vi.waitFor(() => expect(reads).toHaveLength(1));
      reads.shift()!(page());
      await opening;
      await vi.waitFor(() =>
        expect(listed()).toEqual({ open: [1, 1, 1, 1, 1], done: [0, 0, 0, 0, 0] }),
      );
      const repair = () => host.repairShell(tasks, lists);
      return {
        client,
        commands,
        confirm,
        host,
        id: tasks[0]!.id,
        listed,
        older,
        page,
        push,
        reads,
        repair,
        tasks,
      };
    }

    it.each(["the shell", "a page"] as const)(
      "lists each of five known from %s once, though the one list read they share is refused",
      async (known) => {
        const home = await slowDone(known);
        vi.useFakeTimers();
        try {
          const before = home.page();
          // The last two are Done in the same instant.
          const doneAt = [5, 4, 3, 2, 2].map(minutesBefore);
          for (const { id } of home.tasks)
            void home.client.setTaskDone(id, true).catch(() => undefined);
          await vi.advanceTimersByTimeAsync(0);
          doneAt.forEach((at, index) => home.confirm(index, at, String(index + 2)));
          await vi.advanceTimersByTimeAsync(0);
          doneAt.forEach((at, index) => home.push(index, at));
          // The read under way began before the pushes: what it brings is not shown, and the one
          // after it is refused for good.
          expect(home.reads).toHaveLength(1);
          home.reads.shift()!(before);
          await vi.advanceTimersByTimeAsync(0);
          expect(home.reads).toHaveLength(1);
          home.reads.shift()!(refusal(false));
          await vi.advanceTimersByTimeAsync(60_000);
          expect(home.reads, "a refused read was asked for again").toHaveLength(0);
          expect(home.listed()).toEqual({ open: [0, 0, 0, 0, 0], done: [1, 1, 1, 1, 1] });
        } finally {
          home.client.dispose();
          vi.useRealTimers();
        }
      },
    );

    it.each(["the answer", "the push"] as const)(
      "is over with the Home's answer, and lists the task once, when %s comes first",
      async (first) => {
        const home = await slowDone();
        vi.useFakeTimers();
        try {
          const over = vi.fn();
          void home.client.setTaskDone(home.id, true).then(over);
          await vi.advanceTimersByTimeAsync(0);
          expect(home.listed().open[0], "the task left before the Home agreed").toBe(1);
          if (first === "the push") home.push(0, time);
          expect(over, "Done was over before the Home agreed").not.toHaveBeenCalled();
          home.confirm(0, time, "2");
          await vi.advanceTimersByTimeAsync(0);
          expect(over, "Done waited for the Done list").toHaveBeenCalledOnce();
          if (first === "the answer") home.push(0, time);
          for (let read = 0; read < 3; read++) {
            expect(home.listed()).toEqual({ open: [0, 1, 1, 1, 1], done: [1, 0, 0, 0, 0] });
            home.reads.splice(0).forEach((answer) => answer(home.page()));
            await vi.advanceTimersByTimeAsync(2_000);
          }
          expect(home.reads).toHaveLength(0);
        } finally {
          home.client.dispose();
          vi.useRealTimers();
        }
      },
    );

    it.each(["push", "push then repair", "repair", "detail"] as const)(
      "keeps an unavailable task out when its Done reply arrives after %s",
      async (loss) => {
        const home = await slowDone(loss === "detail" ? "the shell" : "a page");
        try {
          if (loss === "detail") {
            home.client.activateThread(home.id);
            await vi.waitFor(() => expect(home.host.details.has(home.id)).toBe(true));
          }
          const answer = home.client.setTaskDone(home.id, true);
          await vi.waitFor(() => expect(home.commands).toHaveLength(1));
          if (loss === "detail") {
            home.host.socket().deliver({
              ...home.host.details.get(home.id)!,
              type: "host.removed",
              reason: "unavailable",
            } as never);
            expect(home.client.getSnapshot().threadLookups[home.id]).toBe("missing");
          }
          if (loss === "push" || loss === "push then repair")
            home.host.commit([{ entityKind: "task", entityId: home.id, operation: "remove" }]);
          if (loss === "repair" || loss === "push then repair")
            home.host.repairShell([], { recentTaskIds: [], nextBefore: null });
          home.confirm(0, time, "1");
          await answer;
          expect(heldThread(home.client.getSnapshot(), home.id)).toBeNull();
          expect(home.listed().open[0]).toBe(0);
          expect(home.listed().done[0]).toBe(0);
        } finally {
          home.client.dispose();
        }
      },
    );

    it("takes a page-only task out of Done on Reopen before the list push", async () => {
      const home = await slowDone();
      try {
        const { id } = home.older[0]!;
        const inDone = () =>
          home.client
            .getSnapshot()
            .doneTasks[mainDoneTasks]?.entries.some(({ thread }) => thread.id === id);
        expect(inDone()).toBe(true);
        const answer = home.client.setTaskDone(id, false);
        await vi.waitFor(() => expect(home.commands).toHaveLength(1));
        const row = { ...task, id, status: "idle" as const, revision: "2" };
        home.commands.shift()!(
          Response.json({
            ok: true,
            data: {
              type: "thread.done.set",
              thread: detailThread(row).thread,
              asOfSequence: "2",
              wasDuplicate: false,
            },
          }),
        );
        await answer;
        expect(inDone()).toBe(false);
        home.host.commit([upsert("task", id, row)]);
        expect(inDone()).toBe(false);
        expect(
          home.client.getSnapshot().tasks!.entries.filter(({ thread }) => thread.id === id),
        ).toHaveLength(1);
      } finally {
        home.client.dispose();
      }
    });

    it("is over though the list cannot be read just now, and reads it again by itself", async () => {
      const home = await slowDone();
      vi.useFakeTimers();
      try {
        const over = vi.fn();
        void home.client.setTaskDone(home.id, true).then(over);
        await vi.advanceTimersByTimeAsync(0);
        home.confirm(0, time, "2");
        await vi.advanceTimersByTimeAsync(0);
        home.push(0, time);
        const elsewhere = { id: createId("thread"), askedAt: time, doneAt: time };
        // The push had this read start over once; the one after it fails.
        home.reads.shift()!(home.page());
        await vi.advanceTimersByTimeAsync(0);
        home.reads.shift()!(refusal(true));
        await vi.advanceTimersByTimeAsync(0);
        expect(over).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(2_000);
        expect(home.reads).toHaveLength(1);
        home.older.unshift(elsewhere);
        home.reads.shift()!(home.page());
        await vi.advanceTimersByTimeAsync(0);
        expect(home.listed().done).toEqual([1, 0, 0, 0, 0]);
        const done = home.client.getSnapshot().doneTasks[mainDoneTasks]!.entries;
        expect(done.map(({ thread }) => thread.id)).toContain(elsewhere.id);
      } finally {
        home.client.dispose();
        vi.useRealTimers();
      }
    });

    it.each(["reopened at once", "reopened by an agent's report"] as const)(
      "leaves the task open, not in Done, when it is %s before the list answers",
      async (how) => {
        const home = await slowDone();
        vi.useFakeTimers();
        const open = { open: [1, 1, 1, 1, 1], done: [0, 0, 0, 0, 0] };
        try {
          const over = vi.fn();
          void home.client.setTaskDone(home.id, true).then(over);
          await vi.advanceTimersByTimeAsync(0);
          home.confirm(0, time, "2");
          await vi.advanceTimersByTimeAsync(0);
          expect(over).toHaveBeenCalledOnce();
          // The Home read the list for this answer before the task was reopened.
          const stale = home.page();
          home.push(0, time);
          if (how === "reopened at once") {
            void home.client.setTaskDone(home.id, false).then(over);
            await vi.advanceTimersByTimeAsync(0);
            home.confirm(0, null, "3");
            await vi.advanceTimersByTimeAsync(0);
            expect(over).toHaveBeenCalledTimes(2);
          }
          home.push(0, null);
          expect(home.listed()).toEqual(open);
          home.reads.shift()!(stale);
          for (let read = 0; read < 3; read++) {
            await vi.advanceTimersByTimeAsync(2_000);
            expect(home.listed()).toEqual(open);
            home.reads.splice(0).forEach((answer) => answer(home.page()));
          }
        } finally {
          home.client.dispose();
          vi.useRealTimers();
        }
      },
    );

    it("keeps a Done task listed once through a second push and a repair, until it is reopened", async () => {
      const home = await slowDone();
      vi.useFakeTimers();
      const once = { open: [0, 1, 1, 1, 1], done: [1, 0, 0, 0, 0] };
      try {
        void home.client.setTaskDone(home.id, true).catch(() => undefined);
        await vi.advanceTimersByTimeAsync(0);
        home.confirm(0, time, "2");
        await vi.advanceTimersByTimeAsync(0);
        home.push(0, time);
        expect(home.listed()).toEqual(once);
        home.push(0, time);
        expect(home.listed()).toEqual(once);
        home.repair();
        expect(home.listed()).toEqual(once);
        for (let read = 0; read < 3; read++) {
          home.reads.splice(0).forEach((answer) => answer(home.page()));
          await vi.advanceTimersByTimeAsync(2_000);
          expect(home.listed()).toEqual(once);
        }
        expect(home.reads).toHaveLength(0);
        home.push(0, null);
        expect(home.listed()).toEqual({ open: [1, 1, 1, 1, 1], done: [0, 0, 0, 0, 0] });
      } finally {
        home.client.dispose();
        vi.useRealTimers();
      }
    });
  });

  it("applies moves across a partial Done page without a count-only read", async () => {
    const held = Array.from({ length: 50 }, (_, index) => ({
      id: createId("thread"),
      askedAt: minutesBefore(500 + index),
      doneAt: minutesBefore(400 + index),
    }));
    const offPage = { ...task, id: createId("thread"), status: "idle" as const };
    const host = scriptedHost({ tasks: [task], lists: { recentTaskIds: [task.id] } });
    const page = vi.fn(() =>
      taskPageResponse(host, held, { nextBefore: "done-1", totalItems: 60 }),
    );
    const client = scriptedClient(host, async (input) =>
      new URL(String(input)).pathname.endsWith("/tasks.page")
        ? page()
        : new Response(null, { status: 404 }),
    );
    const done = () => Object.values(client.getSnapshot().doneTasks)[0]!;
    try {
      await client.load();
      await client.loadDoneTasks();
      expect(page).toHaveBeenCalledOnce();
      vi.useFakeTimers();
      // Past the page, previous membership is unknown.
      host.commit([upsert("task", offPage.id, { ...offPage, revision: "2", doneAt: null })]);
      host.commit([
        { entityKind: "task", entityId: createId("thread"), operation: "remove" } as never,
      ]);
      expect(done().entries).toHaveLength(50);
      host.commit([
        upsert("task", offPage.id, {
          ...offPage,
          revision: "3",
          doneAt: time,
          doneReason: "quiet",
        }),
      ]);
      expect(done().entries[0]!.thread.id).toBe(offPage.id);
      host.commit([
        upsert("task", held[1]!.id, {
          ...task,
          id: held[1]!.id,
          status: "idle",
          revision: "4",
          askedAt: held[1]!.askedAt,
          doneAt: null,
        }),
      ]);
      expect(done().entries.some(({ thread }) => thread.id === held[1]!.id)).toBe(false);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(page).toHaveBeenCalledOnce();
      expect(done().window.nextBefore).toBe("done-1");
    } finally {
      client.dispose();
    }
  });

  it("keeps Done's count from its first page; a continuation does not carry one", async () => {
    const host = scriptedHost({ tasks: [task], lists: { recentTaskIds: [task.id] } });
    const rows = Array.from({ length: 3 }, (_, index) => ({
      id: createId("thread"),
      askedAt: minutesBefore(500 + index),
      doneAt: minutesBefore(400 + index),
    }));
    const client = scriptedClient(host, async (input) => {
      const url = new URL(String(input));
      if (!url.pathname.endsWith("/tasks.page")) return new Response(null, { status: 404 });
      const before = JSON.parse(url.searchParams.get("input") ?? "{}").before as string | undefined;
      return before
        ? taskPageResponse(host, rows.slice(2), { nextBefore: null })
        : taskPageResponse(host, rows.slice(0, 2), { nextBefore: "page-1", totalItems: 3 });
    });
    const done = () => Object.values(client.getSnapshot().doneTasks)[0];
    try {
      await client.load();
      await client.loadDoneTasks();
      await vi.waitFor(() => expect(done()?.entries).toHaveLength(3));
      expect(done()!.window.totalItems).toBe(3);
    } finally {
      client.dispose();
    }
  });

  it("resumes an unfinished loadEarlierDoneTasks read after a socket disconnect on the same shell cut", async () => {
    const host = scriptedHost({ tasks: [task], lists: { recentTaskIds: [task.id] } });
    const firstPage = Array.from({ length: 50 }, (_, index) => ({
      id: createId("thread"),
      askedAt: minutesBefore(100 + index),
      doneAt: minutesBefore(50 + index),
    }));
    const secondPage = Array.from({ length: 10 }, (_, index) => ({
      id: createId("thread"),
      askedAt: minutesBefore(300 + index),
      doneAt: minutesBefore(250 + index),
    }));
    let stalledSignal: AbortSignal | undefined;
    let continuationCalls = 0;
    const client = scriptedClient(host, async (input, init) => {
      const url = new URL(String(input));
      if (!url.pathname.endsWith("/tasks.page")) return new Response(null, { status: 404 });
      const before = JSON.parse(url.searchParams.get("input") ?? "{}").before as string | undefined;
      if (!before) {
        return taskPageResponse(host, firstPage, { nextBefore: "done-1", totalItems: 60 });
      }
      continuationCalls += 1;
      if (continuationCalls === 1) {
        stalledSignal = init?.signal ?? undefined;
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
            once: true,
          });
        });
      }
      return taskPageResponse(host, secondPage, { nextBefore: null });
    });
    const done = () => Object.values(client.getSnapshot().doneTasks)[0];
    try {
      await client.load();
      await client.loadDoneTasks();
      expect(done()!.entries).toHaveLength(50);
      // User requests older Done rows; socket drops mid-read and reconnects on the same cut.
      void client.loadEarlierDoneTasks();
      await vi.waitFor(() => expect(continuationCalls).toBe(1));
      client.connection.retry();
      await client.load();
      expect(stalledSignal?.aborted).toBe(true);
      await vi.waitFor(() => expect(done()!.entries).toHaveLength(60));
      expect(continuationCalls).toBe(2);
    } finally {
      client.dispose();
    }
  });
});

test("after a repair the reader reads again the latest page, its loaded overlay pages and the queue tail", async () => {
  const f = fixture();
  f.syncShell();
  const base = f.detailSnapshot();
  f.stream.receive({
    ...base,
    snapshot: { ...base.snapshot, nextBefore: null, overlayCursors: { requests: "more" } },
  });
  f.stream.receive({ ...f.address, type: "host.synchronized", throughSequence: "1" });
  const request = (id: string) => ({
    id,
    revision: "1",
    status: "pending",
    kind: "person.question",
    title: "Question",
    threadId,
  });
  const extra = createId("request");
  const missing = createId("message");
  const rpc = {
    "thread.overlays.page": vi.fn(async () => ({
      ok: true,
      data: {
        threadId,
        nodeId: null,
        kind: "requests",
        revision: "1",
        entries: [request(extra)],
        next: null,
      },
    })),
    "thread.items.page": vi.fn(async () => ({
      ok: true,
      data: {
        kind: "page",
        threadId,
        nodeId: null,
        revision: "2",
        items: [item],
        hasMore: false,
        nextBefore: null,
        nextAfter: null,
      },
    })),
    "thread.inputQueue.get": vi.fn(async () => ({
      ok: true,
      data: { threadId, revision: "2", paused: false, steerRunId: null, items: [] },
    })),
    "thread.requests.list": vi.fn(async () => ({
      ok: true,
      data: { threadId, reviewedRevisions: {}, requests: [] },
    })),
  } as unknown as import("@opensteer/protocol").HostApiClient;
  const reader = new ScopedThreadReader(f.detail, rpc, new TranscriptBodies());
  try {
    await reader.loadMoreOverlays("requests");
    expect(f.detail.transcript.getSnapshot().snapshot?.pendingRequests.map(({ id }) => id)).toEqual(
      [extra],
    );
    // The Host's repair replaces the tail cut and its queue had no room for one entry.
    f.stream.receive({
      ...base,
      throughSequence: "2",
      snapshot: {
        ...base.snapshot,
        nextBefore: null,
        overlayCursors: { requests: "more" },
        queue: { revision: "2", runs: [], paused: false, steerRunId: null, inputs: [missing] },
        inputQueue: [],
      },
    });
    expect(f.detail.transcript.getSnapshot().snapshot?.pendingRequests).toEqual([]);
    await vi.waitFor(() => {
      expect(rpc["thread.overlays.page"]).toHaveBeenCalledTimes(2);
      expect(rpc["thread.inputQueue.get"]).toHaveBeenCalledTimes(1);
    });
    expect(rpc["thread.items.page"]).not.toHaveBeenCalled();
  } finally {
    reader.dispose();
  }
});

test("repeated live text frames leave the projected transcript unchanged until the card moves", () => {
  const f = fixture();
  f.syncShell();
  f.syncDetail();
  const reader = new ScopedThreadReader(
    f.detail,
    {} as import("@opensteer/protocol").HostApiClient,
    new TranscriptBodies(),
  );
  const changed = vi.fn();
  const unsubscribe = reader.subscribe(changed);
  const messageId = createId("message");
  const attemptId = createId("runAttempt");
  const card = { ...item, id: messageId, messageId, attemptId, position: "2", view: {} };
  const frame = (text: string, position = card.position, revision = card.revision) => ({
    ...f.address,
    type: "host.live",
    handle: 1,
    liveBootId: boot,
    runId,
    attemptId,
    bindingGeneration: 1,
    streamId: "reply",
    itemId: card.id,
    afterSequence: "1",
    item: { ...card, position, revision },
    update: { operation: "replace", offset: 0, totalLength: text.length, text, incomplete: false },
  });
  const boot = crypto.randomUUID();
  try {
    expect(f.stream.receive(frame("A"))).toBe(true);
    const drawn = reader.getSnapshot();
    const textChanged = vi.fn();
    const releaseText = f.detail.text.subscribe(card.id, textChanged);
    expect(f.stream.receive(frame("A reply", "2", "2"))).toBe(true);
    expect(reader.getSnapshot()).toBe(drawn);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(textChanged).toHaveBeenCalledOnce();
    expect(f.detail.text.get(card.id)?.text).toBe("A reply");
    releaseText();
    expect(f.stream.receive(frame("A longer reply", "3"))).toBe(true);
    expect(changed).toHaveBeenCalledTimes(2);
    expect(f.detail.transcript.getSnapshot().liveItems.get(card.id)?.position).toBe("3");
  } finally {
    unsubscribe();
    reader.dispose();
  }
});

test.each([2, 3])(
  "prefetch leaves the last slot free and yields immediately with %i readers",
  (count) => {
    const f = fixture();
    f.stream.select(undefined);
    f.syncShell("idle");
    const readers = Array.from({ length: 4 }, () => ({
      kind: "thread" as const,
      threadId: createId("thread"),
    }));
    const release = readers.slice(0, count).map((scope) => f.stream.observe(scope));
    try {
      f.stream.prefetchThread(threadScope);
      expect(Boolean(f.stream.peekDetail(threadScope)?.slot)).toBe(count === 2);
      for (const scope of readers.slice(count)) {
        release.push(f.stream.observe(scope));
        expect(f.stream.peekDetail(threadScope)?.slot).toBeUndefined();
      }
      expect(readers.every((scope) => f.stream.peekDetail(scope)?.slot)).toBe(true);
    } finally {
      for (const stop of release) stop();
      f.stream.clear(false);
    }
  },
);

test("opening a task during prefetch keeps the in-flight subscription until the reader leaves", () => {
  const f = fixture();
  f.stream.select(undefined);
  f.syncShell("idle");
  f.sent.length = 0;
  f.stream.prefetchThread(threadScope);
  f.stream.select(threadScope);
  expect(f.sent.map(({ type }) => type)).toEqual(["client.subscribe"]);
  f.stream.select(undefined);
  expect(f.sent.map(({ type }) => type)).toEqual(["client.subscribe", "client.unsubscribe"]);
  f.stream.clear(false);
});

test("prefetch never asks a running task's Runner for held text", () => {
  const f = fixture();
  f.stream.select(undefined);
  f.syncShell();
  f.sent.length = 0;
  f.stream.prefetchThread(threadScope);
  expect(f.sent).toEqual([]);
  f.stream.clear(false);
});

test("prefetch needs a live list, holds one subscription and releases it on timeout or disconnect", () => {
  vi.useFakeTimers();
  const f = fixture();
  f.stream.select(undefined);
  f.sent.length = 0;
  f.stream.prefetchThread(threadScope);
  expect(f.sent).toEqual([]);
  f.syncShell("idle");
  f.sent.length = 0;
  f.stream.prefetchThread({ kind: "thread", threadId: createId("thread") });
  expect(f.sent).toEqual([]);
  f.stream.prefetchThread(threadScope);
  f.stream.prefetchThread(threadScope);
  expect(f.sent.map(({ type }) => type)).toEqual(["client.subscribe"]);
  vi.advanceTimersByTime(5_000);
  expect(f.sent.map(({ type }) => type)).toEqual(["client.subscribe", "client.unsubscribe"]);
  f.stream.prefetchThread(threadScope);
  const pending = f.stream.peekDetail(threadScope)!;
  expect(pending.observers).toBe(1);
  f.stream.disconnect();
  expect(pending.observers).toBe(0);
  f.stream.prefetchThread(threadScope);
  expect(f.stream.peekDetail(threadScope)).toBeUndefined();
});

test("warms one disk checkpoint on press-in and reuses it when the task opens", async () => {
  const cache = createPersonalStreamCache(memoryCheckpointStorage());
  const checkpoint = Promise.withResolvers<PersonalStreamCheckpoint | null>();
  const load = vi.spyOn(cache, "load").mockReturnValue(checkpoint.promise);
  const stream = new ScopedPersonalStream(cache);
  const sent: ScopedClientMessage[] = [];
  stream.attach((frame) => sent.push(frame));
  const { generation } = sent[0] as Extract<ScopedClientMessage, { type: "client.attach" }>;
  const f = fixture();
  const snapshot = { ...f.shellSnapshot(), generation };
  expect(stream.receive(snapshot)).toBe(true);
  expect(
    stream.receive({
      scope: shellScope,
      subscriptionId: "shell",
      type: "host.synchronized",
      generation,
      throughSequence: "1",
    }),
  ).toBe(true);
  const key = {
    deploymentId,
    viewerId,
    epoch,
    scopeKey: scopeKey(threadScope),
    format: personalCacheFormat,
  } as const;
  stream.warmThreadCheckpoint({ kind: "thread", threadId: createId("thread") });
  expect(load).not.toHaveBeenCalled();
  stream.warmThreadCheckpoint(threadScope);
  stream.warmThreadCheckpoint(threadScope);
  expect(load).toHaveBeenCalledExactlyOnceWith(key);
  expect(stream.peekDetail(threadScope)).toBeUndefined();
  expect(sent.some(({ type }) => type === "client.subscribe")).toBe(false);

  stream.select(threadScope);
  checkpoint.resolve({
    kind: "detail",
    folded: true,
    scope: key,
    cursor: {
      deploymentId,
      viewerId,
      epoch,
      scopeKey: key.scopeKey,
      afterSequence: SequenceSchema.parse("1"),
    },
    state: f.detailSnapshot().snapshot as Extract<
      PersonalStreamCheckpoint,
      { kind: "detail" }
    >["state"],
  });
  await vi.waitFor(() =>
    expect(sent.find(({ type }) => type === "client.subscribe")).toMatchObject({
      scope: threadScope,
      cursor: { scopeKey: key.scopeKey, afterSequence: "1" },
    }),
  );
  expect(load).toHaveBeenCalledOnce();
  expect(stream.peekDetail(threadScope)?.transcript.getSnapshot().items.get(item.id)).toEqual(item);
  stream.clear(false);
});

test("a stream sent again after a live reset replaces the text already held", () => {
  const f = fixture();
  f.syncShell();
  f.syncDetail();
  const attempt = createId("runAttempt");
  const frame = (update: object) => ({
    ...f.address,
    type: "host.live" as const,
    liveBootId: "00000000-0000-4000-8000-000000000001",
    runId,
    attemptId: attempt,
    bindingGeneration: 1,
    handle: 9,
    streamId: "reply",
    itemId: "live-reply",
    afterSequence: "1",
    update,
  });
  f.stream.receive(frame({ operation: "append", text: "Hello", offset: 0, totalLength: 5 }));
  // Frames were dropped under pressure; the Host sends the whole open stream again.
  const resent = "Hello, the rest of the reply";
  f.stream.receive(
    frame({
      operation: "replace",
      text: resent,
      offset: 0,
      totalLength: resent.length,
      incomplete: false,
    }),
  );
  expect(f.detail.text.get("live-reply")?.text).toBe(resent);
  // The same text sent once more changes nothing and asks for nothing.
  const sent = f.sent.length;
  f.stream.receive(
    frame({
      operation: "replace",
      text: resent,
      offset: 0,
      totalLength: resent.length,
      incomplete: false,
    }),
  );
  expect(f.detail.text.get("live-reply")?.text).toBe(resent);
  f.stream.receive(
    frame({
      operation: "append",
      text: "!",
      offset: resent.length,
      totalLength: resent.length + 1,
    }),
  );
  expect(f.detail.text.get("live-reply")?.text).toBe(`${resent}!`);
  expect(f.sent.slice(sent).some((message) => message.type === "client.live.resync")).toBe(false);
});

test("an answered secret form is sent and never kept in the client's state", async () => {
  const host = scriptedHost();
  const commands: unknown[] = [];
  const client = scriptedClient(host, async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/commands.dispatch")) {
      commands.push(JSON.parse(String(init?.body)));
      return Response.json({ ok: true, data: { type: "request.respond", wasDuplicate: false } });
    }
    return new Response(null, { status: 404 });
  });
  try {
    client.activateThread(threadId);
    await client.load();
    await client.dispatch({
      idempotencyKey: "request-secret:test",
      ...decisionForTest({ id: requestId, reviewedRevision: "1" }),
      response: { answers: { token: ["do-not-retain"] }, kind: "form" },
      type: "request.respond",
    });
    expect(JSON.stringify(commands)).toContain("do-not-retain");
    expect(JSON.stringify(client.getSnapshot())).not.toContain("do-not-retain");
    expect(JSON.stringify(client.getThreadTranscript(threadId)?.getSnapshot())).not.toContain(
      "do-not-retain",
    );
  } finally {
    client.dispose();
  }
});

describe("reads that race a repair", () => {
  /** A synced detail whose queue lists `inputs`, with `entries` carried, and an overlay cursor. */
  function racing(inputs: string[], entries: string[]) {
    const f = fixture();
    f.syncShell();
    const base = f.detailSnapshot();
    const cut = (throughSequence: string, extra: object = {}) => ({
      ...base,
      throughSequence,
      snapshot: {
        ...base.snapshot,
        nextBefore: null,
        overlayCursors: { tools: "tools-1" },
        queue: {
          revision: throughSequence,
          runs: [],
          paused: true,
          steerRunId: null,
          inputs: inputs as never[],
        },
        inputQueue: entries.map((id) => waitingEntry(id, `v${throughSequence}`)),
        ...extra,
      },
    });
    f.stream.receive(cut("1"));
    f.stream.receive({ ...f.address, type: "host.synchronized", throughSequence: "1" });
    return { ...f, cut };
  }
  function waitingEntry(id: string, preview: string, canSteer = false) {
    return {
      message: {
        id,
        revision: 0,
        author: { kind: "human", principalId: viewerId, displayName: "Owner" },
        createdAt: time,
        preview,
        truncated: false,
      },
      input: { messageId: id, state: "pending", queueRank: "1" },
      ask: null,
      canEdit: true,
      canCancel: true,
      canMove: true,
      canSteer,
      lease: null,
    } as never;
  }
  const held = <T>() => {
    const answers: ((value: T) => void)[] = [];
    const fn = vi.fn((_input: unknown) => new Promise<T>((resolve) => answers.push(resolve)));
    return { fn, answers };
  };

  it("a queue read taken before a repair installs nothing, and the current cut is read again", async () => {
    const head = createId("message");
    const tail = createId("message");
    const f = racing([head, tail], [head]);
    const queue = held<unknown>();
    const reader = new ScopedThreadReader(
      f.detail,
      { "thread.inputQueue.get": queue.fn } as never,
      new TranscriptBodies(),
    );
    try {
      await vi.waitFor(() => expect(queue.fn).toHaveBeenCalledTimes(1));
      // Another device steers the tail; the Host repairs with a cut that still omits it.
      f.stream.receive(f.cut("2"));
      const answer = (preview: string, canSteer: boolean) => ({
        ok: true,
        data: {
          threadId,
          revision: "2",
          paused: true,
          steerRunId: null,
          items: [waitingEntry(head, preview), waitingEntry(tail, preview, canSteer)],
        },
      });
      queue.answers[0]!(answer("old", false));
      await vi.waitFor(() =>
        expect(queue.fn, "the current cut's tail was never read").toHaveBeenCalledTimes(2),
      );
      expect(f.detail.transcript.getSnapshot().queueEntries.has(tail)).toBe(false);
      queue.answers[1]!(answer("new", true));
      await vi.waitFor(() =>
        expect(reader.getSnapshot().inputQueue?.items.at(-1)?.canSteer).toBe(true),
      );
    } finally {
      reader.dispose();
    }
  });

  it("a queue read answered as of an earlier cut than the one installed is not installed, and is read again", async () => {
    vi.useFakeTimers();
    const head = createId("message");
    const tail = createId("message");
    const f = racing([head, tail], [head]);
    f.stream.receive(f.cut("2"));
    const queue = held<unknown>();
    const reader = new ScopedThreadReader(
      f.detail,
      { "thread.inputQueue.get": queue.fn } as never,
      new TranscriptBodies(),
    );
    const answer = (asOfSequence: string) => ({
      ok: true,
      data: {
        threadId,
        revision: asOfSequence,
        asOfSequence,
        paused: true,
        steerRunId: null,
        items: [waitingEntry(head, "v"), waitingEntry(tail, `as of ${asOfSequence}`)],
      },
    });
    try {
      await vi.waitFor(() => expect(queue.fn).toHaveBeenCalledTimes(1));
      queue.answers[0]!(answer("1"));
      await vi.advanceTimersByTimeAsync(0);
      expect(f.detail.transcript.getSnapshot().queueEntries.has(tail)).toBe(false);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(queue.fn, "the stale queue was never read again").toHaveBeenCalledTimes(2);
      queue.answers[1]!(answer("2"));
      await vi.advanceTimersByTimeAsync(0);
      expect(reader.getSnapshot().inputQueue?.items.at(-1)?.message.preview).toBe("as of 2");
    } finally {
      reader.dispose();
    }
  });

  it("two queue reads each overtaken by a repair install nothing; the third, current, fills the tail", async () => {
    const head = createId("message");
    const tail = createId("message");
    const f = racing([head, tail], [head]);
    const queue = held<unknown>();
    const reader = new ScopedThreadReader(
      f.detail,
      { "thread.inputQueue.get": queue.fn } as never,
      new TranscriptBodies(),
    );
    const answer = (preview: string, revision: string) => ({
      ok: true,
      data: {
        threadId,
        revision,
        asOfSequence: revision,
        paused: true,
        steerRunId: null,
        items: [waitingEntry(head, preview), waitingEntry(tail, preview)],
      },
    });
    try {
      await vi.waitFor(() => expect(queue.fn).toHaveBeenCalledTimes(1));
      f.stream.receive(f.cut("2"));
      queue.answers[0]!(answer("first", "1"));
      await vi.waitFor(() => expect(queue.fn).toHaveBeenCalledTimes(2));
      // Overtaken again before it answers.
      f.stream.receive(f.cut("3"));
      queue.answers[1]!(answer("second", "2"));
      await vi.waitFor(() => expect(queue.fn).toHaveBeenCalledTimes(3));
      expect(f.detail.transcript.getSnapshot().queueEntries.has(tail)).toBe(false);
      queue.answers[2]!(answer("third", "3"));
      await vi.waitFor(() =>
        expect(reader.getSnapshot().inputQueue?.items.at(-1)?.message.preview).toBe("third"),
      );
    } finally {
      reader.dispose();
    }
  });

  it("an overlay page in flight across a repair still leaves the loaded pages read again", async () => {
    const f = racing([], []);
    const pages = held<unknown>();
    const reader = new ScopedThreadReader(
      f.detail,
      { "thread.overlays.page": pages.fn } as never,
      new TranscriptBodies(),
    );
    const tool = (id: string) => ({
      ...item,
      kind: "tool",
      id,
      toolCallId: id,
      step: { kind: "other", effect: "write" } as const,
      messageId: undefined,
      view: { status: "running" },
    });
    const page = (id: string) => ({
      ok: true,
      data: {
        threadId,
        nodeId: null,
        kind: "tools",
        revision: "1",
        entries: [tool(id)],
        next: null,
      },
    });
    try {
      expect(reader.getSnapshot()).not.toHaveProperty("moreTools");
      await vi.waitFor(() => expect(pages.fn).toHaveBeenCalledTimes(1));
      f.stream.receive(f.cut("2"));
      pages.answers[0]!(page("stale"));
      await vi.waitFor(() =>
        expect(pages.fn, "the loaded page was never read again").toHaveBeenCalledTimes(2),
      );
      pages.answers[1]!(page("current"));
      await vi.waitFor(() =>
        expect(f.detail.transcript.getSnapshot().activeIds.has("current")).toBe(true),
      );
      const ids = [...f.detail.transcript.getSnapshot().activeIds];
      expect(ids).toEqual(["current"]);
    } finally {
      reader.dispose();
    }
  });

  it("finishes loading live tools after a stale cursor, without resurrecting a hidden call that just ended", async () => {
    const f = racing([], []);
    const pages = held<unknown>();
    const reader = new ScopedThreadReader(
      f.detail,
      { "thread.overlays.page": pages.fn } as never,
      new TranscriptBodies(),
    );
    const { messageId: _messageId, ...base } = item;
    const tool = (id: string, position: string): TranscriptItem => ({
      ...base,
      kind: "tool",
      position,
      id,
      toolCallId: id,
      step: { kind: "other", effect: "read" },
      view: { status: "running" },
    });
    const hidden = tool("tool:hidden", "2");
    const live = tool("tool:live", "3");
    const page = (entries: TranscriptItem[], next: string | null) => ({
      ok: true,
      data: { threadId, nodeId: null, kind: "tools", revision: "1", entries, next },
    });
    try {
      expect(pages.fn).toHaveBeenCalledOnce();
      pages.answers[0]!({
        ok: false,
        error: { code: "conflict", message: "The selected content changed.", retryable: true },
      });
      await vi.waitFor(() => expect(pages.fn).toHaveBeenCalledTimes(2));
      expect(pages.fn.mock.calls[1]![0]).not.toHaveProperty("cursor");
      pages.answers[1]!(page([live], "tools-2"));
      await vi.waitFor(() => expect(pages.fn).toHaveBeenCalledTimes(3));
      expect(pages.fn.mock.calls[2]![0]).toMatchObject({ cursor: "tools-2" });
      expect(
        f.stream.receive({
          ...f.address,
          type: "host.changes",
          fromSequence: "1",
          throughSequence: "2",
          changes: [
            {
              entityId: hidden.id,
              entityKind: "item",
              ordinal: 0,
              operation: "upsert",
              sequence: "2",
              value: { ...hidden, revision: "2", completedAt: time, view: { status: "stopped" } },
            },
          ],
        }),
      ).toBe(true);
      pages.answers[2]!(page([hidden], null));
      await vi.waitFor(() =>
        expect(f.detail.transcript.getSnapshot().snapshot?.overlayCursors?.tools).toBeUndefined(),
      );
      expect([...f.detail.transcript.getSnapshot().activeIds]).toEqual([live.id]);
      expect(f.detail.transcript.checkpoint()?.overlayCursors?.tools).toBeUndefined();
      expect(pages.fn).toHaveBeenCalledTimes(3);
    } finally {
      reader.dispose();
    }
  });

  it("a targeted earlier load overtaken by a repair lands in the new cut, and a newer load wins", async () => {
    const f = racing([], []);
    f.stream.receive(f.cut("1", { nextBefore: cursor }));
    const pages = held<unknown>();
    const reader = new ScopedThreadReader(
      f.detail,
      { "thread.items.page": pages.fn } as never,
      new TranscriptBodies(),
    );
    const target = { ...item, id: createId("message"), position: "0" };
    target.messageId = target.id as never;
    const later = { ...item, id: createId("message"), position: "-1" };
    later.messageId = later.id as never;
    const page = (found: TranscriptItem) => ({
      ok: true,
      data: {
        kind: "page",
        threadId,
        nodeId: null,
        revision: "2",
        items: [found],
        hasMore: false,
        nextBefore: null,
      },
    });
    try {
      const jump = reader.loadEarlier({ throughItemId: target.messageId });
      await vi.waitFor(() => expect(pages.fn).toHaveBeenCalledTimes(1));
      f.stream.receive(f.cut("2", { nextBefore: cursor }));
      pages.answers[0]!(page(target));
      await vi.waitFor(() => expect(pages.fn).toHaveBeenCalledTimes(2));
      pages.answers[1]!(page(target));
      await expect(jump).resolves.toBe(true);
      expect(f.detail.transcript.getSnapshot().items.has(target.id)).toBe(true);

      // A repair resets to the tail; starting a load and superseding it lets only the newer call win.
      f.stream.receive(f.cut("3", { nextBefore: cursor }));
      const first = reader.loadEarlier({ throughItemId: target.messageId });
      await vi.waitFor(() => expect(pages.fn).toHaveBeenCalledTimes(3));
      const second = reader.loadEarlier({ throughItemId: later.messageId });
      pages.answers[2]!(page(target));
      await vi.waitFor(() => expect(pages.fn).toHaveBeenCalledTimes(4));
      pages.answers[3]!(page(later));
      await expect(first).resolves.toBe(false);
      await expect(second).resolves.toBe(true);
      expect(f.detail.transcript.getSnapshot().items.has(later.id)).toBe(true);
      expect(f.detail.transcript.getSnapshot().items.has(target.id)).toBe(false);
    } finally {
      reader.dispose();
    }
  });
});

describe("live replies after reading earlier messages", () => {
  function replies(status: "running" | "completed") {
    const f = fixture();
    f.syncShell();
    const attemptId = createId("runAttempt");
    const alpha = createId("message");
    const beta = createId("message");
    const throughSequence = status === "completed" ? "6" : "2";
    const run = {
      id: `run:${runId}`,
      kind: "run",
      runId,
      attemptId,
      nodeId: null,
      position: "1",
      revision: status === "completed" ? "5" : "1",
      isTurnStart: false,
      createdAt: time,
      view: { status },
    };
    // The window holds the Run card, but the first reply is on the preceding page.
    const cut = f.detailSnapshot([{ ...item, position: "3" }]);
    expect(
      f.stream.receive({
        ...cut,
        throughSequence,
        snapshot: {
          ...cut.snapshot,
          runs: [run],
          nextBefore: { ...cursor, beforePosition: "3" },
        },
      }),
    ).toBe(true);
    expect(f.stream.receive({ ...f.address, type: "host.synchronized", throughSequence })).toBe(
      true,
    );

    const reply = (id: typeof messageId, revision: string) => ({
      ...item,
      id,
      messageId: id,
      messageKind: "assistant" as const,
      attemptId,
      position: id === alpha ? "2" : "4",
      revision,
      view: {},
    });
    const revision = status === "completed" ? "4" : "2";
    const rpc = {
      "thread.items.page": async () => ({
        ok: true,
        data: {
          kind: "page",
          threadId,
          nodeId: null,
          revision,
          items: [{ ...reply(alpha, revision), text: "Alpha done." }],
          hasMore: false,
          nextBefore: null,
          nextAfter: null,
        },
      }),
    } as unknown as import("@opensteer/protocol").HostApiClient;
    const reader = new ScopedThreadReader(f.detail, rpc, new TranscriptBodies());
    const liveBootId = crypto.randomUUID();
    const live = (id: typeof messageId, afterSequence: string, text: string | null) => {
      const frame = {
        ...f.address,
        type: "host.live",
        handle: id === alpha ? 1 : 2,
        liveBootId,
        runId,
        attemptId,
        bindingGeneration: 1,
        streamId: id,
        itemId: id,
        afterSequence,
      };
      expect(
        f.stream.receive(
          text === null
            ? { ...frame, update: { operation: "close" } }
            : {
                ...frame,
                item: reply(id, afterSequence),
                update: { operation: "append", offset: 0, text, totalLength: text.length },
              },
        ),
      ).toBe(true);
    };
    return { alpha, beta, live, reader, text: f.detail.text };
  }

  it("drops late text for a final reply and streams the next reply of the same Run", async () => {
    const { alpha, beta, live, reader, text } = replies("running");
    try {
      expect(await reader.loadEarlier()).toBe(true);
      live(alpha, "1", "Alpha ");
      expect(text.get(alpha)).toBeUndefined();
      live(beta, "2", "Beta");
      expect(text.get(beta)?.text).toBe("Beta");
      expect(reader.getSnapshot().entries).toMatchObject([
        { kind: "run", status: "running" },
        { id: alpha, body: "Alpha done." },
        { id: item.id },
        { id: beta, streaming: true },
      ]);
    } finally {
      reader.dispose();
    }
  });

  it("does not reopen an ended Run's stream when history supplies an older reply", async () => {
    const { alpha, beta, live, reader, text } = replies("completed");
    try {
      // The Home closes each stream at Run end, even if this client missed its text.
      live(beta, "5", null);
      expect(await reader.loadEarlier()).toBe(true);
      live(beta, "6", "late");
      expect(text.get(beta)).toBeUndefined();
      expect(reader.getSnapshot().entries).toMatchObject([
        { kind: "run", status: "completed" },
        { id: alpha, body: "Alpha done." },
        { id: item.id },
      ]);
    } finally {
      reader.dispose();
    }
  });
});

test("a repair snapshot retires stale live text for finalized items and checkpoint packs oversized live windows by bytes", () => {
  const f = fixture();
  f.syncShell();
  f.syncDetail();
  const replyId = createId("message");
  f.stream.receive({
    type: "host.live",
    subscriptionId: f.address.subscriptionId,
    generation: f.address.generation,
    handle: 1,
    scope: f.detail.scope,
    liveBootId: crypto.randomUUID(),
    runId: createId("run"),
    attemptId: createId("runAttempt"),
    bindingGeneration: 1,
    itemId: replyId,
    streamId: replyId,
    afterSequence: "1",
    update: {
      operation: "replace",
      offset: 0,
      totalLength: 10,
      text: "partial...",
      incomplete: false,
    },
  });
  expect(f.detail.text.get(replyId)?.text).toBe("partial...");

  // Repair snapshot delivers the finalized message item without a separate close frame.
  const finalItem = {
    ...item,
    id: replyId,
    messageId: replyId,
    position: "2",
    revision: "2",
    text: "Complete final answer",
    view: { preview: "Complete final answer", published: true },
  };
  f.stream.receive({
    ...f.detailSnapshot([finalItem]),
    throughSequence: "2",
  });
  expect(f.detail.text.get(replyId)).toBeUndefined();
  expect(f.detail.transcript.getSnapshot().items.get(replyId)).toMatchObject({
    id: replyId,
    text: "Complete final answer",
  });

  // When a live thread grows past the 1 MiB checkpoint ceiling, `checkpoint()` packs the newest
  // contiguous suffix that fits instead of dropping the whole save.
  const largeItems = Array.from({ length: 6 }, (_, index) => {
    const id = createId("message");
    return {
      ...item,
      id,
      messageId: id,
      position: String(10 + index),
      revision: String(10 + index),
      text: "z".repeat(250 * 1024),
      view: { preview: "z".repeat(100), published: true },
    };
  });
  for (const [index, large] of largeItems.entries()) {
    f.stream.receive({
      type: "host.changes",
      subscriptionId: f.address.subscriptionId,
      generation: f.address.generation,
      scope: f.detail.scope,
      fromSequence: index === 0 ? "2" : String(9 + index),
      throughSequence: String(10 + index),
      changes: [
        {
          sequence: String(10 + index),
          ordinal: 0,
          entityKind: "item",
          entityId: large.id,
          operation: "upsert",
          value: large,
        },
      ],
    });
  }
  const saved = f.detail.transcript.checkpoint();
  expect(saved).toBeDefined();
  expect(saved!.items.length).toBeGreaterThan(0);
  expect(saved!.items.length).toBeLessThan(largeItems.length);
  expect(saved!.items.at(-1)?.id).toBe(largeItems.at(-1)!.id);
  expect(saved!.nextBefore?.beforeId).toBe(saved!.items[0]?.id);
});

test("retains browser usage for first paint across task switches, revalidates on revisit in one update (or none if unchanged), and merges incremental runs without duplicating thread summaries", async () => {
  const threadA = createId("thread");
  const threadB = createId("thread");
  const sessionId = `bsn_${crypto.randomUUID()}`;
  const runsA = Array.from({ length: 24 }, () => createId("run"));
  const sortedRunsA = [...runsA].sort();
  const extraRunA = createId("run");
  const itemsFor = (runIds: readonly ReturnType<typeof createId<"run">>[]) =>
    runIds.map((runId, index) => {
      const id = createId("message");
      return {
        ...item,
        id,
        messageId: id,
        runId,
        position: String(index + 1),
        revision: "1",
        view: { preview: `Turn ${index + 1}` },
      };
    });
  const itemsA = itemsFor(runsA);
  const itemsB = itemsFor([createId("run")]);
  const taskA = { ...task, id: threadA, title: "Task A" };
  const taskB = { ...task, id: threadB, title: "Task B" };
  const makeUse = (tid: string, runId: string | null, tabId: string | null, title: string) => ({
    sessionId,
    threadId: tid,
    runId,
    tabId,
    pageTitle: title,
    pageSite: tabId ? "https://docs.example" : null,
    firstUsedAt: "2026-11-23T00:00:00.000Z",
    lastUsedAt: "2026-11-23T00:00:01.000Z",
  });
  let versionA = 1;
  const usageCalls: { threadId: string; runIds: string[] }[] = [];
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const name = new URL(String(input)).pathname.slice("/v1/rpc/".length);
    if (name === "thread.assignments.list") {
      const tid = new URL(String(input)).searchParams.get("threadId")!;
      return Response.json({
        ok: true,
        data: {
          assignments: [],
          threadId: tid,
          window: { byteCount: 0, hasMore: false, itemCount: 0, nextBefore: null, totalItems: 0 },
        },
      });
    }
    if (name === "thread.browserUsage.get") {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        threadId: string;
        runIds: string[];
      };
      expect("runsOnly" in body).toBe(false);
      expect(body.runIds.length).toBeLessThanOrEqual(16);
      usageCalls.push(body);
      if (body.threadId === threadA) {
        const membership = makeUse(threadA, null, null, `V${versionA}`);
        const runUses = body.runIds.map((rid) =>
          makeUse(threadA, rid, `tab-${rid.slice(-6)}`, `V${versionA}-${rid.slice(-4)}`),
        );
        return Response.json({
          ok: true,
          data: {
            threadId: threadA,
            uses: [membership, ...runUses],
          },
        });
      }
      return Response.json({ ok: true, data: { threadId: body.threadId, uses: [] } });
    }
    return Response.json(
      { ok: false, error: { code: "not_found", message: "Unavailable", retryable: false } },
      { status: 404 },
    );
  });
  let socket!: MockPersonalSocket;
  let lastDetailA: Extract<ScopedClientMessage, { type: "client.subscribe" }> | undefined;
  let detailASyncs = 0;
  const connect = () =>
    (socket = new MockPersonalSocket((raw) => {
      const message = JSON.parse(raw) as ScopedClientMessage;
      queueMicrotask(() => {
        if (message.type === "client.subscribe" && message.scope.kind === "thread") {
          const tid = message.scope.threadId;
          if (tid === threadA) lastDetailA = message;
          const address = {
            scope: message.scope,
            subscriptionId: message.subscriptionId,
            generation: message.generation,
            throughSequence: "1",
          };
          socket.deliver({
            ...address,
            type: "host.snapshot",
            snapshot: {
              thread: detailThread(tid === threadA ? taskA : taskB),
              items: tid === threadA ? itemsA : itemsB,
              activeItems: [],
              pendingRequests: [],
              nextBefore: null,
            },
          } as never);
          socket.deliver({ ...address, type: "host.synchronized" } as never);
          if (tid === threadA) detailASyncs += 1;
        }
        if (message.type !== "client.attach") return;
        const shell = {
          scope: shellScope,
          subscriptionId: "shell" as const,
          generation: message.generation,
          throughSequence: "1",
        };
        socket.deliver({
          ...shell,
          type: "host.snapshot",
          snapshot: {
            deploymentId,
            viewerId,
            epoch,
            session,
            tasks: [taskA, taskB],
            attention: [],
            attentionHasMore: false,
            visits: [],
            counts,
            ...shellLists,
          },
        });
        socket.deliver({ ...shell, type: "host.synchronized" });
      });
    }));
  const client = new HttpHostClient({
    baseUrl: "http://scoped-host",
    fetch,
    webSocketFactory: connect,
  });
  try {
    await client.load();
    // 1. Opening task A with 24 runs batches by 16 (16 + 8) and deduplicates thread-level summaries.
    client.activateThread(threadA);
    await vi.waitFor(() => expect(usageCalls).toHaveLength(2));
    expect(usageCalls).toEqual([
      { threadId: threadA, runIds: sortedRunsA.slice(0, 16) },
      { threadId: threadA, runIds: sortedRunsA.slice(16) },
    ]);
    await vi.waitFor(() =>
      expect(client.getSnapshot().browserUsage?.[threadA]).toEqual({ loading: false, error: null }),
    );
    const initialUsesA = client.getSnapshot().browserUses.filter((use) => use.threadId === threadA);
    expect(initialUsesA).toHaveLength(1 + runsA.length);

    // 2. Switching away to task B keeps task A's browserUses retained in the snapshot.
    client.activateThread(threadB);
    await vi.waitFor(() => expect(usageCalls).toHaveLength(3));
    expect(client.getSnapshot().browserUses.filter((use) => use.threadId === threadA)).toEqual(
      initialUsesA,
    );

    // 3. Revisiting unchanged task A paints retained uses immediately (loading: false),
    //    always revalidates on show, and causes ZERO browserUses snapshot updates when unchanged.
    let unchangedUpdates = 0;
    let unchangedRef = client.getSnapshot().browserUses;
    const stopUnchanged = client.subscribe(() => {
      const snap = client.getSnapshot();
      expect(snap.browserUsage?.[threadA]?.loading).toBe(false);
      if (snap.browserUses !== unchangedRef) {
        unchangedRef = snap.browserUses;
        unchangedUpdates += 1;
      }
    });
    client.activateThread(threadA);
    await vi.waitFor(() => expect(detailASyncs).toBe(2));
    await vi.waitFor(() => expect(usageCalls).toHaveLength(5));
    await Promise.resolve();
    stopUnchanged();
    expect(unchangedUpdates).toBe(0);
    expect(client.getSnapshot().browserUses.filter((use) => use.threadId === threadA)).toEqual(
      initialUsesA,
    );

    // 4. Leaving task A, server usage changing while A is hidden WITHOUT any notice
    //    (e.g., older v65 Host or subscribed-only RealtimeHub), then revisiting A:
    //    - last known V1 uses stay visible immediately (never blanked or set loading: true)
    //    - one revalidation runs (2 batches for 24 runs) and lands in ONE snapshot update with V2.
    client.activateThread(threadB);
    await vi.waitFor(() => expect(usageCalls).toHaveLength(6));
    versionA = 2;
    expect(client.getSnapshot().browserUses.filter((use) => use.threadId === threadA)).toEqual(
      initialUsesA,
    );
    let usageUpdates = 0;
    let lastBrowserUses = client.getSnapshot().browserUses;
    const stopCounting = client.subscribe(() => {
      const snap = client.getSnapshot();
      expect(snap.browserUsage?.[threadA]?.loading).toBe(false);
      if (snap.browserUses !== lastBrowserUses) {
        lastBrowserUses = snap.browserUses;
        usageUpdates += 1;
      }
    });
    client.activateThread(threadA);
    await vi.waitFor(() => expect(usageCalls).toHaveLength(8));
    await vi.waitFor(() =>
      expect(
        client
          .getSnapshot()
          .browserUses.find((use) => use.threadId === threadA && use.runId === null)?.pageTitle,
      ).toBe("V2"),
    );
    stopCounting();
    expect(usageUpdates).toBe(1);
    expect(usageCalls.slice(6, 8)).toEqual([
      { threadId: threadA, runIds: sortedRunsA.slice(0, 16) },
      { threadId: threadA, runIds: sortedRunsA.slice(16) },
    ]);

    // 5. A new Run arriving in shown task A triggers ONE incremental read whose response
    //    replaces thread-level rows (no duplicates) while preserving prior Runs' uses.
    versionA = 3;
    const extraMessageId = createId("message");
    socket.deliver({
      type: "host.changes",
      subscriptionId: lastDetailA!.subscriptionId,
      generation: lastDetailA!.generation,
      scope: lastDetailA!.scope,
      fromSequence: "1",
      throughSequence: "2",
      changes: [
        {
          sequence: "2",
          ordinal: 0,
          entityKind: "item",
          entityId: extraMessageId,
          operation: "upsert",
          value: {
            ...item,
            id: extraMessageId,
            messageId: extraMessageId,
            runId: extraRunA,
            position: String(runsA.length + 1),
            revision: "2",
            view: { preview: "Extra turn" },
          },
        },
      ],
    } as never);
    await vi.waitFor(() => expect(usageCalls).toHaveLength(9));
    expect(usageCalls[8]).toEqual({
      threadId: threadA,
      runIds: [extraRunA],
    });
    await vi.waitFor(() =>
      expect(
        client
          .getSnapshot()
          .browserUses.some((use) => use.threadId === threadA && use.runId === extraRunA),
      ).toBe(true),
    );
    const finalUsesA = client.getSnapshot().browserUses.filter((use) => use.threadId === threadA);
    const finalMembershipsA = finalUsesA.filter((use) => use.runId === null);
    expect(finalMembershipsA).toHaveLength(1);
    expect(finalMembershipsA[0]?.pageTitle).toBe("V3");
    expect(finalUsesA).toHaveLength(1 + runsA.length + 1);
  } finally {
    client.dispose();
  }
});

test("browser usage retention follows reader eviction, drops on task tombstone, and refreshes on notice/profile changes", async () => {
  const threads = Array.from({ length: 11 }, (_, index) => ({
    ...task,
    id: createId("thread"),
    title: `Task ${index}`,
  }));
  const sessionId = `bsn_${crypto.randomUUID()}`;
  const profileId = `bpr_${crypto.randomUUID()}`;
  const runsByThread = new Map(threads.map((t) => [t.id, createId("run")]));
  const itemsByThread = new Map(
    threads.map((t) => {
      const id = createId("message");
      return [
        t.id,
        [
          {
            ...item,
            id,
            messageId: id,
            runId: runsByThread.get(t.id)!,
            position: "1",
            revision: "1",
            view: { preview: t.title },
          },
        ],
      ];
    }),
  );
  const titleByThread = new Map<string, string>(threads.map((t, index) => [t.id, `V1-${index}`]));
  let profileArchived = false;
  let holdNextUsageFor: string | null = null;
  let releaseHeldUsage: (() => void) | null = null;
  const usageCalls: string[] = [];
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const url = new URL(String(input));
    const name = url.pathname.slice("/v1/rpc/".length);
    if (name === "thread.assignments.list") {
      const tid = url.searchParams.get("threadId")!;
      return Response.json({
        ok: true,
        data: {
          assignments: [],
          threadId: tid,
          window: { byteCount: 0, hasMore: false, itemCount: 0, nextBefore: null, totalItems: 0 },
        },
      });
    }
    if (name === "resources.detail.get") {
      const asked = JSON.parse(url.searchParams.get("input")!) as { kind: string };
      if (asked.kind === "browser-profile") {
        return Response.json({
          ok: true,
          data: {
            kind: "browser-profile",
            revision: profileArchived ? "2" : "1",
            next: null,
            data: {
              kind: "browser-profile",
              profiles: profileArchived
                ? []
                : [{ id: profileId, name: "Work", homeRunnerId: null, colour: 0, revision: 1 }],
              deletions: [],
            },
          },
        });
      }
    }
    if (name === "thread.browserUsage.get") {
      const body = JSON.parse(String(init?.body ?? "{}")) as { threadId: string; runIds: string[] };
      usageCalls.push(body.threadId);
      const snapshotTitle = titleByThread.get(body.threadId) ?? "Unknown";
      const archivedAtCall = profileArchived;
      if (holdNextUsageFor === body.threadId) {
        holdNextUsageFor = null;
        await new Promise<void>((resolve) => {
          releaseHeldUsage = resolve;
        });
      }
      return Response.json({
        ok: true,
        data: {
          threadId: body.threadId,
          uses: archivedAtCall
            ? []
            : [
                {
                  sessionId,
                  threadId: body.threadId,
                  runId: null,
                  tabId: null,
                  pageTitle: snapshotTitle,
                  pageSite: "https://example.test",
                  firstUsedAt: "2026-11-23T00:00:00.000Z",
                  lastUsedAt: "2026-11-23T00:00:01.000Z",
                },
              ],
        },
      });
    }
    return Response.json(
      { ok: false, error: { code: "not_found", message: "Unavailable", retryable: false } },
      { status: 404 },
    );
  });
  let socket!: MockPersonalSocket;
  let shellGen = 0;
  let shellSeq = 1;
  const connect = () =>
    (socket = new MockPersonalSocket((raw) => {
      const message = JSON.parse(raw) as ScopedClientMessage;
      queueMicrotask(() => {
        if (message.type === "client.subscribe" && message.scope.kind === "thread") {
          const tid = message.scope.threadId;
          const t = threads.find((entry) => entry.id === tid)!;
          const address = {
            scope: message.scope,
            subscriptionId: message.subscriptionId,
            generation: message.generation,
            throughSequence: "1",
          };
          socket.deliver({
            ...address,
            type: "host.snapshot",
            snapshot: {
              thread: detailThread(t),
              items: itemsByThread.get(tid)!,
              activeItems: [],
              pendingRequests: [],
              nextBefore: null,
            },
          } as never);
          socket.deliver({ ...address, type: "host.synchronized" } as never);
        }
        if (message.type === "client.resources.watch") {
          if (message.interests.includes("browser-profile")) {
            socket.deliver({
              type: "host.resource",
              subscriptionId: "shell",
              generation: shellGen,
              revisions: { "browser-profile": profileArchived ? "2" : "1" },
              reply: true,
            } as never);
          }
          return;
        }
        if (message.type !== "client.attach") return;
        shellGen = message.generation;
        const shell = {
          scope: shellScope,
          subscriptionId: "shell" as const,
          generation: message.generation,
          throughSequence: String(shellSeq),
        };
        socket.deliver({
          ...shell,
          type: "host.snapshot",
          snapshot: {
            deploymentId,
            viewerId,
            epoch,
            session,
            tasks: threads,
            attention: [],
            attentionHasMore: false,
            visits: [],
            counts,
            ...shellLists,
          },
        });
        socket.deliver({ ...shell, type: "host.synchronized" });
        if (message.selected?.scope.kind === "thread") {
          const tid = message.selected.scope.threadId;
          const t = threads.find((entry) => entry.id === tid)!;
          const address = {
            scope: message.selected.scope,
            subscriptionId: message.selected.subscriptionId,
            generation: message.selected.generation,
            throughSequence: "1",
          };
          socket.deliver({
            ...address,
            type: "host.snapshot",
            snapshot: {
              thread: detailThread(t),
              items: itemsByThread.get(tid)!,
              activeItems: [],
              pendingRequests: [],
              nextBefore: null,
            },
          } as never);
          socket.deliver({ ...address, type: "host.synchronized" } as never);
        }
      });
    }));
  const client = new HttpHostClient({
    baseUrl: "http://scoped-host",
    fetch,
    webSocketFactory: connect,
    reconnectBaseDelayMs: 5,
    reconnectMaxDelayMs: 10,
  });
  try {
    await client.load();

    // 1. Retention follows the reader (ScopedPersonalStream keeps 8 inactive details + 1 active).
    for (let index = 0; index < threads.length; index++) {
      client.activateThread(threads[index]!.id);
      await vi.waitFor(() => expect(usageCalls).toHaveLength(index + 1));
      await vi.waitFor(() =>
        expect(client.getSnapshot().browserUsage?.[threads[index]!.id]?.loading).toBe(false),
      );
    }
    const retainedIds = new Set(client.getSnapshot().browserUses.map((use) => use.threadId));
    expect(retainedIds.size).toBe(9);
    expect(retainedIds.has(threads[0]!.id)).toBe(false);
    expect(retainedIds.has(threads[1]!.id)).toBe(false);
    expect(client.getSnapshot().browserUsage?.[threads[0]!.id]).toBeUndefined();
    expect(client.getSnapshot().browserUsage?.[threads[1]!.id]).toBeUndefined();
    expect(retainedIds.has(threads[2]!.id)).toBe(true);
    expect(retainedIds.has(threads[10]!.id)).toBe(true);

    // 2. Notice during in-flight refresh, then switching away before it completes, then returning:
    //    must refresh on return and pick up the latest page title (never keep stale data).
    const taskA = threads[10]!.id;
    const taskB = threads[9]!.id;
    titleByThread.set(taskA, "V2-inflight");
    holdNextUsageFor = taskA;
    const callsBeforeNotice = usageCalls.length;
    socket.deliver({ type: "host.browser-usage-changed", threadIds: [taskA] } as never);
    await vi.waitFor(() => expect(usageCalls.length).toBe(callsBeforeNotice + 1));
    // Switch away to taskB while taskA's refresh is still in flight.
    client.activateThread(taskB);
    await vi.waitFor(() => expect(usageCalls.length).toBe(callsBeforeNotice + 2));
    // Complete the abandoned in-flight read for taskA; taskA's retained title stays V1-10 for first paint.
    releaseHeldUsage!();
    releaseHeldUsage = null;
    await Promise.resolve();
    expect(client.getSnapshot().browserUses.find((use) => use.threadId === taskA)?.pageTitle).toBe(
      "V1-10",
    );
    // Return to taskA: first paint has V1-10, and revalidation refreshes to V3-returned!
    titleByThread.set(taskA, "V3-returned");
    client.activateThread(taskA);
    await vi.waitFor(() =>
      expect(
        client.getSnapshot().browserUses.find((use) => use.threadId === taskA)?.pageTitle,
      ).toBe("V3-returned"),
    );

    // 3. Notice arriving while an earlier refresh is in flight on a SHOWN task:
    //    the pre-notice response must not suppress the post-notice refresh.
    titleByThread.set(taskA, "V4-pre-second-notice");
    holdNextUsageFor = taskA;
    socket.deliver({ type: "host.browser-usage-changed", threadIds: [taskA] } as never);
    await vi.waitFor(() => expect(releaseHeldUsage).not.toBeNull());
    // Second notice lands while V4 read is still in flight.
    titleByThread.set(taskA, "V5-post-second-notice");
    socket.deliver({ type: "host.browser-usage-changed", threadIds: [taskA] } as never);
    const releaseV4 = releaseHeldUsage!;
    releaseHeldUsage = null;
    releaseV4();
    await vi.waitFor(() =>
      expect(
        client.getSnapshot().browserUses.find((use) => use.threadId === taskA)?.pageTitle,
      ).toBe("V5-post-second-notice"),
    );

    // 4. Tombstoning an inactive retained task through the shell drops its browser usage immediately.
    const tombstoned = threads[8]!.id;
    expect(client.getSnapshot().browserUses.some((use) => use.threadId === tombstoned)).toBe(true);
    expect(client.getSnapshot().browserUsage?.[tombstoned]).toBeDefined();
    shellSeq += 1;
    socket.deliver({
      type: "host.changes",
      subscriptionId: "shell",
      generation: shellGen,
      scope: shellScope,
      fromSequence: String(shellSeq - 1),
      throughSequence: String(shellSeq),
      changes: [
        {
          sequence: String(shellSeq),
          ordinal: 0,
          entityKind: "task",
          entityId: tombstoned,
          operation: "remove",
        },
      ],
    } as never);
    expect(client.getSnapshot().browserUses.some((use) => use.threadId === tombstoned)).toBe(false);
    expect(client.getSnapshot().browserUsage?.[tombstoned]).toBeUndefined();

    // 5. Archiving a browser profile refreshes the shown task via the Host's
    //    `host.browser-usage-changed` notice; a `browser-profile` resource bump alone
    //    does not trigger a redundant usage read.
    const stopProfileWatch = client.subscribe(() => void client.getSnapshot().browserProfiles);
    void client.getSnapshot().browserProfiles;
    await vi.waitFor(() => expect(client.getSnapshot().browserProfiles).toHaveLength(1));
    expect(client.getSnapshot().browserProfiles[0]).toMatchObject({ colour: 0 });
    profileArchived = true;
    const callsBeforeProfileBump = usageCalls.length;
    socket.deliver({
      type: "host.resource",
      subscriptionId: "shell",
      generation: shellGen,
      revisions: { "browser-profile": "2" },
    } as never);
    await vi.waitFor(() => expect(client.getSnapshot().browserProfiles).toEqual([]));
    expect(usageCalls.length).toBe(callsBeforeProfileBump);
    socket.deliver({ type: "host.browser-usage-changed", threadIds: [taskA] } as never);
    await vi.waitFor(() => expect(usageCalls.length).toBe(callsBeforeProfileBump + 1));
    await vi.waitFor(() =>
      expect(client.getSnapshot().browserUses.some((use) => use.threadId === taskA)).toBe(false),
    );
    stopProfileWatch();

    // 6. Reconnect: retained threads keep last known data visible and revalidate on revisit.
    profileArchived = false;
    const retainedTarget = threads[7]!.id;
    const beforeReconnectCalls = usageCalls.length;
    socket.close();
    await vi.waitFor(() => expect(usageCalls.length).toBeGreaterThan(beforeReconnectCalls));
    expect(client.getSnapshot().browserUses.some((use) => use.threadId === retainedTarget)).toBe(
      true,
    );
    const afterReconnectCalls = usageCalls.length;
    client.activateThread(retainedTarget);
    await vi.waitFor(() => expect(usageCalls.length).toBe(afterReconnectCalls + 1));
    expect(usageCalls.at(-1)).toBe(retainedTarget);
  } finally {
    client.dispose();
  }
});

test("an in-flight usage read capturing pre-archive rows is discarded and re-read when the archive's browser-usage-changed notice arrives", async () => {
  const threadA = createId("thread");
  const runA = createId("run");
  const messageId = createId("message");
  const sessionId = `bsn_${crypto.randomUUID()}`;
  const taskA = { ...task, id: threadA, title: "Task A" };
  const detailItems = [
    {
      ...item,
      id: messageId,
      messageId,
      runId: runA,
      position: "1",
      revision: "1",
      view: { preview: "Hello" },
    },
  ];
  let profileArchived = false;
  let heldUsageCount = 2;
  const releaseUsage: (() => void)[] = [];
  const usageCalls: { threadId: string; runIds: string[] }[] = [];

  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const url = new URL(String(input));
    const name = url.pathname.slice("/v1/rpc/".length);
    if (name === "thread.assignments.list") {
      return Response.json({
        ok: true,
        data: {
          assignments: [],
          threadId: url.searchParams.get("threadId")!,
          window: { byteCount: 0, hasMore: false, itemCount: 0, nextBefore: null, totalItems: 0 },
        },
      });
    }
    if (name === "resources.detail.get") {
      const asked = JSON.parse(url.searchParams.get("input")!) as { kind: string };
      if (asked.kind === "browser-profile") {
        // Both the first watch reply and the first inventory read already see the archived state.
        return Response.json({
          ok: true,
          data: {
            kind: "browser-profile",
            revision: "2",
            next: null,
            data: {
              kind: "browser-profile",
              profiles: [],
              deletions: [],
            },
          },
        });
      }
    }
    if (name === "thread.browserUsage.get") {
      const body = JSON.parse(String(init?.body ?? "{}")) as { threadId: string; runIds: string[] };
      usageCalls.push(body);
      const archivedAtCall = profileArchived;
      if (heldUsageCount > 0) {
        heldUsageCount -= 1;
        await new Promise<void>((resolve) => {
          releaseUsage.push(resolve);
        });
      }
      return Response.json({
        ok: true,
        data: {
          threadId: body.threadId,
          uses: archivedAtCall
            ? []
            : [
                {
                  sessionId,
                  threadId: body.threadId,
                  runId: runA,
                  tabId: null,
                  pageTitle: "Pre-archive page",
                  pageSite: "https://example.test",
                  firstUsedAt: "2026-11-23T00:00:00.000Z",
                  lastUsedAt: "2026-11-23T00:00:01.000Z",
                },
              ],
        },
      });
    }
    return Response.json(
      { ok: false, error: { code: "not_found", message: "Unavailable", retryable: false } },
      { status: 404 },
    );
  });

  let socket!: MockPersonalSocket;
  let shellGen = 0;
  const connect = () =>
    (socket = new MockPersonalSocket((raw) => {
      const message = JSON.parse(raw) as ScopedClientMessage;
      queueMicrotask(() => {
        if (message.type === "client.subscribe" && message.scope.kind === "thread") {
          const address = {
            scope: message.scope,
            subscriptionId: message.subscriptionId,
            generation: message.generation,
            throughSequence: "1",
          };
          socket.deliver({
            ...address,
            type: "host.snapshot",
            snapshot: {
              thread: detailThread(taskA),
              items: detailItems,
              activeItems: [],
              pendingRequests: [],
              nextBefore: null,
            },
          } as never);
          socket.deliver({ ...address, type: "host.synchronized" } as never);
          return;
        }
        if (message.type === "client.resources.watch") {
          if (message.interests.includes("browser-profile")) {
            // The very first profile watch reply already reports the post-archive revision.
            socket.deliver({
              type: "host.resource",
              subscriptionId: "shell",
              generation: shellGen,
              revisions: { "browser-profile": "2" },
              reply: true,
            } as never);
          }
          return;
        }
        if (message.type !== "client.attach") return;
        shellGen = message.generation;
        const shell = {
          scope: shellScope,
          subscriptionId: "shell" as const,
          generation: message.generation,
          throughSequence: "1",
        };
        socket.deliver({
          ...shell,
          type: "host.snapshot",
          snapshot: {
            deploymentId,
            viewerId,
            epoch,
            session,
            tasks: [taskA],
            attention: [],
            attentionHasMore: false,
            visits: [],
            counts,
            ...shellLists,
          },
        });
        socket.deliver({ ...shell, type: "host.synchronized" });
      });
    }));

  const client = new HttpHostClient({
    baseUrl: "http://scoped-host",
    fetch,
    webSocketFactory: connect,
  });
  try {
    await client.load();
    client.activateThread(threadA);

    // First usage read starts and captures pre-archive rows before the archive commits.
    await vi.waitFor(() => expect(releaseUsage).toHaveLength(1));
    expect(client.getSnapshot().browserUsage?.[threadA]).toEqual({ loading: true, error: null });

    // Profile is archived on the Host; the profile watch reply and inventory read both already
    // see the archive (empty profile inventory, no browser-profile revision advance), and the
    // Host delivers `host.browser-usage-changed` for the affected thread.
    profileArchived = true;
    const stopProfileWatch = client.subscribe(() => void client.getSnapshot().browserProfiles);
    void client.getSnapshot().browserProfiles;
    await vi.waitFor(() =>
      expect(client.getSnapshot().loadedResources).toContain("browser-profile"),
    );
    expect(client.getSnapshot().browserProfiles).toEqual([]);

    socket.deliver({ type: "host.browser-usage-changed", threadIds: [threadA] } as never);

    // Resolve the stale pre-archive usage read. It must NOT install the pre-archive page or
    // mark usage fresh; instead a post-archive re-read must start immediately.
    releaseUsage[0]!();
    await vi.waitFor(() => expect(usageCalls).toHaveLength(2));
    expect(usageCalls[1]).toEqual({ threadId: threadA, runIds: [runA] });
    expect(client.getSnapshot().browserUses).toEqual([]);
    expect(client.getSnapshot().browserUsage?.[threadA]).toEqual({ loading: true, error: null });

    // Resolve the post-archive re-read and verify final settled state.
    await vi.waitFor(() => expect(releaseUsage).toHaveLength(2));
    releaseUsage[1]!();
    await vi.waitFor(() =>
      expect(client.getSnapshot().browserUsage?.[threadA]).toEqual({ loading: false, error: null }),
    );
    expect(client.getSnapshot().browserUses).toEqual([]);
    expect(usageCalls).toHaveLength(2);
    stopProfileWatch();
  } finally {
    client.dispose();
  }
});

test("shell snapshot and live task changes carry icon and color into unopened tasks, and failed icon edits roll back", async () => {
  const mock = new MockHostClient({ latencyMs: 0 });
  const listed = mock
    .getSnapshot()
    .threads.filter((candidate) => candidate.listed && candidate.purpose === "task");
  expect(listed.length).toBeGreaterThan(0);
  const target = listed[0]!;
  expect(target.color).not.toBeNull();
  await mock.dispatch({
    type: "thread.icon.set",
    threadId: target.id,
    icon: "plane",
    idempotencyKey: "seed-icon-plane",
  });
  const host = new MockPersonalHost(mock);
  let failIconSet = false;
  const client = new HttpHostClient({
    baseUrl: "http://scoped-host",
    capabilities: [],
    fetch: (input, init) => {
      const requestUrl =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (
        failIconSet &&
        new URL(requestUrl).pathname.endsWith("/commands.dispatch") &&
        typeof init?.body === "string" &&
        init.body.includes('"thread.icon.set"')
      ) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              ok: false,
              error: { code: "internal", message: "icon write failed", retryable: true },
            }),
            { status: 500, headers: { "content-type": "application/json" } },
          ),
        );
      }
      return host.fetch(input, init);
    },
    webSocketFactory: host.connect,
  });
  try {
    await client.load();
    // Without opening the task's detail scope, the Tasks tab reads its icon and colour from the shell.
    expect(client.getSnapshot().threads.find((thread) => thread.id === target.id)).toBeUndefined();
    const initialEntry = client
      .getSnapshot()
      .tasks?.entries.find(({ thread }) => thread.id === target.id);
    expect(initialEntry?.thread.icon).toBe("plane");
    expect(initialEntry?.thread.color).toBe(target.color);

    // Live icon updates (such as background ThreadNaming or another client) arrive over the shell.
    await mock.dispatch({
      type: "thread.icon.set",
      threadId: target.id,
      icon: "rocket",
      idempotencyKey: "live-icon-rocket",
    });
    await vi.waitFor(() => {
      const updated = client
        .getSnapshot()
        .tasks?.entries.find(({ thread }) => thread.id === target.id);
      expect(updated?.thread.icon).toBe("rocket");
      expect(updated?.thread.color).toBe(target.color);
    });

    // A failed optimistic icon edit rolls back cleanly instead of sticking in the task list.
    failIconSet = true;
    await expect(
      client.dispatch({
        type: "thread.icon.set",
        threadId: target.id,
        icon: "coffee",
        idempotencyKey: "icon-fail-rollback",
      }),
    ).rejects.toThrow();
    const afterFailure = client
      .getSnapshot()
      .tasks?.entries.find(({ thread }) => thread.id === target.id);
    expect(afterFailure?.thread.icon).toBe("rocket");
    expect(afterFailure?.thread.color).toBe(target.color);
  } finally {
    client.dispose();
    host.dispose();
  }
});

test("a person's placement shows at once, never steps back as the Home answers, and a refused one does", async () => {
  const mock = new MockHostClient({ latencyMs: 0 });
  const host = new MockPersonalHost(mock);
  let refusePlace = false;
  let placing: PromiseWithResolvers<void> | null = null;
  const client = new HttpHostClient({
    baseUrl: "http://scoped-host",
    capabilities: [],
    fetch: async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const placeCommand =
        new URL(url).pathname.endsWith("/commands.dispatch") &&
        typeof init?.body === "string" &&
        init.body.includes('"thread.place"');
      if (placeCommand && placing) await placing.promise;
      if (placeCommand && refusePlace)
        return Response.json(
          {
            ok: false,
            error: { code: "conflict", message: "Your list changed.", retryable: true },
          },
          { status: 409 },
        );
      return host.fetch(input, init);
    },
    webSocketFactory: host.connect,
  });
  const order = () => {
    const { pinned, items } = taskList(client.getSnapshot());
    return { pinned: pinned.map(({ id }) => id), open: items.map(({ id }) => id) };
  };
  try {
    await client.load();
    const before = order().open.filter(
      (id) => !taskList(client.getSnapshot()).open.find((row) => row.threadId === id)?.done,
    );
    expect(before.length).toBeGreaterThan(2);
    const last = before.at(-1)!;

    // Shown on top before the Home answers, and on top in every list drawn after, until the
    // shell carries the Home's keys and the placement goes.
    const drawn: number[] = [];
    const stop = client.subscribe(() => drawn.push(order().open.indexOf(last)));
    placing = Promise.withResolvers<void>();
    const moved = client.placeTask(last, { pinned: false, after: null });
    expect(order().open[0]).toBe(last);
    expect(client.getSnapshot().taskPlacements?.get(last)).toEqual({ pinned: false, after: null });
    placing.resolve();
    placing = null;
    await moved;
    await vi.waitFor(() => expect(client.getSnapshot().taskPlacements).toBeUndefined());
    stop();
    expect(mock.getSnapshot().threads.find(({ id }) => id === last)?.orderKey).toBeDefined();
    expect(order().open[0]).toBe(last);
    expect(drawn.length).toBeGreaterThan(0);
    expect(drawn.every((index) => index === 0)).toBe(true);

    // Pinned goes above every other task.
    const pinned = before[1]!;
    await client.placeTask(pinned, { pinned: true, after: null });
    expect(order().pinned).toEqual([pinned]);
    expect(order().open).not.toContain(pinned);
    await vi.waitFor(() => {
      const row = client
        .getSnapshot()
        .tasks?.entries.find(({ thread }) => thread.id === pinned)?.thread;
      expect(row?.pinned).toBe(true);
      expect(client.getSnapshot().taskPlacements).toBeUndefined();
    });
    expect(order().pinned).toEqual([pinned]);

    // A placement the Home refuses shows until then, and steps back to where the Home has it.
    const held = order();
    const bottom = held.open.at(-1)!;
    refusePlace = true;
    placing = Promise.withResolvers<void>();
    const refused = client.placeTask(bottom, { pinned: false, after: null });
    expect(order().open[0]).toBe(bottom);
    placing.resolve();
    placing = null;
    await expect(refused).rejects.toThrow();
    expect(order()).toEqual(held);
    expect(client.getSnapshot().taskPlacements).toBeUndefined();
  } finally {
    client.dispose();
    host.dispose();
  }
});

test("a person's moves reach the Home one at a time, in the order they made them", async () => {
  const mock = new MockHostClient({ latencyMs: 0 });
  const host = new MockPersonalHost(mock);
  const sent: string[] = [];
  let holdFirst: PromiseWithResolvers<void> | null = null;
  const client = new HttpHostClient({
    baseUrl: "http://scoped-host",
    capabilities: [],
    fetch: async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (
        new URL(url).pathname.endsWith("/commands.dispatch") &&
        typeof init?.body === "string" &&
        init.body.includes('"thread.place"')
      ) {
        sent.push(init.body.includes('"after":null') ? "top" : "below");
        const held = holdFirst;
        holdFirst = null;
        if (held) await held.promise;
      }
      return host.fetch(input, init);
    },
    webSocketFactory: host.connect,
  });
  const open = () => taskList(client.getSnapshot()).open.map(({ threadId }) => threadId);
  try {
    await client.load();
    const before = open();
    const [first, second] = before;
    const task = before.at(-1)!;
    // Two quick moves of one task, the first still on its way: to the top, then below `second`.
    holdFirst = Promise.withResolvers<void>();
    const release = holdFirst;
    const toTop = client.placeTask(task, { pinned: false, after: null });
    const below = client.placeTask(task, { pinned: false, after: second! });
    // The latest shows at once; the second waits for the Home to answer the first.
    expect(open().slice(0, 3)).toEqual([first, second, task]);
    await vi.waitFor(() => expect(sent).toEqual(["top"]));
    release.resolve();
    await Promise.all([toTop, below]);
    expect(sent).toEqual(["top", "below"]);
    await vi.waitFor(() => expect(client.getSnapshot().taskPlacements).toBeUndefined());
    // Where the person last put it, as the Home keeps it.
    expect(open().slice(0, 3)).toEqual([first, second, task]);
  } finally {
    client.dispose();
    host.dispose();
  }
});

test("a restart restores every root task and its group even after an app that dropped membership", async () => {
  const mock = new MockHostClient({ latencyMs: 0 });
  const [member, pinned] = taskList(mock.getSnapshot()).open.filter((row) => !row.done);
  const sales = await mock.createTaskGroup("Sales", member!.threadId);
  await mock.placeTask(pinned!.threadId, { pinned: true, after: null });
  const host = new MockPersonalHost(mock);
  const storage = memoryCheckpointStorage();
  const cache = createPersonalStreamCache(storage);
  const shell = mock.scopedShell();
  const identity = {
    deploymentId: shell.deploymentId,
    viewerId: shell.viewerId,
    epoch: shell.epoch,
    scopeKey: "shell",
  };
  // The old app was caught up, so a resume would get no changes for the missing group IDs.
  const key = JSON.stringify([72, shell.deploymentId, shell.viewerId, shell.epoch, "shell", null]);
  storage.values.set(key, {
    savedAt: 1,
    value: JSON.stringify({
      kind: "shell",
      scope: { ...identity, format: 72 },
      cursor: { ...identity, afterSequence: String(mock.getSnapshot().revision) },
      state: { ...shell, tasks: shell.tasks.map(({ groupId: _group, ...row }) => row) },
      fence: 0,
    }),
  });
  const start = () =>
    new HttpHostClient({
      baseUrl: "http://scoped-host",
      capabilities: [],
      streamCache: cache,
      fetch: host.fetch,
      webSocketFactory: host.connect,
    });
  const placement = (source: HostClient) => {
    const { pinned, items } = taskList(source.getSnapshot());
    const drawn = (part: typeof items) =>
      part.map((item) =>
        item.kind === "task"
          ? item.id
          : { group: item.id, tasks: item.group.rows.map((row) => row.threadId) },
      );
    return { pinned: drawn(pinned), recent: drawn(items) };
  };
  const expected = placement(mock);
  expect(expected.recent).toContainEqual({ group: sales, tasks: [member!.threadId] });
  let client = start();
  try {
    await client.load();
    await vi.waitFor(() => expect(client.getSnapshot().taskGroups).toHaveLength(1));
    expect(placement(client)).toEqual(expected);
    client.flushSavedState();
    await vi.waitFor(async () =>
      expect(
        (await cache.latestShell())?.state.tasks.find((row) => row.id === member!.threadId)
          ?.groupId,
      ).toBe(sales),
    );
    client.dispose();
    client = start();
    await client.load();
    await vi.waitFor(() => expect(placement(client)).toEqual(expected));
    // The same client stays open while another device changes the list.
    await mock.placeTask(member!.threadId, { pinned: false, groupId: null, after: null });
    await vi.waitFor(() => expect(placement(client)).toEqual(placement(mock)));
    await mock.createTaskGroup("Hiring", member!.threadId);
    await vi.waitFor(() => expect(placement(client)).toEqual(placement(mock)));
    // Pinned there, a group and its tasks reach it too, and stay with it once it starts again.
    await mock.moveTaskGroup(sales, { pinned: true, after: pinned!.threadId });
    await mock.placeTask(member!.threadId, { pinned: false, groupId: sales, after: null });
    expect(placement(mock).pinned).toEqual([
      pinned!.threadId,
      { group: sales, tasks: [member!.threadId] },
    ]);
    await vi.waitFor(() => expect(placement(client)).toEqual(placement(mock)));
    client.flushSavedState();
    client.dispose();
    client = start();
    await client.load();
    await vi.waitFor(() => expect(placement(client)).toEqual(placement(mock)));
  } finally {
    client.dispose();
    host.dispose();
  }
});

test("a person's groups change at once, go to the Home in turn, and step back when refused", async () => {
  const mock = new MockHostClient({ latencyMs: 0 });
  const host = new MockPersonalHost(mock);
  let refuse = false;
  let holding: PromiseWithResolvers<void> | null = null;
  const sent: string[] = [];
  const client = new HttpHostClient({
    baseUrl: "http://scoped-host",
    capabilities: [],
    fetch: async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const command =
        new URL(url).pathname.endsWith("/commands.dispatch") && typeof init?.body === "string"
          ? (/"type":"(task\.group\.[a-z]+)"/u.exec(init.body)?.[1] ?? null)
          : null;
      if (command) {
        sent.push(command);
        if (holding) await holding.promise;
        if (refuse)
          return Response.json(
            { ok: false, error: { code: "conflict", message: "No.", retryable: false } },
            { status: 409 },
          );
      }
      return host.fetch(input, init);
    },
    webSocketFactory: host.connect,
  });
  const names = () => taskList(client.getSnapshot()).groups.map(({ name }) => name);
  const inGroup = (groupId: string) =>
    taskList(client.getSnapshot())
      .groups.find(({ id }) => id === groupId)
      ?.rows.map(({ threadId }) => threadId);
  try {
    await client.load();
    await vi.waitFor(() => expect(client.getSnapshot().taskGroups).toEqual([]));
    const hiring = await client.createTaskGroup("Hiring");
    const sales = await client.createTaskGroup("  Sales  ");
    expect(names()).toEqual(["Sales", "Hiring"]);
    // A name already in use is that group, not a second one.
    expect(await client.createTaskGroup("sales")).toBe(sales);
    expect(names()).toEqual(["Sales", "Hiring"]);

    const [task] = taskList(client.getSnapshot()).open.map(({ threadId }) => threadId);
    const placed = client.placeTask(task!, { pinned: false, groupId: sales, after: null });
    expect(inGroup(sales)).toEqual([task]);
    await placed;
    await vi.waitFor(() => expect(client.getSnapshot().taskPlacements).toBeUndefined());
    expect(inGroup(sales)).toEqual([task]);

    // Two quick changes both show; the second waits for the Home to answer the first.
    sent.length = 0;
    holding = Promise.withResolvers<void>();
    const release = holding;
    const renamed = client.renameTaskGroup(sales, " Deals ");
    const moved = client.moveTaskGroup(hiring, { pinned: false, after: null });
    expect(names()).toEqual(["Hiring", "Deals"]);
    await vi.waitFor(() => expect(sent).toEqual(["task.group.rename"]));
    holding = null;
    release.resolve();
    await Promise.all([renamed, moved]);
    expect(sent).toEqual(["task.group.rename", "task.group.move"]);
    expect(names()).toEqual(["Hiring", "Deals"]);

    // Refused, the group is back, with its task still in it.
    refuse = true;
    const refused = client.deleteTaskGroup(sales);
    expect(names()).toEqual(["Hiring"]);
    expect(taskList(client.getSnapshot()).open[0]?.threadId).toBe(task);
    await expect(refused).rejects.toThrow();
    expect(names()).toEqual(["Hiring", "Deals"]);
    expect(inGroup(sales)).toEqual([task]);

    refuse = false;
    await client.deleteTaskGroup(sales);
    expect(names()).toEqual(["Hiring"]);
    expect(taskList(client.getSnapshot()).open.map(({ threadId }) => threadId)).toContain(task);
  } finally {
    client.dispose();
    host.dispose();
  }
});

test("a group is made, moved and deleted in place, with nothing ever drawn out of place", async () => {
  const mock = new MockHostClient({ latencyMs: 5 });
  const host = new MockPersonalHost(mock);
  let refuse = false;
  /** What a task's move waits for before it reaches the Home. */
  let placing: Promise<void> | undefined;
  const client = new HttpHostClient({
    baseUrl: "http://scoped-host",
    capabilities: [],
    fetch: async (input, init) => {
      const body = typeof init?.body === "string" ? init.body : "";
      if (refuse && body.includes('"task.group.'))
        return Response.json(
          { ok: false, error: { code: "conflict", message: "No.", retryable: false } },
          { status: 409 },
        );
      if (body.includes('"thread.place"')) await placing;
      return host.fetch(input, init);
    },
    webSocketFactory: host.connect,
  });
  /** A part of the list as it is drawn, here or as the Home holds it: `a, [b, c], d`. */
  const part = (name: "pinned" | "items", from: Pick<HostClient, "getSnapshot"> = client) =>
    taskList(from.getSnapshot())[name].map((item) =>
      item.kind === "task" ? item.id : item.group.rows.map(({ threadId }) => threadId),
    );
  const drawn = () => part("items");
  const pinned = () => part("pinned");
  const both = (from?: Pick<HostClient, "getSnapshot">) =>
    [part("pinned", from), part("items", from)] as const;
  /** Every different pair of parts drawn from when `act` starts until the Home has published. */
  const throughBoth = async (act: () => Promise<unknown>) => {
    const seen = [both()];
    const stop = client.subscribe(() => {
      const now = both();
      if (JSON.stringify(now) !== JSON.stringify(seen.at(-1))) seen.push(now);
    });
    try {
      await act();
      await vi.waitFor(() => expect(client.getSnapshot().taskPlacements).toBeUndefined());
      // Until what the Home published has all arrived: the list is then the Home's.
      await vi.waitFor(() => expect(both()).toEqual(both(mock)));
    } finally {
      stop();
    }
    return seen;
  };
  /** The same of the list below Pinned, where Pinned stays as it is. */
  const through = async (act: () => Promise<unknown>) => {
    const before = pinned();
    const seen = await throughBoth(act);
    for (const [pins] of seen) expect(pins).toEqual(before);
    return seen.map(([, rest]) => rest);
  };
  try {
    await client.load();
    await vi.waitFor(() => expect(client.getSnapshot().taskGroups).toEqual([]));
    const start = drawn() as string[];
    const [a, b, c, ...rest] = start as [string, string, string, ...string[]];
    const below = (after: string | null) => ({ pinned: false, after });
    let sales = "";
    // From a task: it is in the group the moment the group is there, where it already was.
    expect(
      await through(async () => {
        sales = await client.createTaskGroup("Sales", b);
      }),
    ).toEqual([start, [a, [b], c, ...rest]]);
    // Moved at once, with the task it holds, and not moved again by the Home's answer.
    expect(await through(() => client.moveTaskGroup(sales, below(null)))).toEqual([
      [a, [b], c, ...rest],
      [[b], a, c, ...rest],
    ]);
    expect(await through(() => client.moveTaskGroup(sales, below(c)))).toEqual([
      [[b], a, c, ...rest],
      [a, c, [b], ...rest],
    ]);
    // A task goes directly below a group.
    expect(
      await through(() => client.placeTask(a, { pinned: false, groupId: null, after: sales })),
    ).toEqual([
      [a, c, [b], ...rest],
      [c, [b], a, ...rest],
    ]);
    await client.placeTask(a, { pinned: false, groupId: sales, after: b });
    await vi.waitFor(() => expect(client.getSnapshot().taskPlacements).toBeUndefined());
    expect(drawn()).toEqual([c, [b, a], ...rest]);
    // Two quick moves of either kind reach the Home in the order they were made.
    expect(
      await through(() =>
        Promise.all([
          client.moveTaskGroup(sales, below(null)),
          client.placeTask(c, { pinned: false, groupId: sales, after: a }),
          client.moveTaskGroup(sales, below(rest[0]!)),
        ]),
      ),
    ).toEqual([
      [c, [b, a], ...rest],
      [[b, a], c, ...rest],
      [[b, a, c], ...rest],
      [rest[0], [b, a, c], ...rest.slice(1)],
    ]);
    // Deleted, its tasks stand where it stood, and a refused deletion changes nothing for long.
    const held = [rest[0], [b, a, c], ...rest.slice(1)];
    const left = [rest[0], b, a, c, ...rest.slice(1)];
    refuse = true;
    expect(await through(() => client.deleteTaskGroup(sales).catch(() => undefined))).toEqual([
      held,
      left,
      held,
    ]);
    refuse = false;
    expect(await through(() => client.deleteTaskGroup(sales))).toEqual([held, left]);

    // From a Pinned task: where it stands in Pinned, and never out of it on the way, though the
    // task may say it is in the group before the groups do.
    await client.placeTask(a, { pinned: true, after: null });
    await client.placeTask(b, { pinned: true, after: a });
    await vi.waitFor(() => expect(client.getSnapshot().taskPlacements).toBeUndefined());
    const [pins, before] = both();
    expect(pins.slice(0, 2)).toEqual([a, b]);
    let ops = "";
    expect(
      await throughBoth(async () => {
        ops = await client.createTaskGroup("Ops", b);
      }),
    ).toEqual([
      [pins, before],
      [[a, [b], ...pins.slice(2)], before],
    ]);
    // Unpinned it goes atop the rest, and pinned again where it is put, its task always in it.
    expect(await throughBoth(() => client.moveTaskGroup(ops, below(null)))).toEqual([
      [[a, [b], ...pins.slice(2)], before],
      [
        [a, ...pins.slice(2)],
        [[b], ...before],
      ],
    ]);
    expect(
      await throughBoth(() => client.moveTaskGroup(ops, { pinned: true, after: null })),
    ).toEqual([
      [
        [a, ...pins.slice(2)],
        [[b], ...before],
      ],
      [[[b], a, ...pins.slice(2)], before],
    ]);
    // Deleted there, its tasks go atop the rest: the person pinned the group, not them.
    expect(await throughBoth(() => client.deleteTaskGroup(ops))).toEqual([
      [[[b], a, ...pins.slice(2)], before],
      [
        [a, ...pins.slice(2)],
        [b, ...before],
      ],
    ]);

    // Moved again before its group is made, the move reaching the Home after it: where it was put
    // last stands, never in the group, which stands empty where the task stood.
    const unmoved = drawn();
    let reach = () => {};
    placing = new Promise((resolve) => (reach = resolve));
    const [, ...moved] = await through(async () => {
      const made = client.createTaskGroup("Hiring", c);
      const placed = client.placeTask(c, { pinned: false, groupId: null, after: null });
      await made;
      reach();
      await placed;
    });
    for (const list of moved) expect(list[0]).toBe(c);
    expect(moved.at(-1)).toEqual([c, ...unmoved.map((item) => (item === c ? [] : item))]);
  } finally {
    client.dispose();
    host.dispose();
  }
});

test("only a Home with a company is told whether the person picked the AI, and nobody waits for it", async () => {
  const mock = new MockHostClient({ latencyMs: 0 });
  const host = new MockPersonalHost(mock);
  try {
    for (const scene of ["plain", "none"] as const) {
      mock.mockCompany(scene);
      const starts: string[] = [];
      const client = new HttpHostClient({
        baseUrl: "http://scoped-host",
        // What the Home can do is not known yet.
        capabilities: () => new Promise(() => {}),
        fetch: async (input, init) => {
          if (typeof init?.body === "string" && init.body.includes('"thread.start"'))
            starts.push(init.body);
          return host.fetch(input, init);
        },
        webSocketFactory: host.connect,
      });
      void client.load();
      await vi.waitFor(() => expect(client.getSnapshot().personalSettings).not.toBeNull());
      await client.dispatch({
        type: "thread.start",
        content: [{ type: "text", text: "Compile the app" }],
        idempotencyKey: `company-${scene}`,
        picked: false,
      });
      expect(starts).toHaveLength(1);
      expect(starts[0]!.includes('"picked":false')).toBe(scene === "plain");
      client.dispose();
    }
  } finally {
    host.dispose();
  }
});

test("a shell past the saved row limit can resume in memory without saving a partial list", () => {
  const f = fixture();
  const start = f.shellSnapshot();
  const tasks = Array.from({ length: 256 }, () => ({ ...task, id: createId("thread") }));
  const recentTaskIds = [tasks[0]!.id];
  f.stream.receive({ ...start, snapshot: { ...start.snapshot, tasks, recentTaskIds } });
  f.stream.receive({ ...f.shell, type: "host.synchronized", throughSequence: "1" });
  expect(f.stream.shell.checkpoint()?.tasks).toHaveLength(256);
  f.stream.receive({
    ...f.shell,
    type: "host.changes",
    fromSequence: "1",
    throughSequence: "2",
    changes: [{ ...upsert("task", task.id, task), sequence: "2", ordinal: 0 }],
  });
  expect(f.stream.shell.getSnapshot().tasks.size).toBe(257);
  expect(f.stream.shell.checkpoint()).toBeUndefined();
  const sent: ScopedClientMessage[] = [];
  f.stream.attach((frame) => sent.push(frame));
  expect(sent[0]).toMatchObject({ type: "client.attach", cursor: { afterSequence: "2" } });
  f.stream.receive({
    ...f.shell,
    generation: (sent[0] as Extract<ScopedClientMessage, { type: "client.attach" }>).generation,
    type: "host.changes",
    fromSequence: "2",
    throughSequence: "3",
    changes: [
      { entityKind: "task", entityId: task.id, operation: "remove", sequence: "3", ordinal: 0 },
    ],
  });
  expect(f.stream.shell.checkpoint()?.recentTaskIds).toEqual(recentTaskIds);
});

test("a shell that many tasks have passed through saves the open ones, and none that finished", () => {
  const f = fixture();
  const start = f.shellSnapshot();
  const tasks = Array.from({ length: 200 }, () => ({ ...task, id: createId("thread") }));
  const visit = (id: string) => ({ threadId: id, lastVisitedAt: time, revision: "1" });
  f.stream.receive({
    ...start,
    snapshot: { ...start.snapshot, tasks, visits: tasks.map(({ id }) => visit(id)) },
  });
  f.stream.receive({ ...f.shell, type: "host.synchronized", throughSequence: "1" });
  const finished = [tasks[0]!, ...Array.from({ length: 100 }, () => ({ id: createId("thread") }))];
  finished.forEach(({ id }, index) => {
    const sequence = String(index + 2);
    const row = { ...task, id, status: "idle" as const, revision: sequence, doneAt: time };
    f.stream.receive({
      ...f.shell,
      type: "host.changes",
      fromSequence: String(index + 1),
      throughSequence: sequence,
      changes: [
        { ...upsert("task", id, row), sequence, ordinal: 0 },
        { ...upsert("visit", id, { ...visit(id), revision: sequence }), sequence, ordinal: 1 },
      ],
    });
  });
  expect(f.stream.shell.getSnapshot().tasks.size).toBe(300);
  const open = tasks.slice(1).map(({ id }) => id);
  const saved = f.stream.shell.checkpoint()!;
  expect(saved.tasks.map(({ id }) => id)).toEqual(open);
  const visited = new Set(saved.visits.map(({ threadId }) => threadId));
  expect(open.every((id) => visited.has(id))).toBe(true);
});

test("a pause Home ends is over in every app: at once in an open one, on resuming in a closed one", async () => {
  const cache = createPersonalStreamCache(memoryCheckpointStorage());
  const state = (stream: ScopedPersonalStream) =>
    stream.shell.getSnapshot().snapshot?.mainComputer?.state;
  /** The Host's next commit: the main computer's row, and nothing else. */
  const tell = (stream: ScopedPersonalStream, from: number, next: string) =>
    stream.receive({
      scope: shellScope,
      subscriptionId: "shell",
      generation: stream.shell.getSnapshot().generation,
      type: "host.changes",
      fromSequence: String(from),
      throughSequence: String(from + 1),
      changes: [
        {
          entityKind: "main-computer",
          entityId: "primary",
          operation: "upsert",
          sequence: String(from + 1),
          ordinal: 0,
          value: { state: next, lastBackupAt: null, backingUp: false, change: null },
        },
      ],
    });

  const f = fixture(cache);
  f.syncShell();
  expect(tell(f.stream, 1, "waiting-to-confirm")).toBe(true);
  expect(state(f.stream)).toBe("waiting-to-confirm");
  expect(tell(f.stream, 2, "ok")).toBe(true);
  expect(state(f.stream)).toBe("ok");

  // Closed while paused: it says how far it had read, and is told only what came after.
  expect(tell(f.stream, 3, "waiting-to-confirm")).toBe(true);
  f.stream.flushCheckpoints();
  await vi.waitFor(async () =>
    expect((await cache.latestShell(deploymentId))?.cursor.afterSequence).toBe("4"),
  );
  f.stream.disconnect();
  const reopened = new ScopedPersonalStream(cache, undefined, deploymentId);
  await reopened.restore();
  const sent: ScopedClientMessage[] = [];
  reopened.attach((frame) => sent.push(frame));
  expect(sent[0]).toMatchObject({ type: "client.attach", cursor: { epoch, afterSequence: "4" } });
  expect(tell(reopened, 4, "ok")).toBe(true);
  expect(state(reopened)).toBe("ok");
  reopened.disconnect();
});

test("cold attach does not resume a shell with a viewer purge queued behind a write", async () => {
  const storage = memoryCheckpointStorage();
  const cache = createPersonalStreamCache(storage);
  const f = fixture(cache);
  f.syncShell();
  f.stream.flushCheckpoints();
  await vi.waitFor(() => expect(storage.values.size).toBe(1));
  const saved = (await cache.latestShell(deploymentId))!;
  const write = storage.write;
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  storage.write = async (...args) => {
    started.resolve();
    await release.promise;
    return write(...args);
  };
  const committing = cache.commit(
    { ...saved, scope: { ...saved.scope, deploymentId: createId("deployment") } },
    () => true,
    0,
  );
  await started.promise;
  try {
    f.stream.clear(true);
    const cold = new ScopedPersonalStream(cache, undefined, deploymentId);
    await cold.restore();
    const send = vi.fn();
    cold.attach(send);
    expect(send.mock.calls[0]?.[0]).toMatchObject({ type: "client.attach" });
    expect(send.mock.calls[0]?.[0]).not.toHaveProperty("cursor");
    expect(send.mock.calls[0]?.[0]).not.toHaveProperty("expectedSessionId");
    cold.disconnect();
  } finally {
    release.resolve();
    await committing;
    await cache.fence(saved.scope);
  }
});

test.each(["quiet", "background"] as const)(
  "serializes and encodes a checkpoint once when flushed by %s",
  async (flush) => {
    vi.useFakeTimers();
    const storage = memoryCheckpointStorage();
    const sizes = new Map<string, number>();
    const write = storage.write;
    storage.write = async (key, value, guard, bytes) => {
      expect(bytes).toBeInstanceOf(Uint8Array);
      const written = await write(key, value, guard, bytes);
      if (written) sizes.set(key, bytes!.byteLength);
      return written;
    };
    storage.list = async () =>
      [...storage.values].map(([key, { savedAt }]) => ({ key, savedAt, bytes: sizes.get(key)! }));
    let quiet: (() => void) | undefined;
    const cancel = vi.fn();
    const whenQuiet = vi.fn<CheckpointQuietGate>((callback) => {
      quiet = callback;
      return cancel;
    });
    const cache = createPersonalStreamCache(storage, { whenQuiet });
    const f = fixture(cache);
    const stringify = vi.spyOn(JSON, "stringify");
    const encode = vi.spyOn(TextEncoder.prototype, "encode");
    const checkpointStringifies = () =>
      stringify.mock.calls.filter(
        ([value]) => value && typeof value === "object" && Reflect.has(value, "fence"),
      );
    const checkpointEncodes = () =>
      encode.mock.calls.filter(([value]) => value?.startsWith('{"scope":'));
    f.syncShell();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(whenQuiet).toHaveBeenCalledExactlyOnceWith(expect.any(Function), { maxDelayMs: 5_000 });
    expect(checkpointStringifies()).toHaveLength(0);
    expect(checkpointEncodes()).toHaveLength(0);
    expect(storage.values.size).toBe(0);
    if (flush === "quiet") quiet?.();
    else f.stream.setBackground(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(storage.values.size).toBe(1);
    expect(checkpointStringifies()).toHaveLength(1);
    expect(checkpointEncodes()).toHaveLength(1);
    quiet?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(checkpointStringifies()).toHaveLength(1);
  },
);

test("background saves before suspension even if freeze disconnects in the same turn", async () => {
  vi.useFakeTimers();
  const storage = memoryCheckpointStorage();
  const f = fixture(createPersonalStreamCache(storage));
  f.syncShell();
  f.syncDetail();
  f.stream.setBackground(true);
  f.stream.disconnect();
  await vi.advanceTimersByTimeAsync(0);
  expect(storage.values.size).toBe(2);
});

test("background shell updates share a checkpoint at the normal deadline", async () => {
  vi.useFakeTimers();
  const storage = memoryCheckpointStorage();
  const write = vi.spyOn(storage, "write");
  const f = fixture(createPersonalStreamCache(storage));
  f.syncShell();
  f.stream.setBackground(true);
  await vi.advanceTimersByTimeAsync(0);
  for (let i = 2; i <= 5; i++) {
    const sequence = String(i);
    expect(
      f.stream.receive({
        ...f.shell,
        type: "host.changes",
        fromSequence: String(i - 1),
        throughSequence: sequence,
        changes: [
          { ...upsert("task", task.id, { ...task, revision: sequence }), sequence, ordinal: 0 },
        ],
      }),
    ).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
  }
  await vi.advanceTimersByTimeAsync(1999);
  expect(write).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(write).toHaveBeenCalledTimes(2);
  expect(JSON.parse(write.mock.calls[1]![1])).toMatchObject({ cursor: { afterSequence: "5" } });
});
