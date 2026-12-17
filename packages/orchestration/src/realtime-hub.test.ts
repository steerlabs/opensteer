import { createId, type UserId } from "@opensteer/core";
import { BrowserSurfaceIdSchema, type HostToClientMessage } from "@opensteer/protocol";
import {
  scopedPersonalApiVersion,
  ScopedHostMessageSchema,
} from "@opensteer/protocol/personal-sync";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { expect, it, vi } from "vitest";
import { PersonalSyncSocket } from "./personal-sync.js";
import { RealtimeHub } from "./realtime-hub.js";

function connect(
  hub: RealtimeHub,
  userId: UserId,
  sessionId = createId("authSession"),
  send?: (message: HostToClientMessage) => Promise<void>,
  accountGrantId?: string,
) {
  const deploymentId = createId("deployment");
  const epoch = crypto.randomUUID();
  const threadId = createId("thread");
  const messages: HostToClientMessage[] = [];
  const frames: unknown[] = [];
  const ready = Promise.withResolvers<void>();
  const selected = Promise.withResolvers<void>();
  const close = vi.fn();
  const sync = new PersonalSyncSocket({
    async read(scope, _cursor) {
      return {
        cursor: {
          deploymentId,
          epoch,
          viewerId: userId,
          scopeKey: scope.kind === "shell" ? "shell" : `thread:${scope.threadId}`,
          afterSequence: "1",
        },
        throughSequence: "1",
        frames: [],
      };
    },
    async send(encoded, current) {
      if (!current()) return false;
      const frame = ScopedHostMessageSchema.parse(JSON.parse(encoded));
      frames.push(frame);
      if (frame.type === "host.synchronized") {
        if (frame.scope.kind === "shell") ready.resolve();
        else selected.resolve();
      }
      return true;
    },
    close() {},
  });
  const sink = {
    id: crypto.randomUUID(),
    close,
    send:
      send ??
      (async (message: HostToClientMessage) => {
        messages.push(message);
      }),
  };
  const unregister = hub.registerConnection({
    userId,
    sessionId,
    sync,
    sink,
    ...(accountGrantId ? { accountGrantId } : {}),
  });
  return {
    sink,
    close,
    frames,
    messages,
    threadId,
    unregister,
    async attach(withSelected = false) {
      sync.attach({
        type: "client.attach",
        apiVersion: scopedPersonalApiVersion,
        generation: 1,
        interests: [],
        installed: {},
        ...(withSelected
          ? {
              selected: {
                scope: { kind: "thread" as const, threadId },
                subscriptionId: "detail:0" as const,
                generation: 1,
              },
            }
          : {}),
      });
      await withTimeout(withSelected ? selected.promise : ready.promise, 1000, {
        timeoutError: () => new Error("The personal socket did not synchronize its scope."),
      });
      await Promise.resolve();
    },
  };
}

it("encodes a notice only once for its attached viewers, scoped to one broadcast", async () => {
  const hub = new RealtimeHub();
  const user = createId("user");
  const frames: string[] = [];
  const send = async (_: HostToClientMessage, encoded?: () => string) => {
    frames.push(encoded!());
  };
  await Promise.all(
    [user, user, createId("user")].map((id) => connect(hub, id, undefined, send).attach()),
  );
  const toJSON = vi.fn(() => ({ type: "host.connections-changed" }));
  const notice = { type: "host.connections-changed" as const, toJSON };
  hub.sendToUsers([user], notice);
  expect(frames).toEqual([
    '{"type":"host.connections-changed"}',
    '{"type":"host.connections-changed"}',
  ]);
  expect(toJSON).toHaveBeenCalledTimes(1);
  hub.broadcast(notice);
  expect(frames).toHaveLength(5);
  expect(toJSON).toHaveBeenCalledTimes(2);
});

it("ends every socket and pending read from one session before sending later notices", async () => {
  const hub = new RealtimeHub();
  const userId = createId("user");
  const endedSession = createId("authSession");
  const survivingSession = createId("authSession");
  const first = connect(hub, userId, endedSession);
  const second = connect(hub, userId, endedSession);
  const survivor = connect(hub, userId, survivingSession);
  await Promise.all([first.attach(), survivor.attach()]);
  const endedRead = hub.guardRead([`session:${endedSession}`]);
  const survivingRead = hub.guardRead([`session:${survivingSession}`]);
  hub.closeSession(endedSession);
  hub.publishTriggersChanged();
  expect(first.close).toHaveBeenCalledExactlyOnceWith(4003, "Session ended");
  expect(second.close).toHaveBeenCalledExactlyOnceWith(4003, "Session ended");
  expect(survivor.close).not.toHaveBeenCalled();
  expect(first.messages).toEqual([]);
  expect(second.messages).toEqual([]);
  expect(survivor.messages).toEqual([{ type: "host.triggers-changed" }]);
  expect(endedRead.current()).toBe(false);
  expect(survivingRead.current()).toBe(true);
});

it("reports connection changes to Host observers with zero client sockets", () => {
  const hub = new RealtimeHub();
  const observed = vi.fn();
  const release = hub.observe(observed);
  hub.publishConnectionsChanged(createId("user"));
  expect(observed).toHaveBeenCalledExactlyOnceWith({ type: "host.connections-changed" });
  release();
  hub.publishConnectionsChanged(createId("user"));
  expect(observed).toHaveBeenCalledTimes(1);
});

it("delivers notices to healthy sockets even when another fails", async () => {
  const hub = new RealtimeHub();
  const userId = createId("user");
  const broken = connect(hub, userId, undefined, async () => {
    throw new Error("Socket closed");
  });
  const healthy = connect(hub, userId);
  await Promise.all([broken.attach(), healthy.attach()]);
  hub.publishTriggersChanged();
  await Promise.resolve();
  expect(healthy.messages).toEqual([{ type: "host.triggers-changed" }]);
  expect(broken.close).toHaveBeenCalledExactlyOnceWith(1011, "Personal notice delivery failed");
});

it("gives scoped browser usage notices only to a synchronized viewer of that task", async () => {
  const hub = new RealtimeHub();
  const ownerId = createId("user");
  const selected = connect(hub, ownerId);
  const elsewhere = connect(hub, ownerId);
  await Promise.all([selected.attach(true), elsewhere.attach(true)]);
  hub.publishBrowserUsageChanged([selected.threadId, selected.threadId]);
  expect(selected.messages).toEqual([
    { type: "host.browser-usage-changed", threadIds: [selected.threadId] },
  ]);
  expect(elsewhere.messages).toEqual([]);
  elsewhere.unregister();
  selected.unregister();
  hub.publishBrowserUsageChanged([selected.threadId]);
  expect(selected.messages).toHaveLength(1);
  expect(selected.close).not.toHaveBeenCalled();
});

it("splits browser usage notices exceeding 100 observed threads across multiple frames", () => {
  const hub = new RealtimeHub();
  const ownerId = createId("user");
  const observedIds = Array.from({ length: 125 }, () => createId("thread"));
  const unobservedId = createId("thread");
  const messages: HostToClientMessage[] = [];
  const unregister = hub.registerConnection({
    userId: ownerId,
    sessionId: createId("authSession"),
    sync: { wake: () => undefined, observedThreadIds: () => observedIds } as never,
    sink: {
      id: crypto.randomUUID(),
      send: async (message) => {
        messages.push(message);
      },
      close: vi.fn(),
    },
  });
  try {
    hub.publishBrowserUsageChanged([...observedIds, observedIds[0]!, unobservedId]);
    expect(messages).toEqual([
      { type: "host.browser-usage-changed", threadIds: observedIds.slice(0, 100) },
      { type: "host.browser-usage-changed", threadIds: observedIds.slice(100) },
    ]);
  } finally {
    unregister();
  }
});

it("refreshes the browser usage of exactly the tasks each socket has open, 100 to a frame", async () => {
  const hub = new RealtimeHub();
  const ownerId = createId("user");
  const endedSession = createId("authSession");
  const viewer = connect(hub, ownerId);
  const otherViewer = connect(hub, ownerId);
  const idle = connect(hub, ownerId);
  const ended = connect(hub, ownerId, endedSession);
  await Promise.all([
    viewer.attach(true),
    otherViewer.attach(true),
    idle.attach(),
    ended.attach(true),
  ]);
  const manyIds = Array.from({ length: 150 }, () => createId("thread"));
  const wide: HostToClientMessage[] = [];
  hub.registerConnection({
    userId: ownerId,
    sessionId: createId("authSession"),
    sync: { wake: () => undefined, observedThreadIds: () => manyIds } as never,
    sink: {
      id: crypto.randomUUID(),
      send: async (message) => {
        wide.push(message);
      },
      close: vi.fn(),
    },
  });
  hub.closeSession(endedSession);
  hub.refreshObservedBrowserUsage();
  expect(viewer.messages).toEqual([
    { type: "host.browser-usage-changed", threadIds: [viewer.threadId] },
  ]);
  expect(otherViewer.messages).toEqual([
    { type: "host.browser-usage-changed", threadIds: [otherViewer.threadId] },
  ]);
  expect(idle.messages).toEqual([]);
  expect(ended.messages).toEqual([]);
  expect(wide).toEqual([
    { type: "host.browser-usage-changed", threadIds: manyIds.slice(0, 100) },
    { type: "host.browser-usage-changed", threadIds: manyIds.slice(100) },
  ]);
});

it("sends show to attached sessions of the person once and leaves reconnects empty", async () => {
  const hub = new RealtimeHub();
  const ownerId = createId("user");
  const selected = connect(hub, ownerId);
  const waiting = connect(hub, ownerId);
  const other = connect(hub, createId("user"));
  await Promise.all([selected.attach(), other.attach()]);
  const message = {
    type: "host.show" as const,
    runId: createId("run"),
    threadId: selected.threadId,
    target: { tabId: BrowserSurfaceIdSchema.parse("gmail") },
  };
  expect(await hub.showToPerson(ownerId, message)).toBe(1);
  expect(selected.messages).toEqual([message]);
  expect(waiting.messages).toEqual([]);
  expect(other.messages).toEqual([]);
  selected.unregister();
  await waiting.attach();
  expect(waiting.messages).toEqual([]);
  waiting.unregister();
  expect(await hub.showToPerson(ownerId, message)).toBe(0);
});

it("fences pending reads while authority changes and invalidates them on commit", () => {
  const hub = new RealtimeHub();
  const first = `thread:${createId("thread")}` as const;
  const second = `thread:${createId("thread")}` as const;
  const affected = hub.guardRead([first]);
  const unaffected = hub.guardRead([second]);
  const rolledBack = hub.suspendAuthority(new Set([first]));
  expect(affected.current()).toBe(false);
  expect(unaffected.current()).toBe(true);
  rolledBack.rolledBack();
  expect(affected.current()).toBe(true);
  const committed = hub.suspendAuthority(new Set([first]));
  committed.committed();
  expect(affected.current()).toBe(false);
  expect(unaffected.current()).toBe(true);
  expect(hub.guardRead([first]).current()).toBe(true);
});

it("keeps notificationsOnly sockets lightweight, delivers notifications, and excludes them from showToPerson", async () => {
  const hub = new RealtimeHub();
  const ownerId = createId("user");
  const messages: HostToClientMessage[] = [];
  const snapshotReads = vi.fn();
  const sync = new PersonalSyncSocket({
    async read() {
      snapshotReads();
      throw new Error("notificationsOnly must never read a shell snapshot");
    },
    async send() {
      return true;
    },
    close() {},
  });
  const unregister = hub.registerConnection({
    userId: ownerId,
    sessionId: createId("authSession"),
    sync,
    sink: {
      id: "notif-only",
      close: vi.fn(),
      send: async (message) => {
        messages.push(message);
      },
    },
  });
  sync.attach({
    type: "client.attach",
    apiVersion: scopedPersonalApiVersion,
    generation: 1,
    interests: [],
    installed: {},
    notificationsOnly: true,
  });
  expect(sync.attached).toBe(true);
  expect(sync.notificationsOnly).toBe(true);
  expect(snapshotReads).not.toHaveBeenCalled();

  const showMessage = {
    type: "host.show" as const,
    runId: createId("run"),
    threadId: createId("thread"),
    target: { tabId: BrowserSurfaceIdSchema.parse("gmail") },
  };
  expect(await hub.showToPerson(ownerId, showMessage)).toBe(0);

  hub.publishTriggersChanged();
  expect(messages).toEqual([]);

  const notification: HostToClientMessage = {
    type: "host.notification",
    notification: {
      id: createId("notification"),
      kind: "reply-published",
      threadId: createId("thread"),
      messageId: null,
      requestId: null,
      runId: null,
      title: "Approval needed",
      body: "Review command",
      occurredAt: "2026-11-29T00:00:00.000Z",
    },
  };
  hub.sendToUsers([ownerId], notification);
  expect(messages).toEqual([notification]);
  unregister();
});

it("delivers a connected agent's live work to its owner's attached sockets alone, with no opt-in", async () => {
  const hub = new RealtimeHub();
  const ownerId = createId("user");
  const owner = connect(hub, ownerId);
  const otherDevice = connect(hub, ownerId);
  const someoneElse = connect(hub, createId("user"));
  const unattached = connect(hub, ownerId);
  await owner.attach();
  await otherDevice.attach();
  await someoneElse.attach();
  const notifications: HostToClientMessage[] = [];
  const notificationsOnly = new PersonalSyncSocket({
    async read() {
      throw new Error("notificationsOnly must never read a shell snapshot");
    },
    async send() {
      return true;
    },
    close() {},
  });
  const unregister = hub.registerConnection({
    userId: ownerId,
    sessionId: createId("authSession"),
    sync: notificationsOnly,
    sink: {
      id: "notifications-only",
      close: vi.fn(),
      send: async (message) => {
        notifications.push(message);
      },
    },
  });
  notificationsOnly.attach({
    type: "client.attach",
    apiVersion: scopedPersonalApiVersion,
    generation: 1,
    interests: [],
    installed: {},
    notificationsOnly: true,
  });
  const frame: HostToClientMessage = {
    type: "host.agent-live",
    connectionId: createId("agentConnection"),
    activity: 0,
    epoch: "00000000-0000-4000-8000-000000000001",
    acting: false,
    operations: [],
    connections: 0,
    place: null,
  };
  hub.sendToUsers([ownerId], frame);
  await Promise.resolve();
  expect(owner.messages).toContainEqual(frame);
  expect(otherDevice.messages).toContainEqual(frame);
  expect(someoneElse.messages).not.toContainEqual(frame);
  expect(unattached.messages).not.toContainEqual(frame);
  expect(notifications).toEqual([]);
  unregister();
});

it("binds workspace reads to one foreground socket, including when a second client has the same sign-in", async () => {
  const hub = new RealtimeHub();
  const owner = createId("user");
  const auth = createId("authSession");
  const session = crypto.randomUUID();
  const first = connect(hub, owner, auth);
  const second = connect(hub, owner, auth);
  const other = connect(hub, createId("user"));
  await Promise.all([first.attach(), second.attach(), other.attach()]);
  hub.bindWorkspace(first.sink, session);
  hub.bindWorkspace(other.sink, session);
  const input = { threadId: first.threadId, runId: createId("run") };
  const request = hub.workspace(owner, session, input);
  const frame = first.messages[0];
  if (frame?.type !== "host.workspace") throw new Error("missing read");
  expect(second.messages).toEqual([]);
  expect(other.messages).toEqual([]);
  expect(JSON.stringify(frame)).not.toContain(session);
  hub.workspaceResult(second.sink, frame.id, { status: "changed" });
  hub.workspaceResult(other.sink, frame.id, { status: "stale" });
  hub.workspaceResult(first.sink, frame.id, { status: "observed" });
  expect(await request).toEqual({ status: "observed" });
  const pending = hub.workspace(owner, session, input);
  hub.bindWorkspace(second.sink, session);
  expect(await pending).toEqual({ status: "sent-unconfirmed" });
  expect(second.messages).toHaveLength(0);
  first.unregister();
  const next = hub.workspace(owner, session, input);
  expect(second.messages).toHaveLength(1);
  hub.closeSession(auth);
  expect(await next).toEqual({ status: "sent-unconfirmed" });
  expect(await hub.workspace(owner, session, input)).toBeUndefined();
});

it("bounds unacknowledged requests and never broadcasts to an unbound call", async () => {
  const hub = new RealtimeHub();
  const owner = createId("user");
  const auth = createId("authSession");
  const session = crypto.randomUUID();
  const first = connect(hub, owner, auth);
  const second = connect(hub, owner);
  await Promise.all([first.attach(), second.attach()]);
  const input = {
    threadId: first.threadId,
    runId: createId("run"),
    target: { taskId: createId("thread") },
  };
  expect(await hub.workspace(owner, session, input)).toBeUndefined();
  expect(first.messages).toEqual([]);
  expect(second.messages).toEqual([]);
  hub.legacyVoice(owner, auth, input.runId);
  expect(await hub.workspace(owner, session, input)).toEqual({ status: "sent-unconfirmed" });
  expect(first.messages).toEqual([{ type: "host.show", ...input }]);
  expect(second.messages).toEqual([]);
  expect(await hub.workspace(owner, session, { ...input, runId: createId("run") })).toBeUndefined();
  hub.bindWorkspace(first.sink, session);
  vi.useFakeTimers();
  try {
    const timed = hub.workspace(owner, session, input);
    await vi.advanceTimersByTimeAsync(4100);
    expect(await timed).toEqual({ status: "sent-unconfirmed" });
    const abort = new AbortController();
    const cancelled = hub.workspace(owner, session, input, abort.signal);
    abort.abort();
    expect(await cancelled).toEqual({ status: "sent-unconfirmed" });
    expect(await hub.workspace(owner, session, input, abort.signal)).toEqual({
      status: "unavailable",
    });
    expect(first.messages).toHaveLength(3);
    expect(second.messages).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it("holds the tabs of a browser signed in through the website with its grant, until they close", () => {
  const hub = new RealtimeHub();
  const userId = createId("user");
  const browser = createId("authSession");
  const grantId = "ahs_00000001-0000-4000-8000-000000000000";
  const firstTab = connect(hub, userId, browser, undefined, grantId);
  connect(hub, userId, browser, undefined, grantId);
  // An app's socket carries no website sign-in.
  connect(hub, userId);
  expect(hub.accountGrants()).toEqual([{ sessionId: browser, grantId }]);
  firstTab.unregister();
  expect(hub.accountGrants()).toEqual([{ sessionId: browser, grantId }]);
  hub.closeSession(browser);
  expect(hub.accountGrants()).toEqual([]);
});
