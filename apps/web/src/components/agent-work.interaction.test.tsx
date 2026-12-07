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
const button = (name: string | RegExp, parent: ParentNode = document) =>
  [...parent.querySelectorAll("button")].find((entry) =>
    typeof name === "string"
      ? entry.textContent?.trim() === name
      : name.test(entry.textContent ?? ""),
  );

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
    expect(document.querySelector(".session-activity")).not.toBeNull();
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
      expect(stop?.textContent).toContain("Stop “Claude”");
      expect(
        document.querySelector(
          ".thread .composer-dock [contenteditable], .thread .composer-dock textarea",
        ),
      ).toBeNull();
      expect(
        document.querySelector('section.agents-section button[aria-label="Stop Claude"]'),
      ).not.toBeNull();
      const dispatch = vi.spyOn(real!, "dispatch");
      await act(async () => stop!.click());
      expect(dispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "agent.session.stop",
          threadId: id,
          agentSessionId: sessionId,
        }),
      );
      await vi.waitFor(() =>
        expect(document.querySelector(".session-bar")?.textContent).toContain("Stopped by you"),
      );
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
    // its status and times stay. The person watching must see the ending, never "Running…".
    await mount(task(mockAgentWorkThreads.working), options);
    const outcomes = () =>
      [...document.querySelectorAll(".session-op__outcome")].map((chip) => chip.textContent);
    await vi.waitFor(() => expect(outcomes()).toContain("Running…"));
    const failedBefore = outcomes().filter((label) => label === "Failed").length;
    const running = client
      .agentActivity({ threadId: mockAgentWorkThreads.working })
      .operations.find(({ outcome, state }) => outcome === null && state === "handed-off")!;
    await act(async () => client.settleAgentOperation(running.id, "failed"));
    await vi.waitFor(() => expect(outcomes()).not.toContain("Running…"));
    expect(outcomes().filter((label) => label === "Failed")).toHaveLength(failedBefore + 1);
  });

  it("shows a Mac app by the name the person approved where they watch, the trusted name elsewhere", async () => {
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
    // The task's activity, where the person watches the operation.
    const rows = () =>
      [...document.querySelectorAll(".session-op__action")].map((row) => row.textContent ?? "");
    await vi.waitFor(() => expect(rows()).toContain("Use Safari on Managed’s Virtual Machine"));
    expect(rows().join("\n")).not.toContain("com.apple.Safari");
    // Inline Connected agents section, where the person sees what each agent is working in.
    const inline = () => document.querySelector("section.agents-section")?.textContent ?? "";
    await vi.waitFor(() => expect(inline()).toContain("Safari · Managed’s Virtual Machine"));
    expect(inline()).not.toContain("com.apple.Safari");
  });

  it("says the agent is idle, keeping Stop, once the Home says nothing of its open session runs", async () => {
    await mount(task(mockAgentWorkThreads.working), options);
    await vi.waitFor(() =>
      expect(document.querySelector(".session-bar")?.textContent).toContain("“Claude” is working"),
    );
    // The agent finished; its session stays open for its next call.
    await act(async () =>
      client.mockAgentLiveWork(mockAgentWorkThreads.working, { acting: false, operations: [] }),
    );
    const bar = document.querySelector(".session-bar")!;
    expect(bar.textContent).toContain("“Claude” is idle");
    expect(bar.textContent).not.toContain("is working");
    expect(button("Stop “Claude”")).toBeDefined();
    // Its next call is work at once.
    await act(async () => client.mockAgentLiveWork(mockAgentWorkThreads.working, { acting: true }));
    expect(document.querySelector(".session-bar")?.textContent).toContain("“Claude” is working");
  });

  it("shows its activity, has no composer, and Stop ends that agent's session", async () => {
    await mount(task(mockAgentWorkThreads.working), options);
    await vi.waitFor(() => expect(document.querySelector(".session-bar")).not.toBeNull());
    const bar = document.querySelector(".session-bar")!;
    expect(bar.textContent).toContain("“Claude” is working");
    expect(bar.textContent).toContain(
      "“Claude” works this task itself. You can’t write to it here.",
    );
    expect(
      document.querySelector(
        ".thread .composer-dock [contenteditable], .thread .composer-dock textarea",
      ),
    ).toBeNull();
    const activity = document.querySelector(".session-activity")!;
    expect(activity.textContent).toContain("Connected agent · https://claude.ai");
    expect(activity.textContent).toContain("Listed tabs in Travel on Studio Mac");
    expect(activity.textContent).toContain("Reading only");
    expect(activity.textContent).toContain("Allowed by you");
    expect(activity.textContent).toContain("Uncertain");
    expect(activity.textContent).toContain("can’t say whether this happened");
    const dispatch = vi.spyOn(client, "dispatch");
    await act(async () => button("Stop “Claude”")!.click());
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "agent.session.stop",
        threadId: mockAgentWorkThreads.working,
      }),
    );
    await vi.waitFor(() =>
      expect(document.querySelector(".session-bar")?.textContent).toContain("Stopped by you"),
    );
    expect(button("Stop “Claude”")).toBeUndefined();
  });

  it("stays stopped, and says when its agent was disconnected", async () => {
    await mount(task(mockAgentWorkThreads.stopped), options);
    await vi.waitFor(() =>
      expect(document.querySelector(".session-bar")?.textContent).toContain("Stopped by you"),
    );
    expect(document.querySelector(".session-activity")?.textContent).toContain(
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
      expect(document.querySelector(".session-bar")?.textContent).toContain(
        "Ended: “Shop helper” was disconnected",
      ),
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
    await vi.waitFor(() => expect(document.querySelector(".session-activity")).not.toBeNull());
    expect(
      document.querySelector(".side-section--tasks .is-open, .side-section--tasks .is-filled"),
    ).toBeNull();
    expect(document.querySelector(".agents-now")).not.toBeNull();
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

  it("says who uses it and for which task, with Stop; and both of you on a tab you share", async () => {
    await mount("/", options);
    await act(async () => goTo!(`/${tabSearch(tabOf(mockAgentWorkThreads.working))}`));
    await vi.waitFor(() =>
      expect(document.querySelector(".tab-agent-status")?.textContent).toContain(
        "“Claude” is using this page for “Find flights to Lisbon”",
      ),
    );
    expect(document.querySelector(".tab-agent-status button")?.textContent).toContain("Stop");
    await act(async () => goTo!(`/${tabSearch(tabOf(mockAgentWorkThreads.waiting))}`));
    await vi.waitFor(() =>
      expect(document.querySelector(".tab-agent-status")?.textContent).toContain(
        "You and “Grok” are using this page, for “Buy the phone case”",
      ),
    );
    // Grok waits on the person's Allow once: Answer back to the Request, and Stop beside it.
    expect(button("Answer")?.getAttribute("aria-label")).toBe(
      "“\u2068Grok\u2069” needs you. Answer",
    );
    const dispatch = vi.spyOn(client, "dispatch");
    await act(async () => button("Stop")!.click());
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
    await vi.waitFor(() =>
      expect(document.querySelector(".tab-agent-status")?.textContent).toContain(
        "“Claude” is using this page for “Find flights to Lisbon”",
      ),
    );
    expect(button("Answer")?.getAttribute("aria-label")).toBe(
      "“\u2068Claude\u2069” needs you. Answer",
    );
    // Stop stays beside Answer while the question waits.
    expect(document.querySelector(".tab-agent-status")?.textContent).toContain("Stop");
    await act(async () => button("Answer")!.click());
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

  it("keeps a verified agent's Request in the badge and opens it by name from Needs you", async () => {
    await mount("/", { mock: mockConnectedAgents("seeded") });
    const badge = () => document.querySelector<HTMLButtonElement>('[title="Open Needs you"]')!;
    const originalCount = client.getSnapshot().needsYou!.count;
    await act(async () => client.mockAgentWork({ livePanel: "needs-you" }));
    const id = mockAgentWorkThreads.waiting;
    expect(document.querySelector(`.side-section--tasks [data-thread-id="${id}"]`)).toBeNull();
    expect(badge().getAttribute("aria-label")).toBe(
      `${originalCount + 1} need you. Open Needs you`,
    );
    await act(async () => badge().click());
    const review = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Claude · Run a script in Travel?"]',
    );
    expect(review?.querySelector(".agent-mark")).toBeTruthy();
    await act(async () => review!.click());
    expect(history.at(-1)?.path).toBe(task(id));
    await vi.waitFor(() =>
      expect(
        document.querySelector(
          `.operation-request[data-request-id="${mockAgentOperationRequestId}"]`,
        ),
      ).not.toBeNull(),
    );
  });

  it("also names an ordinary question asked by the connected agent itself", async () => {
    await mount("/", {
      mock: mockConnectedAgents("seeded"),
      hostClient: (source) => {
        source.mockAgentWork({ question: true });
        return source;
      },
    });
    await act(async () =>
      document.querySelector<HTMLButtonElement>('[title="Open Needs you"]')!.click(),
    );
    expect(
      document.querySelector(
        'button[aria-label="Claude · Sign in to TAP Air Portugal in the Travel tab, then tap Done."]',
      ),
    ).not.toBeNull();
  });

  it("quotes and isolates an unverified agent named Opensteer on the approval card and Needs you row", async () => {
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
    await act(async () =>
      (document.querySelector('[title="Open Needs you"]') as HTMLButtonElement).click(),
    );
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain("“Opensteer”: Run a script in Shopping?"),
    );
    const needsYouRow = [...document.querySelectorAll(".side-task--needs-you")].find((entry) =>
      entry.textContent?.includes("“Opensteer”: Run a script"),
    )!;
    expect(needsYouRow.querySelector("bdi.outside-name")?.textContent).toBe("Opensteer");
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
