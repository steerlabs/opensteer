// @vitest-environment happy-dom
import { act } from "react";
import { describe, expect, it, vi } from "vitest";
import {
  taskAttention,
  taskList,
  type HostClient,
  type HostSnapshot,
} from "@opensteer/client/host";
import {
  mockAgentOperationRequestId,
  mockAgentQuestionRequestId,
  mockAgentWorkAgents,
  mockConnectedAgents,
  type MockHostClient,
} from "@opensteer/client/mock";
import type { DesktopNotificationTarget } from "@opensteer/protocol/desktop";
import { needsYouSearchParam } from "../app-shell.js";
import { homeAsk } from "../home/home-ask.test-support.js";
import {
  client,
  goTo,
  history,
  historyState,
  mount,
  settle,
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
  const list = taskList(snapshot);
  const row = [...list.pinned, ...list.open].find((entry) =>
    asks.some(({ threadId }) => threadId === entry.threadId),
  );
  const ask = asks.find(({ threadId }) => threadId === row?.threadId);
  if (!ask) throw new Error("The mock lists no task asking something");
  return ask;
}

/** Every question of the person's own tasks already answered: only others' asks wait. */
function answerTaskAsks(source: MockHostClient) {
  for (const requests of Object.values(source.getSnapshot().requests))
    for (const request of requests)
      if (request.status === "pending") Object.assign(request, { status: "fulfilled" });
}

/** A question the Home itself asks: no task and no connected agent asked it. */
const awake = homeAsk(
  "req_00000000-0000-4000-8000-00000000a001",
  "Keep this Mac awake while tasks run?",
  "While a task runs, this Mac stays awake.",
  ["Keep awake", "Not now"],
);

/** The Host as a cold start finds it: its tasks read, the questions waiting not yet. */
function asksUnread(source: MockHostClient) {
  let unread = true;
  let base: HostSnapshot | null = null;
  let held: HostSnapshot | null = null;
  const listeners = new Set<() => void>();
  const getSnapshot = () => {
    const current = source.getSnapshot();
    if (!unread) return current;
    if (current !== base || held === null) {
      base = current;
      held = { ...current, waitingRequests: [], waitingRequestsCurrent: false };
    }
    return held;
  };
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    const off = source.subscribe(listener);
    return () => {
      listeners.delete(listener);
      off();
    };
  };
  const host = new Proxy(source, {
    get(target, name) {
      if (name === "getSnapshot") return getSnapshot;
      if (name === "subscribe") return subscribe;
      const value: unknown = Reflect.get(target, name);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as unknown as HostClient;
  return {
    host,
    /** The questions waiting arrive, read at the revision the shell states. */
    read() {
      unread = false;
      act(() => {
        for (const listener of listeners) listener();
      });
    },
  };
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

  it("from the Mac menu bar, when only a connected agent asks: its view, at the request", async () => {
    await mount(
      { pathname: "/", search: `?${needsYouSearchParam}` },
      {
        mock: mockConnectedAgents("seeded"),
        hostClient: (source: MockHostClient) => {
          answerTaskAsks(source);
          source.mockAgentWork();
          return source;
        },
      },
    );
    // No task asks: the agent's ask is no task's, and the task count does not hold it.
    expect(taskAttention(client.getSnapshot())).toEqual([]);
    await until("The agent's question never opened", () => {
      expect(history.at(-1)).toMatchObject({
        path: `/agents/${encodeURIComponent(mockAgentWorkAgents.waiting)}`,
        search: "",
      });
    });
    expect(historyState).toMatchObject({ focusRequest: mockAgentOperationRequestId });
  });

  it("from the Mac menu bar, when the tasks are read before the asks: the agent's view, not Home", async () => {
    let host: ReturnType<typeof asksUnread> | undefined;
    await mount(
      { pathname: "/", search: `?${needsYouSearchParam}` },
      {
        mock: mockConnectedAgents("seeded"),
        hostClient: (source: MockHostClient) => {
          answerTaskAsks(source);
          source.mockAgentWork();
          host = asksUnread(source);
          return host.host;
        },
      },
    );
    await settle();
    // Read so far, nothing waits: the request is held, not answered with Home.
    expect(history.at(-1)).toMatchObject({ path: "/", search: "" });
    expect(historyState).not.toMatchObject({ focusRequest: expect.anything() });
    host?.read();
    await until("The agent's question never opened", () => {
      expect(history.at(-1)?.path).toBe(
        `/agents/${encodeURIComponent(mockAgentWorkAgents.waiting)}`,
      );
    });
    expect(historyState).toMatchObject({ focusRequest: mockAgentOperationRequestId });
  });

  it("from a notification naming an agent's request and no task: that agent's view, at it", async () => {
    await mount("/", {
      mock: mockConnectedAgents("seeded"),
      hostClient: (source: MockHostClient) => {
        source.mockAgentWork({ question: true });
        return source;
      },
    });
    // Claude's question, though Grok asked first and the person's own tasks ask too.
    await clickNotification({
      requestId: mockAgentQuestionRequestId as DesktopNotificationTarget["requestId"],
    });
    await until("The agent's question never opened", () => {
      expect(history.at(-1)?.path).toBe(
        `/agents/${encodeURIComponent(mockAgentWorkAgents.working)}`,
      );
    });
    expect(historyState).toMatchObject({ focusRequest: mockAgentQuestionRequestId });
    // The view opens on that question, of the asks it has.
    await until("The question never stood open in the agent's view", () => {
      const dock = document.querySelector(".agent-view .composer-dock");
      expect(
        dock?.querySelector(`[data-request-id="${mockAgentQuestionRequestId}"]`),
      ).not.toBeNull();
      expect(dock?.querySelector(`[data-request-id="${mockAgentOperationRequestId}"]`)).toBeNull();
    });
  });

  it("from a link to an agent's question answered since: that agent's view, never another ask", async () => {
    await mount("/", {
      mock: mockConnectedAgents("seeded"),
      hostClient: (source: MockHostClient) => {
        source.mockAgentWork({ question: true });
        return source;
      },
    });
    // Answered elsewhere before the link was followed; Grok and the tasks still ask.
    await act(async () => {
      await client.dispatch({
        type: "request.respond",
        requestId: mockAgentQuestionRequestId,
        response: { kind: "form", answers: { question_1: ["Done"] } },
        idempotencyKey: "answered-elsewhere",
        expectedRevision: client
          .getSnapshot()
          .waitingRequests.find(({ request }) => request.id === mockAgentQuestionRequestId)!.request
          .reviewedRevision,
      } as Parameters<MockHostClient["dispatch"]>[0]);
    });
    await act(async () => {
      await goTo!(`/?${needsYouSearchParam}=${mockAgentQuestionRequestId}`);
    });
    await until("The answered question's agent never opened", () => {
      expect(history.at(-1)?.path).toBe(
        `/agents/${encodeURIComponent(mockAgentWorkAgents.working)}`,
      );
    });
    expect(historyState).not.toMatchObject({ focusRequest: mockAgentOperationRequestId });
  });

  it("from the Mac menu bar, when only the Home asks: Home, where it is answered in place", async () => {
    await mount(
      { pathname: "/", search: `?${needsYouSearchParam}` },
      {
        mock: { pendingRequests: [awake] },
        hostClient: (source: MockHostClient) => {
          answerTaskAsks(source);
          return source;
        },
      },
    );
    await until("The Home's question never opened", () => {
      expect(history.at(-1)).toMatchObject({ path: "/", search: "" });
    });
    expect(historyState).toMatchObject({ focusRequest: awake.id });
    await until("The Home's question never stood above the composer", () => {
      expect(document.querySelector(".home-asks")?.textContent).toContain(
        "Keep this Mac awake while tasks run?",
      );
    });
  });
});
