// @vitest-environment happy-dom
import { act } from "react";
import { expect, it, vi, type MockInstance } from "vitest";
import {
  mockAgentWorkAgents,
  mockConnectedAgents,
  type MockHostClient,
} from "@opensteer/client/mock";
import type { WebSocketClient } from "@opensteer/client/host";
import type { AgentConnectionId } from "@opensteer/core";
import { client, goTo, history, mount } from "./workspace.interaction.test-support.js";
import {
  agentHoldsNotes,
  computerPlace,
  taskSessionOf,
  usingNotes,
} from "./agent-watch.test-support.js";

/*
 * Watch on a task or a connected agent using a Mac app: the person sees that app's live picture
 * where the launcher shows otherwise, view only, with Stop and their own view as the way to take
 * over. The preview Home's task "Build the new architecture" holds Notes on the Home's Mac.
 */

/** WebCodecs, as a browser that can show the picture has it; happy-dom has none. */
class FakeVideoDecoder extends EventTarget {
  static async isConfigSupported(config: VideoDecoderConfig) {
    return { supported: true, config };
  }
  state: CodecState = "unconfigured";
  decodeQueueSize = 0;
  configure() {
    this.state = "configured";
  }
  decode() {}
  reset() {
    this.state = "unconfigured";
  }
  close() {
    this.state = "closed";
  }
}
Object.assign(globalThis, {
  VideoDecoder: FakeVideoDecoder,
  EncodedVideoChunk: class {
    readonly timestamp: number;
    constructor(init: { timestamp: number }) {
      this.timestamp = init.timestamp;
    }
  },
});
const notes = { bundleId: "com.apple.Notes", displayName: "Notes", teamId: null };
const numbers = { bundleId: "com.apple.iWork.Numbers", displayName: "Numbers", teamId: null };

const sessionOf = taskSessionOf;

/** A connected agent holding the preview's Notes session, and at work in it now. */
function agentUsesNotes(source: MockHostClient, connectionId: AgentConnectionId) {
  const { machine } = agentHoldsNotes(source, connectionId);
  source.mockAgentLive(connectionId, {
    acting: true,
    place: computerPlace(machine.id, machine.name, notes),
  });
}

/** The display connections the page asked of the Home, with whether each is still open. */
async function opened(
  path: (source: MockHostClient) => string,
  options: Omit<NonNullable<Parameters<typeof mount>[1]>, "hostClient"> & {
    readonly prepare?: (source: MockHostClient) => void;
  } = {},
) {
  let connect!: MockInstance<MockHostClient["connectComputerDisplay"]>;
  const sockets: { source: unknown; socket: WebSocketClient; closed: boolean }[] = [];
  const { prepare, ...rest } = options;
  await mount((source) => {
    prepare?.(source);
    const original = source.connectComputerDisplay.bind(source);
    connect = vi.spyOn(source, "connectComputerDisplay").mockImplementation((displaySource) => {
      const socket = original(displaySource);
      const entry = { source: displaySource, socket, closed: false };
      socket.addEventListener("close", () => {
        entry.closed = true;
      });
      sockets.push(entry);
      return socket;
    });
    return path(source);
  }, rest);
  return { connect, sockets };
}

const middle = (threadId: string) => `/tasks/${threadId}?panel=browser`;
const pane = () => document.querySelector<HTMLElement>(".place--watch");
const launcher = () => document.querySelector<HTMLElement>(".place--launcher");
const button = (label: string, parent: ParentNode = document) =>
  [...parent.querySelectorAll("button")].find(
    (entry) => (entry.getAttribute("aria-label") ?? entry.textContent?.trim()) === label,
  );
/** A connected agent's view, whose dock offers Watch while it works somewhere. */
const agentView = (connectionId: string) => `/agents/${encodeURIComponent(connectionId)}`;
const dock = () => document.querySelector<HTMLElement>(".agent-view .composer-dock");
const chatgpt = mockAgentWorkAgents.quiet;
/** Watch from the agent's view, as the person does once it works somewhere. */
async function watchFromAgentView(connectionId: string, label: string) {
  await act(async () => goTo!(agentView(connectionId)));
  await vi.waitFor(() =>
    expect(button(`Follow ${label} across tabs and apps`, dock()!)).toBeDefined(),
  );
  await act(async () => button(`Follow ${label} across tabs and apps`, dock()!)!.click());
}
/** ChatGPT, a connected agent, at work in Notes on the Home's Mac. */
const agentAtNotes = {
  mock: mockConnectedAgents("seeded"),
  prepare(source: MockHostClient) {
    source.mockAgentWork({ livePanel: "three" });
    agentUsesNotes(source, chatgpt);
  },
};
const taskSessionAsks = (connect: MockInstance<MockHostClient["connectComputerDisplay"]>) =>
  connect.mock.calls.map(([source]) => source).filter((source) => source.kind === "task-session");

it("lands a connected agent's Watch on the live picture of the Mac app it is using", async () => {
  const { connect, sockets } = await opened(() => "/", agentAtNotes);
  const { session, machine } = (() => {
    for (const entry of client.getSnapshot().machines)
      for (const candidate of entry.computerUse?.sessions ?? [])
        if (candidate.owner.kind === "agent") return { machine: entry, session: candidate };
    throw new Error("The agent holds no Mac session");
  })();
  await watchFromAgentView(chatgpt, "ChatGPT");
  expect(history.at(-1)?.path).toBe(agentView(chatgpt));
  await vi.waitFor(() => expect(pane()).not.toBeNull());
  expect(launcher()).toBeNull();
  await vi.waitFor(() =>
    expect(pane()!.textContent).toContain(
      `“ChatGPT” is using Notes on ${machine.name}. You are watching it.`,
    ),
  );
  await vi.waitFor(() =>
    expect(taskSessionAsks(connect)).toContainEqual({
      kind: "task-session",
      sessionId: session.sessionId,
      appKey: "com.apple.notes",
    }),
  );
  expect(sockets.some(({ closed }) => !closed)).toBe(true);
  // View only, with the agent's Stop.
  expect(pane()!.querySelector(".computer-watch__stage")).not.toBeNull();
  expect(button("Stop this agent", pane()!)).toBeDefined();
});

it("lands an agent's Watch on the picture again after the person opened New tab", async () => {
  await opened(() => "/", agentAtNotes);
  const watchAgain = () => watchFromAgentView(chatgpt, "ChatGPT");
  await watchAgain();
  await vi.waitFor(() => expect(pane()).not.toBeNull());
  await act(async () =>
    document.querySelector<HTMLButtonElement>(".side-section--tabs .side-new__main")!.click(),
  );
  await vi.waitFor(() => expect(launcher()).not.toBeNull());
  // The same view, its start page open: the person's Watch click lands on the picture.
  await watchAgain();
  await vi.waitFor(() => expect(pane()).not.toBeNull());
  expect(launcher()).toBeNull();
  expect(history.at(-1)?.path).toBe(agentView(chatgpt));
});

it("stops a connected agent from its Watch pane with the agent's own Stop, not the Mac's", async () => {
  await opened(() => "/", agentAtNotes);
  const dispatch = vi.spyOn(client, "dispatch");
  await watchFromAgentView(chatgpt, "ChatGPT");
  await vi.waitFor(() => expect(pane()).not.toBeNull());
  dispatch.mockClear();
  // One Stop in the pane, and it is the agent's: every call refused until the person resumes it.
  expect(pane()!.querySelectorAll(".computer-watch__stop")).toHaveLength(1);
  await act(async () => button("Stop this agent", pane()!)!.click());
  await vi.waitFor(() =>
    expect(dispatch.mock.calls.map(([command]) => command)).toContainEqual(
      expect.objectContaining({ type: "agent.stop", connectionId: chatgpt }),
    ),
  );
  expect(dispatch.mock.calls.map(([command]) => command.type)).not.toContain(
    "computer.session.stop",
  );
});

it("stops a Run's task from its Watch pane as the Run's own Stop does, not only its Mac session", async () => {
  await opened(() => middle(usingNotes));
  const { session } = sessionOf(client, usingNotes)!;
  const stopRun = vi.spyOn(client, "stopRun");
  const dispatch = vi.spyOn(client, "dispatch");
  await vi.waitFor(() => expect(pane()).not.toBeNull());
  expect(pane()!.querySelectorAll(".computer-watch__stop")).toHaveLength(1);
  await act(async () => button("Stop this task", pane()!)!.click());
  await vi.waitFor(() => expect(stopRun).toHaveBeenCalledWith(usingNotes, session.runId));
  expect(dispatch.mock.calls.map(([command]) => command.type)).not.toContain(
    "computer.session.stop",
  );
});

it("offers the person's own view of the same app as the way to take over", async () => {
  await opened(() => middle(usingNotes));
  const open = vi.spyOn(client, "openTab");
  const { machine } = sessionOf(client, usingNotes)!;
  await vi.waitFor(() => expect(pane()).not.toBeNull());
  await act(async () => button("Use Notes yourself", pane()!)!.click());
  await vi.waitFor(() => expect(open).toHaveBeenCalledOnce());
  expect(open.mock.calls[0]![0]).toMatchObject({ kind: "window", computerId: machine.id });
  const tab = (await open.mock.results[0]!.value) as { tabId: string };
  await vi.waitFor(() => expect(history.at(-1)?.search).toContain(`tab=${tab.tabId}`));
});

it("shows the app it used last, and lets the person pick another it holds", async () => {
  const { connect } = await opened(() => middle(usingNotes), {
    prepare: (source) =>
      source.mockComputerUseSession({
        apps: [numbers, notes],
        actingAppKeys: ["com.apple.notes"],
      }),
  });
  const { session, machine } = sessionOf(client, usingNotes)!;
  await vi.waitFor(() => expect(pane()).not.toBeNull());
  expect(pane()!.textContent).toContain(`is using Notes on ${machine.name}.`);
  const apps = () => pane()!.querySelector<HTMLElement>('[aria-label="Apps it is using"]')!;
  expect(button("Notes", apps())!.getAttribute("aria-pressed")).toBe("true");
  await act(async () => button("Numbers", apps())!.click());
  expect(pane()!.textContent).toContain(`is using Numbers on ${machine.name}.`);
  expect(button("Numbers", apps())!.getAttribute("aria-pressed")).toBe("true");
  await vi.waitFor(() =>
    expect(taskSessionAsks(connect).at(-1)).toEqual({
      kind: "task-session",
      sessionId: session.sessionId,
      appKey: "com.apple.iwork.numbers",
    }),
  );
});

it("shows the launcher, and asks for no picture, on a task with no app in use for this person", async () => {
  // The Home shows a person their own computers' sessions alone: another person's task, or a
  // task using nothing, has none here, so the page never asks for its picture.
  const { connect } = await opened((source) => {
    const other = source
      .getSnapshot()
      .threads.map(({ id }) => id)
      .find((threadId) => sessionOf(source, threadId) === null);
    if (!other) throw new Error("Missing a task with no session");
    return middle(other);
  });
  await vi.waitFor(() => expect(launcher()).not.toBeNull());
  expect(pane()).toBeNull();
  expect(taskSessionAsks(connect)).toEqual([]);
});

it("keeps New tab a start page on a task whose agent is using an app", async () => {
  const { connect } = await opened(() => middle(usingNotes));
  await vi.waitFor(() => expect(pane()).not.toBeNull());
  const asked = taskSessionAsks(connect).length;
  await act(async () =>
    document.querySelector<HTMLButtonElement>(".side-section--tabs .side-new__main")!.click(),
  );
  await vi.waitFor(() => expect(launcher()).not.toBeNull());
  expect(pane()).toBeNull();
  expect(document.querySelector(".start-page__input")).not.toBeNull();
  expect(taskSessionAsks(connect)).toHaveLength(asked);
});

it("goes back to the launcher, with nothing left behind, when the session ends while watched", async () => {
  const { sockets } = await opened(() => middle(usingNotes));
  const { session } = sessionOf(client, usingNotes)!;
  await vi.waitFor(() => expect(sockets.length).toBeGreaterThan(0));
  // The agent lets go of the app (or the Mac's own Stop ends its session).
  await act(async () => {
    await client.dispatch({
      type: "computer.session.stop",
      sessionId: session.sessionId,
      idempotencyKey: "session-ends-while-watched",
    } as never);
  });
  await vi.waitFor(() => expect(sessionOf(client, usingNotes)).toBeNull());
  await vi.waitFor(() => expect(launcher()).not.toBeNull());
  expect(pane()).toBeNull();
  expect(document.querySelector('[role="alert"]')).toBeNull();
  await vi.waitFor(() => expect(sockets.every(({ closed }) => closed)).toBe(true));
});

it("ends the picture when the person leaves the task", async () => {
  const { sockets } = await opened(() => middle(usingNotes));
  await vi.waitFor(() => expect(sockets.length).toBeGreaterThan(0));
  // Settings opens over the task, which keeps its picture beneath; going Home leaves the task.
  await act(async () => goTo!("/settings/general"));
  expect(sockets.some(({ closed }) => !closed)).toBe(true);
  await act(async () => goTo!("/"));
  await vi.waitFor(() => expect(sockets.every(({ closed }) => closed)).toBe(true));
});
