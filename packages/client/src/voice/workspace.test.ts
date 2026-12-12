import { createId } from "@opensteer/core";
import {
  WorkspaceTargetSchema,
  type WorkspaceRequest,
  type WorkspaceTarget,
} from "@opensteer/protocol";
import { afterEach, expect, it, vi } from "vitest";
import { HttpHostClient } from "../host/host-session-client.js";
import { MockPersonalHost } from "../mock/mock-personal-host.js";
import { WorkspaceControl, type WorkspaceView, type WorkspaceNavigation } from "./workspace.js";
import { voiceHost, settle, voiceIdentity } from "./voice.test-support.js";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanup.splice(0)) fn();
  vi.useRealTimers();
});

function fixture() {
  const f = voiceHost();
  cleanup.push(() => f.host.dispose());
  f.publish({ waitingRequests: [] });
  const identity = voiceIdentity();
  const first = createId("trigger"),
    second = createId("trigger");
  let view: WorkspaceView = {
    screen: "automations",
    threadId: null,
    tabId: null,
    visibleIds: [first, second],
    actions: ["back", "custom/help", "not a valid action"],
    actionLabels: { "custom/help": "Open help", unknown: "unadvertised" },
    draft: true,
    viewKey: "local secret",
  };
  const navigate = vi.fn((_target: WorkspaceNavigation) => true);
  const workspace = new WorkspaceControl({ currentView: () => view, navigate }, f.host, identity);
  const abort = new AbortController();
  cleanup.push(() => abort.abort());
  const read = (target?: WorkspaceTarget) =>
    workspace.handle(
      {
        type: "host.workspace",
        ...identity,
        threadId: identity.threadId as WorkspaceRequest["threadId"],
        runId: identity.runId as WorkspaceRequest["runId"],
        id: crypto.randomUUID(),
        target,
      },
      abort.signal,
    );
  return {
    ...f,
    first,
    second,
    identity,
    workspace,
    read,
    navigate,
    abort,
    change(update: Partial<WorkspaceView>) {
      view = { ...view, ...update };
      workspace.refresh();
    },
  };
}

it("resolves relative references from both the speech-time and current order without leaking UI text into notes", async () => {
  const f = fixture();
  f.workspace.speechBegan();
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
  expect(f.workspace.orientation()).toEqual({
    threadId: null,
    tabId: null,
    screen: "automations",
    overlay: "settings",
    focusedId: f.first,
  });
  f.workspace.speechBegan();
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

it("the hidden conversation is never the default task, and only a real foreground call can answer", async () => {
  const f = fixture();
  f.change({
    screen: "voice-history",
    threadId: f.identity.threadId,
    focusedId: f.identity.threadId,
  });
  const view = (await f.read()).view!;
  expect(view.taskId).toBeNull();
  expect(view.focusedId).toBeUndefined();
  const other = {
    type: "host.workspace" as const,
    threadId: createId("thread"),
    runId: createId("run"),
    id: crypto.randomUUID(),
  };
  expect(await f.workspace.handle(other, f.abort.signal)).toEqual({ status: "unavailable" });
  f.change({ foreground: false });
  expect(await f.read()).toEqual({ status: "unavailable" });
  expect(f.navigate).not.toHaveBeenCalled();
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
  const after = await f.workspace.handle(
    {
      type: "host.workspace",
      id: crypto.randomUUID(),
      runId: f.identity.runId as WorkspaceRequest["runId"],
      threadId: f.identity.threadId as WorkspaceRequest["threadId"],
      target: { action: "custom/help", revision },
    },
    new AbortController().signal,
  );
  expect(after).toEqual({ status: "sent-unconfirmed" });
  delayed.resolve({ status: "available", kind: "automation", id: f.first, title: "Private" });
  expect(await lookup).toEqual({ status: "unavailable" });
  expect(f.navigate).toHaveBeenCalledExactlyOnceWith({ kind: "action", action: "custom/help" });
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
  f.workspace.refresh();
  await vi.advanceTimersByTimeAsync(1300);
  expect(await dispatch).toMatchObject({ status: "sent-unconfirmed" });
});

it("the real scoped client negotiates its socket binding, answers on that socket and aborts late reads on hang-up", async () => {
  const host = new MockPersonalHost();
  const client = new HttpHostClient({
    baseUrl: "http://scoped-host",
    fetch: host.fetch,
    webSocketFactory: host.connect,
    capabilities: ["workspace-v1"],
  });
  cleanup.push(() => {
    client.dispose();
    host.dispose();
  });
  await client.load();
  const socket = [...host.sockets][0]!;
  const sessionId = crypto.randomUUID();
  const handler = vi.fn(async (_: WorkspaceRequest, _signal: AbortSignal) => ({
    status: "observed" as const,
  }));
  const release = client.bindWorkspace(sessionId, handler);
  const frame = {
    type: "host.workspace" as const,
    id: crypto.randomUUID(),
    threadId: createId("thread"),
    runId: createId("run"),
  };
  socket.deliver(frame);
  await Promise.resolve();
  expect(handler).toHaveBeenCalledOnce();
  const frames = () =>
    socket.sent
      .map((entry) => JSON.parse(entry))
      .filter((entry) => entry.type.startsWith("client.workspace"));
  expect(frames()).toEqual([
    { type: "client.workspace", sessionId },
    { type: "client.workspace.result", id: frame.id, result: { status: "observed" } },
  ]);
  const pending = Promise.withResolvers<{ status: "observed" }>();
  handler.mockReturnValueOnce(pending.promise);
  socket.deliver({ ...frame, id: crypto.randomUUID() });
  release();
  expect(handler.mock.calls.at(-1)![1].aborted).toBe(true);
  pending.resolve({ status: "observed" });
  await Promise.resolve();
  expect(frames()).toHaveLength(3);
  expect(frames().at(-1)).toEqual({ type: "client.workspace", sessionId: null });
});
