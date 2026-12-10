// @vitest-environment happy-dom
import { act } from "react";
import { describe, expect, it, vi } from "vitest";
import { taskAttention, taskList } from "@opensteer/client/host";
import {
  mockAgentOperationRequestId,
  mockAgentWorkThreads,
  mockConnectedAgents,
  type MockHostClient,
} from "@opensteer/client/mock";
import type { DesktopNotificationTarget } from "@opensteer/protocol/desktop";
import { needsYouSearchParam } from "../app-shell.js";
import {
  client,
  history,
  historyState,
  mount,
  until,
} from "./workspace.interaction.test-support.js";

const activations = vi.hoisted(() => new Set<(target: DesktopNotificationTarget) => void>());
vi.mock("../../desktop/notifications.js", async (original) => ({
  ...(await original<typeof import("../../desktop/notifications.js")>()),
  onNotificationActivated: (listener: (target: DesktopNotificationTarget) => void) => {
    activations.add(listener);
    return () => activations.delete(listener);
  },
}));

/** The task listed first among those asking something, and what it asks with. */
function firstAsk() {
  const snapshot = client.getSnapshot();
  const asks = taskAttention(snapshot);
  const row = taskList(snapshot).working.find(
    (entry) =>
      !entry.connectedAgentTask && asks.some(({ threadId }) => threadId === entry.threadId),
  );
  const ask = asks.find(({ threadId }) => threadId === row?.threadId);
  if (!ask) throw new Error("The mock lists no task asking something");
  return ask;
}

async function clickNotification(target: Partial<DesktopNotificationTarget>) {
  await act(async () => {
    for (const listener of activations)
      listener({
        body: "",
        deploymentId: client.getSnapshot().deploymentId,
        messageId: null,
        notificationId: "notification-1",
        requestId: null,
        threadId: null,
        title: "",
        ...target,
      } as DesktopNotificationTarget);
  });
}

describe("what is waiting for an answer opens at the question", () => {
  it("from the Mac menu bar: the first task asking, and the address is left clean", async () => {
    await mount({ pathname: "/", search: `?${needsYouSearchParam}` });
    const ask = firstAsk();
    await until("The first ask never opened", () => {
      expect(history.at(-1)).toMatchObject({ path: `/tasks/${ask.threadId}`, search: "" });
    });
    expect(historyState).toMatchObject({ focusRequest: ask.requestId });
  });

  it("from a notification naming no task: the first task asking", async () => {
    await mount("/");
    const ask = firstAsk();
    await clickNotification({});
    await until("The first ask never opened", () => {
      expect(history.at(-1)?.path).toBe(`/tasks/${ask.threadId}`);
    });
    expect(historyState).toMatchObject({ focusRequest: ask.requestId });
  });

  it("from a notification naming the task and its request: that request", async () => {
    await mount("/");
    const ask = firstAsk();
    await clickNotification({
      threadId: ask.threadId as DesktopNotificationTarget["threadId"],
      requestId: ask.requestId as DesktopNotificationTarget["requestId"],
    });
    expect(history.at(-1)?.path).toBe(`/tasks/${ask.threadId}`);
    expect(historyState).toMatchObject({ focusRequest: ask.requestId });
  });

  it("from the Mac menu bar, when only a connected agent asks: its thread, at the request", async () => {
    await mount(
      { pathname: "/", search: `?${needsYouSearchParam}` },
      {
        mock: mockConnectedAgents("seeded"),
        hostClient: (source: MockHostClient) => {
          // Every question of the person's own tasks is already answered.
          for (const requests of Object.values(source.getSnapshot().requests))
            for (const request of requests)
              if (request.status === "pending") Object.assign(request, { status: "fulfilled" });
          source.mockAgentWork();
          return source;
        },
      },
    );
    expect(taskAttention(client.getSnapshot()).map(({ threadId }) => threadId)).toEqual([
      mockAgentWorkThreads.waiting,
    ]);
    await until("The agent's question never opened", () => {
      expect(history.at(-1)).toMatchObject({
        path: `/tasks/${encodeURIComponent(mockAgentWorkThreads.waiting)}`,
        search: "",
      });
    });
    expect(historyState).toMatchObject({ focusRequest: mockAgentOperationRequestId });
  });
});
