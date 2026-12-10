// @vitest-environment happy-dom
import { MockHostClient, mockAgentWorkThreads, mockConnectedAgents } from "@opensteer/client/mock";
import type { PluginEntry } from "@opensteer/client/host";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { testUnsentSessionStops } from "../../../../packages/client/src/test-support/session-stop-feedback.test-support.js";

vi.mock("react-native", () => ({
  I18nManager: { isRTL: false },
  AccessibilityInfo: { announceForAccessibility: vi.fn(async () => undefined) },
  AppState: { addEventListener: () => ({ remove: () => undefined }), currentState: "active" },
  Platform: { OS: "ios", Version: "26", select: (options: { ios?: unknown }) => options.ios },
  PixelRatio: { get: () => 2, getFontScale: () => 1, roundToNearestPixel: (n: number) => n },
  useWindowDimensions: () => ({ fontScale: 1, height: 800, width: window.innerWidth }),
  Pressable: (props: {
    accessibilityLabel?: string;
    children?: ReactNode;
    disabled?: boolean;
    onPress?: () => void;
  }) => (
    <button aria-label={props.accessibilityLabel} disabled={props.disabled} onClick={props.onPress}>
      {props.children}
    </button>
  ),
  ScrollView: (props: { children?: ReactNode }) => <div>{props.children}</div>,
  StyleSheet: { create: (styles: object) => styles, hairlineWidth: 1 },
  View: (props: {
    accessibilityHint?: string;
    accessibilityLabel?: string;
    children?: ReactNode;
    testID?: string;
  }) => (
    <div
      aria-description={props.accessibilityHint}
      aria-label={props.accessibilityLabel}
      data-testid={props.testID}
    >
      {props.children}
    </div>
  ),
}));
vi.mock("react-native-reanimated", () => ({
  default: { View: (props: { children?: ReactNode }) => <div>{props.children}</div> },
}));
vi.mock("../ui/motion.js", () => ({ appear: {}, exit: {} }));
// The composer's dock, as it stands: the task, then what is docked where the composer would be.
vi.mock("./composer-dock.js", () => ({
  ComposerDockLayout: (props: { children: (clearance: number) => ReactNode; dock: ReactNode }) => (
    <>
      {props.children(0)}
      {props.dock}
    </>
  ),
}));
vi.mock("../shell/bottom-bar.js", () => ({ bottomBarHeight: 48 }));
vi.mock("../ui/glass.js", () => ({
  GlassSurface: (props: { children?: ReactNode }) => <div>{props.children}</div>,
}));
vi.mock("../ui/scroll-edge.js", () => ({
  ScrollEdgeSurface: (props: { children?: ReactNode }) => props.children,
}));
// A trace row as the transcript draws one: its words, and a button where it opens.
vi.mock("./transcript.js", () => ({
  StepHead: (props: {
    head: { label: string; detail: string };
    expanded?: boolean;
    onPress?: () => void;
  }) => {
    const words = [props.head.label, props.expanded ? "" : props.head.detail]
      .filter(Boolean)
      .join(" ");
    return props.onPress ? (
      <button aria-expanded={props.expanded} data-step onClick={props.onPress}>
        {words}
      </button>
    ) : (
      <p data-step>{words}</p>
    );
  },
}));
// The pane keeps off the bar and the screen's edges; here they take no room.
vi.mock("@react-navigation/elements", () => ({ useHeaderHeight: () => 0 }));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaFrame: () => ({ height: 800, width: 390, x: 0, y: 0 }),
  useSafeAreaInsets: () => ({ bottom: 0, left: 0, right: 0, top: 0 }),
}));
vi.mock("expo-haptics", () => ({
  ImpactFeedbackStyle: { Heavy: "heavy" },
  NotificationFeedbackType: { Error: "error", Success: "success", Warning: "warning" },
  impactAsync: vi.fn(async () => undefined),
  notificationAsync: vi.fn(async () => undefined),
}));
vi.mock(
  "../ui/action-line.js",
  async () => (await import("../../test-support/action-line-mocks.js")).actionLine,
);
vi.mock("../ui/primitives.js", () => ({
  AppText: (props: { children?: ReactNode }) => <span>{props.children}</span>,
  SectionLabel: (props: { children?: ReactNode }) => <h2>{props.children}</h2>,
  StatusDot: (props: { tone: string; live?: boolean }) => (
    <i data-dot={props.tone} data-live={props.live === true} />
  ),
}));
vi.mock("../ui/symbol.js", () => ({ Symbol: () => null }));
vi.mock("../report-mail.js", () => ({ contactSupport: vi.fn() }));
vi.mock("./app-frame.js", () => ({ AppFrame: () => null }));
vi.mock("./attachment-views.js", async () => ({
  TranscriptHostClientContext: (await import("react")).createContext(null),
}));
vi.mock("../screens/external-agent-mark.js", () => ({
  ExternalAgentMark: (props: { providerId: string | null; initial?: string }) => (
    <i data-mark={props.providerId ?? props.initial} />
  ),
}));
vi.mock("../ui/composer-action.js", () => ({
  ComposerAction: (props: { label: string; busy: boolean; onPress: () => void }) => (
    <button aria-label={props.label} disabled={props.busy} onClick={props.onPress}>
      {props.label}
    </button>
  ),
}));

const showTab = vi.fn();
vi.mock("../tabs/viewer-open.js", () => ({ useShowTab: () => showTab }));
vi.mock("../ui/mobile-client-context.js", async (actual) => ({
  ...(await actual<typeof import("../ui/mobile-client-context.js")>()),
  useMobileClient: () => ({ drafts: {} }),
}));
// The question card itself is the one every task uses; here it shows what it was handed.
vi.mock("./waiting-questions.js", () => ({
  QuestionCard: (props: {
    readonly canRespond: boolean;
    readonly title?: string;
    readonly surface: {
      readonly request: {
        readonly presentation: {
          readonly title: string;
          readonly detail?: string;
          readonly fields?: readonly { readonly choices?: readonly { readonly label: string }[] }[];
        };
      };
    };
  }) => (
    <section data-testid="question-card">
      <h2>{props.title ?? props.surface.request.presentation.title}</h2>
      <p>{props.surface.request.presentation.detail}</p>
      {props.surface.request.presentation.fields?.[0]?.choices?.map(({ label }) => (
        <button disabled={!props.canRespond} key={label}>
          {label}
        </button>
      ))}
    </section>
  ),
}));

const { AgentSessionPane, useSessionTask } = await import("./agent-session.js");
const { sessionTaskOf } = await import("./agent-session-model.js");
const { sessionActingIn } = await import("@opensteer/client/host");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
let host: MockHostClient | undefined;
afterEach(() => {
  act(() => root?.unmount());
  host?.dispose();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

function seeded(options: Parameters<MockHostClient["mockAgentWork"]>[0] = {}) {
  host = new MockHostClient({
    latencyMs: 0,
    connections: mockConnectedAgents("seeded").connections,
  });
  host.mockAgentWork(options);
  return host;
}
const idOf = (client: MockHostClient, title: string) =>
  client.getSnapshot().threads.find((thread) => thread.title === title)!.id;

function Pane(props: { readonly client: MockHostClient; readonly threadId: string }) {
  const view = useSessionTask(props.client, props.threadId)!;
  return (
    <AgentSessionPane
      deploymentId="dep_mock"
      hostClient={props.client}
      threadId={props.threadId}
      title="t"
      view={view}
    />
  );
}

function mountMobile() {
  const container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  return container;
}

async function render(client: MockHostClient, threadId: string) {
  const container = mountMobile();
  await act(async () => root!.render(<Pane client={client} threadId={threadId} />));
  return container;
}
const button = (container: HTMLElement, label: string) =>
  [...container.querySelectorAll("button")].find(
    (candidate) =>
      candidate.getAttribute("aria-label") === label || candidate.textContent === label,
  );

describe("a connected agent's own task on the phone", () => {
  it("shows its published plugin and opens the page from the card", async () => {
    const client = seeded();
    const threadId = idOf(client, "Find flights to Lisbon");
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
    const source = client.getThreadTranscript(threadId);
    const view = { ...source.getSnapshot(), entries: [entry] };
    vi.spyOn(client, "getThreadTranscript").mockReturnValue({
      getSnapshot: () => view,
      subscribe: source.subscribe,
    });
    const open = vi.spyOn(client, "openTab");
    const page = await render(client, threadId);
    const opener = button(page, "Open Trip budget");
    expect(opener).toBeDefined();
    await act(async () => opener!.click());
    expect(open).toHaveBeenCalledExactlyOnceWith({ kind: "plugin", pluginId });
    const tab = await open.mock.results[0]!.value;
    expect(showTab).toHaveBeenLastCalledWith(tab.tabId);
  });

  it.each([390, 1440])(
    "starts at the trace of what it did, in a task's own rows, with no composer at %d px",
    async (width) => {
      vi.spyOn(window, "innerWidth", "get").mockReturnValue(width);
      const client = seeded();
      const read = vi.fn(client.rpc["threads.activity"]);
      Object.defineProperty(client.rpc, "threads.activity", { value: read, configurable: true });
      const threadId = idOf(client, "Find flights to Lisbon");
      const page = await render(client, threadId);
      expect(read).toHaveBeenCalledWith({ threadId }, { signal: expect.any(AbortSignal) });
      await vi.waitFor(() =>
        expect(page.querySelector('[data-testid="session-trace"]')).not.toBeNull(),
      );
      const rows = [...page.querySelectorAll("[data-step]")].map((row) => row.textContent);
      // One line for the whole of its work, then where it worked, then each step there.
      expect(rows[0]).toBe("Working · \u2068Travel\u2069 · 5 steps");
      expect(rows[1]).toBe("\u2068Travel\u2069 · \u2068Studio Mac\u2069");
      expect(rows).toContain("Listed tabs in Travel");
      expect(rows).toContain("Couldn’t run a script on Travel");
      expect(rows).toContain("Running a script on Travel");
      // Why it could not, on the line under the step, never inside it.
      const unsure = [...page.querySelectorAll('[data-testid^="session-step:"]')].find((step) =>
        step.textContent?.includes("so it can’t say whether this happened"),
      );
      expect(unsure?.querySelector("[data-step]")?.textContent).not.toContain("can’t say");
      // Nothing is invented above the trace, and nobody types into another agent's task.
      expect(page.querySelector('[data-testid="agent-session"]')?.textContent).toMatch(
        /^Working · /u,
      );
      expect(page.querySelector("textarea, input")).toBeNull();
    },
  );

  it("says a slow read of its steps is loading, and a failed one with Try again", async () => {
    const client = seeded();
    const threadId = idOf(client, "Find flights to Lisbon");
    const retry = vi.fn();
    function Unread(props: { readonly failed: boolean }) {
      const view = useSessionTask(client, threadId)!;
      return (
        <AgentSessionPane
          deploymentId="dep_mock"
          hostClient={client}
          read={{ failed: props.failed, retry }}
          threadId={threadId}
          title="t"
          view={{ ...view, trace: null }}
        />
      );
    }
    const page = mountMobile();
    await act(async () => root!.render(<Unread failed={false} />));
    expect(page.textContent).not.toContain("Loading steps…");
    await vi.waitFor(() => expect(page.textContent).toContain("Loading steps…"));
    await act(async () => root!.render(<Unread failed />));
    expect(page.textContent).not.toContain("Loading steps…");
    expect(page.textContent).toContain("Couldn't load this agent’s steps.");
    await act(async () => button(page, "Try again")!.click());
    expect(retry).toHaveBeenCalledOnce();
  });

  it("folds the whole trace to its one line and opens it again", async () => {
    const client = seeded();
    const page = await render(client, idOf(client, "Find flights to Lisbon"));
    await vi.waitFor(() => expect(page.querySelectorAll("[data-step]").length).toBeGreaterThan(2));
    const head = page.querySelector<HTMLButtonElement>("button[data-step]")!;
    expect(head.getAttribute("aria-expanded")).toBe("true");
    await act(async () => head.click());
    expect(page.querySelectorAll("[data-step]")).toHaveLength(1);
    await act(async () => head.click());
    expect(page.querySelectorAll("[data-step]").length).toBeGreaterThan(2);
  });

  it("stands one thin bar where the composer would: its state, its clock, and Stop", async () => {
    const client = seeded();
    const page = await render(client, idOf(client, "Find flights to Lisbon"));
    const bar = page.querySelector('[data-testid="agent-session-footer"]')!;
    await vi.waitFor(() =>
      expect(bar.textContent).toContain("Running a script on \u2068Travel\u2069"),
    );
    expect(bar.querySelector("[data-dot]")?.getAttribute("data-dot")).toBe("green");
    expect(bar.textContent).toMatch(/\d+:\d\d/u);
    expect(button(page, "Stop Claude")).toBeDefined();
    // That nobody writes here is said to a screen reader, not drawn as a second line.
    expect(bar.textContent).not.toContain("works this task itself");
    expect(bar.querySelector("[aria-description]")?.getAttribute("aria-description")).toBe(
      "“Claude” works this task itself. You can’t write to it here.",
    );
  });

  it("names the agent in the bar over it, with its tab and Access, not the task's title", async () => {
    const client = seeded({ question: true });
    const threadId = idOf(client, "Find flights to Lisbon");
    const onHeader = vi.fn();
    const container = mountMobile();
    function WithHeader() {
      const view = useSessionTask(client, threadId)!;
      return (
        <AgentSessionPane
          deploymentId="dep_mock"
          hostClient={client}
          onHeader={onHeader}
          threadId={threadId}
          title="Find flights to Lisbon"
          view={view}
        />
      );
    }
    await act(async () => root!.render(<WithHeader />));
    await vi.waitFor(() =>
      expect(onHeader).toHaveBeenLastCalledWith(
        expect.objectContaining({
          connectionLabel: null,
          agent: expect.objectContaining({
            name: "\u2068Claude\u2069",
            distinction: null,
            connectionId: expect.any(String),
            place: expect.objectContaining({ tabId: "mock-tab-1-0" }),
          }),
        }),
      ),
    );
    expect(container.textContent).not.toContain("Using now");
  });

  it("ends the agent's session with Stop, bound to the session the person saw", async () => {
    const client = seeded();
    const threadId = idOf(client, "Find flights to Lisbon");
    const sessionId = sessionTaskOf(
      client.getSnapshot(),
      threadId,
      sessionActingIn(client.getSnapshot(), threadId),
    )!.stop!.sessionId;
    const dispatch = vi.spyOn(client, "dispatch");
    const page = await render(client, threadId);
    await act(async () => button(page, "Stop Claude")!.click());
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ type: "agent.session.stop", threadId, agentSessionId: sessionId }),
    );
    expect(
      sessionTaskOf(
        client.getSnapshot(),
        threadId,
        sessionActingIn(client.getSnapshot(), threadId),
      ),
    ).toMatchObject({
      state: "stopped",
      stop: null,
    });
  });

  it("says a stopped task is stopped and offers no Stop", async () => {
    const client = seeded();
    const page = await render(client, idOf(client, "Renew the parking permit"));
    const bar = page.querySelector('[data-testid="agent-session-footer"]')!;
    expect(bar.textContent).toContain("Stopped by you");
    expect(bar.querySelector("[data-dot]")?.getAttribute("data-dot")).toBe("muted");
    await vi.waitFor(() => expect(page.textContent).toContain("You didn’t allow it"));
    expect(button(page, "Stop Errand")).toBeUndefined();
  });

  it("asks with the Home's words, keeps the agent's apart, shows the calls on a tap, and answers once", async () => {
    const client = seeded();
    const threadId = idOf(client, "Buy the phone case");
    const dispatch = vi.spyOn(client, "dispatch");
    const page = await render(client, threadId);
    await vi.waitFor(() => expect(page.textContent).toContain("Run a script in Shopping?"));
    expect(page.textContent).toContain("\u2068Shopping\u2069 · \u2068Studio Mac\u2069");
    const card = [...page.querySelectorAll("div")].find((node) =>
      node.getAttribute("data-testid")?.startsWith("operation-request:"),
    );
    // It stands under the step that asks, inside the trace.
    expect(card?.closest('[data-testid="session-trace"]')).not.toBeNull();
    const step = card?.parentElement?.parentElement?.querySelector(
      '[data-testid^="session-step:"] [data-step]',
    );
    expect(step?.textContent).toContain("Run a script on");
    expect(card?.textContent).toContain("“\u2068Grok\u2069”Run a script in Shopping?");
    expect(page.textContent).toContain("“\u2068Grok\u2069” says:");
    expect(page.textContent).toContain("Buy the $12 phone case you asked for.");
    expect(page.textContent).not.toContain("Place order");
    await act(async () => button(page, "Show exactly what it will run")!.click());
    expect(page.textContent).toContain("Place order");
    expect(page.textContent).toContain(
      "“\u2068Grok\u2069” is told your answer. Allowing this once doesn’t give it any more access.",
    );
    await act(async () => button(page, "Allow once")!.click());
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "request.respond",
        response: { kind: "form", answers: { "operation-decision": ["allow"] } },
      }),
    );
  });

  it("shows what the agent asked the person itself, with the Request's own choices", async () => {
    const client = seeded({ question: true });
    const threadId = idOf(client, "Find flights to Lisbon");
    const page = await render(client, threadId);
    await vi.waitFor(() =>
      expect(page.textContent).toContain(
        "External agent Claude asks in “\u2068Find flights to Lisbon\u2069”",
      ),
    );
    const card = page.querySelector('[data-testid="question-card"]')!;
    expect(card.textContent).toContain("Enter passwords and codes only in the page.");
    expect([...card.querySelectorAll("button")].map((b) => b.textContent)).toEqual([
      "Done",
      "Unable to do it",
    ]);
    // Never a direct operation's answers: this Request carries its own.
    expect(button(page, "Allow once")).toBeUndefined();
    expect(button(page, "Don’t allow")).toBeUndefined();
  });

  it("opens the page the question is about in one tap", async () => {
    const client = seeded({ question: true });
    const threadId = idOf(client, "Find flights to Lisbon");
    const page = await render(client, threadId);
    await vi.waitFor(() => expect(button(page, "Open the page")).toBeDefined());
    await act(async () => button(page, "Open the page")!.click());
    expect(showTab).toHaveBeenLastCalledWith("mock-tab-1-0");
  });

  it("offers no page for a task whose agent holds none", async () => {
    const client = seeded();
    const page = await render(client, idOf(client, "Renew the parking permit"));
    expect(button(page, "Open the page")).toBeUndefined();
  });
});

testUnsentSessionStops(
  async (stop) => {
    await act(async () => stop.click());
  },
  {
    "phone task": async () => {
      const client = seeded({ livePanel: "one" });
      const shown = await render(client, mockAgentWorkThreads.shopping);
      return { client, shown, stop: button(shown, "Stop ChatGPT") };
    },
  },
);
