// @vitest-environment happy-dom
import { createId, type NotificationView } from "@opensteer/core";
import { HttpHostClient, taskList } from "@opensteer/client/host";
import {
  MockPersonalHost,
  mockAgentWorkAgents,
  mockConnectedAgents,
  type MockHostClient,
} from "@opensteer/client/mock";
import { act } from "react";
import { expect, it, vi } from "vitest";
import { homeAsk } from "../home/home-ask.test-support.js";
import { client, history, mount, settle, until } from "./workspace.interaction.test-support.js";

/*
 * What can go wrong: another task's news is told in the window and by the system at once, or by
 * neither; the task on screen is told about itself; a pop-up outlives its question; a question
 * that belongs to no task is never said, or is said over the page that already asks it.
 */
const shellWindow = vi.hoisted(() => ({ focused: true, shown: [] as unknown[], told: vi.fn() }));
vi.mock("../../ui-utils.js", async (original) => ({
  ...(await original<typeof import("../../ui-utils.js")>()),
  windowInForeground: () => shellWindow.focused,
}));
vi.mock("../../desktop/notifications.js", async (original) => ({
  ...(await original<typeof import("../../desktop/notifications.js")>()),
  toldInWindow: shellWindow.told,
  showNotification: async (target: unknown) => {
    shellWindow.shown.push(target);
    return "shown";
  },
}));

async function open(path = "/") {
  shellWindow.focused = true;
  shellWindow.shown = [];
  const listeners = new Set<(notification: NotificationView) => void>();
  await mount(path, {
    hostClient: (source: MockHostClient) => {
      vi.spyOn(source, "subscribeNotifications").mockImplementation((listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      });
      return source;
    },
  });
  const snapshot = client.getSnapshot();
  const row = taskList(snapshot).open.find(({ tone }) => tone === "asking")!;
  const ask = snapshot.waitingRequests.find(
    ({ request }) => request.originatingThreadId === row.threadId,
  )!.request;
  const tell = (extra: Partial<NotificationView> = {}) =>
    act(async () => {
      for (const listener of listeners)
        listener({
          id: createId("notification"),
          kind: "request-opened",
          title: row.title,
          body: "Send the reply?",
          messageId: null,
          occurredAt: "2099-01-01T00:00:00.000Z",
          requestId: ask.id,
          runId: null,
          threadId: row.threadId,
          ...extra,
        } as NotificationView);
    });
  return { ask, row, tell };
}
const popUps = () =>
  [...document.querySelectorAll<HTMLElement>(".pop-up")].map((card) => card.textContent ?? "");
const news = () => popUps().filter((words) => words.startsWith("Input needed"));

it("tells another task's question in the window the person is in, and opens it", async () => {
  const { row, tell } = await open();
  await tell();
  expect(news()).toHaveLength(1);
  expect(shellWindow.shown).toEqual([]);
  const card = [...document.querySelectorAll<HTMLElement>(".pop-up")].find((each) =>
    each.textContent?.startsWith("Input needed"),
  )!;
  await act(async () => card.querySelector<HTMLElement>(".pop-up__action")!.click());
  await until("The task never opened", () => {
    expect(history.at(-1)?.path).toBe(`/tasks/${row.threadId}`);
  });
  expect(news()).toEqual([]);
  // On screen, the task says it itself.
  await tell();
  expect(news()).toEqual([]);
  expect(shellWindow.shown).toEqual([]);
});

it("keeps the first Open task target still while other tasks finish, without a backlog", async () => {
  const { tell } = await open();
  const finish = (title: string) =>
    tell({
      kind: "reply-published",
      title,
      threadId: createId("thread"),
      runId: createId("run"),
      requestId: null,
    });
  await finish("First brief");
  for (let i = 1; i < 40; i++) await finish(`Brief ${i}`);
  expect(popUps()).toEqual([expect.stringContaining("First brief")]);
  await act(async () => document.querySelector<HTMLElement>(".pop-up__close")!.click());
  expect(popUps()).toEqual([]);
  await finish("Later brief");
  expect(popUps()).toEqual([expect.stringContaining("Later brief")]);
  await tell();
  expect(news()).toHaveLength(1);
});

it("leaves it to the system while the window is behind, and never says it twice", async () => {
  const { row, tell } = await open();
  shellWindow.focused = false;
  await tell();
  expect(news()).toEqual([]);
  expect(shellWindow.shown).toEqual([expect.objectContaining({ threadId: row.threadId })]);
});

it.each([true, false])(
  "claims an access alert before the reply only in the foreground (focused %s)",
  async (focused) => {
    shellWindow.focused = focused;
    shellWindow.told.mockClear();
    shellWindow.shown = [];
    const host = new MockPersonalHost();
    const held = Promise.withResolvers<void>();
    const arrived = Promise.withResolvers<string>();
    const elsewhere = createId("notification");
    const session = new HttpHostClient({
      baseUrl: "http://scoped-host",
      webSocketFactory: host.connect,
      fetch: async (input, init) => {
        if (!String(input).endsWith("/commands.dispatch")) return host.fetch(input, init);
        const result = await host.fetch(input, init);
        const { data } = await result.clone().json();
        for (const id of [data.accessNoticeId, elsewhere])
          for (const socket of host.sockets)
            socket.deliver({
              type: "host.notification",
              notification: {
                id,
                agentConnectionId: data.connection.id,
                kind: "agent-access",
                body: "“Helper” connected",
                title: "Access",
                occurredAt: new Date().toISOString(),
                threadId: null,
                messageId: null,
                requestId: null,
                runId: null,
              },
            });
        arrived.resolve(data.accessNoticeId);
        await held.promise;
        return result;
      },
    });
    try {
      await mount("/", { hostClient: () => session });
      const change = session.dispatch({
        type: "connection.token.create",
        grant: { scope: "selected", tasks: false, resources: [] },
        label: "Helper",
        accessMode: "auto",
        idempotencyKey: "local-grant",
      });
      const id = await act(async () => arrived.promise);
      if (focused)
        expect(shellWindow.told).toHaveBeenCalledWith(session.getSnapshot().deploymentId, id);
      else expect(shellWindow.told).not.toHaveBeenCalled();
      expect(shellWindow.shown).toEqual([]);
      held.resolve();
      await act(async () => {
        await change;
      });
      expect(shellWindow.shown).toEqual(
        focused ? [] : [expect.objectContaining({ notificationId: elsewhere })],
      );
    } finally {
      held.resolve();
      session.dispose();
      host.dispose();
    }
  },
);

it("closes once the question is answered", async () => {
  const { ask, tell } = await open();
  await tell();
  expect(news()).toHaveLength(1);
  await act(async () => {
    const snapshot = client.getSnapshot();
    vi.spyOn(client, "getSnapshot").mockReturnValue({
      ...snapshot,
      waitingRequests: snapshot.waitingRequests.filter(({ request }) => request.id !== ask.id),
    });
    client.setEnvironmentConnected(snapshot.environments[0]!.id, true);
  });
  await until("The pop-up outlived its question", () => expect(news()).toEqual([]));
});

it("stands for a connected agent's question until its page is open, and says nothing there", async () => {
  await mount("/", {
    mock: mockConnectedAgents("seeded"),
    hostClient: (source: MockHostClient) => {
      source.mockAgentWork();
      return source;
    },
  });
  await until("The agent's question was never said", () => expect(popUps()).toHaveLength(1));
  await act(async () => document.querySelector<HTMLElement>(".pop-up__action")!.click());
  await until("The agent's page never opened", () => {
    expect(history.at(-1)?.path).toBe(`/agents/${encodeURIComponent(mockAgentWorkAgents.waiting)}`);
  });
  await until("The question is said over the page that asks it", () =>
    expect(popUps()).toEqual([]),
  );
});

it("stands for the Home’s own question everywhere but on Home, where it is answered", async () => {
  const awake = homeAsk(
    "req_00000000-0000-4000-8000-00000000a001",
    "Keep this Mac awake while tasks run?",
    "While a task runs, this Mac stays awake.",
    ["Keep awake", "Not now"],
  );
  await mount("/automations", { mock: { pendingRequests: [awake] } });
  await until("The Home's question was never said", () =>
    expect(popUps().join()).toContain("Keep this Mac awake while tasks run?"),
  );
  await act(async () => document.querySelector<HTMLElement>(".pop-up__action")!.click());
  await settle();
  await until("The question is said over Home", () => {
    expect(document.querySelector(".asks-in-place")).not.toBeNull();
    expect(popUps()).toEqual([]);
  });
});

it("keeps the notices of a task in one stack above its question and message box", async () => {
  const asking = (source: MockHostClient) =>
    taskList(source.getSnapshot()).open.find(({ tone }) => tone === "asking")!.threadId;
  await mount((source) => `/tasks/${asking(source)}`, {
    hostClient: (source: MockHostClient) => {
      source.mockMainComputer("moving-packing");
      return source;
    },
  });
  await until("The move was never said", () =>
    expect(document.querySelector('.thread [data-about="computer"]')).not.toBeNull(),
  );
  const stack = document.querySelector('.thread [data-about="computer"]')!.parentElement!;
  expect(document.querySelectorAll(".thread .composer-notices")).toHaveLength(1);
  expect(stack.className).toBe("composer-notices");
  const question = document.querySelector(".thread .request-stack")!;
  expect(stack.compareDocumentPosition(question) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});
