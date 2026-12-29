// @vitest-environment happy-dom
import { HttpHostClient } from "@opensteer/client/host";
import { MockHostClient, MockPersonalHost, type MockPersonalSocket } from "@opensteer/client/mock";
import { createId } from "@opensteer/core";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("react-native", () => ({
  Alert: { alert: vi.fn() },
  FlatList: ({
    data,
    ListEmptyComponent,
    ListFooterComponent,
    ListHeaderComponent,
    renderItem,
  }: {
    readonly data?: readonly unknown[] | null;
    readonly ListEmptyComponent?: ReactNode;
    readonly ListFooterComponent?: ReactNode;
    readonly ListHeaderComponent?: ReactNode;
    readonly renderItem?: (info: { readonly item: unknown; readonly index: number }) => ReactNode;
  }) => (
    <div>
      {ListHeaderComponent}
      {data && data.length > 0 && renderItem
        ? data.map((item, index) => <div key={index}>{renderItem({ item, index })}</div>)
        : ListEmptyComponent}
      {ListFooterComponent}
    </div>
  ),
  Platform: { OS: "ios", Version: 18, select: (v: Record<string, unknown>) => v.ios ?? v.default },
  Pressable: ({
    children,
    onPress,
  }: {
    readonly children?: ReactNode;
    readonly onPress?: () => void;
  }) => (
    <button onClick={onPress} type="button">
      {typeof children === "function"
        ? (children as (state: { pressed: boolean }) => ReactNode)({ pressed: false })
        : children}
    </button>
  ),
  StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 1 },
  View: ({ children }: { readonly children?: ReactNode }) => <div>{children}</div>,
}));

vi.mock("react-native-reanimated", () => ({
  default: { View: ({ children }: { readonly children?: ReactNode }) => <div>{children}</div> },
  useAnimatedStyle: () => ({}),
  useSharedValue: (value: number) => ({ value }),
  withTiming: (value: number) => value,
}));

vi.mock("@react-navigation/elements", () => ({ useHeaderHeight: () => 44 }));

vi.mock("@react-navigation/native", async () => {
  const { useEffect } = await import("react");
  const navigation = { dispatch: vi.fn(), navigate: vi.fn(), setParams: vi.fn() };
  return {
    StackActions: {
      pop: vi.fn(() => ({ type: "POP" })),
      push: vi.fn((name: string, params: object) => ({ payload: { name, params }, type: "PUSH" })),
    },
    useFocusEffect: (effect: () => void | (() => void)) => useEffect(effect, [effect]),
    useIsFocused: () => true,
    useNavigation: () => navigation,
  };
});

vi.mock("../ui/pop-up.js", () => {
  const popUps = { failed: vi.fn(), show: vi.fn(() => () => undefined) };
  return { usePopUps: () => popUps };
});

vi.mock("../ui/action-line.js", () => ({
  ActionLine: ({
    line,
  }: {
    readonly line: {
      readonly text: string;
      readonly link?: { readonly label: string; readonly onPress: () => void };
    };
  }) => (
    <div>
      <span>{line.text}</span>
      {line.link ? (
        <button onClick={line.link.onPress} type="button">
          {line.link.label}
        </button>
      ) : null}
    </div>
  ),
}));

vi.mock("../ui/client-feedback.js", () => {
  const action = { line: null, run: vi.fn() };
  return {
    issueLine: (
      issue: { readonly resource?: string },
      key: string,
      link?: { readonly label: string; readonly onPress: () => void },
    ) => ({
      key,
      text: issue.resource ? `Couldn't load ${issue.resource}.` : "Failed.",
      tone: "muted" as const,
      ...(link ? { link } : {}),
    }),
    useScreenAction: () => action,
  };
});

vi.mock("../ui/connection-gate.js", () => ({ ConnectionGate: () => null }));
vi.mock("../ui/route-gate.js", () => ({ ConnectionRouteGate: () => null }));
vi.mock("../ui/unavailable-state.js", () => ({ UnavailableState: () => <div>Unavailable</div> }));
vi.mock("./message-delivery.js", async () => {
  const { createContext } = await import("react");
  return { MessageDeliveryContext: createContext(null) };
});
vi.mock("./use-delivery-controls.js", () => {
  const controls = {};
  return { useDeliveryControls: () => controls };
});
vi.mock("../tabs/viewer-open.js", () => {
  const openPlace = vi.fn();
  const showTab = vi.fn();
  return { useOpenPlace: () => openPlace, useShowTab: () => showTab };
});
vi.mock("../ui/mobile-client-context.js", () => {
  const mobile = { drafts: { writeDraftQuote: vi.fn(async () => undefined) } };
  return { useMobileClient: () => mobile };
});
vi.mock("../ui/foreground.js", () => ({ useAppForeground: () => true }));
vi.mock("../ui/notifications-context.js", () => {
  const notifications = {
    enterView: () => () => undefined,
    readingLatest: () => undefined,
  };
  return { useMobileNotifications: () => notifications };
});
vi.mock("../ui/primitives.js", () => ({
  AppText: ({ children }: { readonly children?: ReactNode }) => <span>{children}</span>,
  DisplayTitle: ({ children }: { readonly children?: ReactNode }) => <h1>{children}</h1>,
}));
vi.mock("../ui/symbol.js", () => ({ Symbol: () => null }));
vi.mock("../ui/in-front.js", () => ({ useInFront: () => true }));
vi.mock("../ui/pane.js", () => ({ usePaneInView: () => true }));
vi.mock("../ui/screen.js", () => {
  const insets = { paddingLeft: 0, paddingRight: 0 };
  return { useCenteredContentInsets: () => insets };
});
vi.mock("./task-line.js", async () => {
  const { createContext } = await import("react");
  return { TaskScopeContext: createContext(null), ThreadMark: () => null };
});
vi.mock("./task-status.js", () => {
  const emptyOutcomes = new Map();
  return {
    sameTaskHeading: () => true,
    sameTaskOutcomes: () => true,
    TaskOutcomeLine: () => null,
    taskHeading: () => null,
    taskOutcomes: () => emptyOutcomes,
  };
});
vi.mock("./waiting-questions.js", () => ({ WaitingQuestions: () => null }));
vi.mock("./surface-chips.js", async () => {
  const { createContext } = await import("react");
  return {
    TranscriptAppTabsContext: createContext(null),
    TranscriptSurfacesContext: createContext(null),
  };
});
vi.mock("./attachment-views.js", async () => {
  const { createContext } = await import("react");
  return { TranscriptHostClientContext: createContext(null) };
});
vi.mock("./composer.js", () => ({ Composer: () => null }));
vi.mock("./conversation-links.js", () => ({
  ConversationLinksProvider: ({ children }: { readonly children?: ReactNode }) => children,
}));
vi.mock("../markdown/reference-navigation.js", () => ({
  PersonalReferenceProvider: ({ children }: { readonly children?: ReactNode }) => children,
}));
vi.mock("../shell/tab-dock-room.js", () => ({ useTabDockYield: () => undefined }));
vi.mock("./composer-dock.js", () => {
  const menu = { held: false, settle: vi.fn() };
  return {
    ComposerDockLayout: ({
      children,
      dock,
    }: {
      readonly children: (clearance: number) => ReactNode;
      readonly dock: ReactNode;
    }) => (
      <div>
        {children(0)}
        {dock}
      </div>
    ),
    ComposerDockRow: ({ children }: { readonly children?: ReactNode }) => <div>{children}</div>,
    DockScrollView: ({ children }: { readonly children?: ReactNode }) => <div>{children}</div>,
    OverDock: ({ children }: { readonly children?: ReactNode }) => <div>{children}</div>,
    useComposerMenu: () => menu,
  };
});
vi.mock("./agent-mark.js", () => ({
  AgentEngine: ({ children }: { readonly children?: ReactNode }) => children,
}));
vi.mock("./subagent-rows.js", async () => {
  const { createContext } = await import("react");
  return {
    AgentListNestedContext: createContext(false),
    AgentMemoryContext: createContext(new Map()),
  };
});
vi.mock("./running-now.js", () => ({ RunningNowCapsule: () => null, useDockCrowded: () => false }));
vi.mock("./task-list-card.js", () => ({ TaskListCard: () => null }));
vi.mock("./floating-working-control.js", () => ({
  DockStatusRow: () => null,
  FloatingJumpControl: () => null,
}));
vi.mock("./run-page.js", () => ({ RunPageSlot: () => null }));
vi.mock("../ui/scroll-edge.js", () => ({
  ScrollEdgeSurface: ({ children }: { readonly children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("./passwords-suggestion.js", () => ({ PasswordsSuggestion: () => null }));
vi.mock("./waiting-edit.js", () => {
  const editing = { edit: null };
  return { useWaitingEdit: () => editing };
});
vi.mock("./waiting-dock.js", () => ({ WaitingEditBar: () => null }));
vi.mock("./earlier-button.js", () => ({ EarlierMessages: () => null }));
vi.mock("./answer-pill.js", () => ({ AnswerPill: () => null }));
vi.mock("./waiting-inputs.js", () => ({ WaitingInputs: () => null }));
vi.mock("../ui/motion.js", () => ({ duration: { enter: 150 }, enter: {}, exit: {} }));
vi.mock("../ui/pill-metrics.js", () => ({ pillRowClearance: 0 }));
vi.mock("./computer-use-line.js", async () => {
  const { createContext } = await import("react");
  return {
    TranscriptComputersContext: createContext(null),
    computerLine: () => null,
    useKeptComputerStop: () => null,
  };
});
vi.mock("../voice/controls.js", () => ({ VoiceDock: () => null }));
vi.mock("../voice/workspace-items.js", () => {
  const publish = () => undefined;
  return {
    transcriptReferences: () => [],
    useWorkspaceItems: () => publish,
  };
});
vi.mock("../voice/start-bar.js", () => ({ VoiceStartBar: () => null }));
vi.mock("../voice/use-voice-value.js", () => ({
  useVoiceAskedRequest: () => null,
  useVoiceOn: () => false,
}));
vi.mock("./settings/settings-controller.js", () => ({ settingsDisabledReason: () => null }));
vi.mock("./transcript.js", () => ({
  TranscriptGroupRow: ({ group }: { readonly group: { readonly key: string } }) => (
    <div>{group.key}</div>
  ),
  WorkingIndicator: () => null,
  replyActivityKeys: () => new Map(),
  transcriptSpacing: () => 0,
}));
vi.mock("../lib/use-list-scrolling.js", () => {
  const scrolling = {
    dragging: { current: false },
    onScroll: () => undefined,
    onScrollBeginDrag: () => undefined,
    onScrollEndDrag: () => undefined,
    onTouchCancel: () => undefined,
  };
  return { useListScrolling: () => scrolling };
});
vi.mock("./bubble.js", () => ({ bubble: { gap: 4, groupGap: 12 } }));
vi.mock("./thread-mutation-registry.js", () => {
  const mutation = { gate: {}, owner: null };
  return { useThreadMutation: () => mutation };
});
vi.mock("../company/company-lazy.js", () => ({ CompanyHeldNotice: () => null }));
vi.mock("./usage-notice.js", () => ({ UsageNotice: () => null }));
vi.mock("./composer-notice.js", () => ({
  ComposerNotice: ({ children }: { readonly children?: ReactNode }) => <div>{children}</div>,
  ComposerOutcome: ({
    line,
  }: {
    readonly line: {
      readonly text: string;
      readonly link?: { readonly label: string; readonly onPress: () => void };
    };
  }) => (
    <div>
      <span>{line.text}</span>
      {line.link ? (
        <button onClick={line.link.onPress} type="button">
          {line.link.label}
        </button>
      ) : null}
    </div>
  ),
  useMainComputerNotice: () => null,
}));

const { ThreadPane } = await import("./thread-pane.js");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | undefined;
const disposers: (() => void)[] = [];

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  for (const dispose of disposers.splice(0)) dispose();
  document.body.replaceChildren();
});

function createConnectedThread() {
  const seed = new MockHostClient({ latencyMs: 0, places: "absent" });
  const host = new MockPersonalHost(seed);
  const threadId = seed.getSnapshot().threads[0]!.id;
  const deploymentId = seed.getSnapshot().deploymentId!;
  let activeSocket: MockPersonalSocket | undefined;
  const client = new HttpHostClient({
    baseUrl: "http://fixture",
    webSocketFactory: () => {
      const socket = host.connect();
      activeSocket = socket;
      return socket;
    },
    fetch: host.fetch,
  });
  disposers.push(() => {
    client.dispose();
    host.dispose();
    seed.dispose();
  });
  return {
    client,
    deploymentId,
    threadId,
    async reconnect() {
      const before = client.connection.getSnapshot().readyRevision;
      await act(async () => {
        activeSocket?.close();
        client.connection.retry();
      });
      await vi.waitFor(() => {
        expect(client.connection.getSnapshot().readyRevision).toBeGreaterThan(before);
        expect(client.getThreadTranscript(threadId)?.getSnapshot().synchronized).toBe(true);
      });
    },
  };
}

it("retries a failed anchored message load when the connection recovers", async () => {
  const fixture = createConnectedThread();
  const targetMessageId = createId("message");
  const loadEarlier = vi
    .spyOn(fixture.client, "loadEarlierTranscript")
    .mockRejectedValueOnce(new Error("network drop"))
    .mockResolvedValueOnce(true);

  await fixture.client.load();
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <ThreadPane
        deploymentId={fixture.deploymentId}
        hostClient={fixture.client}
        messageId={targetMessageId}
        onAnchorReleased={() => undefined}
        onGone={() => undefined}
        onHeader={() => undefined}
        onOpenThread={() => undefined}
        requestId={null}
        threadId={fixture.threadId}
      />,
    );
  });

  await vi.waitFor(() => {
    expect(loadEarlier).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("Couldn't load that update.");
  });
  expect(loadEarlier).toHaveBeenCalledWith(fixture.threadId, { throughItemId: targetMessageId });

  await fixture.reconnect();

  await vi.waitFor(() => expect(loadEarlier).toHaveBeenCalledTimes(2), { timeout: 500 });
  expect(loadEarlier).toHaveBeenLastCalledWith(fixture.threadId, {
    throughItemId: targetMessageId,
  });
});

it("retries an interrupted anchored message load that resolved false once resynchronized", async () => {
  const fixture = createConnectedThread();
  const targetMessageId = createId("message");
  const loadEarlier = vi
    .spyOn(fixture.client, "loadEarlierTranscript")
    .mockResolvedValueOnce(false)
    .mockResolvedValueOnce(true);

  await fixture.client.load();
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <ThreadPane
        deploymentId={fixture.deploymentId}
        hostClient={fixture.client}
        messageId={targetMessageId}
        onAnchorReleased={() => undefined}
        onGone={() => undefined}
        onHeader={() => undefined}
        onOpenThread={() => undefined}
        requestId={null}
        threadId={fixture.threadId}
      />,
    );
  });

  await vi.waitFor(() => expect(loadEarlier).toHaveBeenCalledTimes(1));

  await fixture.reconnect();

  await vi.waitFor(() => expect(loadEarlier).toHaveBeenCalledTimes(2), { timeout: 500 });
});
