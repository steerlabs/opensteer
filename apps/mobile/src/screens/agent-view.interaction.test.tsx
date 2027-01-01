// @vitest-environment happy-dom
import { AnswerView } from "../../test-support/answer-view.js";

import { agentClockTime } from "@opensteer/client/host";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  MockHostClient,
  mockAgentOperationRequestId,
  mockAgentQuestionRequestId,
  mockAgentWorkAgents,
  mockConnectedAgents,
} from "@opensteer/client/mock";
import { afterEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => {
  const leave = vi.fn();
  return {
    dimensions: { width: 400, fontScale: 1 },
    host: null as unknown,
    leave,
    navigate: vi.fn(),
    // The view on screen, as alerts are told of it.
    notifications: { enterView: vi.fn(() => leave), readingLatest: vi.fn() },
    scrollTo: vi.fn(),
    scrollToEnd: vi.fn(),
    askTop: 240,
    resize: null as ((width: number, height: number) => void) | null,
    setOptions: vi.fn(),
    showTab: vi.fn(),
  };
});

vi.mock("expo-haptics", () => ({
  impactAsync: vi.fn(async () => undefined),
  ImpactFeedbackStyle: { Medium: "medium" },
}));
vi.mock("react-native", async () => {
  const { forwardRef, useEffect, useImperativeHandle } = await import("react");
  return {
    AccessibilityInfo: { announceForAccessibility: () => undefined },
    ActivityIndicator: () => <span role="progressbar" />,
    Platform: { OS: "ios", select: (options: { ios?: unknown }) => options.ios },
    Pressable: (props: {
      accessibilityLabel?: string;
      accessibilityState?: { expanded?: boolean; busy?: boolean };
      children?: ReactNode | ((state: { pressed: boolean }) => ReactNode);
      disabled?: boolean;
      onPress?: () => void;
      testID?: string;
    }) => (
      <button
        aria-busy={props.accessibilityState?.busy}
        aria-expanded={props.accessibilityState?.expanded}
        aria-label={props.accessibilityLabel}
        data-testid={props.testID}
        disabled={props.disabled}
        onClick={props.onPress}
      >
        {typeof props.children === "function" ? props.children({ pressed: false }) : props.children}
      </button>
    ),
    // The reader's own drag is a pointer pressed on it; `scrollTo` is what the view asks of it.
    ScrollView: forwardRef(function ScrollView(
      props: {
        children?: ReactNode;
        onScrollBeginDrag?: () => void;
        testID?: string;
        onContentSizeChange?: (width: number, height: number) => void;
        nestedScrollEnabled?: boolean;
        style?: { maxHeight?: number };
      },
      ref,
    ) {
      if (props.onContentSizeChange) state.resize = props.onContentSizeChange;
      useImperativeHandle(ref, () => ({
        scrollTo: state.scrollTo,
        scrollToEnd: state.scrollToEnd,
      }));
      return (
        <div
          data-testid={props.testID}
          onPointerDown={props.onScrollBeginDrag}
          data-scroll-limit={props.nestedScrollEnabled ? props.style?.maxHeight : undefined}
        >
          {props.children}
        </div>
      );
    }),
    StyleSheet: { create: (styles: object) => styles, hairlineWidth: 1 },
    // Each drawing lays a view out again, 240 points down its parent.
    View: function View(props: {
      children?: ReactNode;
      onLayout?: (event: unknown) => void;
      testID?: string;
    }) {
      useEffect(() => {
        const y = props.testID?.startsWith("agent-view-ask:") ? state.askTop : 240;
        props.onLayout?.({ nativeEvent: { layout: { x: 0, y, width: 400, height: 80 } } });
      });
      return <AnswerView {...props} />;
    },
    useWindowDimensions: () => ({ ...state.dimensions, height: 800, scale: 3 }),
  };
});
vi.mock("../ui/page-presence.js", () => ({ useScreenPresence: () => ({ shown: true }) }));
vi.mock("@react-navigation/native", async () => {
  const { useEffect } = await import("react");
  return {
    useFocusEffect: (effect: () => void | (() => void)) => useEffect(effect, [effect]),
    useIsFocused: () => true,
    useNavigation: () => ({ navigate: state.navigate, setOptions: state.setOptions }),
  };
});
vi.mock("@react-navigation/elements", () => ({ useHeaderHeight: () => 0 }));
vi.mock("./deployment-gate.js", () => ({
  DeploymentGate: () => null,
  useAttachedHost: () => state.host,
}));
vi.mock("./external-agent-mark.js", () => ({ ExternalAgentMark: () => null }));
vi.mock("../ui/shimmer.js", () => ({
  Shimmer: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));
vi.mock("../thread/waiting-questions.js", () => ({
  QuestionCard: (props: { surface: { request: { id: string } }; title?: string }) => (
    <div data-request={props.surface.request.id} data-testid="question-card">
      {props.title}
    </div>
  ),
}));
vi.mock("../thread/request-page-link.js", () => ({ RequestPageLink: () => null }));
vi.mock("../thread/composer-dock.js", () => ({
  ComposerDockLayout: (props: { children: (clearance: number) => ReactNode; dock: ReactNode }) => (
    <>
      {props.children(0)}
      <div data-testid="dock">{props.dock}</div>
    </>
  ),
}));
vi.mock("../shell/bottom-bar.js", () => ({
  bottomBarHeight: 52,
  useBottomBar: () => ({ width: 374 }),
}));
vi.mock("../sidebar/sidebar-context.js", () => ({ useSidebarVisible: () => false }));
vi.mock("../tabs/viewer-open.js", () => ({ useShowTab: () => state.showTab }));
vi.mock("../ui/action-line.js", () => ({
  ActionLine: ({ line }: { line: { text?: string } }) => <p>{line.text}</p>,
}));
vi.mock("../ui/glass.js", () => ({
  GlassSurface: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../ui/mobile-client-context.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../ui/mobile-client-context.js")>()),
  useMobileClient: () => ({ drafts: null }),
}));
vi.mock("../ui/notifications-context.js", () => ({
  useMobileNotifications: () => state.notifications,
}));
vi.mock("../ui/pane.js", () => ({
  useContentInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock("../ui/primitives.js", () => ({
  monoFontFamily: "monospace",
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  StatusDot: () => null,
}));
vi.mock("../ui/screen.js", () => ({
  Screen: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  useCenteredContentInsets: () => ({ paddingLeft: 0, paddingRight: 0 }),
  useGutter: () => 0,
  useReadingColumn: () => ({}),
}));
vi.mock("../ui/symbol.js", () => ({ Symbol: () => null }));

const { AgentViewScreen } = await import("./agent-view.js");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
let host: MockHostClient | undefined;
afterEach(() => {
  act(() => root?.unmount());
  vi.useRealTimers();
  host?.dispose();
  document.body.replaceChildren();
  state.host = null;
  state.dimensions = { width: 400, fontScale: 1 };
  state.askTop = 240;
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

function scene(options: Parameters<MockHostClient["mockAgentWork"]>[0] = {}) {
  const client = new MockHostClient({ ...mockConnectedAgents("seeded"), latencyMs: 0 });
  client.mockAgentWork(options);
  return client;
}

const screen = (connectionId: string, requestId?: string) => (
  <AgentViewScreen
    route={
      {
        key: "agent-view",
        name: "AgentView",
        params: { deploymentId: "deployment-a", connectionId, ...(requestId ? { requestId } : {}) },
      } as never
    }
  />
);

async function open(connectionId: string, client: MockHostClient, requestId?: string) {
  host = client;
  state.host = client;
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root!.render(screen(connectionId, requestId)));
}
const byTestId = (id: string) => [...document.querySelectorAll(`[data-testid="${id}"]`)];
const dockButton = (kind: "watch" | "stop" | "resume") =>
  document.querySelector<HTMLButtonElement>(`[data-testid="agent-dock-${kind}"]`);
const text = () => document.body.textContent ?? "";

describe("a connected agent's one view on the phone", () => {
  it("explains an empty activity history for a connected agent", async () => {
    const client = new MockHostClient({ ...mockConnectedAgents("seeded"), latencyMs: 0 });
    await open(mockAgentWorkAgents.quiet, client);
    await vi.waitFor(() =>
      expect(text()).toContain("It hasn’t used any of your browsers, devices or plugins yet."),
    );
  });

  it("names the agent, opens its Settings from Access, and shows its work oldest first", async () => {
    // Midnight would split the two steps on this page into separate rows.
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 9, 30, 12) });
    const client = scene();
    await open(mockAgentWorkAgents.working, client);
    await vi.waitFor(() => expect(byTestId("agent-dock")).toHaveLength(1));
    const options = state.setOptions.mock.calls.at(-1)![0] as {
      title: string;
      headerTitle: () => ReactNode;
    };
    expect(options.title).toContain("Claude");
    // Its access and connection live in Settings, one press away.
    const access = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => access.render(<>{options.headerTitle()}</>));
    await act(async () =>
      document
        .querySelector<HTMLButtonElement>('button[aria-label^="Files and commands"]')!
        .click(),
    );
    expect(state.navigate).toHaveBeenCalledWith("ConnectedAgent", {
      deploymentId: "deployment-a",
      connectionId: mockAgentWorkAgents.working,
    });
    act(() => access.unmount());
    await vi.waitFor(() => expect(text()).toContain("Pickup notes"));
    expect(text().indexOf("Pickup notes")).toBeLessThan(text().indexOf("Write the pickup notes"));
    expect(text()).not.toContain("print(");
    const page = document.querySelector<HTMLButtonElement>(
      'button[aria-expanded][aria-label*="Pickup notes"]',
    )!;
    expect(page.textContent).toContain("Check the pickup time");
    await act(async () => page.click());
    await vi.waitFor(() => expect(text()).toContain("print(await page.title())"));
    const calls = document.querySelector('[data-testid="work-calls"]');
    expect(calls?.textContent).toContain("print(await page.title())");
    expect(calls?.getAttribute("data-scroll-limit")).toBe("240");
    expect(document.querySelectorAll('[data-testid^="work-step:"]')).toHaveLength(2);
    await act(async () => page.click());
    expect(text()).not.toContain("print(");
    // Nobody types to it here: no composer, only the dock.
    expect(document.querySelector("textarea, input")).toBeNull();
  });

  it.each([
    { width: 320, fontScale: 1 },
    { width: 400, fontScale: 2 },
  ])(
    "keeps the verb and accessible name at $width points and text scale $fontScale",
    async (dimensions) => {
      state.dimensions = dimensions;
      await open(mockAgentWorkAgents.working, scene());
      await vi.waitFor(() => expect(dockButton("stop")?.textContent).toBe("Stop"));
      expect(dockButton("stop")?.getAttribute("aria-label")).toContain("Stop ");
      await act(async () => dockButton("stop")!.click());
      await vi.waitFor(() => expect(dockButton("resume")?.textContent).toBe("Resume"));
      expect(dockButton("resume")?.getAttribute("aria-label")).toContain("Resume ");
    },
  );

  it("keeps a held touch through the change of dock control until the last finger lifts", async () => {
    const client = scene();
    const resume = vi.spyOn(client, "agentResume");
    await open(mockAgentWorkAgents.working, client);
    await vi.waitFor(() => expect(dockButton("stop")).not.toBeNull());
    const stop = dockButton("stop")!;
    const touch = async (type: string, count: number) => {
      await act(async () => {
        stop.dispatchEvent(
          Object.assign(new Event(type, { bubbles: true }), {
            changedTouches: [{ identifier: type === "touchstart" ? count - 1 : count }],
            touches: Array.from({ length: count }, (_, identifier) => ({ identifier })),
          }),
        );
      });
    };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await touch("touchstart", 1);
    await act(async () => stop.click());
    await vi.waitFor(() => expect(dockButton("resume")).not.toBeNull());
    await touch("touchstart", 2);
    await touch("touchend", 1);
    await act(async () => void (await vi.advanceTimersByTimeAsync(2_000)));
    expect(dockButton("resume")!.disabled).toBe(true);
    await touch("touchend", 0);
    expect(resume).not.toHaveBeenCalled();
    expect(dockButton("resume")!.disabled).toBe(false);
    await act(async () => dockButton("resume")!.click());
    expect(resume).toHaveBeenCalledOnce();
  });

  it("stops a working agent from its dock, and resumes it there", async () => {
    const client = scene();
    const stop = vi.spyOn(client, "agentStop");
    const resume = vi.spyOn(client, "agentResume");
    await open(mockAgentWorkAgents.working, client);
    await vi.waitFor(() => expect(dockButton("stop")).not.toBeNull());
    expect(dockButton("stop")!.getAttribute("aria-label")).toBe("Stop Claude");
    expect(dockButton("stop")!.textContent).toBe("Stop \u2068Claude\u2069");
    expect(dockButton("resume")).toBeNull();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const first = dockButton("stop")!;
    await act(async () => first.click());
    expect(stop).toHaveBeenCalledExactlyOnceWith(mockAgentWorkAgents.working);
    // Stopped, it offers Resume in Stop's place, and nowhere to watch.
    await vi.waitFor(() => expect(dockButton("resume")).not.toBeNull());
    expect(dockButton("stop")).toBeNull();
    expect(dockButton("watch")).toBeNull();
    expect(dockButton("resume")!.getAttribute("aria-label")).toBe("Resume Claude");
    expect(text()).toContain("You stopped");
    const next = dockButton("resume")!;
    await act(async () => next.click());
    expect(stop).toHaveBeenCalledOnce();
    expect(resume).not.toHaveBeenCalled();
    expect(next).not.toBe(first);
    expect(next.disabled).toBe(true);
    // Finding Resume took up to 50 ms of its 1.5 seconds: waitFor moves fake timers on.
    await act(async () => void (await vi.advanceTimersByTimeAsync(1_449)));
    expect(next.disabled).toBe(true);
    await act(async () => void (await vi.advanceTimersByTimeAsync(51)));
    expect(next.disabled).toBe(false);
    vi.useRealTimers();
    await act(async () => next.click());
    expect(resume).toHaveBeenCalledExactlyOnceWith(mockAgentWorkAgents.working);
    // Resumed, it works again from its next call, and can be stopped again at any time.
    await vi.waitFor(() => expect(dockButton("resume")).toBeNull());
    expect(dockButton("stop")).not.toBeNull();
  });

  it.each([
    [mockAgentWorkAgents.stopped, "May use nothing yet"],
    [mockAgentWorkAgents.ended, null],
  ] as const)("only links to access while connected (%s)", async (id, label) => {
    await open(id, scene());
    await vi.waitFor(() => expect(byTestId("agent-dock")).toHaveLength(1));
    const options = state.setOptions.mock.calls.at(-1)![0] as { headerTitle: () => ReactNode };
    const container = document.body.appendChild(document.createElement("div"));
    const header = createRoot(container);
    await act(async () => header.render(<>{options.headerTitle()}</>));
    expect(container.querySelector("button")?.textContent ?? null).toBe(label);
    act(() => header.unmount());
  });

  it("keeps the quiet time up to date without new activity", async () => {
    vi.useFakeTimers({
      toFake: ["Date", "setTimeout", "clearTimeout"],
      now: new Date(2026, 9, 30, 0, 11),
    });
    await open(mockAgentWorkAgents.quiet, scene({ livePanel: "history" }));
    const status = () => byTestId("agent-dock-status")[0]?.textContent;
    await vi.waitFor(() => expect(status()).toContain("Worked 5 min ago"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60000);
    });
    expect(status()).toContain("Worked 6 min ago");
  });

  it("offers Resume for an agent the person stopped, and Stop for a quiet one", async () => {
    const stopped = scene();
    const resume = vi.spyOn(stopped, "agentResume");
    await open(mockAgentWorkAgents.stopped, stopped);
    await vi.waitFor(() => expect(dockButton("resume")).not.toBeNull());
    expect(dockButton("stop")).toBeNull();
    expect(dockButton("watch")).toBeNull();
    await act(async () => dockButton("resume")!.click());
    expect(resume).toHaveBeenCalledExactlyOnceWith(mockAgentWorkAgents.stopped);
    act(() => root?.unmount());
    host?.dispose();
    document.body.replaceChildren();

    await open(mockAgentWorkAgents.quiet, scene());
    await vi.waitFor(() => expect(byTestId("agent-dock-status")).toHaveLength(1));
    // Stop refuses its every call until Resume, whether or not anything of it runs now.
    expect(dockButton("stop")).not.toBeNull();
    expect(dockButton("resume")).toBeNull();
    // Its work is closed: nowhere to watch.
    expect(dockButton("watch")).toBeNull();
  });

  it("opens the held tab from the folded list", async () => {
    const client = scene();
    await open(mockAgentWorkAgents.working, client);
    const toggle = () => byTestId("agent-holdings-toggle")[0] as HTMLButtonElement;
    await vi.waitFor(() => expect(toggle()?.getAttribute("aria-expanded")).toBe("false"));
    expect(dockButton("watch")).toBeNull();
    expect(toggle().textContent).toBe("1 tab");
    await vi.waitFor(() =>
      expect(byTestId("agent-dock-status")[0]?.textContent).toContain("Check the opening times"),
    );
    expect(byTestId("agent-dock-status")[0]?.textContent).toContain("Travel");
    const active = client.getSnapshot().agentLive![mockAgentWorkAgents.working]!.operations[0]!;
    const row = () => byTestId(`work-stretch:${active.id}`)[0]?.textContent;
    expect(row()).toContain("Now");
    const connectionId = mockAgentWorkAgents.working;
    const older = client.agentActivity({ connectionId }).operations[1]!;
    await act(async () =>
      client.mockAgentLive(connectionId, {
        operations: [{ ...active, id: older.id, since: older.createdAt }, active],
      }),
    );
    expect(byTestId("agent-dock-status")[0]?.textContent).toContain("+ 1 more");
    await act(async () => client.settleAgentOperation(active.id, "completed"));
    const ended = client
      .agentActivity({ connectionId })
      .operations.find(({ id }) => id === active.id)!;
    await vi.waitFor(() => expect(row()).toContain(agentClockTime(ended.completedAt!)));
    await act(async () => toggle().click());
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    const close = byTestId("agent-holding-mock-tab-1-0")[0] as HTMLButtonElement;
    await act(async () => (close.previousElementSibling as HTMLButtonElement).click());
    expect(state.showTab).toHaveBeenCalledExactlyOnceWith("mock-tab-1-0");
    const closeTabs = vi.spyOn(client, "closeTabs");
    await act(async () => close.click());
    await vi.waitFor(() => expect(closeTabs).toHaveBeenCalledTimes(1));
  });

  it("keeps the holdings open when a task starts and stops only that task", async () => {
    const client = scene();
    await open(mockAgentWorkAgents.working, client);
    const toggle = () => byTestId("agent-holdings-toggle")[0] as HTMLButtonElement;
    await vi.waitFor(() => expect(toggle()).toBeDefined());
    await act(async () => toggle().click());
    let task = "";
    await act(async () => {
      task = client.mockStartedTask(mockAgentWorkAgents.working, "Review notes", "running");
    });
    expect(toggle().textContent).toBe("1 tab, 1 task");
    const stopTask = vi.spyOn(client, "stopTask");
    const stop = byTestId(`agent-holding-${task}`)[0] as HTMLButtonElement;
    await act(async () => stop.click());
    expect(stopTask).toHaveBeenCalledWith(task);
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    await act(async () => toggle().click());
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
  });

  it("takes either answer once the same row has settled after the one above shrinks", async () => {
    vi.useFakeTimers({ toFake: ["performance", "setInterval", "clearInterval"] });
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      () => new DOMRect(0, state.askTop, 400, 80),
    );
    const client = scene();
    const dispatch = vi.spyOn(client, "dispatch");
    const agent = mockAgentWorkAgents.waiting;
    await open(agent, client);
    const button = (label: string) =>
      [...document.querySelectorAll("button")].find((item) => item.textContent === label)!;
    await vi.waitFor(() => expect(button("Allow once")).toBeDefined());
    vi.advanceTimersByTime(1_000);
    const row = byTestId(`agent-view-ask:${mockAgentOperationRequestId}`)[0]!;
    state.askTop -= 72;
    await act(async () => root!.render(screen(agent)));
    expect(byTestId(`agent-view-ask:${mockAgentOperationRequestId}`)[0]).toBe(row);
    await act(async () => button("Allow once").click());
    vi.advanceTimersByTime(999);
    expect(button("Allow once").disabled).toBe(false);
    await act(async () => {
      button("Allow once").click();
      button("Don’t allow").click();
    });
    expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: "request.respond" }));
    vi.advanceTimersByTime(1);
    await act(async () => button("Don’t allow").click());
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ type: "request.respond", requestId: mockAgentOperationRequestId }),
    );
  });

  it("puts what the agent asks at the view's foot, answered in place", async () => {
    vi.useFakeTimers({ toFake: ["performance", "setInterval", "clearInterval"] });
    const client = scene();
    const dispatch = vi.spyOn(client, "dispatch");
    await open(mockAgentWorkAgents.waiting, client);
    await vi.waitFor(() =>
      expect(byTestId(`operation-request:${mockAgentOperationRequestId}`)).toHaveLength(1),
    );
    const request = client
      .getSnapshot()
      .waitingRequests.find(({ request }) => request.id === mockAgentOperationRequestId)!.request;
    expect(request.originatingThreadId).toBeNull();
    expect(byTestId("agent-dock-status")[0]?.textContent).toContain("Run a script in Shopping?");
    const options = state.setOptions.mock.calls.at(-1)![0] as { headerTitle: () => ReactNode };
    const header = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => header.render(<>{options.headerTitle()}</>));
    expect(text()).toContain("May use the browser “\u2068Shopping\u2069”");
    act(() => header.unmount());
    // Its question stays beside Stop.
    expect(dockButton("stop")).not.toBeNull();
    expect(dockButton("watch")).toBeNull();
    const allow = [...document.querySelectorAll("button")].find(
      (button) => button.textContent === "Allow once",
    )!;
    vi.advanceTimersByTime(1_000);
    await act(async () => allow.click());
    await vi.waitFor(() =>
      expect(dispatch).toHaveBeenCalledWith(
        expect.objectContaining({ type: "request.respond", requestId: request.id }),
      ),
    );
  });

  it("opens at the ask a notification named, and keeps it in view until the reader scrolls", async () => {
    const client = scene();
    await open(mockAgentWorkAgents.waiting, client, mockAgentOperationRequestId);
    await vi.waitFor(() =>
      expect(byTestId(`agent-view-ask:${mockAgentOperationRequestId}`)).toHaveLength(1),
    );
    expect(state.scrollTo).toHaveBeenLastCalledWith({ y: 240, animated: false });
    // Laid out again (the history above it loaded), it is brought back into view.
    state.scrollTo.mockClear();
    await act(async () =>
      root!.render(screen(mockAgentWorkAgents.waiting, mockAgentOperationRequestId)),
    );
    expect(state.scrollTo).toHaveBeenCalledWith({ y: 240, animated: false });
    // The reader scrolls on their own: the view lets them.
    await act(async () =>
      byTestId("agent-view-scroll")[0]!.dispatchEvent(new Event("pointerdown", { bubbles: true })),
    );
    state.scrollTo.mockClear();
    await act(async () =>
      root!.render(screen(mockAgentWorkAgents.waiting, mockAgentOperationRequestId)),
    );
    expect(state.scrollTo).not.toHaveBeenCalled();
  });

  it("opens at its end when no ask is named", async () => {
    await open(mockAgentWorkAgents.waiting, scene());
    await vi.waitFor(() =>
      expect(byTestId(`agent-view-ask:${mockAgentOperationRequestId}`)).toHaveLength(1),
    );
    expect(state.scrollTo).not.toHaveBeenCalled();
  });

  it("tells alerts its view is on screen, at its latest work unless opened at an ask", async () => {
    const shown = {
      kind: "agent",
      deploymentId: "deployment-a",
      connectionId: mockAgentWorkAgents.waiting,
      askedBy: expect.any(Function),
    };
    await open(mockAgentWorkAgents.waiting, scene());
    expect(state.notifications.enterView).toHaveBeenCalledWith(shown);
    // Its alerts name their ask: the agent's waiting ask is its own, any other is not.
    const [view] = state.notifications.enterView.mock.lastCall as unknown as [
      { readonly askedBy: (requestId: string) => string | null },
    ];
    expect(view.askedBy(mockAgentOperationRequestId)).toBe(mockAgentWorkAgents.waiting);
    expect(view.askedBy("req_0192f4a1-3333-4000-8000-0000000000ff")).toBeNull();
    expect(state.notifications.readingLatest).toHaveBeenLastCalledWith(shown, true);
    act(() => root!.unmount());
    expect(state.leave).toHaveBeenCalledOnce();
    root = undefined;
    host?.dispose();
    // Opened at an ask, the reader is held above its latest work.
    await open(mockAgentWorkAgents.waiting, scene(), mockAgentOperationRequestId);
    await vi.waitFor(() =>
      expect(state.notifications.readingLatest).toHaveBeenLastCalledWith(shown, false),
    );
  });

  it("shows the agent's own question on the card that question has everywhere", async () => {
    const client = scene({ question: true });
    await open(mockAgentWorkAgents.working, client);
    await vi.waitFor(() =>
      expect(byTestId(`agent-ask:${mockAgentQuestionRequestId}`)).toHaveLength(1),
    );
    const card = byTestId("question-card")[0]!;
    expect(card.getAttribute("data-request")).toBe(mockAgentQuestionRequestId);
    expect(card.textContent).toContain("Claude");
  });

  it("opens repeated actions in place while leaving the latest failure visible", async () => {
    const client = scene();
    const sample = client.agentActivity({ connectionId: mockAgentWorkAgents.working })
      .operations[0]!;
    const outcomes = [
      "completed",
      "completed",
      "failed",
      "completed",
      "failed",
      "completed",
      "failed",
    ];
    const operations = outcomes.map((outcome, index) => {
      const time = new Date(2026, 11, 5, 10, index).toISOString();
      return {
        ...sample,
        id: `aop_${index}`,
        agentReason: undefined,
        tool: "computer_use",
        effect: "write",
        target: { ...sample.target, name: "Helium" },
        state: outcome,
        outcome,
        createdAt: time,
        completedAt: time,
        handedOffAt: time,
        failure:
          outcome === "failed"
            ? { from: "work", words: index === 6 ? "The Mac is locked." : "The window moved." }
            : undefined,
      };
    });
    Object.defineProperty(client.rpc, "connections.activity", {
      value: async () => ({
        ok: true,
        data: { operations: operations.toReversed(), commands: [], nextBefore: null },
      }),
    });
    await open(mockAgentWorkAgents.working, client);
    const summary = () =>
      document.querySelector<HTMLButtonElement>('button[aria-expanded][aria-label*="Helium"]')!;
    await vi.waitFor(() => expect(summary()).not.toBeNull());
    expect(summary().getAttribute("aria-expanded")).toBe("false");
    expect(summary().getAttribute("aria-label")).toContain("Failed");
    expect(summary().textContent).toContain("The Mac is locked.");
    expect(text()).not.toContain("The window moved.");
    act(() => state.resize!(390, 900));
    expect(state.scrollToEnd).toHaveBeenCalledTimes(1);
    await act(async () => summary().click());
    act(() => state.resize!(390, 1250));
    expect(state.scrollToEnd).toHaveBeenCalledTimes(1);
    expect(summary().getAttribute("aria-expanded")).toBe("true");
    expect(document.querySelectorAll('[data-testid^="work-step:"]')).toHaveLength(7);
    expect(text()).toContain("The Mac is locked.");
    expect(text()).toContain("The window moved.");
    await act(async () => summary().click());
    expect(text()).not.toContain("The window moved.");
    expect(summary().textContent).toContain("The Mac is locked.");
  });

  it("shows its history one day after another, and pages earlier", async () => {
    // At noon: just after midnight, what this scene did minutes ago was yesterday.
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 9, 30, 12) });
    const client = scene({ livePanel: "one-history" });
    const original = client.rpc["connections.activity"];
    const all = await original({ connectionId: mockAgentWorkAgents.quiet });
    if (!all.ok) throw new Error("Missing history fixture");
    const activity = vi.fn(async ({ before }: Parameters<typeof original>[0]) => ({
      ok: true as const,
      data: before
        ? { ...all.data, operations: all.data.operations.slice(3), nextBefore: null }
        : { ...all.data, operations: all.data.operations.slice(0, 3), nextBefore: "page-2" },
    }));
    Object.defineProperty(client.rpc, "connections.activity", { value: activity });
    await open(mockAgentWorkAgents.quiet, client);
    await vi.waitFor(() =>
      expect(document.querySelector('[data-testid^="work-stretch:"]')).not.toBeNull(),
    );
    expect(text()).toContain("Today");
    expect(activity).toHaveBeenCalledTimes(1);
    const earlier = () => byTestId("agent-view-earlier")[0] as HTMLButtonElement;
    expect(earlier().textContent).toBe("Earlier activity");
    expect(earlier().closest('[data-testid^="agent-view-day:"]')?.textContent).toContain("Today");
    const page = Promise.withResolvers<never>();
    activity.mockImplementationOnce(() => page.promise);
    await act(async () => earlier().click());
    await vi.waitFor(() => expect(activity).toHaveBeenCalledTimes(2));
    expect(earlier().disabled).toBe(true);
    expect(earlier().getAttribute("aria-busy")).toBe("true");
    await act(async () => page.reject(new Error("offline")));
    await vi.waitFor(() => expect(text()).toContain("Couldn’t load earlier activity."));
    expect(earlier().getAttribute("aria-label")).toBe("Try loading earlier activity again");
    expect(earlier().textContent).toContain("Try again");
    await act(async () => earlier().click());
    await vi.waitFor(() => expect(text()).toContain("Yesterday"));
    const days = [...document.querySelectorAll('[data-testid^="agent-view-day:"]')];
    expect(days.length).toBe(2);
    expect(days[0]!.textContent).toContain("Yesterday");
    expect(days[1]!.textContent).toContain("Today");
    expect(byTestId("agent-view-earlier")).toHaveLength(0);
  });
});
