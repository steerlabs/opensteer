import { createId } from "@opensteer/core";
import { companyGateReason } from "@opensteer/protocol";
import { afterEach, expect, test, vi } from "vitest";
import { type ScopedClientMessage } from "@opensteer/protocol/personal-sync";
import type { TranscriptItem, TranscriptOrderCursor } from "@opensteer/protocol/transcript";
import { MockPersonalSocket } from "../mock/mock-personal-host.js";
import { HttpHostClient, type HttpHostClientOptions } from "./host-session-client.js";
import {
  createPersonalStreamCache,
  personalCacheFormat,
  type PersonalStreamCache,
  type PersonalStreamCheckpoint,
} from "./personal-stream-cache.js";
import {
  savedStartWaitMs,
  ScopedPersonalStream,
  type PersonalResourcePort,
} from "./scoped-personal-stream.js";
import { memoryCheckpointStorage } from "../test-support/memory-checkpoint-storage.js";
import { detailThread } from "../test-support/scoped-transcript-fixture.js";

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
  const stream = new ScopedPersonalStream(cache, resources);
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
  const { acceptDeferredWork: _folds, cursor: _cursor, ...address } = attach.selected!;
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
  function syncShell() {
    expect(stream.receive(shellSnapshot())).toBe(true);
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

test("web and desktop can checkpoint again when a new socket confirms the same viewer after a failed fence read", async () => {
  const storage = memoryCheckpointStorage();
  const cache = createPersonalStreamCache(storage);
  const fence = vi.fn(cache.fence).mockRejectedValueOnce(new Error("read refused"));
  const f = fixture({ ...cache, fence });
  f.syncShell();
  f.stream.flushCheckpoints();
  await expect(fence.mock.results[0]!.value).rejects.toThrow("read refused");
  expect(fence).toHaveBeenCalledOnce();
  expect(storage.values.size).toBe(0);
  f.stream.attach((frame) => {
    if (frame.type === "client.attach") f.shell.generation = frame.generation;
  });
  f.syncShell();
  f.stream.flushCheckpoints();
  await vi.waitFor(() => expect(storage.values.size).toBe(1));
  expect(fence).toHaveBeenCalledTimes(2);
  f.stream.clear(false);
});

test("fences a pending write at generation replacement and checkpoints installed removals with the cursor", async () => {
  const commits: PersonalStreamCheckpoint[] = [];
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let pause = true;
  const f = fixture({
    ...createPersonalStreamCache(memoryCheckpointStorage()),
    commit: async (checkpoint, current) => {
      if (checkpoint.kind === "detail" && pause) {
        pause = false;
        entered.resolve();
        await release.promise;
      }
      return current() && commits.push(checkpoint) > 0;
    },
  });
  f.syncShell();
  f.syncDetail();
  f.stream.flushCheckpoints();
  await entered.promise;
  try {
    // A frame that skips part of the feed makes the client start the scope over.
    f.stream.receive({
      ...f.address,
      type: "host.changes",
      fromSequence: "4",
      throughSequence: "5",
      changes: [],
    });
    const next = f.sent.at(-1) as Extract<ScopedClientMessage, { type: "client.subscribe" }>;
    expect(next.generation).toBeGreaterThan(f.address.generation);
    expect(next.cursor).toBeUndefined();
    f.stream.receive({
      ...f.address,
      type: "host.changes",
      fromSequence: "1",
      throughSequence: "2",
      changes: [],
    });
    const address = {
      subscriptionId: next.subscriptionId,
      generation: next.generation,
      scope: next.scope,
    };
    f.stream.receive({ ...f.detailSnapshot(), ...address });
    f.stream.receive({ ...address, type: "host.synchronized", throughSequence: "1" });
    f.stream.receive({
      ...address,
      type: "host.changes",
      fromSequence: "1",
      throughSequence: "2",
      changes: [
        { entityKind: "item", entityId: item.id, operation: "remove", sequence: "2", ordinal: 0 },
      ],
    });
  } finally {
    release.resolve();
  }
  f.stream.flushCheckpoints();
  await vi.waitFor(() => expect(commits.filter(({ kind }) => kind === "detail")).toHaveLength(1));
  expect(commits.at(-1)).toMatchObject({ cursor: { afterSequence: "2" }, state: { items: [] } });
});

test("leaving a task before the checkpoint flush still saves what it last showed", async () => {
  const commits: PersonalStreamCheckpoint[] = [];
  const f = fixture({
    ...createPersonalStreamCache(memoryCheckpointStorage()),
    commit: async (checkpoint, current) => {
      return current() && commits.push(checkpoint) > 0;
    },
  });
  f.syncShell();
  f.syncDetail();
  f.stream.receive({
    ...f.address,
    type: "host.changes",
    fromSequence: "1",
    throughSequence: "2",
    changes: [
      {
        entityKind: "item",
        entityId: "added",
        operation: "upsert",
        sequence: "2",
        ordinal: 0,
        value: { ...item, id: "added", revision: "2", position: "2" },
      },
    ],
  });
  // Left at once: the scope is no longer synchronized when the flush comes.
  f.stream.select(undefined);
  expect(f.detail.transcript.getSnapshot().synchronized).toBe(false);
  f.stream.flushCheckpoints();
  await vi.waitFor(() => expect(commits.filter(({ kind }) => kind === "detail")).toHaveLength(1));
  const saved = commits.find(({ kind }) => kind === "detail");
  expect(saved).toMatchObject({ cursor: { afterSequence: "2" } });
  expect(saved?.kind === "detail" && saved.state.items.map(({ id }) => id)).toEqual([
    item.id,
    "added",
  ]);
});

test("a quick return's catch-up never replaces the checkpoint a task left with", async () => {
  const commits: PersonalStreamCheckpoint[] = [];
  const f = fixture({
    ...createPersonalStreamCache(memoryCheckpointStorage()),
    commit: async (checkpoint, current) => {
      return current() && commits.push(checkpoint) > 0;
    },
  });
  f.syncShell();
  f.syncDetail();
  f.stream.select(undefined);
  f.stream.select(threadScope);
  const next = f.sent.findLast((frame) => frame.type === "client.subscribe") as Extract<
    ScopedClientMessage,
    { type: "client.subscribe" }
  >;
  // One replayed commit lands, not yet synchronized, before the flush.
  f.stream.receive({
    subscriptionId: next.subscriptionId,
    generation: next.generation,
    scope: next.scope,
    type: "host.changes",
    fromSequence: "1",
    throughSequence: "2",
    changes: [],
  });
  f.stream.flushCheckpoints();
  await vi.waitFor(() => expect(commits.filter(({ kind }) => kind === "detail")).toHaveLength(1));
  expect(commits.find(({ kind }) => kind === "detail")).toMatchObject({
    cursor: { afterSequence: "1" },
  });
});

test("a task let go for recency still saves its pending checkpoint", async () => {
  const commits: PersonalStreamCheckpoint[] = [];
  const f = fixture({
    ...createPersonalStreamCache(memoryCheckpointStorage()),
    commit: async (checkpoint, current) => {
      return current() && commits.push(checkpoint) > 0;
    },
  });
  f.syncShell();
  f.syncDetail();
  f.stream.select(undefined);
  // Nine other tasks shown and left push the first out of memory before the flush.
  for (let index = 0; index < 9; index++) {
    const scope = { kind: "thread" as const, threadId: createId("thread") };
    f.stream.select(scope);
    // The stream first looks for the task's saved cut, then subscribes.
    const next = await vi.waitFor(() => {
      const subscribe = f.sent.findLast(
        (frame) =>
          frame.type === "client.subscribe" &&
          frame.scope.kind === "thread" &&
          frame.scope.threadId === scope.threadId,
      );
      expect(subscribe).toBeDefined();
      return subscribe as Extract<ScopedClientMessage, { type: "client.subscribe" }>;
    });
    const at = { subscriptionId: next.subscriptionId, generation: next.generation, scope };
    f.stream.receive({
      ...at,
      type: "host.snapshot",
      throughSequence: "1",
      snapshot: {
        ...f.detailSnapshot().snapshot,
        thread: detailThread({ ...task, id: scope.threadId }),
      },
    });
    f.stream.receive({ ...at, type: "host.synchronized", throughSequence: "1" });
  }
  f.stream.select(undefined);
  expect(f.stream.peekDetail(threadScope)).toBeUndefined();
  f.stream.flushCheckpoints();
  await vi.waitFor(() =>
    expect(
      commits.some(
        ({ kind, scope }) => kind === "detail" && scope.scopeKey === `thread:${threadId}`,
      ),
    ).toBe(true),
  );
});

test("a task saved by an app that did not ask for folded work is read whole, once", async () => {
  const { cache, storage } = await savedCache();
  const [key, entry] = [...storage.values].find(([, { value }]) =>
    value.includes('"folded":true'),
  )!;
  storage.values.set(key, { ...entry, value: entry.value.replace('"folded":true,', "") });
  const start = async () => {
    const stream = new ScopedPersonalStream(cache);
    stream.select(threadScope);
    await stream.restore();
    let attach: Extract<ScopedClientMessage, { type: "client.attach" }> | undefined;
    stream.attach((frame) => {
      if (frame.type === "client.attach") attach = frame;
    });
    stream.clear(false);
    return attach!;
  };
  const first = await start();
  // The list is resumed; only the task is read again.
  expect(first.cursor).toBeDefined();
  expect(first.selected).toMatchObject({ acceptDeferredWork: true });
  expect(first.selected!.cursor).toBeUndefined();
  storage.values.set(key, entry);
  expect((await start()).selected!.cursor).toBeDefined();
});

async function savedCache() {
  const storage = memoryCheckpointStorage();
  const cache = createPersonalStreamCache(storage);
  const f = fixture(cache);
  f.syncShell();
  f.syncDetail();
  f.stream.flushCheckpoints();
  await vi.waitFor(() => expect(storage.values.size).toBe(2));
  return { storage, cache };
}

function warmClient(
  cache: PersonalStreamCache,
  reply: (
    socket: MockPersonalSocket,
    attach: Extract<ScopedClientMessage, { type: "client.attach" }>,
  ) => void,
  options: Pick<
    HttpHostClientOptions,
    "authorizationHeader" | "savedStart" | "cacheDeploymentId" | "prepareSocket"
  > = {},
) {
  const reads: string[] = [];
  const order: string[] = [];
  const fetch = vi.fn<typeof globalThis.fetch>(async (input) => {
    reads.push(String(input));
    order.push("http");
    return Response.json(
      { ok: false, error: { code: "not_found", message: "Unavailable", retryable: false } },
      { status: 404 },
    );
  });
  let socket: MockPersonalSocket;
  const connect = vi.fn(() => {
    order.push("socket");
    return (socket = new MockPersonalSocket((raw) => {
      const message = JSON.parse(raw) as ScopedClientMessage;
      if (message.type === "client.attach") reply(socket, message);
    }));
  });
  const client = new HttpHostClient({
    baseUrl: "http://scoped-host",
    streamCache: cache,
    fetch,
    webSocketFactory: connect,
    capabilities: [],
    ...options,
  });
  return { client, connect, fetch, order, reads, socket: () => socket };
}

test("a warm start opens the socket with no HTTP read first and paints the saved cut once the attach reply resumes it", async () => {
  const { cache } = await savedCache();
  const painted: (readonly string[] | undefined)[] = [];
  let attach: Extract<ScopedClientMessage, { type: "client.attach" }> | undefined;
  const warm = warmClient(cache, (socket, message) => {
    attach = message;
    painted.push(warm.client.getSnapshot().tasks?.entries.map(({ thread }) => thread.id));
    const shell = {
      subscriptionId: "shell" as const,
      scope: shellScope,
      generation: message.generation,
    };
    queueMicrotask(() => {
      socket.deliver({ ...shell, type: "host.synchronized", throughSequence: "1" });
      const selected = message.selected!;
      socket.deliver({
        subscriptionId: selected.subscriptionId,
        scope: selected.scope,
        generation: selected.generation,
        type: "host.synchronized",
        throughSequence: "1",
      });
    });
  });
  try {
    warm.client.activateThread(threadId);
    await warm.client.load();
    expect(warm.order[0]).toBe("socket");
    expect(attach?.cursor?.afterSequence).toBe("1");
    expect(attach?.expectedSessionId).toBe(session.sessionId);
    expect(attach?.selected?.cursor?.afterSequence).toBe("1");
    // Nothing saved was shown before the Host answered the attach.
    expect(painted).toEqual([undefined]);
    expect(warm.client.getSnapshot().connection).toBe("connected");
    expect(warm.client.getSnapshot().user?.id).toBe(viewerId);
    expect(warm.client.getSnapshot().tasks?.entries.map(({ thread }) => thread.id)).toEqual([
      threadId,
    ]);
    expect(warm.client.getThreadTranscript(threadId)?.getSnapshot().entries).toHaveLength(1);
  } finally {
    warm.client.dispose();
  }
});

test("a saved cut for another session is discarded on attach and never shown", async () => {
  const { cache, storage } = await savedCache();
  const otherViewer = createId("user");
  const otherTask = { ...task, id: createId("thread") };
  const seen = new Set<string>();
  const warm = warmClient(cache, (socket, message) => {
    const address = {
      subscriptionId: "shell" as const,
      scope: shellScope,
      generation: message.generation,
    };
    queueMicrotask(() => {
      socket.deliver({
        ...address,
        type: "host.snapshot",
        throughSequence: "7",
        snapshot: {
          deploymentId,
          viewerId: otherViewer,
          epoch,
          session: {
            ...session,
            sessionId: createId("authSession"),
            user: { ...session.user, id: otherViewer },
          },
          tasks: [otherTask],
          attention: [],
          attentionHasMore: false,
          visits: [],
          counts,
          ...shellLists,
          recentTaskIds: [otherTask.id],
        },
      });
      socket.deliver({ ...address, type: "host.synchronized", throughSequence: "7" });
    });
  });
  const stop = warm.client.subscribe(() => {
    for (const entry of warm.client.getSnapshot().tasks?.entries ?? []) seen.add(entry.thread.id);
  });
  try {
    await warm.client.load();
    expect(warm.client.getSnapshot().user?.id).toBe(otherViewer);
    expect([...seen]).toEqual([otherTask.id]);
    await vi.waitFor(() => expect(storage.values.size).toBe(0));
  } finally {
    stop();
    warm.client.dispose();
  }
});

test("a saved cut whose epoch the attach reply does not confirm is never shown, and a read after logout is ignored", async () => {
  const { cache, storage } = await savedCache();
  const fresh = new ScopedPersonalStream(cache);
  fresh.select(threadScope);
  await fresh.restore();
  const sent: ScopedClientMessage[] = [];
  fresh.attach((frame) => sent.push(frame));
  const attach = sent[0] as Extract<ScopedClientMessage, { type: "client.attach" }>;
  expect(attach.cursor?.afterSequence).toBe("1");
  expect(fresh.shell.getSnapshot().snapshot).toBeNull();
  expect(fresh.detail(threadScope).transcript.getSnapshot().items.size).toBe(0);
  const shell = {
    scope: shellScope,
    subscriptionId: "shell" as const,
    generation: attach.generation,
  };
  const replaced = crypto.randomUUID();
  fresh.receive({
    ...shell,
    type: "host.snapshot",
    throughSequence: "1",
    snapshot: {
      deploymentId,
      viewerId,
      epoch: replaced,
      session,
      tasks: [],
      attention: [],
      attentionHasMore: false,
      visits: [],
      counts,
      ...shellLists,
    },
  });
  fresh.receive({ ...shell, type: "host.synchronized", throughSequence: "1" });
  expect(fresh.shell.getSnapshot().snapshot).toMatchObject({ epoch: replaced, tasks: [] });
  expect(fresh.detail(threadScope).transcript.getSnapshot().items.size).toBe(0);
  await vi.waitFor(() => expect(storage.values.size).toBe(0));

  const again = await savedCache();
  const gate = Promise.withResolvers<void>();
  const next = new ScopedPersonalStream({
    ...again.cache,
    latestShell: async (id) => {
      await gate.promise;
      return again.cache.latestShell(id);
    },
  });
  const reading = next.restore();
  next.clear(true);
  gate.resolve();
  await reading;
  const after: ScopedClientMessage[] = [];
  next.attach((frame) => after.push(frame));
  expect(
    (after[0] as Extract<ScopedClientMessage, { type: "client.attach" }>).cursor,
  ).toBeUndefined();
});

test("replays a full saved history window with updated and removed active overlays", async () => {
  const storage = memoryCheckpointStorage();
  const cache = createPersonalStreamCache(storage);
  const f = fixture(cache);
  const history = Array.from({ length: 50 }, (_, i) => {
    const id = createId("message");
    return { ...item, id, messageId: id, position: String(i + 3) };
  });
  const tool = {
    ...item,
    kind: "tool",
    id: "tool-a",
    toolCallId: "call-a",
    step: { kind: "other", effect: "write" } as const,
    view: { status: "running" },
  } satisfies TranscriptItem;
  const { messageId: _unused, ...active } = tool;
  const other = { ...active, id: "tool-b", toolCallId: "call-b", position: "2" };
  f.syncShell();
  const frame = f.detailSnapshot(history);
  f.stream.receive({
    ...frame,
    snapshot: {
      ...frame.snapshot,
      nextBefore: null,
      activeItems: [active, other],
    },
  });
  f.stream.receive({ ...f.address, type: "host.synchronized", throughSequence: "1" });
  f.stream.receive({
    ...f.address,
    type: "host.changes",
    fromSequence: "1",
    throughSequence: "2",
    changes: [
      {
        sequence: "2",
        ordinal: 0,
        entityKind: "item",
        entityId: active.id,
        operation: "upsert",
        value: { ...active, revision: "2", view: { status: "running", title: "Updated" } },
      },
      { sequence: "2", ordinal: 1, entityKind: "item", entityId: other.id, operation: "remove" },
    ],
  });
  f.stream.flushCheckpoints();
  await vi.waitFor(() =>
    expect(
      [...storage.values.values()].some(({ value }) => value.includes('"afterSequence":"2"')),
    ).toBe(true),
  );
  const fresh = new ScopedPersonalStream(createPersonalStreamCache(storage));
  fresh.select(threadScope);
  await fresh.restore();
  const sent: ScopedClientMessage[] = [];
  fresh.attach((message) => sent.push(message));
  const attach = sent[0] as Extract<ScopedClientMessage, { type: "client.attach" }>;
  expect(attach.selected?.cursor?.afterSequence).toBe("2");
  fresh.receive({
    scope: shellScope,
    subscriptionId: "shell",
    generation: attach.generation,
    type: "host.synchronized",
    throughSequence: "1",
  });
  // The saved cut stays unpublished until the Host answers on its own subscription.
  expect(fresh.detail(threadScope).transcript.getSnapshot().items.size).toBe(0);
  const selected = attach.selected!;
  fresh.receive({
    scope: selected.scope,
    subscriptionId: selected.subscriptionId,
    generation: selected.generation,
    type: "host.synchronized",
    throughSequence: "2",
  });
  expect(fresh.detail(threadScope).transcript.getSnapshot().items.size).toBe(51);
  expect(fresh.detail(threadScope).transcript.getSnapshot().items.get(active.id)?.revision).toBe(
    "2",
  );
  expect(fresh.detail(threadScope).transcript.getSnapshot().items.has(other.id)).toBe(false);
});

test("a burst of durable frames writes one checkpoint, for the changed scope only, after 2 s", async () => {
  vi.useFakeTimers();
  const storage = memoryCheckpointStorage();
  const writes: string[] = [];
  const write = storage.write;
  storage.write = async (key, value, guard) => {
    writes.push(JSON.parse(key)[4] as string);
    return write(key, value, guard);
  };
  const f = fixture(createPersonalStreamCache(storage));
  f.syncShell();
  f.syncDetail();
  await vi.advanceTimersByTimeAsync(2_000);
  expect(writes.sort()).toEqual(["shell", `thread:${threadId}`]);
  writes.length = 0;
  for (let sequence = 2; sequence <= 21; sequence++)
    f.stream.receive({
      ...f.address,
      type: "host.changes",
      fromSequence: String(sequence - 1),
      throughSequence: String(sequence),
      changes: [
        {
          sequence: String(sequence),
          ordinal: 0,
          entityKind: "item",
          entityId: item.id,
          operation: "upsert",
          value: { ...item, revision: String(sequence) },
        },
      ],
    });
  await vi.advanceTimersByTimeAsync(1_999);
  expect(writes).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  expect(writes).toEqual([`thread:${threadId}`]);
  const saved = await createPersonalStreamCache(storage).load({
    deploymentId,
    viewerId,
    epoch,
    scopeKey: `thread:${threadId}`,
    format: personalCacheFormat,
  });
  expect(saved?.cursor?.afterSequence).toBe("21");
  // Going to the background writes what changed at once.
  f.stream.receive({
    ...f.address,
    type: "host.changes",
    fromSequence: "21",
    throughSequence: "22",
    changes: [],
  });
  f.stream.setBackground(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(writes).toEqual([`thread:${threadId}`, `thread:${threadId}`]);
});

test("a task observed after the socket opened paints its saved cut and resumes from it", async () => {
  const { cache } = await savedCache();
  const stream = new ScopedPersonalStream(cache);
  const sent: ScopedClientMessage[] = [];
  stream.attach((frame) => sent.push(frame));
  const attach = sent[0] as Extract<ScopedClientMessage, { type: "client.attach" }>;
  const shell = {
    scope: shellScope,
    subscriptionId: "shell" as const,
    generation: attach.generation,
  };
  stream.receive({
    ...shell,
    type: "host.snapshot",
    throughSequence: "1",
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
  stream.receive({ ...shell, type: "host.synchronized", throughSequence: "1" });
  sent.length = 0;
  const release = stream.observe(threadScope);
  // The saved cut is read before the subscription, so it can carry a cursor.
  expect(sent).toEqual([]);
  await vi.waitFor(() => expect(sent).toHaveLength(1));
  expect(sent[0]).toMatchObject({ type: "client.subscribe", cursor: { afterSequence: "1" } });
  expect(stream.detail(threadScope).transcript.getSnapshot().items.has(item.id)).toBe(true);
  release();
});

function attachedWith(
  cache: PersonalStreamCache,
  tasks: readonly (typeof task)[],
): {
  stream: ScopedPersonalStream;
  sent: ScopedClientMessage[];
  shell: { scope: typeof shellScope; subscriptionId: "shell"; generation: number };
} {
  const stream = new ScopedPersonalStream(cache);
  const sent: ScopedClientMessage[] = [];
  stream.attach((frame) => sent.push(frame));
  const attach = sent[0] as Extract<ScopedClientMessage, { type: "client.attach" }>;
  const shell = {
    scope: shellScope,
    subscriptionId: "shell" as const,
    generation: attach.generation,
  };
  stream.receive({
    ...shell,
    type: "host.snapshot",
    throughSequence: "1",
    snapshot: {
      deploymentId,
      viewerId,
      epoch,
      session,
      tasks: [...tasks],
      attention: [],
      attentionHasMore: false,
      visits: [],
      counts,
      ...shellLists,
    },
  });
  stream.receive({ ...shell, type: "host.synchronized", throughSequence: "1" });
  sent.length = 0;
  return { stream, sent, shell };
}

test("a saved task the shell does not list is never shown before the Host answers, and a removal drops it", async () => {
  const { cache, storage } = await savedCache();
  // The task was purged while this device was away: the shell no longer lists it.
  const { stream, sent } = attachedWith(cache, []);
  const shown: number[] = [];
  const detail = stream.detail(threadScope);
  detail.transcript.subscribe(() => shown.push(detail.transcript.getSnapshot().items.size));
  stream.observe(threadScope);
  await vi.waitFor(() => expect(sent).toHaveLength(1));
  const subscribe = sent[0] as Extract<ScopedClientMessage, { type: "client.subscribe" }>;
  // The saved cut still supplies the resume cursor, but nothing from it is published.
  expect(subscribe.cursor?.afterSequence).toBe("1");
  expect(detail.transcript.getSnapshot().items.size).toBe(0);
  stream.receive({
    scope: subscribe.scope,
    subscriptionId: subscribe.subscriptionId,
    generation: subscribe.generation,
    type: "host.removed",
    reason: "unavailable",
  });
  stream.flushCheckpoints();
  expect(shown.every((size) => size === 0)).toBe(true);
  await vi.waitFor(() =>
    expect([...storage.values.keys()].some((key) => key.includes(`thread:${threadId}`))).toBe(
      false,
    ),
  );
});

test("a task the shell removes takes its saved cut with it, from memory and disk", async () => {
  const { cache, storage } = await savedCache();
  const { stream, shell } = attachedWith(cache, [task]);
  const release = stream.observe(threadScope);
  await vi.waitFor(() =>
    expect(stream.detail(threadScope).transcript.getSnapshot().items.size).toBe(1),
  );
  release();
  stream.receive({
    ...shell,
    type: "host.changes",
    fromSequence: "1",
    throughSequence: "2",
    changes: [
      { entityKind: "task", entityId: threadId, operation: "remove", sequence: "2", ordinal: 0 },
    ],
  });
  expect(stream.peekDetail(threadScope)?.transcript.getSnapshot().items.size ?? 0).toBe(0);
  await vi.waitFor(() =>
    expect([...storage.values.keys()].some((key) => key.includes(`thread:${threadId}`))).toBe(
      false,
    ),
  );
});

test("a 401 on any unrelated request ends the session and clears its saved state", async () => {
  const { cache, storage } = await savedCache();
  const warm = warmClient(cache, (socket, message) => {
    queueMicrotask(() =>
      socket.deliver({
        subscriptionId: "shell",
        scope: shellScope,
        generation: message.generation,
        type: "host.synchronized",
        throughSequence: "1",
      }),
    );
  });
  try {
    await warm.client.load();
    expect(warm.client.getSnapshot()).toMatchObject({
      session: "authenticated",
      connection: "connected",
    });
    warm.fetch.mockImplementation(async () =>
      Response.json(
        { ok: false, error: { code: "unauthorized", message: "Signed out", retryable: false } },
        { status: 401 },
      ),
    );
    // A read the saved state has nothing to do with: the refusal still ends the session.
    await warm.client.rpc["machines.list"]({}).catch(() => undefined);
    expect(warm.client.getSnapshot().session).toBe("authentication-required");
    await vi.waitFor(() => expect(storage.values.size, "The saved state was kept").toBe(0));
  } finally {
    warm.client.dispose();
  }
});

test("a refusal before any viewer is known still clears that Deployment's saved state", async () => {
  const { cache, storage } = await savedCache();
  const stream = new ScopedPersonalStream(cache, undefined, deploymentId);
  stream.clear(true);
  await vi.waitFor(() => expect(storage.values.size).toBe(0));
  expect(await new ScopedPersonalStream(cache, undefined, deploymentId).restore()).toBeUndefined();
});

test("stalled saved-state storage never holds the attach", async () => {
  const { cache } = await savedCache();
  const late = Promise.withResolvers<void>();
  const stalled: PersonalStreamCache = {
    ...cache,
    latestShell: async (id) => {
      await late.promise;
      return cache.latestShell(id);
    },
  };
  let attach: Extract<ScopedClientMessage, { type: "client.attach" }> | undefined;
  const warm = warmClient(stalled, (_socket, message) => {
    attach = message;
  });
  try {
    void warm.client.load();
    await vi.waitFor(() => expect(attach).toBeDefined(), { timeout: 1_000 });
    expect(attach?.cursor).toBeUndefined();
  } finally {
    late.resolve();
    warm.client.dispose();
  }
});

test("a stalled saved read never holds a task's subscription on a healthy socket", async () => {
  const { cache } = await savedCache();
  const late = Promise.withResolvers<null>();
  const stalled: PersonalStreamCache = { ...cache, load: () => late.promise };
  const { stream, sent } = attachedWith(stalled, [task]);
  stream.observe(threadScope);
  await vi.waitFor(() => expect(sent).toHaveLength(1), { timeout: 1_000 });
  const subscribe = sent[0] as Extract<ScopedClientMessage, { type: "client.subscribe" }>;
  expect(subscribe).toMatchObject({ type: "client.subscribe", scope: threadScope });
  expect(subscribe.cursor).toBeUndefined();
  // The read that lands afterwards is dropped: nothing is installed under the live subscription.
  late.resolve(null);
  await late.promise;
  expect(sent).toHaveLength(1);
});

const immediate = { savedStart: "immediate", cacheDeploymentId: deploymentId } as const;

test.each([
  ["a browser's cookie goes by itself", undefined, true],
  ["a phone waits for its verified header", () => null, false],
] as const)(
  "after a saved start, a tab's picture: %s",
  async (_name, authorizationHeader, shown) => {
    const { cache } = await savedCache();
    const { client } = warmClient(cache, () => {}, {
      ...immediate,
      ...(authorizationHeader ? { authorizationHeader } : {}),
    });
    try {
      await vi.waitFor(() => expect(client.getSnapshot().deploymentId).toBe(deploymentId));
      const picture = client.tabPreviewSource(createId("tab"), { ref: "r", width: 10, height: 10 });
      expect(picture !== null).toBe(shown);
    } finally {
      client.dispose();
    }
  },
);

test("a browser that starts on what it saved gives way to the company's page at a closed gate", async () => {
  const { cache } = await savedCache();
  const { client, connect, fetch, socket } = warmClient(cache, () => {}, immediate);
  // The Home refuses the socket, and says why to whoever asks it.
  fetch.mockImplementation(async () =>
    Response.json(
      {
        ok: false,
        error: {
          code: "conflict",
          message: "This computer belongs to Acme.",
          reason: companyGateReason,
          retryable: false,
        },
      },
      { status: 409 },
    ),
  );
  try {
    void client.load().catch(() => undefined);
    await vi.waitFor(() => expect(connect).toHaveBeenCalled());
    socket().emit("error", {});
    await vi.waitFor(() =>
      expect(client.connection.getSnapshot()).toMatchObject({ issue: { code: "company" } }),
    );
  } finally {
    client.dispose();
  }
});

test("a login-bound start shows the open task's saved words in the same update as the list", async () => {
  const { cache } = await savedCache();
  const load = vi.spyOn(cache, "load");
  const { client, order } = warmClient(cache, () => {}, immediate);
  client.activateThread(threadId);
  const words: number[] = [];
  const stop = client.subscribe(() => {
    if (client.getSnapshot().tasks?.entries.length)
      words.push(client.getThreadTranscript(threadId)!.getSnapshot().entries.length);
  });
  try {
    await vi.waitFor(() => expect(words.length).toBeGreaterThan(0));
    expect(words[0]).toBe(1);
    await vi.waitFor(() =>
      expect(client.getThreadTranscript(threadId)!.getSnapshot().savedStateRead).toBe(true),
    );
    expect(load.mock.calls.filter(([scope]) => scope.scopeKey !== "tabs")).toHaveLength(1);
    expect(order).toEqual([]);
  } finally {
    stop();
    client.dispose();
  }
});

test.each(["viewerId", "deploymentId", "epoch"] as const)(
  "the first list never shows a task saved for another %s",
  async (field) => {
    const { cache } = await savedCache();
    const stream = new ScopedPersonalStream(
      {
        ...cache,
        async load(key) {
          const held = await cache.load(key);
          if (held?.kind !== "detail") throw new Error("Missing fixture detail");
          const mismatch = { [field]: crypto.randomUUID() };
          return {
            ...held,
            scope: { ...held.scope, ...mismatch },
            cursor: { ...held.cursor, ...mismatch },
          };
        },
      },
      undefined,
      deploymentId,
      undefined,
      undefined,
      "immediate",
    );
    stream.select(threadScope);
    const detail = stream.detail(threadScope);
    const seen: number[] = [];
    const stop = detail.transcript.subscribe(() =>
      seen.push(detail.transcript.getSnapshot().items.size),
    );
    try {
      await stream.restore();
      expect(stream.shell.getSnapshot().tasks.has(threadId)).toBe(true);
      expect(seen.every((count) => count === 0)).toBe(true);
      expect(detail.transcript.getSnapshot().snapshot).toBeNull();
    } finally {
      stop();
      stream.clear(false);
    }
  },
);

test("clearing the viewer while the task is read fences both the saved list and the words", async () => {
  const { cache } = await savedCache();
  const stream = new ScopedPersonalStream(
    {
      ...cache,
      async load(key) {
        const held = await cache.load(key);
        await cache.removeViewer({ deploymentId, viewerId });
        return held;
      },
    },
    undefined,
    deploymentId,
    undefined,
    undefined,
    "immediate",
  );
  stream.select(threadScope);
  await stream.restore();
  expect(stream.shell.getSnapshot().snapshot).toBeNull();
  expect(stream.detail(threadScope).transcript.getSnapshot().snapshot).toBeNull();
  stream.clear(false);
});

test("a task read that outlives the saved list cannot publish after viewer removal", async () => {
  const { cache } = await savedCache();
  const gate = Promise.withResolvers<void>();
  const stream = new ScopedPersonalStream(
    {
      ...cache,
      async load(key) {
        const held = await cache.load(key);
        await gate.promise;
        return held;
      },
    },
    undefined,
    deploymentId,
    undefined,
    undefined,
    "immediate",
  );
  stream.select(threadScope);
  try {
    await vi.waitFor(() => expect(stream.shell.getSnapshot().tasks.has(threadId)).toBe(true));
    await cache.removeViewer({ deploymentId, viewerId });
    gate.resolve();
    await stream.restore();
    expect(stream.detail(threadScope).transcript.getSnapshot().snapshot).toBeNull();
  } finally {
    stream.clear(false);
  }
});

test.each([0, 5])(
  "the list appears after %i ms of tab storage even when the open task takes 80 ms",
  async (tabsMs) => {
    const { cache } = await savedCache();
    vi.useFakeTimers();
    const tabs = Promise.withResolvers<void>();
    const words = Promise.withResolvers<void>();
    const stream = new ScopedPersonalStream(
      {
        ...cache,
        async load(key) {
          await (key.scopeKey === "tabs" ? tabs : words).promise;
          return cache.load(key);
        },
      },
      undefined,
      deploymentId,
      undefined,
      undefined,
      "immediate",
      tabsMs ? { saved: () => null, restore: () => {} } : undefined,
    );
    stream.select(threadScope);
    const detail = stream.detail(threadScope);
    try {
      await vi.advanceTimersByTimeAsync(tabsMs);
      tabs.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(stream.shell.getSnapshot().tasks.has(threadId)).toBe(true);
      expect(detail.transcript.getSnapshot().items.size).toBe(0);
      await vi.advanceTimersByTimeAsync(80 - tabsMs);
      words.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(detail.transcript.getSnapshot().items.size).toBe(1);
    } finally {
      stream.clear(false);
      vi.useRealTimers();
    }
  },
);

test("a slow read of the open task's saved words does not hold the saved list back", async () => {
  const { cache } = await savedCache();
  const gate = Promise.withResolvers<void>();
  const load = vi.fn(async (scope: Parameters<PersonalStreamCache["load"]>[0]) => {
    if (scope.scopeKey !== "tabs") await gate.promise;
    return cache.load(scope);
  });
  const { client } = warmClient({ ...cache, load }, () => {}, immediate);
  client.activateThread(threadId);
  try {
    await vi.waitFor(() => expect(client.getSnapshot().tasks?.entries).toHaveLength(1));
    const transcript = client.getThreadTranscript(threadId)!;
    expect(transcript.getSnapshot().entries).toEqual([]);
    gate.resolve();
    await vi.waitFor(() => expect(transcript.getSnapshot().entries).toHaveLength(1));
    // The read already under way served both.
    expect(load.mock.calls.filter(([scope]) => scope.scopeKey !== "tabs")).toHaveLength(1);
  } finally {
    client.dispose();
  }
});

test("a login-bound start shows the shell and observed details without opening a socket or reading the Host", async () => {
  const { cache } = await savedCache();
  const shell = (await cache.latestShell())!;
  const latestShell = vi.spyOn(cache, "latestShell").mockResolvedValue({
    ...shell,
    state: {
      ...shell.state,
      counts: { ...counts, pendingRequestCount: 1 },
      activeNextBefore: "active",
      nextBefore: "next",
    },
  });
  const gate = Promise.withResolvers<void>();
  const warm = warmClient(
    {
      ...cache,
      load: async (scope) => {
        await gate.promise;
        return cache.load(scope);
      },
    },
    () => {},
    immediate,
  );
  const { client } = warm;
  const missing = createId("thread");
  const release = client.observeThread(missing);
  try {
    expect(latestShell).toHaveBeenCalledExactlyOnceWith(deploymentId, expect.any(Function));
    await vi.waitFor(() => expect(client.getSnapshot().tasks?.entries).toHaveLength(1));
    expect(client.getSnapshot()).toMatchObject({
      user: session.user,
      session: "authenticated",
      sessionId: session.sessionId,
      can: session.can,
      pendingRequestCount: 1,
    });
    expect(client.getSnapshot().connection).not.toBe("connected");
    expect(client.connection.getSnapshot().scope).toBeNull();
    expect(client.deploymentPosition()).toBeNull();
    client.activateThread(threadId);
    const transcript = client.getThreadTranscript(threadId)!;
    const empty = client.getThreadTranscript(missing)!;
    expect(empty.getSnapshot().savedStateRead).toBe(false);
    const changes = vi.fn();
    const stop = transcript.subscribe(changes);
    gate.resolve();
    await vi.waitFor(() => expect(transcript.getSnapshot().entries).toHaveLength(1));
    expect(changes).toHaveBeenCalledTimes(1);
    stop();
    expect(transcript.getSnapshot()).toMatchObject({
      synchronized: false,
      cuts: 1,
      savedStateRead: true,
    });
    expect(empty.getSnapshot()).toMatchObject({
      synchronized: false,
      entries: [],
      cuts: 0,
      savedStateRead: true,
    });
    expect(warm.order).toEqual([]);
  } finally {
    release();
    client.dispose();
  }
});

test("a rejected socket preparation cannot prevent an immediate saved start", async () => {
  const { cache } = await savedCache();
  const prepareSocket = vi.fn(async () => {
    throw new Error("Offline");
  });
  const warm = warmClient(cache, () => {}, { ...immediate, prepareSocket });
  try {
    void warm.client.load();
    await vi.waitFor(() => expect(warm.client.getSnapshot().tasks?.entries).toHaveLength(1));
    expect(prepareSocket).toHaveBeenCalled();
    expect(warm.connect).not.toHaveBeenCalled();
    expect(warm.client.getSnapshot().connection).not.toBe("connected");
    expect(warm.client.connection.getSnapshot().scope).toBeNull();
  } finally {
    warm.client.dispose();
  }
});

test("a Skip before the Home is here is told to it once, when it is", async () => {
  const { cache } = await savedCache();
  const attached = Promise.withResolvers<Extract<ScopedClientMessage, { type: "client.attach" }>>();
  const warm = warmClient(cache, (_, message) => attached.resolve(message), immediate);
  const { client } = warm;
  const finishes: string[] = [];
  const reply = Promise.withResolvers<Response>();
  const fetch = warm.fetch.getMockImplementation()!;
  warm.fetch.mockImplementation(async (input, init) => {
    if (!String(init?.body).includes('"settings.aiSetup.finish"')) return fetch(input, init);
    finishes.push(client.getSnapshot().connection);
    return reply.promise;
  });
  try {
    await vi.waitFor(() => expect(client.getSnapshot().user?.id).toBe(viewerId));
    const ready = client.load();
    const { generation } = await attached.promise;
    const skipped = client.finishAiSetup();
    warm.socket().deliver({
      subscriptionId: "shell",
      scope: shellScope,
      generation,
      type: "host.synchronized",
      throughSequence: "1",
    });
    await ready;
    await vi.waitFor(() => expect(finishes.at(-1)).toBe("connected"));
    reply.resolve(new Response(null, { status: 503 }));
    await skipped.catch(() => undefined);
    expect(finishes).toEqual(["connected"]);
  } finally {
    client.dispose();
  }
});

test("an immediate start joins the construction read and resumes both cuts without repainting", async () => {
  const { cache } = await savedCache();
  const latestShell = vi.spyOn(cache, "latestShell");
  const load = vi.spyOn(cache, "load");
  const attached = Promise.withResolvers<Extract<ScopedClientMessage, { type: "client.attach" }>>();
  const warm = warmClient(cache, (_, message) => attached.resolve(message), immediate);
  const { client } = warm;
  try {
    client.activateThread(threadId);
    const transcript = client.getThreadTranscript(threadId)!;
    const ready = client.load();
    const attach = await attached.promise;
    expect(latestShell).toHaveBeenCalledTimes(1);
    expect(load).toHaveBeenCalledTimes(1);
    expect(attach).toMatchObject({
      expectedSessionId: session.sessionId,
      cursor: { afterSequence: "1" },
      selected: { cursor: { afterSequence: "1" } },
    });
    expect(client.getSnapshot().connection).not.toBe("connected");
    expect(client.connection.getSnapshot().scope).toBeNull();
    expect(warm.reads).toEqual([]);
    const entries = transcript.getSnapshot().entries;
    expect(entries).toHaveLength(1);
    const lists: string[][] = [];
    const stop = client.subscribe(() =>
      lists.push(client.getSnapshot().tasks?.entries.map(({ thread }) => thread.id) ?? []),
    );
    const shown: number[] = [];
    const stopTranscript = transcript.subscribe(() =>
      shown.push(transcript.getSnapshot().entries.length),
    );
    const address = {
      subscriptionId: "shell" as const,
      scope: shellScope,
      generation: attach.generation,
    };
    warm.socket().deliver({
      ...address,
      type: "host.changes",
      fromSequence: "1",
      throughSequence: "2",
      changes: [],
    });
    warm.socket().deliver({ ...address, type: "host.synchronized", throughSequence: "2" });
    const { subscriptionId, scope, generation } = attach.selected!;
    warm.socket().deliver({
      subscriptionId,
      scope,
      generation,
      type: "host.synchronized",
      throughSequence: "1",
    });
    await ready;
    stop();
    stopTranscript();
    expect(client.getSnapshot().connection).toBe("connected");
    expect(client.connection.getSnapshot().scope?.viewerId).toBe(viewerId);
    expect(lists.length).toBeGreaterThan(0);
    for (const ids of lists) expect(ids).toEqual([threadId]);
    expect(shown).toEqual([1]);
    expect(transcript.getSnapshot().entries).toBe(entries);
    expect(transcript.getSnapshot()).toMatchObject({ synchronized: true, cuts: 1 });
  } finally {
    client.dispose();
  }
});

test.each(["viewer", "session", "deployment", "epoch"])(
  "a different %s replaces the immediate cut, forgets the prior viewer and purges storage",
  async (difference) => {
    const { cache, storage } = await savedCache();
    const user = difference === "viewer" ? { ...session.user, id: createId("user") } : session.user;
    const nextSession = {
      ...session,
      user,
      sessionId: difference === "session" ? createId("authSession") : session.sessionId,
      can: { ...session.can, createTasks: false },
    };
    const otherTask = { ...task, id: createId("thread"), revision: "0" };
    const warm = warmClient(
      cache,
      (socket, message) => {
        const address = {
          scope: shellScope,
          subscriptionId: "shell" as const,
          generation: message.generation,
          throughSequence: "0",
        };
        socket.deliver({
          ...address,
          type: "host.snapshot",
          snapshot: {
            ...shellLists,
            deploymentId: difference === "deployment" ? createId("deployment") : deploymentId,
            epoch: difference === "epoch" ? crypto.randomUUID() : epoch,
            viewerId: user.id,
            session: nextSession,
            tasks: [otherTask],
            recentTaskIds: [otherTask.id],
            attention: [],
            attentionHasMore: false,
            visits: [],
            counts,
          },
        });
        socket.deliver({ ...address, type: "host.synchronized" });
      },
      immediate,
    );
    const { client } = warm;
    try {
      client.activateThread(threadId);
      const transcript = client.getThreadTranscript(threadId)!;
      await vi.waitFor(() => expect(transcript.getSnapshot().entries).toHaveLength(1));
      expect(client.getSnapshot().threads.map(({ id }) => id)).toContain(threadId);
      await client.load();
      expect(client.getSnapshot()).toMatchObject({
        connection: "connected",
        sessionId: nextSession.sessionId,
        user,
        can: nextSession.can,
      });
      expect(client.getSnapshot().threads.map(({ id }) => id)).not.toContain(threadId);
      expect(client.getSnapshot().tasks?.entries.map(({ thread }) => thread.id)).toEqual([
        otherTask.id,
      ]);
      expect(transcript.getSnapshot().entries).toEqual([]);
      await vi.waitFor(() => expect(storage.values.size).toBe(0));
    } finally {
      client.dispose();
    }
  },
);

test.each([
  "disconnect",
  "disconnect after shell confirmation",
  "disconnect after disk read",
  "sign out",
  "session refusal",
  "viewer mismatch",
] as const)(
  "an immediate transcript arriving after the subscription deadline and %s",
  async (outcome) => {
    const { cache } = await savedCache();
    const gate = Promise.withResolvers<void>();
    const attached =
      Promise.withResolvers<Extract<ScopedClientMessage, { type: "client.attach" }>>();
    const warm = warmClient(
      {
        ...cache,
        load: async (key) => {
          const held = await cache.load(key);
          await gate.promise;
          return held;
        },
      },
      (_, message) => attached.resolve(message),
      immediate,
    );
    const { client } = warm;
    try {
      await client.initialSavedState;
      void client.load();
      const attach = await attached.promise;
      const socket = warm.socket();
      if (outcome === "disconnect after shell confirmation") {
        socket.deliver({
          type: "host.synchronized",
          scope: shellScope,
          subscriptionId: "shell",
          generation: attach.generation,
          throughSequence: "1",
        });
      }
      vi.useFakeTimers();
      client.activateThread(threadId);
      const transcript = client.getThreadTranscript(threadId)!;
      const shown: number[] = [];
      transcript.subscribe(() => shown.push(transcript.getSnapshot().entries.length));
      await vi.advanceTimersByTimeAsync(savedStartWaitMs);
      const sent = socket.sent.map((raw) => JSON.parse(raw) as ScopedClientMessage);
      const subscription = sent.find((frame) => frame.type === "client.subscribe")!;
      expect(subscription.scope).toEqual(threadScope);
      expect(subscription.cursor).toBeUndefined();
      if (outcome === "sign out") {
        warm.fetch.mockImplementation(async () => Response.json({ ok: true, data: {} }));
        await client.rpc["auth.signOut"]({});
      } else if (outcome === "session refusal") {
        socket.emit("close", { code: 4401, reason: "Session ended" });
      } else {
        if (outcome === "viewer mismatch") {
          const user = { ...session.user, id: createId("user") };
          const shell = fixture().shellSnapshot();
          socket.deliver({
            ...shell,
            generation: attach.generation,
            snapshot: { ...shell.snapshot, viewerId: user.id, session: { ...session, user } },
          });
          expect(client.getSnapshot().user?.id).toBe(user.id);
        }
        if (outcome === "disconnect after disk read") {
          gate.resolve();
          await vi.advanceTimersByTimeAsync(0);
          expect(transcript.getSnapshot().entries).toEqual([]);
        }
        socket.emit("close", { code: 1006, reason: "" });
      }
      gate.resolve();
      await vi.advanceTimersByTimeAsync(0);
      if (outcome.startsWith("disconnect"))
        expect(transcript.getSnapshot().entries).toHaveLength(1);
      else {
        expect(transcript.getSnapshot().entries).toEqual([]);
        expect(shown.every((count) => count === 0)).toBe(true);
      }
    } finally {
      client.dispose();
    }
  },
);

test.each(["disconnect", "session refusal"])(
  "a shell arriving during an unconfirmed attach is restored only on a transient failure (%s)",
  async (outcome) => {
    const { cache } = await savedCache();
    const late = Promise.withResolvers<Awaited<ReturnType<typeof cache.latestShell>>>();
    const attached =
      Promise.withResolvers<Extract<ScopedClientMessage, { type: "client.attach" }>>();
    const warm = warmClient(
      { ...cache, latestShell: () => late.promise },
      (_, message) => attached.resolve(message),
      immediate,
    );
    const shown: string[] = [];
    warm.client.subscribe(() => {
      const user = warm.client.getSnapshot().user;
      if (user) shown.push(user.id);
    });
    try {
      warm.client.activateThread(threadId);
      void warm.client.load();
      const attach = await attached.promise;
      expect(attach.cursor).toBeUndefined();
      late.resolve(await cache.latestShell());
      await warm.client.initialSavedState;
      expect(shown).toEqual([]);
      if (outcome === "disconnect") {
        warm.socket().emit("close", { code: 1006, reason: "" });
        await vi.waitFor(() =>
          expect(warm.client.getThreadTranscript(threadId)?.getSnapshot().entries).toHaveLength(1),
        );
        expect(warm.client.getSnapshot().user?.id).toBe(viewerId);
      } else {
        warm.socket().emit("close", { code: 4401, reason: "Session ended" });
        await vi.waitFor(async () => expect(await cache.latestShell()).toBeNull());
        expect(shown).toEqual([]);
      }
    } finally {
      warm.client.dispose();
    }
  },
);

test("a stalled immediate shell never holds attach or replaces the Host's confirmed identity", async () => {
  const { cache } = await savedCache();
  const saved = await cache.latestShell();
  const late = Promise.withResolvers<typeof saved>();
  const latestShell = vi.fn(() => late.promise);
  const next = createId("authSession");
  const warm = warmClient(
    { ...cache, latestShell },
    (socket, message) => {
      const address = {
        scope: shellScope,
        subscriptionId: "shell" as const,
        generation: message.generation,
        throughSequence: "2",
      };
      socket.deliver({
        ...address,
        type: "host.snapshot",
        snapshot: {
          ...shellLists,
          deploymentId,
          epoch,
          viewerId,
          session: { ...session, sessionId: next },
          tasks: [],
          attention: [],
          attentionHasMore: false,
          visits: [],
          counts,
        },
      });
      socket.deliver({ ...address, type: "host.synchronized" });
    },
    immediate,
  );
  try {
    await warm.client.load();
    expect(latestShell).toHaveBeenCalledTimes(1);
    expect(JSON.parse(warm.socket().sent[0]!)).not.toHaveProperty("cursor");
    late.resolve(saved);
    await late.promise;
    expect(warm.client.getSnapshot().sessionId).toBe(next);
    expect(warm.client.getSnapshot().tasks?.entries).toEqual([]);
  } finally {
    warm.client.dispose();
  }
});

test.each(["shell", "detail"])(
  "a 401 fences the immediate %s read and clears any saved rows",
  async (pending) => {
    const { cache, storage } = await savedCache();
    const gate = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const warm = warmClient(
      {
        ...cache,
        latestShell: async () => {
          const held = await cache.latestShell();
          if (pending === "shell") {
            entered.resolve();
            await gate.promise;
          }
          return held;
        },
        load: async (key) => {
          const held = await cache.load(key);
          entered.resolve();
          await gate.promise;
          return held;
        },
      },
      () => {},
      immediate,
    );
    try {
      warm.client.activateThread(threadId);
      await entered.promise;
      warm.fetch.mockImplementation(async () =>
        Response.json(
          { ok: false, error: { code: "unauthorized", message: "Signed out", retryable: false } },
          { status: 401 },
        ),
      );
      await warm.client.rpc["machines.list"]({}).catch(() => undefined);
      gate.resolve();
      await vi.waitFor(() => expect(storage.values.size).toBe(0));
      expect(warm.client.getSnapshot()).toMatchObject({
        session: "authentication-required",
        user: null,
      });
      expect(warm.client.getSnapshot().tasks).toBeNull();
      expect(warm.client.getThreadTranscript(threadId)?.getSnapshot().entries).toEqual([]);
    } finally {
      warm.client.dispose();
    }
  },
);

test("signing out before opening a socket forgets the immediate shell and detail", async () => {
  const { cache, storage } = await savedCache();
  const warm = warmClient(cache, () => {}, immediate);
  try {
    const stop = warm.client.observeThread(threadId);
    const transcript = warm.client.getThreadTranscript(threadId)!;
    await vi.waitFor(() => expect(transcript.getSnapshot().entries).toHaveLength(1));
    warm.fetch.mockImplementation(async () => Response.json({ ok: true, data: {} }));
    await warm.client.rpc["auth.signOut"]({});
    expect(warm.client.getSnapshot()).toMatchObject({
      session: "authentication-required",
      user: null,
      tasks: null,
      threads: [],
    });
    expect(transcript.getSnapshot().entries).toEqual([]);
    await vi.waitFor(() => expect(storage.values.size).toBe(0));
    stop();
  } finally {
    warm.client.dispose();
  }
});

test("a synchronous storage failure is an empty immediate start and permits attach", async () => {
  const cache = createPersonalStreamCache(memoryCheckpointStorage());
  const latestShell = vi.fn(() => {
    throw new Error("Storage unavailable");
  });
  const attached = Promise.withResolvers<Extract<ScopedClientMessage, { type: "client.attach" }>>();
  const warm = warmClient(
    { ...cache, latestShell },
    (_, message) => attached.resolve(message),
    immediate,
  );
  try {
    warm.client.activateThread(threadId);
    const transcript = warm.client.getThreadTranscript(threadId)!;
    await vi.waitFor(() => expect(transcript.getSnapshot().savedStateRead).toBe(true));
    expect(transcript.getSnapshot()).toMatchObject({ entries: [], synchronized: false, cuts: 0 });
    void warm.client.load();
    expect((await attached.promise).cursor).toBeUndefined();
    expect(latestShell).toHaveBeenCalledTimes(1);
  } finally {
    warm.client.dispose();
  }
});

test("a local shell landing during a request cannot mask the Host's 401", async () => {
  const { cache, storage } = await savedCache();
  const warm = warmClient(cache, () => {}, immediate);
  const response = Promise.withResolvers<Response>();
  warm.fetch.mockReturnValueOnce(response.promise);
  try {
    const request = warm.client.rpc["machines.list"]({});
    expect(warm.fetch).toHaveBeenCalled();
    await vi.waitFor(() => expect(warm.client.getSnapshot().user?.id).toBe(viewerId));
    response.resolve(new Response(null, { status: 401 }));
    await request.catch(() => undefined);
    expect(warm.client.getSnapshot().session).toBe("authentication-required");
    await vi.waitFor(() => expect(storage.values.size).toBe(0));
  } finally {
    warm.client.dispose();
  }
});

test("disconnect drops a revoked late shell and does not re-probe its fence", async () => {
  const { cache } = await savedCache();
  const saved = await cache.latestShell();
  const late = Promise.withResolvers<typeof saved>();
  const fence = vi.fn(cache.fence);
  const stream = new ScopedPersonalStream(
    { ...cache, latestShell: () => late.promise, fence },
    undefined,
    deploymentId,
    undefined,
    undefined,
    "immediate",
  );
  stream.attach(() => {});
  late.resolve(saved);
  await stream.restore();
  await cache.removeViewer({ deploymentId, viewerId });
  fence.mockClear();
  stream.disconnect();
  expect(fence).toHaveBeenCalledTimes(1);
  await fence.mock.results[0]!.value;
  await Promise.resolve();
  expect(stream.shell.getSnapshot().snapshot).toBeNull();
  // A second disconnect must not re-read the fence for the dropped late shell.
  stream.disconnect();
  await Promise.resolve();
  expect(fence).toHaveBeenCalledTimes(1);
});
