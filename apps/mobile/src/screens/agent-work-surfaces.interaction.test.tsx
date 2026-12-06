// @vitest-environment happy-dom
import { sessionActingIn } from "@opensteer/client/host";
import { sessionRowOf } from "../thread/agent-session-model.js";
import { HostTransportError } from "@opensteer/client/connections";
import { MockHostClient, mockAgentWorkThreads, mockConnectedAgents } from "@opensteer/client/mock";
import { taskList, type TaskRow } from "@opensteer/client/host";
import { TabIdSchema } from "@opensteer/core";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  client: null as unknown,
  dispatch: vi.fn(),
  navigate: vi.fn(),
}));

vi.mock("react-native", () => ({
  AccessibilityInfo: { announceForAccessibility: vi.fn(async () => undefined) },
  ActivityIndicator: () => <span>Spinner</span>,
  Alert: { alert: vi.fn() },
  AppState: { addEventListener: () => ({ remove: () => undefined }), currentState: "active" },
  Platform: { OS: "ios", Version: "26", select: (options: { ios?: unknown }) => options.ios },
  PixelRatio: { get: () => 2, getFontScale: () => 1, roundToNearestPixel: (n: number) => n },
  Pressable: (props: {
    accessibilityLabel?: string;
    children?: ReactNode | ((state: { pressed: boolean }) => ReactNode);
    onPress?: () => void;
  }) => (
    <button aria-label={props.accessibilityLabel} onClick={props.onPress}>
      {typeof props.children === "function" ? props.children({ pressed: false }) : props.children}
    </button>
  ),
  ScrollView: (props: { children?: ReactNode }) => <div>{props.children}</div>,
  StyleSheet: { create: (styles: object) => styles, hairlineWidth: 1, flatten: (s: unknown) => s },
  View: (props: { children?: ReactNode }) => <div>{props.children}</div>,
  useWindowDimensions: () => ({ fontScale: 1, height: 800, width: 390 }),
}));
vi.mock("react-native-reanimated", () => ({
  default: { View: (props: { children?: ReactNode }) => <div>{props.children}</div> },
  LayoutAnimationConfig: (props: { children?: ReactNode }) => props.children,
  useReducedMotion: () => true,
}));
vi.mock("expo-haptics", () => ({
  ImpactFeedbackStyle: { Heavy: "heavy" },
  NotificationFeedbackType: { Error: "error", Success: "success", Warning: "warning" },
  impactAsync: vi.fn(async () => undefined),
  notificationAsync: vi.fn(async () => undefined),
}));
vi.mock("@expo/ui/community/menu", () => ({
  MenuView: (props: { children?: ReactNode }) => props.children,
}));
vi.mock("@react-navigation/native", () => ({
  StackActions: {
    push: (name: string, params?: object) => ({ payload: { name, params }, type: "PUSH" }),
  },
  useNavigation: () => ({ dispatch: state.dispatch, navigate: state.navigate }),
}));
vi.mock("./deployment-gate.js", () => ({
  DeploymentGate: () => null,
  useAttachedHost: () => state.client,
}));
vi.mock("../ui/mobile-client-context.js", async (load) => ({
  ...(await load<typeof import("../ui/mobile-client-context.js")>()),
  useSelectedHostClient: () => state.client,
}));
vi.mock("../ui/connection-live.js", () => ({ useShowsLive: () => true }));
vi.mock(
  "../ui/action-line.js",
  async () => (await import("../../test-support/action-line-mocks.js")).actionLine,
);
vi.mock(
  "../ui/placeholder.js",
  async () => (await import("../../test-support/action-line-mocks.js")).placeholder,
);
vi.mock("../ui/primitives.js", () => ({
  AppText: (props: { children?: ReactNode }) => <span>{props.children}</span>,
  StatusDot: () => null,
  SectionLabel: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
}));
vi.mock("../ui/screen.js", () => ({
  Screen: (props: { children?: ReactNode }) => <main>{props.children}</main>,
  useListContentInsets: () => ({}),
}));
vi.mock("../ui/symbol.js", () => ({ Symbol: () => null }));
vi.mock("../ui/task-mark.js", () => ({ TaskMark: () => <i data-mark="task" /> }));
vi.mock("./external-agent-mark.js", () => ({
  ExternalAgentMark: (props: { providerId: string | null; initial?: string }) => (
    <i data-mark={props.providerId ?? props.initial} />
  ),
}));
vi.mock("../ui/composer-action.js", () => ({
  ComposerAction: (props: { label: string; onPress: () => void }) => (
    <button aria-label={props.label} onClick={props.onPress}>
      {props.label}
    </button>
  ),
}));
vi.mock("../thread/answer-pill.js", () => ({
  AnswerPill: (props: { accessibilityHint?: string; label: string; onPress: () => void }) => (
    <button aria-label={props.label} data-hint={props.accessibilityHint} onClick={props.onPress}>
      {props.label}
    </button>
  ),
}));
vi.mock("../browser/agent-marks.js", () => ({ AgentMarks: () => null }));
vi.mock("../thread/task-status.js", () => ({ taskHeading: () => null }));

const { ConnectedAgentsSection } = await import("../sidebar/connected-agents-section.js");
const { NeedsYouScreen } = await import("./needs-you.js");
const { PlaceAgentRow } = await import("../browser/place-agent-row.js");
const { TaskRowView } = await import("../threads/task-row.js");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
let host: MockHostClient | undefined;
afterEach(() => {
  act(() => root?.unmount());
  host?.dispose();
  document.body.replaceChildren();
});

function seeded(options: Parameters<MockHostClient["mockAgentWork"]>[0] = {}) {
  host = new MockHostClient({
    latencyMs: 0,
    connections: mockConnectedAgents("seeded").connections,
  });
  host.mockAgentWork(options);
  state.client = host;
  return host;
}
const idOf = (client: MockHostClient, title: string) =>
  client.getSnapshot().threads.find((thread) => thread.title === title)!.id;
async function render(element: ReactNode) {
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root!.render(element));
  return container;
}

describe("Needs you on the phone", () => {
  it("names a direct operation by its agent and the Home's question, with the agent's mark", async () => {
    const client = seeded();
    await client.loadEarlierNeedsYou();
    const page = await render(
      <NeedsYouScreen
        {...({ route: { params: { deploymentId: "dep" } } } as Parameters<
          typeof NeedsYouScreen
        >[0])}
      />,
    );
    await vi.waitFor(() =>
      expect(page.textContent).toContain("“\u2068Grok\u2069”: Run a script in Shopping?"),
    );
    expect(page.querySelector('[data-mark="G"]')).not.toBeNull();
    const threadId = mockAgentWorkThreads.waiting;
    const sessionId = client.getSnapshot().threads.find(({ id }) => id === threadId)!.externalWork!
      .sessionId;
    const request = client
      .getSnapshot()
      .waitingRequests.find(
        ({ request }) => request.originatingAgentSessionId === sessionId,
      )!.request;
    const open = [...page.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("Run a script in Shopping?"),
    )!;
    await act(async () => open.click());
    // A row of the list pushes its task, so Back returns to the list.
    expect(state.dispatch).toHaveBeenCalledWith({
      payload: {
        name: "Thread",
        params: { deploymentId: "dep", requestId: request.id, threadId },
      },
      type: "PUSH",
    });
    const dispatch = vi.spyOn(client, "dispatch");
    await act(async () =>
      page
        .querySelector<HTMLButtonElement>('button[aria-label="Stop “\u2068Grok\u2069”"]')!
        .click(),
    );
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "agent.session.stop",
        threadId,
        agentSessionId: sessionId,
      }),
    );
    // Every other Request keeps its own title.
    expect(page.textContent).toContain("Book a table for Friday");
  });

  it("shows a connected agent's question with its mark and session Stop", async () => {
    const client = seeded({ question: true });
    await client.loadEarlierNeedsYou();
    const page = await render(
      <NeedsYouScreen
        {...({ route: { params: { deploymentId: "dep" } } } as Parameters<
          typeof NeedsYouScreen
        >[0])}
      />,
    );
    const question = [...page.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("Claude · Sign in to TAP Air Portugal in the Travel tab"),
    );
    expect(question).toBeDefined();
    expect(question?.querySelector("[data-mark]")).not.toBeNull();
    expect(page.querySelector('button[aria-label="Stop Claude"]')).not.toBeNull();
    await act(async () => question!.click());
    expect(state.dispatch).toHaveBeenLastCalledWith({
      payload: {
        name: "Thread",
        params: {
          deploymentId: "dep",
          requestId: client
            .getSnapshot()
            .waitingRequests.find(
              ({ request }) => request.originatingThreadId === mockAgentWorkThreads.working,
            )!.request.id,
          threadId: mockAgentWorkThreads.working,
        },
      },
      type: "PUSH",
    });
  });

  it("quotes and bidi-isolates an RTL + digit agent name in Needs you", async () => {
    const rtlAgent = "\u0639\u0645\u064A\u0644 2";
    const client = seeded({ question: true });
    for (const thread of client.getSnapshot().threads) {
      if (thread.externalWork?.connection) {
        (thread.externalWork.connection as { label: string; clientName: string }).label = rtlAgent;
        (thread.externalWork.connection as { label: string; clientName: string }).clientName =
          rtlAgent;
      }
    }
    await client.loadEarlierNeedsYou();
    const page = await render(
      <NeedsYouScreen
        {...({ route: { params: { deploymentId: "dep" } } } as Parameters<
          typeof NeedsYouScreen
        >[0])}
      />,
    );
    await vi.waitFor(() =>
      expect(page.textContent).toContain(`“\u2068${rtlAgent}\u2069”: Run a script in Shopping?`),
    );
  });
});

it("shows direct work above Tasks while active, and takes Stop off the drawer when it ends", async () => {
  const client = seeded({ livePanel: "one" });
  const threadId = mockAgentWorkThreads.shopping;
  const sessionId = client.getSnapshot().activeTasks.find(({ thread }) => thread.id === threadId)!
    .thread.externalWork!.sessionId;
  const open = vi.fn();
  const page = await render(<ConnectedAgentsSection host={client} onOpen={open} />);
  expect(page.textContent).toContain("Connected agents");
  expect(page.textContent).toContain("Working");
  await vi.waitFor(() =>
    expect(page.textContent).toContain("Running a script on \u2068Shopping\u2069"),
  );
  await act(async () =>
    [...page.querySelectorAll("button")]
      .find((button) => button.textContent?.includes("ChatGPT"))!
      .click(),
  );
  expect(open).toHaveBeenCalledWith(threadId, undefined);
  const dispatch = vi.spyOn(client, "dispatch");
  await act(async () =>
    page.querySelector<HTMLButtonElement>('button[aria-label="Stop ChatGPT"]')!.click(),
  );
  expect(dispatch).toHaveBeenCalledWith(
    expect.objectContaining({
      type: "agent.session.stop",
      threadId,
      agentSessionId: sessionId,
    }),
  );
  expect(page.textContent).toBe("");
});

it("opens the waiting Request from the drawer", async () => {
  const client = seeded({ livePanel: "needs-you" });
  const onOpen = vi.fn();
  const page = await render(<ConnectedAgentsSection host={client} onOpen={onOpen} />);
  const request = client
    .getSnapshot()
    .waitingRequests.find(
      ({ request }) => request.originatingThreadId === mockAgentWorkThreads.waiting,
    )!.request;
  const review = page.querySelector<HTMLButtonElement>('button[aria-label="Review Claude"]')!;
  expect(review.textContent).toContain("Run a script in Travel?");
  await act(async () => review.click());
  expect(onOpen).toHaveBeenCalledWith(mockAgentWorkThreads.waiting, request.id);
});

it("distinguishes matching drawer rows and their controls by when each agent connected", async () => {
  const seed = mockConnectedAgents("seeded");
  const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000 - 120_000).toISOString();
  const client = (host = new MockHostClient({
    ...seed,
    latencyMs: 0,
    connections: seed.connections.map((connection) =>
      connection.label === "Claude"
        ? { ...connection, createdAt: ago(1) }
        : connection.label === "Grok"
          ? { ...connection, createdAt: ago(2) }
          : connection,
    ),
  }));
  client.mockAgentWork({ livePanel: "three" });
  const { threads } = client.getSnapshot();
  const first = threads.find(({ id }) => id === mockAgentWorkThreads.working)!.externalWork!;
  const second = threads.find(({ id }) => id === mockAgentWorkThreads.waiting)!.externalWork!;
  (second as { connection: typeof second.connection }).connection = {
    ...first.connection,
    id: second.connection.id,
  };
  // Both at work with nothing named yet: two rows that read the same.
  for (const id of [mockAgentWorkThreads.working, mockAgentWorkThreads.waiting])
    client.mockAgentLiveWork(id, { acting: true, operations: [], lastTarget: undefined });
  const page = await render(<ConnectedAgentsSection host={client} onOpen={vi.fn()} />);
  await vi.waitFor(() => {
    expect(
      page.querySelector('button[aria-label="Watch Claude — Connected 2h ago"]'),
    ).not.toBeNull();
    expect(
      page.querySelector('button[aria-label="Stop Claude — Connected 1h ago"]'),
    ).not.toBeNull();
    expect(page.textContent).toContain("Connected 1h ago");
    expect(page.textContent).toContain("Connected 2h ago");
    expect(page.querySelector('button[aria-label="Stop ChatGPT"]')).not.toBeNull();
  });
});

it("keeps an unconfirmed Stop across observers until a Stop is confirmed", async () => {
  const client = seeded({ livePanel: "one" });
  const onOpen = vi.fn();
  const dispatch = vi
    .spyOn(client, "dispatch")
    .mockResolvedValueOnce({
      type: "agent.session.stop",
      ended: false,
    })
    .mockRejectedValueOnce(new HostTransportError("unreachable"));
  const drawer = <ConnectedAgentsSection host={client} onOpen={onOpen} />;
  const page = await render(
    <>
      <div key="first">{drawer}</div>
      <div key="second">{drawer}</div>
    </>,
  );
  const stop = () => page.querySelector<HTMLButtonElement>('button[aria-label="Stop ChatGPT"]')!;
  await act(async () => {
    stop().click();
    stop().click();
  });
  expect(dispatch).toHaveBeenCalledOnce();
  expect(page.querySelectorAll("[data-role=action-line]")).toHaveLength(2);
  expect(page.textContent).toContain("Couldn't confirm it was stopped.");
  await act(async () => root!.render(<div key="second">{drawer}</div>));
  expect(page.textContent).toContain("Couldn't confirm it was stopped.");
  await act(async () => root!.render(null));
  await act(async () => root!.render(drawer));
  expect(page.textContent).toContain("Couldn't confirm it was stopped.");
  const check = () => page.querySelector<HTMLButtonElement>('button[aria-label="Check"]')!;
  await act(async () => check().click());
  expect(dispatch).toHaveBeenCalledOnce();
  await act(async () => stop().click());
  expect(page.textContent).toContain("Couldn't confirm it was stopped.");
  await act(async () => check().click());
  expect(dispatch).toHaveBeenCalledTimes(2);
  await act(async () => stop().click());
  expect(dispatch).toHaveBeenCalledTimes(3);
  expect(page.textContent).toBe("");
});

/*
 * Who is in a tab, as its sheet lists them. What can go wrong: a connected agent's Stop
 * reaches a Run it does not have, or your own agent's Stop ends a connected agent's session;
 * a question takes Stop away; the row does not say which agent works the task.
 */
describe("a tab's agents, in its sheet on the phone", () => {
  const opened = vi.fn();
  const tabId = TabIdSchema.parse("mock-tab-1-0");
  const holder = (
    threadId: string,
    title: string,
    standing: "acting" | "holding" | "needs-you",
    connectedAgentName?: string,
  ) => ({
    threadId,
    acting: standing === "acting",
    title,
    mark: null,
    lastActiveAt: "2026-11-20T12:00:00.000Z",
    standing,
    ...(connectedAgentName === undefined ? {} : { connectedAgentName }),
  });
  const buttonNamed = (page: HTMLElement, label: string) =>
    [...page.querySelectorAll("button")].find(
      (button) => button.getAttribute("aria-label") === label || button.textContent === label,
    );

  it("names the connected agent working the task, and its Stop ends that session", async () => {
    const client = seeded();
    const threadId = idOf(client, "Find flights to Lisbon");
    const stopRun = vi.spyOn(client, "stopRun").mockResolvedValue(undefined);
    const dispatch = vi.spyOn(client, "dispatch");
    const page = await render(
      <PlaceAgentRow
        agent={holder(threadId, "Find flights to Lisbon", "acting", "Claude")}
        hostClient={client}
        onOpen={opened}
        tabId={tabId}
      />,
    );
    expect(page.textContent).toContain("Claude · Working here");
    await act(async () => buttonNamed(page, "Stop “\u2068Claude\u2069”")!.click());
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ type: "agent.session.stop", threadId }),
    );
    expect(stopRun).not.toHaveBeenCalled();
    // The row itself opens the task.
    await act(async () =>
      buttonNamed(page, "Find flights to Lisbon, Claude · Working here")!.click(),
    );
    expect(opened).toHaveBeenCalledExactlyOnceWith(threadId);
  });

  it("keeps the session's Stop while the agent waits on the person", async () => {
    const client = seeded({ question: true });
    const threadId = idOf(client, "Find flights to Lisbon");
    const dispatch = vi.spyOn(client, "dispatch");
    const page = await render(
      <PlaceAgentRow
        agent={holder(threadId, "Find flights to Lisbon", "needs-you", "Claude")}
        hostClient={client}
        onOpen={opened}
        tabId={tabId}
      />,
    );
    expect(page.textContent).toContain("Claude · Needs you");
    await act(async () => buttonNamed(page, "Stop “\u2068Claude\u2069”")!.click());
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ type: "agent.session.stop", threadId }),
    );
  });

  it("stops your own agent's task with its own Stop, never a connected agent's session", async () => {
    const own = "thr_00000000-0000-4000-8000-000000000001";
    const client = seeded();
    const stopRun = vi.spyOn(client, "stopRun").mockResolvedValue(undefined);
    const dispatch = vi.spyOn(client, "dispatch");
    const page = await render(
      <PlaceAgentRow
        agent={holder(own, "Build the new architecture", "acting")}
        hostClient={client}
        onOpen={opened}
        tabId={tabId}
      />,
    );
    await vi.waitFor(() => expect(buttonNamed(page, "Stop this run")).toBeDefined());
    expect(page.textContent).not.toContain("Claude");
    await act(async () => buttonNamed(page, "Stop this run")!.click());
    expect(stopRun).toHaveBeenCalledExactlyOnceWith(own);
    expect(dispatch).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "agent.session.stop" }),
    );
  });
});

describe("a connected agent's task in Tasks, on the phone", () => {
  it("wears the agent's mark and says what it is using", async () => {
    const client = seeded();
    const threadId = idOf(client, "Find flights to Lisbon");
    const list = taskList(client.getSnapshot());
    const row: TaskRow =
      [...list.working, ...list.ready, ...list.done].find(
        (candidate) => candidate.threadId === threadId,
      ) ?? ({ threadId, title: "Find flights to Lisbon", tone: "working" } as TaskRow);
    const page = await render(
      <TaskRowView
        hostClient={client}
        live
        session={sessionRowOf(
          client.getSnapshot(),
          threadId,
          sessionActingIn(client.getSnapshot(), threadId),
        )}
        onOpen={() => undefined}
        onSetDone={() => undefined}
        row={row}
        selected={false}
        shelf="open"
        time={null}
      />,
    );
    expect(page.querySelector('[data-mark="anthropic"]')).not.toBeNull();
    expect(page.querySelector('[data-mark="task"]')).toBeNull();
    expect(page.textContent).toContain("“\u2068Claude\u2069” is working");
  });
});
