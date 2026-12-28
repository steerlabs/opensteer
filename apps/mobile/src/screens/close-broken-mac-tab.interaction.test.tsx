// @vitest-environment happy-dom

import { act, useEffect, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BrowserPreferences,
  TabStore,
  type BrowserSessionSummary,
  type HostSnapshot,
  type PlaceActivity,
} from "@opensteer/client/host";
import { DeviceIdSchema, TabIdSchema, type Tab, type TabId } from "@opensteer/core";
import type { BrowserViewerSurface } from "@opensteer/protocol/browser-tabs";
import type { TabViewer } from "@opensteer/protocol";
import {
  MemoryPrivateFilesystem,
  scopedTranscriptFixture,
  tabFixture,
  testHostConnection,
} from "@opensteer/client/test-support";
import type { TabRoute } from "../browser/surface-route.js";
import { createThreadDraftStore, type ThreadDraftStore } from "../client/thread-drafts.js";
import { PinsContext } from "../tabs/pins.js";
import { WorkspaceBrowserScreen } from "./workspace-browser.js";

const state = vi.hoisted(() => ({
  snapshot: null as HostSnapshot | null,
  deploymentId: "deployment-a",
  focused: true,
  drawn: true,
  navigationFocused: true,
  zoom: null as {
    readonly activeId: () => number | null;
    readonly arrived: (id?: number) => void;
    readonly cancel: (id?: number) => void;
    readonly open: () => void;
    readonly stage?: (tabId: string, bounds: object) => void;
  } | null,
  runsUnderBars: true,
  refresh: vi.fn(async () => {}),
  hostClient: {} as Record<string, unknown>,
  dispatch: vi.fn(),
  goBack: vi.fn(),
  openSidebar: vi.fn(),
  os: "ios" as "android" | "ios",
  backHandlers: new Set<() => boolean>(),
  safeArea: { bottom: 0, left: 0, right: 0, top: 0 },
  setOptions: vi.fn(),
  setParams: vi.fn(),
  transitionEnd: new Set<(event: { data: { closing: boolean } }) => void>(),
  routes: [] as { key?: string; name: string; params?: object }[],
  pair: { height: 760, width: 390 },
  regions: [] as import("react-native-reserved-regions").ReservedRegion[],
  regionsReady: true,
  keyboard: false,
  focusedInput: null as object | null,
  fontScale: 1,
  foreground: true,
  interrupted: false,
  pins: null as import("../tabs/pins.js").Pins | null,
  phoneManager: null as unknown,
  phoneStarting: false,
  window: { height: 844, width: 390 },
  drafts: null as ThreadDraftStore | null,
  extraTabs: [] as Tab[],
  tabsComplete: true,
  activate: null as
    null | ((tabId: string, options?: { answered?: (tab: Tab) => void }) => Promise<TabViewer>),
  focusListeners: new Set<() => void>(),
  focusEpoch: 0,
  metrics: null as import("../../modules/native-layout/index.js").NativeLayoutMetrics | null,
  screenReader: false,
}));

vi.mock("expo-crypto", () => ({}));
vi.mock("expo-file-system", () => ({}));
vi.mock("expo-sharing", () => ({}));
vi.mock("@react-navigation/native", async () => {
  const { useSyncExternalStore } = await vi.importActual<typeof import("react")>("react");
  const subscribe = (listener: () => void) => {
    state.focusListeners.add(listener);
    return () => state.focusListeners.delete(listener);
  };
  const navigation = {
    addListener: (name: string, listener: (event: { data: { closing: boolean } }) => void) => {
      if (name !== "transitionEnd") return () => undefined;
      state.transitionEnd.add(listener);
      return () => state.transitionEnd.delete(listener);
    },
    canGoBack: () => true,
    dispatch: state.dispatch,
    getState: () => ({ key: "stack", index: state.routes.length - 1, routes: state.routes }),
    goBack: state.goBack,
    isFocused: () => state.navigationFocused,
    setOptions: state.setOptions,
    setParams: state.setParams,
  };
  return {
    CommonActions: { reset: (payload: object) => ({ payload, type: "RESET" }) },
    StackActions: {
      pop: (count: number) => ({ type: "POP", count }),
      popTo: (name: string, params: object) => ({ name, params, type: "POP_TO" }),
      popToTop: () => ({ type: "POP_TO_TOP" }),
      push: (name: string, params: object) => ({ name, params, type: "PUSH" }),
      replace: (name: string, params: object) => ({ name, params, type: "REPLACE" }),
    },
    useIsFocused: () => {
      useSyncExternalStore(subscribe, () => state.focusEpoch);
      return state.focused;
    },
    useNavigationState: (select: (navigation: object) => unknown) => {
      const routes = [
        ...(state.routes.some(({ key }) => key === "page")
          ? state.routes
          : [{ key: "page", name: "WorkspaceBrowser" }]),
        ...(state.drawn ? [] : [{ key: "over", name: "Thread" }]),
      ];
      return select({ index: routes.length - 1, routes });
    },
    useRoute: () => ({ key: "page" }),
    useNavigation: () => navigation,
  };
});
vi.mock("@react-navigation/elements", async () => ({
  HeaderHeightContext: (await import("react")).createContext<number | undefined>(undefined),
  useHeaderHeight: () => 88,
}));
vi.mock("./external-agent-mark.js", () => ({ ExternalAgentMark: () => null }));
vi.mock("expo-haptics", () => ({
  ImpactFeedbackStyle: { Heavy: "heavy" },
  impactAsync: vi.fn(async () => undefined),
  NotificationFeedbackType: { Success: "success", Warning: "warning", Error: "error" },
  notificationAsync: vi.fn(async () => undefined),
}));
vi.mock("../client/mobile-client.js", () => ({
  operationDetail: (_error: unknown, fallback: string) => fallback,
}));
vi.mock("react-native-webview", () => ({
  WebView: () => null,
}));
vi.mock("@opensteer/client/react", async () => {
  const actual =
    await vi.importActual<typeof import("@opensteer/client/react")>("@opensteer/client/react");
  return {
    ...actual,
    useAppView: () => ({ failed: false, retry: () => undefined, view: null }),
    useBrowserPopupFollow: () => undefined,
    useHostSelector: (_client: unknown, selector: (snapshot: HostSnapshot) => unknown) =>
      selector(currentSnapshot()!),
    useHostSnapshot: () => ({
      snapshot: currentSnapshot(),
      loadError: null,
      reload: state.refresh,
    }),
    useBrowserTabAwake: () => true,
  };
});
vi.mock("../ui/mobile-client-context.js", () => {
  const snapshot = () => ({
    selection: { deploymentId: state.deploymentId, hostClient: state.hostClient },
  });
  return {
    useHostValue: () => 0,
    useMobileClient: () => ({ drafts: state.drafts }),
    useMobileSelector: (select: (value: unknown) => unknown) => select(snapshot()),
    useMobileState: snapshot,
    useSelectedHostClient: () => null,
  };
});
vi.mock("../sidebar/sidebar-context.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../sidebar/sidebar-context.js")>()),
  useSidebarControl: () => ({ close: vi.fn(), open: state.openSidebar }),
}));
vi.mock("../phone-browser/runtime.js", () => ({
  usePhoneBrowserManager: () => state.phoneManager,
  usePhoneBrowserStarting: () => state.phoneStarting,
}));
vi.mock("../../modules/phone-browser/index.js", () => ({
  PhoneBrowserDownload: () => null,
}));
vi.mock("../phone-browser/local-tab.js", () => ({
  LocalPhoneTab: () => null,
}));
vi.mock("expo-image", () => ({
  Image: ({ source }: { source: { uri: string } }) => <img alt="" src={source.uri} />,
}));
vi.mock("react-native", () => ({
  PixelRatio: { get: () => 3 },
  AccessibilityInfo: {
    addEventListener: () => ({ remove: () => undefined }),
    announceForAccessibility: vi.fn(async () => undefined),
    isScreenReaderEnabled: async () => state.screenReader,
  },
  ActivityIndicator: () => null,
  Alert: { alert: vi.fn() },
  Image: () => null,
  Linking: { openURL: vi.fn(async () => undefined) },
  Share: { share: vi.fn(async () => ({ action: "sharedAction" })) },
  AppState: { currentState: "active", addEventListener: () => ({ remove: () => {} }) },
  I18nManager: { isRTL: false },
  KeyboardAvoidingView: ({ children, testID }: { children?: ReactNode; testID?: string }) => (
    <div data-testid={testID}>{children}</div>
  ),
  PanResponder: { create: () => ({ panHandlers: {} }) },
  BackHandler: {
    addEventListener: (_event: string, listener: () => boolean) => {
      state.backHandlers.add(listener);
      return { remove: () => state.backHandlers.delete(listener) };
    },
  },
  Platform: {
    get OS() {
      return state.os;
    },
  },
  Pressable: ({
    accessibilityLabel,
    accessibilityState,
    children,
    disabled,
    onPress,
    onLongPress,
    testID,
  }: {
    accessibilityLabel?: string;
    accessibilityState?: { selected?: boolean };
    children?: ReactNode | ((state: { pressed: boolean }) => ReactNode);
    disabled?: boolean;
    onPress?: () => void;
    onLongPress?: () => void;
    testID?: string;
  }) => (
    <button
      aria-label={accessibilityLabel}
      aria-pressed={accessibilityState?.selected}
      data-testid={testID}
      disabled={disabled}
      onClick={onPress}
      onContextMenu={onLongPress}
    >
      {typeof children === "function" ? children({ pressed: false }) : children}
    </button>
  ),
  ScrollView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  FlatList: ({
    data,
    renderItem,
    keyExtractor,
    ListEmptyComponent,
    ListHeaderComponent,
  }: {
    data: { key: string }[];
    renderItem: (item: { item: { key: string }; index: number }) => ReactNode;
    keyExtractor: (item: { key: string }) => string;
    ListEmptyComponent?: ReactNode;
    ListHeaderComponent?: ReactNode;
  }) => (
    <div>
      {ListHeaderComponent}
      {data.length
        ? data.map((item, index) => (
            <div key={keyExtractor(item)}>{renderItem({ item, index })}</div>
          ))
        : ListEmptyComponent}
    </div>
  ),
  TextInput: Object.assign(
    ({
      accessibilityLabel,
      value,
      onChangeText,
    }: {
      accessibilityLabel?: string;
      value?: string;
      onChangeText?: (text: string) => void;
    }) => (
      <input
        aria-label={accessibilityLabel}
        value={value}
        onChange={(event) => onChangeText?.(event.target.value)}
      />
    ),
    { State: { currentlyFocusedInput: () => state.focusedInput } },
  ),
  StyleSheet: { create: (styles: object) => styles, flatten, hairlineWidth: 1 },
  useWindowDimensions: () => ({ fontScale: state.fontScale, ...state.window }),
  View: ({
    children,
    accessibilityLabel,
    testID,
  }: {
    children?: ReactNode;
    accessibilityLabel?: string;
    testID?: string;
  }) => (
    <div aria-label={accessibilityLabel} data-testid={testID}>
      {children}
    </div>
  ),
}));
vi.mock("react-native-reserved-regions", async () => {
  const React = await vi.importActual<typeof import("react")>("react");
  return {
    ReservedRegionsProvider: (props: {
      children?: ReactNode;
      onLayout?: (event: { nativeEvent: { layout: { height: number; width: number } } }) => void;
      testID?: string;
    }) => {
      const { height, width } = state.pair;
      const { onLayout } = props;
      React.useEffect(() => {
        onLayout?.({ nativeEvent: { layout: { height, width } } });
      }, [height, onLayout, width]);
      return <div data-testid={props.testID}>{props.children}</div>;
    },
    useReservedRegions: () => state.regions,
    useReservedRegionsReady: () => state.regionsReady,
  };
});
vi.mock("react-native-safe-area-context", () => ({
  SafeAreaProvider: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  useSafeAreaFrame: () => ({ ...state.window, x: 0, y: 0 }),
  useSafeAreaInsets: () => state.safeArea,
}));
vi.mock("../../modules/native-layout/index.js", () => ({
  NativeLayoutMetricsView: null,
  NativePaneBarInsetsView: () => null,
  NativeScrollEdgeView: null,
}));
vi.mock("../ui/native-layout.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../ui/native-layout.js")>();
  return {
    ...actual,
    useDuoBottomBarInset: () => null,
    useNativeLayoutMetrics: () => state.metrics,
  };
});
vi.mock("../ui/keyboard.js", () => ({ useKeyboardVisible: () => state.keyboard }));
vi.mock("../ui/foreground.js", () => ({
  useAppForeground: () => state.foreground,
  useAppNotBackground: () => state.foreground || state.interrupted,
  useAppLifecyclePhase: () =>
    state.foreground ? "active" : state.interrupted ? "interrupted" : "background",
}));
vi.mock("../browser/toolbar.js", async () => ({
  ...(await import("../../test-support/native-chrome.js")).toolbar,
  ToolbarShrinkProvider: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));
vi.mock("../ui/glass.js", async () => (await import("../../test-support/native-chrome.js")).glass);
vi.mock("react-native-gesture-handler", async () => ({
  ...(await import("../../test-support/native-chrome.js")).gestureHandler,
  usePinchGesture: () => ({}),
  usePanGesture: () => ({}),
}));
vi.mock(
  "react-native-worklets",
  async () => (await import("../../test-support/native-chrome.js")).worklets,
);
vi.mock("react-native-reanimated", async () => {
  const base = (await import("../../test-support/native-chrome.js")).reanimated;
  return {
    ...base,
    default: {
      View: (props: { children?: ReactNode; testID?: string }) => (
        <div data-testid={props.testID}>{props.children}</div>
      ),
    },
    withTiming: (value: number, _config: unknown, complete?: (finished: boolean) => void) => {
      complete?.(true);
      return value;
    },
    useEvent:
      <E,>(handler: (event: E) => void) =>
      (event: E) =>
        handler(event),
  };
});
vi.mock("../ui/motion.js", () => ({
  appear: undefined,
  dim: undefined,
  duration: { enter: 0, exit: 0 },
  enter: undefined,
  exit: undefined,
  move: undefined,
}));
vi.mock("expo-keep-awake", () => ({
  activateKeepAwakeAsync: vi.fn(async () => {}),
  deactivateKeepAwake: vi.fn(async () => {}),
}));
vi.mock("expo-clipboard", () => ({
  setStringAsync: vi.fn(async () => true),
  getStringAsync: vi.fn(async () => "clipboard"),
}));
vi.mock("../ui/sheet.js", () => ({
  Sheet: ({ children, title }: { children?: ReactNode; title: string }) => (
    <section aria-label={title}>{children}</section>
  ),
}));
vi.mock("../ui/primitives.js", () => ({
  AppText: ({
    children,
    accessibilityLabel,
  }: {
    children?: ReactNode;
    accessibilityLabel?: string;
  }) => <span aria-label={accessibilityLabel}>{children}</span>,
  Notice: ({
    title,
    detail,
    action,
  }: {
    title: string;
    detail?: string;
    action?: { label: string; onPress: () => void };
  }) => (
    <div>
      <span>{title}</span>
      <span>{detail}</span>
      {action ? <button onClick={action.onPress}>{action.label}</button> : null}
    </div>
  ),
  SecondaryButton: ({
    label,
    onPress,
  }: {
    label: string | readonly (string | { readonly address: string })[];
    onPress: () => void;
  }) => (
    <button onClick={onPress}>
      {typeof label === "string"
        ? label
        : label.map((part) => (typeof part === "string" ? part : part.address)).join("")}
    </button>
  ),
  StatusDot: ({ tone }: { tone: string }) => <i data-dot={tone} />,
}));
vi.mock("../ui/screen.js", () => ({
  Screen: ({ children }: { children?: ReactNode }) => <main>{children}</main>,
  useCenteredContentInsets: () => ({ paddingLeft: 16, paddingRight: 16 }),
  useLayout: () => ({ gutter: 16, kind: "compact", readingWidth: null }),
}));
vi.mock("../voice/controls.js", () => ({ VoiceDock: () => null }));
vi.mock("../voice/use-voice-value.js", () => ({ useVoiceValue: () => false }));
vi.mock("../computers/here-device.js", () => ({ useHereDeviceId: () => null }));
vi.mock(
  "../ui/connection-gate.js",
  async () => (await import("../../test-support/tab-screen-mocks.js")).connectionGate,
);
vi.mock(
  "../ui/route-gate.js",
  async () => (await import("../../test-support/tab-screen-mocks.js")).routeGate,
);
vi.mock(
  "../ui/placeholder.js",
  async () => (await import("../../test-support/tab-screen-mocks.js")).placeholder,
);
vi.mock("../phone-browser/page-place.js", () => ({
  get pageRunsUnderBars() {
    return state.runsUnderBars;
  },
}));
vi.mock("../shell/tab-zoom.js", () => ({ useTabZoom: () => state.zoom }));
vi.mock("./deployment-gate.js", () => ({
  DeploymentGate: () => <p data-gate="deployment">Deployment gate</p>,
}));
vi.mock("../ui/symbol.js", () => ({ Symbol: () => null }));
vi.mock("../ui/agent-orb.js", () => ({ AgentOrb: () => null }));
vi.mock("../ui/task-mark.js", () => ({ TaskMark: () => null }));
interface MenuOption {
  readonly disabled?: boolean;
  readonly selected?: boolean;
  readonly id: string;
  readonly label: string;
  readonly onPress: () => void;
}
vi.mock("../thread/composer-menu.js", () => ({
  NativeMenu: (props: {
    readonly accessibilityLabel: string;
    readonly title?: string;
    readonly options: readonly (MenuOption | readonly MenuOption[])[];
  }) => (
    <div aria-label={props.accessibilityLabel} data-menu-title={props.title}>
      {props.options.flat().map((option) => (
        <button
          aria-pressed={option.selected}
          disabled={option.disabled}
          key={option.id}
          onClick={option.onPress}
        >
          {option.label}
        </button>
      ))}
    </div>
  ),
}));
vi.mock("../../modules/remote-text-input/src/remote-text-input.js", () => ({
  RemoteTextInput: () => null,
}));
vi.mock("../computers/phone-display-native.js", () => ({
  nativeMediaSurfaceView: () => null,
}));
vi.mock("../browser/browser-stream.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../browser/browser-stream.js")>()),
  BrowserStream: ({
    onPresentedGeometry,
    session,
    tabId,
  }: {
    onPresentedGeometry?: (revision: number | null) => void;
    session: BrowserSessionSummary;
    tabId: string;
  }) => {
    useEffect(() => onPresentedGeometry?.(7), [onPresentedGeometry]);
    return <div data-expected-surface={tabId}>Viewing {session.id}</div>;
  },
}));
vi.mock("../computers/phone-display.js", () => ({
  ComputerDisplay: () => null,
  ComputerOwnerView: () => null,
}));
vi.mock("../thread/thread-pane.js", () => ({
  ThreadPane: () => null,
}));
vi.mock("./thread-header.js", () => ({
  ThreadTitlePill: () => null,
}));
vi.mock("./new-task.js", () => ({
  NewTaskPane: () => null,
}));
vi.mock("../report-mail.js", () => ({ contactSupport: vi.fn() }));

function flatten(style: unknown): Record<string, unknown> {
  if (Array.isArray(style)) return Object.assign({}, ...style.map(flatten));
  return typeof style === "object" && style !== null ? (style as Record<string, unknown>) : {};
}

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
const clientListeners = new Set<() => void>();
let tabs = new TabStore();
let tabsRevision = 0;

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  state.snapshot = null;
  state.deploymentId = "deployment-a";
  state.focused = true;
  state.drawn = true;
  state.navigationFocused = true;
  state.zoom = null;
  state.refresh.mockClear();
  state.hostClient = {};
  state.dispatch.mockReset();
  state.goBack.mockReset();
  state.openSidebar.mockReset();
  state.setOptions.mockReset();
  state.setParams.mockReset();
  state.transitionEnd.clear();
  state.routes = [];
  state.keyboard = false;
  state.foreground = true;
  state.interrupted = false;
  state.pins = null;
  state.phoneManager = null;
  state.phoneStarting = false;
  state.drafts = null;
  state.extraTabs = [];
  state.tabsComplete = true;
  state.activate = null;
  state.os = "ios";
  state.backHandlers.clear();
  state.metrics = null;
  state.screenReader = false;
  tabs = new TabStore();
  clientListeners.clear();
});

const studio = {
  computerId: DeviceIdSchema.parse("rnr_00000000-0000-4000-8000-00000000000a"),
  name: "Studio Mac",
};
const agentAt = "2026-10-13T00:00:00.000Z";
interface Page {
  readonly profile?: NonNullable<Tab["profile"]>;
  readonly id: TabId;
  readonly title: string;
  readonly url: string;
}
type FixtureSession = BrowserSessionSummary & { readonly pages: readonly Page[] };
type PageInput = Omit<Page, "id"> & { readonly id: string };
const firstPage: PageInput = { id: "page-1", title: "Docs", url: "https://docs.example.com" };

function session(
  id: string,
  sessionState: BrowserSessionSummary["state"] = "ready",
  pages: readonly PageInput[] = [firstPage],
): FixtureSession {
  return {
    access: "read-write",
    attachedRunIds: [],
    dialog: null,
    error: null,
    id,
    origin: "agent",
    placement: { kind: "runner", runnerId: "runner-a" },
    profileId: null,
    runtimeId: "runtime-a",
    state: sessionState,
    viewerError: null,
    viewerState: "synchronized",
    pages: pages.map((page) => ({ ...page, id: TabIdSchema.parse(page.id) })),
  } as FixtureSession;
}

function snapshot(
  sessions: BrowserSessionSummary[],
  connection: HostSnapshot["connection"] = "connected",
): HostSnapshot {
  return {
    assignments: {},
    browserPlacements: [],
    browserProfiles: [],
    loadedResources: [],
    activeTasks: [],
    browserSessions: sessions,
    browserUses: [],
    connection,
    deploymentShape: {},
    voiceThreadId: null,
    machines: [],
    network: connection === "connected" ? "online" : "offline",
    runQueue: [],
    session: "authenticated",
    tasks: null,
    threads: [],
    transcripts: {},
    user: { id: "user-a" },
    waitingRequests: [],
  } as unknown as HostSnapshot;
}

function pagesOf(raw: HostSnapshot | null) {
  return (raw?.browserSessions ?? []).flatMap((held) =>
    ((held as Partial<FixtureSession>).pages ?? []).map((page) => ({ session: held, page })),
  );
}

function pageIn(sessionId: string, tabId: string): Page | undefined {
  return pagesOf(state.snapshot).find(
    (held) => held.session.id === sessionId && held.page.id === tabId,
  )?.page;
}

function pageTab(page: Page): Tab {
  const tab = tabFixture({
    tabId: page.id,
    title: page.title,
    url: page.url,
    profile: page.profile ?? null,
    computer: studio,
    updatedAt: agentAt,
  });
  return { ...tab, usedBy: [] } as unknown as Tab;
}

function syncTabs(): void {
  const listed = [
    ...new Map(
      [...pagesOf(state.snapshot).map(({ page }) => pageTab(page)), ...state.extraTabs].map(
        (tab) => [tab.tabId, tab],
      ),
    ).values(),
  ];
  const layout = {
    revision: ++tabsRevision,
    items: listed.map(({ tabId }) => ({ kind: "tab" as const, tabId })),
  };
  tabs.replaceCurrent({ tabs: listed, layout, complete: state.tabsComplete });
}

const seededSnapshots = new WeakMap<object, HostSnapshot>();
function currentSnapshot(): HostSnapshot | null {
  const raw = state.snapshot;
  if (raw === null) return null;
  const held = seededSnapshots.get(raw);
  if (held) return held;
  const view = { ...raw, tabs } as HostSnapshot;
  seededSnapshots.set(raw, view);
  return view;
}

const nobodyActing: readonly PlaceActivity[] = [];
const surfaces = new WeakMap<Page, BrowserViewerSurface>();
function viewerSurface(sessionId: string, tabId: string): BrowserViewerSurface | undefined {
  const page = pageIn(sessionId, tabId);
  if (page === undefined) return undefined;
  const held = surfaces.get(page);
  if (held) return held;
  const surface = {
    id: page.id,
    title: page.title,
    url: page.url,
    state: "live",
    documentId: `document-${page.id}`,
    geometryRevision: 1,
    loading: false,
    navigationFailed: false,
    sizedByAgent: false,
    favicon: null,
  } as unknown as BrowserViewerSurface;
  surfaces.set(page, surface);
  return surface;
}

const liveFeed = { admitted: true, status: "live", error: null } as const;

type TestRoute = Omit<Partial<TabRoute>, "tabId" | "threadId"> & {
  readonly sessionId?: string;
  readonly tabId?: string;
  readonly threadId?: string | undefined;
};

async function activate(
  tabId: string,
  options?: { answered?: (tab: Tab) => void },
): Promise<TabViewer> {
  if (state.activate) return state.activate(tabId, options);
  const held = pagesOf(state.snapshot).find(({ page }) => page.id === tabId);
  const browser = held?.session ?? state.snapshot?.browserSessions[0];
  if (!browser) throw new Error("No browser holds this page.");
  return { kind: "page", sessionId: browser.id as never, surfaceId: tabId as TabId };
}

async function settle(): Promise<void> {
  for (let index = 0; index < 4; index += 1) await act(async () => undefined);
}

async function setup(params: TestRoute = {}, options: { snapshot?: HostSnapshot } = {}) {
  state.hostClient.getSnapshot ??= currentSnapshot;
  const subscribe = (listener: () => void) => {
    clientListeners.add(listener);
    return () => clientListeners.delete(listener);
  };
  state.hostClient.subscribe ??= subscribe;
  Object.assign(
    state.hostClient,
    scopedTranscriptFixture(() => currentSnapshot()!, subscribe),
  );
  state.hostClient.connection ??= testHostConnection({
    getSnapshot: () =>
      ({
        ...(currentSnapshot() ?? {
          session: "checking",
          user: null,
          connection: "connecting",
          network: "unknown",
        }),
        deploymentId: state.deploymentId,
      }) as HostSnapshot,
    subscribe,
  });
  state.hostClient.browserPreferences ??= new BrowserPreferences();
  state.hostClient.activateTab ??= vi.fn(activate);
  state.hostClient.browserViewerSurface ??= viewerSurface;
  state.hostClient.placeActivity ??= () => nobodyActing;
  state.hostClient.subscribePlaceActivity ??= () => () => undefined;
  state.hostClient.runPlace ??= () => null;
  state.hostClient.subscribeRunPlace ??= () => () => undefined;
  state.hostClient.tabViewer ??= () => null;
  const rpc = (state.hostClient.rpc ??= {}) as Record<string, unknown>;
  rpc["plugins.get"] ??= async ({ pluginId }: { pluginId: string }) => {
    throw new Error(`No plugin ${pluginId}.`);
  };
  state.drafts ??= createThreadDraftStore({
    filePath: "/private/drafts.json",
    now: () => new Date("2026-10-13T00:00:00.000Z"),
    privateFiles: new MemoryPrivateFilesystem(),
  });
  state.hostClient.browserViewerState = () => liveFeed;
  state.hostClient.browserFrames ??= { subscribe: () => () => undefined };
  state.snapshot = options.snapshot ?? snapshot([]);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  const route = {
    key: "browser",
    name: "WorkspaceBrowser" as const,
    params: {
      deploymentId: "deployment-a",
      threadId: "thread-parent",
      ...(params.sessionId ? { tabId: "page-1" } : {}),
      ...params,
    } as TestRoute,
  };
  const focus = () =>
    act(() => {
      state.focusEpoch += 1;
      for (const listener of state.focusListeners) listener();
    });
  const render = async () => {
    focus();
    act(() => {
      syncTabs();
      for (const listener of clientListeners) listener();
    });
    act(() =>
      root.render(
        <PinsContext value={state.pins}>
          <WorkspaceBrowserScreen route={route as unknown as { params: TabRoute }} />
        </PinsContext>,
      ),
    );
    focus();
    await settle();
  };
  await render();
  return { container, render, route };
}

function menu(): HTMLElement {
  const more = document.querySelector<HTMLElement>('[aria-label="More"]');
  if (more === null) throw new Error("The page has no menu.");
  return more;
}

function findButton(container: HTMLElement, label: string): HTMLButtonElement {
  const button = [...container.querySelectorAll("button")].find(
    (item) => item.textContent?.includes(label) || item.getAttribute("aria-label") === label,
  );
  if (!button) throw new Error(`Missing ${label}`);
  return button;
}

async function pressAsync(container: HTMLElement, label: string) {
  const button = findButton(container, label);
  await act(async () => button.click());
  for (let index = 0; index < 4; index += 1) await act(async () => undefined);
}

describe("closing a remote page from its menu", () => {
  it("closes a Mac page from its menu when activation fails", async () => {
    const closeTabs = vi.fn(async (tabIds: readonly string[]) => ({ closed: tabIds, failed: [] }));
    state.hostClient = { closeTabs };
    state.activate = async () => {
      throw new Error("The browser couldn't open this tab.");
    };
    state.extraTabs = [
      pageTab({
        id: TabIdSchema.parse("page-1"),
        title: "Docs",
        url: "https://docs.example.com",
      }),
    ];
    const { container } = await setup({ tabId: "page-1" }, { snapshot: snapshot([]) });

    expect(container.textContent).toContain("Try again");
    const closeButton = findButton(menu(), "Close tab");
    expect(closeButton.disabled).toBe(false);
    await pressAsync(menu(), "Close tab");
    expect(closeTabs).toHaveBeenCalledExactlyOnceWith(["page-1"]);
  });

  it("closes a Mac page from its menu before its viewer surface arrives", async () => {
    const closeTabs = vi.fn(async (tabIds: readonly string[]) => ({ closed: tabIds, failed: [] }));
    state.hostClient = { closeTabs, browserViewerSurface: () => undefined };
    await setup(
      { sessionId: "chosen" },
      { snapshot: snapshot([session("chosen", "ready", [firstPage])]) },
    );

    const closeButton = findButton(menu(), "Close tab");
    expect(closeButton.disabled).toBe(false);
    await pressAsync(menu(), "Close tab");
    expect(closeTabs).toHaveBeenCalledExactlyOnceWith(["page-1"]);
  });

  it("keeps Close tab disabled when disconnected from Home", async () => {
    const closeTabs = vi.fn(async (tabIds: readonly string[]) => ({ closed: tabIds, failed: [] }));
    state.hostClient = { closeTabs };
    state.extraTabs = [
      pageTab({
        id: TabIdSchema.parse("page-1"),
        title: "Docs",
        url: "https://docs.example.com",
      }),
    ];
    await setup({ tabId: "page-1" }, { snapshot: snapshot([], "offline") });

    const closeButton = findButton(menu(), "Close tab");
    expect(closeButton.disabled).toBe(true);
  });
});

describe("closing a Mac page whose browser session failed", () => {
  it("offers Close tab on the failed-session screen and closes the tab through Home", async () => {
    const closeTabs = vi.fn(async (tabIds: readonly string[]) => ({ closed: tabIds, failed: [] }));
    state.hostClient = { closeTabs };
    const { container, render } = await setup(
      { sessionId: "chosen" },
      { snapshot: snapshot([session("chosen", "ready", [firstPage])]) },
    );

    state.snapshot = snapshot([
      { ...session("chosen", "failed", [firstPage]), error: "The computer disconnected." },
    ]);
    await render();

    expect(container.textContent).toContain("This page stopped working");
    expect(container.textContent).toContain("The computer disconnected.");
    await pressAsync(container, "Close tab");
    expect(closeTabs).toHaveBeenCalledExactlyOnceWith(["page-1"]);

    state.snapshot = snapshot([]);
    await render();
    expect(state.goBack).toHaveBeenCalledOnce();
  });

  it("shows why closing failed when Home refuses to close a failed-session tab", async () => {
    const closeTabs = vi.fn(async () => ({
      closed: [],
      failed: [{ tabId: "page-1", error: { code: "conflict", message: "Try again.", next: null } }],
    }));
    state.hostClient = { closeTabs };
    const { container, render } = await setup(
      { sessionId: "chosen" },
      { snapshot: snapshot([session("chosen", "ready", [firstPage])]) },
    );

    state.snapshot = snapshot([
      { ...session("chosen", "failed", [firstPage]), error: "The computer disconnected." },
    ]);
    await render();

    await pressAsync(container, "Close tab");
    expect(container.textContent).toContain("Couldn't close this tab.");
  });
});
