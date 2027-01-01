// @vitest-environment happy-dom
import { decisionForTest } from "@opensteer/client/test-support";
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
import { homeAsk } from "../home/home-ask.test-support.js";
import {
  click,
  client,
  element,
  goTo,
  history,
  historyState,
  mount,
  pageTab,
  settle,
  tabSearch,
  until,
} from "./workspace.interaction.test-support.js";
import { askSearchParam } from "./paths.js";

const activations = vi.hoisted(() => new Set<(target: DesktopNotificationTarget) => void>());
vi.mock("../../desktop/notifications.js", async (original) => ({
  ...(await original<typeof import("../../desktop/notifications.js")>()),
  onNotificationActivated: (listener: (target: DesktopNotificationTarget) => void) => {
    activations.add(listener);
    return () => activations.delete(listener);
  },
}));

/** A task asking something, and what it asks with. */
function firstAsk(source = client) {
  const snapshot = source.getSnapshot();
  const asks = taskAttention(snapshot);
  const list = taskList(snapshot);
  const row = list.open.find((entry) => asks.some(({ threadId }) => threadId === entry.threadId));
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

function openTaskQuestion(ask: ReturnType<typeof firstAsk>) {
  return clickNotification({
    kind: "request-opened",
    threadId: ask.threadId as DesktopNotificationTarget["threadId"],
    requestId: ask.requestId as DesktopNotificationTarget["requestId"],
  });
}

describe("what is waiting for an answer opens at the question", () => {
  it("from a link naming a task's question: that task, and the address is left clean", async () => {
    await mount("/");
    const ask = firstAsk();
    await act(async () => {
      await goTo!(`/?${askSearchParam}=${ask.requestId}`);
    });
    await until("The ask never opened", () => {
      expect(history.at(-1)).toMatchObject({ path: `/tasks/${ask.threadId}`, search: "" });
    });
    expect(historyState).toMatchObject({ focusRequest: ask.requestId });
  });

  it("focuses the task question on notification activation, never again on history replacement", async () => {
    await mount((source) => `/${tabSearch(pageTab(source))}`);
    const ask = firstAsk();
    await openTaskQuestion(ask);
    expect(history.at(-1)?.path).toBe(`/tasks/${ask.threadId}`);
    expect(historyState).toMatchObject({ focusRequest: ask.requestId });
    await until("The named task question never received focus", () => {
      expect(element(`[data-request-id="${ask.requestId}"]`).contains(document.activeElement)).toBe(
        true,
      );
    });
    const tab = element<HTMLElement>(".side-tab__main");
    await act(async () => tab.focus());
    const current = history.at(-1)!;
    await act(async () =>
      goTo!(current.path + current.search, { replace: true, state: historyState }),
    );
    await settle();
    expect(document.activeElement).toBe(tab);
  });

  it("respects a focus move before the task question renders, even back to the same tab", async () => {
    await mount((source) => `/${tabSearch(pageTab(source))}`);
    const tab = element<HTMLElement>(".side-tab__main");
    await act(async () => tab.focus());
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
    try {
      await openTaskQuestion(firstAsk());
      const other = element<HTMLElement>('[aria-label="Hide the conversation"]');
      expect(document.activeElement).toBe(tab);
      await act(async () => {
        other.focus();
        expect(document.activeElement).toBe(other);
        tab.focus();
        vi.advanceTimersToNextFrame();
      });
      expect(document.activeElement).toBe(tab);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["notification", "task row"])(
    "reopens a hidden question beside the same page from its %s",
    async (via) => {
      await mount((source) => `/tasks/${firstAsk(source).threadId}${tabSearch(pageTab(source))}`);
      const ask = firstAsk();
      const page = history.at(-1)!.search;
      const conversation = element("#workspace-conversation");
      await click(element('[aria-label="Hide the conversation"]'));
      expect(conversation.getAttribute("aria-hidden")).toBe("true");

      if (via === "notification") {
        await openTaskQuestion(ask);
      } else {
        await click(element(`.side-task[data-thread-id="${ask.threadId}"] .side-task__main`));
      }

      expect(history.at(-1)).toMatchObject({ path: `/tasks/${ask.threadId}`, search: page });
      expect(historyState).toMatchObject({ focusRequest: ask.requestId });
      expect(conversation.getAttribute("aria-hidden")).toBe("false");
      await until("The question never received focus", () => {
        const question = element(`[data-request-id="${ask.requestId}"]`, conversation);
        expect(question.contains(document.activeElement)).toBe(true);
      });
    },
  );

  it("from a link naming a connected agent's question: its view, at the request", async () => {
    await mount(
      { pathname: "/", search: `?${askSearchParam}=${mockAgentOperationRequestId}` },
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

  it("from a link, when the tasks are read before the asks: the agent's view, not Home", async () => {
    let host: ReturnType<typeof asksUnread> | undefined;
    await mount(
      { pathname: "/", search: `?${askSearchParam}=${mockAgentOperationRequestId}` },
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
      const question = dock?.querySelector(`[data-request-id="${mockAgentQuestionRequestId}"]`);
      expect(question === document.activeElement).toBe(true);
      expect(dock?.querySelector(`[data-request-id="${mockAgentOperationRequestId}"]`)).toBeNull();
    });
  });

  it("keeps a newer keyboard choice while finding the agent named by a question", async () => {
    let held!: ReturnType<typeof asksUnread>;
    await mount((source) => `/${tabSearch(pageTab(source))}`, {
      mock: mockConnectedAgents("seeded"),
      hostClient: (source) => {
        source.mockAgentWork({ question: true });
        held = asksUnread(source);
        return held.host;
      },
    });
    const tab = element<HTMLElement>(".side-tab__main");
    await act(async () => tab.focus());
    await clickNotification({ kind: "request-opened", requestId: mockAgentQuestionRequestId });
    expect(history.at(-1)?.path).toBe("/");
    const other = element<HTMLElement>('[aria-label="Hide the conversation"]');
    await act(async () => other.focus());
    held.read();
    await until("The delayed question never opened", () =>
      element(`.agent-view fieldset[data-request-id="${mockAgentQuestionRequestId}"]`),
    );
    await settle();
    expect(document.activeElement).toBe(other);
  });

  it("focuses the agent's question panel once when its notification is opened", async () => {
    const path = `/agents/${encodeURIComponent(mockAgentWorkAgents.working)}`;
    await mount((source) => `${path}${tabSearch(pageTab(source))}`, {
      mock: mockConnectedAgents("seeded"),
      hostClient: (source) => {
        source.mockAgentWork({ question: true });
        return source;
      },
    });
    const page = element(".place");
    const tab = element<HTMLElement>(".side-tab__main");
    const question = element(
      `.agent-view .request-card fieldset[data-request-id="${mockAgentQuestionRequestId}"]`,
    );
    await click(element('[aria-label="Hide the conversation"]'));
    await act(async () => tab.focus());
    expect(document.activeElement).toBe(tab);
    const openQuestion = () =>
      clickNotification({ kind: "request-opened", requestId: mockAgentQuestionRequestId });
    await openQuestion();
    expect(element("#workspace-conversation").getAttribute("aria-hidden")).toBe("false");
    await until("The agent's question did not receive focus", () =>
      expect(document.activeElement === question).toBe(true),
    );
    expect(element(".place")).toBe(page);

    await act(async () => tab.focus());
    await act(async () => {
      client.setEnvironmentConnected(client.getSnapshot().environments[0]!.id, true);
      await goTo!(path + history.at(-1)!.search, { replace: true, state: historyState });
    });
    await settle();
    expect(document.activeElement).toBe(tab);

    // A second explicit choice can focus it again, unless the person has moved on.
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
    try {
      const other = element<HTMLElement>('[aria-label="Hide the conversation"]');
      await openQuestion();
      await act(async () => {
        other.focus();
        vi.advanceTimersToNextFrame();
      });
      expect(document.activeElement).toBe(other);
      await openQuestion();
      await act(async () => void vi.advanceTimersToNextFrame());
      expect(document.activeElement === question).toBe(true);
    } finally {
      vi.useRealTimers();
    }
    expect(
      client
        .getSnapshot()
        .waitingRequests.some(({ request }) => request.id === mockAgentQuestionRequestId),
    ).toBe(true);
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
        ...decisionForTest(
          client
            .getSnapshot()
            .waitingRequests.find(({ request }) => request.id === mockAgentQuestionRequestId)!
            .request,
        ),
        response: { kind: "form", answers: { question_1: ["Done"] } },
        idempotencyKey: "answered-elsewhere",
      });
    });
    await act(async () => {
      await goTo!(`/?${askSearchParam}=${mockAgentQuestionRequestId}`);
    });
    await until("The answered question's agent never opened", () => {
      expect(history.at(-1)?.path).toBe(
        `/agents/${encodeURIComponent(mockAgentWorkAgents.working)}`,
      );
    });
    expect(historyState).not.toMatchObject({ focusRequest: mockAgentOperationRequestId });
  });

  it("from a link naming the Home's own question: Home, where it is answered in place", async () => {
    await mount(
      { pathname: "/", search: `?${askSearchParam}=${awake.id}` },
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
      expect(document.querySelector(".asks-in-place")?.textContent).toContain(
        "Keep this Mac awake while tasks run?",
      );
    });
  });
});
