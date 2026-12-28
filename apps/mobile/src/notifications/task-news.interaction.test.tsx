// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { createId, type NotificationView } from "@opensteer/core";
import { agentRequestQuestion, taskList } from "@opensteer/client/host";
import { MockHostClient, mockAgentWorkAgents, mockConnectedAgents } from "@opensteer/client/mock";
import { afterEach, expect, it, vi } from "vitest";
import { useAgentAccessNoticeIn } from "@opensteer/client/react";
import { usePopUps, type PopUp } from "../ui/pop-up.js";
import { MobileNotifications } from "./mobile-notifications.js";
import type { MobileNotificationPort } from "./notification-port.js";
import type { NotificationData } from "./notification-routing.js";
import type { PushRegistration } from "./push-registration.js";

/*
 * What can go wrong: another task's question is told by the app and by the system at once, or by
 * neither; a task on screen is told about itself; a connected agent's question, which is in no
 * row of the list, is never said.
 */
const state = vi.hoisted(() => ({
  entered: [] as unknown[],
  shown: new Map<string, unknown>(),
}));
vi.mock("../navigation-ref.js", () => ({
  enterSide: (target: unknown) => void state.entered.push(target),
  navigationRef: {
    navigate: (name: string, params: unknown) => state.entered.push({ name, params }),
  },
}));
vi.mock("../ui/pop-up.js", () => {
  const popUps = {
    show: (key: string, popUp: unknown) => {
      state.shown.set(key, popUp);
      return () => state.shown.delete(key);
    },
  };
  return { usePopUps: () => popUps };
});

const { TaskNews } = await import("./task-news.js");
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | undefined;
const clients: MockHostClient[] = [];
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  for (const client of clients.splice(0)) client.dispose();
  state.entered = [];
  state.shown.clear();
});

const deploymentId = "dep_00000000-0000-4000-8000-000000000001";
function AccessNotice({ client }: { client: MockHostClient }) {
  useAgentAccessNoticeIn(
    usePopUps(),
    client,
    () => {},
    () => () => {},
  );
  return null;
}

it("keeps a new chat’s notice for another phone and for a reload, without closing it here", async () => {
  const phone = new MockHostClient({ latencyMs: 0, ...mockConnectedAgents("chats-empty") });
  const other = new MockHostClient({ latencyMs: 0 });
  const reload = new MockHostClient({ latencyMs: 0 });
  clients.push(phone, other, reload);
  for (const reader of [other, reload])
    vi.spyOn(reader, "getSnapshot").mockImplementation(phone.getSnapshot);
  root = createRoot(document.createElement("div"));
  const show = (client: MockHostClient) =>
    act(async () => root!.render(<AccessNotice client={client} />));
  await show(phone);
  const dashboard = await phone.rpc["channels.get"]({});
  if (!dashboard.ok) throw new Error("No messaging accounts");
  await act(async () => {
    await phone.dispatch({
      type: "channel.chat.create",
      accountId: dashboard.data.accounts[0]!.id,
      conversation: null,
      senders: "owner",
      accessMode: "approval-required",
      grant: { scope: "selected", tasks: true, resources: [] },
      idempotencyKey: "chat-here",
    });
  });
  const [notice] = phone.getSnapshot().agentAccessNotices!;
  expect(notice).toBeDefined();
  expect(state.shown.size).toBe(0);
  await show(other);
  expect([...state.shown.values()]).toMatchObject([{ title: notice!.body }]);
  await show(phone);
  expect(state.shown.size).toBe(0);
  await show(reload);
  expect([...state.shown.values()]).toMatchObject([{ title: notice!.body }]);
  expect(phone.getSnapshot().agentAccessNotices).toEqual([notice]);
});

async function open() {
  const client = new MockHostClient({
    latencyMs: 0,
    connections: mockConnectedAgents("seeded").connections,
  });
  client.mockAgentWork();
  clients.push(client);
  const listeners = new Set<(notification: NotificationView) => void>();
  vi.spyOn(client, "subscribeNotifications").mockImplementation((listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  });
  let presents: (payload: NotificationData) => boolean = () => true;
  const notifications = new MobileNotifications({
    port: {
      presentWhen: (decide: typeof presents) => {
        presents = decide;
      },
      clearView: async () => undefined,
    } as unknown as MobileNotificationPort,
    registration: {} as PushRegistration,
  });
  root = createRoot(document.createElement("div"));
  await act(async () =>
    root!.render(
      <TaskNews deploymentId={deploymentId} hostClient={client} notifications={notifications} />,
    ),
  );
  const row = taskList(client.getSnapshot()).open.find(({ tone }) => tone === "asking")!;
  const ask = client
    .getSnapshot()
    .waitingRequests.find(({ request }) => request.originatingThreadId === row.threadId)!.request;
  return {
    ask,
    client,
    notifications,
    row,
    alert: () =>
      presents({
        data: {
          deepLink: `com.opensteer.mobile:/deployments/${deploymentId}/threads/${row.threadId}?requestId=${ask.id}`,
        },
      }),
    tell: (extra: Partial<NotificationView> = {}) =>
      act(async () => {
        for (const listener of listeners)
          listener({
            id: "ntf_00000000-0000-4000-8000-000000000001",
            kind: "request-opened",
            title: row.title,
            body: "Send the reply?",
            messageId: null,
            occurredAt: "2026-12-22T10:00:00.000Z",
            requestId: ask.id,
            runId: null,
            threadId: row.threadId,
            ...extra,
          } as NotificationView);
      }),
  };
}

it("says another task's question itself while the phone is in hand, never the system too", async () => {
  const scene = await open();
  expect(scene.alert()).toBe(false);
  await scene.tell();
  const popUp = state.shown.get(`task:${scene.row.threadId}`) as PopUp;
  expect(popUp).toMatchObject({ title: "Input needed", action: { label: "Open task" } });
  act(() => popUp.action!.run());
  expect(state.entered).toEqual([
    {
      name: "Thread",
      params: { deploymentId, threadId: scene.row.threadId, requestId: scene.ask.id },
    },
  ]);
  // Closed, or another Home open: the system says it again.
  act(() => root?.unmount());
  root = undefined;
  expect(scene.alert()).toBe(true);
});

it("keeps one completion on the phone without dropping a question, failure or message", async () => {
  const { tell } = await open();
  const alreadyShown = new Set(state.shown.keys());
  for (let i = 0; i < 40; i++)
    await tell({
      kind: "reply-published",
      threadId: createId("thread"),
      runId: createId("run"),
      requestId: null,
    });
  await tell();
  await tell({ kind: "run-failed", threadId: createId("thread"), requestId: null });
  await tell({ kind: "reply-published", threadId: createId("thread"), requestId: null });
  expect(
    [...state.shown]
      .filter(([key]) => !alreadyShown.has(key))
      .map(([, item]) => (item as PopUp).title),
  ).toEqual(["Finished", "Input needed", "Couldn’t finish", "New message"]);
});

it("says nothing of the task on screen", async () => {
  const scene = await open();
  act(
    () =>
      void scene.notifications.enterView({
        kind: "task",
        deploymentId,
        threadId: scene.row.threadId,
      }),
  );
  await scene.tell();
  expect(state.shown.has(`task:${scene.row.threadId}`)).toBe(false);
});

it("stands for a connected agent's question until its own page is on screen", async () => {
  const scene = await open();
  const asked = () => [...state.shown.keys()].filter((key) => key.startsWith("ask:"));
  expect(asked()).toHaveLength(1);
  const popUp = state.shown.get(asked()[0]!) as PopUp;
  // Its words could pass for Opensteer's own, so they come after its name and never as the title.
  const { request } = scene.client
    .getSnapshot()
    .waitingRequests.find(({ request }) => asked()[0] === `ask:${request.id}`)!;
  expect(popUp).toMatchObject({
    title: "Input needed",
    detail: expect.stringMatching(/^\S.*: \S/u),
  });
  expect(popUp.detail).toContain(agentRequestQuestion(request));
  act(() => popUp.action!.run());
  expect(state.entered).toEqual([
    expect.objectContaining({
      name: "AgentView",
      params: expect.objectContaining({ connectionId: mockAgentWorkAgents.waiting }),
    }),
  ]);
  act(
    () =>
      void scene.notifications.enterView({
        kind: "agent",
        deploymentId,
        connectionId: mockAgentWorkAgents.waiting,
        askedBy: () => null,
      }),
  );
  expect(asked()).toEqual([]);
});
