// @vitest-environment happy-dom
import type { ClientConnection, ClientConnectionState } from "@opensteer/client/connections";
import type { DeploymentId } from "@opensteer/core";
import { act, type ComponentType, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DeploymentRow } from "../client/deployment-rows.js";

/*
 * Every route sheet that needs its computer, before it has one and after another is open, and the
 * sheets whose contents this phone never keeps. What can go wrong: a sheet says its computer is
 * no longer open when only the signal went; it draws nothing at all, or a placeholder that never
 * ends; it has no Close; or it says nothing can be done where Try again would do it.
 */

const deploymentId = "dep_00000000-0000-4000-8000-000000000001" as DeploymentId;
const row: DeploymentRow = {
  accountManaged: true,
  deploymentId,
  kindLabel: "Mac",
  name: "Studio Mac",
  origin: "https://studio.example",
  sessionFailure: null,
  signIn: null,
  status: "connected",
  verification: null,
};

const navigation = vi.hoisted(() => ({
  addListener: () => () => undefined,
  canGoBack: () => true,
  dispatch: vi.fn(),
  getState: () => ({ index: 1, routes: [{ key: "page" }, { key: "sheet" }] }),
  goBack: vi.fn(),
  isFocused: () => true,
  navigate: vi.fn(),
}));
const mobile = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  return {
    listeners,
    state: {
      rows: [] as unknown[],
      selection: {
        deploymentId: null as string | null,
        hostClient: null as unknown,
        row: null as unknown,
        session: null as unknown,
      },
    },
  };
});
const tabs = vi.hoisted(() => ({ held: false, syncing: true }));
const plugin = vi.hoisted(() => ({
  read: { error: null as null | { code: string }, plugin: null as unknown, retry: vi.fn() },
}));

/** A module whose every export draws nothing: what a sheet shows once it has its computer. */
const hollow = vi.hoisted(
  () => () =>
    new Proxy(
      {},
      {
        get: (_target, key) => (key === "then" || key === "__esModule" ? undefined : () => null),
        has: () => true,
      },
    ),
);

vi.mock("react-native", async () => {
  const { reactNative } = await import("../../test-support/tab-screen-mocks.js");
  return {
    ...reactNative,
    AppState: { addEventListener: () => ({ remove: () => undefined }), currentState: "active" },
    Linking: { openURL: vi.fn(async () => true) },
  };
});
vi.mock("@react-navigation/native", () => ({
  CommonActions: {},
  StackActions: {},
  useFocusEffect: () => undefined,
  useIsFocused: () => true,
  useNavigation: () => navigation,
}));
vi.mock("@react-navigation/elements", async () => ({
  HeaderHeightContext: (await import("react")).createContext<number | undefined>(undefined),
}));
vi.mock("@opensteer/client/react", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useHostSelector: () => false,
  usePlugin: () => plugin.read,
  useTabsSyncing: () => tabs.syncing,
}));
vi.mock("@opensteer/mobile-selectable-text", hollow);
vi.mock("expo-clipboard", hollow);
vi.mock("expo-haptics", hollow);
vi.mock("react-native-gesture-handler", hollow);
vi.mock("react-native-keyboard-controller", hollow);
vi.mock("react-native-reanimated", () => ({
  default: { View: () => null },
  Easing: { bezier: () => null },
  ReduceMotion: {},
}));
vi.mock("react-native-safe-area-context", async () => {
  const { createContext } = await import("react");
  return {
    SafeAreaInsetsContext: createContext(null),
    useSafeAreaFrame: () => ({ height: 844, width: 390, x: 0, y: 0 }),
    useSafeAreaInsets: () => ({ bottom: 0, left: 0, right: 0, top: 0 }),
  };
});
vi.mock("react-native-worklets", hollow);
vi.mock("../theme.js", async () => (await import("../../test-support/tab-screen-mocks.js")).theme);
vi.mock("../client/mobile-client.js", hollow);
vi.mock("../navigation-ref.js", () => ({ resetToDeployments: vi.fn() }));
vi.mock("../top-level.js", hollow);
vi.mock("../ui/mobile-client-context.js", async () => {
  const { useSyncExternalStore } = await import("react");
  const subscribe = (listener: () => void) => {
    mobile.listeners.add(listener);
    return () => void mobile.listeners.delete(listener);
  };
  const read = () => mobile.state;
  return {
    useMobileClient: () => ({ getSnapshot: read, retrySelection: vi.fn(), subscribe }),
    useMobileSelector: (select: (state: unknown) => unknown) =>
      select(useSyncExternalStore(subscribe, read, read)),
    useMobileState: () => useSyncExternalStore(subscribe, read, read),
  };
});
vi.mock("../ui/primitives.js", async () => ({
  ...(await import("../../test-support/tab-screen-mocks.js")).primitives,
  DisplayTitle: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
  monoFontFamily: "monospace",
}));
vi.mock("../ui/sheet-bar.js", () => import("../../test-support/sheet-bar-mock.js"));
// The gate as its words and buttons, which is all a person has to go on.
vi.mock("../ui/connection-gate.js", () => {
  type Button = { label: string; onPress: () => void } | null | undefined;
  return {
    ConnectionGate: (props: {
      title: string | null;
      detail: string;
      primary?: Button;
      secondary?: Button;
    }) => (
      <section data-testid="gate">
        {props.title === null ? null : <h2>{props.title}</h2>}
        <p>{props.detail}</p>
        {[props.primary, props.secondary].map((button) =>
          button ? (
            <button key={button.label} onClick={button.onPress}>
              {button.label}
            </button>
          ) : null,
        )}
      </section>
    ),
  };
});
vi.mock("../ui/shell-gate.js", () => ({ useShellGate: () => undefined }));
vi.mock("../ui/cant-wake.js", hollow);
vi.mock("../updates/use-app-updates.js", () => ({
  useAppUpdates: () => null,
  useUpdateAction: () => null,
}));
vi.mock("../ui/pane.js", () => ({
  useContentInsets: () => ({ bottom: 0, left: 0, right: 0, top: 0 }),
}));
vi.mock("../ui/screen.js", () => ({
  Screen: ({ children }: { children?: ReactNode }) => <main>{children}</main>,
  useCenteredContentInsets: () => ({}),
  useGutter: () => 16,
  useListContentInsets: () => ({}),
  useReadingColumn: () => ({}),
}));
vi.mock("../ui/motion.js", hollow);
vi.mock("../ui/toast.js", hollow);
vi.mock("../ui/fit-sheet.js", async () => {
  const { createContext } = await import("react");
  return { SheetWindow: createContext(null), useFitSheetHeight: () => 800 };
});
vi.mock("../ui/symbol.js", hollow);
vi.mock("../ui/placeholder.js", () => ({ PlaceholderRows: () => <i data-testid="placeholder" /> }));
vi.mock(
  "../ui/action-line.js",
  async () => (await import("../../test-support/action-line-mocks.js")).actionLine,
);
vi.mock("./gate-asleep-line.js", hollow);
vi.mock("./deployment-recovery.js", () => ({
  deploymentRecoveryLabel: () => "Sign in",
  runDeploymentRecovery: vi.fn(),
}));
vi.mock("./use-deployment-update.js", hollow);
vi.mock("./deployment-update.js", hollow);
vi.mock("../iphone-apps/context.js", () => ({ useOptionalIphoneApps: () => null }));
vi.mock("../phone-setup/removed-view.js", hollow);
vi.mock("../thread/task-preview.js", () => ({
  TaskPreview: () => null,
  usePreviewLink: () => ({ offered: false, open: () => false, view: null }),
}));
vi.mock("../markdown/markdown.js", () => ({
  Markdown: ({ text }: { text: string }) => <p>{text}</p>,
}));
// What each sheet draws once it has its computer is its own test's to check.
vi.mock("../markdown/asset-image.js", hollow);
vi.mock("../browser/place-agents.js", hollow);
vi.mock("../browser/place-agent-row.js", hollow);
vi.mock("../computers/here-device.js", hollow);
vi.mock("../computers/computer-app-approval.js", hollow);
vi.mock("../tabs/tab-list.js", () => ({ TabList: () => <div data-testid="tab-list" /> }));
vi.mock("../tabs/use-tabs.js", () => ({
  useTabsHeld: () => tabs.held,
  useTaskTabScope: () => ({ matches: null, task: null }),
}));
vi.mock("../tabs/viewer-open.js", hollow);
vi.mock("../thread/agent-mark.js", hollow);
vi.mock("../thread/agent-ground.js", hollow);
vi.mock("../thread/running-now.js", hollow);
vi.mock("../thread/subagent-rows.js", hollow);
vi.mock("../thread/task-line.js", hollow);
vi.mock("../thread/place-row.js", hollow);
vi.mock("../thread/reply-places.js", hollow);
vi.mock("../thread/tab-source.js", hollow);
vi.mock("../thread/transcript.js", hollow);
vi.mock("../thread/screen-showing.js", hollow);
vi.mock("../thread/node-watch.js", hollow);
vi.mock("../thread/attachment-views.js", hollow);
vi.mock("../thread/first-message.js", hollow);
vi.mock("../thread/settings/model-picker-view.js", hollow);
vi.mock("../thread/unified-request-body.js", hollow);
vi.mock("../thread/plugin-request-body.js", hollow);
vi.mock("../thread/waiting-questions.js", hollow);
vi.mock("../thread/composer-menu.js", hollow);
vi.mock("../thread/answer-pill.js", hollow);
vi.mock("../thread/asker-byline.js", hollow);
vi.mock("../thread/answered-question.js", hollow);
vi.mock("../thread/request-answers.js", hollow);
vi.mock("../thread/access-receipt.js", hollow);
vi.mock("../threads/task-row.js", hollow);
vi.mock("../ui/task-mark.js", hollow);
vi.mock("../browser/chrome-sign-in-parts.js", hollow);
vi.mock("./agent-row.js", hollow);
vi.mock("./connect-agent-flow.js", hollow);
vi.mock("./profile-home-menu.js", hollow);
vi.mock("./native-settings-page.js", () => ({
  NativeSettingsPage: () => <div data-testid="share-page" />,
}));
vi.mock("./plugin-share-sections.js", () => ({
  usePluginShareSections: () => ({ overlay: null, sections: [] }),
}));
vi.mock("./use-account-sign-in.js", hollow);
vi.mock("../voice/workspace-items.js", hollow);
vi.mock("./new-tab-library.js", hollow);
vi.mock("./new-tab-places.js", hollow);
vi.mock("../omnibox/use-omnibox.js", hollow);
vi.mock("../omnibox/search-results.js", hollow);
vi.mock("../omnibox/search-start-page.js", hollow);
vi.mock("../omnibox/omnibox-field.js", hollow);
vi.mock("../omnibox/browse-with.js", hollow);
vi.mock("../browser/toolbar.js", hollow);
vi.mock("../browser/place-bar.js", hollow);
vi.mock("../browser/opening-viewport.js", hollow);

const { PlaceAgentsScreen } = await import("../browser/place-agents-sheet.js");
const { ArrangeTasksScreen } = await import("../threads/arrange-tasks-sheet.js");
const { QuietlyMovedScreen } = await import("../threads/quietly-moved-sheet.js");
const { AgentsScreen } = await import("./agents.js");
const { AppShareScreen } = await import("./app-share-sheet.js");
const { BrowserSearchScreen } = await import("./browser-search.js");
const { BrowserTabsScreen } = await import("./browser-tabs.js");
const { ConversationActivityScreen } = await import("./conversation-activity.js");
const { MessageHistoryScreen } = await import("./message-history.js");
const { ReplyPlacesScreen } = await import("./reply-places.js");
const { RunningNowScreen } = await import("./running-now.js");
const { ThreadFindScreen } = await import("./thread-find.js");
const { NewThreadScreen, ThreadSettingsScreen } = await import("./thread-settings.js");
const { ThreadStepScreen } = await import("./thread-step.js");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  navigation.goBack.mockReset();
  open(null);
  tabs.held = false;
  tabs.syncing = true;
  plugin.read = { error: null, plugin: null, retry: vi.fn() };
});

/** A connection a test moves, and the retry its gate asks for. */
function controlled(phase: ClientConnectionState["phase"]) {
  const listeners = new Set<() => void>();
  const offline = { code: "connection", reason: "offline" } as const;
  const at = (next: ClientConnectionState["phase"]): ClientConnectionState => ({
    epoch: 1,
    issue: next === "ready" ? null : offline,
    lastConnectedAt: null,
    name: "Studio Mac",
    network: next === "ready" ? "online" : "offline",
    pathRevision: 0,
    phase: next,
    readyRevision: 0,
    route: null,
    scope: null,
    showInterruption: next !== "ready",
    target: "computer",
    trying: false,
    visibility: "foreground",
  });
  let state = at(phase);
  const retry = vi.fn();
  const connection = {
    getSnapshot: () => state,
    retry,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  } as unknown as ClientConnection;
  const move = async (next: ClientConnectionState["phase"]) => {
    state = at(next);
    await act(async () => {
      for (const listener of listeners) listener();
    });
  };
  return { connection, move, retry };
}

/** The phone's selection: this computer with or without its Host, another one, or none. */
function open(
  selection: { connection?: ClientConnection; deploymentId?: string; host?: unknown } | null,
): void {
  mobile.state = {
    rows: selection === null ? [] : [row],
    selection: {
      deploymentId: selection === null ? null : (selection.deploymentId ?? deploymentId),
      hostClient: selection?.host ?? null,
      row: selection === null ? null : row,
      session: selection?.connection === undefined ? null : { connection: selection.connection },
    },
  };
  act(() => {
    for (const listener of mobile.listeners) listener();
  });
}

async function render(element: ReactNode): Promise<HTMLElement> {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => root.render(element));
  return container;
}

function buttons(container: HTMLElement): (string | null)[] {
  return [...container.querySelectorAll("button")].map(
    (each) => each.getAttribute("aria-label") ?? each.textContent,
  );
}
function press(container: HTMLElement, label: string): void {
  const target = [...container.querySelectorAll("button")].find(
    (each) => (each.getAttribute("aria-label") ?? each.textContent) === label,
  );
  if (!target) throw new Error(`No ${label}: ${buttons(container).join(", ")}`);
  act(() => target.click());
}

const threadId = "thr_00000000-0000-4000-8000-000000000001";
const sheets: readonly (readonly [string, ComponentType<never>, object])[] = [
  ["Edit history", MessageHistoryScreen, { messageId: "msg_1", threadId }],
  ["Pages", ReplyPlacesScreen, { places: [], threadId }],
  ["Run details", ConversationActivityScreen, { threadId }],
  ["Find", ThreadFindScreen, { threadId }],
  ["Running now", RunningNowScreen, { threadId }],
  ["Step", ThreadStepScreen, { entryId: "step", threadId }],
  ["Connected agents", AgentsScreen, {}],
  ["AI", ThreadSettingsScreen, { threadId }],
  ["AI", NewThreadScreen, {}],
  ["Tabs", BrowserTabsScreen, { tabId: "tab_1" }],
  ["In this tab", PlaceAgentsScreen, { tabId: "tab_1" }],
  ["Share", AppShareScreen, { pluginId: "app_1" }],
  ["Arrange Tasks", ArrangeTasksScreen, {}],
  ["Moved to Done for you", QuietlyMovedScreen, {}],
];
const sheet = (Sheet: ComponentType<never>, params: object) => {
  const Drawn = Sheet as ComponentType<{ route: object }>;
  return <Drawn route={{ key: "sheet", params: { deploymentId, ...params } }} />;
};

describe.each(sheets)("the %s sheet without its computer", (title, Sheet, params) => {
  it("waits for the same computer, and never says it closed", async () => {
    const { connection } = controlled("recovering");
    open({ connection });
    const container = await render(sheet(Sheet, params));
    expect(container.querySelector('[data-testid="sheet-bar"] h1')?.textContent).toBe(title);
    expect(container.querySelector('[data-testid="gate"]')?.textContent).toContain(
      "You're offline",
    );
    expect(container.textContent).not.toMatch(/no longer|deleted|access/u);
    // The bar's Close is the one way out: no Back of the gate's own beside it.
    expect(buttons(container)).toEqual(["Close"]);
    press(container, "Close");
    expect(navigation.goBack).toHaveBeenCalledOnce();
  });

  it("says it is no longer open once another computer is, or this one left the phone", async () => {
    open({ deploymentId: "dep_00000000-0000-4000-8000-000000000002" });
    const container = await render(sheet(Sheet, params));
    const closed = () => {
      expect(container.textContent).toContain("This Opensteer is no longer open.");
      expect(container.querySelector('[data-testid="gate"]')).toBeNull();
      expect(buttons(container)).toEqual(["Close"]);
    };
    closed();
    open(null);
    closed();
  });
});

describe("Search without its computer", () => {
  it("gives way to the screen under it, which says what it waits for", async () => {
    const { connection } = controlled("recovering");
    open({ connection });
    const container = await render(sheet(BrowserSearchScreen as ComponentType<never>, {}));
    expect(container.textContent).toBe("");
    expect(navigation.goBack).toHaveBeenCalledOnce();
  });
});

describe("a sheet whose contents this phone never keeps", () => {
  it("offers one inline retry for edit history and preserves the page cursor", async () => {
    const { connection } = controlled("ready");
    const page = (revision: number, text: string) => ({
      hasMore: revision > 0,
      revisions: [
        {
          author: { kind: "human", displayName: "Alex", userId: "usr" },
          content: [{ text, type: "text" }],
          createdAt: "2026-11-14T12:00:00.000Z",
          deviceLabel: null,
          revision,
        },
      ],
    });
    const listMessageRevisions = vi
      .fn()
      .mockRejectedValueOnce(new Error("First page failed"))
      .mockResolvedValueOnce(page(1, "Book the ferry for Saturday"))
      .mockRejectedValueOnce(new Error("Earlier page failed"))
      .mockResolvedValueOnce(page(0, "Find a ferry"));
    open({
      connection,
      host: { connection, getSnapshot: () => ({ user: { id: "usr" } }), listMessageRevisions },
    });
    const container = await render(
      sheet(MessageHistoryScreen as ComponentType<never>, { messageId: "msg_1", threadId }),
    );
    expect(buttons(container)).toEqual(["Close", "Try again"]);
    expect(container.querySelector('[data-role="action-line"] button')?.textContent).toBe(
      "Try again",
    );
    await act(async () => press(container, "Try again"));
    expect(buttons(container)).toEqual(["Close", "Earlier versions"]);
    await act(async () => press(container, "Earlier versions"));
    expect(container.textContent).toContain("Book the ferry for Saturday");
    expect(container.textContent).toContain("Couldn't load earlier versions.");
    expect(buttons(container)).toEqual(["Close", "Earlier versions"]);
    await act(async () => press(container, "Earlier versions"));
    expect(container.textContent).toContain("2 versions");
    expect(container.textContent).toContain("Find a ferry");
    expect(buttons(container)).toEqual(["Close"]);
    expect(listMessageRevisions.mock.calls).toEqual([
      [threadId, "msg_1", undefined],
      [threadId, "msg_1", undefined],
      [threadId, "msg_1", 1],
      [threadId, "msg_1", 1],
    ]);
  });

  it("says a message's versions need a connection, tries again, and reads them once it is back", async () => {
    const { connection, move, retry } = controlled("recovering");
    const listMessageRevisions = vi.fn(async () => ({
      hasMore: false,
      revisions: [
        {
          author: { kind: "person", name: "Alex", userId: "usr" },
          content: [{ text: "Book the ferry", type: "text" }],
          createdAt: "2026-11-14T12:00:00.000Z",
          deviceLabel: null,
          revision: 0,
        },
      ],
    }));
    open({
      connection,
      host: { connection, getSnapshot: () => ({ user: { id: "usr" } }), listMessageRevisions },
    });
    const container = await render(
      sheet(MessageHistoryScreen as ComponentType<never>, { messageId: "msg_1", threadId }),
    );
    expect(container.textContent).toContain("You're offline");
    expect(container.textContent).toContain("aren't saved on this phone");
    expect(listMessageRevisions).not.toHaveBeenCalled();
    press(container, "Try again");
    expect(retry).toHaveBeenCalledOnce();
    await move("ready");
    expect(listMessageRevisions).toHaveBeenCalledOnce();
    expect(container.querySelector('[data-testid="gate"]')).toBeNull();
    expect(container.textContent).toContain("Book the ferry");
    // Read once, it stays through the next drop.
    await move("recovering");
    expect(container.querySelector('[data-testid="gate"]')).toBeNull();
    expect(container.textContent).toContain("Book the ferry");
  });

  it("waits for tabs it never received, and keeps the ones it holds", async () => {
    const { connection, move } = controlled("recovering");
    open({ connection, host: { connection } });
    const drawn = () => sheet(BrowserTabsScreen as ComponentType<never>, { tabId: "tab_1" });
    const container = await render(drawn());
    expect(container.textContent).toContain("You're offline");
    expect(container.querySelector('[data-testid="tab-list"]')).toBeNull();
    await move("ready");
    expect(container.querySelector('[data-testid="tab-list"]')).not.toBeNull();
    tabs.held = true;
    await move("recovering");
    expect(container.querySelector('[data-testid="tab-list"]')).not.toBeNull();
  });

  it("waits to read the app it shares, reads it again once the connection is back, then shows it", async () => {
    const { connection, move } = controlled("recovering");
    plugin.read = { error: { code: "read-failed" }, plugin: null, retry: vi.fn() };
    open({ connection, host: { connection } });
    const container = await render(
      sheet(AppShareScreen as ComponentType<never>, { pluginId: "app_1" }),
    );
    expect(container.textContent).toContain("You're offline");
    expect(plugin.read.retry).not.toHaveBeenCalled();
    const { retry } = plugin.read;
    await move("ready");
    expect(retry).toHaveBeenCalledOnce();
    plugin.read = { error: null, plugin: { plugin: { name: "Budget" } }, retry };
    open({ connection, host: { connection } });
    expect(container.querySelector('[data-testid="share-page"]')).not.toBeNull();
  });
});
