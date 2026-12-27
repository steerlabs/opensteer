import { createId, type UserId } from "@opensteer/core";
import { homeLeavingCloseCode, type HostToClientMessage } from "@opensteer/protocol";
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
  const endedRead = hub.guardRead(endedSession);
  const survivingRead = hub.guardRead(survivingSession);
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

const inView = { app: "desktop", device: "computer", foreground: true, focused: true } as const;

it("lists the person's open screens, the one they are most likely on first, and no one else's", async () => {
  const hub = new RealtimeHub();
  const owner = createId("user");
  const mac = connect(hub, owner);
  const phone = connect(hub, owner);
  const silent = connect(hub, owner);
  const detached = connect(hub, owner);
  const other = connect(hub, createId("user"));
  await Promise.all([mac.attach(), phone.attach(), silent.attach(), other.attach()]);
  expect(hub.screens(owner)).toEqual([]);
  for (const { sink } of [mac, detached, other]) hub.setAnswers(sink, null, inView);
  hub.setAnswers(phone.sink, null, { ...inView, app: "ios", device: "phone" });
  const order = () => hub.screens(owner).map(({ screenId }) => screenId);
  // Both are in view: the one the person came to last is where they are.
  expect(hub.screens(owner)).toEqual([
    { screenId: phone.sink.id, app: "ios", device: "phone", foreground: true, call: false },
    { screenId: mac.sink.id, app: "desktop", device: "computer", foreground: true, call: false },
  ]);
  // Said again without their leaving it, a window does not jump ahead.
  hub.setAnswers(mac.sink, null, inView);
  expect(order()).toEqual([phone.sink.id, mac.sink.id]);
  // Left for another and come back to, both in view all along, it is first again.
  hub.setAnswers(mac.sink, null, { ...inView, focused: false });
  expect(order()).toEqual([phone.sink.id, mac.sink.id]);
  hub.setAnswers(mac.sink, null, inView);
  expect(order()).toEqual([mac.sink.id, phone.sink.id]);
  hub.setAnswers(phone.sink, null, { ...inView, app: "ios", device: "phone", focused: false });
  hub.setAnswers(phone.sink, null, { ...inView, app: "ios", device: "phone" });
  expect(order()).toEqual([phone.sink.id, mac.sink.id]);
  // A call says where the person is, among windows they can see.
  hub.setAnswers(mac.sink, crypto.randomUUID(), inView);
  expect(order()).toEqual([mac.sink.id, phone.sink.id]);
  hub.setAnswers(mac.sink, crypto.randomUUID(), {
    ...inView,
    foreground: false,
    focused: false,
  });
  expect(order()).toEqual([phone.sink.id, mac.sink.id]);
  // A suspended app stops answering; the hidden window still does.
  hub.setAnswers(phone.sink, null, null);
  expect(order()).toEqual([mac.sink.id]);
  mac.unregister();
  expect(order()).toEqual([]);
});

it("keeps notificationsOnly sockets lightweight, delivers notifications, and is no screen", async () => {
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
  const sink = {
    id: "notif-only",
    close: vi.fn(),
    send: async (message: HostToClientMessage) => {
      messages.push(message);
    },
  };
  const unregister = hub.registerConnection({
    userId: ownerId,
    sessionId: createId("authSession"),
    sync,
    sink,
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

  hub.setAnswers(sink, null, inView);
  expect(hub.screens(ownerId)).toEqual([]);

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

it("asks one screen, takes only its own answer, and settles what a lost one owed", async () => {
  const hub = new RealtimeHub();
  const owner = createId("user");
  const auth = createId("authSession");
  const first = connect(hub, owner, auth);
  const second = connect(hub, owner, auth);
  const other = connect(hub, createId("user"));
  await Promise.all([first.attach(), second.attach(), other.attach()]);
  for (const { sink } of [first, second, other]) hub.setAnswers(sink, null, inView);
  const input = { threadId: first.threadId, runId: createId("run") };
  const request = hub.askScreen(owner, first.sink.id, input);
  const frame = first.messages[0];
  if (frame?.type !== "host.workspace") throw new Error("missing read");
  expect(second.messages).toEqual([]);
  expect(other.messages).toEqual([]);
  hub.answered(second.sink, frame.id, { status: "changed" });
  hub.answered(other.sink, frame.id, { status: "stale" });
  hub.answered(first.sink, frame.id, { status: "observed" });
  expect(await request).toEqual({ status: "observed" });
  // Another person's screen, or one that is gone, is not asked.
  expect(await hub.askScreen(owner, other.sink.id, input)).toEqual({ status: "unavailable" });
  expect(await hub.askScreen(owner, "gone", input)).toEqual({ status: "unavailable" });
  // Leaving the front while it is asked does not lose the answer.
  const moving = hub.askScreen(owner, first.sink.id, input);
  hub.setAnswers(first.sink, null, { ...inView, foreground: false });
  hub.answered(first.sink, (first.messages[1] as { id: string }).id, { status: "changed" });
  expect(await moving).toEqual({ status: "changed" });
  const pending = hub.askScreen(owner, first.sink.id, input);
  first.unregister();
  expect(await pending).toEqual({ status: "sent-unconfirmed" });
  const next = hub.askScreen(owner, second.sink.id, input);
  hub.closeSession(auth);
  expect(await next).toEqual({ status: "sent-unconfirmed" });
  expect(hub.screens(owner)).toEqual([]);
});

it("keeps a call to the app holding it, which a reconnect takes over", async () => {
  const hub = new RealtimeHub();
  const owner = createId("user");
  const call = crypto.randomUUID();
  const first = connect(hub, owner);
  const second = connect(hub, owner);
  const other = connect(hub, createId("user"));
  await Promise.all([first.attach(), second.attach(), other.attach()]);
  hub.setAnswers(second.sink, null, inView);
  hub.setAnswers(other.sink, call, inView);
  expect(hub.screens(owner, call)).toEqual([]);
  // An app from before screens answers for its call and is on no list.
  hub.setAnswers(first.sink, call, null);
  expect(hub.screens(owner, call)).toEqual([{ screenId: first.sink.id, call: true }]);
  expect(hub.screens(owner).map(({ screenId }) => screenId)).toEqual([second.sink.id]);
  hub.setAnswers(second.sink, call, inView);
  expect(hub.screens(owner, call)).toMatchObject([{ screenId: second.sink.id, call: true }]);
  hub.setAnswers(second.sink, null, inView);
  expect(hub.screens(owner, call)).toEqual([]);
});

it("tells apps from before screens in their own words, and no app that has a screen", async () => {
  const hub = new RealtimeHub();
  const owner = createId("user");
  const old = connect(hub, owner);
  const oldInCall = connect(hub, owner);
  const lost = connect(hub, owner, undefined, async () => {
    throw new Error("gone");
  });
  const current = connect(hub, owner);
  const other = connect(hub, createId("user"));
  const detached = connect(hub, owner);
  await Promise.all([old, oldInCall, lost, current, other].map((app) => app.attach()));
  hub.setAnswers(oldInCall.sink, crypto.randomUUID(), null);
  hub.setAnswers(current.sink, null, inView);
  const message = {
    type: "host.show",
    runId: createId("run"),
    threadId: old.threadId,
    target: { taskId: createId("thread") },
  } as const;
  expect(await hub.tellOldApps(owner, message)).toBe(2);
  for (const app of [old, oldInCall]) expect(app.messages).toEqual([message]);
  for (const app of [current, other, detached]) expect(app.messages).toEqual([]);
});

it("bounds what one screen is asked, in time and number", async () => {
  const hub = new RealtimeHub();
  const owner = createId("user");
  const mac = connect(hub, owner);
  await mac.attach();
  hub.setAnswers(mac.sink, null, inView);
  const ask = (signal?: AbortSignal) => hub.askScreen(owner, mac.sink.id, {}, signal);
  vi.useFakeTimers();
  try {
    const timed = ask();
    await vi.advanceTimersByTimeAsync(4100);
    expect(await timed).toEqual({ status: "sent-unconfirmed" });
    const abort = new AbortController();
    const cancelled = ask(abort.signal);
    abort.abort();
    expect(await cancelled).toEqual({ status: "sent-unconfirmed" });
    expect(await ask(abort.signal)).toEqual({ status: "unavailable" });
    expect(mac.messages).toHaveLength(2);
    const held = Array.from({ length: 8 }, () => ask());
    expect(await ask()).toEqual({ status: "busy" });
    await vi.advanceTimersByTimeAsync(4100);
    expect(await Promise.all(held)).toEqual(held.map(() => ({ status: "sent-unconfirmed" })));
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

it("tells every app that the Home goes to update, also one that comes back before it is gone", () => {
  const hub = new RealtimeHub();
  const owner = createId("user");
  const first = connect(hub, owner);
  hub.leave("updating");
  const again = connect(hub, owner);
  for (const { close } of [first, again])
    expect(close.mock.calls).toEqual([[homeLeavingCloseCode, "updating"]]);
  expect(hub.connectedUserIds()).toEqual([]);
  // The stop that follows has nobody left to tell anything else.
  hub.closeAll();
  expect(first.close).toHaveBeenCalledTimes(1);
});

it("tells every app that Opensteer switched away, and answers one that comes back as before", () => {
  const hub = new RealtimeHub();
  const owner = createId("user");
  const first = connect(hub, owner);
  hub.leave("switching");
  expect(first.close.mock.calls).toEqual([[homeLeavingCloseCode, "switching"]]);
  const again = connect(hub, owner);
  expect(again.close).not.toHaveBeenCalled();
  expect(hub.connectedUserIds()).toEqual([owner]);
});
