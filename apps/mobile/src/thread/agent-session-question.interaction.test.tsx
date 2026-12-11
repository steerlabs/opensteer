// @vitest-environment happy-dom
import {
  MockHostClient,
  mockAgentQuestionRequestId,
  mockConnectedAgents,
} from "@opensteer/client/mock";
import type { AgentConnection } from "@opensteer/protocol";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("./app-card.js", () => ({ AppCard: () => null }));
vi.mock("./attachment-views.js", async () => ({
  TranscriptHostClientContext: (await import("react")).createContext(null),
}));

/*
 * The question a connected agent asked, answered on the phone with the card every task uses:
 * what a tap sends is the real Request, its reviewed revision and the chosen answer.
 */
vi.mock("react-native", () => ({
  AccessibilityInfo: { announceForAccessibility: vi.fn(async () => undefined) },
  ActivityIndicator: () => <span>Spinner</span>,
  AppState: { addEventListener: () => ({ remove: () => undefined }), currentState: "active" },
  Platform: { OS: "ios", Version: "26", select: (options: { ios?: unknown }) => options.ios },
  PixelRatio: { get: () => 2, getFontScale: () => 1, roundToNearestPixel: (n: number) => n },
  Pressable: (props: {
    accessibilityLabel?: string;
    accessibilityRole?: string;
    children?: ReactNode | ((state: { pressed: boolean }) => ReactNode);
    disabled?: boolean;
    onPress?: () => void;
  }) => (
    <button aria-label={props.accessibilityLabel} disabled={props.disabled} onClick={props.onPress}>
      {typeof props.children === "function" ? props.children({ pressed: false }) : props.children}
    </button>
  ),
  I18nManager: { isRTL: false },
  ScrollView: (props: { children?: ReactNode }) => <div>{props.children}</div>,
  StyleSheet: { create: (styles: object) => styles, hairlineWidth: 1, flatten: (s: unknown) => s },
  TextInput: (props: { accessibilityLabel?: string; value: string }) => (
    <textarea aria-label={props.accessibilityLabel} readOnly value={props.value} />
  ),
  useWindowDimensions: () => ({ fontScale: 1, height: 800, width: 390 }),
  View: (props: { children?: ReactNode; testID?: string }) => (
    <div data-testid={props.testID}>{props.children}</div>
  ),
}));
vi.mock("react-native-reanimated", () => ({
  default: { View: (props: { children?: ReactNode }) => <div>{props.children}</div> },
}));
vi.mock("../ui/motion.js", () => ({ appear: undefined, exit: undefined }));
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
vi.mock("./transcript.js", () => ({
  StepHead: (props: { head: { label: string } }) => <p>{props.head.label}</p>,
}));
// The pane keeps off the bar and the screen's edges; here they take no room.
vi.mock("@react-navigation/elements", () => ({ useHeaderHeight: () => 0 }));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaFrame: () => ({ height: 800, width: 390, x: 0, y: 0 }),
  useSafeAreaInsets: () => ({ bottom: 0, left: 0, right: 0, top: 0 }),
}));
vi.mock(
  "../platform/attachment-draft-files.js",
  () => import("../../test-support/answer-file-platform.js"),
);
vi.mock(
  "./composer-menu.js",
  async () => (await import("../../test-support/answer-file-platform.js")).composerMenu,
);
vi.mock("../ui/composer-editor.js", () => import("../ui/composer-editor.fake.js"));
vi.mock("expo-haptics", () => ({
  ImpactFeedbackStyle: { Heavy: "heavy", Medium: "medium" },
  NotificationFeedbackType: { Error: "error", Success: "success", Warning: "warning" },
  impactAsync: vi.fn(async () => undefined),
  notificationAsync: vi.fn(async () => undefined),
  selectionAsync: vi.fn(async () => undefined),
}));
vi.mock(
  "../ui/action-line.js",
  async () => (await import("../../test-support/action-line-mocks.js")).actionLine,
);
vi.mock(
  "../ui/placeholder.js",
  async () => (await import("../../test-support/action-line-mocks.js")).placeholder,
);
vi.mock("../ui/ai-sharing.js", () => import("../../test-support/ai-sharing.js"));
vi.mock("../client/mobile-client.js", () => ({
  operationDetail: (_reason: unknown, fallback: string) => fallback,
}));
vi.mock("./password-approval-auth.js", () => ({
  authenticatePasswordApproval: vi.fn(async () => true),
}));
vi.mock("../ui/primitives.js", () => ({
  AppText: (props: { children?: ReactNode }) => <span>{props.children}</span>,
  StatusDot: () => null,
}));
vi.mock("../ui/symbol.js", () => ({ Symbol: () => null }));
vi.mock("../ui/task-mark.js", () => ({ TaskMark: () => null }));
vi.mock("../markdown/markdown.js", () => ({
  Markdown: ({ text }: { text: string }) => <p>{text}</p>,
}));
const navigation = vi.hoisted(() => ({ navigate: vi.fn() }));
vi.mock("../navigation-ref.js", () => ({
  pushSubagent: vi.fn(),
  navigationRef: { isReady: () => true, navigate: navigation.navigate },
}));
vi.mock("./asker-byline.js", () => ({ AskerByline: () => null, useRequestAsker: () => null }));
vi.mock("./request-card.js", () => ({
  arrivalGuardMs: 450,
  RequestCard: () => null,
  WaitingMenu: () => null,
}));
vi.mock("../screens/external-agent-mark.js", () => ({ ExternalAgentMark: () => null }));
vi.mock("../ui/composer-action.js", () => ({
  ComposerAction: (props: { label: string; onPress: () => void }) => (
    <button aria-label={props.label} onClick={props.onPress}>
      {props.label}
    </button>
  ),
}));
vi.mock("../tabs/viewer-open.js", () => ({ useShowTab: () => vi.fn() }));
vi.mock("../ui/mobile-client-context.js", async (actual) => ({
  ...(await actual<typeof import("../ui/mobile-client-context.js")>()),
  useMobileClient: () => ({ drafts: {} }),
}));

const { AgentSessionPane } = await import("./agent-session.js");
const { useSessionTask } = await import("./agent-session-hooks.js");
const { resetRequestSessionsForTests } = await import("./request-session.js");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
let host: MockHostClient | undefined;
afterEach(() => {
  act(() => root?.unmount());
  host?.dispose();
  resetRequestSessionsForTests();
  vi.useRealTimers();
  document.body.replaceChildren();
});

function Pane(props: { readonly client: MockHostClient; readonly threadId: string }) {
  const view = useSessionTask(props.client, props.threadId);
  return view === null ? null : (
    <AgentSessionPane
      deploymentId="dep_mock"
      hostClient={props.client}
      threadId={props.threadId}
      title="t"
      view={view}
    />
  );
}

async function open(
  choices: readonly string[],
  /** What Claude, who asks, holds: everything in the seeded preview. */
  grant?: NonNullable<AgentConnection["grant"]>,
) {
  host = new MockHostClient({
    latencyMs: 0,
    connections: mockConnectedAgents("seeded").connections.map((connection) =>
      grant && connection.label === "Claude" ? { ...connection, grant } : connection,
    ),
  });
  host.mockAgentWork({ question: true, questionChoices: choices });
  const threadId = host
    .getSnapshot()
    .threads.find(({ title }) => title === "Find flights to Lisbon")!.id;
  const dispatch = vi.spyOn(host, "dispatch");
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root!.render(<Pane client={host!} threadId={threadId} />));
  await vi.waitFor(() =>
    expect(container.textContent).toContain(
      "External agent Claude asks in “\u2068Find flights to Lisbon\u2069”",
    ),
  );
  // Past the moment a card ignores taps for, having just arrived under a thumb.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() + 1_000);
  return { container, dispatch };
}

const press = async (container: HTMLElement, label: string) => {
  const target = [...container.querySelectorAll("button")].find(
    (item) => item.textContent === label || item.getAttribute("aria-label")?.startsWith(label),
  );
  if (!target) throw new Error(`No control named ${label}`);
  await act(async () => {
    target.click();
    await Promise.resolve();
  });
};

describe("a connected agent's question, answered on the phone", () => {
  it("draws allow and deny as the agent's own answers and sends the one tapped", async () => {
    const { container, dispatch } = await open(["allow", "deny"]);
    expect(container.textContent).not.toContain("Allow once");
    expect(container.textContent).not.toContain("Don’t allow");
    await press(container, "deny");
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalled());
    const sent = dispatch.mock.calls.find(([command]) => command.type === "request.respond")![0];
    expect(sent).toMatchObject({
      type: "request.respond",
      requestId: mockAgentQuestionRequestId,
      expectedRevision: expect.any(String),
      response: { kind: "form", answers: { question_1: ["deny"] } },
    });
  });

  it("dismisses as a decline, never as an answer", async () => {
    const { container, dispatch } = await open(["Done", "Unable to do it"]);
    await press(container, "Dismiss");
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalled());
    const sent = dispatch.mock.calls.find(([command]) => command.type === "request.respond")![0];
    expect(sent).toMatchObject({
      requestId: mockAgentQuestionRequestId,
      expectedRevision: expect.any(String),
      response: { kind: "external", value: { decision: "declined" } },
    });
  });

  it("offers to share something with an agent that holds chosen things, opening its page", async () => {
    const share = (container: HTMLElement) =>
      [...container.querySelectorAll("button")].find((item) =>
        item.textContent?.startsWith("Share something with"),
      );
    const everything = await open(["Done", "Unable to do it"]);
    // Claude holds everything: there is nothing more to give it.
    expect(share(everything.container)).toBeUndefined();
    act(() => root?.unmount());
    host?.dispose();
    const { container } = await open(["Done", "Unable to do it"], {
      scope: "selected",
      tasks: false,
      resources: [],
    });
    await vi.waitFor(() => expect(share(container)).toBeDefined());
    expect(share(container)!.textContent).toBe("Share something with Claude");
    await act(async () => {
      share(container)!.click();
      await Promise.resolve();
    });
    await vi.waitFor(() =>
      expect(navigation.navigate).toHaveBeenCalledWith("ConnectedAgent", {
        deploymentId: "dep_mock",
        connectionId: mockConnectedAgents("seeded").connections.find(
          ({ label }) => label === "Claude",
        )!.id,
      }),
    );
  });
});
