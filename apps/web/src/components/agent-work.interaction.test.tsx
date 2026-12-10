// @vitest-environment happy-dom
import {
  MockHostClient,
  MockPersonalHost,
  mockAgentOperationRequestId,
  mockAgentWorkThreads,
  mockConnectedAgents,
} from "@opensteer/client/mock";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ShellContext } from "./app-shell.js";
import type { SettingsView } from "./settings/primitives.js";
import { ExternalAgentsSection } from "./settings/sections/external-agents.js";
import {
  HttpHostClient,
  mainDoneTasks,
  placeList,
  taskList,
  type PluginEntry,
} from "@opensteer/client/host";
import {
  client,
  goTo,
  history,
  mount,
  tabSearch,
  typeInto,
} from "./workspace/workspace.interaction.test-support.js";

const withAgentWork = (source: MockHostClient) => {
  source.mockAgentWork();
  return source;
};
const options = { mock: mockConnectedAgents("seeded"), hostClient: withAgentWork };
const task = (id: string) => `/tasks/${encodeURIComponent(id)}`;
/** A button by its words, or by its accessible name where its words are shorter. */
const button = (name: string | RegExp, parent: ParentNode = document) =>
  [...parent.querySelectorAll("button")].find((entry) =>
    [entry.textContent?.trim() ?? "", entry.getAttribute("aria-label") ?? ""].some((said) =>
      typeof name === "string" ? said === name : name.test(said),
    ),
  );
const bar = () => document.querySelector<HTMLElement>(".session-bar");
const trace = () => document.querySelector<HTMLElement>(".session-trace");

describe("a task a connected agent works itself", () => {
  it("shows its published plugin and opens the page in a tab from the card", async () => {
    const id = mockAgentWorkThreads.working;
    const pluginId = "app_10000000-0000-4000-8000-000000000001";
    const entry: PluginEntry = {
      createdAt: new Date().toISOString(),
      id: "plugin:publication",
      kind: "plugin",
      pluginId,
      runId: "run_00000000-0000-4000-8000-000000000001",
      title: "Trip budget",
      version: 1,
    };
    await mount(task(id), {
      ...options,
      hostClient(seed) {
        seed.mockAgentWork();
        const read = seed.getThreadTranscript.bind(seed);
        const view = { ...read(id).getSnapshot(), entries: [entry] };
        vi.spyOn(seed, "getThreadTranscript").mockImplementation((threadId) =>
          threadId === id
            ? { getSnapshot: () => view, subscribe: () => () => undefined }
            : read(threadId),
        );
        return seed;
      },
    });
    await vi.waitFor(() => expect(trace()).not.toBeNull());
    const open = vi.spyOn(client, "openTab");
    vi.spyOn(client, "viewPluginPage").mockResolvedValue({
      title: entry.title,
      url: "data:text/html,Trip%20budget",
    });
    const card = document.querySelector(".thread .app-card");
    expect(card?.textContent).toContain("Trip budget");
    await act(async () => button("Open", card!)!.click());
    expect(open).toHaveBeenCalledExactlyOnceWith({ kind: "plugin", pluginId });
    const tab = await open.mock.results[0]!.value;
    await vi.waitFor(() => expect(history.at(-1)?.search).toBe(tabSearch({ key: tab.tabId })));
    await vi.waitFor(() =>
      expect(document.querySelector('iframe[title="Trip budget"]')).not.toBeNull(),
    );
  });

  it("keeps the session bar and the same Stop after the client's detail frame arrives", async () => {
    const id = mockAgentWorkThreads.working;
    let wire: MockPersonalHost | undefined;
    let real: HttpHostClient | undefined;
    try {
      await mount(task(id), {
        ...options,
        hostClient: (seed) => {
          seed.mockAgentWork();
          wire = new MockPersonalHost(seed);
          real = new HttpHostClient({
            baseUrl: "http://scoped-host",
            fetch: wire.fetch,
            webSocketFactory: wire.connect,
          });
          return real;
        },
      });
      const sessionId = client.getSnapshot().threads.find(({ id: key }) => key === id)
        ?.externalWork?.sessionId;
      expect(sessionId).toBeTruthy();
      await vi.waitFor(() =>
        expect(real?.getSnapshot().threads.some(({ id: key }) => key === id)).toBe(true),
      );
      const stop = document.querySelector<HTMLButtonElement>(".session-bar__stop");
      expect(stop?.textContent).toBe("Stop");
      expect(stop?.getAttribute("aria-label")).toBe("Stop Claude");
      expect(
        document.querySelector(
          ".thread .composer-dock [contenteditable], .thread .composer-dock textarea",
        ),
      ).toBeNull();
      const dispatch = vi.spyOn(real!, "dispatch");
      await act(async () => stop!.click());
      expect(dispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "agent.session.stop",
          threadId: id,
          agentSessionId: sessionId,
        }),
      );
      await vi.waitFor(() => expect(bar()?.textContent).toContain("Stopped by you"));
      expect(document.querySelector(".session-bar__stop")).toBeNull();
    } finally {
      await act(async () => {
        real?.dispose();
        wire?.dispose();
      });
    }
  });

  it("clears the session and Stop in the client that clicked Done when its socket catches up", async () => {
    const id = mockAgentWorkThreads.working;
    let wire: MockPersonalHost | undefined;
    let real: HttpHostClient | undefined;
    try {
      await mount(task(id), {
        ...options,
        hostClient(seed) {
          seed.mockAgentWork();
          wire = new MockPersonalHost(seed);
          real = new HttpHostClient({
            baseUrl: "http://scoped-host",
            fetch: wire.fetch,
            webSocketFactory: wire.connect,
          });
          return real;
        },
      });
      const held = () => real?.getSnapshot().threads.find((thread) => thread.id === id);
      await vi.waitFor(() => expect(held()?.externalWork?.status).toBe("active"));
      expect(document.querySelector(".session-bar__stop")).not.toBeNull();
      const socket = [...wire!.sockets][0]!;
      const deliver = socket.deliver.bind(socket);
      const inFlight: Parameters<typeof deliver>[0][] = [];
      const buffer = vi.spyOn(socket, "deliver").mockImplementation((frame) => {
        inFlight.push(frame);
      });

      await act(async () =>
        document.querySelector<HTMLButtonElement>(".conv-header__menu")!.click(),
      );
      const mark = [
        ...document.querySelectorAll<HTMLButtonElement>(".conversation-menu__actions button"),
      ].find((node) => node.textContent?.trim() === "Mark Done");
      expect(mark).toBeDefined();
      await act(async () => mark!.click());
      const confirm = document.querySelector<HTMLButtonElement>('[role="dialog"] .btn--danger');
      if (confirm) await act(async () => confirm.click());
      await vi.waitFor(() => expect(held()?.doneAt).toBeTruthy());
      expect(held()?.externalWork?.status).toBe("active");
      const revision = String(wire!.client.getSnapshot().revision);
      expect(inFlight).toContainEqual(
        expect.objectContaining({ type: "host.changes", throughSequence: revision }),
      );

      buffer.mockRestore();
      await act(async () => {
        for (const frame of inFlight) deliver(frame);
      });
      expect(held()).toMatchObject({
        agentSessionId: null,
        externalWork: { status: "ended", endReason: "done" },
      });
      expect(document.querySelector(".session-bar__stop")).toBeNull();
      expect(document.querySelector(".session-bar")?.textContent ?? "").not.toMatch(
        /is idle|Stopped|Disconnected/u,
      );
    } finally {
      await act(async () => {
        real?.dispose();
        wire?.dispose();
      });
    }
  });

  it("shows how an operation ended as soon as the Home publishes its task again", async () => {
    // The Home publishes the task when one of its operations ends: only the task's revision moves,
    // its status and times stay. The person watching must see the ending, never a step still live.
    await mount(task(mockAgentWorkThreads.working), options);
    const live = () => trace()?.querySelectorAll(".session-step--active").length ?? 0;
    await vi.waitFor(() => expect(live()).toBe(1));
    expect(trace()!.querySelector(".session-step--active .trace-step__label")?.textContent).toBe(
      "Running a script on Travel",
    );
    const running = client
      .agentActivity({ threadId: mockAgentWorkThreads.working })
      .operations.find(({ outcome, state }) => outcome === null && state === "handed-off")!;
    await act(async () => client.settleAgentOperation(running.id, "failed"));
    await vi.waitFor(() => expect(live()).toBe(0));
    const steps = [...trace()!.querySelectorAll(".session-step")];
    expect(steps.at(-1)?.classList.contains("session-step--failed")).toBe(true);
    expect(steps.at(-1)?.querySelector(".trace-step__label")?.textContent).toBe(
      "Couldn’t run a script on Travel",
    );
  });

  it("shows a Mac app by the name the person approved where they watch", async () => {
    // The tester's case: Safari approved from the Mac's own picker, with no grant naming it, so the
    // Home's trusted name for the operation's target is the bare bundle id.
    const deviceId = "dev_00000000-0000-4000-8000-0000000000d1";
    const safari = {
      grant: {
        kind: "computer-app" as const,
        approvalId: "con_00000000-0000-4000-8000-0000000000c1",
        deviceId,
        app: { kind: "mac-app" as const, bundleId: "com.apple.Safari", teamId: null },
      },
      name: "com.apple.Safari",
      untrustedTitle: "Safari",
      device: { id: deviceId, name: "Managed’s Virtual Machine" },
    };
    await mount(task(mockAgentWorkThreads.working), {
      ...options,
      hostClient: (source: MockHostClient) => {
        source.mockAgentWork();
        // What the Home says runs now: the same app work, by the Home's trusted name.
        source.mockAgentLiveWork(mockAgentWorkThreads.working, {
          operations: [
            {
              id: "aop_00000000-0000-4000-8000-0000000003b1" as never,
              tool: "computer_use",
              target: safari as never,
              since: new Date().toISOString(),
            },
          ],
          lastTarget: safari as never,
        });
        const activity = source.rpc["threads.activity"].bind(source.rpc);
        Object.defineProperty(source.rpc, "threads.activity", {
          configurable: true,
          value: async (input: Parameters<typeof activity>[0]) => {
            const read = await activity(input);
            if (!read.ok || input.threadId !== mockAgentWorkThreads.working) return read;
            return {
              ...read,
              data: {
                ...read.data,
                operations: read.data.operations.map((operation) =>
                  operation.outcome === null && operation.state === "handed-off"
                    ? { ...operation, tool: "computer_use", target: safari }
                    : operation,
                ),
              },
            };
          },
        });
        Object.defineProperty(source.rpc, "integration.computer.apps.approved", {
          configurable: true,
          value: async () => ({
            ok: true as const,
            data: {
              apps: [
                {
                  connectionId: safari.grant.approvalId,
                  machineId: deviceId,
                  target: {
                    kind: "app" as const,
                    app: { bundleId: "com.apple.Safari", displayName: "Safari", teamId: null },
                  },
                  name: "Safari",
                  iconPng: null,
                },
              ],
            },
          }),
        });
        return source;
      },
    });
    // The task's trace, where the person watches the operation: its place and its step.
    const places = () =>
      [...document.querySelectorAll(".session-trace__place")].map((row) => row.textContent ?? "");
    await vi.waitFor(() => expect(places()).toContain("Safari · Managed’s Virtual Machine"));
    expect(trace()!.textContent).not.toContain("com.apple.Safari");
  });

  it("says the agent is idle, keeping Stop, once the Home says nothing of its open session runs", async () => {
    await mount(task(mockAgentWorkThreads.working), options);
    // At work, the bar says the step under way and how long it has run.
    await vi.waitFor(() => expect(bar()?.textContent).toContain("Running a script on Travel"));
    expect(bar()!.querySelector(".session-bar__time")?.textContent).toMatch(/^\d+:\d\d$/u);
    // The agent finished; its session stays open for its next call.
    await act(async () =>
      client.mockAgentLiveWork(mockAgentWorkThreads.working, { acting: false, operations: [] }),
    );
    expect(bar()!.textContent).toContain("“Claude” is idle");
    expect(bar()!.textContent).not.toContain("Running a script");
    expect(button("Stop Claude")).toBeDefined();
    // Its next call is work at once.
    await act(async () => client.mockAgentLiveWork(mockAgentWorkThreads.working, { acting: true }));
    expect(bar()!.textContent).toContain("Running a script on Travel");
  });

  it("says its steps could not be read, never an empty task, and reads them again", async () => {
    let fail = true;
    const reads = vi.fn();
    await mount(task(mockAgentWorkThreads.working), {
      ...options,
      hostClient: (source: MockHostClient) => {
        source.mockAgentWork();
        const activity = source.rpc["threads.activity"].bind(source.rpc);
        Object.defineProperty(source.rpc, "threads.activity", {
          configurable: true,
          value: async (input: Parameters<typeof activity>[0]) => {
            reads();
            if (fail) throw new Error("The Home did not answer.");
            return activity(input);
          },
        });
        return source;
      },
    });
    const unavailable = () => document.querySelector<HTMLElement>(".thread .ref-unavailable");
    await vi.waitFor(() =>
      expect(unavailable()?.textContent).toContain("Couldn't load this agent’s steps."),
    );
    expect(trace()).toBeNull();
    expect(document.querySelector(".hero__title")).toBeNull();
    fail = false;
    const before = reads.mock.calls.length;
    await act(async () => button("Try again", unavailable()!)!.click());
    await vi.waitFor(() => expect(trace()).not.toBeNull());
    expect(reads.mock.calls.length).toBeGreaterThan(before);
    expect(unavailable()).toBeNull();
  });

  it("starts straight at its trace, has one thin bar for a composer, and Stop ends its session", async () => {
    await mount(task(mockAgentWorkThreads.working), options);
    await vi.waitFor(() => expect(trace()).not.toBeNull());
    // The bar is one line: what the agent is doing, its clock and Stop. Why there is no composer
    // is said to assistive technology only.
    expect(bar()!.textContent).not.toContain("works this task itself");
    expect(bar()!.getAttribute("aria-description")).toBe(
      "“Claude” works this task itself. You can’t write to it here.",
    );
    expect(
      document.querySelector(
        ".thread .composer-dock [contenteditable], .thread .composer-dock textarea",
      ),
    ).toBeNull();
    // No prompt bubble: the trace reads as a task's own, its earlier stretches folded behind
    // the summary, the latest under its place, the step under way live.
    expect(document.querySelector(".thread .own-message, .thread .bubble")).toBeNull();
    expect(trace()!.getAttribute("aria-label")).toBe("External agent · https://claude.ai");
    expect(trace()!.querySelector(".work-group__head")?.textContent).toContain("5 steps");
    expect(trace()!.querySelector(".session-trace__place")?.textContent).toBe(
      "Travel · Studio Mac",
    );
    const labels = [...trace()!.querySelectorAll(".session-step .trace-step__label")].map(
      (label) => label.textContent,
    );
    expect(labels).toEqual([
      "Listed tabs in Travel",
      "Opened a tab in Travel",
      "Couldn’t run a script on Travel",
      "Run a script on Travel",
      "Running a script on Travel",
    ]);
    // An uncertain step says so in full on the line under it.
    expect(
      trace()!.querySelector(".session-step--unknown .session-step__why")?.textContent,
    ).toContain("can’t say whether this happened");
    const dispatch = vi.spyOn(client, "dispatch");
    await act(async () => button("Stop Claude")!.click());
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "agent.session.stop",
        threadId: mockAgentWorkThreads.working,
      }),
    );
    await vi.waitFor(() => expect(bar()?.textContent).toContain("Stopped by you"));
    expect(button("Stop Claude")).toBeUndefined();
  });

  it("names the agent at its head, with Access in place of the task's own controls", async () => {
    await mount(task(mockAgentWorkThreads.working), options);
    await vi.waitFor(() => expect(trace()).not.toBeNull());
    const head = document.querySelector<HTMLElement>(".conv-header__bar")!;
    expect(head.querySelector(".conv-header__mark .agent-mark")).not.toBeNull();
    expect(head.querySelector(".conv-header__name")?.textContent).toBe("Claude");
    expect(head.textContent).not.toContain("Find flights to Lisbon");
    // Its name and icon are not the person's to change.
    await act(async () => head.querySelector<HTMLButtonElement>(".conv-header__menu")!.click());
    expect(document.querySelector('[data-action="rename"]')).toBeNull();
    expect(document.querySelector('[data-action="change-icon"]')).toBeNull();
    await act(async () =>
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
    );
    const connectionId = client
      .getSnapshot()
      .threads.find(({ id }) => id === mockAgentWorkThreads.working)!.externalWork!.connection.id;
    await act(async () => button("Access", head)!.click());
    expect(history.at(-1)?.path).toBe(
      `/settings/external-agents/${encodeURIComponent(connectionId)}`,
    );
  });

  it("stays stopped, and says when its agent was disconnected", async () => {
    await mount(task(mockAgentWorkThreads.stopped), options);
    await vi.waitFor(() => expect(bar()?.textContent).toContain("Stopped by you"));
    expect(trace()?.querySelector(".session-step--refused .session-step__why")?.textContent).toBe(
      "You didn’t allow it",
    );
    // No Stop anywhere on the page stops this session: the task offers none, and every Stop
    // the sidebar offers is another live session's.
    expect(button(/^Stop /u, document.querySelector(".thread")!)).toBeUndefined();
    const stops = [...document.querySelectorAll("button")].filter((entry) =>
      /^Stop\b/u.test(entry.getAttribute("aria-label") ?? entry.textContent?.trim() ?? ""),
    );
    const sent = vi.spyOn(client, "dispatch");
    for (const stop of stops) await act(async () => stop.click());
    const stopped = sent.mock.calls
      .map(([command]) => command)
      .filter((command) => command.type === "agent.session.stop");
    expect(stopped.map((command) => command.threadId)).not.toContain(mockAgentWorkThreads.stopped);
    sent.mockRestore();
    await act(async () => goTo!(task(mockAgentWorkThreads.ended)));
    await vi.waitFor(() =>
      expect(bar()?.textContent).toContain("Ended: “Shop helper” was disconnected"),
    );
  });

  it("keeps connected agents' tasks out of Tasks and the Done total", async () => {
    await mount("/", { mock: mockConnectedAgents("seeded") });
    const ids = () =>
      [
        ...document.querySelectorAll<HTMLElement>(
          ".side-section--tasks .side-task[data-thread-id]",
        ),
      ].map((row) => row.dataset.threadId);
    const ordinaryRows = ids();
    expect(ordinaryRows.length).toBeGreaterThan(0);
    const ordinary = taskList(client.getSnapshot()).ready[0]!;
    const done = () => document.querySelector<HTMLButtonElement>(".side-done__main");
    const doneTotal = client.getSnapshot().doneTasks[mainDoneTasks]?.window.totalItems ?? 0;
    await act(async () => client.mockAgentWork({ livePanel: "three" }));
    expect(ids()).toEqual(ordinaryRows);
    await act(async () => client.setTaskDone(ordinary.threadId, true));
    await act(async () => client.setTaskDone(mockAgentWorkThreads.ended, true));
    await vi.waitFor(() => {
      const doneTasks = client.getSnapshot().doneTasks[mainDoneTasks]!;
      const doneIds = doneTasks.entries.map(({ thread }) => thread.id);
      expect(doneIds).toContain(ordinary.threadId);
      expect(doneIds).not.toContain(mockAgentWorkThreads.ended);
      expect(doneTasks.window.totalItems).toBe(doneTotal + 1);
      expect(done()?.getAttribute("aria-label")).toBe(
        `Done, ${doneTotal + 1} ${doneTotal === 0 ? "task" : "tasks"}`,
      );
    });
    await act(async () => done()!.click());
    expect(ids()).not.toContain(mockAgentWorkThreads.ended);
  });

  it("opens its own task directly, with no selected Tasks row", async () => {
    const id = mockAgentWorkThreads.working;
    await mount(task(id), options);
    await vi.waitFor(() => expect(trace()).not.toBeNull());
    expect(
      document.querySelector(".side-section--tasks .is-open, .side-section--tasks .is-filled"),
    ).toBeNull();
  });

  it("still finds a connected agent's own task by title through sidebar search", async () => {
    await mount("/", options);
    await act(async () =>
      document.querySelector<HTMLButtonElement>('button[aria-label="Search"]')!.click(),
    );
    await typeInto(
      document.querySelector<HTMLInputElement>("#sidebar-search")!,
      "Find flights to Lisbon",
    );
    const result = [
      ...document.querySelectorAll<HTMLElement>('.side-results [role="option"]'),
    ].find((option) => option.textContent?.includes("Find flights to Lisbon"));
    expect(result).toBeDefined();
    await act(async () => result!.click());
    expect(history.at(-1)?.path).toBe(task(mockAgentWorkThreads.working));
    expect(document.querySelector(".side-section--tasks [aria-current=page]")).toBeNull();
  });
});

describe("a tab a connected agent uses", () => {
  const tabOf = (threadId: string) => {
    const place = placeList(client.getSnapshot()).find(
      (item) => item.kind === "page" && item.occupants.some((o) => o.threadId === threadId),
    );
    if (!place) throw new Error("No tab for this task");
    return place;
  };
  const mark = (threadId: string) =>
    document.querySelector<HTMLButtonElement>(
      `.side-section--tabs .occupant-mark[data-thread-id="${threadId}"], .occupant-mark[data-thread-id="${threadId}"]`,
    );

  it("draws nothing over the page; its mark on the tab opens the session at what it asks", async () => {
    await mount("/", options);
    await act(async () => goTo!(`/${tabSearch(tabOf(mockAgentWorkThreads.waiting))}`));
    await vi.waitFor(() => expect(document.querySelector(".place")).not.toBeNull());
    expect(document.querySelector(".place [role=status] button")).toBeNull();
    expect(button("Answer")).toBeUndefined();
    await vi.waitFor(() => expect(mark(mockAgentWorkThreads.waiting)).not.toBeNull());
    await act(async () => mark(mockAgentWorkThreads.waiting)!.click());
    expect(history.at(-1)?.path).toBe(task(mockAgentWorkThreads.waiting));
    await vi.waitFor(() =>
      expect(
        document.querySelector(
          `.operation-request[data-request-id="${mockAgentOperationRequestId}"]`,
        ),
      ).not.toBeNull(),
    );
    // Stop is in the thread, where every agent's is.
    const dispatch = vi.spyOn(client, "dispatch");
    await act(async () => button("Stop “Grok”")!.click());
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "agent.session.stop",
        threadId: mockAgentWorkThreads.waiting,
      }),
    );
  });
});

describe("what a connected agent asks the person itself", () => {
  const asking = {
    mock: mockConnectedAgents("seeded"),
    hostClient: (source: MockHostClient) => {
      source.mockAgentWork({ question: true });
      return source;
    },
  };

  it("shows the question with its own choices, one click to its page and one click back", async () => {
    await mount(task(mockAgentWorkThreads.working), asking);
    await vi.waitFor(() =>
      expect(document.querySelector(".request-card")?.textContent).toContain(
        "Enter passwords and codes only in the page.",
      ),
    );
    const card = document.querySelector(".request-card")!;
    expect(card.textContent).toContain("Done");
    expect(card.textContent).toContain("Unable to do it");
    expect(card.textContent).not.toContain("Allow once");
    await act(async () => button("Open the page")!.click());
    await vi.waitFor(() => expect(document.querySelector(".place--page")).not.toBeNull());
    // Nothing is drawn over the page; the agent's mark on the tab leads back to the question.
    expect(button("Answer")).toBeUndefined();
    const mark = () =>
      document.querySelector<HTMLButtonElement>(
        `.occupant-mark[data-thread-id="${mockAgentWorkThreads.working}"]`,
      );
    await vi.waitFor(() => expect(mark()).not.toBeNull());
    await act(async () => mark()!.click());
    await vi.waitFor(() =>
      expect(document.querySelector(".request-card")?.textContent).toContain(
        "Enter passwords and codes only in the page.",
      ),
    );
  });

  const shareLink = () =>
    [...document.querySelectorAll<HTMLAnchorElement>(".request-card a")].find((link) =>
      link.textContent?.startsWith("Share something with"),
    );

  it("offers nothing more to share with an agent that holds everything", async () => {
    await mount(task(mockAgentWorkThreads.working), asking);
    await vi.waitFor(() =>
      expect(document.querySelector(".request-card")?.textContent).toContain("Unable to do it"),
    );
    expect(shareLink()).toBeUndefined();
  });

  it("offers to share something with an agent that holds chosen things, opening its page", async () => {
    const seeded = mockConnectedAgents("seeded");
    const claude = seeded.connections.find(({ label }) => label === "Claude")!;
    await mount(task(mockAgentWorkThreads.working), {
      ...asking,
      mock: {
        ...seeded,
        connections: seeded.connections.map((connection) =>
          connection.id === claude.id
            ? { ...connection, grant: { scope: "selected" as const, tasks: false, resources: [] } }
            : connection,
        ),
      },
    });
    await vi.waitFor(() => expect(shareLink()).toBeDefined());
    expect(shareLink()!.textContent).toBe("Share something with Claude");
    await act(async () => shareLink()!.click());
    await vi.waitFor(() =>
      expect(history.at(-1)?.path).toBe(
        `/settings/external-agents/${encodeURIComponent(claude.id)}`,
      ),
    );
  });
});

describe("a direct operation that needs the person", () => {
  it("keeps the Home's words, the agent's words and the calls apart, and answers once", async () => {
    await mount(task(mockAgentWorkThreads.waiting), options);
    await vi.waitFor(() => expect(document.querySelector(".operation-request")).not.toBeNull());
    const card = document.querySelector(".operation-request")!;
    expect(card.querySelector(".action-panel__title")?.textContent).toBe(
      "Run a script in Shopping?",
    );
    expect(card.querySelector(".operation-request__summary")?.textContent).toBe(
      "Shopping · Studio Mac",
    );
    expect(card.querySelector(".operation-request__says")?.textContent).toContain("“Grok” says:");
    expect(card.querySelector(".operation-request__code")).toBeNull();
    await act(async () => button("Show exactly what it will run")!.click());
    expect(card.querySelector(".operation-request__code")?.textContent).toContain("Place order");
    expect(card.textContent).toContain("Allowing this once doesn’t give it any more access.");
    const dispatch = vi.spyOn(client, "dispatch");
    await act(async () => button("Allow once")!.click());
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "request.respond",
        requestId: mockAgentOperationRequestId,
        response: { kind: "form", answers: { "operation-decision": ["allow"] } },
      }),
    );
  });

  it("quotes and isolates an unverified agent named Opensteer on the approval card", async () => {
    const spoofed = {
      mock: mockConnectedAgents("seeded"),
      hostClient: (source: MockHostClient) => {
        source.mockAgentWork();
        const snapshot = source.getSnapshot();
        const waitingThread = snapshot.threads.find(
          (entry) => entry.id === mockAgentWorkThreads.waiting,
        )!;
        if (waitingThread.externalWork?.connection) {
          (waitingThread.externalWork.connection as { label: string; clientName: string }).label =
            "Opensteer";
          (
            waitingThread.externalWork.connection as { label: string; clientName: string }
          ).clientName = "Opensteer";
        }
        return source;
      },
    };
    await mount(task(mockAgentWorkThreads.waiting), spoofed);
    await vi.waitFor(() => expect(document.querySelector(".operation-request")).not.toBeNull());
    const card = document.querySelector(".operation-request")!;
    const by = card.querySelector(".operation-request__by strong")!;
    expect(by.textContent).toBe("“Opensteer”");
    expect(by.querySelector("bdi.outside-name")?.textContent).toBe("Opensteer");
    const saysLabel = card.querySelector(".operation-request__says-label")!;
    expect(saysLabel.textContent).toBe("“Opensteer” says:");
    expect(saysLabel.querySelector("bdi.outside-name")?.textContent).toBe("Opensteer");
  });
});

describe("who a connected agent is", () => {
  const view = {
    administrator: true,
    name: "Mac mini",
    facts: { desktop: true, onThisComputer: true, remote: false },
  } as unknown as SettingsView;
  const base = "/settings/external-agents";
  let page: Root | undefined;
  afterEach(() => act(() => page?.unmount()));

  async function agentPage(n: number) {
    const host = new MockHostClient({ latencyMs: 0, ...mockConnectedAgents("seeded") });
    host.mockAgentWork();
    const container = document.createElement("div");
    document.body.append(container);
    page = createRoot(container);
    const context = { hostClient: host, snapshot: host.getSnapshot() } as unknown as ShellContext;
    await act(async () =>
      page!.render(
        <MemoryRouter initialEntries={[`${base}/mcn_00000000-0000-4000-8000-00000000000${n}`]}>
          <ShellContext value={context}>
            <Routes>
              <Route
                path={`${base}/*`}
                element={<ExternalAgentsSection client={host} view={view} />}
              />
            </Routes>
          </ShellContext>
        </MemoryRouter>,
      ),
    );
    await vi.waitFor(() => expect(container.querySelector(".agent-who")).not.toBeNull());
    return container;
  }

  it("names a verified agent, a self-given name as self-given, and an app on this computer", async () => {
    expect((await agentPage(6)).querySelector(".agent-who--verified")?.textContent).toContain(
      "Verified: “AgentPay”",
    );
    act(() => page?.unmount());
    const grok = await agentPage(1);
    expect(grok.querySelector(".agent-who--verified")).toBeNull();
    expect(grok.querySelector(".agent-who")?.textContent).toContain("Says it is “Grok”");
    expect(grok.querySelector(".agent-who")?.textContent).toContain("https://grok.com");
    act(() => page?.unmount());
    expect((await agentPage(7)).querySelector(".agent-who")?.textContent).toContain(
      "an app on this computer",
    );
  });

  it("says when verification was withdrawn and offers Disconnect once", async () => {
    const container = await agentPage(8);
    expect(container.querySelector(".agent-who__notice")?.textContent).toMatch(
      /^No longer verified since /u,
    );
    expect(container.querySelector(".agent-who--verified")).toBeNull();
    expect(container.querySelector(".agent-mark .provider-logo")).toBeNull();
    const disconnects = [...container.querySelectorAll("button")].filter((entry) =>
      (entry.textContent?.trim() ?? "").startsWith("Disconnect"),
    );
    expect(disconnects).toHaveLength(1);
  });
});
