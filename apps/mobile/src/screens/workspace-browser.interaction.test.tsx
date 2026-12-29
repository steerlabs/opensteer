import { scopedTranscriptFixture } from "@opensteer/client/test-support";

import { ClientOperationError, HostTransportError } from "@opensteer/client/connections";
import { BrowserProfileIdSchema, createId, DeviceIdSchema } from "@opensteer/core";
// @vitest-environment happy-dom

import { act, StrictMode, useEffect, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  BrowserEditingStore,
  BrowserPreferences,
  hostedTabId,
  workspaceBrowsers,
  TabStore,
  type BrowserCommand,
  type BrowserSessionSummary,
  type HostClient,
  type HostSnapshot,
  type PlaceActivity,
  type PlaceOccupant,
  tabViewerWaitsMs,
} from "@opensteer/client/host";
import { AccessibilityInfo, Alert, I18nManager } from "react-native";
import { motion } from "../../test-support/native-chrome.js";
import * as Clipboard from "expo-clipboard";
import { fitOffer, pictureBox, pinched, slideFor } from "../browser/browser-page.js";
import {
  BrowserPageContentPartSchema,
  noBrowserSessionId,
  TabIdSchema,
  type Tab,
  type TabId,
} from "@opensteer/core";
import type { BrowserViewerSurface } from "@opensteer/protocol/browser-tabs";
import {
  MemoryPrivateFilesystem,
  tabFixture,
  testHostConnection,
} from "@opensteer/client/test-support";
import { bindLocalTabs } from "../browser/local-tabs.js";
import { FakePhoneBrowserNative } from "../phone-browser/fake-native.test-support.js";
import { PhoneBrowserManager } from "../phone-browser/manager.js";
import { openerOf, rememberOpener } from "../browser/popup-openers.js";
import { shownTabParams, type TabRoute } from "../browser/surface-route.js";
import type { TabViewer } from "@opensteer/protocol";
import {
  createThreadDraftStore,
  newTaskDraftKey,
  type ThreadDraftStore,
} from "../client/thread-drafts.js";
import { homeDraftId } from "../home/home-draft.js";
import { stackScreenOptions } from "../navigation-header.js";
import { lastShownTab } from "../tabs/last-tab.js";
import { PinsContext, type TabsHoldProps } from "../tabs/pins.js";
import { WorkspaceBrowserScreen } from "./workspace-browser.js";
import { addressWords } from "../ui/address-words.js";

/*
 * One tab, app or phone, by route. What can go wrong: a link's tab is swapped
 * for whatever tab is active; an ended browser is replaced by another; Chrome
 * sign-in is lost; another person's or deployment's tabs are shown; anything
 * but the person's own Open wakes a phone; moving between pages of one browser
 * blanks the page; the bar names an agent from the route rather than the page's
 * occupants, or pushes a second copy of the Thread under it; Ask loses the
 * page; the route's origin changes what the screen shows.
 */

const state = vi.hoisted(() => ({
  snapshot: null as HostSnapshot | null,
  deploymentId: "deployment-a",
  focused: true,
  /** Whether the page is still drawn: only sheets over it, as the stack says. */
  drawn: true,
  /** Whether this page is still the screen in front, as the stack says when an answer arrives. */
  navigationFocused: true,
  zoom: null as {
    readonly activeId: () => number | null;
    readonly arrived: (id?: number) => void;
    readonly cancel: (id?: number) => void;
    readonly open: () => void;
    readonly stage?: (tabId: string, bounds: object) => void;
  } | null,
  /** iOS 26 and later: a page on this phone runs under the bars over it. */
  runsUnderBars: true,
  refresh: vi.fn(async () => {}),
  realAppView: false,
  hostClient: {} as Record<string, unknown>,
  dispatch: vi.fn(),
  goBack: vi.fn(),
  openSidebar: vi.fn(),
  pinch: null as null | {
    readonly onActivate: (event: { focalX: number; focalY: number }) => void;
    readonly onDeactivate: () => void;
    readonly onUpdate: (event: { focalX: number; focalY: number; scale: number }) => void;
  },
  swipe: null as null | {
    readonly failOffsetY?: unknown;
    readonly onUpdate: (event: { translationX: number }) => void;
    readonly onDeactivate: (event: {
      translationX: number;
      velocityX?: number;
      canceled?: boolean;
    }) => void;
  },
  os: "ios" as "android" | "ios",
  /** What answers Android's Back before the screen's own does. */
  backHandlers: new Set<() => boolean>(),
  edgeSwipe: null as null | {
    readonly enabled?: boolean;
    readonly onDeactivate: (event: { translationX: number; canceled?: boolean }) => void;
  },
  safeArea: { bottom: 0, left: 0, right: 0, top: 0 },
  setOptions: vi.fn(),
  setParams: vi.fn(),
  transitionEnd: new Set<(event: { data: { closing: boolean } }) => void>(),
  routes: [] as { key?: string; name: string; params?: object }[],
  /** The pair's own measured surface, as its reserved-regions provider reports it. */
  pair: { height: 760, width: 390 },
  /** What every laid-out view measures, once a test lays the screen out. */
  layout: null as { height: number; width: number } | null,
  regions: [] as import("react-native-reserved-regions").ReservedRegion[],
  regionsReady: true,
  keyboard: false,
  /** The native field holding the keyboard, as a composer beside a page does. */
  focusedInput: null as object | null,
  fontScale: 1,
  foreground: true,
  /** Control Center, Face ID or a call banner over the app: inactive, not in the background. */
  interrupted: false,
  /** This phone's own device in the Deployment, when it is one. */
  conversationMounts: 0,
  /** How the conversation beside the page shows one of its tabs there, as its live card does. */
  besideShowTab: null as ((tabId: string) => void) | null,
  /** The tabs the Host holds pinned, in order. */
  pinned: [] as string[],
  /** What the shell gives every screen to pin with, once a test stands in for it. */
  pins: null as import("../tabs/pins.js").Pins | null,
  pageMounts: 0,
  /** This phone's own browser, when a test puts a page on it. */
  phoneManager: null as unknown,
  phoneStarting: false,
  /** How many times this phone's own page view mounted. */
  localMounts: 0,
  /** How many times this phone's own page view rendered. */
  localRenders: 0,
  /** Render/hook counters for progress-tick isolation assertions. */
  renders: {
    activityLine: 0,
    addressCapsule: 0,
    browserPage: 0,
    errorPage: 0,
    placeAgentsHook: 0,
    rankedPlaceAgentsHook: 0,
    tabChromeHook: 0,
  },
  /** The window, as a phone held sideways or an iPad measures it. */
  window: { height: 844, width: 390 },
  /** Every claim of the active Thread a pane beside the page made. */
  conversationClaims: [] as string[],
  drafts: null as ThreadDraftStore | null,
  /** Tabs besides the pages the snapshot's browsers list, such as apps and windows. */
  extraTabs: [] as Tab[],
  /** The Host has sent its whole tab list. */
  tabsComplete: true,
  /** What the Host's activation answers for a tab, when a test decides it. */
  activate: null as
    null | ((tabId: string, options?: { answered?: (tab: Tab) => void }) => Promise<TabViewer>),
  /** Told on every render, as the native stack tells a screen its focus changed. */
  focusListeners: new Set<() => void>(),
  focusEpoch: 0,
  popupFollow: null as {
    readonly tab: { readonly sessionId: string; readonly tabId: string } | null;
    readonly follow: (tabId: string) => void;
  } | null,
  metrics: null as import("../../modules/native-layout/index.js").NativeLayoutMetrics | null,
  paneBars: {} as Record<string, import("../../modules/native-layout/index.js").NativeEdgeInsets>,
  lastChrome: null as import("../browser/floating-page.js").PageChrome | null,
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
  // One object for the screen's life, as the stack keeps it.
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
    // Read through a store, so a memoized screen part hears focus change as it does natively.
    useIsFocused: () => {
      useSyncExternalStore(subscribe, () => state.focusEpoch);
      return state.focused;
    },
    // The page's own stack: a screen over it while it is not drawn.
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
  WebView: (props: {
    source: { uri: string };
    style: unknown;
    onError?: () => void;
    onMessage?: (event: { nativeEvent: { data: string } }) => void;
  }) => (
    <div
      data-style={JSON.stringify(flatten(props.style))}
      data-testid="app-webview"
      data-uri={props.source.uri}
    >
      <button onClick={props.onError}>Fail app load</button>
      <button
        onClick={() =>
          props.onMessage?.({
            nativeEvent: {
              data: JSON.stringify({
                type: "opensteer-app:ui-action",
                action: "navigate",
                target: { path: "/" },
              }),
            },
          })
        }
      >
        Send app action
      </button>
    </div>
  ),
}));
// The screen's own hooks run for real over the fake client; only the snapshot
// reads, the app view and the popup follow stand in.
vi.mock("@opensteer/client/react", async () => {
  const actual =
    await vi.importActual<typeof import("@opensteer/client/react")>("@opensteer/client/react");
  return {
    ...actual,
    useAppView: (...args: Parameters<typeof actual.useAppView>) =>
      state.realAppView
        ? actual.useAppView(...args)
        : {
            failed: false,
            retry: () => undefined,
            view: {
              app: { title: "Budget" },
              url: `https://host.test/v1/plugin-pages/${args[1]}/dark/token/`,
            },
          },
    useBrowserPopupFollow: (
      _client: unknown,
      tab: { sessionId: string; tabId: string } | null,
      follow: (tabId: string) => void,
    ) => {
      state.popupFollow = { tab, follow };
    },
    useHostSelector: (_client: unknown, selector: (snapshot: HostSnapshot) => unknown) =>
      selector(currentSnapshot()!),
    useHostSnapshot: () => ({
      snapshot: currentSnapshot(),
      loadError: null,
      reload: state.refresh,
    }),
    useBrowserTabAwake: () => true,
    usePlaceAgents: (hostClient: HostClient, placeKey: string | null) => {
      state.renders.placeAgentsHook += 1;
      return actual.usePlaceAgents(hostClient, placeKey);
    },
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
// This phone's own page: the native view stands in as a probe of how often it mounts and captures
// `usePageChrome()` (barInsets + onPageScroll) so scroll-collapse and veil tests can drive it.
vi.mock("../../modules/phone-browser/index.js", () => ({
  PhoneBrowserDownload: ({ downloadId }: { downloadId: string }) => (
    <button>Share {downloadId}</button>
  ),
}));
vi.mock("../phone-browser/local-tab.js", async () => {
  const React = await vi.importActual<typeof import("react")>("react");
  const { usePageChrome } = await vi.importActual<typeof import("../browser/floating-page.js")>(
    "../browser/floating-page.js",
  );
  return {
    LocalPhoneTab: (props: { admission: { sessionId: string } }) => {
      state.localRenders += 1;
      const chrome = usePageChrome();
      state.lastChrome = chrome;
      React.useEffect(() => {
        state.localMounts += 1;
      }, []);
      return <div data-testid="local-tab">Local page {props.admission.sessionId}</div>;
    },
  };
});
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
  KeyboardAvoidingView: ({
    accessibilityElementsHidden,
    children,
    enabled,
    importantForAccessibility,
    pointerEvents,
    style,
    testID,
  }: {
    accessibilityElementsHidden?: boolean;
    children?: ReactNode;
    enabled?: boolean;
    importantForAccessibility?: string;
    pointerEvents?: string;
    style?: unknown;
    testID?: string;
  }) => (
    <div
      aria-hidden={accessibilityElementsHidden === true || undefined}
      data-a11y={importantForAccessibility}
      data-pointer-events={pointerEvents}
      data-avoids={enabled !== false}
      data-style={JSON.stringify(flatten(style))}
      data-testid={testID}
    >
      {children}
    </div>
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
      onSubmitEditing,
    }: {
      accessibilityLabel?: string;
      value?: string;
      onChangeText?: (text: string) => void;
      onSubmitEditing?: () => void;
    }) => (
      <input
        aria-label={accessibilityLabel}
        value={value}
        onChange={(event) => onChangeText?.(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") onSubmitEditing?.();
        }}
      />
    ),
    { State: { currentlyFocusedInput: () => state.focusedInput } },
  ),
  StyleSheet: { create: (styles: object) => styles, flatten, hairlineWidth: 1 },
  useWindowDimensions: () => ({ fontScale: state.fontScale, ...state.window }),
  View: ({
    accessibilityElementsHidden,
    children,
    accessibilityLabel,
    accessibilityValue,
    importantForAccessibility,
    onLayout,
    ref,
    style,
    testID,
  }: {
    accessibilityElementsHidden?: boolean;
    children?: ReactNode;
    accessibilityLabel?: string;
    accessibilityValue?: { now: number };
    importantForAccessibility?: string;
    onLayout?: (event: { nativeEvent: { layout: { height: number; width: number } } }) => void;
    ref?: { current: unknown };
    style?: unknown;
    testID?: string;
  }) => (
    <div
      ref={(node) => {
        if (ref && typeof ref === "object") {
          ref.current = node && {
            measureLayout: (
              _parent: unknown,
              done: (x: number, y: number, w: number, h: number) => void,
            ) => done(0, 24, state.window.width, state.window.height - 100),
            ...(state.zoom?.stage === undefined
              ? {}
              : {
                  measureInWindow: (done: (x: number, y: number, w: number, h: number) => void) =>
                    done(0, 0, state.window.width, state.window.height),
                }),
          };
        }
        if (node && onLayout && state.layout)
          onLayout({
            nativeEvent: {
              // A bar floating over the page measures as a bar does, never as the whole page.
              layout:
                testID === "page-foot-edge" || testID === "page-head-floating"
                  ? { ...state.layout, height: 90 }
                  : state.layout,
            },
          });
      }}
      aria-hidden={accessibilityElementsHidden === true || undefined}
      aria-label={accessibilityLabel}
      aria-valuenow={accessibilityValue?.now}
      data-a11y={importantForAccessibility}
      data-style={JSON.stringify(flatten(style))}
      data-testid={testID}
    >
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
      style?: unknown;
      testID?: string;
    }) => {
      const { height, width } = state.pair;
      const { onLayout } = props;
      React.useEffect(() => {
        onLayout?.({ nativeEvent: { layout: { height, width } } });
      }, [height, onLayout, width]);
      return (
        <div data-style={JSON.stringify(flatten(props.style))} data-testid={props.testID}>
          {props.children}
        </div>
      );
    },
    useReservedRegions: () => state.regions,
    useReservedRegionsReady: () => state.regionsReady,
  };
});
vi.mock("react-native-safe-area-context", () => ({
  SafeAreaProvider: ({ children, style }: { children?: ReactNode; style?: unknown }) => (
    <div data-pane-style={JSON.stringify(flatten(style))}>{children}</div>
  ),
  useSafeAreaFrame: () => ({ ...state.window, x: 0, y: 0 }),
  useSafeAreaInsets: () => state.safeArea,
}));
vi.mock("../../modules/native-layout/index.js", async () => {
  const React = await vi.importActual<typeof import("react")>("react");
  return {
    NativeLayoutMetricsView: null,
    NativePaneBarInsetsView: (props: {
      readonly onBarInsetsChange?: (event: {
        nativeEvent: {
          bottom: number | null;
          top: import("../../modules/native-layout/index.js").NativeEdgeInsets;
        };
      }) => void;
      readonly testID?: string;
    }) => {
      const { onBarInsetsChange, testID } = props;
      const own = testID ? state.paneBars[testID] : undefined;
      React.useEffect(() => {
        if (own && onBarInsetsChange) {
          onBarInsetsChange({ nativeEvent: { bottom: null, top: own } });
        }
      }, [onBarInsetsChange, own]);
      return null;
    },
    NativeScrollEdgeView: null,
  };
});
vi.mock("../ui/native-layout.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../ui/native-layout.js")>();
  return {
    ...actual,
    useDuoBottomBarInset: () => {
      const inset = state.metrics?.bottomBarInset;
      return typeof inset === "number" && Number.isFinite(inset) && inset >= 0 ? inset : null;
    },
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
  // A page on this phone floats its bar, which shrinks as the page is read.
  ToolbarShrinkProvider: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));
vi.mock("../ui/glass.js", async () => (await import("../../test-support/native-chrome.js")).glass);
vi.mock("react-native-gesture-handler", async () => ({
  ...(await import("../../test-support/native-chrome.js")).gestureHandler,
  usePinchGesture: (config: typeof state.pinch) => {
    state.pinch = config;
    return {};
  },
  // The address bar's sideways swipe between tabs.
  usePanGesture: (config: NonNullable<typeof state.swipe>) => {
    // A streamed page's edge swipe starts at its edge alone.
    if ("hitSlop" in config) state.edgeSwipe = config;
    else if ("failOffsetY" in config) {
      state.renders.addressCapsule += 1;
      state.swipe = config;
    }
    return {};
  },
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
      View: (props: {
        accessibilityElementsHidden?: boolean;
        children?: ReactNode;
        importantForAccessibility?: string;
        onTouchStart?: () => void;
        style?: unknown;
        testID?: string;
      }) => (
        <div
          aria-hidden={props.accessibilityElementsHidden === true || undefined}
          data-a11y={props.importantForAccessibility}
          data-style={JSON.stringify(flatten(props.style))}
          onTouchStart={props.onTouchStart}
          data-testid={props.testID}
        >
          {props.children}
        </div>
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
// No shell draws a zoom by default; individual tests can supply a mock TabZoom to exercise arrival.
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
  RemoteTextInput: (props: {
    focused: boolean;
    softKeyboard: boolean;
    onEvent(event: { type: "blur" }): void;
  }) => (
    <div data-page-input data-focused={props.focused} data-soft-keyboard={props.softKeyboard}>
      <button onClick={() => props.onEvent({ type: "blur" })}>Release page keyboard</button>
    </div>
  ),
}));
vi.mock("../browser/local-tabs.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../browser/local-tabs.js")>();
  return {
    ...actual,
    useTabChrome: (hostClient: HostClient, tabId: string | null) => {
      state.renders.tabChromeHook += 1;
      return actual.useTabChrome(hostClient, tabId);
    },
  };
});
vi.mock("../browser/place-agents.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../browser/place-agents.js")>();
  return {
    ...actual,
    useRankedPlaceAgents: (hostClient: HostClient, tabId: string | null) => {
      state.renders.rankedPlaceAgentsHook += 1;
      return actual.useRankedPlaceAgents(hostClient, tabId);
    },
  };
});
vi.mock("../browser/browser-page.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../browser/browser-page.js")>();
  return {
    ...actual,
    BrowserPage: (props: Parameters<typeof actual.BrowserPage>[0]) => {
      state.renders.browserPage += 1;
      return actual.BrowserPage(props);
    },
  };
});
vi.mock("../browser/browser-error-page.js", async (importOriginal) => {
  const React = await vi.importActual<typeof import("react")>("react");
  const actual = await importOriginal<typeof import("../browser/browser-error-page.js")>();
  const Original = actual.BrowserErrorPage;
  return {
    ...actual,
    BrowserErrorPage: React.memo((props: Parameters<typeof Original>[0]) => {
      state.renders.errorPage += 1;
      return <Original {...props} />;
    }),
  };
});
vi.mock("../browser/activity-line.js", async (importOriginal) => {
  const React = await vi.importActual<typeof import("react")>("react");
  const actual = await importOriginal<typeof import("../browser/activity-line.js")>();
  const Original = actual.ActivityLine;
  return {
    ...actual,
    ActivityLine: React.memo((props: Parameters<typeof Original>[0]) => {
      state.renders.activityLine += 1;
      return <Original {...props} />;
    }),
  };
});
vi.mock("../computers/phone-display-native.js", () => ({
  nativeMediaSurfaceView: () => null,
}));
vi.mock("../browser/browser-stream.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../browser/browser-stream.js")>()),
  BrowserStream: ({
    inputEpoch,
    onPicture,
    onPageSize,
    onScroll,
    onTravel,
    onPresentedGeometry,
    onPointerDown,
    session,
    active,
    onTap,
    tabId,
    zoomScale,
  }: {
    inputEpoch?: string;
    onPicture?: (state: "ready" | "protected") => void;
    onPageSize?: (size: { width: number; height: number }) => void;
    onScroll?: () => void;
    onTravel?: (dy: number) => void;
    onPresentedGeometry?: (revision: number | null) => void;
    onPointerDown?: () => void;
    session: BrowserSessionSummary;
    active: boolean;
    onTap?: () => void;
    tabId: string;
    zoomScale?: number;
  }) => {
    useEffect(() => onPresentedGeometry?.(7), [onPresentedGeometry]);
    return (
      <PageProbe>
        <div
          data-active={active}
          data-expected-surface={tabId ?? "current"}
          data-input-epoch={inputEpoch}
          data-zoom-scale={zoomScale}
        >
          Viewing {session.id}
          {/* Stands in for a tap the page took. */}
          <button
            onClick={() => {
              onPointerDown?.();
              onTap?.();
            }}
          >
            Tap the page
          </button>
          <button onClick={onPointerDown}>Contact the page</button>
          <button onClick={() => onPicture?.("ready")}>Show picture</button>
          <button onClick={() => onPageSize?.({ width: 960, height: 600 })}>Desktop frame</button>
          <button onClick={() => onPageSize?.({ width: 382, height: 575 })}>Phone frame</button>
          <button onClick={() => onPicture?.("protected")}>Protect picture</button>
          <button onClick={onScroll}>Scroll page</button>
          {/* Stand in for the person's own drag over the page, 30 points either way. */}
          {onTravel ? (
            <>
              <button onClick={() => onTravel(30)}>Read down the page</button>
              <button onClick={() => onTravel(-30)}>Read up the page</button>
            </>
          ) : null}
        </div>
      </PageProbe>
    );
  },
}));
vi.mock("../computers/phone-display.js", async () => {
  const { useRankedPlaceAgents } = await vi.importActual<
    typeof import("../browser/place-agents.js")
  >("../browser/place-agents.js");
  const { ToolbarDock } = await vi.importActual<typeof import("../browser/place-dock.js")>(
    "../browser/place-dock.js",
  );
  return {
    ComputerDisplay: () => null,
    ComputerOwnerView: (props: {
      appKey: string | null;
      hostClient: import("@opensteer/client/host").HostClient;
      viewId: string;
      generation: number;
      tabId: string;
    }) => (
      <div data-tab={props.tabId}>
        {props.appKey === null ? "Phone" : `Mac app ${props.appKey}`} view {props.viewId}:
        {props.generation}
        <ToolbarDock
          axis="horizontal"
          here={useRankedPlaceAgents(props.hostClient, props.tabId)}
          wide={false}
        />
      </div>
    ),
  };
});
vi.mock("../thread/thread-pane.js", async () => {
  const React = await vi.importActual<typeof import("react")>("react");
  const { useContentInsets, usePaneInView } =
    await vi.importActual<typeof import("../ui/pane.js")>("../ui/pane.js");
  return {
    ThreadPane: (props: {
      threadId: string;
      onHeader?: (header: { title: string }) => void;
      withPage?: {
        page: { title: string } | null;
        showTab: ((tabId: string) => void) | null;
      };
    }) => {
      const insets = useContentInsets();
      const inView = usePaneInView();
      const { onHeader, threadId } = props;
      state.besideShowTab = props.withPage?.showTab ?? null;
      React.useEffect(() => {
        state.conversationMounts += 1;
      }, []);
      // As the real pane claims: only while its pane is in view.
      React.useEffect(() => {
        if (inView) state.conversationClaims.push(threadId);
      }, [inView, threadId]);
      // The bar's words for the Thread: here, its id.
      React.useEffect(() => onHeader?.({ title: threadId }), [onHeader, threadId]);
      return (
        <section
          data-in-view={inView}
          data-insets={JSON.stringify(insets)}
          data-testid="beside-thread"
        >
          {`Thread ${props.threadId} beside`}
          {props.withPage?.page ? ` with ${props.withPage.page.title}` : ""}
        </section>
      );
    },
  };
});
vi.mock("./thread-header.js", () => ({
  ThreadTitlePill: (props: {
    readonly extraActions?: readonly {
      readonly id: string;
      readonly label: string;
      readonly onPress: () => void;
    }[];
    readonly title: string;
  }) => (
    <div aria-label={`${props.title}. Actions`}>
      {props.extraActions?.map((action) => (
        <button key={action.id} onClick={action.onPress}>
          {action.label}
        </button>
      ))}
    </div>
  ),
}));
vi.mock("./new-task.js", () => ({
  NewTaskPane: (props: {
    onManager: (manager: boolean) => void;
    onStarted: (threadId: string) => boolean;
  }) => (
    <section>
      New task beside
      <button onClick={() => props.onStarted("thread-started")}>Start the task</button>
      <button onClick={() => props.onManager(false)}>Take a task back</button>
      <button onClick={() => props.onManager(true)}>Take a manager back</button>
    </section>
  ),
}));

const homeDraft = newTaskDraftKey(homeDraftId);

function PageProbe(props: { children?: ReactNode }): ReactNode {
  useEffect(() => {
    state.pageMounts += 1;
  }, []);
  return <>{props.children}</>;
}

/** Style arrays as React Native merges them, so a test can read the result. */
function flatten(style: unknown): Record<string, unknown> {
  if (Array.isArray(style)) return Object.assign({}, ...style.map(flatten));
  return typeof style === "object" && style !== null ? (style as Record<string, unknown>) : {};
}

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
afterEach(() => {
  state.realAppView = false;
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
  state.safeArea = { bottom: 0, left: 0, right: 0, top: 0 };
  state.setParams.mockReset();
  state.transitionEnd.clear();
  state.routes = [];
  state.pair = { height: 760, width: 390 };
  state.layout = null;
  state.regions = [];
  state.regionsReady = true;
  state.keyboard = false;
  state.foreground = true;
  state.interrupted = false;
  state.focusedInput = null;
  state.fontScale = 1;
  state.conversationMounts = 0;
  state.besideShowTab = null;
  state.pinned = [];
  state.pins = null;
  state.pageMounts = 0;
  state.phoneStarting = false;
  state.phoneManager = null;
  state.localMounts = 0;
  state.localRenders = 0;
  state.renders = {
    activityLine: 0,
    addressCapsule: 0,
    browserPage: 0,
    errorPage: 0,
    placeAgentsHook: 0,
    rankedPlaceAgentsHook: 0,
    tabChromeHook: 0,
  };
  state.window = { height: 844, width: 390 };
  state.conversationClaims = [];
  state.drafts = null;
  state.extraTabs = [];
  state.tabsComplete = true;
  state.activate = null;
  state.swipe = null;
  state.edgeSwipe = null;
  state.os = "ios";
  state.backHandlers.clear();
  state.metrics = null;
  state.paneBars = {};
  state.lastChrome = null;
  state.screenReader = false;
  tabs = new TabStore();
  clientListeners.clear();
});

const agentHome = { computerId: "rnr_00000000-0000-4000-8000-000000000001", path: "/Users/alex" };
/** The computer every fixture tab is on. */
const studio = {
  computerId: DeviceIdSchema.parse("rnr_00000000-0000-4000-8000-00000000000a"),
  name: "Studio Mac",
};
const agentAt = "2026-10-13T00:00:00.000Z";
type Occupant = Partial<Omit<PlaceOccupant, "threadId">> & {
  readonly threadId: string;
};

/** One page of a fixture browser: its tab row, its viewer's surface, and who is in it. */
interface Page {
  readonly profile?: NonNullable<Tab["profile"]>;
  readonly id: TabId;
  readonly title: string;
  readonly url: string;
  readonly occupants?: readonly Occupant[];
  readonly mobileViewport?: boolean;
  readonly sizedByAgent?: boolean;
  readonly sizeOwner?: BrowserViewerSurface["sizeOwner"];
  readonly navigation?: Partial<BrowserViewerSurface>;
}
/** A browser session and the pages it holds, which become the Host's page tabs. */
type FixtureSession = BrowserSessionSummary & { readonly pages: readonly Page[] };
type PageInput = Omit<Page, "id"> & { readonly id: string };
const firstPage: PageInput = { id: "page-1", title: "Page", url: "https://example.com" };

function session(
  id: string,
  state: BrowserSessionSummary["state"] = "ready",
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
    state,
    viewerError: null,
    viewerState: "synchronized",
    pages: pages.map((page) => ({ ...page, id: TabIdSchema.parse(page.id) })),
  } as FixtureSession;
}

function snapshot(sessions: BrowserSessionSummary[]): HostSnapshot {
  return {
    assignments: {},
    browserPlacements: [],
    browserProfiles: [],
    loadedResources: [],
    activeTasks: [],
    browserSessions: sessions,
    browserUses: sessions.map((session) => ({
      sessionId: session.id,
      threadId: "thread-parent",
      runId: "run-parent",
      firstUsedAt: "2026-10-13T00:00:00.000Z",
      lastUsedAt: "2026-10-13T00:00:00.000Z",
    })),
    connection: "connected",
    deploymentShape: {},
    voiceThreadId: null,
    machines: [],
    network: "online",
    runQueue: [],
    session: "authenticated",
    tasks: null,
    threads: [],
    transcripts: {},
    user: { id: "user-a" },
    waitingRequests: [],
  } as unknown as HostSnapshot;
}

/** Every page the snapshot's browsers hold, with the browser holding it. */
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

/** A page's tab row: who uses it, and when they were last there. */
function pageTab(page: Page): Tab {
  const occupants = page.occupants ?? [];
  const tab = tabFixture({
    tabId: page.id,
    title: page.title,
    url: page.url,
    profile: page.profile ?? null,
    computer: studio,
    updatedAt:
      occupants
        .map(({ lastActiveAt }) => lastActiveAt ?? agentAt)
        .sort()
        .at(-1) ?? agentAt,
  });
  // The fixture's task ids are words, not the Host's ids, so they skip its schema.
  const usedBy = [...new Set(occupants.map(({ threadId }) => threadId))]
    .sort()
    .map((taskId) => ({ taskId }));
  const listedState = (page as { tabState?: "asleep" }).tabState;
  return { ...tab, usedBy, ...(listedState ? { state: listedState } : {}) } as unknown as Tab;
}
/** A Mac window or a phone the person opened as a tab. */
function nativeTab(phone: boolean, extra: Partial<Tab> = {}): Tab {
  return tabFixture({
    tabId: TabIdSchema.parse("tab_native"),
    computer: studio,
    ...(phone ? { kind: "phone", title: "Pixel" } : { kind: "window", title: "Notes" }),
    ...extra,
  });
}

/** The Host's one tab list on this device, kept up as each render's snapshot says. */
let tabs = new TabStore();
let tabsRevision = 0;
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
    items: [
      ...state.pinned.map((id) => ({
        kind: "tab" as const,
        pinned: true as const,
        tabId: TabIdSchema.parse(id),
      })),
      ...listed
        .filter(({ tabId }) => !state.pinned.includes(tabId))
        .map(({ tabId }) => ({ kind: "tab" as const, tabId })),
    ],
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
const activities = new WeakMap<object, Map<string, readonly PlaceActivity[]>>();
/** The Host's word for who acts in a tab now: its acting occupants. */
function placeActivity(tabId: string): readonly PlaceActivity[] {
  const raw = state.snapshot;
  if (raw === null) return nobodyActing;
  const held = activities.get(raw) ?? new Map<string, readonly PlaceActivity[]>();
  activities.set(raw, held);
  if (!held.has(tabId)) {
    const acting = pagesOf(raw)
      .filter(({ page }) => page.id === tabId)
      .flatMap(({ page }) => page.occupants ?? [])
      .filter(({ acting }) => acting === true)
      .map(({ threadId }) => ({ placeKey: tabId, threadId }) as unknown as PlaceActivity);
    held.set(tabId, acting.length ? acting : nobodyActing);
  }
  return held.get(tabId)!;
}

const surfaces = new WeakMap<Page, BrowserViewerSurface>();
/** The page as the viewer bound to its browser draws it; the same object while the page is. */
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
    mobileViewport: page.mobileViewport,
    sizedByAgent: page.sizedByAgent ?? false,
    sizeOwner: page.sizeOwner,
    ...((page as { reopenedAt?: number }).reopenedAt
      ? { reopenedAt: (page as { reopenedAt?: number }).reopenedAt }
      : {}),
    favicon: null,
    ...page.navigation,
  } as unknown as BrowserViewerSurface;
  surfaces.set(page, surface);
  return surface;
}

// The control socket as the client store publishes it once the Host admits it.
const liveFeed = { admitted: true, status: "live", error: null } as const;

/** Test route params: a tab's route, plus the browser a page test seeds it in. */
type TestRoute = Omit<Partial<TabRoute>, "tabId" | "threadId"> & {
  readonly sessionId?: string;
  readonly tabId?: string;
  /** Undefined says Tabs opened it: no conversation, not the default one. */
  readonly threadId?: string | undefined;
};

/** The Host's activation: a page in the browser listing it, a plugin page as itself. */
async function activate(
  tabId: string,
  options?: { answered?: (tab: Tab) => void },
): Promise<TabViewer> {
  if (state.activate) return state.activate(tabId, options);
  const tab = tabs.get(tabId);
  if (tab?.kind === "plugin") return { kind: "plugin", pluginId: tab.pluginId! };
  const held = pagesOf(state.snapshot).find(({ page }) => page.id === tabId);
  const browser = held?.session ?? state.snapshot?.browserSessions[0];
  if (!browser) throw new Error("No browser holds this page.");
  return { kind: "page", sessionId: browser.id as never, surfaceId: tabId as TabId };
}
/** The Host's viewer for a Mac window or a phone, as its activation answers. */
function nativeViewer(phone: boolean, generation = 1): TabViewer {
  const view = {
    expiresAt: "2099-01-01T00:00:00.000Z",
    generation,
    machineId: "rnr_00000000-0000-4000-8000-00000000000a",
    state: "ready",
    unavailableReason: null,
    viewId: "owner-view",
    window: null,
    target: phone
      ? { kind: "phone", display: "main" }
      : {
          kind: "app",
          app: { bundleId: "com.apple.Notes", displayName: "Notes", teamId: null },
          windowId: "win_00000000-0000-4000-8000-000000000001",
        },
  };
  return (phone ? { kind: "phone", view } : { kind: "window", view }) as unknown as TabViewer;
}

/** The style a view was drawn with. */
function styleOf(container: HTMLElement, selector: string): Record<string, unknown> {
  const found = container.querySelector<HTMLElement>(selector);
  if (found === null) throw new Error(`Nothing matches ${selector}.`);
  return JSON.parse(found.dataset["style"] ?? "{}") as Record<string, unknown>;
}

/** Lets the Host's answers land: activation, and anything it started. */
async function settle(): Promise<void> {
  for (let index = 0; index < 4; index += 1) await act(async () => undefined);
}

/** Who the fake client tells when the Host's snapshot changes. */
const clientListeners = new Set<() => void>();

/** Search as this page opens it: on the page's address, or for a new tab. */
function search(params: Record<string, unknown>) {
  return {
    type: "PUSH",
    name: "BrowserSearch",
    params: { deploymentId: state.deploymentId, ...params },
  };
}

async function setup(
  params: TestRoute = {},
  options: { strict?: boolean; snapshot?: HostSnapshot } = {},
) {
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
    subscribe: (listener: () => void) => {
      clientListeners.add(listener);
      return () => clientListeners.delete(listener);
    },
  });
  state.hostClient.browserPreferences ??= new BrowserPreferences();
  state.hostClient.activateTab ??= vi.fn(activate);
  state.hostClient.upsertLocalTab ??= vi.fn((tab: Tab, options?: { afterTabId: TabId }) =>
    tabs.upsertLocalTab(tab, options),
  );
  state.hostClient.patchLocalTab ??= vi.fn((tabId: TabId, patch: Partial<Tab>) =>
    tabs.patchLocalTab(tabId, patch),
  );
  state.hostClient.markLocalClosed ??= vi.fn((tabId: TabId) => tabs.markLocalClosed(tabId));
  state.hostClient.browserViewerSurface ??= viewerSurface;
  state.hostClient.placeActivity ??= placeActivity;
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
    // As on a phone: what covers the page changes before the Host's next word arrives.
    focus();
    act(() => {
      syncTabs();
      for (const listener of clientListeners) listener();
    });
    const screen = (
      <PinsContext value={state.pins}>
        <WorkspaceBrowserScreen route={route as unknown as { params: TabRoute }} />
      </PinsContext>
    );
    act(() => root.render(options.strict ? <StrictMode>{screen}</StrictMode> : screen));
    focus();
    await settle();
  };
  await render();
  return { container, render, route };
}

/** The page's own ⋯ menu, in its bar. */
function menu(): HTMLElement {
  const more = document.querySelector<HTMLElement>('[aria-label="More"]');
  if (more === null) throw new Error("The page has no menu.");
  return more;
}

/** The page over Home, showing the place it was opened from. */
function overHome(place: "NewTask" | "Tabs") {
  const home = {
    key: "home",
    name: "Home",
    params: { deploymentId: "deployment-a" },
    state: { index: place === "Tabs" ? 1 : 0, routes: [{ name: "NewTask" }, { name: "Tabs" }] },
  };
  return [
    home,
    {
      key: "page",
      name: "WorkspaceBrowser",
      params: { deploymentId: "deployment-a", tabId: "page-1" },
    },
  ];
}

/** The one chat button of a place's bar, beside Tabs. */
function chatButton(): HTMLElement {
  const chat = document.querySelector<HTMLElement>('[data-testid="place-chat"]');
  if (chat === null) throw new Error("The place's bar has no chat button.");
  return chat;
}

/** The native bar as the screen last set it: a place with no bar of its own. */
function header(): HTMLElement {
  const options = state.setOptions.mock.calls
    .map(([value]) => value as { headerRight?: () => ReactNode; headerTitle?: () => ReactNode })
    .findLast((value) => typeof value.headerTitle === "function");
  if (!options?.headerTitle || !options.headerRight) throw new Error("The page set no bar.");
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  const { headerRight, headerTitle } = options;
  act(() =>
    root.render(
      <>
        {headerTitle()}
        {headerRight()}
      </>,
    ),
  );
  return container;
}

function mailSession(id: string): FixtureSession {
  return session(id, "ready", [
    {
      id: "srf_00000000-0000-4000-8000-000000000001",
      title: "Mail",
      url: "https://mail.example.com/inbox",
    },
  ]);
}

async function pressAsync(container: HTMLElement, label: string) {
  const button = [...container.querySelectorAll("button")].find(
    (item) => item.textContent?.includes(label) || item.getAttribute("aria-label") === label,
  );
  if (!button) throw new Error(`Missing ${label}`);
  await act(async () => button.click());
  for (let index = 0; index < 4; index += 1) await act(async () => undefined);
}

function press(container: HTMLElement, label: string) {
  const button = [...container.querySelectorAll("button")].find(
    (item) => item.textContent?.includes(label) || item.getAttribute("aria-label") === label,
  );
  if (!button) throw new Error(`Missing ${label}`);
  act(() => button.click());
}

/** Holds a control, as a finger resting on it does. */
function hold(container: HTMLElement, label: string) {
  act(() => {
    element(container, label)!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
  });
}

/** A browser whose one page holds these occupants, as a Host that names who is in a tab lists them. */
function occupied(id: string, occupants: readonly Occupant[], pageId = "page-1"): FixtureSession {
  return session(id, "ready", [
    {
      ...firstPage,
      id: pageId,
      occupants: occupants.map((occupant) => ({
        acting: false,
        holding: true,
        lastActiveAt: agentAt,
        ...occupant,
      })),
    },
  ]);
}

/** A snapshot whose directory holds the agents' Threads and Agent home. */
function withAgents(sessions: BrowserSessionSummary[]): HostSnapshot {
  return {
    ...snapshot(sessions),
    voiceThreadId: null,
    personalSettings: { agentHome: agentHome },
    threads: [
      { color: null, icon: null, id: "thread-agent", title: "Compare hotels" },
      { color: null, icon: null, id: "thread-trip", title: "Tokyo trip" },
    ],
  } as unknown as HostSnapshot;
}

function element(container: HTMLElement, label: string): HTMLElement | null {
  return container.querySelector<HTMLElement>(`[aria-label="${label}"]`);
}

/** Whether the native bar is shown, as the screen last set it. */
function headerShown(): boolean {
  const set = state.setOptions.mock.calls
    .map(([value]) => value as { headerShown?: boolean })
    .findLast((value) => value.headerShown !== undefined);
  return set?.headerShown ?? true;
}

/** What a sheet over the tab hands back as it closes, as the tab's route then carries it. */
async function choose(
  opened: Awaited<ReturnType<typeof setup>>,
  chosen:
    | { readonly kind: "ask" }
    | {
        readonly kind: "agent";
        readonly owner: { readonly kind: "task"; readonly threadId: string };
      },
) {
  opened.route.params = { ...opened.route.params, chosen } as TestRoute;
  await opened.render();
  // As the native stack does once the tab clears it.
  opened.route.params = { ...opened.route.params, chosen: undefined } as TestRoute;
}

/** Close, from the menu of the pill over the Thread beside the page. */
function closeBeside(container: HTMLElement, title: string) {
  const pill = element(container, `${title}. Actions`);
  if (pill === null) throw new Error(`No pill for ${title}.`);
  press(pill, "Close");
}

describe("resuming a browser page", () => {
  const profileId = createId("browserProfile");
  const params = { tabId: TabIdSchema.parse("saved"), resume: { profileId, userId: "user-a" } };
  const page = tabFixture({ tabId: params.tabId, profile: { profileId, name: "Personal" } });

  it("waits for the inventory and confirms the existing page without opening another tab", async () => {
    state.tabsComplete = false;
    const opened = await setup(params);
    expect(state.goBack).not.toHaveBeenCalled();
    expect(state.setParams).not.toHaveBeenCalled();
    expect(state.hostClient.activateTab).not.toHaveBeenCalled();
    state.extraTabs = [page];
    state.tabsComplete = true;
    await opened.render();
    expect(state.setParams).toHaveBeenCalledWith({ resume: undefined });
    expect(state.goBack).not.toHaveBeenCalled();
  });

  it("keeps the person's place while the page's computer, or this phone itself, is offline", async () => {
    state.extraTabs = [
      {
        ...page,
        state: "unavailable",
        unavailableCode: "computer-offline",
        unavailableReason: "This computer is offline.",
      },
    ];
    await setup(params);
    expect(state.setParams).toHaveBeenCalledWith({ resume: undefined });
    expect(state.goBack).not.toHaveBeenCalled();
  });

  it("never opens a held row while offline or after an unreadable inventory", async () => {
    state.extraTabs = [page];
    const opened = await setup(params, { snapshot: { ...snapshot([]), network: "offline" } });
    expect(state.setParams).not.toHaveBeenCalled();
    expect(state.hostClient.activateTab).not.toHaveBeenCalled();
    expect(state.goBack).not.toHaveBeenCalled();
    state.snapshot = { ...snapshot([]), unreadableResources: ["tab"] };
    await opened.render();
    expect(state.goBack).toHaveBeenCalled();
    expect(state.setParams).not.toHaveBeenCalled();
    expect(state.hostClient.activateTab).not.toHaveBeenCalled();
  });

  /** Launched with no Home: a list this phone kept, not confirmed. */
  const noHome = () =>
    ({
      ...snapshot([]),
      connection: "connecting",
      network: "offline",
      deploymentId: state.deploymentId,
    }) as unknown as HostSnapshot;

  it("opens a page this phone keeps from its own list, with no Home", async () => {
    const native = new FakePhoneBrowserNative();
    const bindingId = crypto.randomUUID();
    const runnerId = studio.computerId;
    native.profiles.set(bindingId, {
      phase: "ready",
      binding: {
        version: 1,
        deploymentId: state.deploymentId,
        runnerId,
        storageInstanceId: native.qualification.storageInstanceId,
        profileId,
        bindingId,
        engine: "wkwebview",
      },
    } as never);
    const manager = new PhoneBrowserManager({
      deploymentId: state.deploymentId,
      runnerId,
      uuid: () => crypto.randomUUID(),
      native,
    });
    await manager.initialize();
    state.tabsComplete = false;
    state.extraTabs = [{ ...page, computer: studio }];
    const opened = await setup(params, { snapshot: noHome() });
    // Its browser is still starting.
    expect(state.setParams).not.toHaveBeenCalled();
    state.phoneManager = manager;
    let detach!: () => void;
    act(() => {
      detach = bindLocalTabs(
        state.hostClient as unknown as HostClient,
        state.deploymentId,
        manager,
      );
    });
    onTestFinished(async () => {
      detach();
      await manager.dispose();
    });
    expect(state.setParams).toHaveBeenCalledWith({ resume: undefined });
    opened.route.params = { ...opened.route.params, resume: undefined };
    await opened.render();
    await vi.waitFor(() => expect(manager.getTabPresentation(page.tabId)).not.toBeNull());
    expect(state.goBack).not.toHaveBeenCalled();
    expect(state.hostClient.activateTab).not.toHaveBeenCalled();
  });

  it("says when a tab on another computer opens, with no Home to ask for it", async () => {
    state.tabsComplete = false;
    state.extraTabs = [page];
    const { container } = await setup({ tabId: page.tabId }, { snapshot: noHome() });
    expect(container.textContent).toContain("This tab opens as soon as its computer is back.");
    expect(state.hostClient.activateTab).not.toHaveBeenCalled();
    const retry = vi.spyOn(state.hostClient.connection as HostClient["connection"], "retry");
    press(container, "Try again");
    expect(retry).toHaveBeenCalledOnce();
  });

  it.each([
    ["gone", []],
    ["Guest", [{ ...page, profile: null }]],
    ["unavailable", [{ ...page, state: "unavailable" as const }]],
    [
      "a different profile",
      [{ ...page, profile: { profileId: createId("browserProfile"), name: "Other" } }],
    ],
    ["a phone", [tabFixture({ tabId: params.tabId, kind: "phone" })]],
  ] as const)("returns to Tabs without activating a page that is %s", async (_, rows) => {
    state.extraTabs = [...rows];
    await setup(params);
    expect(state.goBack).toHaveBeenCalled();
    expect(state.hostClient.activateTab).not.toHaveBeenCalled();
    expect(state.setParams).not.toHaveBeenCalled();
  });

  it("never activates another reader's page or pops over a newer destination", async () => {
    state.extraTabs = [page];
    state.focused = state.navigationFocused = false;
    const opened = await setup({ ...params, resume: { profileId, userId: "user-b" } });
    expect(state.goBack).not.toHaveBeenCalled();
    state.focused = state.navigationFocused = true;
    await opened.render();
    expect(state.goBack).toHaveBeenCalled();
    expect(state.hostClient.activateTab).not.toHaveBeenCalled();
  });
});

/** A popup this phone followed from the page that opened it. */
function cameFrom(popup: string, opener: string): void {
  rememberOpener(
    state.hostClient as unknown as HostClient,
    TabIdSchema.parse(popup),
    TabIdSchema.parse(opener),
  );
}

describe("mobile pages", () => {
  /** Two pages of one browser, listed in that order. */
  function twoPages(): HostSnapshot {
    return snapshot([
      session("chosen", "ready", [
        firstPage,
        { id: "page-2", title: "Next", url: "https://next.example.com" },
      ]),
    ]);
  }

  it("keeps a failed page on screen with its detail and no navigation", async () => {
    const { container, render } = await setup({ sessionId: "chosen" });
    state.snapshot = snapshot([
      { ...session("chosen", "failed"), error: "The computer disconnected." },
    ]);
    await render();
    expect(container.textContent).toContain("This page stopped working");
    expect(container.textContent).toContain("The computer disconnected.");
    expect(state.dispatch).not.toHaveBeenCalled();
    expect(state.goBack).not.toHaveBeenCalled();
  });

  it("keeps a closed exact page unavailable without activating a sibling", async () => {
    state.hostClient = { sendBrowserCommand: vi.fn() };
    const { container, render } = await setup({ sessionId: "chosen", tabId: "missing-page" });
    state.snapshot = snapshot([mailSession("chosen")]);
    await render();
    expect(container.textContent).toContain("This tab was closed");
    expect(container.textContent).not.toContain("View this browser");
    expect(state.dispatch).not.toHaveBeenCalled();
    expect(state.hostClient.sendBrowserCommand).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain("Back to tabs");
  });

  it("puts a popup the person's input opened in its page's place, to return there as it ends", async () => {
    const chosen = mailSession("chosen");
    const tabId = chosen.pages[0]!.id;
    const { render } = await setup({ sessionId: chosen.id, tabId });
    state.snapshot = snapshot([chosen]);
    await render();
    expect(state.popupFollow?.tab).toEqual({ sessionId: chosen.id, tabId });
    state.popupFollow?.follow("popup-tab");
    expect(state.setParams).toHaveBeenLastCalledWith({ goTo: undefined, tabId: "popup-tab" });
    expect(
      openerOf(state.hostClient as unknown as HostClient, TabIdSchema.parse("popup-tab")),
    ).toBe(tabId);
    expect(state.dispatch).not.toHaveBeenCalled();
  });

  it("returns from a popup that ended to the page that opened it, once it is in front again", async () => {
    const popup = { id: "popup", title: "Sign in", url: "https://popup.example.com" };
    const pages = [
      firstPage,
      popup,
      { id: "page-2", title: "Next", url: "https://next.example.com" },
    ];
    cameFrom("popup", "closed");
    cameFrom("closed", "page-1");
    const { render } = await setup(
      { sessionId: "chosen", tabId: "popup" },
      { snapshot: snapshot([session("chosen", "ready", pages)]) },
    );
    state.focused = false;
    state.navigationFocused = false;
    state.snapshot = twoPages();
    await render();
    expect(state.setParams).not.toHaveBeenCalled();
    state.focused = true;
    state.navigationFocused = true;
    state.zoom = null;
    await render();
    // Not to the tab beside it, nor to a popup it came through that has closed since.
    expect(state.setParams).toHaveBeenCalledExactlyOnceWith({
      goTo: undefined,
      tabId: "page-1",
    });
    expect(state.goBack).not.toHaveBeenCalled();
  });

  describe("Back on a popup's first page", () => {
    const popupId = TabIdSchema.parse("popup");
    const toOpener = { goTo: undefined, tabId: "page-1" };
    async function openPopup(opener: string | null, popup: Partial<PageInput> = {}) {
      const closeTabs = vi.fn(async (closed: readonly string[]) => ({ closed, failed: [] }));
      const send = vi.fn(() => true);
      state.hostClient = { closeTabs, sendBrowserCommand: send };
      if (opener !== null) cameFrom(popupId, opener);
      const pages = (navigation: Partial<BrowserViewerSurface>) =>
        withAgents([
          session("chosen", "ready", [
            firstPage,
            {
              id: popupId,
              title: "Sign in",
              url: "https://popup.example.com",
              ...popup,
              navigation,
            } as PageInput,
          ]),
        ]);
      const opened = await setup(
        { sessionId: "chosen", tabId: popupId },
        { snapshot: pages({ canGoBack: false }) },
      );
      return { ...opened, closeTabs, pages, send };
    }

    it("closes it and returns to the page that opened it, once its own history is behind it", async () => {
      const { closeTabs, container, pages, render, send } = await openPopup("page-1");
      state.snapshot = pages({ canGoBack: true });
      await render();
      press(container, "Back");
      expect(send).toHaveBeenLastCalledWith("chosen", {
        surfaceId: popupId,
        type: "navigation.back",
      });
      expect(closeTabs).not.toHaveBeenCalled();

      state.snapshot = pages({ canGoBack: false });
      await render();
      send.mockClear();
      // The leading edge stays the page's own history's.
      expect(state.edgeSwipe?.enabled).toBe(false);
      await pressAsync(container, "Back");
      expect(closeTabs).toHaveBeenCalledExactlyOnceWith([popupId]);
      expect(send).not.toHaveBeenCalled();
      state.snapshot = twoPages();
      await render();
      expect(state.setParams).toHaveBeenCalledExactlyOnceWith(toOpener);
    });

    it("still returns after a swipe to another tab and back", async () => {
      const { closeTabs, container, render, route } = await openPopup(null);
      const show = async (tabId: string) => {
        route.params = { ...route.params, ...shownTabParams(TabIdSchema.parse(tabId)) };
        await render();
      };
      await show("page-1");
      state.popupFollow?.follow(popupId);
      for (const tabId of [popupId, "page-1", popupId]) await show(tabId);
      await pressAsync(container, "Back");
      expect(closeTabs).toHaveBeenCalledExactlyOnceWith([popupId]);
    });

    it("answers Android's Back too", async () => {
      state.os = "android";
      const { closeTabs } = await openPopup("page-1");
      await act(async () => {
        expect([...state.backHandlers].some((handle) => handle())).toBe(true);
      });
      expect(closeTabs).toHaveBeenCalledExactlyOnceWith([popupId]);
    });

    it("only returns while an agent holds it, one this phone has no name for too", async () => {
      const { closeTabs, container } = await openPopup("page-1", {
        occupants: [{ threadId: "thread-unknown" }],
      });
      // Nobody is named in the page's bar.
      expect(element(container, "Ask")).not.toBeNull();
      await pressAsync(container, "Back");
      expect(state.setParams).toHaveBeenCalledExactlyOnceWith(toOpener);
      expect(closeTabs).not.toHaveBeenCalled();
    });

    it.each([
      ["the person opened the page themselves", null],
      ["the page that opened it has closed", "closed"],
    ])("leads nowhere when %s", async (_, opener) => {
      const { container } = await openPopup(opener);
      expect(element(container, "Back")).toHaveProperty("disabled", true);
    });
  });

  it("views a linked inactive page without activating it and targets its navigation", async () => {
    const sendBrowserCommand = vi.fn();
    state.hostClient = {
      sendBrowserCommand,
      browserViewerState: () => liveFeed,
      browserFrames: { subscribe: () => () => undefined },
    };
    const chosen = mailSession("chosen");
    const target = "srf_00000000-0000-4000-8000-000000000002";
    const { container, render } = await setup({ sessionId: chosen.id, tabId: target });
    state.snapshot = snapshot([
      session(chosen.id, "ready", [
        ...chosen.pages,
        { ...chosen.pages[0]!, id: target, title: "Second page" },
      ]),
    ]);
    await render();
    expect(
      container.querySelector("[data-expected-surface]")?.getAttribute("data-expected-surface"),
    ).toBe(target);
    expect(sendBrowserCommand).not.toHaveBeenCalled();
    press(container, "Reload");
    expect(sendBrowserCommand).toHaveBeenCalledExactlyOnceWith(chosen.id, {
      type: "navigation.reload",
      surfaceId: target,
    });
  });

  it("says nothing of the connection when a page refuses a control, then says the page refused it", async () => {
    const sendBrowserCommand = vi.fn(() => {
      throw new Error("The targeted browser control is not synchronized.");
    });
    state.hostClient = { sendBrowserCommand };
    const chosen = mailSession("chosen");
    const { container, render } = await setup({
      sessionId: chosen.id,
      tabId: chosen.pages[0]!.id,
    });
    let feed: object = { ...liveFeed, admissionId: "admission-1" };
    state.hostClient.browserViewerState = () => feed;
    state.snapshot = snapshot([chosen]);
    await render();
    expect(() => press(container, "Reload")).not.toThrow();
    expect(container.textContent).not.toContain("reconnecting");
    expect(container.textContent).not.toContain("Page unavailable");
    feed = {
      ...liveFeed,
      admissionId: "admission-2",
      inputError: { code: "rejected", action: "send that to the page", done: "sent" },
    };
    await render();
    expect(container.textContent).toContain("Couldn't send that to the page.");
  });

  it("closes the page keyboard when the page refuses what was typed, and types afresh after", async () => {
    let refuse = false;
    const sendBrowserCommand = vi.fn(() => {
      if (refuse) throw new Error("The targeted browser control is not synchronized.");
    });
    state.hostClient = { sendBrowserCommand };
    const chosen = mailSession("chosen");
    const { container, render } = await setup({
      sessionId: chosen.id,
      tabId: chosen.pages[0]!.id,
    });
    state.snapshot = snapshot([chosen]);
    await render();
    const field = () =>
      container.querySelector<HTMLInputElement>('input[aria-label="Type into the page"]');
    const type = (text: string) =>
      act(() => {
        const input = field();
        if (!input) throw new Error("The page keyboard is closed.");
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
          input,
          text,
        );
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    press(container, "Tap the page");
    press(container, "Keyboard");
    type("saved");
    refuse = true;
    type("saved!");
    expect(field()).toBeNull();
    refuse = false;
    press(container, "Tap the page");
    press(container, "Keyboard");
    type("x");
    const surfaceId = chosen.pages[0]!.id;
    expect(sendBrowserCommand.mock.calls).toEqual([
      [
        chosen.id,
        { type: "clipboard.paste", surfaceId, text: "saved", contextId: expect.any(String) },
      ],
      [chosen.id, { type: "clipboard.paste", surfaceId, text: "!", contextId: expect.any(String) }],
      [chosen.id, { type: "clipboard.paste", surfaceId, text: "x", contextId: expect.any(String) }],
    ]);
  });

  it("closes from the page's menu by taking the tab off the list, then shows the tab beside it", async () => {
    const closeTabs = vi.fn(async (tabIds: readonly string[]) => ({ closed: tabIds, failed: [] }));
    state.hostClient = { closeTabs };
    const { render } = await setup({ sessionId: "chosen" }, { snapshot: twoPages() });
    // An agent at work in the page is not asked about: closing never stops it.
    await pressAsync(menu(), "Close tab");
    expect(closeTabs).toHaveBeenCalledExactlyOnceWith(["page-1"]);
    state.snapshot = snapshot([
      session("chosen", "ready", [
        { id: "page-2", title: "Next", url: "https://next.example.com" },
      ]),
    ]);
    await render();
    expect(state.setParams).toHaveBeenCalledExactlyOnceWith({
      tabId: "page-2",
    });
    expect(state.goBack).not.toHaveBeenCalled();
  });

  it("stays on a restored pin when its page gets a new ID", async () => {
    const pin = hostedTabId("cloud", "pin");
    const fresh = hostedTabId("cloud", "fresh");
    const saved = { ...firstPage, id: pin, tabState: "asleep" } as PageInput;
    state.pinned = [pin];
    await setup(
      { sessionId: "chosen", tabId: pin },
      { snapshot: snapshot([session("chosen", "ready", [saved, firstPage])]) },
    );
    act(() => {
      tabs.upsertLocalTab(
        { ...tabs.get(pin)!, tabId: fresh, state: "open" },
        {
          replaces: pin,
          reopenAt: { groupId: null, beforeTabId: null, pinned: true },
        },
      );
    });
    await settle();
    expect(state.setParams).toHaveBeenCalledExactlyOnceWith({
      tabId: fresh,
    });
    expect(state.goBack).not.toHaveBeenCalled();
  });

  it("lands on a tab still listed when its neighbour closed along with it", async () => {
    const third = { id: "page-3", title: "Third", url: "https://third.example.com" };
    const { render } = await setup(
      { sessionId: "chosen" },
      {
        snapshot: snapshot([
          session("chosen", "ready", [
            firstPage,
            { id: "page-2", title: "Next", url: "https://next.example.com" },
            third,
          ]),
        ]),
      },
    );
    // Another device closes this tab and the one after it at once.
    state.snapshot = snapshot([session("chosen", "ready", [third])]);
    await render();
    expect(state.setParams).toHaveBeenCalledExactlyOnceWith({
      tabId: "page-3",
    });
  });

  it("goes back when the closed tab had nothing beside it, and says nothing of a sibling", async () => {
    const { container, render } = await setup(
      { sessionId: "chosen" },
      { snapshot: snapshot([session("chosen")]) },
    );
    expect(container.textContent).toContain("Viewing chosen");
    state.snapshot = snapshot([mailSession("other")]);
    await render();
    expect(state.goBack).toHaveBeenCalledOnce();
    expect(state.setParams).not.toHaveBeenCalled();
  });

  it("asks again when the tab it shows is not open, so a sleep under the Home's answer never leaves it on Opening… (TS10)", async () => {
    const { container, render } = await setup({ sessionId: "chosen" });
    state.snapshot = snapshot([session("chosen")]);
    await render();
    expect(state.hostClient.activateTab).toHaveBeenCalledOnce();
    const shown = container.textContent;
    expect(shown).not.toContain("Opening…");
    // The Home answered with the page; the runtime had just put the tab to sleep.
    const asleep = { ...firstPage, tabState: "asleep" } as PageInput;
    state.snapshot = snapshot([session("chosen", "ready", [asleep])]);
    await render();
    expect(state.hostClient.activateTab).toHaveBeenCalledTimes(2);
    // Asking again spends no Open: it wakes the tab, not a phone.
    expect(state.hostClient.activateTab).toHaveBeenLastCalledWith("page-1", asked(false));
    // The wake lands: the page shows, and nothing is asked a third time.
    state.snapshot = snapshot([session("chosen")]);
    await render();
    expect(container.textContent).toBe(shown);
    expect(state.hostClient.activateTab).toHaveBeenCalledTimes(2);
  });

  it("asks exactly once more when a tab answered and held as a page falls asleep under it", async () => {
    // The Home's binding for the tab, once it has one: the page is shown from it at once.
    let bound: TabViewer | null = null;
    state.hostClient.tabViewer = () => bound;
    const { container, render } = await setup({ sessionId: "chosen" });
    state.snapshot = snapshot([session("chosen")]);
    await render();
    expect(state.hostClient.activateTab).toHaveBeenCalledOnce();
    bound = { kind: "page", sessionId: "chosen" as never, surfaceId: "page-1" as TabId };
    await render();
    await settle();
    expect(state.hostClient.activateTab).toHaveBeenCalledOnce();
    expect(container.textContent).toContain("Viewing chosen");
    // The row says the tab slept: the shown page's binding no longer stands and the answer is
    // stale at once. Either alone asks again; together they must still ask only once.
    const asleep = { ...firstPage, tabState: "asleep" } as PageInput;
    state.snapshot = snapshot([session("chosen", "ready", [asleep])]);
    await render();
    await settle();
    expect(state.hostClient.activateTab).toHaveBeenCalledTimes(2);
    expect(state.hostClient.activateTab).toHaveBeenLastCalledWith("page-1", asked(false));
  });

  /*
   * V8: an ask has an identity, and its answer and the tab's row decide what follows, never
   * timing. The old rule asked again whenever the row said asleep under a shown page: an answer
   * that beat the row's own news asked twice, and a tab that slept again under the answer was
   * left on a dead page.
   */
  it.each(["open", "asleep"] as const)(
    "decides what follows an answer that found the tab %s from that answer and the row (V8)",
    async (found) => {
      const asleep = { ...firstPage, tabState: "asleep" } as PageInput;
      state.activate = async (tabId, options) => {
        options?.answered?.({ ...tabs.get(tabId as TabId)!, state: found });
        return { kind: "page", sessionId: "chosen" as never, surfaceId: tabId as TabId };
      };
      // The row this phone holds says asleep when the answer lands.
      const { container, render } = await setup(
        { sessionId: "chosen" },
        { snapshot: snapshot([session("chosen", "ready", [asleep])]) },
      );
      await settle();
      expect(state.hostClient.activateTab).toHaveBeenCalledOnce();
      if (found === "open") {
        // The answer is the newer word: nothing is asked again, and the page is shown.
        expect(container.textContent).not.toContain("went back to sleep");
        state.snapshot = snapshot([session("chosen")]);
        await render();
        expect(state.hostClient.activateTab).toHaveBeenCalledOnce();
        expect(container.textContent).toContain("Viewing chosen");
        return;
      }
      // Slept again under the answer: its status with Try again, and nothing asked by itself.
      expect(container.textContent).toContain("This tab went back to sleep before it opened.");
      await render();
      await settle();
      expect(state.hostClient.activateTab).toHaveBeenCalledOnce();
      state.activate = null;
      await pressAsync(container, "Try again");
      expect(state.hostClient.activateTab).toHaveBeenCalledTimes(2);
      expect(state.hostClient.activateTab).toHaveBeenLastCalledWith("page-1", asked(true));
      state.snapshot = snapshot([session("chosen")]);
      await render();
      expect(container.textContent).toContain("Viewing chosen");
      expect(state.hostClient.activateTab).toHaveBeenCalledTimes(2);
    },
  );

  it("says a sleeping tab is waking, with its address, while its wake has not answered (V10)", async () => {
    const asleep = { ...firstPage, tabState: "asleep" } as PageInput;
    state.activate = () => new Promise(() => {});
    const { container } = await setup(
      { sessionId: "chosen" },
      { snapshot: snapshot([session("chosen", "ready", [asleep])]) },
    );
    await settle();
    expect(container.textContent).toContain("Waking this tab…");
    expect(container.textContent?.replace(/[\u2060\u200B]/gu, "")).toContain(firstPage.url);
    expect(container.textContent).not.toContain("Opening…");
  });

  it("keeps its selection by tabId through a catalog replacement, and asks the Host only once", async () => {
    const { container, render } = await setup({ sessionId: "chosen" }, { snapshot: twoPages() });
    state.tabsComplete = false;
    state.snapshot = snapshot([]);
    await render();
    expect(container.textContent).toContain("Viewing chosen");
    state.tabsComplete = true;
    state.snapshot = twoPages();
    await render();
    expect(container.textContent).toContain("Viewing chosen");
    expect(state.setParams).not.toHaveBeenCalled();
    expect(state.goBack).not.toHaveBeenCalled();
    expect(state.hostClient.activateTab).toHaveBeenCalledOnce();
  });

  it("ignores short drags and cancelled gestures, but accepts a fast deliberate flick", async () => {
    await setup({ sessionId: "chosen" }, { snapshot: twoPages() });
    act(() => state.swipe!.onDeactivate({ translationX: -26, velocityX: -100 }));
    act(() => state.swipe!.onDeactivate({ translationX: -120, velocityX: -1000, canceled: true }));
    act(() => state.swipe!.onDeactivate({ translationX: -120, velocityX: 900 }));
    expect(state.setParams).not.toHaveBeenCalled();
    act(() => state.swipe!.onDeactivate({ translationX: -26, velocityX: -730 }));
    expect(state.setParams).toHaveBeenCalledExactlyOnceWith({
      tabId: "page-2",
    });
  });

  it("swipes among the pins from a pin, and among the rest from any other tab", async () => {
    const four = snapshot([
      session("chosen", "ready", [
        firstPage,
        ...[2, 3, 4].map((at) => ({
          id: `page-${at}`,
          title: `Page ${at}`,
          url: `https://${at}.example.com`,
        })),
      ]),
    ]);
    const swipe = (translationX: number) =>
      act(() => state.swipe!.onDeactivate({ translationX, velocityX: 0 }));
    const went = () =>
      state.setParams.mock.calls.splice(0).map(([params]) => (params as { tabId: string }).tabId);
    state.pinned = ["page-3", "page-1"];
    await setup({ sessionId: "chosen" }, { snapshot: four });
    // The last pin: the list's first tab stands after it, and is no neighbour of it.
    swipe(-200);
    expect(went()).toEqual([]);
    swipe(200);
    expect(went()).toEqual(["page-3"]);
    for (const root of roots.splice(0)) act(() => root.unmount());
    await setup({ sessionId: "chosen", tabId: "page-2" }, { snapshot: four });
    swipe(200);
    expect(went()).toEqual([]);
    swipe(-200);
    expect(went()).toEqual(["page-4"]);
  });

  it("pins from the page's menu, and holds Tabs to put a pinned tab in its place", async () => {
    const held = vi.fn<(props: TabsHoldProps) => void>();
    const say = vi.fn();
    state.pins = {
      Hold: (props) => {
        held(props);
        return props.children({});
      },
      holds: () => true,
      say,
      stands: () => () => undefined,
    };
    const organizeTabs = vi.fn(async () => undefined);
    state.hostClient = { organizeTabs };
    const profile = {
      name: "Work",
      profileId: BrowserProfileIdSchema.parse("bpr_00000000-0000-4000-8000-000000000001"),
    };
    const pages = snapshot([
      session("chosen", "ready", [
        { ...firstPage, profile },
        { id: "page-2", profile, title: "Next", url: "https://next.example.com" },
      ]),
    ]);
    const { render } = await setup({ sessionId: "chosen" }, { snapshot: pages });
    await pressAsync(menu(), "Pin tab");
    expect(organizeTabs).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ pinned: true, tabIds: ["page-1"] }),
    );
    expect(say).toHaveBeenLastCalledWith("page-1", "Pinned. Hold Tabs to reach it.");
    state.pinned = ["page-1"];
    await render();
    expect(menu().textContent).toContain("Unpin tab");
    expect(menu().textContent).not.toContain("Pin tab");
    const { front, onOpen } = held.mock.lastCall![0];
    expect(front).toBe("page-1");
    act(() => onOpen(TabIdSchema.parse("page-2")));
    expect(state.setParams).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ tabId: "page-2" }),
    );
    expect(state.dispatch).not.toHaveBeenCalled();
  });

  it.each([
    ["a Mac app", false],
    ["a phone", true],
  ] as const)(
    "leaves %s its pane whole on iPhone Duo's cover screen, its pins rising beside the rail",
    async (_place, phone) => {
      state.safeArea = { bottom: 20, left: 0, right: 84, top: 0 };
      state.metrics = {
        bottomBarInset: 14,
        hasHinge: true,
        height: 678,
        horizontalSizeClass: "compact",
        reservedRegions: [],
        safeArea: state.safeArea,
        verticalBarEdge: "right",
        verticalBarInset: 24,
        width: 466,
      };
      const held = vi.fn<(props: TabsHoldProps) => void>();
      state.pins = {
        Hold: (props) => {
          held(props);
          return props.children({});
        },
        holds: () => true,
        say: vi.fn(),
        stands: () => () => undefined,
      };
      state.extraTabs = [nativeTab(phone)];
      state.activate = async () => nativeViewer(phone);
      const { container } = await setup({ tabId: "tab_native" }, { snapshot: withAgents([]) });
      expect(container.textContent).toContain("view owner-view:1");
      expect(held.mock.lastCall![0].beside).toBe(true);
      // The viewer keeps clear of the edges itself, so its rail can stand in the column beside it.
      for (const edge of ["paddingRight", "paddingEnd", "paddingBottom"])
        expect(styleOf(container, '[data-testid="page-content"]')).not.toHaveProperty(edge);
    },
  );

  it("has no Pin for a Guest page", async () => {
    state.pins = {
      Hold: (props) => props.children({}),
      holds: () => true,
      say: vi.fn(),
      stands: () => () => undefined,
    };
    const guest = twoPages();
    await setup({ sessionId: "chosen" }, { snapshot: guest });
    expect(menu().textContent).toContain("Close tab");
    expect(menu().textContent).not.toContain("Pin tab");
  });

  it("shows a noninteractive preview only in a direction with a neighbour, with no extra activation", async () => {
    motion.reduced = false;
    try {
      const read = vi.fn(async (id: string) => ({
        unchanged: false,
        still: { revision: id, image: `data:image/jpeg;base64,${id}`, width: 390, height: 640 },
      }));
      state.hostClient.readBrowserTabStill = read;
      const { container } = await setup({ sessionId: "chosen" }, { snapshot: twoPages() });
      const preview = () => container.querySelector('[data-testid="tab-swipe-preview"]');
      act(() => state.swipe!.onUpdate({ translationX: 45 }));
      expect(preview()).toBeNull();
      expect(read.mock.calls.some(([id]) => id === "page-2")).toBe(false);
      act(() => state.swipe!.onUpdate({ translationX: -34 }));
      await settle();
      expect(preview()).not.toBeNull();
      expect(read.mock.calls.filter(([id]) => id === "page-2")).toHaveLength(1);
      expect(preview()?.querySelector("img")?.src).toBe("data:image/jpeg;base64,page-2");
      expect(preview()?.getAttribute("aria-hidden")).toBe("true");
      expect(state.hostClient.activateTab).toHaveBeenCalledTimes(1);
      expect(container.querySelectorAll("[data-expected-surface]")).toHaveLength(1);
      act(() => state.swipe!.onUpdate({ translationX: 45 }));
      expect(preview()).toBeNull();
      expect(state.setParams).not.toHaveBeenCalled();
    } finally {
      motion.reduced = true;
    }
  });

  it("brings the next tab's address in beside this one's, never a bar without one", async () => {
    motion.reduced = false;
    try {
      const { container } = await setup({ sessionId: "chosen" }, { snapshot: twoPages() });
      const words = () => container.querySelector('[aria-label^="Address, "]')!.textContent;
      const next = "next.example.com";
      expect(words()).not.toContain(next);
      act(() => state.swipe!.onUpdate({ translationX: -34 }));
      expect(words()).toContain(next);
      // Let go halfway, only this page's is left.
      act(() => state.swipe!.onUpdate({ translationX: 45 }));
      expect(words()).not.toContain(next);
    } finally {
      motion.reduced = true;
    }
  });

  it("keeps the bar over both pages of a swipe, which come in under it", async () => {
    motion.reduced = false;
    try {
      const { container } = await setup({ sessionId: "chosen" }, { snapshot: twoPages() });
      act(() => state.swipe!.onUpdate({ translationX: -104 }));
      const preview = container.querySelector('[data-testid="tab-swipe-preview"]')!;
      for (const over of ["tab-swipe-page", "page-toolbar"]) {
        const drawn = container.querySelector(`[data-testid="${over}"]`)!;
        expect(preview.contains(drawn)).toBe(false);
        // Later in the tree is nearer the person.
        expect(
          preview.compareDocumentPosition(drawn) & Node.DOCUMENT_POSITION_FOLLOWING,
          over,
        ).toBeTruthy();
      }
    } finally {
      motion.reduced = true;
    }
  });

  it("previews and opens the next tab on a rightward swipe in RTL", async () => {
    motion.reduced = false;
    Object.assign(I18nManager, { isRTL: true });
    try {
      const { container } = await setup({ sessionId: "chosen" }, { snapshot: twoPages() });
      const preview = () => container.querySelector('[data-testid="tab-swipe-preview"]');
      act(() => state.swipe!.onUpdate({ translationX: -80 }));
      expect(preview()).toBeNull();
      act(() => state.swipe!.onUpdate({ translationX: 110 }));
      expect(preview()).not.toBeNull();
      act(() => state.swipe!.onDeactivate({ translationX: 110, velocityX: 160 }));
      expect(state.setParams).toHaveBeenCalledExactlyOnceWith({
        tabId: "page-2",
      });
    } finally {
      Object.assign(I18nManager, { isRTL: false });
      motion.reduced = true;
    }
  });

  it("switches once a deliberate swipe settles with motion enabled", async () => {
    motion.reduced = false;
    try {
      await setup({ sessionId: "chosen" }, { snapshot: twoPages() });
      act(() => state.swipe!.onUpdate({ translationX: -104 }));
      act(() => state.swipe!.onDeactivate({ translationX: -104, velocityX: -157 }));
      expect(state.setParams).toHaveBeenCalledExactlyOnceWith({
        tabId: "page-2",
      });
      expect(state.hostClient.activateTab).toHaveBeenCalledTimes(1);
    } finally {
      motion.reduced = true;
    }
  });

  /** Whether the picture of the tab swiped to stands in for its page, which is out of the way. */
  const standsIn = (container: HTMLElement) =>
    container.querySelector('[data-testid="tab-swipe-preview"]') !== null &&
    JSON.parse(
      container.querySelector<HTMLElement>('[data-testid="tab-swipe-page"]')!.dataset["style"]!,
    ).opacity < 0.1;

  it.each(["Show picture", "Protect picture"])(
    "keeps the same preview through activation until the new page reports %s",
    async (action) => {
      motion.reduced = false;
      try {
        const { container, render, route } = await setup(
          { sessionId: "chosen" },
          { snapshot: twoPages() },
        );
        act(() => state.swipe!.onUpdate({ translationX: -104 }));
        const preview = () => container.querySelector('[data-testid="tab-swipe-preview"]');
        const held = preview();
        expect(held).not.toBeNull();
        act(() => state.swipe!.onDeactivate({ translationX: -104, velocityX: -157 }));
        const opening = Promise.withResolvers<TabViewer>();
        state.activate = () => opening.promise;
        route.params = { ...route.params, tabId: "page-2" };
        await render();
        expect(preview()).toBe(held);
        expect(container.querySelector("[data-expected-surface]")).toBeNull();
        await act(async () =>
          opening.resolve({
            kind: "page",
            sessionId: "chosen" as never,
            surfaceId: "page-2" as TabId,
          }),
        );
        expect(preview()).toBe(held);
        expect(standsIn(container)).toBe(true);
        const button = [...container.querySelectorAll("button")].find(
          (button) => button.textContent === action,
        );
        expect(button).toBeDefined();
        act(() => button?.click());
        expect(standsIn(container)).toBe(false);
      } finally {
        motion.reduced = true;
      }
    },
  );

  it("keeps a cold swipe covered until the declared mobile layout and decoded geometry agree", async () => {
    motion.reduced = false;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      state.layout = { width: 382, height: 575 };
      let next: BrowserViewerSurface | undefined;
      state.hostClient.browserViewerSurface = (sessionId: string, id: string) =>
        id === "page-2" ? next : viewerSurface(sessionId, id);
      const { container, render, route } = await setup(
        { sessionId: "chosen" },
        { snapshot: twoPages() },
      );
      act(() => state.swipe!.onUpdate({ translationX: -104 }));
      const preview = () => container.querySelector('[data-testid="tab-swipe-preview"]');
      const held = preview();
      expect(held).not.toBeNull();
      act(() => state.swipe!.onDeactivate({ translationX: -104, velocityX: -157 }));
      route.params = { ...route.params, tabId: "page-2" };
      await render();
      // The still decoded before control admission. An old desktop frame follows it.
      press(container, "Show picture");
      expect(preview()).toBe(held);
      next = { ...viewerSurface("chosen", "page-2")!, mobileViewport: false, geometryRevision: 6 };
      await render();
      press(container, "Desktop frame");
      press(container, "Show picture");
      expect(preview()).toBe(held);
      next = { ...next, mobileViewport: true, sizeOwner: "self" };
      await render();
      press(container, "Phone frame");
      press(container, "Show picture");
      expect(preview()).toBe(held);
      expect(standsIn(container)).toBe(true);
      next = { ...next, geometryRevision: 7 };
      await render();
      press(container, "Show picture");
      expect(standsIn(container)).toBe(false);
      // Behind the page by now, the picture goes a moment later.
      act(() => {
        vi.advanceTimersByTime(100);
      });
      expect(preview()).toBeNull();
    } finally {
      vi.useRealTimers();
      motion.reduced = true;
    }
  });

  it.each([599, 600])(
    "keeps toolbar placement and submits the address to the activated page at %i points",
    async (width) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      onTestFinished(() => {
        vi.useRealTimers();
      });
      state.layout = state.window = { width, height: 900 };
      const send = vi.fn();
      state.hostClient = { sendBrowserCommand: send, browserPreferences: {} };
      const { container, render, route } = await setup(
        { sessionId: "chosen" },
        { snapshot: twoPages() },
      );
      const opening = Promise.withResolvers<TabViewer>();
      state.activate = () => opening.promise;
      route.params = { ...route.params, tabId: "page-2" };
      await render();
      const toolbar = () => container.querySelector('[data-testid="page-toolbar"]');
      const held = toolbar();
      expect(held).not.toBeNull();
      // An unpaired streamed page's bar floats: over its head where it is wide, else its foot.
      expect(!!held?.closest('[data-testid="page-head-floating"]')).toBe(width >= 600);
      expect(!!held?.closest('[data-testid="page-foot-edge"]')).toBe(width < 600);
      expect(container.querySelector('[data-testid="page-head"]')).toBeNull();
      expect(container.querySelector('[aria-label^="Tabs"]')).not.toBeNull();
      expect(container.querySelector('[aria-label="More"]')).not.toBeNull();
      press(container, "Address, next.example.com");
      expect(state.dispatch).toHaveBeenLastCalledWith(
        search({ address: { tabId: "page-2", url: "https://next.example.com" } }),
      );
      // Search hands the address back while the page is still coming: it waits for the page.
      route.params = { ...route.params, goTo: { typed: true, url: "https://example.org/" } };
      await render();
      expect(send).not.toHaveBeenCalled();
      expect(state.setParams).not.toHaveBeenCalled();
      await act(async () =>
        opening.resolve({
          kind: "page",
          sessionId: "chosen" as never,
          surfaceId: "page-2" as TabId,
        }),
      );
      expect(send).toHaveBeenCalledExactlyOnceWith("chosen", {
        type: "navigation.go",
        surfaceId: "page-2",
        typed: true,
        url: "https://example.org/",
      });
      expect(state.setParams.mock.calls).toEqual([[{ goTo: undefined }]]);
      expect(!!toolbar()?.closest('[data-testid="page-head-floating"]')).toBe(width >= 600);
    },
  );

  it("can swipe past a slow page and ignores its late activation", async () => {
    const { container, render, route } = await setup(
      { sessionId: "chosen" },
      { snapshot: twoPages() },
    );
    const opening = Promise.withResolvers<TabViewer>();
    state.activate = () => opening.promise;
    route.params = { ...route.params, tabId: "page-2" };
    await render();
    expect(container.querySelector('[data-testid="pending-page"]')).not.toBeNull();
    act(() => state.swipe!.onDeactivate({ translationX: 200 }));
    expect(state.setParams).toHaveBeenLastCalledWith(expect.objectContaining({ tabId: "page-1" }));
    state.activate = null;
    route.params = { ...route.params, tabId: "page-1" };
    await render();
    await act(async () =>
      opening.resolve({ kind: "page", sessionId: "chosen" as never, surfaceId: "page-2" as TabId }),
    );
    expect(
      container.querySelector("[data-expected-surface]")?.getAttribute("data-expected-surface"),
    ).toBe("page-1");
  });

  it("swipes to the next page in browser order and detaches the previous input target during activation", async () => {
    const { container, render, route } = await setup(
      { sessionId: "chosen" },
      { snapshot: twoPages() },
    );
    // The first page has nothing before it.
    act(() => state.swipe!.onDeactivate({ translationX: 200 }));
    expect(state.setParams).not.toHaveBeenCalled();
    act(() => state.swipe!.onDeactivate({ translationX: -200 }));
    expect(state.setParams).toHaveBeenCalledExactlyOnceWith({
      tabId: "page-2",
    });
    const opening = Promise.withResolvers<TabViewer>();
    state.activate = () => opening.promise;
    route.params = { ...route.params, tabId: "page-2" };
    await render();
    expect(container.textContent).not.toContain("Opening…");
    expect(container.textContent).not.toContain("Viewing chosen");
    expect(container.textContent).toContain("example.com");
    expect(container.querySelector("[data-expected-surface]")).toBeNull();
    const bar = container.querySelector('[data-testid="page-toolbar"]');
    expect(bar).not.toBeNull();
    await act(async () =>
      opening.resolve({ kind: "page", sessionId: "chosen" as never, surfaceId: "page-2" as TabId }),
    );
    expect(container.querySelector('[data-testid="page-toolbar"]')).toBe(bar);
    expect(
      container.querySelector("[data-expected-surface]")?.getAttribute("data-expected-surface"),
    ).toBe("page-2");
  });

  it("stays on the page and explains a failed close", async () => {
    const closeTabs = vi.fn(async () => ({
      closed: [],
      failed: [{ tabId: "page-1", error: { code: "conflict", message: "Try again.", next: null } }],
    }));
    state.hostClient = { closeTabs };
    const { container } = await setup({ sessionId: "chosen" }, { snapshot: twoPages() });
    await pressAsync(menu(), "Close tab");
    // The Host's own sentence is never shown; the refusal is said in the app's words.
    expect(container.textContent).toContain("Couldn't close this tab.");
    expect(container.textContent).not.toContain("Try again.");
    await pressAsync(container, "Couldn't close this tab.");
    expect(container.textContent).not.toContain("Couldn't close this tab.");
    expect(state.setParams).not.toHaveBeenCalled();
    expect(state.goBack).not.toHaveBeenCalled();
  });

  it("asks where a new tab goes before there is one", async () => {
    const openTab = vi.fn(async () => ({ tabId: "new-page" }));
    state.hostClient = { openTab };
    await setup({ sessionId: "chosen" }, { snapshot: twoPages() });
    await pressAsync(menu(), "New tab");
    expect(openTab).not.toHaveBeenCalled();
    expect(state.dispatch).toHaveBeenCalledExactlyOnceWith(search({}));
  });

  it("signs the page's site in with Chrome from the page's menu and reloads the page", async () => {
    const outcome = {
      profileName: null,
      site: "https://example.com",
      sourceName: "Chrome on Mac",
      status: "applied",
    };
    const dispatch = vi.fn(async () => ({ outcome, type: "browser.session.sign-in" }));
    const sendBrowserCommand = vi.fn();
    state.hostClient = {
      dispatch,
      retainBrowserViewer: () => () => undefined,
      rpc: {},
      sendBrowserCommand,
    };
    state.hostClient.browserViewerState = () => liveFeed;
    state.hostClient.browserFrames ??= { subscribe: () => () => undefined };
    const { container, render } = await setup({
      sessionId: "delegate",
      tabId: "srf_00000000-0000-4000-8000-000000000001",
    });
    state.snapshot = snapshot([mailSession("delegate")]);
    await render();
    // Not a permanent block under the page: it is asked for.
    expect(
      container
        .querySelector('[data-testid="browser-page"]')
        ?.textContent?.replace(menu().textContent ?? "", ""),
    ).not.toContain("Sign in with Chrome");

    press(menu(), "Sign in with Chrome");
    await pressAsync(container, "Sign in with Chrome");
    expect(dispatch).toHaveBeenCalledExactlyOnceWith({
      idempotencyKey: expect.any(String),
      sessionId: "delegate",
      sourceId: null,
      type: "browser.session.sign-in",
      url: "https://mail.example.com/inbox",
    });
    expect(sendBrowserCommand).toHaveBeenCalledWith("delegate", {
      type: "navigation.reload",
      surfaceId: "srf_00000000-0000-4000-8000-000000000001",
    });
    expect(container.textContent).toContain(
      `Signed in to ${addressWords("example.com")} with Chrome on Mac.`,
    );
  });

  it("asks which Chrome when several are signed in, and says how to fix an offline one", async () => {
    const dispatch = vi
      .fn()
      .mockResolvedValueOnce({
        outcome: {
          problem: "choose-source",
          site: "https://example.com",
          sourceName: null,
          status: "problem",
        },
        type: "browser.session.sign-in",
      })
      .mockResolvedValueOnce({
        outcome: {
          problem: "chrome-offline",
          site: "https://example.com",
          sourceName: "Work Chrome",
          status: "problem",
        },
        type: "browser.session.sign-in",
      });
    const inspect = vi.fn(async () => ({
      data: {
        candidates: [
          { name: "Chrome on Mac", sourceId: "bsr_mac", status: "available" },
          { name: "Work Chrome", sourceId: "bsr_work", status: "available" },
        ],
        site: "https://example.com",
      },
      ok: true,
    }));
    const sendBrowserCommand = vi.fn();
    state.hostClient = {
      dispatch,
      rpc: { "browser.sources.inspect": inspect },
      sendBrowserCommand,
    };
    state.hostClient.browserViewerState = () => liveFeed;
    state.hostClient.browserFrames ??= { subscribe: () => () => undefined };
    const { container, render } = await setup({
      sessionId: "delegate",
      tabId: "srf_00000000-0000-4000-8000-000000000001",
    });
    state.snapshot = snapshot([mailSession("delegate")]);
    await render();

    press(menu(), "Sign in with Chrome");
    // The site is remembered for the Workspace, which the action says before any tap.
    expect(container.textContent).toContain(
      `Your agent will be able to use ${addressWords("example.com")} as you.`,
    );
    await pressAsync(container, "Sign in with Chrome");
    expect(inspect).toHaveBeenCalledWith({ url: "https://mail.example.com/inbox" });
    expect(container.textContent).toContain(
      `Choose the Chrome to use for ${addressWords("example.com")}`,
    );

    await pressAsync(container, "Work Chrome");
    expect(dispatch).toHaveBeenLastCalledWith(
      expect.objectContaining({ sourceId: "bsr_work", type: "browser.session.sign-in" }),
    );
    expect(container.textContent).toContain("Work Chrome isn’t connected");
    expect(container.textContent).toContain(
      "Check that it’s open with the Opensteer extension on, or reconnect it.",
    );
    expect(sendBrowserCommand).not.toHaveBeenCalled();
  });

  it("keeps an exact browser link when the session ends, and never shows another browser", async () => {
    const { container, render } = await setup({ sessionId: "chosen" });
    state.snapshot = snapshot([mailSession("other"), session("chosen")]);
    await render();
    expect(container.textContent).toContain("Viewing chosen");
    state.snapshot = snapshot([mailSession("other"), session("chosen", "closed")]);
    await render();
    expect(container.textContent).toContain("This page is asleep");
    expect(container.textContent).not.toContain("Viewing other");
    await pressAsync(container, "Open again");
    // Open again is the person's own Open.
    expect(state.hostClient.activateTab).toHaveBeenCalledTimes(2);
    expect(state.hostClient.activateTab).toHaveBeenLastCalledWith("page-1", asked(true));
    expect(container.textContent).not.toContain("Viewing other");
    expect(state.dispatch).not.toHaveBeenCalled();
  });

  it("refreshes coming back into view, not out from under a sheet, and keeps the exact view while other browsers arrive", async () => {
    const { container, render } = await setup({ sessionId: "chosen" });
    expect(state.refresh).toHaveBeenCalledTimes(0);
    state.snapshot = snapshot([session("chosen"), session("new")]);
    await render();
    expect(container.textContent).toContain("Viewing chosen");
    expect(container.textContent).not.toContain("Viewing new");
    state.focused = false;
    await render();
    state.focused = true;
    await render();
    expect(state.refresh).toHaveBeenCalledTimes(0);
    state.focused = false;
    state.drawn = false;
    await render();
    state.focused = true;
    state.drawn = true;
    await render();
    expect(state.refresh).toHaveBeenCalledTimes(0);
  });

  it("gates another deployment and a signed-out viewer, showing neither the page", async () => {
    const { container, render } = await setup({ sessionId: "chosen" });
    state.snapshot = snapshot([session("chosen")]);
    state.deploymentId = "deployment-b";
    await render();
    expect(container.querySelector('[data-gate="deployment"]')).not.toBeNull();
    expect(container.textContent).not.toContain("Viewing chosen");
    state.deploymentId = "deployment-a";
    state.snapshot = { ...state.snapshot, session: "authentication-required", user: null };
    await render();
    expect(container.querySelector('[data-gate="connection"]')).not.toBeNull();
    expect(container.textContent).not.toContain("Viewing chosen");
  });
});

/*
 * Who is in the page, on its bar. What can go wrong: an agent is picked from
 * the route rather than the page's occupants; tapping the agent pushes a
 * second copy of the Thread already under the page; several agents are not
 * offered as a choice; an older Host's anonymous acting is dropped or made
 * tappable; Ask loses the page on its way to a new task; the route's
 * origin changes what the screen shows.
 */
describe("the page's bar", () => {
  const sessionId = "bsn_00000000-0000-4000-8000-0000000000aa";
  async function openPage(occupants: readonly Occupant[], params: Partial<TestRoute> = {}) {
    const opened = await setup({ sessionId, tabId: "page-1", ...params } as Partial<TestRoute>);
    state.snapshot = withAgents([occupied(sessionId, occupants)]);
    await opened.render();
    return opened;
  }

  it("lets the fade a tab came in with from New tab go once it has arrived, so it leaves as any tab does", async () => {
    await openPage([], { arrival: "new-tab" });
    const ended = (closing: boolean) =>
      act(() => {
        for (const end of state.transitionEnd) end({ data: { closing } });
      });
    ended(true);
    expect(state.setParams).not.toHaveBeenCalledWith({ arrival: undefined });
    ended(false);
    expect(state.setParams).toHaveBeenCalledExactlyOnceWith({ arrival: undefined });
  });

  it("scopes card-zoom arrival and cancellation to the captured zoomId and never calls cancel(undefined)", async () => {
    let nextRafId = 1;
    const rafQueue = new Map<number, FrameRequestCallback>();
    const rafSpy = vi
      .spyOn(globalThis, "requestAnimationFrame")
      .mockImplementation((cb: FrameRequestCallback) => {
        const id = nextRafId++;
        rafQueue.set(id, cb);
        return id;
      });
    const cancelRafSpy = vi.spyOn(globalThis, "cancelAnimationFrame").mockImplementation((id) => {
      if (typeof id === "number") rafQueue.delete(id);
    });
    try {
      // 1. When no zoom is active (`activeId() === null`), useArrivalSettled bails out and never calls cancel(undefined).
      const idleZoom = {
        activeId: vi.fn(() => null),
        arrived: vi.fn(),
        cancel: vi.fn(),
        open: vi.fn(),
      };
      state.zoom = idleZoom;
      await openPage([], { arrival: "card" });
      act(() => {
        for (const root of roots.splice(0)) root.unmount();
      });
      expect(idleZoom.arrived).not.toHaveBeenCalled();
      expect(idleZoom.cancel).not.toHaveBeenCalled();

      // 2. When a zoom is active (`activeId() === 7`), passes 7 to both arrived(7) and cancel(7).
      let currentId: number | null = 7;
      const activeZoom = {
        activeId: vi.fn(() => currentId),
        arrived: vi.fn(),
        cancel: vi.fn(),
        open: vi.fn(),
      };
      state.zoom = activeZoom;
      await openPage([], { arrival: "card" });
      // Even if activeId later changes to another zoom, this screen stays scoped to zoomId 7.
      currentId = 9;
      act(() => {
        const pending = [...rafQueue.values()];
        rafQueue.clear();
        for (const cb of pending) cb(16);
      });
      expect(activeZoom.arrived).toHaveBeenCalledExactlyOnceWith(7);
      act(() => {
        for (const root of roots.splice(0)) root.unmount();
      });
      expect(activeZoom.cancel).toHaveBeenCalled();
      for (const call of activeZoom.cancel.mock.calls) {
        expect(call).toEqual([7]);
      }
    } finally {
      rafSpy.mockRestore();
      cancelRafSpy.mockRestore();
    }
  });

  it("shows who is in the tab from Ask, and opens an agent's Thread from there, back to it when it is under the page", async () => {
    const opened = await openPage([{ acting: true, threadId: "thread-trip" }]);
    expect(opened.container.querySelector('[data-testid="conversation-slot"]')).toBeNull();
    act(() => chatButton().click());
    expect(state.dispatch).toHaveBeenCalledExactlyOnceWith({
      name: "PlaceAgents",
      params: { deploymentId: "deployment-a", tabId: "page-1" },
      type: "PUSH",
    });
    state.dispatch.mockClear();
    // The sheet closes and hands its choice back: the agent's task opens as the bar opens it.
    await choose(opened, { kind: "agent", owner: { kind: "task", threadId: "thread-trip" } });
    expect(state.setParams).toHaveBeenCalledWith({ chosen: undefined });
    expect(state.dispatch).toHaveBeenCalledExactlyOnceWith({
      name: "Thread",
      params: { deploymentId: "deployment-a", threadId: "thread-trip" },
      type: "PUSH",
    });
    state.dispatch.mockClear();
    state.routes = [
      { name: "Home" },
      { name: "Thread", params: { deploymentId: "deployment-a", threadId: "thread-trip" } },
      { key: "page", name: "WorkspaceBrowser", params: { sessionId, tabId: "page-1" } },
    ];
    await choose(opened, { kind: "agent", owner: { kind: "task", threadId: "thread-trip" } });
    expect(state.dispatch).toHaveBeenCalledExactlyOnceWith({ type: "POP", count: 1 });
  });

  it("returns through the task's grid when the chosen agent is the task that opened it", async () => {
    const opened = await openPage([{ acting: true, threadId: "thread-trip" }]);
    state.routes = [
      { name: "Home" },
      { name: "Thread", params: { deploymentId: "deployment-a", threadId: "thread-trip" } },
      {
        name: "ThreadTabs",
        params: { deploymentId: "deployment-a", originThreadId: "thread-trip" },
      },
      { key: "page", name: "WorkspaceBrowser", params: { sessionId, tabId: "page-1" } },
    ];
    await choose(opened, { kind: "agent", owner: { kind: "task", threadId: "thread-trip" } });
    expect(state.dispatch).toHaveBeenCalledExactlyOnceWith({ type: "POP", count: 2 });
  });

  it("pushes the page of the device a tab runs on from the first choice in More, not a slot of the bar", async () => {
    const opened = await setup({ sessionId, tabId: "page-1" } as Partial<TestRoute>);
    state.snapshot = {
      ...withAgents([occupied(sessionId, [])]),
      machines: [{ id: "runner-a", kind: "computer", name: "Studio", status: "online" }],
    } as unknown as HostSnapshot;
    await opened.render();
    expect(element(opened.container, "Runs on Studio")).toBeNull();
    expect(menu().querySelector("button")?.textContent).toBe("Runs on Studio");
    press(menu(), "Runs on Studio");
    expect(state.dispatch).toHaveBeenCalledExactlyOnceWith({
      name: "SettingsDeviceDetail",
      params: { deploymentId: "deployment-a", machineId: "runner-a" },
      type: "PUSH",
    });
  });

  it("names everyone here in the chat button's name, and Ask about this page from the sheet asks in a new task", async () => {
    state.routes = overHome("NewTask");
    const opened = await openPage([
      { lastActiveAt: "2026-10-13T00:05:00.000Z", threadId: "thread-trip" },
      { acting: true, lastActiveAt: "2026-10-13T00:01:00.000Z", threadId: "thread-agent" },
    ]);
    const ask = chatButton();
    expect(ask.getAttribute("aria-label")).toBe(
      "Compare hotels, Working here, and 1 more. In this tab",
    );
    // A button, not a menu: who is here is the sheet's to list.
    expect(ask.tagName).toBe("BUTTON");
    await choose(opened, { kind: "ask" });
    expect(state.dispatch).toHaveBeenCalledExactlyOnceWith({ type: "POP_TO_TOP" });
    expect(state.drafts!.readDraft("deployment-a", "user-a", homeDraft)?.places).toMatchObject([
      { tabId: "page-1", type: "browser-page" },
    ]);
  });

  it("updates live occupants while keeping the companion after its agent departs", async () => {
    state.pair = { height: 1000, width: 744 };
    const { container, render } = await openPage([
      { acting: true, threadId: "thread-trip" },
      { threadId: "thread-agent" },
    ]);
    const agentRows = () =>
      [...menu().querySelectorAll("button")]
        .map((button) => button.textContent)
        .filter((words) => words?.includes(" · "));
    expect(agentRows()[0]).toContain("Tokyo trip");
    state.snapshot = withAgents([
      occupied(sessionId, [
        { threadId: "thread-trip" },
        { acting: true, threadId: "thread-agent" },
      ]),
    ]);
    await render();
    expect(agentRows()[0]).toContain("Compare hotels");
    expect(container.querySelector('[data-testid="conversation-slot"]')?.textContent).toContain(
      "Thread thread-trip beside",
    );
    state.snapshot = withAgents([occupied(sessionId, [])]);
    await render();
    expect(agentRows()).toEqual([]);
    expect(menu().textContent).toContain("New task");
    expect(container.querySelector('[data-testid="conversation-slot"]')?.textContent).toContain(
      "Thread thread-trip beside",
    );
    // The list opens on the conversation the page was opened from, whoever is beside it.
    press(container, "Tabs, 1");
    expect(state.dispatch).toHaveBeenLastCalledWith({
      name: "BrowserTabs",
      params: { deploymentId: "deployment-a", tabId: "page-1", threadId: "thread-parent" },
      type: "PUSH",
    });
    closeBeside(container, "thread-trip");
    expect(container.querySelector('[data-testid="conversation-slot"]')).toBeNull();
    press(container, "Tabs, 1");
    expect(state.dispatch).toHaveBeenLastCalledWith({
      name: "BrowserTabs",
      params: { deploymentId: "deployment-a", tabId: "page-1", threadId: "thread-parent" },
      type: "PUSH",
    });
  });

  it("pushes an agent deeper in the stack", async () => {
    const opened = await openPage([{ threadId: "thread-trip" }]);
    state.routes = [
      { name: "Thread", params: { threadId: "thread-trip" } },
      { name: "Thread", params: { threadId: "thread-agent" } },
      { name: "WorkspaceBrowser" },
    ];
    await choose(opened, { kind: "agent", owner: { kind: "task", threadId: "thread-trip" } });
    expect(state.goBack).not.toHaveBeenCalled();
    expect(state.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "PUSH" }));
  });

  it("asks offline too", async () => {
    state.routes = overHome("NewTask");
    const { render } = await openPage([]);
    state.snapshot = { ...state.snapshot!, network: "offline" };
    await render();
    act(() => chatButton().click());
    expect(state.dispatch).toHaveBeenCalledWith({ type: "POP_TO_TOP" });
  });

  it("names nobody in an empty tab, and its chat button asks", async () => {
    const { container } = await openPage([]);
    expect(container.querySelector('[data-testid="page-toolbar"]')).not.toBeNull();
    // A streamed page keeps its bar standing; only a page on this phone floats one.
    expect(container.querySelector('[data-testid="local-page"]')).toBeNull();
    const ask = chatButton();
    expect(ask.getAttribute("aria-label")).toBe("Ask");
    expect(ask.tagName).toBe("BUTTON");
    expect(ask.dataset["standing"]).toBeUndefined();
  });

  // A page opened from the grid stands over it: popping to the top left the person on the grid.
  it("lands Ask on the new task from a page opened from the grid", async () => {
    state.routes = overHome("Tabs");
    await openPage([]);
    act(() => chatButton().click());
    expect(state.dispatch).toHaveBeenCalledExactlyOnceWith({
      payload: {
        index: 0,
        routes: [
          expect.objectContaining({ name: "Home", state: expect.objectContaining({ index: 0 }) }),
        ],
      },
      type: "RESET",
    });
  });

  it("asks in Home's new task with the page on its one draft, this reader's alone", async () => {
    state.routes = overHome("NewTask");
    await openPage([]);
    const page = {
      sessionId: noBrowserSessionId,
      tabId: "page-1",
      title: "Page",
      type: "browser-page",
      url: "https://example.com",
    };
    const drafts = state.drafts!;
    act(() => chatButton().click());
    expect(state.dispatch).toHaveBeenLastCalledWith({ type: "POP_TO_TOP" });
    expect(drafts.readDraft("deployment-a", "user-a", homeDraft)).toMatchObject({
      places: [page],
    });
    // Whoever signs in next on this Deployment has drafts of their own.
    expect(drafts.readDraft("deployment-a", "user-b", homeDraft)).toBeNull();
  });

  it("puts the asked-about page first on Home's draft, beside the places already on it", async () => {
    await openPage([]);
    const drafts = state.drafts!;
    const picked = BrowserPageContentPartSchema.parse({
      auto: false,
      sessionId,
      tabId: "page-picked",
      title: "Picked from a list",
      type: "browser-page",
      url: "https://picked.example.com",
    });
    const stale = BrowserPageContentPartSchema.parse({
      sessionId,
      tabId: "page-1",
      title: "Page, as it was",
      type: "browser-page",
      url: "https://example.com/before",
    });
    await act(async () => {
      await drafts.writeDraftPlaces("deployment-a", "user-a", homeDraft, [picked, stale]);
    });
    act(() => chatButton().click());
    // The same tab asked about again is the one place, now as it is; a pick stays.
    expect(drafts.readDraft("deployment-a", "user-a", homeDraft)?.places).toMatchObject([
      { tabId: "page-1", title: "Page", url: "https://example.com" },
      { tabId: "page-picked" },
    ]);
  });

  it.each([false, true])(
    "gives a native surface the same Tabs button, counting its list (phone: %s)",
    async (phone) => {
      state.extraTabs = [nativeTab(phone)];
      state.activate = async () => nativeViewer(phone);
      const opened = await setup({ tabId: "tab_native", threadId: undefined });
      state.snapshot = withAgents([occupied(sessionId, [])]);
      await opened.render();
      expect(opened.container.querySelector('[data-tab="tab_native"]')).not.toBeNull();
      press(opened.container, "Tabs, 2");
      expect(state.dispatch).toHaveBeenLastCalledWith({
        name: "BrowserTabs",
        params: { deploymentId: "deployment-a", tabId: "tab_native" },
        type: "PUSH",
      });
    },
  );

  it.each([false, true])(
    "Ask on a native surface includes no invented web page (phone: %s)",
    async (phone) => {
      state.extraTabs = [nativeTab(phone)];
      state.activate = async () => nativeViewer(phone);
      const opened = await setup({ tabId: "tab_native" });
      state.snapshot = withAgents([]);
      state.routes = overHome("NewTask");
      await opened.render();
      // A page an earlier Ask left on Home's draft does not stand for this one;
      // the words beside it stay.
      const earlier = BrowserPageContentPartSchema.parse({
        sessionId: "bsn_00000000-0000-4000-8000-0000000000aa",
        tabId: "page-1",
        title: "Earlier page",
        type: "browser-page",
        url: "https://example.com",
      });
      await act(async () => {
        await state.drafts!.writeDraft("deployment-a", "user-a", homeDraft, "Earlier words");
        await state.drafts!.writeDraftPlaces("deployment-a", "user-a", homeDraft, [earlier]);
      });
      act(() => chatButton().click());
      expect(state.dispatch).toHaveBeenCalledWith({ type: "POP_TO_TOP" });
      await vi.waitFor(
        () =>
          expect(
            state.drafts!.readDraft("deployment-a", "user-a", homeDraft)?.places,
            "the earlier page never came off Home's draft",
          ).toBeUndefined(),
        { timeout: 2_000 },
      );
      expect(state.drafts!.readDraft("deployment-a", "user-a", homeDraft)?.text).toBe(
        "Earlier words",
      );
    },
  );

  it("shows the same page whichever way it was reached", async () => {
    const occupants = [{ acting: true, threadId: "thread-trip" }];
    const fromTask = await openPage(occupants, { threadId: "thread-agent" });
    const fromTabs = await openPage(occupants, {
      scope: "tabs",
      // A previous release's route from Tabs still named a conversation.
      threadId: "thread-agent",
    } as unknown as Partial<TestRoute>);
    expect(fromTabs.container.innerHTML).toBe(fromTask.container.innerHTML);
    // Who is here is the page's occupant, never the conversation the route names.
    expect(element(fromTabs.container, "Tokyo trip, Working here. In this tab")).not.toBeNull();
    expect(fromTabs.container.textContent).not.toContain("Compare hotels");
  });
});

/*
 * An Opensteer App as a tab. What can go wrong: the view address reaches the
 * route; there is no way to close it, or a failed close loses the tab; closing
 * stops its server; a tab closed elsewhere keeps running; the keyboard lifts
 * the wrong pane.
 */
describe("a plugin page open as a tab", () => {
  const pluginId = "app_11111111-1111-4111-8111-111111111111";
  const budget = () =>
    tabFixture({
      tabId: TabIdSchema.parse("tab_budget"),
      kind: "plugin",
      pluginId,
      title: "Budget",
      computer: studio,
    });
  /** The plugin page open as its tab; `taskId` is the conversation its record says published it. */
  async function openApp(taskId: string | null = null) {
    const closeTabs = vi.fn(async (tabIds: readonly string[]) => ({ closed: tabIds, failed: [] }));
    const viewPluginPage = vi.fn(async () => ({
      title: "Budget",
      url: `https://host.test/v1/plugin-pages/${pluginId}/dark/token/`,
    }));
    const record = (publishedBy: string | null) => ({
      ok: true,
      data: { plugin: { id: pluginId, name: "Budget", taskId: publishedBy } },
    });
    const getPlugin = vi.fn(async () => record(taskId));
    const dispatch = vi.fn();
    state.hostClient = {
      closeTabs,
      dispatch,
      rpc: { "plugins.get": getPlugin },
      subscribePluginsChanged: () => () => undefined,
      viewPluginPage,
    };
    state.extraTabs = [budget()];
    const opened = await setup({ tabId: "tab_budget" });
    state.snapshot = withAgents([]);
    await opened.render();
    return { ...opened, closeTabs, dispatch, getPlugin, record, viewPluginPage };
  }
  const webView = () => document.querySelector("[data-testid='app-webview']");
  /** The app's menu, behind its name in the native bar. */
  const appMenu = () => {
    const pill = element(header(), "Budget. Actions");
    if (pill === null) throw new Error("The bar has no app menu.");
    return pill;
  };

  it("fills the page under its name in the native bar, with no bar of its own", async () => {
    await openApp();
    expect(state.setOptions).toHaveBeenLastCalledWith(
      expect.objectContaining({ headerTransparent: true, title: "Budget" }),
    );
    expect(JSON.parse(webView()!.getAttribute("data-style")!)).toMatchObject({ flex: 1 });
    expect(document.querySelector("[data-testid='page-toolbar']")).toBeNull();
    expect(webView()?.getAttribute("data-uri")).toContain(pluginId);
  });

  it("takes its name out of the bar when it leaves, as at a sign-out", async () => {
    await openApp();
    act(() => roots.pop()?.unmount());
    const left = Object.assign(
      {},
      ...state.setOptions.mock.calls.map(([value]) => value as object),
    ) as object;
    expect(left).toMatchObject({ headerTitle: "Tabs", headerTransparent: false, title: "Tabs" });
  });

  it("links a stopped plugin tab to its settings without activating it", async () => {
    state.extraTabs = [
      {
        ...budget(),
        state: "unavailable",
        unavailableCode: "plugin-stopped",
        unavailableReason: "This plugin's server is stopped.",
      },
    ];
    const { container } = await setup({ tabId: "tab_budget" });
    expect(container.textContent).toContain("This plugin's server is stopped.");
    expect(container.textContent).toContain("Close tab");
    await pressAsync(container, "Plugin settings");
    expect(state.dispatch).toHaveBeenCalledExactlyOnceWith({
      name: "PluginDetail",
      params: { deploymentId: "deployment-a", pluginId },
      type: "PUSH",
    });
    expect(state.hostClient.activateTab).not.toHaveBeenCalled();
  });

  it("carries the Tabs button in its bar, as every tab's bar does", async () => {
    await openApp();
    const bar = header();
    const tabs = [...bar.querySelectorAll("button")].find((each) =>
      each.getAttribute("aria-label")?.startsWith("Tabs, "),
    );
    expect(tabs).toBeDefined();
    act(() => tabs!.click());
    expect(state.dispatch).toHaveBeenLastCalledWith(
      expect.objectContaining({ name: "BrowserTabs", type: "PUSH" }),
    );
  });

  it("asks in and opens the conversation that made it, as its record says, and neither once that is gone", async () => {
    const { getPlugin, record, render } = await openApp("thread-app");
    const made = {
      name: "Thread",
      params: { deploymentId: "deployment-a", threadId: "thread-app" },
      type: "PUSH",
    };
    press(appMenu(), "Open its conversation");
    expect(state.dispatch).toHaveBeenLastCalledWith(made);
    state.dispatch.mockClear();
    press(appMenu(), "Ask about this app");
    expect(state.dispatch).toHaveBeenCalledExactlyOnceWith(made);
    // The conversation is deleted: the plugin's next record names none.
    getPlugin.mockResolvedValue(record(null));
    state.snapshot = { ...state.snapshot!, pluginsRevision: 1 } as HostSnapshot;
    await render();
    expect(appMenu().textContent).not.toContain("Open its conversation");
    expect(appMenu().textContent).not.toContain("Ask about this app");
    expect(appMenu().textContent).toContain("New task");
  });

  // The app's Tabs is the system's own bar button, which cannot be held, so the notice says where
  // the pin is instead.
  it("pins its tab from the bar's menu", async () => {
    const say = vi.fn();
    state.pins = {
      Hold: (props) => props.children({}),
      holds: () => false,
      say,
      stands: () => () => undefined,
    };
    await openApp();
    const organizeTabs = vi.fn(async () => undefined);
    Object.assign(state.hostClient, { organizeTabs });
    state.snapshot = withAgents([]);
    syncTabs();
    act(() => {
      for (const listener of clientListeners) listener();
    });
    await settle();
    await pressAsync(appMenu(), "Pin tab");
    expect(organizeTabs).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ pinned: true, tabIds: ["tab_budget"] }),
    );
    expect(say).toHaveBeenLastCalledWith("tab_budget", "Pinned. Find it on Tabs.");
  });

  it("closes only its tab from the bar, never its server, and leaves once the list drops it", async () => {
    const { closeTabs, dispatch, render } = await openApp();
    await pressAsync(appMenu(), "Close tab");
    expect(closeTabs).toHaveBeenCalledExactlyOnceWith(["tab_budget"]);
    expect(dispatch).not.toHaveBeenCalled();
    state.extraTabs = [];
    state.snapshot = withAgents([]);
    await render();
    expect(state.goBack).toHaveBeenCalledOnce();
  });

  it("stays and explains a failed close, with the app back and a way to retry", async () => {
    const { container, closeTabs } = await openApp();
    closeTabs.mockRejectedValueOnce(new Error("The Host refused."));
    await pressAsync(appMenu(), "Close tab");
    expect(container.textContent).toContain("Couldn't confirm this tab closed.");
    expect(webView()).not.toBeNull();
    await pressAsync(container, "Try again");
    expect(closeTabs).toHaveBeenCalledTimes(2);
  });

  it("retries a failed app load from the tab's Reload menu", async () => {
    state.realAppView = true;
    const { container, viewPluginPage } = await openApp();
    const first = webView();
    expect(first).not.toBeNull();
    await pressAsync(container, "Fail app load");
    expect(webView()).toBeNull();
    expect(container.textContent).toContain("Could not load this app");
    await pressAsync(appMenu(), "Reload");
    expect(viewPluginPage).toHaveBeenCalledTimes(2);
    expect(webView()).not.toBeNull();
    expect(webView()).not.toBe(first);
  });

  it("destroys the WebView when another screen covers its app page", async () => {
    const { render } = await openApp();
    const first = webView();
    expect(first).not.toBeNull();
    state.focused = state.drawn = false;
    await render();
    expect(webView()).toBeNull();
    state.focused = state.drawn = true;
    await render();
    expect(webView()).not.toBeNull();
    expect(webView()).not.toBe(first);
  });

  it("keeps the WebView, with what was typed in the app, under a sheet", async () => {
    const { container, render } = await openApp();
    const first = webView();
    expect(first).not.toBeNull();
    // Simulate a recent touch inside the app, then open a sheet over it.
    first!.parentElement?.dispatchEvent(new Event("touchstart", { bubbles: true }));
    state.focused = false;
    await render();
    expect(webView()).toBe(first);
    state.dispatch.mockClear();
    await pressAsync(container, "Send app action");
    expect(state.dispatch).not.toHaveBeenCalled();
    state.focused = true;
    await render();
    first!.parentElement?.dispatchEvent(new Event("touchstart", { bubbles: true }));
    await pressAsync(container, "Send app action");
    expect(state.dispatch).toHaveBeenCalledWith({
      type: "NAVIGATE",
      payload: {
        name: "Home",
        params: { deploymentId: "", compose: undefined, folder: undefined },
      },
    });
  });

  it("keeps the WebView when the phone locks or another app comes forward", async () => {
    const { render } = await openApp();
    const first = webView();
    expect(first).not.toBeNull();
    state.foreground = false;
    await render();
    expect(webView()).toBe(first);
  });

  it("waits for the tab list before declaring a cold app route closed", async () => {
    state.tabsComplete = false;
    const { container } = await setup({ tabId: "tab_budget" }, { snapshot: withAgents([]) });
    expect(container.textContent).not.toContain("This tab was closed");
    expect(container.textContent).toContain("Opening…");
    expect(webView()).toBeNull();
  });

  it("lifts for a field in the app, but not for a composer beside it", async () => {
    state.pair = { height: 760, width: 1100 };
    const { render } = await openApp();
    const slot = () => document.querySelector("[data-testid='page-slot']")!;
    state.keyboard = true;
    await render();
    expect(slot().getAttribute("data-avoids")).toBe("true");
    state.focusedInput = {};
    state.keyboard = false;
    await render();
    state.keyboard = true;
    await render();
    expect(slot().getAttribute("data-avoids")).toBe("false");
  });
});

/*
 * Every kind by its tabId: a Mac window and a phone show exactly the owner view
 * the Host's activation answered, a closed tab offers Reopen and never a
 * sibling, and an unavailable one says why.
 */
describe("any kind of tab, by its tabId", () => {
  it.each([false, true])(
    "shows the exact owner view the Host opened for it (phone: %s)",
    async (phone) => {
      state.extraTabs = [nativeTab(phone)];
      state.activate = vi.fn(async () => nativeViewer(phone, 7));
      const { container, render } = await setup(
        { tabId: "tab_native" },
        { snapshot: withAgents([]) },
      );
      expect(container.textContent).toContain(
        `${phone ? "Phone" : "Mac app com.apple.notes"} view owner-view:7`,
      );
      // Only the person's Open may wake a phone: asking again on return to the foreground may not.
      expect(state.hostClient.activateTab).toHaveBeenCalledExactlyOnceWith(
        "tab_native",
        asked(true),
      );
      state.foreground = false;
      await render();
      state.foreground = true;
      await render();
      expect(state.hostClient.activateTab).toHaveBeenCalledTimes(2);
      expect(state.hostClient.activateTab).toHaveBeenLastCalledWith("tab_native", asked(false));
      expect(container.textContent).toContain("view owner-view:7");
    },
  );

  it("lets a phone chosen in place, from Tabs or New tab, wake; the tab landed on after a close never does", async () => {
    const phone = nativeTab(true, { tabId: TabIdSchema.parse("tab_phone") });
    state.extraTabs = [nativeTab(false), phone];
    state.activate = vi.fn(async (tabId: string) => nativeViewer(tabId === "tab_phone", 7));
    const { container, render, route } = await setup(
      { tabId: "tab_native" },
      { snapshot: withAgents([]) },
    );
    expect(state.hostClient.activateTab).toHaveBeenLastCalledWith("tab_native", asked(true));
    // The person chooses the phone: the same screen shows it, and that Open may wake it.
    route.params = { ...route.params, tabId: "tab_phone" };
    await render();
    expect(container.textContent).toContain("Phone view owner-view:7");
    expect(state.hostClient.activateTab).toHaveBeenLastCalledWith("tab_phone", asked(true));
    // Closed elsewhere, its neighbour takes its place on its own, and wakes nothing.
    state.extraTabs = [nativeTab(false)];
    await render();
    expect(state.setParams).toHaveBeenCalledExactlyOnceWith({
      tabId: "tab_native",
    });
    route.params = { ...route.params, tabId: "tab_native" };
    await render();
    expect(state.hostClient.activateTab).toHaveBeenLastCalledWith("tab_native", asked(false));
  });

  it("offers Reopen for a closed tab, and never shows another in its place", async () => {
    const reopenTab = vi.fn(async () => {
      state.extraTabs = [nativeTab(false)];
      state.snapshot = withAgents([session("other")]);
      return state.extraTabs[0]!;
    });
    state.hostClient = { reopenTab };
    state.activate = async () => nativeViewer(false);
    const { container, render } = await setup(
      { tabId: "tab_native" },
      { snapshot: withAgents([session("other")]) },
    );
    expect(container.textContent).toContain("This tab was closed");
    expect(container.textContent).not.toContain("Viewing other");
    expect(state.goBack).not.toHaveBeenCalled();
    await pressAsync(container, "Reopen");
    expect(reopenTab).toHaveBeenCalledExactlyOnceWith("tab_native");
    await render();
    expect(container.textContent).toContain("Mac app com.apple.notes view owner-view:1");
  });

  it.each([true, false])(
    "never wakes a phone that comes back on its own (open first: %s)",
    async (openFirst) => {
      const offline = nativeTab(true, {
        state: "unavailable",
        unavailableCode: "computer-offline",
        unavailableReason: "This phone is offline.",
      });
      state.extraTabs = [openFirst ? nativeTab(true) : offline];
      state.activate = vi.fn(async () => nativeViewer(true, 7));
      const { container, render } = await setup(
        { tabId: "tab_native" },
        { snapshot: withAgents([]) },
      );
      if (openFirst) {
        expect(state.hostClient.activateTab).toHaveBeenCalledExactlyOnceWith(
          "tab_native",
          asked(true),
        );
        // Its computer drops off and the viewer goes with it.
        state.extraTabs = [offline];
        await render();
      }
      expect(container.textContent).toContain("Studio Mac is offline.");
      expect(container.textContent).toContain("This tab opens as soon as its computer is back.");
      expect(container.textContent).not.toContain("Try again");
      state.extraTabs = [nativeTab(true)];
      await render();
      expect(container.textContent).toContain("Phone view owner-view:7");
      expect(state.hostClient.activateTab).toHaveBeenCalledTimes(openFirst ? 2 : 1);
      expect(state.hostClient.activateTab).toHaveBeenLastCalledWith("tab_native", asked(false));
    },
  );

  it("asks a paused phone again only when the person says so, and that may wake it", async () => {
    state.extraTabs = [
      nativeTab(true, {
        state: "unavailable",
        unavailableCode: "paused",
        unavailableReason: "This phone is paused.",
      }),
    ];
    state.activate = vi.fn(async () => {
      state.extraTabs = [nativeTab(true)];
      return nativeViewer(true, 2);
    });
    const { container, render } = await setup(
      { tabId: "tab_native" },
      { snapshot: withAgents([]) },
    );
    expect(container.textContent).toContain("This phone is paused.");
    expect(container.textContent).toContain("Close tab");
    expect(state.hostClient.activateTab).not.toHaveBeenCalled();
    await pressAsync(container, "Try again");
    // The unavailable tab's own Try again asks the Home itself.
    expect(state.hostClient.activateTab).toHaveBeenCalledExactlyOnceWith("tab_native", {
      wake: true,
    });
    await render();
    expect(container.textContent).toContain("Phone view owner-view:2");
    expect(state.hostClient.activateTab).toHaveBeenLastCalledWith("tab_native", asked(false));
  });

  it("says why an unavailable tab cannot open, and asks the Host nothing", async () => {
    state.extraTabs = [
      nativeTab(false, {
        state: "unavailable",
        unavailableCode: "window-closed",
        unavailableReason: "Window closed",
      }),
    ];
    const { container } = await setup({ tabId: "tab_native" }, { snapshot: withAgents([]) });
    expect(container.textContent).toContain("Window closed");
    expect(container.querySelector("button")?.textContent).toContain("Close tab");
    expect(state.hostClient.activateTab).not.toHaveBeenCalled();
  });
});

/*
 * A page beside its agent's Thread as the window changes shape. What can go
 * wrong: the page's live channel remounts; a geometry change navigates; the
 * keyboard lifts the pane nobody is typing in; tabletop's fixed halves leave
 * the composer no room once the keyboard is up; a fold that has not been
 * measured yet is straddled; a phone draws a second pane.
 */
describe("a page beside its agent's thread", () => {
  /** One live page with an acting agent, opened. */
  async function openPage(occupants?: readonly Occupant[]) {
    const opened = await setup({ sessionId: "browser-child", tabId: "page-1" });
    state.snapshot = withAgents([
      occupied("browser-child", occupants ?? [{ acting: true, threadId: "thread-agent" }]),
    ]);
    await opened.render();
    return opened;
  }

  function slot(container: HTMLElement, name: "page" | "conversation") {
    const found = container.querySelector<HTMLElement>(`[data-testid="${name}-slot"]`);
    if (found === null) throw new Error(`No ${name} slot.`);
    return {
      avoids: found.dataset["avoids"] === "true",
      style: JSON.parse(found.dataset["style"] ?? "{}") as Record<string, unknown>,
    };
  }

  function arrangement(container: HTMLElement): string {
    const pair = container.querySelector<HTMLElement>('[data-testid^="pair-"]');
    return pair?.dataset["testid"]?.slice("pair-".length) ?? "";
  }

  const second = (container: HTMLElement) =>
    container.querySelector('[data-testid="conversation-slot"]')?.textContent ?? null;

  it("keeps the page mounted, and the agent's thread once beside it, shown only where two fit", async () => {
    const { container, render } = await openPage();
    expect(arrangement(container)).toBe("stacked");
    // A phone that has never had room for two never draws the thread.
    expect(second(container)).toBeNull();
    expect(state.conversationMounts).toBe(0);

    state.pair = { height: 1000, width: 744 };
    await render();
    expect(arrangement(container)).toBe("side");
    expect(second(container)).toContain("Thread thread-agent beside");

    state.pair = { height: 900, width: 900 };
    state.regions = [
      { frame: { height: 20, width: 900, x: 0, y: 420 }, kind: "division", occludesContent: false },
    ];
    await render();
    expect(arrangement(container)).toBe("tabletop");
    expect(slot(container, "page").style).toMatchObject({ height: 420 });

    state.pair = { height: 760, width: 390 };
    state.regions = [];
    await render();
    expect(arrangement(container)).toBe("stacked");
    // Too narrow for two, the thread stays mounted out of view, and inert.
    const hidden = container.querySelector<HTMLElement>('[data-testid="conversation-slot"]')!;
    expect(hidden.getAttribute("aria-hidden")).toBe("true");
    expect(hidden.dataset["a11y"]).toBe("no-hide-descendants");
    expect(hidden.dataset["pointerEvents"]).toBe("none");
    expect(hidden.dataset["avoids"]).toBe("false");
    expect(JSON.parse(hidden.dataset["style"]!)).toMatchObject({
      opacity: 0,
      position: "absolute",
    });
    expect(
      container.querySelector<HTMLElement>('[data-testid="beside-thread"]')?.dataset["inView"],
    ).toBe("false");
    const claims = state.conversationClaims.length;

    state.pair = { height: 1000, width: 744 };
    await render();
    expect(arrangement(container)).toBe("side");
    expect(second(container)).toContain("Thread thread-agent beside");
    expect(
      container.querySelector<HTMLElement>('[data-testid="beside-thread"]')?.dataset["inView"],
    ).toBe("true");
    expect(slot(container, "conversation").style).not.toHaveProperty("opacity");
    // Out of view it claimed nothing; back in view it claims its Thread again.
    expect(state.conversationClaims.slice(claims)).toEqual(["thread-agent"]);

    // Its draft, stream and scroll were never lost: it was never mounted again.
    expect(state.conversationMounts).toBe(1);
    expect(state.pageMounts).toBe(1);
    expect(state.dispatch).not.toHaveBeenCalled();
    expect(state.goBack).not.toHaveBeenCalled();
  });

  it("uses hysteresis at the pair boundary and collapses for large text without remounting the page", async () => {
    state.pair = { height: 1000, width: 744 };
    const { container, render } = await openPage();
    expect(arrangement(container)).toBe("side");
    state.pair = { height: 1000, width: 700 };
    await render();
    expect(arrangement(container)).toBe("side");
    state.fontScale = 2;
    await render();
    expect(arrangement(container)).toBe("stacked");
    state.fontScale = 1;
    await render();
    expect(arrangement(container)).toBe("stacked");
    state.pair = { height: 1000, width: 744 };
    await render();
    expect(arrangement(container)).toBe("side");
    expect(state.pageMounts).toBe(1);
  });

  it("chooses whose thread is beside the page from the page's own menu", async () => {
    state.pair = { height: 1000, width: 744 };
    const { container } = await openPage([
      { lastActiveAt: "2026-10-13T00:05:00.000Z", threadId: "thread-trip" },
      { acting: true, threadId: "thread-agent" },
    ]);
    // The acting agent by default; nobody is pushed.
    expect(second(container)).toContain("Thread thread-agent beside");
    expect(menu().querySelector('button[aria-pressed="true"]')?.textContent).toBe(
      "Compare hotels · Working here",
    );
    press(menu(), "Tokyo trip · Idle");
    expect(second(container)).toContain("Thread thread-trip beside");
    expect(state.dispatch).not.toHaveBeenCalled();
    // Closing keeps the companion away even while an agent is still present.
    closeBeside(container, "thread-trip");
    expect(second(container)).toBeNull();
  });

  it("draws one bar with the way out, on a phone and beside a thread", async () => {
    state.routes = [
      { key: "home", name: "Home", params: { deploymentId: "deployment-a" } },
      { key: "task", name: "Thread", params: { threadId: "thread-parent" } },
      { key: "page", name: "WorkspaceBrowser" },
    ];
    const { container, render } = await openPage();
    expect(headerShown()).toBe(false);
    // Its one chat button goes back to the conversation and says who is here; the menu has the rest.
    const back = "Current task. Compare hotels, Working here";
    expect(chatButton().getAttribute("aria-label")).toBe(back);
    expect(menu().textContent).toContain("In this tab");
    expect(menu().textContent).toContain("Ask about this page");
    press(container, back);
    expect(state.dispatch).toHaveBeenLastCalledWith({ type: "POP", count: 1 });

    state.pair = { height: 1000, width: 744 };
    await render();
    expect(headerShown()).toBe(false);
    // Beside a Thread, the pair's own choices ask and name who is here.
    expect(menu().textContent).toContain("New task");
    expect(menu().textContent).not.toContain("Ask about this page");
    press(container, back);
    expect(state.dispatch).toHaveBeenCalledTimes(2);
    expect(state.goBack).not.toHaveBeenCalled();
  });

  it("names where the way out goes, and holds the page's leading edge for its own history", async () => {
    const page = { key: "page", name: "WorkspaceBrowser" };
    const home = { key: "home", name: "Home", params: { deploymentId: "deployment-a" } };
    state.routes = [home, page];
    const { container, render } = await openPage();
    // From the grid or Home there is no conversation to go back to: chat is who is here.
    expect(chatButton().getAttribute("aria-label")).toBe(
      "Compare hotels, Working here. In this tab",
    );
    // With nowhere to go back to, Back stands dimmed rather than leaving.
    expect(element(container, "Back")).toHaveProperty("disabled", true);
    expect(element(container, "Forward")).toBeNull();
    state.routes = [home, { key: "settings", name: "SettingsAI" }, page];
    await render();
    press(container.querySelector<HTMLElement>('[data-testid="page-toolbar"]')!, "Done");
    expect(state.dispatch).toHaveBeenLastCalledWith({ type: "POP", count: 1 });
    const gesture = () =>
      state.setOptions.mock.calls
        .map(([value]) => (value as { gestureEnabled?: boolean }).gestureEnabled)
        .findLast((value) => value !== undefined);
    expect(gesture()).toBe(false);
    // A screen that draws no page keeps the plain way back, its swipe included.
    state.snapshot = withAgents([session("browser-child", "closed")]);
    await render();
    expect(gesture()).toBe(true);
    expect(headerShown()).toBe(true);
  });

  it("puts the page's own controls in place of the vertical bar's native Back, where that bar stands", async () => {
    state.safeArea = { bottom: 34, left: 0, right: 84, top: 0 };
    state.metrics = {
      hasHinge: true,
      height: 678,
      horizontalSizeClass: "compact",
      reservedRegions: [],
      safeArea: state.safeArea,
      verticalBarEdge: "right",
      verticalBarInset: 24,
      width: 466,
    };
    const { container, render } = await openPage();
    const rail = () => container.querySelector<HTMLElement>('[data-testid="place-rail"]');
    expect(headerShown()).toBe(false);
    expect(element(rail()!, "Back")).not.toBeNull();
    expect(chatButton()).not.toBeNull();

    // A notch insets both sides, and the page's own bar carries them all.
    state.safeArea = { bottom: 21, left: 59, right: 59, top: 0 };
    state.metrics = null;
    await render();
    expect(headerShown()).toBe(false);
    expect(rail()).toBeNull();
    expect(element(container, "Back")).not.toBeNull();
    expect(chatButton()).not.toBeNull();
  });

  it("gives the native bar back when a tab has no page to draw, so it can still be left", async () => {
    const { container, render } = await openPage();
    expect(headerShown()).toBe(false);
    state.snapshot = withAgents([session("browser-child", "closed")]);
    await render();
    expect(container.textContent).toContain("This page is asleep");
    expect(container.querySelector('[data-testid="page-toolbar"]')).toBeNull();
    expect(headerShown()).toBe(true);
  });

  it("keeps the person on their tab when the beside agent moves, and jumps in place from the live card", async () => {
    vi.useFakeTimers();
    try {
      state.pair = { height: 1000, width: 744 };
      const { container, render, route } = await openPage();
      const agentOn = (tabId: string) =>
        withAgents([
          session(
            "browser-child",
            "ready",
            ["page-1", "page-2"].map((id) => ({
              id,
              occupants:
                id === tabId
                  ? [{ acting: true, lastActiveAt: agentAt, threadId: "thread-agent" }]
                  : [],
              title: id === "page-1" ? "Page" : "Flights",
              url: "https://example.com",
            })),
          ),
        ]);
      const showTab = async (tabId: string) => {
        route.params = {
          deploymentId: "deployment-a",
          sessionId: "browser-child",
          tabId,
          threadId: "thread-parent",
        };
        await render();
      };
      state.snapshot = agentOn("page-1");
      await render();
      expect(element(container, "Address, example.com")).not.toBeNull();

      // The agent moves to another tab; the person's page stays put.
      state.snapshot = agentOn("page-2");
      await render();
      act(() => {
        vi.advanceTimersByTime(5000);
      });
      expect(state.setParams).not.toHaveBeenCalled();

      // Tapping the conversation's live card switches the page in place without remounting the thread.
      act(() => state.besideShowTab?.("page-2"));
      expect(state.setParams).toHaveBeenCalledExactlyOnceWith({
        tabId: "page-2",
      });
      await showTab("page-2");
      expect(element(container, "Address, example.com")).not.toBeNull();
      expect(state.conversationMounts).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the automatic companion across in-place tab changes and departure, until closed", async () => {
    state.pair = { height: 1000, width: 744 };
    const opened = await openPage();
    const { container, render, route } = opened;
    const mounts = state.conversationMounts;
    route.params = {
      deploymentId: "deployment-a",
      threadId: "thread-parent",
      sessionId: "other-browser",
      tabId: "page-1",
    };
    state.snapshot = withAgents([
      occupied("other-browser", [{ acting: true, threadId: "thread-trip" }]),
    ]);
    await render();
    expect(second(container)).toContain("Thread thread-agent beside");
    expect(state.conversationMounts).toBe(mounts);
    expect(menu().textContent).toContain("Tokyo trip · Working here");
    state.snapshot = withAgents([occupied("other-browser", [])]);
    await render();
    expect(second(container)).toContain("Thread thread-agent beside");
    closeBeside(container, "thread-agent");
    expect(second(container)).toBeNull();
    state.snapshot = withAgents([
      occupied("other-browser", [{ acting: true, threadId: "thread-trip" }]),
    ]);
    await render();
    expect(second(container)).toBeNull();
    // Chosen in the tab's sheet, beside the page where two fit.
    await choose(opened, { kind: "agent", owner: { kind: "task", threadId: "thread-trip" } });
    expect(second(container)).toContain("Thread thread-trip beside");
  });

  it("gives the page the whole surface with no agent, until Ask opens a new task beside it", async () => {
    state.pair = { height: 1000, width: 744 };
    const opened = await setup({
      sessionId: "bsn_00000000-0000-4000-8000-0000000000aa",
      tabId: "page-1",
    });
    state.snapshot = withAgents([occupied("bsn_00000000-0000-4000-8000-0000000000aa", [])]);
    await opened.render();
    const { container } = opened;
    expect(arrangement(container)).toBe("side");
    expect(second(container)).toBeNull();
    expect(slot(container, "page").style).toMatchObject({ flex: 1, minHeight: 0 });

    act(() => chatButton().click());
    expect(second(container)).toContain("New task beside");
    // Beside the page is Home's own draft, not another one.
    expect(state.drafts!.readDraft("deployment-a", "user-a", homeDraft)?.places).toMatchObject([
      { title: "Page" },
    ]);
    press(container, "Start the task");
    expect(second(container)).toContain("Thread thread-started beside with Page");
    expect(state.dispatch).not.toHaveBeenCalled();
    closeBeside(container, "thread-started");
    expect(second(container)).toBeNull();
  });

  it("goes to Home for a manager taken back beside the page, where its words are", async () => {
    state.pair = { height: 1000, width: 744 };
    state.routes = overHome("NewTask");
    const { container } = await openPage([]);
    act(() => chatButton().click());
    press(container, "Take a task back");
    expect(state.dispatch).not.toHaveBeenCalled();
    press(container, "Take a manager back");
    expect(state.dispatch).toHaveBeenCalledExactlyOnceWith({
      payload: {
        index: 0,
        routes: [
          expect.objectContaining({
            name: "Home",
            params: { deploymentId: "deployment-a", manager: true },
          }),
        ],
      },
      type: "RESET",
    });
  });

  it("puts the bar away while typing into the page, and keeps it mounted", async () => {
    const { container, render } = await openPage();
    press(container, "Tap the page");
    press(container, "Keyboard");
    state.keyboard = true;
    await render();
    expect(container.querySelector('[data-testid="page-toolbar"]')).toBeNull();
    expect(container.querySelector('[data-testid="page-typing"]')).not.toBeNull();
    expect(state.pageMounts).toBe(1);
  });

  it("stays a single page until the pair's own surface is measured", async () => {
    state.regionsReady = false;
    state.pair = { height: 1000, width: 744 };
    const { container, render } = await openPage();
    expect(arrangement(container)).toBe("stacked");
    expect(second(container)).toBeNull();
    state.regionsReady = true;
    await render();
    expect(arrangement(container)).toBe("side");
    expect(state.conversationMounts).toBe(1);
  });

  it("lifts only the pane being typed in", async () => {
    state.pair = { height: 1000, width: 744 };
    state.keyboard = true;
    // A page's own prompt takes the keyboard for its answer.
    const prompted = await openPage();
    expect(slot(prompted.container, "page").avoids).toBe(false);
    const [browser] = state.snapshot!.browserSessions;
    state.snapshot = {
      ...state.snapshot!,
      browserSessions: [
        {
          ...browser!,
          dialog: { id: "dialog-1", message: "Your name?", surfaceId: "page-1", type: "prompt" },
        } as BrowserSessionSummary,
      ],
    };
    await prompted.render();
    expect(slot(prompted.container, "page").avoids).toBe(true);
    expect(slot(prompted.container, "conversation").avoids).toBe(false);
  });

  it("lifts the thread for its composer, and leaves the page where it is", async () => {
    state.pair = { height: 1000, width: 744 };
    state.keyboard = true;
    const { container } = await openPage();
    expect(slot(container, "page").avoids).toBe(false);
    expect(slot(container, "conversation").avoids).toBe(true);
  });

  it("gives up the page's half in tabletop when the composer needs the keyboard, and keeps both mounted", async () => {
    state.pair = { height: 900, width: 900 };
    state.regions = [
      { frame: { height: 20, width: 900, x: 0, y: 420 }, kind: "division", occludesContent: false },
    ];
    const { container, render } = await openPage();
    expect(slot(container, "page").style).toMatchObject({ height: 420 });
    state.keyboard = true;
    await render();
    const page = slot(container, "page").style;
    expect(page["height"]).toBeUndefined();
    expect(page).toMatchObject({ flexShrink: 1, maxHeight: 420, minHeight: 0 });
    expect(slot(container, "conversation").style).toMatchObject({ flexGrow: 1, flexShrink: 0 });
    expect(slot(container, "conversation").avoids).toBe(true);
    state.keyboard = false;
    await render();
    expect(slot(container, "page").style).toMatchObject({ height: 420 });
    expect(state.conversationMounts).toBe(1);
    expect(state.pageMounts).toBe(1);
  });
});

/*
 * Who the tab speaks for. What can go wrong: it describes the conversation it was opened from
 * though that conversation is not in the tab; it describes one agent while others hold the tab
 * and says nothing of them; it takes a row of the page while nobody waits on the person; its
 * announcement is repeated, missing for a screen reader, or moves with Reduce Motion on; the
 * Tabs button counts other tabs than the list it opens shows.
 */
describe("the tab's own agents", () => {
  const sessionId = "browser-child";

  /** The page with these occupants, these Threads at work and these waiting on the person. */
  async function openHeld(
    occupants: readonly Occupant[],
    params: Partial<TestRoute> = { threadId: "thread-agent" },
    waiting: readonly string[] = [],
  ) {
    const opened = await setup({ sessionId, tabId: "page-1", ...params } as Partial<TestRoute>);
    const base = withAgents([occupied(sessionId, occupants)]);
    state.snapshot = {
      ...base,
      waitingRequests: waiting.map((threadId) => ({
        assignments: [],
        request: { id: `request-${threadId}`, originatingThreadId: threadId },
      })),
    } as unknown as HostSnapshot;
    await opened.render();
    return opened;
  }

  const chat = (container: HTMLElement) =>
    container.querySelector<HTMLElement>('[data-testid="place-chat"]');
  const announced = () =>
    vi.mocked(AccessibilityInfo.announceForAccessibility).mock.calls.map(([words]) => words);

  afterEach(() => {
    vi.mocked(AccessibilityInfo.announceForAccessibility).mockClear();
    motion.reduced = true;
  });

  it("speaks for the tab's own agent, not the conversation it was opened from", async () => {
    // Opened from Compare hotels, which is not in the tab; Tokyo trip is.
    const { container } = await openHeld([{ acting: true, threadId: "thread-trip" }]);
    expect(chat(container)?.getAttribute("aria-label")).toBe(
      "Tokyo trip, Working here. In this tab",
    );
    expect(container.textContent).not.toContain("Compare hotels");
  });

  it.each([
    {
      name: "acting here",
      occupants: [{ acting: true, threadId: "thread-trip" }],
      waiting: [],
      standing: "acting",
      accessible: "Tokyo trip, Working here. In this tab",
    },
    {
      name: "acting here, with another that waits on the person in its own task",
      occupants: [{ acting: true, threadId: "thread-agent" }, { threadId: "thread-trip" }],
      waiting: ["thread-trip"],
      standing: "acting",
      accessible: "Compare hotels, Working here, and 1 more. In this tab",
    },
    {
      name: "only holding the tab",
      occupants: [{ threadId: "thread-trip" }],
      waiting: [],
      standing: "holding",
      accessible: "Tokyo trip, Holds this tab. In this tab",
    },
    {
      name: "with another agent holding it too",
      occupants: [
        { acting: true, lastActiveAt: "2026-10-13T00:01:00.000Z", threadId: "thread-trip" },
        { lastActiveAt: "2026-10-13T00:05:00.000Z", threadId: "thread-agent" },
      ],
      waiting: [],
      standing: "acting",
      accessible: "Tokyo trip, Working here, and 1 more. In this tab",
    },
  ])("shows the lead agent's standing on the chat button while it is $name", async (held) => {
    const { container } = await openHeld(held.occupants, { threadId: undefined }, held.waiting);
    const shown = chat(container)!;
    expect(shown.dataset["standing"]).toBe(held.standing);
    expect(shown.getAttribute("aria-label")).toBe(held.accessible);
  });

  it("asks with nobody in the tab", async () => {
    const { container } = await openHeld([], { threadId: undefined });
    expect(chat(container)?.getAttribute("aria-label")).toBe("Ask");
    expect(element(container, "Address, example.com")).not.toBeNull();
    expect(announced()).toEqual([]);
  });

  it("announces once to a screen reader when a new agent comes to lead the tab", async () => {
    motion.reduced = false;
    const opened = await openHeld([{ acting: true, threadId: "thread-trip" }]);
    expect(chat(opened.container)?.dataset["standing"]).toBe("acting");
    expect(announced()).toEqual(["Tokyo trip is working here"]);
    // The same lead says nothing again.
    await opened.render();
    expect(announced()).toEqual(["Tokyo trip is working here"]);
    // Another agent leading is said once more.
    state.snapshot = withAgents([
      occupied(sessionId, [
        { threadId: "thread-trip" },
        { acting: true, threadId: "thread-agent" },
      ]),
    ]);
    await opened.render();
    expect(announced()).toEqual(["Tokyo trip is working here", "Compare hotels is working here"]);
  });

  it("still announces to a screen reader with Reduce Motion on", async () => {
    await openHeld([{ acting: true, threadId: "thread-trip" }]);
    expect(announced()).toEqual(["Tokyo trip is working here"]);
  });

  /** A browser with three pages: this one, one the conversation uses, and one nobody does. */
  async function openThree(params: Partial<TestRoute>) {
    const opened = await setup({ sessionId, tabId: "page-1", ...params } as Partial<TestRoute>);
    state.snapshot = withAgents([
      session(sessionId, "ready", [
        { ...firstPage, occupants: [{ threadId: "thread-trip" }] } as PageInput,
        {
          id: "page-2",
          occupants: [{ threadId: "thread-agent" }],
          title: "Second",
          url: "https://example.com/2",
        } as PageInput,
        { id: "page-3", title: "Third", url: "https://example.com/3" },
      ]),
    ]);
    await opened.render();
    return opened;
  }

  it("counts the tabs its list opens on: the conversation's own, with this one", async () => {
    const { container } = await openThree({ threadId: "thread-agent" });
    press(container, "Tabs, 2");
    expect(state.dispatch).toHaveBeenLastCalledWith({
      name: "BrowserTabs",
      params: { deploymentId: "deployment-a", tabId: "page-1", threadId: "thread-agent" },
      type: "PUSH",
    });
  });

  it("keeps chat and Tabs in the narrowest bar", async () => {
    state.layout = { height: 568, width: 320 };
    const { container } = await openThree({ threadId: undefined });
    expect(element(container, "Tabs, 3")).not.toBeNull();
    const combined = container.querySelector<HTMLElement>(
      '[aria-label$="Profile and page options"]',
    );
    expect(combined?.textContent).toContain("Manage profiles…");
    expect(combined?.textContent).not.toContain("Tabs");
    // The menu offers only what the tap does not.
    expect(combined?.textContent).not.toContain("In this tab");
    expect(combined?.textContent).toContain("Ask about this page");
    act(() => chatButton().click());
    expect(state.dispatch).toHaveBeenLastCalledWith({
      name: "PlaceAgents",
      params: { deploymentId: "deployment-a", tabId: "page-1" },
      type: "PUSH",
    });
  });

  it("counts every tab, and offers no conversation's, when no conversation opened it", async () => {
    const { container } = await openThree({ threadId: undefined });
    press(container, "Tabs, 3");
    expect(state.dispatch).toHaveBeenLastCalledWith({
      name: "BrowserTabs",
      params: { deploymentId: "deployment-a", tabId: "page-1" },
      type: "PUSH",
    });
  });

  // Opened from the grid, a tab drew the same grid again as a sheet over itself: two lists of the
  // same tabs, one Back away from each other.
  it("goes back to the grid it was opened from, rather than drawing a second list over the tab", async () => {
    const { container } = await openThree({ threadId: undefined });
    const home = (place: "NewTask" | "Tabs") =>
      ({
        key: "home",
        name: "Home",
        state: { index: place === "Tabs" ? 1 : 0, routes: [{ name: "NewTask" }, { name: "Tabs" }] },
      }) as (typeof state.routes)[number];
    state.routes = [home("Tabs"), { key: "page", name: "WorkspaceBrowser" }];
    state.dispatch.mockClear();
    state.goBack.mockClear();
    press(container, "Tabs, 3");
    expect(state.goBack).toHaveBeenCalledOnce();
    expect(state.dispatch).not.toHaveBeenCalled();
    state.routes = [
      home("NewTask"),
      { name: "Thread" },
      { name: "ThreadTabs" },
      { name: "WorkspaceBrowser" },
    ];
    state.goBack.mockClear();
    press(container, "Tabs, 3");
    expect(state.goBack).toHaveBeenCalledOnce();
    expect(state.dispatch).not.toHaveBeenCalled();
    // Over Home's new task, or deeper than the grid, there is no list under it to go back to.
    for (const routes of [
      [home("NewTask"), { key: "page", name: "WorkspaceBrowser" }],
      [home("Tabs"), { key: "thread", name: "Thread" }, { key: "page", name: "WorkspaceBrowser" }],
    ]) {
      state.routes = routes;
      state.dispatch.mockClear();
      state.goBack.mockClear();
      press(container, "Tabs, 3");
      expect(state.goBack).not.toHaveBeenCalled();
      expect(state.dispatch).toHaveBeenLastCalledWith({
        name: "BrowserTabs",
        params: { deploymentId: "deployment-a", tabId: "page-1" },
        type: "PUSH",
      });
    }
  });

  it("is the tab this phone showed last, for the grid to ring and open at", async () => {
    await openThree({ threadId: undefined });
    expect(lastShownTab(state.hostClient as never)).toBe("page-1");
  });
});

describe("a page and its agent's thread around what the system reserves", () => {
  async function openPage() {
    const opened = await setup({ sessionId: "browser-child", tabId: "page-1" });
    state.snapshot = withAgents([
      occupied("browser-child", [{ acting: true, threadId: "thread-agent" }]),
    ]);
    await opened.render();
    return opened;
  }
  const conversationInsets = (container: HTMLElement) =>
    JSON.parse(container.querySelector<HTMLElement>("[data-insets]")?.dataset["insets"] ?? "{}");

  it("keeps the page's own address, dialogs and picture clear of an obstruction over the page", async () => {
    state.pair = { height: 1000, width: 744 };
    state.regions = [{ frame: { height: 30, width: 30, x: 0, y: 300 }, kind: "occlusion" }];
    const { container } = await openPage();
    expect(styleOf(container, '[data-testid="page-content"]')).not.toHaveProperty("paddingLeft");
    expect(styleOf(container, '[data-testid="page-column"]')).toMatchObject({
      marginEnd: 0,
      marginStart: 30,
    });
  });

  it("keeps the stacked pair to one side of a fold it cannot split at", async () => {
    state.pair = { height: 900, width: 720 };
    state.regions = [
      { frame: { height: 900, width: 20, x: 350, y: 0 }, kind: "division", occludesContent: true },
    ];
    const { container } = await openPage();
    expect(styleOf(container, '[data-testid="pair-stacked"]')).toMatchObject({
      paddingBottom: 0,
      paddingEnd: 370,
      paddingStart: 0,
      paddingTop: 0,
    });
  });

  it("keeps a page with nobody beside it to one side of a hinge the pair would be split at", async () => {
    state.pair = { height: 900, width: 1000 };
    state.regions = [
      { frame: { height: 900, width: 20, x: 480, y: 0 }, kind: "division", occludesContent: true },
    ];
    const opened = await setup({ sessionId: "browser-child", tabId: "page-1" });
    state.snapshot = withAgents([occupied("browser-child", [])]);
    await opened.render();
    expect(opened.container.querySelector('[data-testid="conversation-slot"]')).toBeNull();
    // Room for two at the hinge, but alone the page takes the larger side of it whole.
    expect(styleOf(opened.container, '[data-testid="pair-side"]')).toMatchObject({
      paddingBottom: 0,
      paddingEnd: 0,
      paddingStart: 500,
      paddingTop: 0,
    });
  });

  it("clears an obstruction from where the conversation is while tabletop gives way to the keyboard", async () => {
    state.pair = { height: 900, width: 900 };
    state.regions = [
      { frame: { height: 20, width: 900, x: 0, y: 420 }, kind: "division", occludesContent: false },
      { frame: { height: 40, width: 40, x: 0, y: 430 }, kind: "occlusion" },
    ];
    const { container, render } = await openPage();
    // Below the fold the obstruction is at the conversation's top edge.
    expect(conversationInsets(container)).toMatchObject({ left: 0, top: 30 });
    // The composer types and the page gives up its half: the conversation is no
    // longer where the fold put it, so the obstruction is cleared from its side.
    state.keyboard = true;
    await render();
    expect(conversationInsets(container)).toMatchObject({ left: 40 });
  });
});

describe("native page layout and controls", () => {
  it("pins a wide page to the top and fits a tall page by height, centred", async () => {
    expect(pictureBox({ width: 400, height: 800 }, 2)).toEqual({
      width: 400,
      height: 200,
      left: 0,
    });
    expect(pictureBox({ width: 400, height: 800 }, 0.25)).toEqual({
      width: 200,
      height: 800,
      left: 100,
    });
  });

  it("offers Fit in the room a page leaves under or beside it, and never over the page", async () => {
    const room = { height: 560, width: 870 };
    // A page fitted by its height, with real gutters: the words fit beside it.
    expect(fitOffer(room, { height: 560, left: 165, width: 540 })).toEqual({
      place: "side",
      words: true,
    });
    // A narrower gutter holds only the glyph, and one too narrow for it offers nothing.
    expect(fitOffer(room, { height: 560, left: 80, width: 710 })).toEqual({
      place: "side",
      words: false,
    });
    expect(fitOffer({ height: 300, width: 300 }, { height: 300, left: 40, width: 220 })).toBeNull();
    // A sliver either way is not worth resizing a page for.
    expect(fitOffer(room, { height: 560, left: 20, width: 830 })).toBeNull();
    expect(fitOffer(room, { height: 520, left: 0, width: 870 })).toBeNull();
    expect(fitOffer(room, { height: 300, left: 0, width: 870 })).toEqual({
      place: "below",
      words: true,
    });
  });

  it("leaves a visible caret alone and clamps sliding to the page foot", async () => {
    expect(slideFor({ x: 0.5, y: 0.2, height: 0.02 }, 800, 400)).toBe(0);
    expect(slideFor({ x: 0.5, y: 0.95, height: 0.02 }, 800, 400)).toBe(-400);
    expect(slideFor({ x: 0.5, y: 0.9, height: 0.02 }, 200, 400)).toBe(0);
  });

  it("keeps the point under a pinch under the fingers as they spread and move, inside the page", async () => {
    const size = { height: 300, width: 400 };
    const start = { focalX: 200, focalY: 100, scale: 1, x: 0, y: 0 };
    // Spread in place: the page point under the fingers stays put.
    expect(pinched(start, { focalX: 200, focalY: 100, scale: 2 }, size)).toEqual({
      scale: 2,
      x: -200,
      y: -100,
    });
    // Spread and moved left together: the same point follows the fingers.
    expect(pinched(start, { focalX: 150, focalY: 100, scale: 2 }, size)).toEqual({
      scale: 2,
      x: -250,
      y: -100,
    });
    // A pinch begun already zoomed in measures from where the page is, not from its own size.
    expect(
      pinched(
        { ...start, scale: 2, x: -200, y: -100 },
        { focalX: 200, focalY: 100, scale: 1.5 },
        size,
      ),
    ).toEqual({ scale: 3, x: -400, y: -200 });
    // No gap ever opens at an edge, and it stops at its furthest zoom.
    // Fingers spread from the corner and dragged inward would pull the page off its corner.
    expect(
      pinched({ ...start, focalX: 0, focalY: 0 }, { focalX: 100, focalY: 50, scale: 10 }, size),
    ).toEqual({
      scale: 4,
      x: 0,
      y: 0,
    });
    expect(pinched(start, { focalX: 400, focalY: 300, scale: 1 }, size)).toEqual({
      scale: 1,
      x: 0,
      y: 0,
    });
  });

  async function open() {
    const send = vi.fn();
    state.hostClient = { sendBrowserCommand: send, browserPreferences: {} };
    const chosen = mailSession("chosen");
    const opened = await setup({
      sessionId: chosen.id,
      tabId: chosen.pages[0]!.id,
    });
    state.snapshot = snapshot([chosen]);
    await opened.render();
    return { ...opened, chosen, send };
  }

  it("goes where its search sends it once, and is let go for whatever comes next", async () => {
    const { container, chosen, render, route, send } = await open();
    press(container, "Address, mail.example.com");
    expect(state.dispatch).toHaveBeenLastCalledWith(
      search({ address: { tabId: chosen.pages[0]!.id, url: chosen.pages[0]!.url } }),
    );
    const url = "https://www.google.com/search?q=coffee%20near%20me";
    route.params = { ...route.params, goTo: { typed: false, url } };
    await render();
    expect(send).toHaveBeenCalledExactlyOnceWith(chosen.id, {
      type: "navigation.go",
      surfaceId: chosen.pages[0]!.id,
      url,
    });
    expect(state.setParams.mock.calls).toEqual([[{ goTo: undefined }]]);
  });

  it("offers Fit only for a wide band and fits the stage", async () => {
    state.layout = { width: 400, height: 800 };
    const { container, send, chosen, render } = await open();
    expect(element(container, "Fit to screen")).toBeNull();
    press(container, "Desktop frame");
    expect(element(container, "Fit to screen")).not.toBeNull();
    press(container, "Fit to screen");
    expect(send).toHaveBeenCalledExactlyOnceWith(chosen.id, {
      type: "viewport.set",
      surfaceId: chosen.pages[0]!.id,
      width: 400,
      height: 800,
    });
    state.layout = { width: 400, height: 250 };
    await render();
    expect(element(container, "Fit to screen")).toBeNull();
  });

  it("takes Fit away while a pinched page may reach into the room it stands in", async () => {
    state.layout = { width: 400, height: 800 };
    const { container } = await open();
    press(container, "Desktop frame");
    const zoomScale = () =>
      container.querySelector("[data-zoom-scale]")?.getAttribute("data-zoom-scale");
    expect(element(container, "Fit to screen")).not.toBeNull();
    expect(zoomScale()).toBe("1");
    const at = { focalX: 100, focalY: 100 };
    act(() => state.pinch!.onActivate(at));
    expect(element(container, "Fit to screen")).toBeNull();
    act(() => state.pinch!.onUpdate({ ...at, scale: 2.4 }));
    expect(zoomScale()).toBe("1");
    act(() => state.pinch!.onDeactivate());
    expect(zoomScale()).toBe("3");
    expect(element(container, "Fit to screen")).toBeNull();
    // Pinched back to its own size, the room is free again.
    act(() => state.pinch!.onActivate(at));
    act(() => state.pinch!.onUpdate({ ...at, scale: 1 / 2.4 }));
    act(() => state.pinch!.onDeactivate());
    expect(zoomScale()).toBe("1");
    expect(element(container, "Fit to screen")).not.toBeNull();
  });

  it("keeps a stable viewport through repeated remote scrolls", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      state.layout = { width: 382, height: 575 };
      const { chosen, container, render, send } = await open();
      state.snapshot = snapshot([
        session(chosen.id, "ready", [
          { ...chosen.pages[0]!, mobileViewport: true, sizeOwner: "self" },
        ]),
      ]);
      await render();
      act(() => void vi.advanceTimersByTime(150));
      expect(send).toHaveBeenCalledTimes(1);
      const toolbar = container.querySelector('[data-testid="page-toolbar"]');
      const column = container.querySelector('[data-testid="page-column"]');
      const layout = column?.getAttribute("data-style");
      expect(toolbar).not.toBeNull();
      for (let index = 0; index < 3; index++) {
        press(container, "Scroll page");
        act(() => void vi.advanceTimersByTime(200));
        expect(column?.getAttribute("data-style")).toBe(layout);
        expect(container.querySelector('[data-testid="page-toolbar"]')).toBe(toolbar);
        expect(container.querySelector('[data-testid="page-expand-pill"]')).toBeNull();
      }
      expect(send).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  describe("a streamed page under its floating bar", () => {
    const pill = (container: HTMLElement) =>
      container.querySelector('[data-testid="page-expand-pill"]');
    const styleAt = (container: HTMLElement, testID: string) =>
      JSON.parse(
        container.querySelector<HTMLElement>(`[data-testid="${testID}"]`)?.dataset["style"] ?? "{}",
      ) as Record<string, unknown>;

    it("does not redraw the page for an acting task's pointer updates", async () => {
      const chosen = mailSession("chosen");
      const tabId = chosen.pages[0]!.id;
      const listeners = new Set<() => void>();
      const threadId = createId("thread");
      const runId = createId("run");
      const sample = (x: number): readonly PlaceActivity[] => [
        {
          placeKey: tabId,
          tabId: TabIdSchema.parse(tabId),
          threadId,
          runId,
          pointer: { x, y: 0.5 },
          seq: 1,
          generation: 1,
          geometryRevision: 1,
          order: 1,
          at: 1000,
          expiresAt: 2000,
        },
      ];
      let current = sample(0);
      state.hostClient = {
        sendBrowserCommand: vi.fn(),
        browserPreferences: {},
        placeActivity: (id: string) => (id === tabId ? current : nobodyActing),
        subscribePlaceActivity: (id: string, listener: () => void) => {
          if (id === tabId) listeners.add(listener);
          return () => listeners.delete(listener);
        },
      };
      const opened = await setup({ sessionId: chosen.id, tabId });
      state.snapshot = snapshot([chosen]);
      await opened.render();
      expect(listeners.size).toBeGreaterThan(0);
      const before = state.renders.browserPage;
      current = sample(0.5);
      act(() => {
        for (const listener of listeners) listener();
      });
      expect(state.renders.browserPage).toBe(before);
      current = nobodyActing;
      act(() => {
        for (const listener of listeners) listener();
      });
      expect(state.renders.browserPage).toBeGreaterThan(before);
    });

    it("reaches the screen's foot under a bar that shrinks as the person reads down, never resizing the page", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        state.safeArea = { bottom: 34, left: 0, right: 0, top: 59 };
        state.layout = { width: 390, height: 785 };
        const { chosen, container, render, send } = await open();
        state.snapshot = snapshot([
          session(chosen.id, "ready", [
            { ...chosen.pages[0]!, mobileViewport: true, sizeOwner: "self" },
          ]),
        ]);
        await render();
        act(() => void vi.advanceTimersByTime(150));
        // The page follows its whole stage once, the bar's room included.
        expect(send).toHaveBeenCalledExactlyOnceWith(chosen.id, {
          type: "viewport.follow",
          surfaceId: chosen.pages[0]!.id,
          width: 390,
          height: 785,
          mobile: true,
        });
        expect(styleAt(container, "page-column")).not.toHaveProperty("paddingBottom");
        const foot = container.querySelector('[data-testid="page-foot-edge"]');
        expect(foot?.querySelector('[data-testid="page-toolbar"]')).not.toBeNull();
        expect(styleAt(container, "page-foot-edge")).toMatchObject({
          bottom: 0,
          paddingBottom: 34,
        });

        const inputEpoch = () =>
          container.querySelector("[data-input-epoch]")?.getAttribute("data-input-epoch");
        const initial = inputEpoch();
        const renders = state.renders.browserPage;
        press(container, "Read down the page");
        expect(pill(container)).not.toBeNull();
        expect(state.renders.browserPage).toBe(renders);
        expect(inputEpoch()).toBe(initial);
        press(container, "Read down the page");
        press(container, "Read up the page");
        expect(pill(container)).toBeNull();
        press(container, "Read down the page");
        expect(pill(container)).not.toBeNull();
        // A tap on the pill ends any outstanding fling so its tail cannot shrink the bar again.
        act(() => (pill(container) as HTMLElement).click());
        expect(pill(container)).toBeNull();
        expect(inputEpoch()).not.toBe(initial);

        act(() => void vi.advanceTimersByTime(1000));
        expect(send).toHaveBeenCalledOnce();
      } finally {
        vi.useRealTimers();
      }
    });

    it("arrives whole with a new page", async () => {
      const { chosen, container, render } = await open();
      press(container, "Read down the page");
      expect(pill(container)).not.toBeNull();

      // Scrolling on in the same document leaves it shrunk; another document brings it back.
      await render();
      expect(pill(container)).not.toBeNull();
      state.snapshot = snapshot([
        session(chosen.id, "ready", [
          { ...chosen.pages[0]!, navigation: { documentId: "document-next" } },
        ]),
      ]);
      await render();
      expect(pill(container)).toBeNull();
    });

    it("stays whole while the person types into the page, and comes back whole after", async () => {
      const { container } = await open();
      press(container, "Tap the page");
      press(container, "Keyboard");
      // The page's keyboard bar takes the foot while the person types.
      expect(container.querySelector('[data-testid="page-typing"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="page-foot-edge"]')).toBeNull();
      press(container, "Read down the page");
      press(container, "Done");
      expect(
        container.querySelector('[data-testid="page-foot-edge"] [data-testid="page-toolbar"]'),
      ).not.toBeNull();
      expect(pill(container)).toBeNull();
      press(container, "Read down the page");
      expect(pill(container)).not.toBeNull();
    });

    it("offers Fit in the room the page leaves clear of its floating bar", async () => {
      state.layout = { width: 400, height: 800 };
      const { container } = await open();
      press(container, "Desktop frame");
      // A 400×250 picture over an 800-point stage whose foot the 90-point bar covers.
      expect(styleAt(container, "page-fit-band")).toMatchObject({
        bottom: 90,
        height: 460,
        left: 0,
        right: 0,
      });
    });

    it("rests a wide page below its floating head, its Fit clear of both bars", async () => {
      state.window = { width: 700, height: 900 };
      state.safeArea = { bottom: 20, left: 0, right: 0, top: 24 };
      state.layout = { width: 700, height: 900 };
      const { container } = await open();
      expect(container.querySelector('[data-testid="page-head"]')).toBeNull();
      expect(
        container
          .querySelector('[data-testid="page-head-floating"]')
          ?.querySelector('[data-testid="page-toolbar"]'),
      ).not.toBeNull();
      press(container, "Desktop frame");
      // The 90-point head stands 66 points past the top band the page starts under; the picture
      // is 700×437.5 and the foot covers 90.
      expect(styleAt(container, "page-fit-band")).toMatchObject({ bottom: 90, height: 306.5 });
      press(container, "Read down the page");
      expect(pill(container)).not.toBeNull();
    });
  });

  it("defers a pending phone resize while an agent acts without explicit sizing, keeping Fit available", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      state.layout = { width: 382, height: 575 };
      const { chosen, container, render, send } = await open();
      const show = async (acting: boolean) => {
        state.snapshot = withAgents([
          session(chosen.id, "ready", [
            {
              ...chosen.pages[0]!,
              mobileViewport: false,
              sizeOwner: "none",
              sizedByAgent: false,
              occupants: acting
                ? [{ threadId: "thread-agent", acting: true, holding: true, lastActiveAt: agentAt }]
                : [],
            },
          ]),
        ]);
        await render();
      };
      await show(false);
      act(() => void vi.advanceTimersByTime(100));
      await show(true);
      act(() => void vi.advanceTimersByTime(300));
      expect(send).not.toHaveBeenCalled();
      press(container, "Desktop frame");
      press(container, "Fit to screen");
      const buttons = vi.mocked(Alert.alert).mock.calls.at(-1)?.[2];
      expect(buttons?.map(({ text }) => text)).toEqual(["Cancel", "Fit"]);
      expect(send).not.toHaveBeenCalled();
      await show(false);
      act(() => void vi.advanceTimersByTime(150));
      expect(send).toHaveBeenCalledExactlyOnceWith(chosen.id, {
        surfaceId: chosen.pages[0]!.id,
        width: 382,
        height: 575,
        mobile: true,
        type: "viewport.follow",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves streamed page controls accessible to a screen reader", async () => {
    state.layout = { width: 382, height: 575 };
    state.screenReader = true;
    const { chosen, container, render } = await open();
    state.snapshot = snapshot([
      session(chosen.id, "ready", [
        { ...chosen.pages[0]!, mobileViewport: true, sizeOwner: "self" },
      ]),
    ]);
    await render();
    press(container, "Scroll page");
    expect(container.querySelector('[data-testid="page-expand-pill"]')).toBeNull();
    expect(element(container, "Address, mail.example.com")).not.toBeNull();
  });

  it("fits a capable streamed tab to the phone automatically, honors a desktop request and returns to mobile", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      state.layout = { width: 382, height: 575 };
      const { chosen, render, send, container } = await open();
      const surfaceId = chosen.pages[0]!.id;
      state.snapshot = snapshot([
        session(chosen.id, "ready", [
          { ...chosen.pages[0]!, mobileViewport: false, sizeOwner: "none" },
        ]),
      ]);
      await render();
      expect(element(container, "Fit to screen")).toBeNull();
      act(() => void vi.advanceTimersByTime(150));
      expect(send).toHaveBeenCalledExactlyOnceWith(chosen.id, {
        type: "viewport.follow",
        surfaceId,
        width: 382,
        height: 575,
        mobile: true,
      });
      press(menu(), "Request desktop website");
      expect(send).toHaveBeenLastCalledWith(chosen.id, {
        type: "viewport.set",
        surfaceId,
        width: 980,
        height: 1475,
      });
      act(() => void vi.advanceTimersByTime(150));
      expect(send).toHaveBeenCalledTimes(2);
      press(menu(), "Request mobile website");
      expect(send).toHaveBeenLastCalledWith(chosen.id, {
        type: "viewport.set",
        surfaceId,
        width: 382,
        height: 575,
        mobile: true,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("follows the settled iPad stage when it owns the size and lets Fit claim another viewer's size", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      state.layout = { width: 599, height: 900 };
      const { chosen, render, send } = await open();
      const surfaceId = chosen.pages[0]!.id;
      act(() => void vi.advanceTimersByTime(150));
      expect(send).not.toHaveBeenCalled();

      state.layout = { width: 600, height: 900 };
      const setOwner = async (sizeOwner: BrowserViewerSurface["sizeOwner"]) => {
        state.snapshot = snapshot([
          session(chosen.id, "ready", [{ ...chosen.pages[0]!, sizeOwner }]),
        ]);
        await render();
      };
      await setOwner("other");
      act(() => void vi.advanceTimersByTime(150));
      expect(send).not.toHaveBeenCalled();
      press(menu(), "Fit to screen");
      expect(send).toHaveBeenCalledExactlyOnceWith(chosen.id, {
        type: "viewport.set",
        surfaceId,
        width: 600,
        height: 900,
      });

      await setOwner("self");
      act(() => void vi.advanceTimersByTime(150));
      expect(send).toHaveBeenLastCalledWith(chosen.id, {
        type: "viewport.follow",
        surfaceId,
        width: 600,
        height: 900,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("asks before fitting an agent-sized page, cancels without sending, and applies on Fit", async () => {
    vi.mocked(Alert.alert).mockClear();
    state.layout = { width: 400, height: 800 };
    const { container, send, chosen, render } = await open();
    state.snapshot = snapshot([
      session(chosen.id, "ready", [{ ...chosen.pages[0]!, sizedByAgent: true }]),
    ]);
    await render();
    press(container, "Desktop frame");
    press(container, "Fit to screen");
    const buttons = vi.mocked(Alert.alert).mock.calls.at(-1)?.[2];
    expect(buttons?.map(({ text }) => text)).toEqual(["Cancel", "Fit"]);
    act(() => {
      buttons?.[0]?.onPress?.();
    });
    expect(send).not.toHaveBeenCalled();
    act(() => {
      buttons?.[1]?.onPress?.();
    });
    expect(send).toHaveBeenCalledExactlyOnceWith(chosen.id, {
      type: "viewport.set",
      surfaceId: chosen.pages[0]!.id,
      width: 400,
      height: 800,
    });
  });

  it("goes through the page's history from its bar and its leading edge, never offering a way it lacks", async () => {
    const { container, chosen, send, render } = await open();
    const go = (type: string) => [chosen.id, { type, surfaceId: chosen.pages[0]!.id }];
    const page = (navigation: Partial<BrowserViewerSurface>) => {
      state.snapshot = snapshot([
        session(chosen.id, "ready", [{ ...chosen.pages[0]!, navigation } as PageInput]),
      ]);
      return render();
    };
    // Until its browser says where its history goes, nowhere is offered.
    expect(element(container, "Back")).toHaveProperty("disabled", true);
    expect(element(container, "Forward")).toBeNull();
    expect(state.edgeSwipe?.enabled).toBe(false);

    await page({ canGoBack: true, canGoForward: false });
    expect(element(container, "Forward")).toBeNull();
    press(container, "Back");
    act(() => state.edgeSwipe!.onDeactivate({ translationX: 30 }));
    act(() => state.edgeSwipe!.onDeactivate({ canceled: true, translationX: 200 }));
    expect(send.mock.calls).toEqual([go("navigation.back")]);
    act(() => state.edgeSwipe!.onDeactivate({ translationX: 200 }));
    expect(send.mock.calls).toEqual([go("navigation.back"), go("navigation.back")]);

    await page({ canGoBack: false, canGoForward: true });
    expect(element(container, "Back")).toHaveProperty("disabled", true);
    expect(state.edgeSwipe?.enabled).toBe(false);
    press(container, "Forward");
    expect(send).toHaveBeenLastCalledWith(...go("navigation.forward"));

    // At this width the profile and page actions share one menu.
    state.layout = { height: 568, width: 320 };
    await render();
    expect(element(container, "Forward")).toBeNull();
    press(
      container.querySelector<HTMLElement>('[aria-label$="Profile and page options"]')!,
      "Forward",
    );
    expect(send).toHaveBeenLastCalledWith(...go("navigation.forward"));
  });

  it("keeps page hardware focus without a field and hands focus to app controls", async () => {
    const editing = new BrowserEditingStore(vi.fn());
    editing.negotiate("chosen", 1);
    state.hostClient = { browserFrames: { editing, subscribe: () => () => undefined } };
    const chosen = mailSession("chosen");
    const { container, render } = await setup({
      sessionId: chosen.id,
      tabId: chosen.pages[0]!.id,
    });
    state.snapshot = snapshot([chosen]);
    await act(async () => await render());
    const input = () => container.querySelector<HTMLElement>("[data-page-input]");
    expect(input()?.dataset.focused).toBe("true");
    expect(input()?.dataset.softKeyboard).toBe("false");
    expect(container.querySelector('[data-testid="page-typing"]')).toBeNull();
    press(container, "Release page keyboard");
    expect(input()?.dataset.focused).toBe("false");
    press(container, "Contact the page");
    expect(input()?.dataset.focused).toBe("true");
    expect(input()?.dataset.softKeyboard).toBe("false");
    press(container, "Release page keyboard");
    expect(input()?.dataset.focused).toBe("false");
    press(container, "Tap the page");
    expect(input()?.dataset.focused).toBe("true");
    act(() =>
      editing.receive(chosen.id, {
        type: "browser.editing",
        surfaceId: chosen.pages[0]!.id,
        context: {
          contextId: "00000000-0000-4000-8000-000000000001",
          field: { kind: "text", multiline: false, sensitive: false },
          caret: null,
        },
      }),
    );
    expect(input()?.dataset.softKeyboard).toBe("true");
    press(container, "Done");
    expect(input()?.dataset.focused).toBe("true");
    expect(input()?.dataset.softKeyboard).toBe("false");
    state.focused = false;
    await render();
    expect(input()).toBeNull();
  });

  it("opens the keyboard after a tapped negotiated page reports a field", async () => {
    const editing = new BrowserEditingStore(vi.fn());
    editing.negotiate("chosen", 1);
    state.hostClient = { browserFrames: { editing, subscribe: () => () => undefined } };
    const chosen = mailSession("chosen");
    const { container, render } = await setup({
      sessionId: chosen.id,
      tabId: chosen.pages[0]!.id,
    });
    state.snapshot = snapshot([chosen]);
    await render();
    press(container, "Tap the page");
    expect(element(container, "Keyboard")).toBeNull();
    expect(container.querySelector('[data-testid="page-typing"]')).toBeNull();
    act(() =>
      editing.receive(chosen.id, {
        type: "browser.editing",
        surfaceId: chosen.pages[0]!.id,
        context: {
          contextId: "00000000-0000-4000-8000-000000000001",
          field: { kind: "text", multiline: false, sensitive: false },
          caret: null,
        },
      }),
    );
    expect(container.querySelector('[data-testid="page-typing"]')).not.toBeNull();
    expect(element(container, "Keyboard")).toBeNull();
  });

  it("keeps the keyboard up when tapping from one field to another across a transient blur", async () => {
    const editing = new BrowserEditingStore(vi.fn());
    editing.negotiate("chosen", 1);
    state.hostClient = { browserFrames: { editing, subscribe: () => () => undefined } };
    const chosen = mailSession("chosen");
    const surfaceId = chosen.pages[0]!.id;
    const { container, render } = await setup({
      sessionId: chosen.id,
      tabId: surfaceId,
    });
    state.snapshot = snapshot([chosen]);
    await render();
    const input = () => container.querySelector<HTMLElement>("[data-page-input]");
    press(container, "Tap the page");
    act(() =>
      editing.receive(chosen.id, {
        type: "browser.editing",
        surfaceId,
        context: {
          contextId: "00000000-0000-4000-8000-000000000001",
          field: { kind: "text", multiline: false, sensitive: false },
          caret: null,
        },
      }),
    );
    expect(input()?.dataset.focused).toBe("true");
    expect(input()?.dataset.softKeyboard).toBe("true");
    expect(container.querySelector('[data-testid="page-typing"]')).not.toBeNull();

    // Tap a second field: even if a transient focusout (field: null) arrives before the second
    // field's focusin, the keyboard must come back up for the second field without a second tap.
    press(container, "Tap the page");
    act(() =>
      editing.receive(chosen.id, {
        type: "browser.editing",
        surfaceId,
        context: {
          contextId: "00000000-0000-4000-8000-000000000002",
          field: null,
          caret: null,
        },
      }),
    );
    act(() =>
      editing.receive(chosen.id, {
        type: "browser.editing",
        surfaceId,
        context: {
          contextId: "00000000-0000-4000-8000-000000000003",
          field: { kind: "text", multiline: false, sensitive: false },
          caret: null,
        },
      }),
    );
    expect(input()?.dataset.focused).toBe("true");
    expect(input()?.dataset.softKeyboard).toBe("true");
    expect(container.querySelector('[data-testid="page-typing"]')).not.toBeNull();

    // Tapping outside any field still puts the keyboard away.
    press(container, "Tap the page");
    act(() =>
      editing.receive(chosen.id, {
        type: "browser.editing",
        surfaceId,
        context: {
          contextId: "00000000-0000-4000-8000-000000000004",
          field: null,
          caret: null,
        },
      }),
    );
    expect(input()?.dataset.softKeyboard).toBe("false");
    expect(container.querySelector('[data-testid="page-typing"]')).toBeNull();
  });
});

/** The person asks this page for its menu, as a right button or the menu key does. */
function askForMenu(
  editing: BrowserEditingStore,
  sessionId: string,
  surfaceId: Extract<BrowserCommand, { type: "input.key" }>["surfaceId"],
) {
  editing.sent(sessionId, {
    type: "input.key",
    surfaceId,
    action: "down",
    key: "ContextMenu",
    code: "ContextMenu",
    modifiers: [],
  });
}

it("opens controller page actions only from matching streamed facts", async () => {
  const wire = vi.fn();
  const editing = new BrowserEditingStore(wire);
  editing.negotiate("chosen", 1);
  state.hostClient = {
    sendBrowserCommand: vi.fn(),
    browserFrames: { editing, subscribe: () => () => undefined },
  };
  const chosen = mailSession("chosen");
  const surfaceId = chosen.pages[0]!.id;
  const { container, render } = await setup({ sessionId: chosen.id, tabId: surfaceId });
  state.snapshot = snapshot([chosen]);
  await render();
  expect(container.querySelector('section[aria-label="Page actions"]')).toBeNull();
  // The page's context, with no field focused: a page publishes one from the start.
  const contextId = "00000000-0000-4000-8000-000000000002";
  act(() =>
    editing.receive(chosen.id, {
      type: "browser.editing",
      surfaceId,
      context: { contextId, field: null, caret: null },
    }),
  );
  const menu = {
    type: "browser.contextmenu" as const,
    surfaceId,
    editable: false,
    selection: false,
    x: 0.5,
    y: 0.5,
  };
  const opens = (geometryRevision: number) =>
    act(() => {
      askForMenu(editing, chosen.id, surfaceId);
      editing.receive(chosen.id, { ...menu, geometryRevision });
    });
  act(() => editing.receive(chosen.id, { ...menu, geometryRevision: 7 }));
  expect(container.querySelector('section[aria-label="Page actions"]')).toBeNull();
  opens(6);
  expect(container.querySelector('section[aria-label="Page actions"]')).toBeNull();
  opens(7);
  expect(container.querySelector('section[aria-label="Page actions"]')).not.toBeNull();
  press(container, "Select all");
  expect(wire).toHaveBeenCalledWith(chosen.id, surfaceId, {
    type: "input.command",
    surfaceId,
    command: "selectAll",
    contextId,
  });
  expect(container.querySelector('section[aria-label="Page actions"]')).toBeNull();
  opens(7);
  press(container, "Reload");
  expect(container.querySelector('section[aria-label="Page actions"]')).toBeNull();
});

it("fences a menu clipboard read when another page contact changes its destination", async () => {
  const wire = vi.fn();
  const editing = new BrowserEditingStore(wire);
  editing.negotiate("chosen", 2);
  state.hostClient = { browserFrames: { editing, subscribe: () => () => undefined } };
  const chosen = mailSession("chosen");
  const surfaceId = chosen.pages[0]!.id;
  const { container, render } = await setup({ sessionId: chosen.id, tabId: surfaceId });
  state.snapshot = snapshot([chosen]);
  await render();
  // The page's own context, as a page publishes one from the start: what its paste is made for.
  act(() =>
    editing.receive(chosen.id, {
      type: "browser.editing",
      surfaceId,
      context: {
        contextId: "00000000-0000-4000-8000-000000000003",
        field: { kind: "text", multiline: false, sensitive: false },
        caret: null,
      },
    }),
  );
  const menu = () =>
    act(() => {
      askForMenu(editing, chosen.id, surfaceId);
      editing.receive(chosen.id, {
        type: "browser.contextmenu",
        surfaceId,
        geometryRevision: 7,
        editable: true,
        selection: false,
        x: 0.5,
        y: 0.5,
      });
    });
  vi.mocked(Clipboard.getStringAsync).mockRejectedValueOnce(new Error("blocked"));
  menu();
  await pressAsync(container, "Paste");
  expect(container.textContent).toContain("Clipboard unavailable.");
  expect(container.textContent).not.toContain("Page unavailable");
  await pressAsync(container, "Clipboard unavailable.");
  expect(container.textContent).not.toContain("Clipboard unavailable.");

  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.mocked(Clipboard.getStringAsync).mockRejectedValueOnce(new Error("blocked"));
  menu();
  await pressAsync(container, "Paste");
  expect(container.textContent).toContain("Clipboard unavailable.");
  act(() => {
    vi.advanceTimersByTime(5000);
  });
  expect(container.textContent).not.toContain("Clipboard unavailable.");
  vi.useRealTimers();

  const read = Promise.withResolvers<string>();
  vi.mocked(Clipboard.getStringAsync).mockReturnValueOnce(read.promise);
  menu();
  press(container, "Paste");
  press(container, "Tap the page");
  await act(async () => {
    read.resolve("wrong destination");
    await read.promise;
  });
  expect(wire).not.toHaveBeenCalled();
  menu();
  await pressAsync(container, "Paste");
  expect(wire).toHaveBeenCalledExactlyOnceWith(chosen.id, surfaceId, {
    type: "clipboard.paste",
    surfaceId,
    text: "clipboard",
    contextId: "00000000-0000-4000-8000-000000000003",
  });
});

vi.mock("../report-mail.js", () => ({ contactSupport: vi.fn() }));

describe("a reopened tab", () => {
  it("says once that a tab put to sleep by closing reloaded, on a Home with no pooled browser (TS7)", async () => {
    const reopened = { ...firstPage, reopenedAt: Date.parse("2026-11-22T10:00:00Z") };
    const { container, render } = await setup({ sessionId: "chosen" });
    state.snapshot = snapshot([session("chosen", "ready", [reopened as PageInput])]);
    await render();
    expect(container.textContent).toContain("This page reloaded");
    expect(container.textContent).toContain(
      "It was closed to free memory and opened again from its address.",
    );
    await pressAsync(container, "Close");
    expect(container.textContent).not.toContain("This page reloaded");
  });
});

/** An ask as the viewer sends it: the person's Open or not, and its answer's reader (V8). */
const asked = (wake: boolean) => ({ wake, answered: expect.any(Function) });

const pageHistory = {
  index: 8,
  entries: [
    { index: 7, url: "https://earlier.test/", title: "Earlier" },
    { index: 8, url: "https://current.test/", title: "Current" },
    { index: 9, url: "https://later.test/", title: "Later" },
  ],
};

it("opens a local page in the chosen cloud profile without changing the source tab", async () => {
  const profileId = createId("browserProfile");
  const computerId = createId("runner");
  const source = snapshot([session("chosen")]);
  source.browserProfiles.push({ id: profileId, name: "Cloud work", homeRunnerId: computerId });
  source.browserPlacements.push({
    kind: "runner",
    runnerId: computerId,
    label: "Cloud",
    runtimeId: null,
    available: true,
    environmentIds: [],
    hosted: { browserId: "cloud", computerId, profileId },
  });
  const { container } = await setup({ sessionId: "chosen" }, { snapshot: source });
  const target = { kind: "page" as const, profileId, url: firstPage.url };
  const controller = workspaceBrowsers(state.hostClient as unknown as HostClient).forTarget(target);
  expect(controller.hosted).toBeDefined();
  const copy = hostedTabId("cloud", "copy");
  const open = vi.spyOn(controller.hosted!, "create").mockResolvedValue(
    tabFixture({
      tabId: copy,
      url: firstPage.url,
      profile: { profileId, name: "Cloud work" },
    }),
  );
  const chip = element(container, "Using Guest. Profile options");
  expect(chip?.textContent).toContain("Open in Cloud work");
  await pressAsync(chip!, "Open in Cloud work");
  expect(open).toHaveBeenCalledWith(firstPage.url, undefined);
  expect(state.dispatch).toHaveBeenCalledWith(
    expect.objectContaining({
      name: "WorkspaceBrowser",
      params: expect.objectContaining({ tabId: copy }),
    }),
  );
  expect(element(container, "Using Guest. Profile options")).not.toBeNull();
});

it("shows the profile on a cloud page even before the frame answers", async () => {
  const profileId = createId("browserProfile");
  const computerId = createId("runner");
  const tabId = hostedTabId("cloud", "one");
  const page = { ...firstPage, id: tabId, profile: { profileId, name: "Personal" } };
  const source = snapshot([session("chosen", "ready", [page])]);
  source.browserProfiles.push({ id: profileId, name: "Personal", homeRunnerId: computerId });
  source.browserPlacements.push({
    kind: "runner",
    runnerId: computerId,
    label: "Cloud",
    runtimeId: null,
    available: true,
    environmentIds: [],
    hosted: { browserId: "cloud", computerId, profileId },
  });
  state.hostClient.rpc = {
    "browser.hosted.open": async () => ({
      ok: false,
      error: { code: "unauthorized", message: "expired" },
    }),
  };
  const { container } = await setup({ sessionId: "chosen", tabId }, { snapshot: source });
  const profile = container.querySelector<HTMLElement>(
    '[aria-label="Using Personal. Profile options"]',
  );
  expect(profile?.textContent).toBe("Manage profiles…");
  await pressAsync(profile!, "Manage profiles…");
  expect(state.dispatch).toHaveBeenCalledWith(expect.objectContaining({ name: "BrowserProfiles" }));
});

async function hostedPhonePage() {
  const browserId = "cloud";
  const computerId = createId("runner");
  const profileId = createId("browserProfile");
  const tabId = hostedTabId(browserId, "one");
  const surface = { ...firstPage, id: tabId, profile: { profileId, name: "Personal" } };
  const source = snapshot([session("chosen", "ready", [surface])]);
  const work = createId("browserProfile");
  const open = vi.fn(async () => ({ tabId: TabIdSchema.parse("copy") }));
  state.hostClient.openTab = open;
  source.browserProfiles.push(
    { id: profileId, name: "Personal", homeRunnerId: computerId },
    { id: work, name: "Work", homeRunnerId: studio.computerId },
  );
  source.browserPlacements.push({
    kind: "runner",
    runnerId: studio.computerId,
    label: "Studio",
    runtimeId: null,
    available: true,
    environmentIds: [],
  });
  source.browserPlacements.push({
    kind: "runner",
    runnerId: computerId,
    label: "Cloud",
    runtimeId: null,
    available: true,
    environmentIds: [],
    hosted: { browserId, computerId, profileId },
  });
  state.hostClient.rpc = {
    "browser.hosted.open": async () => ({
      ok: true,
      data: { url: "https://frame.example/open?ticket=once" },
    }),
  };
  const { container, render } = await setup({ sessionId: "chosen", tabId }, { snapshot: source });
  const browser = workspaceBrowsers(state.hostClient as unknown as HostClient).forTab(
    tabId,
  ).hosted!;
  const history = vi.spyOn(browser, "history").mockReturnValue(true);
  vi.spyOn(browser, "getSnapshot").mockReturnValue({
    phase: "live",
    active: "one",
    caps: { history: true, files: true },
    history: { ...pageHistory, tabId: "one" },
    tabs: [
      {
        ...surface,
        id: "one",
        icon: "",
        popup: false,
        openerId: null,
        crashed: false,
        unresponsive: false,
        canGoBack: true,
        canGoForward: true,
      },
    ],
  });
  await render();
  return { container, render, browser, history, open, work, surface };
}

it("only reports a cloud download on the phone page that started it", async () => {
  const { container, render, browser } = await hostedPhonePage();
  const state = browser.getSnapshot();
  const download = {
    t: "download",
    id: "one",
    state: "done",
    name: "guide.pdf",
    received: 1024,
    total: 1024,
  } as const;
  vi.mocked(browser.getSnapshot).mockReturnValue({
    ...state,
    download: { ...download, tabId: "other" },
  });
  await render();
  expect(container.textContent).not.toContain("guide.pdf");
  vi.mocked(browser.getSnapshot).mockReturnValue({
    ...state,
    download: { ...download, tabId: "one" },
  });
  await render();
  expect(container.textContent).toContain(
    "guide.pdf finished in the cloud browser. This phone didn’t save a copy.",
  );
});

it("opens a cloud page on the phone in the selected local profile", async () => {
  const { container, open, work, surface } = await hostedPhonePage();
  const chip = container.querySelector<HTMLElement>(
    '[aria-label="Using Personal. Profile options"]',
  );
  expect(chip?.textContent).toContain("Open in Work");
  expect(chip?.textContent).not.toContain("Open in Personal");
  await pressAsync(chip!, "Open in Work");
  expect(open).toHaveBeenCalledWith(
    expect.objectContaining({ kind: "page", profileId: work, url: surface.url }),
  );
});
it("hands the hosted browser the exact address and index from the phone history sheet", async () => {
  const { container, history } = await hostedPhonePage();
  hold(container, "Forward");
  press(container, "Later");
  expect(history).toHaveBeenLastCalledWith("one", { index: 9, url: "https://later.test/" });
});

it("uses absolute history indexes and the failed address for remote pages", async () => {
  const send = vi.fn();
  state.hostClient = { sendBrowserCommand: send };
  const url = "https://remote.example/broken";
  const { container } = await setup(
    { sessionId: "chosen" },
    {
      snapshot: snapshot([
        session("chosen", "ready", [
          {
            ...firstPage,
            navigation: {
              history: pageHistory,
              navigationError: { kind: "tls", failedUrl: url, code: "CERT_INVALID" },
              canGoBack: true,
              canGoForward: true,
              navigationFailed: true,
            },
          },
        ]),
      ]),
    },
  );
  expect(container.textContent).toContain("This connection isn’t private");
  expect(container.textContent).toContain("CERT_INVALID");
  press(container, "Go back");
  expect(send).toHaveBeenLastCalledWith("chosen", { type: "navigation.back", surfaceId: "page-1" });
  press(container, "Try again");
  expect(send).toHaveBeenLastCalledWith("chosen", {
    type: "navigation.go",
    url,
    surfaceId: "page-1",
  });
  hold(container, "Forward");
  press(container, "Later");
  expect(send).toHaveBeenLastCalledWith("chosen", {
    type: "navigation.goToHistory",
    index: 9,
    surfaceId: "page-1",
  });
});

describe("a page this phone draws itself", () => {
  const listedPage: PageInput = {
    id: "page-1",
    title: "Listed",
    url: "https://listed.example/",
  };
  /** This phone's own browser, holding page-1 in the session `held.sessionId` names. */
  function phone(patch: Record<string, unknown> = {}) {
    let presentation: Record<string, unknown> | null = {
      surfaceId: "page-1",
      nativeGeneration: 1,
      state: "live-visible",
      live: true,
      mount: true,
      title: "Local Title",
      url: "https://local.example/read",
      loading: false,
      navigationFailed: false,
      canGoBack: true,
      canGoForward: false,
      documentId: "local-doc",
      pendingUrl: null,
      progress: null,
      navigationError: null,
      residency: "live",
      security: "https",
      history: null,
      isGuest: false,
      profileId: "bpr_00000000-0000-4000-8000-000000000001",
      geometryRevision: 1,
      dialog: null,
      ...patch,
    };
    const listeners = new Set<() => void>();
    const held = { sessionId: "chosen" };
    const manager = {
      runnerId: studio.computerId,
      localPresentation: (_deploymentId: string, surfaceId: string) =>
        surfaceId === "page-1" && presentation
          ? {
              sessionId: held.sessionId,
              surfaceId,
              runtimeId: "runtime-a",
              bindingId: null,
              targetControl: 1,
            }
          : null,
      getTabPresentation: (surfaceId: string) =>
        surfaceId === "page-1"
          ? presentation
          : surfaceId === "popup"
            ? { ...presentation, surfaceId, url: "https://popup.example/" }
            : null,
      tabGeneration: () => 1,
      subscribeTab: (_surfaceId: string, listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      hasLiveSession: () => true,
      onLocalPopupOpened: vi.fn(
        (_listener: (event: { openerTabId: string; tabId: string; url: string }) => void) => () =>
          undefined,
      ),
      goToHistory: vi.fn(async () => undefined),
      go: vi.fn(async () => undefined),
      goBack: vi.fn(async () => undefined),
      goForward: vi.fn(async () => undefined),
      reload: vi.fn(async () => undefined),
      stop: vi.fn(async () => undefined),
      dismissDownload: vi.fn(),
      respondDialog: vi.fn(async () => undefined),
    };
    state.phoneManager = manager;
    return {
      held,
      manager,
      /** Null once this phone holds the page no longer. */
      update(next: Record<string, unknown> | null) {
        presentation = next && { ...presentation, ...next };
        act(() => {
          for (const listener of listeners) listener();
        });
      },
    };
  }
  const text = (container: HTMLElement) => container.textContent?.replace(/[⁠​]/gu, "") ?? "";
  const offlineHost = (sessions: BrowserSessionSummary[]) =>
    ({
      ...snapshot(sessions),
      connection: "reconnecting",
      network: "offline",
    }) as unknown as HostSnapshot;
  async function openLocal(patch: Record<string, unknown> = {}) {
    const local = phone(patch);
    state.hostClient = { sendBrowserCommand: vi.fn() };
    const opened = await setup(
      { sessionId: "chosen" },
      { snapshot: snapshot([session("chosen", "ready", [listedPage])]) },
    );
    await vi.waitFor(() => expect(opened.container.textContent).toContain("Local page"));
    return { ...opened, ...local };
  }

  async function openDeviceGuest() {
    const native = new FakePhoneBrowserNative();
    const manager = new PhoneBrowserManager({
      deploymentId: state.deploymentId,
      runnerId: studio.computerId,
      uuid: () => crypto.randomUUID(),
      native,
    });
    await manager.initialize();
    const tabId = TabIdSchema.parse("page-1");
    await manager.openLocalTab({ tabId, identity: { kind: "guest" }, url: listedPage.url });
    state.phoneManager = manager;
    state.tabsComplete = false;
    state.extraTabs = [pageTab({ ...listedPage, id: tabId })];
    state.hostClient = { closeTabs: vi.fn(), openTab: vi.fn() };
    const opened = await setup(
      { tabId },
      { snapshot: { ...offlineHost([]), deploymentId: state.deploymentId } },
    );
    const host = state.hostClient as unknown as HostClient;
    let detach: () => void;
    act(() => {
      detach = bindLocalTabs(host, state.deploymentId, manager);
    });
    onTestFinished(async () => {
      detach();
      await manager.dispose();
    });
    return { ...opened, manager, host, native, tabId };
  }

  it("asks about a page this phone shows by itself, named by its tab", async () => {
    await openLocal();
    act(() => chatButton().click());
    const [page] = state.drafts!.readDraft("deployment-a", "user-a", homeDraft)?.places ?? [];
    // The address is the one on the phone's screen, not the one last listed.
    expect(page).toMatchObject({
      sessionId: noBrowserSessionId,
      tabId: listedPage.id,
      url: "https://local.example/read",
    });
  });

  it("asks where a new tab goes before this phone makes one, offline too", async () => {
    const { native } = await openDeviceGuest();
    const creating = vi.spyOn(native, "createLocalTab");
    press(menu(), "New tab");
    expect(state.dispatch).toHaveBeenCalledExactlyOnceWith(search({}));
    expect(creating).not.toHaveBeenCalled();
  });

  it("leaves a Guest page on local close even while offline and syncing the catalog", async () => {
    const { manager, host, tabId } = await openDeviceGuest();
    press(menu(), "Close tab");
    expect(tabs.get(tabId)).toBeUndefined();
    expect(manager.getTabPresentation(tabId)).toBeNull();
    expect(tabs.deviceTabs?.records.get(tabId)?.closed).toBe(true);
    expect(state.goBack).toHaveBeenCalledOnce();
    expect(host.closeTabs).not.toHaveBeenCalled();
    expect(host.activateTab).not.toHaveBeenCalled();
  });

  it("follows a Host close after its row disappears before native teardown", async () => {
    const { manager, host, container, tabId } = await openDeviceGuest();
    await vi.waitFor(() => expect(container.textContent).toContain("Local page"));
    act(() => host.markLocalClosed(tabId));
    expect(container.textContent).toContain("Local page");
    expect(state.goBack).not.toHaveBeenCalled();
    await act(async () => manager.applyHostClosedTabs([tabId]));
    expect(state.goBack).toHaveBeenCalledOnce();
    expect(host.activateTab).not.toHaveBeenCalled();
  });

  it("keeps a failed Guest address editable and retries or searches from the DNS page", async () => {
    const url = "https://krillion.com/";
    const { container, manager } = await openLocal({
      isGuest: true,
      profileId: null,
      url: "about:blank",
      navigationFailed: true,
      navigationError: { kind: "dns", code: "-1003", failedUrl: url },
    });
    expect(text(container)).toContain("Can’t find krillion.com");
    expect(text(container)).toContain("Check the address for typos, or search the web instead.");
    expect(text(container)).not.toContain("The new tab can’t be shown right now.");
    press(container, "Try again");
    expect(manager.go).toHaveBeenLastCalledWith("page-1", url);
    press(container, "Search for “krillion.com”");
    expect(manager.go).toHaveBeenLastCalledWith(
      "page-1",
      "https://www.google.com/search?q=krillion.com",
    );
    press(container, "Address, krillion.com");
    expect(state.dispatch).toHaveBeenLastCalledWith(search({ address: { tabId: "page-1", url } }));
    expect(state.hostClient.activateTab).not.toHaveBeenCalled();
    expect(state.goBack).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "keeps the first native frame on return, shielding Guest only (Guest %s)",
    async (isGuest) => {
      const { container, render } = await openLocal({ isGuest });
      const native = container.querySelector('[data-testid="local-tab"]');
      state.foreground = false;
      state.interrupted = true;
      state.extraTabs = [pageTab({ ...listedPage, id: TabIdSchema.parse("page-1") })];
      state.snapshot = offlineHost([]);
      for (const interrupted of [true, false]) {
        state.interrupted = interrupted;
        await render();
        expect(container.querySelector('[data-testid="local-tab"]')).toBe(native);
        expect(!!container.querySelector('[data-testid="guest-privacy-shield"]')).toBe(isGuest);
      }
      state.foreground = true;
      await render();
      expect(container.querySelector('[data-testid="guest-privacy-shield"]')).toBeNull();
      expect(container.querySelector('[data-testid="local-tab"]')).toBe(native);
      expect(state.localMounts).toBe(1);
      expect(state.hostClient.activateTab).not.toHaveBeenCalled();
      expect(text(container)).not.toContain("Couldn't confirm");
      expect(text(container)).not.toContain("Opening…");
    },
  );

  it("follows a native popup after inserting it beside its active opener", async () => {
    tabs.useDeviceTabs();
    const { manager } = await openLocal();
    const follow = manager.onLocalPopupOpened.mock.calls.at(-1)![0];
    const popup = { openerTabId: "page-1", tabId: "popup", url: "https://popup.example/" };
    act(() => follow({ ...popup, openerTabId: "other" }));
    expect(state.dispatch).not.toHaveBeenCalled();
    act(() => follow(popup));
    expect(tabs.strip.ordered.slice(0, 2)).toEqual(["page-1", "popup"]);
    expect(tabs.get("popup")?.url).toBe(popup.url);
    expect(state.setParams).toHaveBeenCalledExactlyOnceWith({
      goTo: undefined,
      tabId: "popup",
    });
  });

  it("shows measured progress with the pending site and jumps through each history menu", async () => {
    const { container, manager, render, update } = await openLocal({
      history: pageHistory,
      canGoForward: true,
      pendingUrl: "https://pending.example/",
      loading: true,
      progress: 0,
    });
    for (const value of [0, 0.37, 0.91, 1]) {
      const rendersBefore = state.localRenders;
      update({ progress: value });
      expect(element(container, "Loading page")?.getAttribute("aria-valuenow")).toBe(
        String(Math.round(value * 100)),
      );
      expect(element(container, "Address, pending.example")).not.toBeNull();
      expect(state.localRenders).toBe(rendersBefore);
    }
    update({ loading: false, pendingUrl: null, progress: null });
    expect(element(container, "Loading page")).toBeNull();
    for (const layout of [null, { height: 900, width: 700 }]) {
      state.layout = layout;
      await render();
      for (const [label, entry, index] of [
        ["Back", "Earlier", 7],
        ["Forward", "Later", 9],
      ] as const) {
        hold(container, label);
        press(container, entry);
        expect(manager.goToHistory).toHaveBeenLastCalledWith("page-1", index);
      }
    }
    expect(manager.goBack).not.toHaveBeenCalled();
    expect(manager.goForward).not.toHaveBeenCalled();
  });

  it("isolates 50 native progress ticks to LoadingProgressLine with 0 re-renders of screen/chrome/pills/error page", async () => {
    const { container, host, native, tabId } = await openDeviceGuest();
    const nativeTab = native.tabs.get(tabId)!;
    const emitTabChanged = async (patch: Partial<typeof nativeTab.metadata>) => {
      nativeTab.metadata = {
        ...nativeTab.metadata,
        revision: nativeTab.metadata.revision + 1,
        ...patch,
      };
      await act(async () => {
        await native.emit({
          type: "tabChanged",
          epoch: native.epoch,
          sessionId: nativeTab.sessionId,
          tabId,
          generation: nativeTab.metadata.generation,
          metadata: nativeTab.metadata,
        });
      });
    };

    // Start loading with an initial progress sample so LoadingProgressLine mounts.
    await emitTabChanged({
      loading: true,
      pendingUrl: "https://loading.example/page",
      progress: 0,
      navigationFailed: false,
      navigationError: null,
    });
    expect(element(container, "Loading page")?.getAttribute("aria-valuenow")).toBe("0");

    const listed = host.getSnapshot().tabs.get(tabId);
    const before = {
      ...state.renders,
      localRenders: state.localRenders,
      focusedRenders: state.renders.placeAgentsHook - state.renders.rankedPlaceAgentsHook,
    };

    // Emit 50 rapid native progress ticks through PhoneBrowserManager + bindLocalTabs + TabStore.
    for (let step = 1; step <= 50; step += 1) {
      const progress = step / 50;
      await emitTabChanged({ progress });
      expect(element(container, "Loading page")?.getAttribute("aria-valuenow")).toBe(
        String(Math.round(progress * 100)),
      );
    }

    const after = {
      ...state.renders,
      localRenders: state.localRenders,
      focusedRenders: state.renders.placeAgentsHook - state.renders.rankedPlaceAgentsHook,
    };
    expect(host.getSnapshot().tabs.get(tabId)).toBe(listed);
    // Focused, BrowserTab, BrowserPage, ToolbarDock, AddressCapsule, BrowserErrorPage: 0 re-renders.
    expect(after.focusedRenders - before.focusedRenders).toBe(0);
    expect(after.localRenders - before.localRenders).toBe(0);
    expect(after.tabChromeHook - before.tabChromeHook).toBe(0);
    expect(after.browserPage - before.browserPage).toBe(0);
    expect(after.rankedPlaceAgentsHook - before.rankedPlaceAgentsHook).toBe(0);
    expect(after.addressCapsule - before.addressCapsule).toBe(0);
    expect(after.errorPage - before.errorPage).toBe(0);
    // Only LoadingProgressLine (ActivityLine) updated across the 50 ticks.
    expect(after.activityLine - before.activityLine).toBe(50);

    // Transition to a DNS error page and confirm BrowserErrorPage stays stable on subsequent events.
    await emitTabChanged({
      loading: false,
      pendingUrl: null,
      progress: null,
      navigationFailed: true,
      navigationError: {
        kind: "dns",
        code: "-1003",
        failedUrl: "https://unreachable.example/",
      },
    });
    expect(state.renders.errorPage).toBe(1);
    const errorBefore = state.renders.errorPage;
    await emitTabChanged({ progress: 0.5 });
    expect(state.renders.errorPage).toBe(errorBefore);
  });

  it("retries an offline page once when connectivity returns, then offers crash recovery", async () => {
    const { container, manager, render, update } = await openLocal();
    state.snapshot = offlineHost([]);
    state.extraTabs = [pageTab({ ...listedPage, id: TabIdSchema.parse("page-1") })];
    await render();
    const failedUrl = "https://offline.example/";
    update({ navigationError: { kind: "offline", code: "-1009", failedUrl } });
    expect(text(container)).toContain("You’re offline");
    expect(manager.go).not.toHaveBeenCalled();
    state.snapshot = snapshot([]);
    await render();
    await render();
    expect(manager.go).toHaveBeenCalledExactlyOnceWith("page-1", failedUrl);
    update({ navigationError: null, residency: "crashed" });
    expect(text(container)).toContain("This page stopped working");
    press(container, "Reload page");
    expect(manager.reload).toHaveBeenCalledExactlyOnceWith("page-1");
  });

  it("goes to an address chosen offline in place of the page that failed, as the connection returns", async () => {
    const { manager, render, route, update } = await openLocal();
    state.snapshot = offlineHost([]);
    state.extraTabs = [pageTab({ ...listedPage, id: TabIdSchema.parse("page-1") })];
    await render();
    const failedUrl = "https://offline.example/";
    update({ navigationError: { kind: "offline", code: "-1009", failedUrl }, mount: false });
    // The connection returns while search is still over the page, which then keeps a retry.
    state.snapshot = snapshot([]);
    await render();
    const url = "https://example.org/";
    route.params = { ...route.params, goTo: { typed: true, url } };
    await render();
    update({ mount: true });
    expect(manager.go).toHaveBeenCalledExactlyOnceWith("page-1", url);
  });

  it("keeps a failed page's button working while the page is still coming back", async () => {
    const { container, manager, update } = await openLocal();
    update({ navigationError: null, residency: "crashed", live: false, mount: false });
    expect(
      [...container.querySelectorAll("button")].find((b) => b.textContent === "Reload page")
        ?.disabled,
    ).toBe(false);
    press(container, "Reload page");
    expect(manager.reload).not.toHaveBeenCalled();
    update({ live: true, mount: true });
    expect(manager.reload).toHaveBeenCalledExactlyOnceWith("page-1");
    // A page that came back by itself takes nothing asked of its error.
    update({ live: false, mount: false });
    press(container, "Reload page");
    update({ residency: "live" });
    update({ live: true, mount: true });
    expect(manager.reload).toHaveBeenCalledOnce();
  });

  it("goes back from a failed page without a network, once the page is shown", async () => {
    const { container, manager, render, update } = await openLocal();
    state.snapshot = { ...state.snapshot!, network: "offline" };
    await render();
    const navigationError = { kind: "tls", code: "-1202", failedUrl: "https://expired.example/" };
    update({ navigationError, canGoBack: true, live: true, mount: false });
    press(container, "Go back");
    expect(manager.goBack).not.toHaveBeenCalled();
    update({ mount: true });
    expect(manager.goBack).toHaveBeenCalledExactlyOnceWith("page-1");
  });

  it("holds what one failure was asked while an agent has the page, and never sends it to the next", async () => {
    const { container, manager, update } = await openLocal();
    const failure = (host: string) => ({
      navigationError: { kind: "dns", code: "-1003", failedUrl: `https://${host}.example/` },
    });
    // Live for an agent, and not yet shown to the person: the phone's browser would refuse this.
    update({ ...failure("first"), live: true, mount: false });
    press(container, "Try again");
    expect(manager.go).not.toHaveBeenCalled();
    update(failure("second"));
    update({ mount: true });
    expect(manager.go).not.toHaveBeenCalled();
    press(container, "Try again");
    expect(manager.go).toHaveBeenCalledExactlyOnceWith("page-1", "https://second.example/");
  });

  it("reads its bar from its own browser and answers Back, Forward and Reload there at once", async () => {
    const { container, manager } = await openLocal();
    expect(text(container)).toContain("Local page chosen");
    expect(text(container)).toContain("local.example");
    expect(text(container)).not.toContain("listed.example");
    expect(element(container, "Forward")).toBeNull();
    await pressAsync(container, "Back");
    expect(manager.goBack).toHaveBeenCalledExactlyOnceWith("page-1");
    await pressAsync(container, "Reload");
    expect(manager.reload).toHaveBeenCalledExactlyOnceWith("page-1");
    // The Host is never asked to carry the page's own controls.
    expect(state.hostClient.sendBrowserCommand).not.toHaveBeenCalled();
  });

  it("shows the answer a page's prompt suggests, and gives it unless another is typed", async () => {
    const prompt = { surfaceId: "page-1", type: "prompt", message: "Your word?" } as const;
    const { container, manager, update } = await openLocal({
      dialog: { ...prompt, id: "first" },
      dialogDefault: "start",
    });
    const field = () => container.querySelector<HTMLInputElement>("[aria-label='Your answer']")!;
    expect(field().value).toBe("start");
    press(container, "OK");
    expect(manager.respondDialog).toHaveBeenLastCalledWith("page-1", {
      accept: true,
      dialogId: "first",
      promptText: "start",
    });
    update({ dialog: { ...prompt, id: "second" }, dialogDefault: "" });
    expect(field().value).toBe("");
  });

  it("offers Stop in Reload's place while its page loads, and neither in its menu", async () => {
    const { container, manager, update } = await openLocal();
    update({ loading: true });
    expect(element(container, "Reload")).toBeNull();
    await pressAsync(container, "Stop");
    expect(manager.stop).toHaveBeenCalledExactlyOnceWith("page-1");
    update({ loading: false });
    expect(element(container, "Stop")).toBeNull();
    expect(element(container, "Reload")).not.toBeNull();
    expect(menu().textContent).not.toContain("Reload");
  });

  it("answers Android's Back while its page has somewhere to go back to, then leaves it to the screen", async () => {
    state.os = "android";
    const { manager, render, update } = await openLocal();
    const back = () => [...state.backHandlers].some((handle) => handle());
    expect(back()).toBe(true);
    expect(manager.goBack).toHaveBeenCalledExactlyOnceWith("page-1");
    update({ canGoBack: false });
    expect(back()).toBe(false);
    // The page's own dialog is dismissed before the page is left.
    update({
      dialog: { id: "dialog-1", surfaceId: "page-1", type: "confirm", message: "Leave this page?" },
    });
    expect(back()).toBe(true);
    expect(manager.respondDialog).toHaveBeenCalledExactlyOnceWith("page-1", {
      accept: false,
      dialogId: "dialog-1",
    });
    update({ canGoBack: true, dialog: null });
    expect(back()).toBe(true);
    // What stands over the page answers first.
    state.focused = false;
    await render();
    expect(back()).toBe(false);
  });

  it("never offers Fit to screen: a page on this phone always fills its place", async () => {
    await openLocal();
    expect(menu().textContent).not.toContain("Fit to screen");
    expect(menu().textContent).toContain("Copy link");
  });

  it("keeps a waking page's row address and title, never a blank bar", async () => {
    const { container } = await openLocal({ url: "about:blank", title: "" });
    expect(text(container)).toContain("listed.example");
  });

  it("goes where its search sends it through its own browser, even while the Host is away", async () => {
    const { manager, render, route } = await openLocal();
    state.snapshot = offlineHost([session("chosen", "ready", [listedPage])]);
    await render();
    route.params = { ...route.params, goTo: { typed: true, url: "https://example.org/" } };
    await render();
    await settle();
    expect(manager.go).toHaveBeenCalledExactlyOnceWith("page-1", "https://example.org/");
    expect(state.hostClient.sendBrowserCommand).not.toHaveBeenCalled();
  });

  it("offers Share on this phone for the finished file until dismissed", async () => {
    const { container, manager, update } = await openLocal();
    await act(async () => {
      update({ download: { downloadId: "file-1", name: "report.csv", state: "complete" } });
      await vi.dynamicImportSettled();
    });
    expect(text(container)).toContain("report.csv");
    expect(text(container)).toContain("Share file-1");
    await pressAsync(container, "Dismiss download");
    expect(manager.dismissDownload).toHaveBeenCalledWith("page-1", "file-1");
  });

  it("presents the page's own dialog and answers it on this phone while offline", async () => {
    const { container, manager, render, update } = await openLocal();
    state.snapshot = offlineHost([session("chosen", "ready", [listedPage])]);
    await render();
    update({
      dialog: { id: "dialog-1", surfaceId: "page-1", type: "confirm", message: "Leave this page?" },
    });
    expect(text(container)).toContain("Leave this page?");
    await pressAsync(container, "OK");
    expect(manager.respondDialog).toHaveBeenCalledExactlyOnceWith("page-1", {
      accept: true,
      dialogId: "dialog-1",
    });
    expect(state.hostClient.sendBrowserCommand).not.toHaveBeenCalled();
  });

  it("says nothing of a Home that is away, and works on", async () => {
    const { container, manager, render } = await openLocal();
    const before = text(container);
    state.snapshot = offlineHost([session("chosen", "ready", [listedPage])]);
    await render();
    expect(text(container)).toBe(before);
    press(container, "Back");
    expect(manager.goBack).toHaveBeenCalledExactlyOnceWith("page-1");
  });

  it("opens a listed tab again from its record once its page is gone, with no Home", async () => {
    const { container, host, manager, native, render, tabId } = await openDeviceGuest();
    const url = "https://deep.example/";
    const page = native.tabs.get(tabId)!;
    page.metadata = {
      ...page.metadata,
      revision: page.metadata.revision + 1,
      loading: false,
      pendingUrl: null,
      url,
    };
    await act(async () =>
      native.emit({
        type: "tabChanged",
        epoch: native.epoch,
        sessionId: page.sessionId,
        tabId,
        generation: page.metadata.generation,
        metadata: page.metadata,
      }),
    );
    expect(tabs.get(tabId)?.url).toBe(url);
    const creating = vi.spyOn(native, "createLocalTab");
    // This phone's browser starts afresh: the tab stays, and nothing runs its page.
    await act(async () => manager.dispose());
    expect(manager.getTabPresentation(tabId)).toBeNull();
    expect(tabs.strip.ordered).toContain(tabId);
    const next = new PhoneBrowserManager({
      deploymentId: state.deploymentId,
      runnerId: studio.computerId,
      uuid: () => crypto.randomUUID(),
      native,
    });
    await next.initialize();
    state.phoneManager = next;
    let detach = () => {};
    act(() => {
      detach = bindLocalTabs(host, state.deploymentId, next);
    });
    onTestFinished(async () => {
      detach();
      await next.dispose();
    });
    await render();
    await vi.waitFor(() => expect(text(container)).toContain("Local page"));
    expect(creating).toHaveBeenCalledOnce();
    expect(creating.mock.calls[0]![0]).toMatchObject({ tabId, url });
    expect(container.querySelector('[data-testid="page-toolbar"]')).not.toBeNull();
    expect(state.goBack).not.toHaveBeenCalled();
  });

  it("shows the Host's live session once this phone holds the page no longer", async () => {
    const { container, update } = await openLocal();
    update(null);
    await settle();
    expect(container.querySelector('[data-testid="local-tab"]')).toBeNull();
    expect(text(container)).toContain("Viewing chosen");
  });

  it("never brings back a dialog this phone answered from the Host's older word of it", async () => {
    const dialog = {
      id: "dialog-1",
      surfaceId: "page-1",
      type: "confirm",
      message: "Leave this page?",
    } as const;
    const { container, render, update } = await openLocal({
      dialog,
    });
    // The Host still says the dialog is open: it has not heard this phone's answer yet.
    state.snapshot = snapshot([
      { ...session("chosen", "ready", [listedPage]), dialog } as unknown as BrowserSessionSummary,
    ]);
    await render();
    expect(text(container)).toContain("Leave this page?");
    update({ dialog: null });
    await render();
    expect(text(container)).not.toContain("Leave this page?");
  });

  it("keeps the same page and bar through the Host's session leaving and returning under a new id", async () => {
    const { container, held, render } = await openLocal();
    expect(state.localMounts).toBe(1);
    // The Host's browser is gone for a moment; the tab stays listed.
    state.extraTabs = [pageTab({ ...listedPage, id: TabIdSchema.parse(listedPage.id) })];
    state.snapshot = snapshot([]);
    await render();
    expect(container.querySelector('[data-testid="page-toolbar"]')).not.toBeNull();
    expect(text(container)).toContain("Local page chosen");
    // It comes back under a new session: followed in place, never remounted.
    held.sessionId = "renewed";
    state.snapshot = snapshot([session("renewed", "ready", [listedPage])]);
    await render();
    expect(text(container)).toContain("Local page renewed");
    expect(state.localMounts).toBe(1);
    expect(container.querySelectorAll('[data-testid="browser-page"]')).toHaveLength(1);
  });

  describe("runs edge to edge, with its bar clear of what the screen reserves", () => {
    it("puts the native bar away on the Duo, painting no strip across the web page", async () => {
      state.safeArea = { bottom: 20, left: 0, right: 84, top: 0 };
      state.metrics = {
        hasHinge: true,
        height: 678,
        horizontalSizeClass: "compact",
        reservedRegions: [],
        safeArea: state.safeArea,
        verticalBarEdge: "right",
        verticalBarInset: 24,
        width: 466,
      };
      const { container, render } = await openLocal();
      // Native stack merges the screen's options over the stack defaults, including its paint.
      const options = () =>
        Object.assign(
          { ...stackScreenOptions },
          ...state.setOptions.mock.calls.map(([value]) => value as object),
        );

      expect(headerShown()).toBe(false);
      expect(element(container, "Back")).not.toBeNull();
      expect(options()).toMatchObject({
        headerTransparent: true,
        headerStyle: { backgroundColor: "transparent" },
      });
      expect(options()).not.toHaveProperty("headerLargeStyle");

      state.safeArea = { bottom: 20, left: 0, right: 0, top: 24 };
      state.metrics = null;
      await render();
      expect(headerShown()).toBe(false);
      expect(options()).toMatchObject({
        headerTransparent: false,
        headerStyle: stackScreenOptions.headerStyle,
      });
      expect(state.localMounts).toBe(1);
    });

    it("a phone held upright: under the status bar and home indicator, its bar floating over the foot", async () => {
      state.safeArea = { bottom: 34, left: 0, right: 0, top: 59 };
      state.layout = { height: 844, width: 390 };
      const { container } = await openLocal();
      expect(styleOf(container, '[data-testid="page-content"]')).not.toHaveProperty("paddingTop");
      expect(styleOf(container, '[data-testid="page-content"]')).not.toHaveProperty(
        "paddingBottom",
      );
      expect(container.querySelector('[data-testid="page-head"]')).toBeNull();
      const foot = container
        .querySelector('[data-testid="page-toolbar"]')!
        .closest<HTMLElement>('[data-style*="paddingBottom"]');
      expect(JSON.parse(foot!.dataset["style"]!)).toMatchObject({ bottom: 0, paddingBottom: 34 });
    });

    it("a phone held sideways: the bar floats at the head, clear of the notch on either side", async () => {
      state.window = { height: 390, width: 844 };
      state.safeArea = { bottom: 21, left: 59, right: 59, top: 0 };
      state.layout = { height: 390, width: 844 };
      const { container } = await openLocal();
      const head = styleOf(container, '[data-testid="page-head-floating"]');
      expect(head).toMatchObject({
        paddingEnd: 59,
        paddingStart: 59,
        paddingTop: 4,
        top: 0,
      });
    });

    it("an iPad: the bar floats at the head with Back and Forward beside the address", async () => {
      state.window = { height: 1180, width: 820 };
      state.pair = { height: 1180, width: 820 };
      state.safeArea = { bottom: 20, left: 0, right: 0, top: 24 };
      state.layout = { height: 1180, width: 820 };
      const { container } = await openLocal();
      expect(container.querySelector('[data-testid="page-head"]')).toBeNull();
      expect(styleOf(container, '[data-testid="page-head-floating"]')).toMatchObject({
        paddingTop: 28,
        top: 0,
      });
      expect(container.querySelector('[aria-label="Back"]')).not.toBeNull();
    });

    it("iPhone Duo unfolded (local & streamed): sits in the 82pt top band clear of the status cluster", async () => {
      state.window = { height: 1000, width: 704 };
      state.pair = { height: 1000, width: 704 };
      state.safeArea = { bottom: 20, left: 0, right: 0, top: 82 };
      state.layout = { height: 72, width: 704 };
      state.metrics = {
        bottomBarInset: 14,
        hasHinge: true,
        height: 1000,
        horizontalSizeClass: "regular",
        reservedRegions: [],
        safeArea: { bottom: 20, left: 0, right: 0, top: 82 },
        topBarInsets: { bottom: 0, left: 0, right: 122, top: 28 },
        verticalBarEdge: "none",
        width: 704,
      };
      // Local page: floats in top band, barInsets.top is at least band.under (82).
      const local = await openLocal();
      expect(styleOf(local.container, '[data-testid="page-content"]')).not.toHaveProperty(
        "paddingTop",
      );
      expect(styleOf(local.container, '[data-testid="page-head-floating"]')).toMatchObject({
        minHeight: 82,
        paddingEnd: 122,
        paddingTop: 28,
      });
      expect(state.lastChrome?.barInsets?.top).toBe(82);

      // Streamed page: floats in the top band too, zero padding on page-content.
      state.phoneManager = null;
      const streamed = await setup(
        { sessionId: "chosen" },
        { snapshot: snapshot([session("chosen", "ready", [listedPage])]) },
      );
      expect(styleOf(streamed.container, '[data-testid="page-content"]')).not.toHaveProperty(
        "paddingTop",
      );
      expect(streamed.container.querySelector('[data-testid="page-head"]')).toBeNull();
      expect(styleOf(streamed.container, '[data-testid="page-head-floating"]')).toMatchObject({
        minHeight: 82,
        paddingEnd: 122,
        paddingTop: 28,
      });
    });

    it("iPhone Duo unfolded side-by-side pair: leading page pane keeps right=0 while trailing conversation clears 122", async () => {
      state.window = { height: 1000, width: 744 };
      state.pair = { height: 1000, width: 744 };
      state.safeArea = { bottom: 20, left: 0, right: 0, top: 82 };
      state.layout = { height: 1000, width: 384 };
      state.metrics = {
        bottomBarInset: 14,
        hasHinge: true,
        height: 1000,
        horizontalSizeClass: "regular",
        reservedRegions: [],
        safeArea: { bottom: 20, left: 0, right: 0, top: 82 },
        topBarInsets: { bottom: 0, left: 0, right: 122, top: 28 },
        verticalBarEdge: "none",
        width: 744,
      };
      const geometry = "side:384:0,0,744,1000:set";
      state.paneBars = {
        [`pane-bar:/${geometry}:page`]: { bottom: 0, left: 0, right: 0, top: 28 },
        [`pane-bar:/${geometry}:conversation`]: { bottom: 0, left: 0, right: 122, top: 28 },
      };
      const opened = await setup({ sessionId: "chosen", tabId: "page-1" });
      state.snapshot = withAgents([
        occupied("chosen", [{ acting: true, threadId: "thread-agent" }]),
      ]);
      await opened.render();
      await settle();
      expect(styleOf(opened.container, '[data-testid="page-head"]')).toMatchObject({
        minHeight: 82,
        paddingEnd: 0,
        paddingTop: 28,
      });
      expect(styleOf(opened.container, '[data-testid="conversation-name"]')).toMatchObject({
        minHeight: 82,
        paddingEnd: 122,
        paddingTop: 28,
      });
    });

    it("iPhone Duo cover rail (local & streamed): moves the page's history, chat and Tabs to place-rail, and supports left rail", async () => {
      state.window = { height: 678, width: 466 };
      state.pair = { height: 678, width: 466 };
      state.safeArea = { bottom: 20, left: 0, right: 84, top: 0 };
      state.layout = { height: 678, width: 466 };
      state.metrics = {
        bottomBarInset: 14,
        hasHinge: true,
        height: 678,
        horizontalSizeClass: "compact",
        reservedRegions: [],
        safeArea: { bottom: 20, left: 0, right: 84, top: 0 },
        verticalBarEdge: "right",
        verticalBarInset: 24,
        width: 466,
      };
      const local = await openLocal();
      const rail = local.container.querySelector<HTMLElement>('[data-testid="place-rail"]')!;
      const toolbar = local.container.querySelector<HTMLElement>('[data-testid="page-toolbar"]')!;
      expect(rail).not.toBeNull();
      const labels = (bar: HTMLElement) =>
        [...bar.querySelectorAll("button")].map((button) => button.getAttribute("aria-label"));
      expect(labels(rail)).toEqual(["Back", "Ask", "Tabs, 1"]);
      // Only the address, its menu and Reload stay in the bottom bar. The page reaches under the
      // rail, told to lay out clear of it, so its own background stands there.
      expect(toolbar.querySelector('[aria-label="More"]')).not.toBeNull();
      for (const label of labels(rail)) expect(labels(toolbar)).not.toContain(label);
      expect(JSON.parse(rail.dataset["style"]!)).toHaveProperty("end");
      expect(JSON.parse(rail.dataset["style"]!)).not.toHaveProperty("start");
      expect(state.lastChrome?.barInsets).toMatchObject({ left: 0, right: 84 });

      // Left vertical bar places the rail on the physical left (streamed page too).
      state.phoneManager = null;
      state.safeArea = { bottom: 20, left: 84, right: 0, top: 0 };
      state.metrics = {
        ...state.metrics,
        safeArea: { bottom: 20, left: 84, right: 0, top: 0 },
        verticalBarEdge: "left",
      };
      const streamed = await setup(
        { sessionId: "chosen" },
        { snapshot: snapshot([session("chosen", "ready", [listedPage])]) },
      );
      const leftRail = streamed.container.querySelector<HTMLElement>('[data-testid="place-rail"]')!;
      expect(leftRail).not.toBeNull();
      expect(JSON.parse(leftRail.dataset["style"]!)).toHaveProperty("start");
      expect(JSON.parse(leftRail.dataset["style"]!)).not.toHaveProperty("end");
    });

    it.each([true, false])(
      "grows a card into the page where it stands, under its bars or between them: %s",
      async (runsUnderBars) => {
        state.runsUnderBars = runsUnderBars;
        state.window = { height: 678, width: 466 };
        state.pair = { height: 678, width: 466 };
        state.safeArea = { bottom: 20, left: 0, right: 84, top: 30 };
        state.layout = { height: 60, width: 466 };
        const stage = vi.fn();
        state.zoom = {
          activeId: () => null,
          arrived: vi.fn(),
          cancel: vi.fn(),
          open: vi.fn(),
          stage,
        };
        try {
          await openLocal();
          const bars = state.lastChrome!.barInsets;
          expect(bars.top + bars.bottom).toBeGreaterThan(0);
          const [top, bottom] = runsUnderBars ? [0, 0] : [bars.top, bars.bottom];
          expect(stage.mock.lastCall?.[1]).toEqual({
            height: 678 - top - bottom,
            width: 382,
            x: 0,
            y: top,
          });
        } finally {
          state.runsUnderBars = true;
        }
      },
    );

    it("veils the status bar only in Duo unfolded top band on scroll, and restores on scroll-up, dialog, blur, or unmount", async () => {
      const scrollDown = () => {
        act(() => {
          const onScroll = state.lastChrome?.onPageScroll as unknown as
            ((event: { end: number; person: boolean; y: number }) => void) | null;
          onScroll?.({ end: 4000, person: true, y: 0 });
          onScroll?.({ end: 4000, person: true, y: 40 });
          onScroll?.({ end: 4000, person: true, y: 80 });
        });
      };
      const scrollUp = () => {
        act(() => {
          const onScroll = state.lastChrome?.onPageScroll as unknown as
            ((event: { end: number; person: boolean; y: number }) => void) | null;
          onScroll?.({ end: 4000, person: true, y: 40 });
          onScroll?.({ end: 4000, person: true, y: 0 });
        });
      };
      const statusBarCalls = () =>
        state.setOptions.mock.calls
          .map(([options]) => options as { statusBarHidden?: boolean })
          .filter((options) => "statusBarHidden" in options)
          .map((options) => options.statusBarHidden);

      // 1. Standard iPhone, iPad, and Duo cover NEVER touch statusBarHidden.
      for (const device of [
        {
          layout: { height: 844, width: 390 },
          metrics: null,
          safe: { bottom: 34, left: 0, right: 0, top: 59 },
          window: { height: 844, width: 390 },
        },
        {
          layout: { height: 1180, width: 820 },
          metrics: null,
          safe: { bottom: 20, left: 0, right: 0, top: 24 },
          window: { height: 1180, width: 820 },
        },
        {
          layout: { height: 678, width: 466 },
          metrics: {
            bottomBarInset: 14,
            hasHinge: true,
            height: 678,
            horizontalSizeClass: "compact" as const,
            reservedRegions: [],
            safeArea: { bottom: 20, left: 0, right: 84, top: 0 },
            verticalBarEdge: "right" as const,
            verticalBarInset: 24,
            width: 466,
          },
          safe: { bottom: 20, left: 0, right: 84, top: 0 },
          window: { height: 678, width: 466 },
        },
      ]) {
        state.setOptions.mockClear();
        state.window = device.window;
        state.pair = device.window;
        state.safeArea = device.safe;
        state.layout = device.layout;
        state.metrics = device.metrics;
        const opened = await openLocal();
        scrollDown();
        expect(statusBarCalls()).toEqual([]);
        act(() => roots.pop()?.unmount());
        opened.container.remove();
      }

      // 2. Duo unfolded in band: veils on scroll down and unveils on every exit path.
      state.setOptions.mockClear();
      state.window = { height: 1000, width: 704 };
      state.pair = { height: 1000, width: 704 };
      state.safeArea = { bottom: 20, left: 0, right: 0, top: 82 };
      state.layout = { height: 72, width: 704 };
      state.metrics = {
        bottomBarInset: 14,
        hasHinge: true,
        height: 1000,
        horizontalSizeClass: "regular",
        reservedRegions: [],
        safeArea: { bottom: 20, left: 0, right: 0, top: 82 },
        topBarInsets: { bottom: 0, left: 0, right: 122, top: 28 },
        verticalBarEdge: "none",
        width: 704,
      };
      const duo = await openLocal();
      expect(statusBarCalls()).toEqual([]);

      // Scroll down -> veil on, UIKit drops safeArea.top to 0 -> expand -> stays held at 82pt
      // during the restoration phase until UIKit restores safeArea.top back to 82pt!
      scrollDown();
      expect(statusBarCalls().at(-1)).toBe(true);
      state.safeArea = { bottom: 20, left: 0, right: 0, top: 0 };
      state.metrics = {
        ...state.metrics!,
        safeArea: { bottom: 20, left: 0, right: 0, top: 0 },
        topBarInsets: { bottom: 0, left: 0, right: 0, top: 0 },
      };
      duo.update({});
      // Still veiled, native barInsets stay frozen at 82pt.
      expect(statusBarCalls().at(-1)).toBe(true);
      expect(state.lastChrome?.barInsets?.top).toBe(82);

      // Expand bar -> veil clears, yet UIKit has not yet emitted restored safeArea=82:
      // committed 82pt top band geometry MUST remain held (never drops to 0 / y=4!).
      scrollUp();
      expect(statusBarCalls().at(-1)).toBe(false);
      expect(state.lastChrome?.barInsets?.top).toBe(82);

      // UIKit confirms restoration -> returns smoothly to live 82pt geometry.
      state.safeArea = { bottom: 20, left: 0, right: 0, top: 82 };
      state.metrics = {
        ...state.metrics!,
        safeArea: { bottom: 20, left: 0, right: 0, top: 82 },
        topBarInsets: { bottom: 0, left: 0, right: 122, top: 28 },
      };
      duo.update({});
      expect(state.lastChrome?.barInsets?.top).toBe(82);

      // Scroll down -> dialog appears -> veil off.
      scrollDown();
      expect(statusBarCalls().at(-1)).toBe(true);
      duo.update({
        dialog: { id: "d-1", message: "Continue?", surfaceId: "page-1", type: "confirm" },
      });
      expect(statusBarCalls().at(-1)).toBe(false);
      duo.update({ dialog: null });

      // Scroll down -> blur -> veil off.
      scrollDown();
      expect(statusBarCalls().at(-1)).toBe(true);
      act(() => {
        state.focused = false;
        state.focusEpoch += 1;
        for (const listener of state.focusListeners) listener();
      });
      expect(statusBarCalls().at(-1)).toBe(false);
      act(() => {
        state.focused = true;
        state.focusEpoch += 1;
        for (const listener of state.focusListeners) listener();
      });

      // Scroll down -> unmount -> veil off.
      scrollDown();
      expect(statusBarCalls().at(-1)).toBe(true);
      act(() => roots.pop()?.unmount());
      expect(statusBarCalls().at(-1)).toBe(false);
    });
  });
});

describe("opening a tab while its device is away", () => {
  const runnerOffline = () =>
    new ClientOperationError("The runner is offline.", "transient", {
      code: "runner_offline",
      kind: "service",
      provenance: "host",
      retryable: true,
    });

  it("waits calmly and asks again on its own, never saying it couldn't confirm", async () => {
    state.activate = async () => {
      throw runnerOffline();
    };
    // The wait before asking again runs on the screen's clock, held here.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const { container } = await setup(
      { sessionId: "chosen" },
      { snapshot: snapshot([session("chosen")]) },
    );
    await settle();
    const bar = container.querySelector('[data-testid="page-toolbar"]');
    expect(bar?.querySelector('[aria-label^="Tabs"]')).toBeTruthy();
    expect(container.textContent).toContain("Reconnecting…");
    expect(container.textContent).not.toContain("Couldn't");
    expect(container.textContent).not.toContain("could not open");
    expect(state.hostClient.activateTab).toHaveBeenCalledOnce();
    state.activate = null;
    // Nothing is asked before the first wait is over; then it is asked once more, on its own.
    await act(async () => vi.advanceTimersByTime(tabViewerWaitsMs[0]! - 1));
    expect(state.hostClient.activateTab).toHaveBeenCalledOnce();
    await act(async () => vi.advanceTimersByTime(1));
    await settle();
    expect(state.hostClient.activateTab).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[data-testid="page-toolbar"]')).toBe(bar);
    expect(container.textContent).toContain("Viewing chosen");
  });

  it("waits for this phone's browser before asking the Home for a page this phone keeps", async () => {
    state.phoneStarting = true;
    state.activate = async () => {
      throw runnerOffline();
    };
    tabs.useDeviceTabs({ deviceId: studio.computerId });
    const { container, render } = await setup(
      { sessionId: "chosen" },
      { snapshot: snapshot([session("chosen")]) },
    );
    await settle();
    expect(state.hostClient.activateTab).not.toHaveBeenCalled();
    expect(container.textContent).not.toMatch(/could not open|Waiting for|Reconnecting|Try again/u);
    expect(container.querySelector('[data-testid="page-toolbar"]')).not.toBeNull();
    // Nothing here can open it, so the Home is asked after all.
    state.phoneStarting = false;
    await render();
    await settle();
    expect(state.hostClient.activateTab).toHaveBeenCalled();
  });

  it("says it waits for this phone when the tab is this phone's own", async () => {
    tabs.useDeviceTabs({ runnerId: studio.computerId });
    state.activate = async () => {
      throw runnerOffline();
    };
    const { container } = await setup(
      { sessionId: "chosen" },
      { snapshot: snapshot([session("chosen")]) },
    );
    await settle();
    expect(container.textContent).toContain("Waiting for this phone…");
    expect(container.textContent).not.toContain("Reconnecting…");
  });

  it.each(["unreachable", "cancelled"] as const)(
    "keeps the remote frame after %s on return and reattaches automatically",
    async (reason) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      onTestFinished(() => {
        vi.useRealTimers();
      });
      const { container, render } = await setup(
        { sessionId: "chosen" },
        { snapshot: snapshot([session("chosen")]) },
      );
      state.foreground = false;
      await render();
      state.activate = async () => {
        throw new HostTransportError(reason);
      };
      state.foreground = true;
      await render();
      expect(container.textContent).toContain("Viewing chosen");
      expect(container.textContent).not.toContain("Couldn't confirm");
      state.activate = null;
      await act(async () => vi.advanceTimersByTime(tabViewerWaitsMs[0]!));
      await settle();
      expect(state.hostClient.activateTab).toHaveBeenCalledTimes(3);
      expect(state.hostClient.activateTab).toHaveBeenLastCalledWith("page-1", asked(false));
      expect(container.textContent).toContain("Viewing chosen");
    },
  );

  it("invalidates a stale binding even when there are no other sessions", async () => {
    const invalidate = vi.fn();
    let bound: TabViewer | null = {
      kind: "page",
      surfaceId: TabIdSchema.parse("page-1"),
      sessionId: "stale" as never,
    };
    state.hostClient = {
      tabViewer: () => bound,
      invalidatePageBinding: (...args: unknown[]) => {
        invalidate(...args);
        bound = null;
      },
    };
    state.extraTabs = [pageTab({ ...firstPage, id: TabIdSchema.parse("page-1") })];
    state.activate = async () => {
      state.snapshot = snapshot([session("renewed")]);
      return {
        kind: "page",
        surfaceId: TabIdSchema.parse("page-1"),
        sessionId: "renewed" as never,
      };
    };
    const { container, render } = await setup({ sessionId: "stale" }, { snapshot: snapshot([]) });
    await render();
    expect(invalidate).toHaveBeenCalledExactlyOnceWith("page-1", "stale");
    expect(state.hostClient.activateTab).toHaveBeenCalledOnce();
    expect(container.textContent).toContain("Viewing renewed");
    expect(container.textContent).not.toContain("Opening…");
  });

  it("still says a definite refusal plainly", async () => {
    state.activate = async () => {
      throw new ClientOperationError("No such tab.", "blocked", {
        code: "not_found",
        kind: "rejection",
        provenance: "host",
        retryable: false,
      });
    };
    const { container } = await setup(
      { sessionId: "chosen" },
      { snapshot: snapshot([session("chosen")]) },
    );
    await settle();
    expect(container.textContent).not.toContain("Reconnecting…");
    expect(container.textContent).toContain("Try again");
  });

  const refuse = async (): Promise<TabViewer> => {
    throw new ClientOperationError("No such tab.", "blocked", {
      code: "not_found",
      kind: "rejection",
      provenance: "host",
      retryable: false,
    });
  };

  it("asks again for a refused page once it stands open anew, and never for its title or sleep", async () => {
    const chosen = snapshot([session("chosen")]);
    const row = pageTab({ ...firstPage, id: TabIdSchema.parse("page-1") });
    state.activate = refuse;
    const { container, render } = await setup({ sessionId: "chosen" }, { snapshot: chosen });
    await settle();
    expect(container.textContent).toContain("Try again");
    const list = async (change: Partial<Tab>) => {
      state.extraTabs = [{ ...row, ...change }];
      await render();
      await settle();
    };
    await list({ title: "Renamed", updatedAt: "2026-10-14T00:00:00.000Z" });
    await list({ state: "asleep" });
    expect(state.hostClient.activateTab).toHaveBeenCalledOnce();
    // It is open again: asked once more, as no Open of the person's, and refused as before.
    await list({ state: "open" });
    expect(state.hostClient.activateTab).toHaveBeenCalledTimes(2);
    expect(state.hostClient.activateTab).toHaveBeenLastCalledWith("page-1", asked(false));
    expect(container.textContent).toContain("Try again");
    // It moved to another computer, which can open it.
    state.activate = null;
    await list({ computer: { ...studio, computerId: createId("device"), name: "Mini" } });
    expect(state.hostClient.activateTab).toHaveBeenCalledTimes(3);
    expect(state.hostClient.activateTab).toHaveBeenLastCalledWith("page-1", asked(false));
    expect(container.textContent).toContain("Viewing chosen");
    expect(container.textContent).not.toContain("Try again");
  });

  it.each([true, false])(
    "leaves a refused phone or window alone as its own viewing opens and sleeps it (phone: %s)",
    async (phone) => {
      state.extraTabs = [nativeTab(phone, { state: "asleep" })];
      state.activate = refuse;
      const { container, render } = await setup(
        { tabId: "tab_native" },
        { snapshot: withAgents([]) },
      );
      await settle();
      for (const next of ["open", "asleep", "open"] as const) {
        state.extraTabs = [nativeTab(phone, { state: next })];
        await render();
        await settle();
      }
      expect(state.hostClient.activateTab).toHaveBeenCalledOnce();
      expect(container.textContent).toContain("Try again");
    },
  );

  it.each([true, false])(
    "keeps a page's place while its computer is offline, and shows it again when it returns (refused first: %s)",
    async (refused) => {
      if (refused) state.activate = refuse;
      const closeTabs = vi.fn(async (tabIds: readonly string[]) => ({
        closed: tabIds,
        failed: [],
      }));
      state.hostClient = { closeTabs };
      const { container, render } = await setup(
        { sessionId: "chosen" },
        { snapshot: snapshot([session("chosen")]) },
      );
      await settle();
      const bar = container.querySelector('[data-testid="page-toolbar"]');
      expect(bar).not.toBeNull();
      const row = pageTab({ ...firstPage, id: TabIdSchema.parse("page-1") });
      state.extraTabs = [
        {
          ...row,
          state: "unavailable",
          unavailableCode: "computer-offline",
          unavailableReason: "This computer is offline.",
        },
      ];
      await render();
      await settle();
      expect(container.textContent).toContain("Studio Mac is offline.");
      expect(container.textContent).toContain("This tab opens as soon as its computer is back.");
      expect(container.textContent).not.toContain("Try again");
      expect(container.querySelector('[data-testid="pending-page"] button')).toBeNull();
      expect(container.querySelector('[data-testid="page-toolbar"]')).toBe(bar);
      // Closing it stays where every page's Close is: its menu.
      await pressAsync(menu(), "Close tab");
      expect(closeTabs).toHaveBeenCalledExactlyOnceWith(["page-1"]);
      expect(state.hostClient.activateTab).toHaveBeenCalledOnce();
      state.activate = null;
      state.extraTabs = [];
      await render();
      await settle();
      expect(state.hostClient.activateTab).toHaveBeenCalledTimes(2);
      expect(state.hostClient.activateTab).toHaveBeenLastCalledWith("page-1", asked(false));
      expect(container.textContent).toContain("Viewing chosen");
      expect(container.textContent).not.toContain("offline");
      expect(container.querySelector('[data-testid="page-toolbar"]')).toBe(bar);
    },
  );

  it("asks again when a page whose Try again was refused is bound to a new session", async () => {
    let bound: TabViewer | null = null;
    state.hostClient.tabViewer = () => bound;
    state.activate = refuse;
    const { container, render } = await setup(
      { sessionId: "chosen" },
      { snapshot: snapshot([session("chosen")]) },
    );
    await settle();
    await pressAsync(container, "Try again");
    await settle();
    expect(state.hostClient.activateTab).toHaveBeenCalledTimes(2);
    state.activate = null;
    bound = { kind: "page", sessionId: "chosen" as never, surfaceId: "page-1" as TabId };
    await render();
    await settle();
    expect(state.hostClient.activateTab).toHaveBeenCalledTimes(3);
    expect(state.hostClient.activateTab).toHaveBeenLastCalledWith("page-1", asked(false));
    expect(container.textContent).toContain("Viewing chosen");
  });

  it("follows a page to its new session without spending an Open", async () => {
    const { container, render } = await setup(
      { sessionId: "chosen" },
      { snapshot: snapshot([session("chosen")]) },
    );
    expect(state.hostClient.activateTab).toHaveBeenCalledExactlyOnceWith("page-1", asked(true));
    state.snapshot = snapshot([session("renewed")]);
    await render();
    await settle();
    expect(state.hostClient.activateTab).toHaveBeenCalledTimes(2);
    expect(state.hostClient.activateTab).toHaveBeenLastCalledWith("page-1", asked(false));
    expect(container.textContent).toContain("Viewing renewed");
  });

  it("keeps the page through Control Center or Face ID, and asks again only after the background", async () => {
    const { container, render } = await setup(
      { sessionId: "chosen" },
      { snapshot: snapshot([session("chosen")]) },
    );
    expect(state.hostClient.activateTab).toHaveBeenCalledOnce();
    state.foreground = false;
    state.interrupted = true;
    await render();
    expect(container.textContent).toContain("Viewing chosen");
    state.foreground = true;
    state.interrupted = false;
    await render();
    expect(state.hostClient.activateTab).toHaveBeenCalledOnce();
    expect(container.textContent).toContain("Viewing chosen");
    state.foreground = false;
    await render();
    state.foreground = true;
    await render();
    expect(state.hostClient.activateTab).toHaveBeenCalledTimes(2);
  });

  it("never pairs a retained previous page viewer with a newly selected tabId during activation", async () => {
    const first = session("first", "ready", [
      { id: "tab-first", title: "First", url: "https://first.example" },
    ]);
    const second = session("second", "ready", [
      { id: "tab-second", title: "Second", url: "https://second.example" },
    ]);
    const pendingSecond = Promise.withResolvers<TabViewer>();
    const snap = snapshot([first, second]);

    const { container, render, route } = await setup({ tabId: "tab-first" }, { snapshot: snap });
    expect(
      container.querySelector("[data-expected-surface]")?.getAttribute("data-expected-surface"),
    ).toBe("tab-first");
    expect(container.textContent).toContain("Viewing first");

    // Switch to tab-second while tab-second's activation is still in flight.
    state.activate = () => pendingSecond.promise;
    route.params = { ...route.params, tabId: "tab-second" };
    await render();

    // The previous session must be detached before the destination accepts input.
    expect(container.querySelector("[data-expected-surface]")).toBeNull();
    expect(container.textContent).not.toContain("Viewing first");
    expect(container.textContent).toContain("second.example");

    // Once tab-second's activation resolves, viewer switches cleanly to (session=second, tabId=tab-second).
    await act(async () => {
      pendingSecond.resolve({
        kind: "page",
        sessionId: second.id,
        surfaceId: TabIdSchema.parse("tab-second"),
      } as TabViewer);
      await Promise.resolve();
    });
    await settle();
    expect(
      container.querySelector("[data-expected-surface]")?.getAttribute("data-expected-surface"),
    ).toBe("tab-second");
    expect(container.textContent).toContain("Viewing second");
  });

  it("seeds initial page aspect ratio from a matching portrait still before first frame arrives", async () => {
    state.layout = { height: 760, width: 390 };
    // A first portrait frame must have the full stage available before native reports its size.
    const defaultSession = session("default-aspect", "ready", [
      { id: "tab-default", title: "Default", url: "https://default.example" },
    ]);
    const withoutStill = await setup(
      { tabId: "tab-default" },
      { snapshot: snapshot([defaultSession]) },
    );
    expect(withoutStill.container.querySelector('[aria-label="Fit to screen"]')).toBeNull();
    press(withoutStill.container, "Desktop frame");
    expect(withoutStill.container.querySelector('[aria-label="Fit to screen"]')).not.toBeNull();

    // With a matching portrait still (390x760), initial aspect seeds directly from the still
    // before any live frame or native poster reports size, so the picture already fits full height.
    state.hostClient.readBrowserTabStill = vi.fn(async () => ({
      unchanged: false,
      still: {
        revision: "rev-portrait",
        image: "data:image/jpeg;base64,portrait",
        width: 390,
        height: 760,
      },
    }));
    const portraitSession = session("portrait", "ready", [
      {
        id: "tab-portrait",
        title: "Portrait",
        url: "https://portrait.example",
        profile: { profileId: createId("browserProfile"), name: "Personal" },
      },
    ]);
    const withStill = await setup(
      { tabId: "tab-portrait" },
      { snapshot: snapshot([portraitSession]) },
    );
    await settle();
    expect(withStill.container.querySelector('[aria-label="Fit to screen"]')).toBeNull();
  });
});
