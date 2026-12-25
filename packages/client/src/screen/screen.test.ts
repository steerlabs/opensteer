import { createId } from "@opensteer/core";
import {
  WorkspaceTargetSchema,
  type HostToClientMessage,
  type WorkspaceRequest,
  type WorkspaceTarget,
} from "@opensteer/protocol";
import { afterEach, expect, it, vi } from "vitest";
import { HttpHostClient } from "../host/host-session-client.js";
import { MockPersonalHost } from "../mock/mock-personal-host.js";
import { voiceHost, settle } from "../voice/voice.test-support.js";
import { AppScreen, type ScreenNavigation, type ScreenView } from "./screen.js";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanup.splice(0)) fn();
  vi.useRealTimers();
});

function fixture() {
  const f = voiceHost();
  cleanup.push(() => f.host.dispose());
  f.publish({ waitingRequests: [] });
  const first = createId("trigger"),
    second = createId("trigger");
  let view: ScreenView = {
    screen: "automations",
    threadId: null,
    tabId: null,
    visibleIds: [first, second],
    actions: ["back", "custom/help", "not a valid action"],
    actionLabels: { "custom/help": "Open help", unknown: "unadvertised" },
    draft: true,
    viewKey: "local secret",
  };
  const navigate = vi.fn((_target: ScreenNavigation) => true);
  const screen = new AppScreen({ currentView: () => view, navigate }, f.host);
  cleanup.push(() => screen.dispose());
  const abort = new AbortController();
  cleanup.push(() => abort.abort());
  const read = (target?: WorkspaceTarget) => screen.handle({ target }, abort.signal);
  return {
    ...f,
    first,
    second,
    screen,
    read,
    navigate,
    abort,
    change(update: Partial<ScreenView>) {
      view = { ...view, ...update };
      screen.refresh();
    },
    /** Changes what is there with no word from the platform. */
    draw(update: Partial<ScreenView>) {
      view = { ...view, ...update };
    },
  };
}

it("resolves relative references from both the speech-time and current order without leaking UI text into notes", async () => {
  const f = fixture();
  f.screen.speechBegan();
  f.change({ visibleIds: [f.second, f.first], focusedId: f.first, overlay: "settings" });
  const result = await f.read();
  expect(result.view).toMatchObject({
    actions: ["back", "custom/help"],
    actionLabels: { "custom/help": "Open help" },
    visibleIds: [f.second, f.first],
    atSpeech: { visibleIds: [f.first, f.second] },
    draft: true,
  });
  expect(JSON.stringify(result)).not.toMatch(/unadvertised|local secret|not a valid/u);
  expect(f.screen.orientation()).toEqual({
    threadId: null,
    tabId: null,
    screen: "automations",
    overlay: "settings",
    focusedId: f.first,
  });
  f.screen.speechBegan();
  expect((await f.read()).view?.atSpeech).toBeUndefined();
  expect(f.navigate).not.toHaveBeenCalled();
});

it("binds local actions to the exact advertised view and verifies a changed view after dispatch", async () => {
  const f = fixture();
  const revision = (await f.read()).view!.revision;
  f.change({ viewKey: "new view with the same actions" });
  expect((await f.read({ action: "back", revision })).status).toBe("stale");
  const fresh = (await f.read()).view!.revision;
  expect((await f.read({ action: "approve", revision: fresh })).status).toBe("unavailable");
  expect(f.navigate).not.toHaveBeenCalled();
  const navigate = f.read({ action: "custom/help", revision: fresh });
  await Promise.resolve();
  expect((await f.read({ action: "back", revision: fresh })).status).toBe("busy");
  expect(f.navigate).toHaveBeenCalledExactlyOnceWith({ kind: "action", action: "custom/help" });
  f.change({ screen: "help" });
  expect(await navigate).toMatchObject({ status: "changed", view: { screen: "help" } });
  expect((await f.read({ action: "back", revision: fresh })).status).toBe("stale");
});

it("a referenced item must be the one the device observed, even if a different item opens", async () => {
  vi.useFakeTimers();
  const f = fixture();
  const referenceId = f.first;
  vi.spyOn(f.host.references, "resolve").mockResolvedValue({
    status: "available",
    kind: "automation",
    id: referenceId,
    title: "Do not disclose",
  });
  const opening = f.read({ referenceId });
  await settle();
  expect(f.navigate).toHaveBeenCalledExactlyOnceWith({
    kind: "reference",
    destination: { kind: "automation", triggerId: f.first },
  });
  f.change({ screen: "automation", focusedId: f.second });
  await vi.advanceTimersByTimeAsync(1300);
  expect(await opening).toMatchObject({
    status: "sent-unconfirmed",
    view: { focusedId: f.second },
  });
  const already = await f.read({ referenceId: f.second });
  expect(already.status).toBe("already-visible");
  expect(f.navigate).toHaveBeenCalledTimes(1);
});

it("a delayed reference read cannot navigate after cancellation, a user switch, or a changed screen", async () => {
  for (const kind of ["abort", "switch", "navigate"] as const) {
    const f = fixture();
    const pending = Promise.withResolvers<Awaited<ReturnType<typeof f.host.references.resolve>>>();
    vi.spyOn(f.host.references, "resolve").mockReturnValue(pending.promise);
    const opening = f.read({ referenceId: f.first });
    if (kind === "abort") f.abort.abort();
    if (kind === "navigate") f.change({ screen: "home" });
    if (kind === "switch") f.publish({ deploymentId: createId("deployment") });
    pending.resolve({ status: "available", kind: "automation", id: f.first, title: "Example" });
    expect(["stale", "unavailable"]).toContain((await opening).status);
    expect(f.navigate).not.toHaveBeenCalled();
  }
});

it("never names Voice's own conversation, and answers for nothing it cannot read", async () => {
  const f = fixture();
  const voiceThreadId = createId("thread");
  f.publish({ voiceThreadId });
  f.change({ screen: "voice-history", threadId: voiceThreadId, focusedId: voiceThreadId });
  const view = (await f.read()).view!;
  expect(view.taskId).toBeNull();
  expect(view.focusedId).toBeUndefined();
  f.change({ foreground: false });
  expect(await f.read()).toEqual({ status: "unavailable" });
  f.change({ foreground: true });
  f.publish({ session: "signed-out" as never });
  expect(await f.read({ taskId: createId("thread") })).toEqual({ status: "unavailable" });
  expect(f.navigate).not.toHaveBeenCalled();
});

it("shows a tab beside any task, in a window the person cannot see too, and says once it is there", async () => {
  const f = fixture();
  const tabId = createId("tab");
  f.publish({
    tabs: { get: (id: string) => (id === tabId ? { tabId, state: "asleep" } : undefined) } as never,
  });
  const shown = vi.fn();
  f.screen.subscribeShown(shown);
  const threadId = createId("thread");
  f.change({ screen: "task", threadId, focusedId: threadId, hidden: true });
  f.navigate.mockImplementationOnce(() => {
    f.change({ tabId });
    return true;
  });
  expect(await f.read({ tabId })).toMatchObject({
    status: "changed",
    view: { taskId: threadId, tabId },
  });
  expect(await f.read({ tabId })).toMatchObject({ status: "already-visible" });
  expect(f.navigate).toHaveBeenCalledExactlyOnceWith({
    kind: "reference",
    destination: { kind: "tab", tabId },
  });
  expect(shown).toHaveBeenCalledOnce();
  // What a call's agent is told of where the person is leaves out a window they cannot see.
  expect(f.screen.orientation()).toEqual({ threadId: null, tabId: null });
  f.change({ hidden: false });
  expect(f.screen.orientation()).toMatchObject({ threadId, tabId });
  // An app that declines says so, with what is there instead.
  f.change({ overlay: "dialog" });
  f.navigate.mockReturnValueOnce(false);
  expect(await f.read({ taskId: createId("thread") })).toMatchObject({
    status: "unavailable",
    view: { overlay: "dialog", tabId },
  });
  expect(shown).toHaveBeenCalledOnce();
});

it("finds what the app draws after it moved, with no word from the platform", async () => {
  vi.useFakeTimers();
  const f = fixture();
  const timers = vi.getTimerCount();
  const request = createId("request");
  vi.spyOn(f.host.references, "resolve").mockResolvedValue({
    status: "available",
    kind: "request",
    id: request,
    title: "Approve",
    threadId: null,
  } as never);
  const opening = f.read({ referenceId: request });
  await settle();
  expect(f.navigate).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(300);
  f.draw({ screen: "request", focusedId: request });
  await vi.advanceTimersByTimeAsync(60);
  expect(await opening).toMatchObject({ status: "changed", view: { focusedId: request } });
  expect(vi.getTimerCount()).toBe(timers);
});

it("accepts only one target and keeps task/tab authorization on the original path", () => {
  for (const target of [
    { referenceId: createId("thread") },
    { referenceId: "tab_search" },
    { action: "back" },
    { action: "https://example.org", revision: "1" },
    { action: "back", revision: "1", taskId: createId("thread") },
  ])
    expect(WorkspaceTargetSchema.safeParse(target).success).toBe(false);
  for (const target of [
    { referenceId: createId("agentConnection") },
    { referenceId: createId("trigger") },
    { action: "settings/devices", revision: "1" },
    { taskId: createId("thread") },
  ])
    expect(WorkspaceTargetSchema.safeParse(target).success).toBe(true);
});

it("a cancelled lookup cannot block the next action, or carry it out when the response arrives", async () => {
  const f = fixture();
  const delayed = Promise.withResolvers<Awaited<ReturnType<typeof f.host.references.resolve>>>();
  vi.spyOn(f.host.references, "resolve").mockReturnValueOnce(delayed.promise);
  const lookup = f.read({ referenceId: f.first });
  const revision = (await f.read()).view!.revision;
  f.abort.abort();
  f.navigate.mockImplementationOnce(() => {
    throw new Error("private view name");
  });
  const after = await f.screen.handle(
    { target: { action: "custom/help", revision } },
    new AbortController().signal,
  );
  expect(after).toEqual({ status: "sent-unconfirmed" });
  delayed.resolve({ status: "available", kind: "automation", id: f.first, title: "Private" });
  expect(await lookup).toEqual({ status: "unavailable" });
  expect(f.navigate).toHaveBeenCalledExactlyOnceWith({ kind: "action", action: "custom/help" });
});

it("answers as soon as a lookup is called off, however long the lookup takes", async () => {
  const f = fixture();
  vi.spyOn(f.host.references, "resolve").mockReturnValue(new Promise(() => {}));
  const opening = f.read({ referenceId: f.first });
  await Promise.resolve();
  f.abort.abort();
  expect(await opening).toEqual({ status: "unavailable" });
  expect(f.navigate).not.toHaveBeenCalled();
});

it("counts a task beside a tab as on screen wherever the keyboard is, and one under a tab as not", async () => {
  const f = fixture();
  const taskId = createId("thread");
  // The keyboard is in the page, so the tab is what is in front.
  f.change({ screen: "tab", threadId: taskId, tabId: "tab_page" });
  expect((await f.read({ taskId })).status).toBe("already-visible");
  f.change({ covered: "task" });
  f.navigate.mockImplementationOnce(() => {
    f.change({ covered: undefined, viewKey: "moved" });
    return true;
  });
  expect((await f.read({ taskId })).status).toBe("changed");
  expect(f.navigate).toHaveBeenCalledOnce();
});

it("revises a local action when the pending question changes", async () => {
  const f = fixture();
  const revision = (await f.read()).view!.revision;
  f.publish({
    waitingRequests: [
      { request: { id: createId("request"), status: "pending" }, assignments: [] },
    ] as never,
  });
  expect(await f.read({ action: "back", revision })).toMatchObject({ status: "stale" });
  expect(f.navigate).not.toHaveBeenCalled();
});

it("a pending request change alone never confirms navigation", async () => {
  vi.useFakeTimers();
  const f = fixture();
  const revision = (await f.read()).view!.revision;
  const dispatch = f.read({ action: "back", revision });
  await settle();
  f.publish({
    waitingRequests: [
      { request: { id: createId("request"), status: "pending" }, assignments: [] },
    ] as never,
  });
  f.screen.refresh();
  await vi.advanceTimersByTimeAsync(1300);
  expect(await dispatch).toMatchObject({ status: "sent-unconfirmed" });
});

/** A Home's socket as the client uses it: what it said of its screen, and a way to ask it. */
type Capability = "workspace-v1" | "screens-v1";
async function attached(
  capabilities: Capability[] | ((options?: { revalidate: boolean }) => Promise<Capability[]>),
) {
  const home = new MockPersonalHost();
  let visibility: "foreground" | "background" = "foreground";
  let focused = true;
  const listeners = {
    focus: () => {},
    background: () => {},
    foreground: () => {},
    freeze: () => {},
    resume: () => {},
  };
  const listen = (name: keyof typeof listeners) => (listener: () => void) => {
    listeners[name] = listener;
    return () => {};
  };
  const client = new HttpHostClient({
    baseUrl: "http://scoped-host",
    fetch: home.fetch,
    webSocketFactory: home.connect,
    capabilities,
    origin: { app: "desktop", device: "computer" },
    lifecycle: {
      getSnapshot: () => ({ network: "online", visibility, focused }),
      onFocusChange: listen("focus"),
      onBackground: listen("background"),
      onForeground: listen("foreground"),
      onFreeze: listen("freeze"),
      onResume: listen("resume"),
      onNetworkChange: () => () => {},
    },
  });
  cleanup.push(() => {
    client.dispose();
    home.dispose();
  });
  await client.load();
  let socket = [...home.sockets][0]!;
  return {
    client,
    home,
    ask: (callId?: string) => {
      const id = crypto.randomUUID();
      socket.deliver({ type: "host.workspace", id, ...(callId ? { callId } : {}) });
      return id;
    },
    deliver: (frame: HostToClientMessage) => socket.deliver(frame),
    /** The connection drops and the app comes back on another. */
    async reconnect() {
      const lost = socket;
      lost.close();
      await vi.waitFor(() => {
        const next = [...home.sockets].find((held) => held !== lost && held.sent.length > 0);
        expect(next).toBeDefined();
        socket = next!;
      });
    },
    /** Once the answer to that ask has gone out. */
    answered: (id: string) =>
      vi.waitFor(() =>
        expect(socket.sent.map((entry) => JSON.parse(entry).id as string)).toContain(id),
      ),
    see(to: typeof visibility) {
      visibility = to;
      listeners[to]();
    },
    focus(to: boolean) {
      focused = to;
      listeners.focus();
    },
    freeze: () => listeners.freeze(),
    resume: () => listeners.resume(),
    /** The frames sent since the last look. */
    said: () =>
      socket.sent
        .splice(0)
        .map((entry) => JSON.parse(entry))
        .filter((entry) => entry.type.startsWith("client.workspace")),
  };
}
const observed = { status: "observed" as const };

it("tells its Home of the window as it opens, is hidden, is suspended and closes, and answers in between", async () => {
  const f = await attached(["workspace-v1", "screens-v1"]);
  f.said();
  const answer = vi.fn(
    async (_: Pick<WorkspaceRequest, "target">, _signal: AbortSignal) => observed,
  );
  const close = f.client.bindScreen(answer);
  const window = { app: "desktop", device: "computer", foreground: true, focused: true };
  const saying = (screen?: object, sessionId: string | null = null) => ({
    type: "client.workspace",
    sessionId,
    ...(screen ? { screen } : {}),
  });
  expect(f.said()).toEqual([saying(window)]);
  // Another window beside it, which the person is in for a while.
  f.focus(false);
  f.focus(false);
  f.focus(true);
  expect(f.said()).toEqual([saying({ ...window, focused: false }), saying(window)]);
  f.see("background");
  const hidden = { ...window, foreground: false, focused: false };
  expect(f.said()).toEqual([saying(hidden)]);
  const id = f.ask();
  await f.answered(id);
  expect(f.said()).toEqual([{ type: "client.workspace.result", id, result: observed }]);
  const suspended = Promise.withResolvers<typeof observed>();
  answer.mockReturnValueOnce(suspended.promise);
  const halted = f.ask();
  f.freeze();
  expect(answer.mock.lastCall![1].aborted).toBe(true);
  expect(f.said()).toEqual([saying()]);
  suspended.resolve(observed);
  await f.answered(halted);
  f.said();
  f.resume();
  expect(f.said()).toEqual([saying(hidden)]);
  f.see("foreground");
  expect(f.said()).toEqual([saying(window)]);

  const sessionId = crypto.randomUUID();
  const hangUp = f.client.holdCall(sessionId);
  expect(f.said()).toEqual([saying(window, sessionId)]);
  // Hanging up ends what the call's agent asked for, and nothing another agent did.
  const last = Promise.withResolvers<typeof observed>();
  answer.mockReturnValue(last.promise);
  const late = f.ask(sessionId);
  const other = f.ask();
  const [ofCall, ofOther] = answer.mock.calls.slice(-2).map(([, signal]) => signal);
  hangUp();
  expect([ofCall!.aborted, ofOther!.aborted]).toEqual([true, false]);
  last.resolve(observed);
  await f.answered(other);
  expect(f.said()).toEqual([
    saying(window),
    { type: "client.workspace.result", id: late, result: observed },
    { type: "client.workspace.result", id: other, result: observed },
  ]);
  // One already on its way when they hung up does nothing here.
  answer.mockClear();
  const stray = f.ask(sessionId);
  await f.answered(stray);
  expect(answer).not.toHaveBeenCalled();
  expect(f.said()).toEqual([
    { type: "client.workspace.result", id: stray, result: { status: "unavailable" } },
  ]);
  close();
  expect(f.said()).toEqual([saying()]);
  const unheard = f.ask();
  await f.answered(unheard);
  expect(f.said()).toEqual([
    { type: "client.workspace.result", id: unheard, result: { status: "unavailable" } },
  ]);
});

it("tells a Home from before screens of its calls alone, in the words that Home reads", async () => {
  const f = await attached(["workspace-v1"]);
  f.client.bindScreen(async () => observed);
  f.see("background");
  f.see("foreground");
  expect(f.said()).toEqual([]);
  const sessionId = crypto.randomUUID();
  f.client.holdCall(sessionId)();
  expect(f.said()).toEqual([
    { type: "client.workspace", sessionId },
    { type: "client.workspace", sessionId: null },
  ]);
  // That Home asks for its call alone and does not name it: hung up, nothing it asks is done.
  const last = Promise.withResolvers<typeof observed>();
  const answer = vi.fn((_: Pick<WorkspaceRequest, "target">, _signal: AbortSignal) => last.promise);
  f.client.bindScreen(answer);
  const hangUp = f.client.holdCall(sessionId);
  const during = f.ask();
  hangUp();
  expect(answer.mock.lastCall![1].aborted).toBe(true);
  last.resolve(observed);
  await f.answered(during);
  answer.mockClear();
  f.said();
  const after = f.ask();
  await f.answered(after);
  expect(answer).not.toHaveBeenCalled();
  expect(f.said()).toEqual([
    { type: "client.workspace.result", id: after, result: { status: "unavailable" } },
  ]);
});

it("acts on what a Home from before screens asks every app, only in view and with no answer", async () => {
  const f = await attached(["workspace-v1"]);
  const answer = vi.fn(
    async (_: Pick<WorkspaceRequest, "target">, _signal: AbortSignal) => observed,
  );
  f.client.bindScreen(answer);
  f.said();
  const target = { taskId: createId("thread") };
  const show = {
    type: "host.show",
    threadId: createId("thread"),
    runId: createId("run"),
    target,
  } as const;
  f.deliver(show);
  expect(answer).toHaveBeenCalledExactlyOnceWith({ target }, expect.anything());
  f.see("background");
  f.deliver(show);
  expect(answer).toHaveBeenCalledOnce();
  expect(f.said()).toEqual([]);
});

it("never tells a Home what it may no longer read, and tells it once it says it does", async () => {
  // A Home that does not know `screen` closes the socket on it, over and over. The app remembers
  // what the Home read last time, and is told what it reads now only when it asks again.
  let now: Capability[] = ["workspace-v1", "screens-v1"];
  const start = Promise.withResolvers<void>();
  let held: Promise<unknown> = start.promise;
  const f = await attached(async (options) => {
    if (!options?.revalidate) return ["workspace-v1", "screens-v1"];
    await held;
    return now;
  });
  f.client.bindScreen(async () => observed);
  f.see("background");
  f.see("foreground");
  expect(f.said(), "told on what it remembered").toEqual([]);
  start.resolve();
  await vi.waitFor(() => expect(f.said().at(-1)).toHaveProperty("screen"));

  const checking = Promise.withResolvers<void>();
  held = checking.promise;
  await f.reconnect();
  expect(f.said()).toEqual([]);
  checking.resolve();
  await vi.waitFor(() =>
    expect(f.said()).toEqual([expect.objectContaining({ screen: expect.anything() })]),
  );

  // Rolled back to a version from before screens while the app was away.
  now = ["workspace-v1"];
  await f.reconnect();
  f.see("background");
  f.see("foreground");
  await vi.waitFor(() => expect(f.client.workspaceAvailable).toBe(true));
  expect(f.said()).toEqual([]);
});

it("registers with a Home that was updated since it was last known", async () => {
  // The app remembers a Home from before screens. This one reads them.
  const asked = vi.fn(async (options?: { revalidate: boolean }): Promise<Capability[]> =>
    options?.revalidate ? ["workspace-v1", "screens-v1"] : ["workspace-v1"],
  );
  const f = await attached(asked);
  expect(asked.mock.calls.filter(([options]) => options?.revalidate)).toHaveLength(0);
  f.client.bindScreen(async () => observed);
  await vi.waitFor(() => expect(f.said().at(-1)).toHaveProperty("screen"));
  f.see("background");
  f.see("foreground");
  // Asked once: what this socket's Home said stands for as long as it is attached.
  expect(asked.mock.calls.filter(([options]) => options?.revalidate)).toHaveLength(1);
});
