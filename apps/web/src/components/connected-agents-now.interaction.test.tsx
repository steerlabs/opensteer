// @vitest-environment happy-dom
import { ClientOperationError } from "@opensteer/client/connections";
import {
  AgentOperationIdSchema,
  BrowserProfileIdSchema,
  DeviceIdSchema,
  createId,
} from "@opensteer/core";
import { placeList, readTaskActivity } from "@opensteer/client/host";
import {
  mockAgentWorkThreads,
  mockConnectedAgents,
  type MockAgentWorkLiveScene,
} from "@opensteer/client/mock";
import { act } from "react";
import { expect, it, vi } from "vitest";
import { testUnsentSessionStops } from "../../../../packages/client/src/test-support/session-stop-feedback.test-support.js";
import {
  client,
  goTo,
  history,
  mount,
  resize,
} from "./workspace/workspace.interaction.test-support.js";

const options = (livePanel?: MockAgentWorkLiveScene) => ({
  mock: mockConnectedAgents("seeded"),
  hostClient: (source: typeof client) => {
    if (livePanel) source.mockAgentWork({ livePanel });
    return source;
  },
});
const button = (label: string, parent: ParentNode = document) =>
  [...parent.querySelectorAll("button")].find(
    (entry) => (entry.getAttribute("aria-label") ?? entry.textContent?.trim()) === label,
  );
const section = () => document.querySelector<HTMLElement>("section.agents-section");
/** The section's accessible headline: what the person is told before any row. */
const headline = () => {
  const id = section()?.getAttribute("aria-describedby");
  return id ? document.getElementById(id)?.textContent : undefined;
};
const panel = () => document.querySelector<HTMLElement>('[role="dialog"].agents-now-panel');
const compactTrigger = () =>
  document.querySelector<HTMLButtonElement>(".agents-now--compact .agents-now__trigger");
async function openCompactPanel() {
  const opener = compactTrigger()!;
  vi.spyOn(opener, "getClientRects").mockReturnValue([new DOMRect()] as unknown as DOMRectList);
  await act(async () => opener.click());
  expect(panel()).not.toBeNull();
  return panel()!;
}
const stopCommands = (calls: readonly Parameters<typeof client.dispatch>[]) =>
  calls.map(([command]) => command).filter((command) => command.type === "agent.session.stop");

it("reserves no section, panel or pill and reads no activity while idle, even with the 728 px drawer closed", async () => {
  const activity = vi.fn();
  await mount("/", {
    ...options(),
    hostClient(source) {
      const read = source.rpc["threads.activity"];
      Object.defineProperty(source.rpc, "threads.activity", {
        value: (...args: Parameters<typeof read>) => {
          activity(...args);
          return read(...args);
        },
        configurable: true,
      });
      return source;
    },
  });
  expect(document.querySelector(".agents-now")).toBeNull();
  expect(panel()).toBeNull();
  await act(async () => button("Collapse sidebar")!.click());
  expect(document.querySelector(".agents-now")).toBeNull();
  await resize(728);
  expect(document.querySelector('button.drawer-btn[aria-controls="app-sidebar"]')).not.toBeNull();
  expect(document.querySelector("#app-sidebar")?.getAttribute("aria-hidden")).toBe("true");
  expect(document.querySelector(".agents-now")).toBeNull();
  expect(panel()).toBeNull();
  expect(activity).not.toHaveBeenCalled();
});

it("renders an inline Connected agents section above Tasks and stops the live hold", async () => {
  await mount("/", options("one"));
  await vi.waitFor(() => expect(headline()).toBe("ChatGPT is working in Shopping"));
  const inline = section()!;
  expect(inline.closest("#app-sidebar")).not.toBeNull();
  expect(inline.textContent).toContain("ChatGPT");
  expect(inline.textContent).toContain("Running a script on Shopping");
  expect(panel()).toBeNull();
  const threadId = mockAgentWorkThreads.shopping;
  const sessionId = client.getSnapshot().threads.find(({ id }) => id === threadId)!.agentSessionId;
  const dispatch = vi.spyOn(client, "dispatch");
  await act(async () => button("Stop ChatGPT", inline)!.click());
  expect(stopCommands(dispatch.mock.calls)).toEqual([
    {
      type: "agent.session.stop",
      threadId,
      agentSessionId: sessionId,
      idempotencyKey: expect.stringMatching(new RegExp(`^agent-session-stop:${sessionId}`)),
    },
  ]);
  await vi.waitFor(() => expect(section()).toBeNull());
});

testUnsentSessionStops(
  async (stop) => {
    await act(async () => stop.click());
  },
  {
    "web inline section": async () => {
      await mount("/", options("one"));
      const shown = section()!;
      return { client, shown, stop: button("Stop ChatGPT", shown) };
    },
    "web compact panel": async () => {
      await mount("/", options("one"));
      await act(async () => button("Collapse sidebar")!.click());
      const shown = await openCompactPanel();
      return { client, shown, stop: button("Stop ChatGPT", shown) };
    },
    "web task": async () => {
      await mount(`/tasks/${mockAgentWorkThreads.shopping}`, options("one"));
      const shown = document.querySelector<HTMLElement>(".session-bar")!;
      return { client, shown, stop: button("Stop “ChatGPT”", shown) };
    },
  },
);

it("lists each active agent inline and sends Stop all once per session", async () => {
  await mount("/", options("three"));
  expect(headline()).toBe("3 agents working");
  const inline = section()!;
  for (const name of ["ChatGPT", "Claude", "“\u2068Grok\u2069”"]) {
    expect(button(`Watch ${name}`, inline)).toBeDefined();
    expect(button(`Stop ${name}`, inline)).toBeDefined();
  }
  const dispatch = vi.spyOn(client, "dispatch");
  await act(async () => button("Stop all", inline)!.click());
  expect(
    stopCommands(dispatch.mock.calls)
      .map(({ threadId }) => threadId)
      .sort(),
  ).toEqual(
    [
      mockAgentWorkThreads.working,
      mockAgentWorkThreads.waiting,
      mockAgentWorkThreads.shopping,
    ].sort(),
  );
  await vi.waitFor(() => expect(section()).toBeNull());
});

it("keeps a server refusal and a lost Stop answer visible without retrying either", async () => {
  await mount("/", options("three"));
  const inline = section()!;
  const send = client.dispatch.bind(client);
  const dispatch = vi.spyOn(client, "dispatch").mockImplementation(async (command) => {
    if (command.type === "agent.session.stop") {
      if (command.threadId === mockAgentWorkThreads.working)
        throw new ClientOperationError("The Home refused Stop", "blocked", {
          code: "forbidden",
          kind: "rejection",
          provenance: "host",
        });
      if (command.threadId === mockAgentWorkThreads.waiting)
        throw new ClientOperationError("Lost the Stop answer", "transient", {
          kind: "transport",
          provenance: "transport",
          retryable: true,
        });
    }
    return send(command);
  });
  await act(async () => button("Stop all", inline)!.click());
  expect(inline.querySelector('[role="status"]')?.textContent).toBe(
    "Couldn’t confirm Stop for “Grok”, Claude.",
  );
  expect(inline.querySelectorAll("li.agents-row")).toHaveLength(2);
  expect(
    stopCommands(dispatch.mock.calls)
      .map(({ threadId }) => threadId)
      .sort(),
  ).toEqual(
    [
      mockAgentWorkThreads.working,
      mockAgentWorkThreads.waiting,
      mockAgentWorkThreads.shopping,
    ].sort(),
  );
});

it("names a connection only once when two of its sessions have unconfirmed Stops", async () => {
  await mount("/", {
    ...options("three"),
    hostClient: (source) => {
      source.mockAgentWork({ livePanel: "three" });
      const threads = source.getSnapshot().threads;
      const other = threads.find(({ id }) => id === mockAgentWorkThreads.waiting)!.externalWork!;
      const claude = threads.find(({ id }) => id === mockAgentWorkThreads.working)!.externalWork!;
      (other as { connection: typeof other.connection }).connection = claude.connection;
      return source;
    },
  });
  const inline = section()!;
  const send = client.dispatch.bind(client);
  vi.spyOn(client, "dispatch").mockImplementation((command) =>
    command.type === "agent.session.stop" && command.threadId !== mockAgentWorkThreads.shopping
      ? Promise.reject(new Error("Lost the Stop answer"))
      : send(command),
  );
  await act(async () => button("Stop all", inline)!.click());
  expect(inline.querySelectorAll("li.agents-row")).toHaveLength(2);
  expect(inline.querySelector('[role="status"]')?.textContent).toBe(
    "Couldn’t confirm Stop for Claude.",
  );
});

it("distinguishes matching rows for different connections by their catalog age", async () => {
  const seeded = mockConnectedAgents("seeded");
  const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000 - 120_000).toISOString();
  await mount("/", {
    mock: {
      ...seeded,
      connections: seeded.connections.map((row) =>
        row.label === "Claude"
          ? { ...row, createdAt: ago(1) }
          : row.label === "Grok"
            ? { ...row, createdAt: ago(2) }
            : row,
      ),
    },
    hostClient(source) {
      source.mockAgentWork({ livePanel: "three" });
      const { threads } = source.getSnapshot();
      const first = threads.find(({ id }) => id === mockAgentWorkThreads.working)!.externalWork!;
      const second = threads.find(({ id }) => id === mockAgentWorkThreads.waiting)!.externalWork!;
      (second as { connection: typeof second.connection }).connection = {
        ...first.connection,
        id: second.connection.id,
      };
      for (const id of [mockAgentWorkThreads.working, mockAgentWorkThreads.waiting])
        source.mockAgentLiveWork(id, { acting: true, operations: [], lastTarget: undefined });
      return source;
    },
  });
  const inline = section()!;
  await vi.waitFor(() => {
    expect(button("Stop Claude — Connected 1h ago", inline)).toBeDefined();
    expect(button("Watch Claude — Connected 2h ago", inline)).toBeDefined();
    expect(inline.textContent).toContain("Connected 1h ago");
    expect(inline.textContent).toContain("Connected 2h ago");
    expect(button("Stop ChatGPT", inline)).toBeDefined();
  });
});

it("says what runs now from the Home's live record, reading no task's history", async () => {
  await mount("/", options("one"));
  expect(headline()).toBe("ChatGPT is working in Shopping");
  const inline = section()!;
  const refresh = vi.fn(async () => {
    throw new Error("Now must not read a task's activity");
  });
  Object.defineProperty(client.rpc, "threads.activity", { value: refresh, configurable: true });
  expect(inline.textContent).toContain("Running a script on Shopping");
  expect(headline()).toBe("ChatGPT is working in Shopping");
  expect(refresh).not.toHaveBeenCalled();
});

it("shows witnessed MCP task steering and calm recent dwell without fake Stop buttons, and dismisses cleanly", async () => {
  await mount("/", options());
  expect(section()).toBeNull();
  const taskId = createId("thread");
  const agentId = "mcn_00000000-0000-4000-8000-000000000088";
  const nowIso = new Date().toISOString();
  await act(async () => {
    client.mockConnectedAgentActivity([
      {
        connectionId: agentId,
        agent: { id: agentId, label: "Local agent", clientName: "Local agent" },
        items: [
          {
            key: `task:${taskId}`,
            tool: "opensteer_task_send",
            summary: "Steered “Send 50 NYC LinkedIn invites”",
            liveSummary: "Steering “Send 50 NYC LinkedIn invites”",
            inFlight: true,
            lastActivityAt: nowIso,
            destination: { kind: "task", threadId: taskId },
          },
        ],
      },
    ]);
  });
  const inline = section()!;
  expect(inline.textContent).toContain("Local agent");
  expect(inline.textContent).toContain("Steering “Send 50 NYC LinkedIn invites”");
  expect(inline.textContent).toContain("1 live");
  expect(headline()).toContain("Steering “Send 50 NYC LinkedIn invites”");
  // Activity rows have no fake Stop button.
  expect(inline.querySelector(".agents-row__stop")).toBeNull();
  expect(button("Stop all", inline)).toBeUndefined();
  // Clicking the row opens the task directly.
  await act(async () =>
    inline.querySelector<HTMLButtonElement>(".agents-row--activity button")!.click(),
  );
  expect(history.at(-1)?.path).toBe(`/tasks/${taskId}`);

  // When the call settles to calm recent state, the row stays visible with past-tense copy and Dismiss.
  await act(async () => {
    client.mockConnectedAgentActivity([
      {
        connectionId: agentId,
        agent: { id: agentId, label: "Local agent", clientName: "Local agent" },
        items: [
          {
            key: `task:${taskId}`,
            tool: "opensteer_task_send",
            summary: "Steered “Send 50 NYC LinkedIn invites”",
            liveSummary: "Steering “Send 50 NYC LinkedIn invites”",
            inFlight: false,
            lastActivityAt: nowIso,
            destination: { kind: "task", threadId: taskId },
          },
        ],
      },
    ]);
  });
  expect(section()?.textContent).toContain("Steered “Send 50 NYC LinkedIn invites”");
  expect(section()?.textContent).toContain("Recent");
  // Returned: past tense at once, and nothing about it is live or active any more.
  expect(section()?.textContent).not.toContain("Steering");
  expect(section()?.textContent).not.toContain("live");
  expect(section()?.querySelector(".agents-row__dot--live")).toBeNull();
  expect(headline()).toContain("Steered “Send 50 NYC LinkedIn invites”");
  expect(headline()).not.toMatch(/active/u);
  await act(async () => button("Dismiss recent connected agents", section()!)!.click());
  expect(section()).toBeNull();
});

it("tells apart two connections of the same agent by when each connected", async () => {
  const seeded = mockConnectedAgents("seeded");
  const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000 - 120_000).toISOString();
  const [first, second] = seeded.connections;
  await mount("/", {
    mock: {
      ...seeded,
      connections: seeded.connections.map((row) =>
        row.id === first!.id
          ? { ...row, createdAt: ago(1) }
          : row.id === second!.id
            ? { ...row, createdAt: ago(2) }
            : row,
      ),
    },
    hostClient: (source) => source,
  });
  const at = new Date().toISOString();
  await act(async () =>
    client.mockConnectedAgentActivity(
      [first!, second!].map(({ id }) => ({
        connectionId: id,
        agent: { id, label: "Claude Code", clientName: "Claude Code" },
        items: [
          {
            key: "home:inspect",
            tool: "opensteer_state",
            summary: "Read settings",
            inFlight: false,
            lastActivityAt: at,
            destination: { kind: "agent" as const, connectionId: id },
          },
        ],
      })),
    ),
  );
  await vi.waitFor(() => {
    const heads = [...section()!.querySelectorAll(".agents-group__head")].map(
      (head) => head.textContent ?? "",
    );
    expect(heads).toHaveLength(2);
    expect(heads.some((text) => text.includes("Connected 1h ago"))).toBe(true);
    expect(heads.some((text) => text.includes("Connected 2h ago"))).toBe(true);
  });
});

it("collapses and expands inline in the sidebar", async () => {
  await mount("/", options("three"));
  const inline = section()!;
  expect(inline.querySelectorAll("li.agents-row")).toHaveLength(3);
  await act(async () =>
    inline.querySelector<HTMLButtonElement>(".agents-section__toggle")!.click(),
  );
  expect(inline.classList.contains("is-collapsed")).toBe(true);
  expect(inline.querySelectorAll("li.agents-row")).toHaveLength(0);
  await act(async () =>
    inline.querySelector<HTMLButtonElement>(".agents-section__collapsed")!.click(),
  );
  expect(inline.classList.contains("is-collapsed")).toBe(false);
  expect(inline.querySelectorAll("li.agents-row")).toHaveLength(3);
});

it("leaves the sidebar once the agent's work has ended with no recent activity, its session still open", async () => {
  await mount("/", options("one"));
  expect(headline()).toBe("ChatGPT is working in Shopping");
  const threadId = mockAgentWorkThreads.shopping;
  await act(async () => client.mockAgentLiveWork(threadId, { acting: false, operations: [] }));
  expect(section()).toBeNull();
  expect(document.querySelector(".agents-now")).toBeNull();
  expect(client.getSnapshot().threads.find(({ id }) => id === threadId)?.externalWork?.status).toBe(
    "active",
  );
  await act(async () => client.mockAgentLiveWork(threadId, { acting: true }));
  expect(headline()).toBe("ChatGPT is working in Shopping");
});

it("names one place and its device when two sessions use the same profile on that device", async () => {
  await mount("/", options("same-place"));
  expect(headline()).toBe("ChatGPT is working in Shopping");
  const { tabs, browserProfiles } = client.getSnapshot();
  const tab = tabs.get("mock-tab-1-0")!;
  const profile = browserProfiles.find(({ name }) => name === "Shopping")!;
  const [operation] = await readTaskActivity(client, mockAgentWorkThreads.working);
  const { id, name } = operation!.target.device!;
  await act(async () => {
    tabs.replaceRows(
      [...tabs.rows.values()].map((row) =>
        row === tab
          ? {
              ...tab,
              profile: { profileId: BrowserProfileIdSchema.parse(profile.id), name: profile.name },
              computer: { computerId: id, name },
            }
          : row,
      ),
      tabs.complete,
    );
    client.mockAgentWorksIn(mockAgentWorkThreads.shopping, tab.tabId);
  });
  expect(headline()).toBe("ChatGPT is working in Shopping");
  // Both sessions are listed, each once; the place and its device are named once in the panel.
  expect(section()!.querySelectorAll("li.agents-row")).toHaveLength(2);
  await act(async () => button("Collapse sidebar")!.click());
  expect(compactTrigger()?.getAttribute("aria-label")).toBe("ChatGPT is working in Shopping");
  const dialog = await openCompactPanel();
  expect(dialog.querySelector(".agents-now-panel__header")?.textContent).toContain(name);
  expect(dialog.querySelectorAll("li.agents-row")).toHaveLength(2);
});

it("follows a device place in Now before Watch or another activity read", async () => {
  await mount("/", options("one"));
  expect(headline()).toBe("ChatGPT is working in Shopping");
  const threadId = mockAgentWorkThreads.shopping;
  const refresh = vi.fn(async () => {
    throw new Error("Activity is still from the browser call");
  });
  Object.defineProperty(client.rpc, "threads.activity", { value: refresh, configurable: true });
  await act(async () => {
    client.mockComputerUseSessionTask(threadId, { actingAppKeys: [] });
    const machine = client
      .getSnapshot()
      .machines.find(({ computerUse }) =>
        computerUse?.sessions.some((session) => session.threadId === threadId),
      )!;
    const safari = {
      grant: {
        kind: "computer-app" as const,
        deviceId: machine.id,
        approvalId: "approval-safari",
        app: { kind: "mac-app" as const, bundleId: "com.apple.Safari", teamId: null },
      },
      name: "Safari",
      device: { id: DeviceIdSchema.parse(machine.id), name: machine.name },
    };
    client.mockAgentLiveWork(threadId, {
      operations: [
        {
          id: AgentOperationIdSchema.parse("aop_00000000-0000-4000-8000-0000000003a1"),
          tool: "computer_use",
          target: safari,
          since: new Date().toISOString(),
        },
      ],
    });
    client.mockAgentWorksIn(threadId, null, machine.id, safari);
  });
  expect(section()?.textContent).toContain("Safari");
  expect(headline()).toBe("ChatGPT is working in Safari");
  expect(refresh).not.toHaveBeenCalled();
});

it("removes a deleted profile from Now while keeping the running session and its Stop", async () => {
  await mount("/", options("one"));
  const shopping = client.getSnapshot().browserProfiles.find(({ name }) => name === "Shopping")!;
  expect(button("Watch ChatGPT", section()!)).toBeDefined();
  await act(async () => {
    await client.dispatch({
      type: "browser.profile.delete",
      profileId: shopping.id,
      idempotencyKey: "delete-now-profile",
    });
  });
  await vi.waitFor(() => expect(headline()).toBe("ChatGPT is working"));
  expect(button("Watch ChatGPT", section()!)).toBeUndefined();
  expect(section()?.textContent).not.toContain("Shopping");
  const stop = button("Stop ChatGPT", section()!);
  expect(stop).toBeDefined();
  await act(async () => stop!.click());
  await vi.waitFor(() => expect(section()).toBeNull());
});

it("quotes and isolates a self-declared product name on the group, its actions and Stop warning", async () => {
  await mount("/", {
    ...options("long-one"),
    hostClient: (source) => {
      source.mockAgentWork({ livePanel: "long-one" });
      const connection = source
        .getSnapshot()
        .threads.find(({ id }) => id === mockAgentWorkThreads.shopping)!.externalWork!.connection;
      (connection as { label: string }).label = "Opensteer";
      return source;
    },
  });
  const name = "“\u2068Opensteer\u2069”";
  expect(headline()).toContain(name);
  const inline = section()!;
  expect(inline.querySelector(".agents-group__name")?.textContent).toBe("“Opensteer”");
  expect(inline.querySelector(".agents-group__name bdi")?.textContent).toBe("Opensteer");
  expect(button(`Watch ${name}`, inline)).toBeDefined();
  const send = client.dispatch.bind(client);
  vi.spyOn(client, "dispatch").mockImplementation((command) =>
    command.type === "agent.session.stop"
      ? Promise.reject(new Error("Lost the Stop answer"))
      : send(command),
  );
  await act(async () => button(`Stop ${name}`, inline)!.click());
  const warning = inline.querySelector('[role="status"]');
  expect(warning?.textContent).toBe("Couldn’t confirm Stop for “Opensteer”.");
  expect(warning?.querySelector("bdi")?.textContent).toBe("Opensteer");
});

it("keeps Claude’s unconfirmed Stop across sidebar collapse while another session’s Stop is confirmed", async () => {
  await mount("/", options("three"));
  const send = client.dispatch.bind(client);
  const dispatch = vi
    .spyOn(client, "dispatch")
    .mockImplementation((command) =>
      command.type === "agent.session.stop" && command.threadId === mockAgentWorkThreads.working
        ? Promise.reject(new Error("Lost the Stop answer"))
        : send(command),
    );
  const inlineWarning = () => section()?.querySelector('[role="status"]')?.textContent;
  await act(async () => button("Stop Claude", section()!)!.click());
  expect(inlineWarning()).toBe("Couldn’t confirm Stop for Claude.");
  await act(async () => button("Stop ChatGPT", section()!)!.click());
  expect(inlineWarning()).toBe("Couldn’t confirm Stop for Claude.");
  await act(async () => button("Collapse sidebar")!.click());
  const dialog = await openCompactPanel();
  expect(dialog.querySelector('[role="status"]')?.textContent).toBe(
    "Couldn’t confirm Stop for Claude.",
  );
  dispatch.mockRestore();
  await act(async () => button("Stop Claude", dialog)!.click());
  expect(dialog.querySelector('[role="status"]')).toBeNull();
});

it("quotes and isolates a self-declared name on Review", async () => {
  await mount("/", {
    ...options("needs-you"),
    hostClient: (source) => {
      source.mockAgentWork({ livePanel: "needs-you" });
      const threads = source.getSnapshot().threads;
      const waiting = threads.find(({ id }) => id === mockAgentWorkThreads.waiting)!.externalWork!;
      const grok = threads.find(({ id }) => id === mockAgentWorkThreads.working)!.externalWork!;
      (waiting as { connection: typeof waiting.connection }).connection = {
        ...grok.connection,
        label: "Opensteer",
      };
      return source;
    },
  });
  expect(button("Review “\u2068Opensteer\u2069”", section()!)).toBeDefined();
});

it("dispatches only one Stop while two presses overlap", async () => {
  await mount("/", options("one"));
  const send = client.dispatch.bind(client);
  const released = Promise.withResolvers<void>();
  const dispatch = vi.spyOn(client, "dispatch").mockImplementation(async (command) => {
    if (command.type === "agent.session.stop") await released.promise;
    return send(command);
  });
  const stop = button("Stop ChatGPT", section()!)!;
  await act(async () => {
    stop.click();
    stop.click();
  });
  const sentWhilePending = stopCommands(dispatch.mock.calls);
  await act(async () => released.resolve());
  expect(sentWhilePending).toHaveLength(1);
});

it("opens the existing task activity when the person watches an agent", async () => {
  await mount("/", options("three"));
  await act(async () => button("Watch ChatGPT", section()!)!.click());
  expect(history.at(-1)?.path).toBe(`/tasks/${mockAgentWorkThreads.shopping}`);
  await vi.waitFor(() =>
    expect(document.querySelector(".session-activity")?.textContent).toContain(
      "Run a script on Shopping",
    ),
  );
});

it("shows Review for the waiting agent and opens that Request", async () => {
  await mount("/", options("needs-you"));
  expect(headline()).toBe("Claude needs you · 2 working");
  const inline = section()!;
  expect(button("Watch Claude", inline)).toBeUndefined();
  expect(inline.textContent).toContain("Run a script in Travel?");
  await act(async () => button("Review Claude", inline)!.click());
  await vi.waitFor(() =>
    expect(document.querySelector(".operation-request")?.textContent).toContain(
      "Run a script in Travel?",
    ),
  );
});

it("returns focus from the compact panel to the trigger on Escape", async () => {
  await mount("/", options("three"));
  await act(async () => button("Collapse sidebar")!.click());
  const dialog = await openCompactPanel();
  expect(dialog.contains(document.activeElement)).toBe(true);
  await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));
  expect(panel()).toBeNull();
  expect(document.activeElement).toBe(compactTrigger());
});

it("puts a single compact control in the header while the sidebar is closed", async () => {
  await mount("/", options("three"));
  const compact = () => document.querySelector(".agents-now--compact");
  expect(compact()).toBeNull();
  await act(async () => button("Collapse sidebar")!.click());
  expect(compact()?.parentElement?.closest("header")).not.toBeNull();
  expect(document.querySelectorAll(".agents-now")).toHaveLength(1);
  await openCompactPanel();
  await act(async () =>
    document.querySelector<HTMLButtonElement>("button.sidebar__restore")!.click(),
  );
  expect(compact()).toBeNull();
  expect(panel()).toBeNull();
  await resize(728);
  expect(compact()).not.toBeNull();
  const drawerButton = document.querySelector<HTMLButtonElement>(
    'button[aria-controls="app-sidebar"].drawer-btn',
  )!;
  await act(async () => drawerButton.click());
  await vi.waitFor(() => expect(compact()).toBeNull());
  expect(section()?.closest("#app-sidebar")).not.toBeNull();
});

it("mounts the active-agent pill only in the selected plugin tab’s header", async () => {
  await mount("/", options("three"));
  const tabs = placeList(client.getSnapshot()).filter(({ kind }) => kind === "plugin");
  expect(tabs).toHaveLength(2);
  await act(async () => button("Collapse sidebar")!.click());
  for (const { key } of tabs)
    await act(async () => goTo!(`/?panel=browser&tab=${encodeURIComponent(key)}`));
  expect(document.querySelectorAll(".place--opensteer-app")).toHaveLength(2);
  expect(document.querySelectorAll(".agents-now--compact")).toHaveLength(1);
  expect(
    document.querySelector(".place--opensteer-app:not([hidden]) header .agents-now--compact"),
  ).not.toBeNull();
  expect(document.querySelector(".place--opensteer-app[hidden] header")).toBeNull();
});
