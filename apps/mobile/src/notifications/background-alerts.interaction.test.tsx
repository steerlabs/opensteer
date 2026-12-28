// @vitest-environment happy-dom

import type { ClientLifecycle } from "@opensteer/client/host";
import { MockHostClient } from "@opensteer/client/mock";
import { createId, type NotificationView } from "@opensteer/core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { PopUp } from "../ui/pop-up.js";
import { MobileNotifications } from "./mobile-notifications.js";
import type { MobileNotificationPort } from "./notification-port.js";
import type { NotificationData } from "./notification-routing.js";
import type { PushRegistration } from "./push-registration.js";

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

function createLifecycle() {
  let visibility: "foreground" | "background" = "foreground";
  const backgroundListeners = new Set<() => void>();
  const foregroundListeners = new Set<() => void>();
  const lifecycle: ClientLifecycle = {
    getSnapshot: () => ({ network: "online", visibility }),
    onBackground: (listener) => {
      backgroundListeners.add(listener);
      return () => backgroundListeners.delete(listener);
    },
    onForeground: (listener) => {
      foregroundListeners.add(listener);
      return () => foregroundListeners.delete(listener);
    },
    onNetworkChange: () => () => undefined,
  };
  return {
    lifecycle,
    goBackground() {
      visibility = "background";
      for (const listener of backgroundListeners) listener();
    },
    goForeground() {
      visibility = "foreground";
      for (const listener of foregroundListeners) listener();
    },
  };
}

async function open(withLifecycle: boolean) {
  const life = createLifecycle();
  const client = new MockHostClient({ latencyMs: 0, lifecycle: life.lifecycle });
  clients.push(client);
  const listeners = new Set<(notification: NotificationView) => void>();
  vi.spyOn(client, "subscribeNotifications").mockImplementation((listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  });
  let presents: (payload: NotificationData) => boolean = () => true;
  const notifications = new MobileNotifications({
    ...(withLifecycle ? { lifecycle: life.lifecycle } : {}),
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
  return {
    client,
    life,
    notifications,
    alert: (threadId: string) =>
      presents({
        data: {
          deepLink: `com.opensteer.mobile:/deployments/${deploymentId}/threads/${threadId}?messageId=msg_00000000-0000-4000-8000-000000000001`,
        },
      }),
    tellReply: (threadId: string) =>
      act(async () => {
        for (const listener of listeners)
          listener({
            id: createId("notification"),
            kind: "reply-published",
            title: "Draft quarterly notes",
            body: "Finished drafting the quarterly notes.",
            messageId: createId("message"),
            occurredAt: "2026-12-22T10:00:00.000Z",
            requestId: null,
            runId: createId("run"),
            threadId,
          } as NotificationView);
      }),
  };
}

it("lets the system present alerts and stops queueing pop-ups while backgrounded, across repeated cycles", async () => {
  const scene = await open(false);
  const firstAway = createId("thread");
  const whileBack = createId("thread");
  const secondAway = createId("thread");

  expect(scene.client.getSnapshot().connection).toBe("connected");
  expect(scene.alert(firstAway)).toBe(false);

  act(() => scene.life.goBackground());

  expect(scene.client.getSnapshot().connection).toBe("connected");
  expect(scene.alert(firstAway)).toBe(true);
  await scene.tellReply(firstAway);
  expect(state.shown.has(`task:${firstAway}`)).toBe(false);

  act(() => scene.life.goForeground());

  expect(scene.alert(whileBack)).toBe(false);
  await scene.tellReply(whileBack);
  expect(state.shown.get(`task:${whileBack}`) as PopUp).toMatchObject({ title: "Finished" });

  act(() => scene.life.goBackground());

  expect(scene.alert(secondAway)).toBe(true);
  await scene.tellReply(secondAway);
  expect(state.shown.has(`task:${secondAway}`)).toBe(false);
});

it("presents alerts for an open task view as soon as lifecycle moves to background", async () => {
  const scene = await open(true);
  const openThread = createId("thread");
  const view = { kind: "task" as const, deploymentId, threadId: openThread };
  const leave = scene.notifications.enterView(view);
  scene.notifications.readingLatest(view, true);

  expect(scene.alert(openThread)).toBe(false);
  act(() => scene.life.goBackground());
  expect(scene.alert(openThread)).toBe(true);
  act(() => scene.life.goForeground());
  expect(scene.alert(openThread)).toBe(false);

  leave();
});
