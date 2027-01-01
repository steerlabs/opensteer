import type { NativeMediaStatePayload } from "../computers/phone-display-native.js";
import type { MediaSubscribeTarget } from "@opensteer/media";
import type { FixtureInputQueue, HostSnapshot, NamedPlace } from "@opensteer/client/host";
import { placeWords } from "./place-row.js";
import { mockInputQueue, mockMainComputerStatus, withToolStep } from "@opensteer/client/mock";
import { DeviceIdSchema, messageTextPartMaxLength, ModelSelectionSchema } from "@opensteer/core";
// @vitest-environment happy-dom

import { aiSharingTestPermission } from "../../test-support/ai-sharing.js";
import { idleVoiceSnapshot, voiceRecovery, type VoiceSnapshot } from "@opensteer/client/voice";
import { DictationController } from "@opensteer/client/dictation";
import type { DictationEvent, DictationPort } from "@opensteer/protocol/dictation";
import {
  BrowserWatchStore,
  formatClockTime,
  HostClientRequestError,
  PlaceActivityStore,
  initializeMessageOutbox,
  disposeMessageOutbox,
  createMessageOutboxStorage,
  hostMessageOutbox,
  newTaskExecution,
  placeList,
  RunPlaceStore,
  toMessageEntry,
  type HostClient,
  type TranscriptFixtureSnapshot,
  type MessageEntry,
  type ReasoningEntry,
  type RequestReceiptEntry,
  type RunEntry,
  type ToolEntry,
  type TranscriptEntry,
} from "@opensteer/client/host";
import { MockHostClient } from "@opensteer/client/mock";
import {
  conversationHistoryHost,
  testHostConnection,
  MemoryPrivateFilesystem,
  tabFixture,
  tabStoreFixture,
} from "@opensteer/client/test-support";
import {
  AssignmentSummarySchema,
  BrowserPageContentPartSchema,
  createId,
  idleTaskWork,
  includedAiModel,
  includedAiProvider,
  RunIdSchema,
  TabIdSchema,
  PlaceEnteredEventViewSchema,
  ThreadIdSchema,
  voiceCallSeed,
  type Request,
  type TabId,
  type ThreadInputQueue,
} from "@opensteer/core";
import {
  BrowserSurfaceIdSchema,
  ComputerUseSessionIdSchema,
  createBrowserSessionId,
  type ComputerUseSessionSummary,
  type MachineSummary,
  type TabViewer,
} from "@opensteer/protocol";
import { act, useState, type ReactElement, type ReactNode, type Ref } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  createThreadDraftStore,
  newTaskDraftKey,
  type ThreadDraftStore,
} from "../client/thread-drafts.js";
import type { ThreadHeaderState } from "./thread-pane.js";
import { Pane } from "../ui/pane.js";
import { homeDraftId } from "../home/home-draft.js";
import { finishFirstMessagePickerAttempt } from "./first-message-picker-attempt.js";
import { VoiceContext } from "@opensteer/client/react";
import type { VoiceControls } from "@opensteer/client/voice";
import { VoiceOverlay } from "../voice/controls.js";
import { composerEditorFake } from "../ui/composer-editor.fake.js";
import { registerMobileMockMedia, type MobileMockPicture } from "../browser/media-host-registry.js";

/*
 * One conversation on the phone, drawn by the real pane, transcript, composer
 * and queued bubbles against a Host whose snapshot the test moves. Native controls
 * are DOM stand-ins that keep their labels and their presses.
 *
 * What can go wrong in Chat:
 *   - a message sent while Opensteer is replying hides in a queue tray, or is
 *     offered Steer, Edit, Remove or Resume;
 *   - the reply's steps, counters or durations show in the conversation, or a
 *     "Show steps" row stands under a reply;
 *   - the typing bubble shows the reply's work, or opens anything but its
 *     Activity; the conversation's name poses as a control;
 *   - typing beside an approval answers the approval;
 *   - a steering decision the previous release saved is sent again, or wedges
 *     the composer on "This request can no longer accept that answer";
 *   - a link to something said on the way to a reply lands nowhere;
 *   - a link to an approval already answered lands on the wrong row, never
 *     opens the Activity holding it, or pages history for a row that will
 *     never be drawn; a link to one still waiting jumps once it is answered;
 *   - a reply at work on a Mac this reader is not shown, or no longer shown,
 *     leaves an empty row between the person's messages;
 *   - Stop pauses Chat and asks for Resume before the next message.
 *   - replies in one Run borrow each other's app and phone chips, or lose
 *     chips from a stretch before a message that joined the reply.
 * What can go wrong in a task: any of that leaks into it, and its queued bubbles lose
 * a control.
 */

const harness = vi.hoisted(() => ({
  paneRenders: 0,
  nativeRenders: 0,
  mediaTarget: null as MediaSubscribeTarget | null,
  displayReport: null as null | ((state: NativeMediaStatePayload) => void),
  phoneRenders: 0,
  /** What the last drawn phone screen tells its Run place's picture owner. */
  phoneReport: null as
    | null
    | ((report: { kind: "drawn"; width: number; height: number } | { kind: "cleared" }) => void),
  currentRoute: { name: "Thread" } as { name: string; params?: object },
  appListeners: new Set<(state: string) => void>(),
  headerWrites: 0,
  focused: true,
  /** Whether the pane is drawn, or kept mounted out of view in its screen. */
  inView: true,
  drafts: null as ThreadDraftStore | null,
  activeHost: null as HostClient | null,
  focusCleanups: new Set<() => void>(),
  navigate: vi.fn(),
  /** The screen's navigation events, as the native stack would deliver them. */
  navigationListeners: new Map<string, Set<() => void>>(),
  /** The composer's field letting go of the keyboard. */
  blur: vi.fn(),
  dispatch: vi.fn(),
  setParams: vi.fn(),
  scrollToIndex: vi.fn(),
  scrollToOffset: vi.fn(),
  dismissModal: null as (() => void) | null,
  handles: new Map<number, HTMLElement>(),
  /** The pane's own insets: its safe area and anything reserved over it. */
  insets: { bottom: 0, left: 0, right: 0, top: 0 },
  /** Each named view's layout callback, to hand it a measured size. */
  layouts: new Map<
    string,
    (event: { nativeEvent: { layout: { height: number; width: number } } }) => void
  >(),
  /** The notices this reader put away, one store value as a snapshot must be. */
  dismissed: new Set<string>(),
  /** Where the screen's bar options go, as the native stack would take them. */
  /** The snapshots the fake transcript view says were installed: a test bumps it for a new cut. */
  cuts: 0,
  /** Whether the phone has looked for a saved copy of the transcript. */
  savedStateRead: false,
  /** Whether the fake transcript view's window stops short of the latest. */
  newer: false,
  setOptions: null as ((options: Record<string, unknown>) => void) | null,
  /** The transcript list's props as last rendered, to drive its native events. */
  list: null as null | {
    readonly contentContainerStyle?: unknown;
    readonly onContentSizeChange?: (width: number, height: number) => void;
    readonly onLayout?: (event: {
      nativeEvent: { layout: { height: number; width: number } };
    }) => void;
    readonly onScroll?: (event: object) => void;
    readonly onScrollBeginDrag?: () => void;
    readonly onScrollEndDrag?: (event?: object) => void;
    readonly onTouchCancel?: () => void;
    readonly onMomentumScrollBegin?: () => void;
    readonly onMomentumScrollEnd?: () => void;
    readonly onViewableItemsChanged?: (info: {
      viewableItems: readonly { item: unknown }[];
    }) => void;
    readonly data?: readonly unknown[];
    readonly initialNumToRender?: number;
    readonly renderScrollComponent?: (props: object) => ReactElement<{
      readonly onContentInsetChange?: (insets: { bottom: number; top: number }) => void;
    }>;
  },
}));

const selectionCalls = composerEditorFake.calls;
composerEditorFake.blur = () => harness.blur();
let dictation = new DictationController({ port: null, createId: () => crypto.randomUUID() });
vi.mock("../ui/page-presence.js", () => ({
  useScreenPresence: () => ({ shown: harness.focused }),
}));
vi.mock("./settings/engine-mark.js", () => ({ EngineMark: () => null }));
vi.mock("../voice/pill-mic.js", () => ({ PillMic: () => null }));
vi.mock("../ui/bar-new-task.js", () => ({ useBarNewTask: () => true }));
vi.mock("../ui/composer-editor.js", () => import("../ui/composer-editor.fake.js"));
// A thread can show a passive view. It never mounts the full page or its native menus.
vi.mock("../browser/browser-page.js", () => ({
  BrowserPage: () => {
    throw new Error("The thread tried to mount a full browser page");
  },
}));
vi.mock("../browser/floating-page.js", () => ({ usePageChrome: () => null }));
vi.mock("expo-keep-awake", () => ({
  activateKeepAwakeAsync: vi.fn(async () => {}),
  deactivateKeepAwake: vi.fn(async () => {}),
}));
// The passive view brings the page's downloads with it; no thread test saves one.
vi.mock("expo-crypto", () => ({ randomUUID: () => "unique" }));
vi.mock("expo-file-system", () => ({ Directory: class {}, File: class {}, Paths: {} }));
vi.mock("expo-sharing", () => ({ shareAsync: vi.fn(async () => {}) }));
vi.mock("react-native-webview", () => ({ WebView: () => null }));
vi.mock("react-native-worklets", () => ({ scheduleOnUI: (sync: () => void) => sync() }));
vi.mock("react-native-keyboard-controller", () => ({
  KeyboardChatScrollView: () => null,
  useKeyboardState: () => 0,
  useKeyboardContext: () => ({ reanimated: { height: { value: 0 }, progress: { value: 0 } } }),
  useKeyboardHandler: () => undefined,
}));
vi.mock("../dictation/context.js", () => ({ useDictation: () => dictation }));

vi.mock("react-native", async () => {
  const React = await vi.importActual<typeof import("react")>("react");
  type Children = { readonly children?: ReactNode };
  return {
    AccessibilityInfo: {
      addEventListener: () => ({ remove: () => undefined }),
      announceForAccessibility: vi.fn(),
      setAccessibilityFocus: vi.fn(),
      announceForAccessibilityWithOptions: vi.fn(),
      // As the reanimated mock reads it: nothing in these panes moves.
      isReduceMotionEnabled: async () => true,
    },
    ActivityIndicator: () => null,
    Alert: { alert: vi.fn() },
    AppState: {
      addEventListener: (_event: string, listener: (state: string) => void) => {
        harness.appListeners.add(listener);
        return { remove: () => harness.appListeners.delete(listener) };
      },
      currentState: "active",
    },
    I18nManager: { isRTL: false },
    FlatList: (props: {
      readonly data: readonly unknown[];
      readonly keyExtractor: (item: unknown) => string;
      readonly ListEmptyComponent?: ReactNode;
      readonly ListHeaderComponent?: ReactNode;
      readonly ListFooterComponent?: ReactNode;
      readonly ref?: Ref<unknown>;
      readonly renderItem: (info: { readonly index: number; readonly item: unknown }) => ReactNode;
    }) => {
      React.useImperativeHandle(props.ref, () => ({
        scrollToIndex: harness.scrollToIndex,
        scrollToOffset: harness.scrollToOffset,
      }));
      harness.list = props as NonNullable<typeof harness.list>;
      return (
        <div data-testid="transcript-list">
          {props.ListHeaderComponent}
          {props.data.length === 0
            ? props.ListEmptyComponent
            : props.data.map((item, index) => (
                <div data-row={props.keyExtractor(item)} key={props.keyExtractor(item)}>
                  {props.renderItem({ index, item })}
                </div>
              ))}
          {props.ListFooterComponent}
        </div>
      );
    },
    // A tab preview's picture, once a frame reaches it.
    Image: (props: {
      readonly accessibilityLabel?: string;
      readonly onLoad?: () => void;
      readonly source?: { uri: string };
    }) => (
      <img alt={props.accessibilityLabel ?? ""} onLoad={props.onLoad} src={props.source?.uri} />
    ),
    Keyboard: {
      addListener: () => ({ remove: () => undefined }),
      dismiss: vi.fn(),
      isVisible: () => false,
      metrics: () => undefined,
    },
    findNodeHandle: (node: HTMLElement | null) => {
      if (!node?.isConnected) return null;
      const handle = harness.handles.size + 1;
      harness.handles.set(handle, node);
      return handle;
    },
    Modal: (props: Children & { readonly visible?: boolean; readonly onDismiss?: () => void }) => {
      React.useEffect(() => {
        harness.dismissModal = props.visible === false ? () => props.onDismiss?.() : null;
        return () => {
          harness.dismissModal = null;
        };
      }, [props.visible, props.onDismiss]);
      return <div data-modal-visible={props.visible !== false}>{props.children}</div>;
    },
    ScrollView: ({
      accessibilityLabel,
      children,
    }: Children & { readonly accessibilityLabel?: string }) => (
      <div aria-label={accessibilityLabel}>{children}</div>
    ),
    KeyboardAvoidingView: ({ children }: Children) => <div>{children}</div>,
    PanResponder: { create: () => ({ panHandlers: {} }) },
    PixelRatio: { get: () => 3 },
    Platform: { OS: "ios", select: (choices: { default?: unknown; ios?: unknown }) => choices.ios },
    Pressable: (props: {
      readonly accessibilityHint?: string;
      readonly accessibilityLabel?: string;
      readonly accessibilityState?: {
        readonly busy?: boolean;
        readonly disabled?: boolean;
        readonly expanded?: boolean;
      };
      readonly children?: ReactNode | ((state: { pressed: boolean }) => ReactNode);
      readonly disabled?: boolean;
      readonly onPress?: () => void;
      readonly onTouchStart?: () => void;
      readonly testID?: string;
    }) => (
      <button
        data-testid={props.testID}
        aria-description={props.accessibilityHint}
        aria-busy={props.accessibilityState?.busy}
        aria-expanded={props.accessibilityState?.expanded}
        aria-label={props.accessibilityLabel}
        disabled={props.disabled}
        onTouchStart={props.onTouchStart}
        // As on a phone, the innermost Pressable takes the touch; one around it does not.
        onClick={(event) => {
          event.stopPropagation();
          props.onPress?.();
        }}
      >
        {typeof props.children === "function" ? props.children({ pressed: false }) : props.children}
      </button>
    ),
    Share: { share: vi.fn(async () => undefined) },
    StyleSheet: { create: (styles: object) => styles, hairlineWidth: 1 },
    Text: ({ children }: Children) => <span>{children}</span>,
    TextInput: (props: {
      readonly ref?: Ref<unknown>;
      readonly onSelectionChange?: (event: {
        nativeEvent: { selection: { start: number; end: number } };
      }) => void;
      readonly accessibilityLabel?: string;
      readonly onChangeText?: (text: string) => void;
      readonly onFocus?: () => void;
      readonly placeholder?: string;
      readonly value?: string;
    }) => {
      React.useImperativeHandle(props.ref, () => ({
        blur: harness.blur,
        focus: () => undefined,
      }));
      return (
        <textarea
          aria-label={props.accessibilityLabel}
          onChange={(event) => props.onChangeText?.(event.currentTarget.value)}
          onFocus={props.onFocus}
          onSelect={(event) =>
            props.onSelectionChange?.({
              nativeEvent: {
                selection: {
                  start: event.currentTarget.selectionStart,
                  end: event.currentTarget.selectionEnd,
                },
              },
            })
          }
          placeholder={props.placeholder}
          value={props.value}
        />
      );
    },
    useWindowDimensions: () => ({ fontScale: 1, height: 844, scale: 3, width: 390 }),
    // A row's air above it is all a test reads of its style.
    View: (
      props: Children & {
        readonly accessibilityLabel?: string;
        readonly onLayout?: (event: {
          nativeEvent: { layout: { height: number; width: number } };
        }) => void;
        readonly style?: unknown;
        readonly onTouchStart?: () => void;
        readonly onTouchEnd?: () => void;
        readonly onTouchCancel?: () => void;
        readonly ref?: Ref<HTMLDivElement>;
        readonly testID?: string;
      },
    ) => {
      if (props.testID !== undefined && props.onLayout !== undefined)
        harness.layouts.set(props.testID, props.onLayout);
      return (
        <div
          ref={props.ref}
          aria-label={props.accessibilityLabel}
          onTouchStart={props.onTouchStart}
          onTouchEnd={props.onTouchEnd}
          onTouchCancel={props.onTouchCancel}
          data-margin-top={marginTopOf(props.style)}
          data-style={props.testID === undefined ? undefined : JSON.stringify(flatten(props.style))}
          data-testid={props.testID}
        >
          {props.children}
        </div>
      );
    },
  };
});
/** Style arrays as React Native merges them, so a test can read the result. */
function flatten(style: unknown): Record<string, unknown> {
  if (Array.isArray(style)) return Object.assign({}, ...style.map(flatten));
  return typeof style === "object" && style !== null ? (style as Record<string, unknown>) : {};
}
function marginTopOf(style: unknown): number | undefined {
  const layers = (Array.isArray(style) ? style.flat(3) : [style]) as unknown[];
  for (const layer of layers.reverse()) {
    if (typeof layer === "object" && layer !== null && "marginTop" in layer) {
      const value = (layer as { readonly marginTop?: unknown }).marginTop;
      if (typeof value === "number") return value;
    }
  }
  return undefined;
}
vi.mock(
  "react-native-gesture-handler",
  async () => (await import("../../test-support/yoga-frames.js")).layoutGestures,
);
vi.mock("./place-tile.js", () => ({ PlaceTile: () => null }));
vi.mock("../ui/press-scale.js", () => ({
  usePressScale: () => ({ onPressIn: undefined, onPressOut: undefined, style: undefined }),
}));
vi.mock("react-native-reanimated", () => {
  const View = (props: {
    readonly entering?: unknown;
    readonly accessibilityLabel?: string;
    readonly children?: ReactNode;
    readonly onLayout?: (event: {
      nativeEvent: { layout: { height: number; width: number } };
    }) => void;
    readonly onTouchStart?: () => void;
    readonly testID?: string;
    readonly style?: unknown;
  }) => {
    if (props.testID !== undefined && props.onLayout !== undefined)
      harness.layouts.set(props.testID, props.onLayout);
    return (
      <div
        aria-label={props.accessibilityLabel}
        onTouchStart={props.onTouchStart}
        data-testid={props.testID}
        data-bubble-rise={props.entering === "bubbleRise" ? "yes" : undefined}
        data-style={props.testID ? JSON.stringify(flatten(props.style)) : undefined}
      >
        {props.children}
      </div>
    );
  };
  const transition = { duration: () => undefined };
  return {
    default: { View },
    Easing: {
      cubic: () => undefined,
      inOut: () => undefined,
      linear: () => undefined,
      out: () => undefined,
      sin: () => undefined,
    },
    cancelAnimation: () => undefined,
    withRepeat: (value: number) => value,
    LayoutAnimationConfig: ({ children }: { children?: ReactNode }) => <>{children}</>,
    FadeOutDown: transition,
    FadeOutUp: transition,
    LinearTransition: transition,
    useAnimatedStyle: () => ({}),
    useReducedMotion: () => true,
    useSharedValue: (value: number) => ({ value }),
    withTiming: (value: number) => value,
    ZoomIn: { springify: () => undefined },
  };
});
vi.mock("react-native-safe-area-context", () => ({
  SafeAreaProvider: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SafeAreaView: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  useSafeAreaFrame: () => ({ height: 844, width: 390, x: 0, y: 0 }),
  useSafeAreaInsets: () => ({ bottom: 0, left: 0, right: 0, top: 0 }),
}));
vi.mock("@react-navigation/elements", () => ({
  useHeaderHeight: () => {
    harness.paneRenders += 1;
    return 0;
  },
}));
vi.mock("@react-navigation/native", async () => {
  const React = await vi.importActual<typeof import("react")>("react");
  const navigation = {
    addListener: (event: string, listener: () => void) => {
      const listeners = harness.navigationListeners.get(event) ?? new Set();
      listeners.add(listener);
      harness.navigationListeners.set(event, listeners);
      return () => listeners.delete(listener);
    },
    dispatch: harness.dispatch,
    // The conversation is the screen in front: a chip opens over it.
    getState: () => ({ index: 0, routes: [harness.currentRoute] }),
    isFocused: () => harness.focused,
    navigate: harness.navigate,
    setOptions: (options: Record<string, unknown>) => {
      harness.headerWrites += 1;
      harness.setOptions?.(options);
    },
    setParams: harness.setParams,
  };
  return {
    StackActions: {
      pop: (count: number) => ({ count, type: "POP" }),
      popTo: (name: string, params: object) => ({ name, params, type: "POP_TO" }),
      push: (name: string, params: object) => ({ name, params, type: "PUSH" }),
    },
    useFocusEffect: (effect: () => (() => void) | undefined) =>
      React.useEffect(() => {
        const cleanup = effect();
        if (cleanup) harness.focusCleanups.add(cleanup);
        return () => {
          if (cleanup) {
            harness.focusCleanups.delete(cleanup);
            cleanup();
          }
        };
      }, [effect]),
    useIsFocused: () => harness.focused,
    useNavigationState: (select: (state: object) => unknown) =>
      select({ index: 0, routes: [harness.currentRoute] }),
    // One object for the screen's life, as the real hook returns.
    useNavigation: () => navigation,
  };
});
vi.mock("../ui/glass.js", () => ({
  GlassSurface: ({ children }: { readonly children?: ReactNode }) => <>{children}</>,
  useLiquidGlass: () => false,
}));
vi.mock("@expo/ui/community/menu", () => ({
  MenuView: (props: {
    readonly actions: readonly {
      readonly id?: string;
      readonly title: string;
      readonly subactions?: readonly { readonly id?: string; readonly title: string }[];
    }[];
    readonly children?: ReactNode;
    readonly onPressAction?: (event: { readonly nativeEvent: { readonly event: string } }) => void;
  }) => (
    <div>
      {props.children}
      {props.actions
        .flatMap((action) => [action, ...(action.subactions ?? [])])
        .map((action) => (
          <button
            key={action.id ?? action.title}
            onClick={() =>
              props.onPressAction?.({ nativeEvent: { event: action.id ?? action.title } })
            }
          >
            {action.title}
          </button>
        ))}
    </div>
  ),
}));
vi.mock("../computers/phone-display-native.js", () => ({
  nativeMediaSurfaceView: () => () => <div data-native-media />,
}));
// A phone's Run picture is on the display socket: its screen is the Run page's display stream.
vi.mock("../computers/phone-display.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../computers/phone-display.js")>();
  return {
    ...actual,
    ComputerDisplay: (props: import("react").ComponentProps<typeof actual.ComputerDisplay>) => {
      if (!props.runPlace) return <actual.ComputerDisplay {...props} />;
      harness.phoneRenders++;
      harness.phoneReport = props.runPlace.report;
      return (
        <div
          data-phone-preview
          data-active={props.active}
          data-source={JSON.stringify(props.source)}
        />
      );
    },
  };
});
vi.mock("../browser/mobile-media-surface.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../browser/mobile-media-surface.js")>();
  return {
    MobileMediaSurface: (
      props: import("react").ComponentProps<typeof actual.MobileMediaSurface>,
    ) => {
      harness.mediaTarget = props.target;
      if (props.target?.kind !== "display") return <actual.MobileMediaSurface {...props} />;
      harness.nativeRenders++;
      harness.displayReport = props.onState;
      return (
        <div
          data-native-preview
          data-active={props.active}
          data-target={JSON.stringify(props.target)}
        />
      );
    },
  };
});
vi.mock("expo-clipboard", () => ({ setStringAsync: vi.fn(async () => true) }));
vi.mock("expo-haptics", () => ({
  ImpactFeedbackStyle: { Heavy: "heavy", Light: "light", Medium: "medium" },
  NotificationFeedbackType: { Error: "error", Success: "success", Warning: "warning" },
  impactAsync: vi.fn(async () => undefined),
  notificationAsync: vi.fn(async () => undefined),
  selectionAsync: vi.fn(async () => undefined),
}));
vi.mock("../client/mobile-client.js", async (original) => ({
  ...(await original<typeof import("../client/mobile-client.js")>()),
  operationDetail: (error: unknown, fallback: string) =>
    error instanceof Error && error.message ? error.message : fallback,
}));
vi.mock("../platform/attachment-draft-files.js", async () => ({
  ...(await import("../../test-support/answer-file-platform.js")),
  shareChatAttachment: vi.fn(async (client: HostClient, id: string) => client.readAttachment(id)),
}));
vi.mock("../ui/mobile-client-context.js", () => ({
  useHostUserId: (client: HostClient | null) => client?.getSnapshot().user?.id ?? null,
  useHostValue: <T,>(client: HostClient | null, select: (snapshot: never) => T, fallback: T) =>
    client === null ? fallback : select(client.getSnapshot() as never),
  useMobileClient: () => ({
    drafts: harness.drafts,
    getSnapshot: () => ({ selection: { deploymentId, hostClient: harness.activeHost } }),
    usageNotices: {
      dismiss: () => undefined,
      getSnapshot: () => harness.dismissed,
      subscribe: () => () => undefined,
    },
  }),
  // Home's context line names the computer from its row.
  useMobileSelector: (select: (snapshot: unknown) => unknown) =>
    select({ rows: [{ deploymentId, name: "Studio Mac" }] }),
  useSelectedHostClient: () => harness.activeHost,
}));
vi.mock("../ui/notifications-context.js", () => {
  // The provider owns one instance. Replacing it on each render would make
  // the focus effect leave and reopen the conversation on every answer.
  const notifications = {
    enterView: () => () => undefined,
    intro: null,
    registration: { afterSuccessfulSend: async () => {} },
    readingLatest: () => undefined,
  };
  return {
    useMobileNotifications: () => notifications,
    usePushRegistration: () => ({ status: "signed-out" }),
  };
});
vi.mock("../ui/keyboard.js", () => ({ useKeyboardVisible: () => false }));
vi.mock("../ui/cellular.js", () => ({ useCellular: () => false }));
vi.mock("../screens/deployment-gate.js", () => ({
  DeploymentGate: () => null,
  useAttachedHost: () => harness.activeHost,
}));
vi.mock("../ui/pane.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../ui/pane.js")>();
  return {
    ...actual,
    useContentInsets: () => harness.insets,
    usePaneGeometry: () => "",
    usePaneInView: () => {
      const inView = actual.usePaneInView();
      return harness.inView && inView;
    },
  };
});
vi.mock("../ui/screen.js", () => ({
  Screen: ({ children }: { children?: ReactNode }) => <main>{children}</main>,
  useCenteredContentInsets: (options?: { left?: number; right?: number }) => ({
    paddingLeft: (options?.left ?? 16) + harness.insets.left,
    paddingRight: (options?.right ?? 16) + harness.insets.right,
  }),
  useGutter: () => 16,
  useLayout: () => ({ gutter: 16, kind: "compact", readingWidth: null }),
  useReadingColumn: () => ({}),
}));
vi.mock("../sidebar/sidebar-context.js", () => ({
  useSidebarVisible: () => false,
  useSidebarControl: () => null,
  useSidebarDocked: () => false,
  useSidebarSwipe: () => null,
}));
vi.mock("../ui/motion.js", () => ({
  appear: undefined,
  bubblePop: undefined,
  bubbleRise: "bubbleRise",
  descend: undefined,
  dim: undefined,
  move: undefined,
  duration: { enter: 0, exit: 0 },
  enter: undefined,
  exit: undefined,
}));
vi.mock("../ui/primitives.js", () => ({
  DisplayTitle: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  AppText: (props: { readonly accessibilityLabel?: string; readonly children?: ReactNode }) => (
    <span aria-label={props.accessibilityLabel}>{props.children}</span>
  ),
  Field: (props: {
    readonly label: string;
    readonly input: { readonly value?: string; readonly onChangeText?: (value: string) => void };
  }) => (
    <textarea
      aria-label={props.label}
      value={props.input.value}
      onChange={(event) => props.input.onChangeText?.(event.currentTarget.value)}
    />
  ),
  PrimaryButton: (props: {
    readonly label: string;
    readonly onPress: () => void;
    readonly disabled?: boolean;
  }) => (
    <button disabled={props.disabled} onClick={props.onPress}>
      {props.label}
    </button>
  ),
  Notice: (props: {
    readonly action?: { readonly label: string; readonly onPress: () => void };
    readonly detail?: string;
    readonly title: string;
  }) => (
    <div role="alert">
      <strong>{props.title}</strong>
      <span>{props.detail}</span>
      {props.action ? <button onClick={props.action.onPress}>{props.action.label}</button> : null}
    </div>
  ),
  SecondaryButton: (props: { readonly label: string; readonly onPress: () => void }) => (
    <button onClick={props.onPress}>{props.label}</button>
  ),
  StatusDot: () => null,
  TypingDots: () => null,
  monoFontFamily: "monospace",
}));
vi.mock("../ui/symbol.js", () => ({ Symbol: () => null }));
// The shimmer's veil is drawn with react-native-svg, which these tests do not load.
vi.mock("../ui/shimmer.js", () => ({
  Shimmer: (props: { readonly active: boolean; readonly children?: ReactNode }) => (
    <span data-shimmer={props.active}>{props.children}</span>
  ),
}));
vi.mock("../ui/agent-orb.js", () => ({ AgentOrb: () => <i data-chat-orb /> }));
vi.mock("../ui/icon-glyph.js", () => ({
  IconGlyph: (props: { icon: string; color: string }) => (
    <svg data-icon={props.icon} color={props.color} />
  ),
}));
vi.mock("../markdown/markdown.js", () => ({
  Markdown: ({ text }: { readonly text: string }) => <p>{text}</p>,
  PlainProse: ({ text }: { readonly text: string }) => <p>{text}</p>,
}));
// What holding a bubble offers, item for item as `messageActions` titles them.
vi.mock("./message-hold.js", async () => {
  const { messageActions } =
    await vi.importActual<typeof import("./message-actions.js")>("./message-actions.js");
  return {
    MessageHold: (
      props: import("./message-actions.js").MessageActionOptions & { children: ReactNode },
    ) => (
      <>
        {props.children}
        <div aria-label="Message actions">
          {messageActions(props).map((action) => (
            <button
              key={action.id}
              onClick={() =>
                new Map<string, (() => void) | undefined>([
                  ["activity", props.onActivity],
                  ["edit", props.onEdit],
                  ["fork", props.onFork],
                  ["reply", props.onReply],
                ]).get(action.id)?.()
              }
            >
              {action.title}
            </button>
          ))}
        </div>
      </>
    ),
    MessageMore: () => null,
    // A tap opens a waiting bubble to edit; its held menu is the ellipsis's, drawn there.
    WaitingHold: (props: { children: ReactNode; onPress?: () => void }) => (
      <div aria-label="Waiting bubble" onClick={props.onPress} role="button">
        {props.children}
      </div>
    ),
  };
});
vi.mock("./task-line.js", async () => {
  const React = await vi.importActual<typeof import("react")>("react");
  const actual = await vi.importActual<typeof import("./task-line.js")>("./task-line.js");
  return {
    ...actual,
    AssignmentLines: () => null,
    TaskScopeContext: React.createContext(null),
  };
});
vi.mock("./composer-bar.js", () => ({
  ComposerBar: (props: {
    readonly accessory?: ReactNode;
    readonly action?: ReactNode;
    readonly field: ReactNode;
    readonly leading?: ReactNode;
    readonly shape: "capsule" | "rounded";
    readonly shelf?: ReactNode;
  }) => (
    <div aria-label="Composer" data-shape={props.shape}>
      {props.shelf}
      {props.leading}
      {props.field}
      {props.action}
      {props.accessory}
    </div>
  ),
  ComposerGlyph: () => null,
  composerLaneHeight: 36,
}));
type MenuOption = {
  readonly disabled?: boolean;
  readonly id: string;
  readonly label: string;
  readonly onPress: () => void;
};
vi.mock("./composer-menu.js", () => ({
  NativeMenu: (props: {
    readonly accessibilityLabel: string;
    readonly children?: ReactNode;
    readonly onPresent?: () => void;
    readonly onSettle?: () => void;
    readonly options: readonly (MenuOption | readonly MenuOption[])[];
    readonly title?: string;
    readonly triggerRef?: Ref<HTMLDivElement>;
  }) => (
    <div
      aria-label="Thread actions"
      data-menu-title={props.title}
      onTouchStart={props.onPresent}
      onKeyDown={(event) => {
        if (event.key === "Escape") props.onSettle?.();
      }}
    >
      <div aria-label={props.accessibilityLabel} ref={props.triggerRef}>
        {props.children}
      </div>
      {props.options.flat().map((option) => (
        <button disabled={option.disabled} key={option.id} onClick={option.onPress}>
          {option.label}
        </button>
      ))}
    </div>
  ),
}));
vi.mock("./composer-pills.js", () => ({ ComposerPills: () => null }));
vi.mock("../ui/composer-action.js", () => ({
  ComposerAction: (props: {
    readonly disabled: boolean;
    readonly kind: "send" | "stop" | "resume";
    readonly label: string;
    readonly longPress?: { readonly onPress: () => void };
    readonly onPress: () => void;
  }) => (
    <button
      aria-label={props.label}
      data-kind={props.kind}
      disabled={props.disabled}
      onClick={props.onPress}
      onContextMenu={props.longPress?.onPress}
    >
      {props.kind}
    </button>
  ),
}));
// The docked approval keeps its own explicit buttons; it is drawn by its title here.
vi.mock("./request-card.js", () => ({
  RequestCard: (props: {
    readonly disabledReason: string | null;
    readonly surface: { readonly request: { readonly presentation: { readonly title: string } } };
  }) => (
    <section aria-label="Docked request" data-reason={props.disabledReason ?? undefined}>
      {props.surface.request.presentation.title}
    </section>
  ),
}));

vi.mock("./answer-bar.js", () => ({
  AnswerBar: (props: {
    readonly surface: { readonly request: { readonly presentation: { readonly title: string } } };
  }) => <section aria-label="Answer bar">{props.surface.request.presentation.title}</section>,
}));
vi.mock("./question-card.js", () => ({
  QuestionRequestCard: (props: {
    readonly composer: string | null;
    readonly onAnswerHere?: () => void;
    readonly onBackToMessage?: () => void;
  }) => (
    <section aria-label="Question" data-composer={props.composer ?? undefined}>
      {props.onAnswerHere === undefined ? null : (
        <button aria-label="Type an answer" onClick={props.onAnswerHere} />
      )}
      {props.onBackToMessage === undefined ? null : (
        <button aria-label="Back to message" onClick={props.onBackToMessage} />
      )}
    </section>
  ),
}));

const { ThreadPane } = await import("./thread-pane.js");
const { useScopedThreadHeader, useThreadHeader } = await import("../screens/thread-header.js");
const { stackScreenOptions } = await import("../navigation-header.js");

/**
 * The conversation as a Thread screen draws it: the pane, and the native bar
 * the screen configures from what the pane reports — the task's title and its
 * menu, Retry, and Pages — drawn here from the options the bar would take.
 */
function WithNativeHeader(props: {
  readonly hostClient: HostClient;
  readonly onHeader: (header: ThreadHeaderState) => void;
  readonly pane: (onHeader: (header: ThreadHeaderState) => void) => ReactNode;
  readonly threadId: string;
}): ReactNode {
  const [options, setOptions] = useState<Record<string, unknown>>({});
  harness.setOptions = (next) => setOptions((current) => ({ ...current, ...next }));
  const { header, onHeader } = useScopedThreadHeader(props.hostClient, props.threadId);
  useThreadHeader({
    deploymentId,
    fallbackTitle: "Thread",
    header,
    hostClient: props.hostClient,
    threadId: props.threadId,
  });
  const title = options["headerTitle"];
  const right = options["headerRight"];
  return (
    <>
      <header>
        {typeof title === "function" ? (title as () => ReactNode)() : (title as ReactNode)}
        {typeof right === "function" ? (right as () => ReactNode)() : null}
      </header>
      {props.pane((next) => {
        props.onHeader(next);
        onHeader(next);
      })}
    </>
  );
}

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
const outboxClients = new Set<HostClient>();
const persistedOutboxes = new WeakMap<HostClient, Map<string, string>>();
afterEach(() => {
  composerEditorFake.composing = false;
  composerEditorFake.ahead = null;
  composerEditorFake.runningAhead = false;
  aiSharingTestPermission.allowed = true;
  for (const root of roots.splice(0)) act(() => root.unmount());
  for (const client of outboxClients) disposeMessageOutbox(client);
  outboxClients.clear();
  dictation.dispose();
  dictation = new DictationController({ port: null, createId: () => crypto.randomUUID() });
  document.body.replaceChildren();
  harness.drafts = null;
  harness.activeHost = null;
  harness.focused = true;
  harness.currentRoute = { name: "Thread" };
  harness.inView = true;
  harness.dismissModal = null;
  harness.handles.clear();
  harness.navigate.mockReset();
  harness.blur.mockReset();
  harness.dispatch.mockReset();
  harness.setParams.mockReset();
  harness.scrollToIndex.mockReset();
  harness.scrollToOffset.mockReset();
  harness.insets = { bottom: 0, left: 0, right: 0, top: 0 };
  harness.layouts.clear();
  harness.list = null;
  harness.cuts = 0;
  harness.savedStateRead = false;
  harness.newer = false;
  harness.setOptions = null;
});

const deploymentId = "dep_0192f4a1-1111-4000-8000-000000000001";
const mockBase = new MockHostClient({ automations: "absent", latencyMs: 0 }).getSnapshot();
// A voice conversation, which reads as messages rather than a task's trace.
const conversationId = ThreadIdSchema.parse("thr_00000000-0000-4000-8000-000000000001");
const base = {
  ...mockBase,
  threads: mockBase.threads.map((thread) =>
    thread.id === conversationId ? { ...thread, purpose: "voice" as const } : thread,
  ),
};
/** A page tab in the mock's list, as a message includes it. */
const includedPage = () =>
  BrowserPageContentPartSchema.parse({
    type: "browser-page",
    sessionId: "bsn_00000000-0000-4000-8000-0000000000aa",
    tabId: placeList(base).find(({ kind }) => kind === "page")!.key,
    title: "Research page",
    url: "https://example.com",
  });
const conversationTitle = base.threads.find(({ id }) => id === conversationId)!.title;
const viewer = base.user;
if (viewer === null) throw new Error("The mock Host has no signed-in reader.");
const userId = viewer.id;
const workId = ThreadIdSchema.parse("thr_00000000-0000-4000-8000-000000000004");
const otherWorkId = "thr_00000000-0000-4000-8000-000000000005";
const newDraftId = homeDraftId;
const at = "2026-10-09T10:00:00.000Z";
const human = {
  displayName: viewer.displayName,
  kind: "human" as const,
  principalId: `user:${userId}`,
  userId,
};

let sequence = 0;
function said(body: string, runId: string | null): MessageEntry {
  sequence += 1;
  return {
    author: human,
    body,
    createdAt: at,
    id: createId("message"),
    kind: "message",
    messageKind: "input",
    runId,
    sequence: String(sequence),
  };
}
function wrote(body: string, runId: string, threadId = conversationId): MessageEntry {
  sequence += 1;
  return {
    author: {
      displayName: "Opensteer",
      kind: "agent",
      runId: RunIdSchema.parse(runId),
      threadId: ThreadIdSchema.parse(threadId),
    },
    body,
    createdAt: at,
    id: createId("message"),
    kind: "message",
    messageKind: "assistant",
    published: true,
    runId,
    sequence: String(sequence),
  };
}
function ran(runId: string, change: Partial<RunEntry> = {}): RunEntry {
  return {
    createdAt: at,
    error: null,
    id: `run:${runId}`,
    kind: "run",
    replyMessageId: null,
    runId,
    status: "running",
    ...change,
  };
}
function thought(runId: string, text: string): ReasoningEntry {
  return {
    completedAt: at,
    createdAt: at,
    id: `reasoning:${runId}:${text.length}`,
    kind: "reasoning",
    runId,
    state: "done",
    text,
  };
}
function command(runId: string, line: string, running = false): ToolEntry {
  return withToolStep({
    arguments: { command: line },
    callId: `call-${line}`,
    completedAt: running ? null : at,
    createdAt: at,
    id: `tool:${runId}:${line}`,
    integration: null,
    isError: false,
    kind: "tool",
    output: running ? undefined : { text: "ok" },
    runId,
    state: running ? "running" : "done",
    streamText: "",
    tool: { name: "shell", namespace: "codex" },
  });
}

/** An approval the person already answered, where the transcript records it. */
function answered(runId: string | null, title = "Send the note to Maya?"): RequestReceiptEntry {
  const requestId = createId("request");
  return {
    createdAt: at,
    id: `request:${requestId}`,
    kind: "request",
    outcome: "Allowed once",
    requestId,
    requestKind: "harness.approval",
    runId,
    title,
  };
}
function approval(runId: string, title: string, id = createId("request")): Request {
  return {
    callId: `call-${title}`,
    cancellationReason: null,
    createdAt: at,
    id,
    kind: "harness.approval",
    mode: "live",
    originatingOccurrenceId: null,
    originatingRunId: runId,
    originatingThreadId: conversationId,
    payload: { kind: "harness.approval" },
    presentation: {
      kind: "choice",
      options: [
        { hint: "allow-once", id: "allow", label: "Allow once" },
        { hint: "reject-once", id: "reject", label: "Reject" },
      ],
      risk: "medium",
      title,
    },
    requestedBy: userId,
    requiredActor: "requester",
    resolvedAt: null,
    resolvedBy: null,
    response: null,
    status: "pending",
  } as Request;
}

/** The mock Host's Mac mini: online, able to show a picture, owned by this reader. */
const macMini = base.machines.find(({ name }) => name === "Mac mini");
if (macMini?.computerUse === null || macMini?.computerUse === undefined) {
  throw new Error("The mock Host has no Mac mini with computer use.");
}
function clickingInNotes(runId: string, running: boolean): ToolEntry {
  return withToolStep({
    arguments: { arguments: {}, toolRef: "igr_x.itl_y.z" },
    callId: `call-notes-${runId}`,
    completedAt: running ? null : at,
    createdAt: at,
    id: `tool:${runId}:notes`,
    integration: {
      account: "This computer",
      computerApp: {
        app: "Notes",
        bundleId: "com.apple.Notes",
        computer: "Mac mini",
        runnerId: macMini?.id ?? "",
      },
      effect: "write",
      integration: "Computer use",
      operation: { name: "act", title: "Act" },
    },
    isError: false,
    kind: "tool",
    output: running ? undefined : { text: "Clicked" },
    runId,
    state: running ? "running" : "done",
    streamText: "",
    tool: { name: "computer.click", namespace: "opensteer.integrations" },
  } as Omit<ToolEntry, "step">);
}
function notesSession(runId: string): ComputerUseSessionSummary {
  return {
    actionCount: 1,
    actingAppKeys: [],
    apps: [{ bundleId: "com.apple.Notes", displayName: "Notes", teamId: null }],
    openedAt: at,
    runId,
    sessionId: "cus_00000000-0000-4000-8000-0000000000aa",
    threadId: conversationId,
    threadTitle: "Chat",
  } as unknown as ComputerUseSessionSummary;
}
/** This reader's Macs, with the Mac mini as given; null leaves it out, as for a reader who does not own it. */
function macs(mini: Partial<MachineSummary> | null): readonly MachineSummary[] {
  return base.machines.flatMap((machine) =>
    machine.id !== macMini?.id ? [machine] : mini === null ? [] : [{ ...machine, ...mini }],
  );
}
function sessions(list: readonly ComputerUseSessionSummary[]): Partial<MachineSummary> {
  const report = macMini?.computerUse;
  if (!report) throw new Error("The Mac mini reports no computer use.");
  return { computerUse: { ...report, sessions: [...list] } };
}

/** One exchange answered, a second under way with work behind it. */
function chatAtWork() {
  const runA = createId("run");
  const runB = createId("run");
  const askA = said("What's on Thursday?", runA);
  const noteA = wrote("Looking at your calendar first.", runA);
  const replyA = wrote("Design review with Maya at 2:00.", runA);
  const askB = said("Can you draft a note to Maya?", runB);
  const preambleB = wrote("Drafting it now.", runB);
  const entries: TranscriptEntry[] = [
    askA,
    ran(runA, { replyMessageId: replyA.id, status: "completed" }),
    thought(runA, "Thursday has two meetings."),
    noteA,
    command(runA, "calendar thursday"),
    replyA,
    askB,
    ran(runB),
    preambleB,
    command(runB, "draft note", true),
  ];
  return { askA, askB, entries, noteA, preambleB, replyA, runA, runB };
}

function waitingInput(message: MessageEntry, threadId: string): ThreadInputQueue["items"][number] {
  return {
    canCancel: true,
    canEdit: true,
    canMove: true,
    canSteer: true,
    input: {
      assignmentId: null,
      cancelReason: null,
      causalChainId: createId("causalChain"),
      createdAt: at,
      deliveredAt: null,
      messageId: message.id as ThreadInputQueue["items"][number]["input"]["messageId"],
      policy: "queue",
      replyTarget: null,
      runId: null,
      state: "pending",
      threadId: threadId as ThreadInputQueue["threadId"],
      updatedAt: at,
    },
    lease: null,
    message: {
      author: human,
      content: [{ text: message.body, type: "text" }],
      createdAt: at,
      id: message.id,
      kind: "input",
      runId: null,
      sequence: message.sequence ?? "1",
      threadId,
    },
  } as ThreadInputQueue["items"][number];
}

function snapshotFor(input: {
  readonly entries: readonly TranscriptEntry[];
  /** The Host holds an earlier page of this transcript than the one loaded. */
  readonly earlier?: boolean;
  readonly machines?: readonly MachineSummary[];
  /** The Thread's environment has gone offline: nothing live can be confirmed. */
  readonly offline?: boolean;
  readonly paused?: boolean;
  readonly queue?: readonly ThreadInputQueue["items"][number][];
  readonly requests?: readonly Request[];
  readonly run: { readonly id: string; readonly status: "running" | "waiting" } | null;
  readonly work?: HostSnapshot["threads"][number]["work"];
  readonly threadId: string;
}): TranscriptFixtureSnapshot {
  const status = input.run === null ? "idle" : input.run.status;
  const environmentId = base.threads.find(({ id }) => id === input.threadId)?.environmentId;
  return {
    ...base,
    assignments: {},
    connection: "connected",
    environments: base.environments.map((environment) =>
      input.offline === true && environment.id === environmentId
        ? { ...environment, status: "disconnected" }
        : environment,
    ),
    machines: [...(input.machines ?? base.machines)],
    transcriptWindows: {
      ...base.transcriptWindows,
      [input.threadId]: {
        byteCount: 0,
        hasMore: input.earlier === true,
        itemCount: input.entries.length,
        nextBefore: input.earlier === true ? "earlier-page" : null,
        threadId: input.threadId,
        totalItems: input.entries.length,
      },
    },
    inputQueues:
      input.queue === undefined
        ? {}
        : {
            [input.threadId]: {
              items: [...input.queue],
              paused: input.paused ?? false,
              steerRunId: input.run?.id ?? null,
              threadId: input.threadId,
            } as ThreadInputQueue,
          },
    network: "online",
    requests: input.requests === undefined ? {} : { [input.threadId]: [...input.requests] },
    runQueue:
      input.run === null
        ? []
        : [
            {
              createdAt: at,
              id: input.run.id,
              runOrdinal: 1,
              status: input.run.status,
              threadId: input.threadId,
            },
          ],
    session: "authenticated",
    threadVisits: {},
    threads: base.threads.map((thread) =>
      thread.id === input.threadId
        ? {
            ...thread,
            inputQueuePaused: input.paused ?? false,
            status,
            work: input.work ?? idleTaskWork,
          }
        : thread,
    ),
    transcripts: { ...base.transcripts, [input.threadId]: [...input.entries] },
    waitingRequests: [],
  };
}

/** One targeted browser socket, as the Host answers a passive watch on it. */
class WatchSocket {
  binaryType: "arraybuffer" | "blob" = "blob";
  readyState = 0;
  readonly #listeners = new Map<string, Set<(event: never) => void>>();
  constructor(
    readonly sessionId: string,
    readonly surfaceId: string,
  ) {}
  addEventListener(type: string, listener: (event: never) => void): void {
    const listeners = this.#listeners.get(type) ?? new Set();
    listeners.add(listener);
    this.#listeners.set(type, listeners);
  }
  send(): void {}
  close(code = 1000, reason = ""): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.#emit("close", { code, reason });
  }
  /** Opens, admits the watch and answers its subscription. */
  admit(): void {
    this.readyState = 1;
    this.#emit("open", {});
    this.#receive(
      JSON.stringify({
        type: "browser.snapshot",
        sessionId: this.sessionId,
        state: "ready",
        access: "read-write",
        targetedStreamingVersion: 1,
        dialog: null,
        surfaces: [{ id: this.surfaceId, active: true, title: "Page", url: "about:blank" }],
      }),
    );
    this.#receive(
      JSON.stringify({ type: "browser.dialog.changed", surfaceId: this.surfaceId, dialog: null }),
    );
  }
  #receive(data: string): void {
    this.#emit("message", { data });
  }
  #emit(type: string, event: unknown): void {
    for (const listener of this.#listeners.get(type) ?? []) listener(event as never);
  }
}

/** A display socket that never opens: nothing in these panes draws a computer's screen. */
const idleDisplaySocket = () => ({
  binaryType: "arraybuffer",
  readyState: 0,
  addEventListener: () => undefined,
  close: () => undefined,
  send: () => undefined,
});

/** A Host whose snapshot the test moves, recording what the phone asks of it. */
type FixtureHostSnapshot = HostSnapshot & Partial<TranscriptFixtureSnapshot>;

function fakeHost(initial: FixtureHostSnapshot) {
  let snapshot = { ...initial, deploymentId } as TranscriptFixtureSnapshot;
  // What the Host answers the next "Load earlier" with: the transcript with that page merged in.
  let earlierPage: TranscriptFixtureSnapshot | null = null;
  const listeners = new Set<() => void>();
  const transcriptListeners = new Set<() => void>();
  const publishTranscript = () => {
    for (const listener of transcriptListeners) listener();
  };
  const runPlaces = new RunPlaceStore();
  const placeActivity = new PlaceActivityStore();
  // This device's view of each page tab, bound once it is activated here.
  const viewers = new Map<string, TabViewer>();
  const activateTab = vi.fn(async (tabId: string) => {
    const tab = snapshot.tabs.get(tabId as TabId);
    if (tab?.kind !== "page") throw new Error("Only a listed page binds a viewer here.");
    const viewer = {
      kind: "page",
      sessionId: createBrowserSessionId(),
      surfaceId: tabId,
    } as TabViewer;
    viewers.set(tabId, viewer);
    for (const listener of listeners) listener();
    return viewer;
  });
  const sockets: WatchSocket[] = [];
  let painted = 0;
  const watch = new BrowserWatchStore(
    (sessionId, surfaceId) => {
      const socket = new WatchSocket(sessionId, surfaceId);
      sockets.push(socket);
      return socket;
    },
    "watch",
    undefined,
    () => 60_000,
  );
  const watchRelease = vi.fn();
  const stopComputerSession = vi.fn(async (_input: { readonly sessionId: string }) => ({
    data: {},
    ok: true,
  }));
  const dispatch = vi.fn(async (command: { readonly type: string; readonly sessionId?: string }) =>
    command.type === "computer.session.stop"
      ? (await stopComputerSession({ sessionId: command.sessionId! }), { type: command.type })
      : // A new task the Host makes is this fixture's own one.
        { type: command.type, message: { id: createId("message"), threadId: workId } },
  );
  const stopRun = vi.fn(async (_threadId: string) => undefined);
  const stopTask = vi.fn(async (_threadId: string) => undefined);
  const resumeThreadInputQueue = vi.fn(async (_threadId: string) => undefined);
  const loadEarlierTranscript = vi.fn(
    async (
      _threadId: string,
      _options?: { readonly throughItemId?: string; readonly chat?: boolean },
    ) => {
      if (earlierPage !== null) {
        snapshot = { ...earlierPage, deploymentId };
        earlierPage = null;
        publishTranscript();
        for (const listener of listeners) listener();
      }
      return true;
    },
  );
  const loadDeferredWork = vi.fn(async (_threadId: string, _anchorId: string) => true);
  const showWholeTranscript = vi.fn((_threadId: string) => undefined);
  // The whole of a waiting message, read at the version the tray shows.
  const revisions = vi.fn(
    async (input: { threadId: string; messageId: string; expectedRevision?: number }) => {
      const held = snapshot.inputQueues[input.threadId]?.items.find(
        ({ message }) => message.id === input.messageId,
      );
      if (!held)
        return { ok: false, error: { code: "not_found", message: "Gone", retryable: false } };
      return {
        ok: true,
        data: {
          hasMore: false,
          revisions: [
            {
              revision: held.message.edit?.revision ?? 0,
              content: held.message.content,
              author: held.message.author,
              deviceLabel: null,
              createdAt: held.message.createdAt,
            },
          ],
        },
      };
    },
  );
  // The one waiting message open in place, as the client's editor holds it.
  const editor = {
    releaseLease: vi.fn(async () => undefined),
    cancel: vi.fn(async () => undefined),
    leaseId: "lease-here",
    revision: 0,
    save: vi.fn(async (_content: readonly object[]) => ({ editedAt: at, revision: 1 })),
    touch: vi.fn(),
  };
  const queueViews = new WeakMap<FixtureInputQueue, ReturnType<typeof mockInputQueue>>();
  const views = new Map<string, ReturnType<typeof buildTranscriptView>>();
  const noRows = [] as const;
  function buildTranscriptView(value: TranscriptFixtureSnapshot, id: string) {
    const queue = value.inputQueues[id];
    let inputQueue = queue ? queueViews.get(queue) : undefined;
    if (queue && !inputQueue) {
      const full = mockInputQueue(queue, String(value.revision), (id) => id === editor.leaseId);
      // The Host clips each waiting message's preview, as here past 80 characters.
      inputQueue = {
        ...full,
        items: full.items.map((item) =>
          item.message.preview.length > 80
            ? {
                ...item,
                message: {
                  ...item.message,
                  preview: item.message.preview.slice(0, 80),
                  truncated: true,
                },
              }
            : item,
        ),
      };
      queueViews.set(queue, inputQueue);
    }
    return {
      entries: value.transcripts[id] ?? noRows,
      requests: value.requests[id] ?? noRows,
      runQueue: value.runQueue.filter(({ threadId }) => threadId === id),
      inputQueue: inputQueue ?? null,
      synchronized: value.connection === "connected",
      hasMore: value.transcriptWindows[id]?.hasMore ?? false,
      moreRequests: false,
      cuts: harness.cuts,
      savedStateRead: harness.savedStateRead,
    };
  }
  function transcriptView(value: TranscriptFixtureSnapshot, id: string) {
    const existing = views.get(id);
    const next = buildTranscriptView(value, id);
    if (
      existing &&
      existing.runQueue.length === next.runQueue.length &&
      existing.runQueue.every((run, index) => run === next.runQueue[index])
    )
      next.runQueue = existing.runQueue;
    if (
      existing &&
      existing.entries === next.entries &&
      existing.requests === next.requests &&
      existing.inputQueue === next.inputQueue &&
      existing.synchronized === next.synchronized &&
      existing.hasMore === next.hasMore &&
      existing.cuts === next.cuts &&
      existing.savedStateRead === next.savedStateRead &&
      existing.runQueue === next.runQueue
    )
      return existing;
    views.set(id, next);
    return next;
  }
  const client = {
    activateThread: vi.fn(),
    observeThread: () => () => {},
    getThreadItemText: () => undefined,
    watchPersonalResource: () => () => {},
    getThreadTranscript: (id: string) => {
      return {
        subscribe: (listener: () => void) => {
          transcriptListeners.add(listener);
          return () => transcriptListeners.delete(listener);
        },
        getSnapshot: () => transcriptView(snapshot, id),
      };
    },
    // What a mounted tab preview reads: the Host's latest place and a passive picture.
    browserWatchFrames: {
      invalidationKey: watch.invalidationKey,
      subscribe: (sessionId: string, listener: () => void, surfaceId: string) =>
        watch.subscribe(sessionId, surfaceId, listener),
    },
    // No page is open interactively here.
    browserFrames: { subscribe: () => () => undefined },
    connectComputerDisplay: idleDisplaySocket,
    runPlace: runPlaces.get,
    subscribeRunPlace: runPlaces.subscribe,
    placeActivity: placeActivity.get,
    subscribePlaceActivity: placeActivity.subscribe,
    tabViewer: (tabId: string) => viewers.get(tabId) ?? null,
    activateTab,
    browserWatchState: watch.get,
    cancelThreadInput: vi.fn(async () => undefined),
    // The lease read returns the full waiting message, as the Host holds it now.
    editWaitingMessage: vi.fn(async (threadId: string, messageId: string) => {
      const held = snapshot.inputQueues[threadId]?.items.find(
        ({ message }) => message.id === messageId,
      );
      if (!held) throw new Error("That message is not waiting.");
      return {
        ...editor,
        content: held.message.content,
        revision: held.message.edit?.revision ?? 0,
        // A later version's full body, read under the same lease.
        read: vi.fn(async (revision: number) => {
          const now = snapshot.inputQueues[threadId]?.items.find(
            ({ message }) => message.id === messageId,
          );
          if (!now || (now.message.edit?.revision ?? 0) !== revision)
            throw new Error("That version is not the one waiting.");
          return now.message.content;
        }),
      };
    }),
    latestPlaceOfThread: () => null,
    ownsEditLease: (leaseId: string) => leaseId === editor.leaseId,
    releaseWaitingMessage: vi.fn(async (_threadId: string, _messageId: string) => undefined),
    retainBrowserWatch: vi.fn((sessionId: string, surfaceId: string) => {
      const release = watch.retain(sessionId, surfaceId);
      return () => {
        watchRelease();
        release();
      };
    }),
    subscribeBrowserWatch: watch.subscribe,
    subscribeLatestPlace: () => () => undefined,
    dispatch,
    getSnapshot: () => snapshot,
    searchFiles: async () => ({ status: "ok", entries: [] }),
    load: vi.fn(async () => undefined),
    loadEarlierTranscript,
    loadDeferredWork,
    showWholeTranscript,
    readAttachment: vi.fn(async () => new Blob()),
    discardAttachment: vi.fn(async () => undefined),
    visitThread: vi.fn(async () => undefined),
    moveThreadInput: vi.fn(async () => undefined),
    refresh: vi.fn(async () => undefined),
    resumeThreadInputQueue,
    rpc: {
      "computer.apps.installed": async () => ({ ok: true, data: { apps: [] } }),
      "thread.message.revisions.list": revisions,
    },
    steerThreadInput: vi.fn(async () => undefined),
    stopRun,
    stopTask,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  // The page's pictures, as the mock media link draws them: the media surface of the mock app.
  const pictures = new Map<string, MobileMockPicture>();
  const pictureListeners = new Set<() => void>();
  registerMobileMockMedia(client, {
    read: (target) => (target.kind === "browser" ? (pictures.get(target.surfaceId) ?? null) : null),
    subscribe: (_target, listener) => {
      pictureListeners.add(listener);
      return () => pictureListeners.delete(listener);
    },
  });
  return {
    client: Object.assign(client, {
      connection: testHostConnection(client as unknown as HostClient),
    }) as unknown as HostClient,
    dispatch,
    editWaitingMessage: client.editWaitingMessage,
    editor,
    revisions,
    releaseWaitingMessage: client.releaseWaitingMessage,
    runPlaces,
    placeActivity,
    watchRelease,
    /** The Host binds this device's view of a page tab to another browser session. */
    rebind(tabId: string, sessionId: string) {
      act(() => {
        viewers.set(tabId, { kind: "page", sessionId, surfaceId: tabId } as TabViewer);
        snapshot = { ...snapshot };
        for (const listener of listeners) listener();
      });
    },
    /** The Watch is admitted and the media link draws one picture of an 800 by 600 page. */
    paint() {
      const socket = sockets.at(-1)!;
      act(() => {
        if (socket.readyState === 0) socket.admit();
        painted += 1;
        pictures.set(socket.surfaceId, {
          image: Uint8Array.from([0xff, 0xd8, 0xff, 0xd9]),
          geometry: {
            geometryRevision: 1,
            rasterWidth: 800,
            rasterHeight: 600,
            surfaceId: BrowserSurfaceIdSchema.parse(socket.surfaceId),
            viewportWidth: 800,
            viewportHeight: 600,
          },
        });
        for (const listener of pictureListeners) listener();
      });
    },
    /** How many pictures the media link has drawn. */
    get painted() {
      return painted;
    },
    /** The network drops the watch: the client keeps its picture and waits to try again. */
    drop() {
      act(() => sockets.at(-1)!.close(1006));
    },
    /** The transcript the Host has once the phone loads its earlier page. */
    holdEarlier(next: TranscriptFixtureSnapshot) {
      earlierPage = next;
    },
    loadEarlierTranscript,
    loadDeferredWork,
    showWholeTranscript,
    publishTranscript,
    move(next: FixtureHostSnapshot) {
      snapshot = { ...next, deploymentId } as TranscriptFixtureSnapshot;
      act(() => {
        publishTranscript();
        for (const listener of listeners) listener();
      });
    },
    resumeThreadInputQueue,
    stopComputerSession,
    stopRun,
    stopTask,
  };
}

async function settle(): Promise<void> {
  for (let index = 0; index < 12; index += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

function connectFixtureOutbox(client: HostClient, drafts: ThreadDraftStore): void {
  if (!outboxClients.has(client)) {
    const records = persistedOutboxes.get(client) ?? new Map<string, string>();
    persistedOutboxes.set(client, records);
    initializeMessageOutbox(client, {
      storage: createMessageOutboxStorage({
        read: async (key) => records.get(key) ?? null,
        write: async (key, value) => {
          records.set(key, value);
        },
        remove: async (key) => {
          records.delete(key);
        },
      }),
      drafts: { restore: (scope, entry) => drafts.restoreMessage(scope, entry) },
      legacy: drafts.legacyMessages,
    });
    outboxClients.add(client);
  }
}

async function mount(
  host: { readonly client: HostClient },
  threadId: string,
  options: {
    readonly files?: MemoryPrivateFilesystem;
    readonly drafts?: ThreadDraftStore;
    readonly tabDock?: boolean;
    readonly messageId?: string;
    readonly requestId?: string;
    /** Draws the screen's native bar over the pane, as the Thread screen does. */
    readonly header?: boolean;
    readonly withPage?: import("./thread-pane.js").PageCompanion;
    /** A page Ask put on this reader's draft for the Thread. */
    readonly draftPage?: import("@opensteer/core").BrowserPageContentPart;
    /** Where the screen holding the pane takes the reader once its task is gone. */
    readonly onGone?: () => void;
    readonly onOpenThread?: (id: string) => void;
  } = {},
) {
  const drafts =
    options.drafts ??
    createThreadDraftStore({
      filePath: "/private/drafts-v3.json",
      now: () => new Date(at),
      privateFiles: options.files ?? new MemoryPrivateFilesystem(),
    });
  await drafts.load();
  if (options.draftPage !== undefined)
    await drafts.writeDraftPlaces(deploymentId, userId, threadId, [options.draftPage]);
  harness.drafts = drafts;
  if (!hostMessageOutbox(host.client)) connectFixtureOutbox(host.client, drafts);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  const headers: ThreadHeaderState[] = [];
  const pane = (onHeader: (header: ThreadHeaderState) => void) => (
    <ThreadPane
      deploymentId={options.drafts ? host.client.getSnapshot().deploymentId! : deploymentId}
      hostClient={host.client}
      messageId={options.messageId ?? null}
      onAnchorReleased={() => undefined}
      onGone={options.onGone ?? (() => undefined)}
      onHeader={onHeader}
      onOpenThread={options.onOpenThread ?? (() => undefined)}
      withPage={options.withPage}
      tabDock={options.tabDock === true}
      requestId={options.requestId ?? null}
      threadId={threadId}
    />
  );
  const tree = () =>
    options.header === true ? (
      <WithNativeHeader
        hostClient={host.client}
        onHeader={(header) => headers.push(header)}
        pane={pane}
        threadId={threadId}
      />
    ) : (
      pane((header) => headers.push(header))
    );
  await act(async () => root.render(tree()));
  await settle();
  /** Draws the same screen again, as a change around it would. */
  const rerender = () => act(async () => root.render(tree()));
  return { container, drafts, headers, rerender, root, pane };
}

function text(container: HTMLElement): string {
  return container.textContent ?? "";
}

function occurrences(container: HTMLElement, words: string): number {
  return text(container).split(words).length - 1;
}

/** The FlatList's rows, by their keys, and each row's air above it. */
function rows(container: HTMLElement): { readonly key: string; readonly top: string }[] {
  return [...container.querySelectorAll<HTMLElement>("[data-row]")].map((row) => ({
    key: row.dataset["row"] ?? "",
    top: (row.firstElementChild as HTMLElement | null)?.dataset["marginTop"] ?? "",
  }));
}

/** A control by its accessibility label, or else by its words. */
function button(container: HTMLElement, name: string): HTMLButtonElement {
  const buttons = [...container.querySelectorAll("button")];
  const found =
    buttons.find((candidate) => candidate.getAttribute("aria-label") === name) ??
    buttons.find((candidate) => candidate.textContent?.trim() === name);
  if (!found) throw new Error(`No control named ${name}`);
  return found;
}

function hasButton(container: HTMLElement, name: string): boolean {
  return [...container.querySelectorAll("button")].some(
    (candidate) =>
      candidate.getAttribute("aria-label") === name || candidate.textContent?.trim() === name,
  );
}

async function press(container: HTMLElement, name: string): Promise<void> {
  const target = button(container, name);
  await act(async () => target.click());
  await settle();
}

/** A tap in the field, which opens the bar. */
async function focus(container: HTMLElement): Promise<void> {
  const field = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]');
  if (field === null) throw new Error("No message field");
  await act(async () => field.focus());
  await settle();
}

async function type(container: HTMLElement, label: string, words: string): Promise<void> {
  const field = container.querySelector<HTMLTextAreaElement>(`textarea[aria-label="${label}"]`);
  if (field === null) throw new Error(`No field named ${label}`);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
      field,
      words,
    );
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await settle();
}

/** The field a waiting message opens into, or null while none is open. */
function editField(container: HTMLElement): HTMLTextAreaElement | null {
  return container.querySelector<HTMLTextAreaElement>(
    'textarea[aria-label="Edit message"], textarea[aria-label="Edit Maya’s ask"]',
  );
}

/** A tap on the waiting bubble holding these words. */
async function tapWaiting(container: HTMLElement, words: string): Promise<void> {
  const bubble = [...container.querySelectorAll<HTMLElement>('[aria-label="Waiting bubble"]')].find(
    (node) => node.textContent?.includes(words),
  );
  if (bubble === undefined) throw new Error(`No waiting bubble saying ${words}`);
  await act(async () => bubble.click());
  await settle();
}

/** The waiting item as the Host reports it once another device saved `words` as `revision`. */
function savedElsewhere(
  item: ThreadInputQueue["items"][number],
  words: string,
  revision: number,
): ThreadInputQueue["items"][number] {
  return {
    ...item,
    message: {
      ...item.message,
      content: [{ text: words, type: "text" }],
      edit: { editedAt: at, revision },
    },
  } as ThreadInputQueue["items"][number];
}

/** `snapshot` with `item` as the task's only waiting input. */
function withWaiting(
  snapshot: TranscriptFixtureSnapshot,
  item: ThreadInputQueue["items"][number],
): TranscriptFixtureSnapshot {
  return {
    ...snapshot,
    inputQueues: { [workId]: { ...snapshot.inputQueues[workId]!, items: [item] } },
  };
}

function sent(dispatch: ReturnType<typeof fakeHost>["dispatch"]): readonly string[] {
  return dispatch.mock.calls.map(([command]) => command.type);
}

const queueControls = ["Queued", "Paused", "Resume", "Steer", "Up next", "Edit", "Remove"] as const;

it("holds the transcript list across cut bookkeeping and unrelated draft edits", async () => {
  const snapshot = snapshotFor({ entries: [], run: null, threadId: workId });
  const host = fakeHost(snapshot);
  const { drafts } = await mount(host, workId);
  const before = harness.list;
  expect(before).not.toBeNull();
  harness.cuts++;
  act(host.publishTranscript);
  expect(harness.list === before).toBe(true);
  await act(async () => {
    const written = drafts.writeDraft(deploymentId, userId, otherWorkId, "Draft in another task");
    await drafts.flush();
    await written;
  });
  expect(harness.list === before).toBe(true);
  host.move(
    snapshotFor({
      entries: [wrote("A new reply", createId("run"), workId)],
      run: null,
      threadId: workId,
    }),
  );
  expect(harness.list === before).toBe(false);
});

describe("a conversation with a page", () => {
  const page = includedPage;
  // The page the composer includes, above its words.
  const pageChip = (container: HTMLElement) =>
    container.querySelector(
      // The shelf's piece, named by its title and where it is.
      '[aria-label^="Research page, "]',
    );

  // Failure: the person is left on a page for a tab the Host never made.
  it("opens a plugin page's one tab, then shows it, and stays honest when its answer is lost", async () => {
    const pluginId = "app_11111111-1111-4111-8111-111111111111";
    const host = fakeHost(
      snapshotFor({
        entries: [
          {
            pluginId,
            createdAt: at,
            id: "plugin:event",
            kind: "plugin",
            runId: createId("run"),
            title: "Budget",
            version: 1,
          },
        ],
        run: null,
        threadId: workId,
      }),
    );
    const refused = Promise.withResolvers<{ tabId: string }>();
    const opened = Promise.withResolvers<{ tabId: string }>();
    const openTab = vi
      .fn()
      .mockReturnValueOnce(refused.promise)
      .mockReturnValueOnce(opened.promise);
    Object.assign(host.client, { openTab, viewPluginPage: () => new Promise(() => undefined) });
    const { container } = await mount(host, workId);
    await press(container, "Open Budget");
    expect(openTab).toHaveBeenLastCalledWith({ kind: "plugin", pluginId });
    await act(async () => refused.reject(new Error("This Host cannot open app tabs.")));
    expect(harness.dispatch).not.toHaveBeenCalledWith(
      expect.objectContaining({ name: "WorkspaceBrowser" }),
    );
    expect(text(container)).toContain("Couldn't confirm this app opened.");
    await press(container, "Open Budget");
    await act(async () => opened.resolve({ tabId: "tab_budget" }));
    expect(harness.dispatch).toHaveBeenLastCalledWith(
      expect.objectContaining({
        name: "WorkspaceBrowser",
        params: expect.objectContaining({ tabId: "tab_budget", threadId: workId }),
        type: "PUSH",
      }),
    );
  });

  it("explains the gap for a missing task after Resume", async () => {
    const task = snapshotFor({ entries: [], run: null, threadId: workId });
    const host = fakeHost({
      ...task,
      mainComputer: mockMainComputerStatus("restored"),
      threads: [],
      threadLookups: { [workId]: "missing" },
    });
    const { container } = await mount(host, workId);
    expect(text(container)).toContain("between the backup and the restore");
    expect(text(container)).not.toContain("deleted");
  });

  it.each([
    ["restored", "missing", true],
    ["restored", "offline", false],
    ["ok", "missing", false],
  ] as const)(
    "explains a missing message only after restore (%s, %s)",
    async (scene, reason, gap) => {
      const task = snapshotFor({ entries: [], run: null, threadId: workId });
      const host = fakeHost({ ...task, mainComputer: mockMainComputerStatus(scene) });
      host.loadEarlierTranscript.mockRejectedValueOnce(
        reason === "missing"
          ? new HostClientRequestError({ code: "not_found", message: "Unavailable", status: 404 })
          : new Error("offline"),
      );
      const { container } = await mount(host, workId, { messageId: createId("message") });
      expect(text(container).includes("between the backup and the restore")).toBe(gap);
      expect(text(container).includes("Try again")).toBe(!gap);
    },
  );

  it("says in an open task that Opensteer switches only while agents rest", async () => {
    const task = snapshotFor({ entries: [], run: null, threadId: workId });
    const host = fakeHost({ ...task, mainComputer: mockMainComputerStatus("moving-copying") });
    const { container } = await mount(host, workId);
    const line = "Switching to Alex's MacBook Pro.";
    expect(text(container)).not.toContain(line);
    host.move({ ...task, mainComputer: mockMainComputerStatus("moving-packing") });
    expect(text(container)).toContain(line);
    host.move({ ...task, mainComputer: mockMainComputerStatus("ok") });
    expect(text(container)).not.toContain(line);
  });

  it("answers a question, live or durable, in the bar, and leaves a draft its bar until asked", async () => {
    const runId = createId("run");
    const question = (mode: "durable" | "live"): Request =>
      ({
        ...approval(runId, "Which branch?"),
        kind: mode === "live" ? "harness.input" : "person.question",
        mode,
        originatingThreadId: workId,
        payload: { kind: mode === "live" ? "harness.input" : "person.question" },
        presentation: {
          fields: [
            { custom: false, id: "q", multiSelect: false, prompt: "Which branch?", secret: false },
          ],
          kind: "form",
          title: "Which branch?",
        },
      }) as Request;
    const snapshot = (requests: readonly Request[]) =>
      snapshotFor({
        entries: [],
        requests: [...requests],
        run: { id: runId, status: "waiting" },
        threadId: workId,
      });
    const bar = (container: HTMLElement) => container.querySelector('[aria-label="Answer bar"]');
    const card = (container: HTMLElement) =>
      container.querySelector<HTMLElement>('[aria-label="Question"]');
    for (const mode of ["live", "durable"] as const) {
      const { container } = await mount(fakeHost(snapshot([question(mode)])), workId);
      expect(bar(container)?.textContent).toBe("Which branch?");
      expect(card(container)?.dataset["composer"]).toBe("answer");
      expect(container.querySelector('textarea[aria-label="Message"]')).toBeNull();
      expect(container.querySelector('[aria-label="Docked request"]')).toBeNull();
    }

    // A message being written keeps the bar; the question docks beside it.
    const host = fakeHost(snapshot([]));
    const { container } = await mount(host, workId);
    await type(container, "Message", "Half a thought");
    await act(async () => host.move(snapshot([question("durable")])));
    await settle();
    expect(card(container)?.dataset["composer"]).toBe("message");
    expect(bar(container)).toBeNull();
    await press(container, "Type an answer");
    expect(bar(container)).not.toBeNull();
    expect(card(container)?.dataset["composer"]).toBe("answer");
    await press(container, "Back to message");
    expect(bar(container)).toBeNull();
    expect(
      container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')?.value,
    ).toBe("Half a thought");
    expect(host.dispatch).not.toHaveBeenCalled();
  });

  it("shows all of itself beside the page, with its approval, and includes the page", async () => {
    const runId = createId("run");
    const included = page();
    const request = { ...approval(runId, "Review this approval"), originatingThreadId: workId };
    const source = snapshotFor({
      entries: [said("An earlier message", null), wrote("Latest answer", runId, workId)],
      requests: [request],
      run: { id: runId, status: "waiting" },
      threadId: workId,
    });
    const host = fakeHost(source);
    const { container } = await mount(host, workId, {
      withPage: { page: included, showTab: null },
    });
    // Beside a page it is the real conversation, not a summary of it.
    expect(text(container)).toContain("An earlier message");
    expect(text(container)).toContain("Latest answer");
    expect(container.querySelector('[aria-label="Docked request"]')?.textContent).toBe(
      "Review this approval",
    );
    // Picked up by itself, the page says so from the start, quietly: this tab, on its site.
    expect(pageChip(container)?.getAttribute("aria-label")).toBe(
      "Research page, This tab · example.com",
    );
    expect(pageChip(container)?.textContent).toContain("Research page");
    await type(container, "Message", "Explain this");
    // The field holds a reference React has not heard about yet; Send reads it first.
    const words = `Explain this [Fix login](opensteer:${otherWorkId})`;
    composerEditorFake.ahead = words;
    await press(container, "Send message");
    expect(host.dispatch.mock.calls.map(([command]) => command)).toContainEqual(
      expect.objectContaining({
        type: "thread.sendMessage",
        content: expect.arrayContaining([included, { text: words, type: "text" }]),
      }),
    );
  });

  it("keeps words typed while a sent message is still being saved", async () => {
    // The phone's disk holds the message's save until the test lets it finish.
    let save: Promise<void> | null = null;
    let saved!: () => void;
    const files = new (class extends MemoryPrivateFilesystem {
      override async writeFileAtomic(path: string, content: Uint8Array | string) {
        const held = save;
        save = null;
        if (held !== null) await held;
        return super.writeFileAtomic(path, content);
      }
    })();
    const host = fakeHost(snapshotFor({ entries: [], run: null, threadId: workId }));
    const { container } = await mount(host, workId, { files });
    await type(container, "Message", "Hang the mirror first");
    save = new Promise<void>((resolve) => (saved = resolve));
    await press(container, "Send message");
    await type(container, "Message", "Hang the mirror first, then the art");
    await act(async () => saved());
    await settle();
    expect(host.dispatch.mock.calls.map(([command]) => command)).toContainEqual(
      expect.objectContaining({
        type: "thread.sendMessage",
        content: [{ text: "Hang the mirror first", type: "text" }],
      }),
    );
    expect(
      container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')?.value,
    ).toBe("Hang the mirror first, then the art");
  });

  it("never sends a shortened copy of an oversized paste", async () => {
    const host = fakeHost(snapshotFor({ entries: [], run: null, threadId: workId }));
    const { container, drafts } = await mount(host, workId);
    const paste = "x".repeat(messageTextPartMaxLength) + " Keep this last sentence.";
    await type(container, "Message", paste);
    await press(container, "Send message");
    expect(sent(host.dispatch)).not.toContain("thread.sendMessage");
    expect(text(container)).toContain("This message is too long");
    expect(drafts.readDraft(deploymentId, userId, workId)?.text === paste).toBe(true);
    await type(container, "Message", "Shorter");
    await press(container, "Send message");
    expect(sent(host.dispatch)).toEqual(["thread.sendMessage"]);
  });

  it("limits the warning for an oversized paste to its own task and lets another send", async () => {
    const host = fakeHost(snapshotFor({ entries: [], run: null, threadId: workId }));
    const drafts = createThreadDraftStore({
      filePath: "/private/words.json",
      now: () => new Date(at),
      privateFiles: new MemoryPrivateFilesystem(),
      saveRetryDelaysMs: [],
    });
    await drafts.load();
    const paste = "字".repeat(3_500_000);
    const chat = fakeHost(snapshotFor({ entries: [], run: null, threadId: conversationId }));
    const first = await mount(chat, conversationId, { drafts });
    await type(first.container, "Message", paste);
    expect(text(first.container)).toContain("attach the text as a file");
    const { container } = await mount(host, workId, { drafts });
    expect(text(container)).not.toContain("attach the text as a file");
    await type(container, "Message", "Ready");
    await press(container, "Send message");
    expect(sent(host.dispatch)).toEqual(["thread.sendMessage"]);
    expect(drafts.readDraft(deploymentId, userId, conversationId)?.text === paste).toBe(true);
  });

  it("keeps a task's composing text until Send is tapped after composition ends", async () => {
    const host = fakeHost(snapshotFor({ entries: [], run: null, threadId: workId }));
    const { container } = await mount(host, workId);
    await type(container, "Message", "未確定");
    composerEditorFake.composing = true;
    composerEditorFake.ahead = "未確定の入力";
    await press(container, "Send message");
    expect(sent(host.dispatch)).not.toContain("thread.sendMessage");
    expect(
      container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')?.value,
    ).toBe("未確定の入力");
    composerEditorFake.composing = false;
    await press(container, "Send message");
    expect(host.dispatch.mock.calls.map(([command]) => command)).toContainEqual(
      expect.objectContaining({
        type: "thread.sendMessage",
        content: expect.arrayContaining([{ text: "未確定の入力", type: "text" }]),
      }),
    );
  });

  it("kept out of view beside a page, claims nothing, marks nothing read, and keeps its draft and choices", async () => {
    const included = page();
    const host = fakeHost({
      ...snapshotFor({
        entries: [wrote("First reply", createId("run"), workId)],
        run: null,
        threadId: workId,
      }),
      threadVisits: {},
    });
    const activate = vi.mocked(host.client.activateThread);
    const markRead = vi.mocked(host.client.visitThread);
    const { container, root, pane } = await mount(host, workId, {
      withPage: { page: included, showTab: null },
    });
    expect(activate).toHaveBeenCalledWith(workId);
    await vi.waitFor(() => expect(markRead).toHaveBeenCalled());
    await type(container, "Message", "Half a thought");
    await press(container, "Remove Research page");

    // The window narrows: the pane stays mounted, out of view.
    activate.mockClear();
    markRead.mockClear();
    harness.inView = false;
    await act(async () => root.render(pane(() => undefined)));
    expect(harness.blur).toHaveBeenCalled();
    host.move({
      ...snapshotFor({
        entries: [
          wrote("First reply", createId("run"), workId),
          wrote("Arrived out of view", createId("run"), workId),
        ],
        run: null,
        threadId: workId,
      }),
      threadVisits: {},
    });
    await settle();
    expect(activate).not.toHaveBeenCalled();
    expect(markRead).not.toHaveBeenCalled();

    // Room for two again: it claims its Thread and reads what it now shows.
    harness.inView = true;
    await act(async () => root.render(pane(() => undefined)));
    await settle();
    expect(activate).toHaveBeenCalledWith(workId);
    await vi.waitFor(() => expect(markRead).toHaveBeenCalled());
    expect(text(container)).toContain("Arrived out of view");
    expect(text(container)).not.toContain("Research page");
    expect(
      container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')?.value,
    ).toBe("Half a thought");
  });

  it("leaving Ask without sending sends nothing, and an ended page remains the reference sent", async () => {
    const included = page();
    const files = new MemoryPrivateFilesystem();
    const host = fakeHost(snapshotFor({ entries: [], run: null, threadId: workId }));
    const first = await mount(host, workId, { draftPage: included, files });
    await type(first.container, "Message", "Explain this");
    await act(async () => first.drafts.flush());
    await act(async () => first.root.render(<div />));
    expect(host.dispatch).not.toHaveBeenCalled();
    // Coming back, after a restart even, the words and the page are both still there.
    const second = await mount(host, workId, { files });
    expect(text(second.container)).toContain("Research page");
    expect(
      second.container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')?.value,
    ).toBe("Explain this");
    host.move({ ...(host.client.getSnapshot() as TranscriptFixtureSnapshot), browserSessions: [] });
    await type(second.container, "Message", "Explain the page I saw");
    await press(second.container, "Send message");
    expect(host.dispatch.mock.calls.map(([command]) => command)).toContainEqual(
      expect.objectContaining({
        type: "thread.sendMessage",
        content: expect.arrayContaining([included]),
      }),
    );
  });

  it("queues an offline Ask and keeps the included page", async () => {
    const included = page();
    const host = fakeHost({
      ...snapshotFor({ entries: [], run: null, threadId: workId }),
      network: "offline",
    });
    const { container } = await mount(host, workId, { draftPage: included });
    await type(container, "Message", "Keep this question");
    expect(text(container)).toContain("Research page");
    expect(
      container.querySelector<HTMLButtonElement>('[aria-label="Send message"]')?.disabled,
    ).toBe(false);
    await press(container, "Send message");
    expect(host.dispatch).not.toHaveBeenCalled();
    expect(
      hostMessageOutbox(host.client)?.getSnapshot().messages[0]?.command.content,
    ).toContainEqual(included);
    // The message stands in the transcript and says it waits; the bar says nothing.
    await settle();
    expect(text(container)).toContain("Waiting to send");
    expect(text(container)).not.toContain("offline");
  });

  it("lets a refused message of files alone be deleted, which frees the message behind it", async () => {
    const host = fakeHost({
      ...snapshotFor({ entries: [], run: null, threadId: workId }),
      network: "offline",
    });
    const { container } = await mount(host, workId);
    const outbox = hostMessageOutbox(host.client)!;
    const file = {
      artifactId: createId("attachment"),
      mediaType: "image/jpeg",
      name: "photo.jpg",
      sizeBytes: 10,
      type: "artifact" as const,
    };
    const command = (idempotencyKey: string, content: readonly object[]) =>
      ({
        content,
        delivery: "queue",
        idempotencyKey,
        threadId: workId,
        type: "thread.sendMessage",
      }) as never;
    await act(async () => {
      await outbox.enqueue(command("files-only", [file]));
      await outbox.enqueue(command("behind", [{ text: "After the photo", type: "text" }]));
    });
    host.dispatch.mockImplementationOnce(async () => {
      throw new HostClientRequestError({ code: "forbidden", message: "No", status: 403 });
    });
    host.move({ ...host.client.getSnapshot(), network: "online" });
    await settle();
    expect(text(container)).toContain("Not sent.");
    expect(sent(host.dispatch)).toHaveLength(1);
    await press(container, "Delete");
    expect(host.dispatch.mock.calls.at(-1)?.[0]).toMatchObject({ idempotencyKey: "behind" });
    expect(outbox.getSnapshot().messages).toEqual([]);
  });

  it("Edit puts a refused message back whole, above the draft already there", async () => {
    const host = fakeHost(snapshotFor({ entries: [], run: null, threadId: workId }));
    const { container, drafts } = await mount(host, workId);
    const outbox = hostMessageOutbox(host.client)!;
    const quotedMessageId = createId("message");
    const file = {
      artifactId: createId("attachment"),
      mediaType: "application/pdf",
      name: "agenda.pdf",
      sizeBytes: 2048,
      type: "artifact" as const,
    };
    host.dispatch.mockImplementationOnce(async () => {
      throw new HostClientRequestError({ code: "forbidden", message: "No", status: 403 });
    });
    await act(async () => {
      await outbox.enqueue(
        {
          content: [{ text: "Refused words", type: "text" }, file],
          delivery: "queue",
          idempotencyKey: "refused",
          quotedMessageId,
          threadId: workId,
          type: "thread.sendMessage",
        },
        { localAttachmentUris: ["file:///private/agenda.pdf"] },
      );
    });
    await settle();
    expect(text(container)).toContain("Not sent.");
    await type(container, "Message", "Newer draft");
    await press(container, "Edit");
    expect(outbox.getSnapshot().messages).toEqual([]);
    const draft = drafts.readDraft(deploymentId, userId, workId);
    expect(draft).toMatchObject({
      attachments: [{ attachmentId: file.artifactId, localUri: "file:///private/agenda.pdf" }],
      quote: { messageId: quotedMessageId },
      text: "Refused words\n\nNewer draft",
    });
    expect(
      container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')?.value,
    ).toBe("Refused words\n\nNewer draft");
  });

  it("includes a page Ask handed to its own screen until the person removes it, for good", async () => {
    const included = page();
    const files = new MemoryPrivateFilesystem();
    const host = fakeHost(snapshotFor({ entries: [], run: null, threadId: workId }));
    const first = await mount(host, workId, { draftPage: included, files });
    await focus(first.container);
    expect(pageChip(first.container)).not.toBeNull();
    await press(first.container, "Remove Research page");
    expect(pageChip(first.container)).toBeNull();
    await act(async () => first.root.render(<div />));
    const { container } = await mount(host, workId, { files });
    await type(container, "Message", "Nothing attached");
    expect(pageChip(container)).toBeNull();
    await press(container, "Send message");
    expect(host.dispatch.mock.calls.map(([command]) => command)).toContainEqual(
      expect.objectContaining({
        type: "thread.sendMessage",
        content: expect.not.arrayContaining([included]),
      }),
    );
  });
});

it("resumes a stopped reply on the picked AI in the access mode picked with it", async () => {
  const runId = createId("run");
  const thread = base.threads.find(({ id }) => id === workId)!;
  const other = base.harnesses.find(
    ({ environmentId, id }) =>
      environmentId === thread.environmentId && id !== thread.harnessInstanceId,
  )!;
  const modelSelection = ModelSelectionSchema.parse({
    modelId: "claude-sonnet-5",
    options: {},
    providerId: "anthropic",
  });
  const host = fakeHost(
    snapshotFor({
      entries: [said("Fix the login bug", runId), ran(runId, { status: "failed", endedAt: at })],
      run: null,
      threadId: workId,
    }),
  );
  const calls: unknown[] = [];
  Object.assign(host.client, {
    updateThreadAccess: async (id: string, accessMode: string) => {
      calls.push(["access", id, accessMode]);
      return { ...thread, accessMode };
    },
    updateThreadExecution: async (id: string, next: { readonly harnessInstanceId: string }) => {
      calls.push(["execution", id, next.harnessInstanceId]);
      return { ...thread, status: "running" };
    },
  });
  const drafts = createThreadDraftStore({
    filePath: "/private/drafts-v3.json",
    now: () => new Date(at),
    privateFiles: new MemoryPrivateFilesystem(),
  });
  await drafts.load();
  await drafts.writePick(
    deploymentId,
    userId,
    workId,
    {
      accessMode: "approval-required",
      selection: {
        environmentId: thread.environmentId,
        harnessInstanceId: other.id,
        modelSelection,
      },
    },
    undefined,
  );
  expect(thread.accessMode).not.toBe("approval-required");
  const { container } = await mount(host, workId, { drafts });

  await press(container, "Resume");
  // The mode is the task's before the switch can start any work.
  expect(calls).toEqual([
    ["access", workId, "approval-required"],
    ["execution", workId, other.id],
  ]);
});

it("does not render the pane for another thread's durable event or streaming append", async () => {
  let snapshot = snapshotFor({
    entries: [said("Keep this conversation", null)],
    run: null,
    threadId: workId,
  });
  const host = fakeHost(snapshot);
  const { container } = await mount(host, workId);
  const renders = harness.paneRenders;
  const backgroundRunId = createId("run");
  const background = wrote("Background reply", backgroundRunId, conversationId);
  snapshot = {
    ...snapshot,
    revision: snapshot.revision + 1,
    threads: snapshot.threads.map((thread) =>
      thread.id === conversationId ? { ...thread, title: "Background task renamed" } : thread,
    ),
    transcripts: {
      ...snapshot.transcripts,
      [conversationId]: [background],
    },
  };
  host.move(snapshot);
  await settle();
  expect.soft(harness.paneRenders - renders).toBe(0);
  snapshot = {
    ...snapshot,
    transcripts: {
      ...snapshot.transcripts,
      [conversationId]: [{ ...background, body: "Background reply keeps streaming" }],
    },
  };
  host.move(snapshot);
  await settle();
  expect.soft(harness.paneRenders - renders).toBe(0);
  expect(text(container)).toContain("Keep this conversation");
});

it("renders this thread's transcript, stream, requests, input queue, run queue and state changes", async () => {
  const runId = createId("run");
  const message = wrote("Reply begins", runId, workId);
  let snapshot = snapshotFor({
    entries: [said("Start work", runId), ran(runId), message],
    run: { id: runId, status: "running" },
    threadId: workId,
  });
  const host = fakeHost(snapshot);
  const { container } = await mount(host, workId);
  const move = async (patch: Partial<TranscriptFixtureSnapshot>) => {
    const before = harness.paneRenders;
    snapshot = { ...snapshot, ...patch };
    host.move(snapshot);
    await settle();
    expect(harness.paneRenders).toBeGreaterThan(before);
  };
  await move({
    transcripts: {
      ...snapshot.transcripts,
      [workId]: [...snapshot.transcripts[workId]!, said("New durable message", null)],
    },
  });
  expect(text(container)).toContain("New durable message");
  await move({
    transcripts: {
      ...snapshot.transcripts,
      [workId]: snapshot.transcripts[workId]!.map((entry) =>
        entry.id === message.id ? { ...message, body: "Reply begins and keeps streaming" } : entry,
      ),
    },
  });
  expect(text(container)).toContain("Reply begins and keeps streaming");
  const request = { ...approval(runId, "Review this new approval"), originatingThreadId: workId };
  await move({ requests: { [workId]: [request] } });
  expect(text(container)).toContain("Review this new approval");
  const waiting = said("New queued instruction", null);
  await move({
    inputQueues: {
      [workId]: {
        threadId: workId,
        paused: false,
        steerRunId: runId,
        items: [waitingInput(waiting, workId)],
      } as ThreadInputQueue,
    },
  });
  expect(container.querySelector('[aria-label="Queued messages"]')?.textContent).toContain(
    waiting.body,
  );
  await move({ runQueue: [] });
  expect(hasButton(container, "Stop the task")).toBe(false);
  await move({
    threads: snapshot.threads.map((thread) =>
      thread.id === workId ? { ...thread, status: "archived" } : thread,
    ),
  });
  expect(text(container)).toContain("This thread is archived and cannot take new messages.");
});

describe("a voice conversation while Opensteer is replying", () => {
  it("shows a message sent meanwhile as a sent bubble, with no queue and no way to steer it", async () => {
    const chat = chatAtWork();
    const waiting = said("And move the vendor call", null);
    const host = fakeHost(
      snapshotFor({
        entries: [...chat.entries, waiting],
        queue: [waitingInput(waiting, conversationId)],
        run: { id: chat.runB, status: "running" },
        threadId: conversationId,
      }),
    );
    const { container, headers } = await mount(host, conversationId);

    expect(occurrences(container, waiting.body)).toBe(1);
    // Every sent message offers "Edit from here", which is not the queue's Edit.
    const words = text(container).replaceAll("Edit from here", "");
    for (const control of queueControls) {
      expect(words).not.toContain(control);
      expect(hasButton(container, control)).toBe(false);
    }
    expect(container.querySelector('[aria-label="Queued messages"]')).toBeNull();
    expect(headers.at(-1)).toMatchObject({ title: conversationTitle });
  });

  it("keeps the reply's work out of the conversation: one typing bubble that opens its Activity, no steps, no counters", async () => {
    const chat = chatAtWork();
    const host = fakeHost(
      snapshotFor({
        entries: chat.entries,
        run: { id: chat.runB, status: "running" },
        threadId: conversationId,
      }),
    );
    const { container } = await mount(host, conversationId);

    const typing = container.querySelectorAll('[aria-label="Opensteer is replying"]');
    expect(typing).toHaveLength(1);
    const opener = typing[0]?.querySelector("button");
    expect(opener?.getAttribute("aria-label")).toBe("Show what Opensteer is doing");
    expect(opener?.textContent?.trim()).toBe("");
    expect(opener?.getAttribute("aria-description")).toMatch(/Run details/);
    expect(text(container)).toContain(chat.replyA.body);
    for (const hidden of [
      chat.noteA.body,
      chat.preambleB.body,
      "Thursday has two meetings.",
      "calendar thursday",
      "Show steps",
      "Hide steps",
      "Worked",
      "Working",
      "error",
    ]) {
      expect(text(container)).not.toContain(hidden);
    }
    expect(container.querySelector('[aria-label="Agent status"]')).toBeNull();
    expect(button(container, "Stop the reply").dataset["kind"]).toBe("stop");

    // The typing, and once the reply lands still that reply: the latest.
    await act(async () => opener?.click());
    expect(harness.navigate).toHaveBeenCalledWith("ConversationActivity", {
      deploymentId,
      threadId: conversationId,
    });
  });

  it("opens a reply's Run details from its menu, for that reply", async () => {
    const chat = chatAtWork();
    const host = fakeHost(
      snapshotFor({
        entries: chat.entries,
        run: { id: chat.runB, status: "running" },
        threadId: conversationId,
      }),
    );
    const { container } = await mount(host, conversationId);

    const menu = [...container.querySelectorAll('[aria-label="Message actions"]')].find((item) =>
      item.parentElement?.textContent?.includes(chat.replyA.body),
    );
    const titles = [...(menu?.querySelectorAll("button") ?? [])].map((item) => item.textContent);
    expect(titles).toContain("Run Details");
    expect(titles).not.toContain("Show steps");
    const activity = [...(menu?.querySelectorAll("button") ?? [])].find(
      (item) => item.textContent === "Run Details",
    );
    await act(async () => activity?.click());
    expect(harness.navigate).toHaveBeenCalledWith("ConversationActivity", {
      deploymentId,
      threadId: conversationId,
      turnKey: `turn:run:${chat.runA}`,
    });
  });

  it("sends what is typed past an approval to the Home, which declines it and passes the words on", async () => {
    const chat = chatAtWork();
    const approval: Request = {
      callId: "call-approval",
      cancellationReason: null,
      createdAt: at,
      id: createId("request"),
      kind: "harness.approval",
      mode: "live",
      originatingOccurrenceId: null,
      originatingRunId: chat.runB,
      originatingThreadId: conversationId,
      payload: { kind: "harness.approval" },
      presentation: {
        kind: "choice",
        options: [
          { hint: "allow-once", id: "allow", label: "Allow once" },
          { hint: "reject-once", id: "reject", label: "Reject" },
        ],
        risk: "medium",
        title: "Send the note to Maya?",
      },
      requestedBy: userId,
      requiredActor: "requester",
      resolvedAt: null,
      resolvedBy: null,
      response: null,
      status: "pending",
    } as Request;
    const host = fakeHost(
      snapshotFor({
        entries: chat.entries.map((entry) =>
          entry.kind === "run" && entry.runId === chat.runB
            ? { ...entry, status: "waiting" }
            : entry,
        ),
        requests: [approval],
        run: { id: chat.runB, status: "waiting" },
        threadId: conversationId,
      }),
    );
    const { container } = await mount(host, conversationId);

    expect(container.querySelector('[aria-label="Docked request"]')?.textContent).toBe(
      "Send the note to Maya?",
    );
    await type(container, "Message", "Use the staging list instead");
    composerEditorFake.runningAhead = true;
    expect(text(container)).not.toContain("chooses");
    expect(hasButton(container, "Choose Reject and send")).toBe(false);
    expect(container.querySelector('textarea[aria-label="Suggest a change"]')).toBeNull();

    await press(container, "Send message");
    expect(sent(host.dispatch)).toEqual(["thread.sendMessage"]);
    expect(host.dispatch.mock.calls[0]?.[0]).toMatchObject({
      content: [{ text: "Use the staging list instead", type: "text" }],
      delivery: "auto",
      threadId: conversationId,
      type: "thread.sendMessage",
    });
    expect(
      container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')?.value,
      "the sent words left a field running ahead of React",
    ).toBe("");
    expect(container.querySelector('[aria-label="Docked request"]')).not.toBeNull();
  });

  it("stops the reply, then sends the next message straight away with nothing to resume", async () => {
    const chat = chatAtWork();
    const waiting = said("And move the vendor call", null);
    const host = fakeHost(
      snapshotFor({
        entries: [...chat.entries, waiting],
        queue: [waitingInput(waiting, conversationId)],
        run: { id: chat.runB, status: "running" },
        threadId: conversationId,
      }),
    );
    const { container } = await mount(host, conversationId);

    await press(container, "Stop the reply");
    expect(host.stopRun).toHaveBeenCalledExactlyOnceWith(conversationId);

    // The Host ends the reply and cancels what that exchange had not yet taken.
    host.move(
      snapshotFor({
        entries: [
          ...chat.entries.map((entry) =>
            entry.kind === "run" && entry.runId === chat.runB
              ? { ...entry, status: "interrupted" as const }
              : entry.kind === "tool" && entry.runId === chat.runB
                ? { ...entry, state: "done" as const }
                : entry,
          ),
          {
            ...waiting,
            delivery: { reason: "Not sent: you stopped the reply.", status: "failed" as const },
          },
        ],
        queue: [],
        run: null,
        threadId: conversationId,
      }),
    );
    await settle();
    expect(text(container)).toContain("Not sent: you stopped the reply.");
    for (const control of queueControls) expect(hasButton(container, control)).toBe(false);

    await type(container, "Message", "Try Friday instead");
    await press(container, "Send message");
    expect(sent(host.dispatch)).toEqual(["thread.sendMessage"]);
    expect(host.dispatch.mock.calls[0]?.[0]).toMatchObject({
      content: [{ text: "Try Friday instead", type: "text" }],
      delivery: "auto",
    });
  });
});

/*
 * A chat (`Thread.chat`). What can go wrong: its own work's report is shown as if said to the
 * person, or what it sent them is not; its approvals or composer go missing; it opens empty over
 * history that is mostly its own work, or reads back for ever; the whole transcript leaves out
 * what the chat passed over.
 */
describe("a chat", () => {
  const chatId = workId;
  type Input = Omit<Parameters<typeof snapshotFor>[0], "threadId">;
  const chatFor = (input: Input): TranscriptFixtureSnapshot => {
    const snapshot = snapshotFor({ ...input, threadId: chatId });
    return {
      ...snapshot,
      threads: snapshot.threads.map((thread) =>
        thread.id === chatId ? { ...thread, chat: true } : thread,
      ),
    };
  };
  const woken = (body: string, runId: string): MessageEntry => ({
    ...said(body, runId),
    author: {
      displayName: "Manager wake",
      kind: "trigger",
      occurrenceId: createId("triggerOccurrence"),
      source: "schedule",
    } as MessageEntry["author"],
  });
  /** A Run nobody wrote in, which may have sent the person something. */
  const ownRun = (report: string, sends?: string) => {
    const run = createId("run");
    const reply = wrote(report, run, chatId);
    return [
      woken("Look around", run),
      ran(run, { personWaiting: false, replyMessageId: reply.id, status: "completed" }),
      ...(sends === undefined ? [] : [{ ...wrote(sends, run, chatId), direct: true as const }]),
      reply,
    ] satisfies TranscriptEntry[];
  };
  const answeredAsk = (question: string, answer: string) => {
    const run = createId("run");
    const reply = wrote(answer, run, chatId);
    return [
      said(question, run),
      ran(run, { personWaiting: true, replyMessageId: reply.id, status: "completed" }),
      command(run, "look it up"),
      reply,
    ] satisfies TranscriptEntry[];
  };

  it("shows what is said to the person, not what its own Runs came to, over an ordinary composer", async () => {
    const host = fakeHost(
      chatFor({
        entries: [
          ...answeredAsk("When is the flight?", "Friday at 9."),
          ...ownRun("Checked everything, nothing new.", "Your flight moved to 10."),
          ...ownRun("Quiet hour."),
        ],
        run: null,
      }),
    );
    const { container, headers } = await mount(host, chatId);
    for (const shown of ["When is the flight?", "Friday at 9.", "Your flight moved to 10."])
      expect(occurrences(container, shown)).toBe(1);
    for (const hidden of ["Checked everything", "Quiet hour", "Look around", "look it up"])
      expect(text(container)).not.toContain(hidden);
    expect(container.querySelector('textarea[aria-label="Message"]')).not.toBeNull();
    expect(headers.at(-1)).toMatchObject({ chat: { whole: false }, isVoice: false });
    expect(host.loadEarlierTranscript).not.toHaveBeenCalled();
  });

  it("docks its approvals, and says when a Run of its own fails", async () => {
    const run = createId("run");
    const failed = createId("run");
    const host = fakeHost(
      chatFor({
        entries: [
          woken("Look around", failed),
          ran(failed, {
            personWaiting: false,
            status: "failed",
            error: { code: "engine", message: "The account is signed out.", retryable: false },
          }),
          woken("Look around", run),
          ran(run, { personWaiting: false, status: "waiting" }),
        ],
        requests: [{ ...approval(run, "Send the note to Maya?"), originatingThreadId: chatId }],
        run: { id: run, status: "waiting" },
      }),
    );
    const { container } = await mount(host, chatId);
    expect(container.querySelector('[aria-label="Docked request"]')?.textContent).toBe(
      "Send the note to Maya?",
    );
    expect(text(container)).toContain("The account is signed out.");
  });

  it("shows the whole transcript when asked, without the chat's gaps, and the chat again", async () => {
    const host = fakeHost(
      chatFor({
        entries: [
          ...answeredAsk("When is the flight?", "Friday at 9."),
          ...ownRun("Checked everything.", "Your flight moved."),
        ],
        run: null,
      }),
    );
    const { container, headers } = await mount(host, chatId);
    expect(text(container)).not.toContain("Checked everything.");
    // One cuts back or copies a transcript, not what was texted.
    expect(text(container)).not.toMatch(/(Edit|Fork) from here/u);
    expect(hasButton(container, "Back to chat")).toBe(false);
    await act(async () => headers.at(-1)!.chat!.show(true));
    // Drawn to its end at once: the reader is never run through what the chat left out.
    expect(harness.list!.initialNumToRender).toBe(harness.list!.data!.length);
    await settle();
    expect(host.showWholeTranscript).toHaveBeenCalledExactlyOnceWith(chatId);
    expect(text(container)).toContain("Checked everything.");
    expect(text(container)).toContain("Edit from here");
    expect(headers.at(-1)?.chat?.whole).toBe(true);
    // What woke it is one line, all of it the button that opens it where it stands.
    const wake = [...container.querySelectorAll("button")].find(({ textContent }) =>
      textContent?.startsWith("Manager wake"),
    )!;
    expect(text(container)).not.toContain("Look around");
    harness.scrollToOffset.mockReset();
    act(() => {
      harness.list!.onLayout?.({ nativeEvent: { layout: { height: 600, width: 390 } } });
      harness.list!.onContentSizeChange?.(390, 1000);
    });
    expect(harness.scrollToOffset).toHaveBeenLastCalledWith({ animated: false, offset: 400 });
    harness.scrollToOffset.mockReset();
    await act(async () => wake.click());
    expect(wake.getAttribute("aria-expanded")).toBe("true");
    expect(text(container)).toContain("Look around");
    act(() => harness.list!.onContentSizeChange?.(390, 1100));
    expect(harness.scrollToOffset).not.toHaveBeenCalled();
    await press(container, "Back to chat");
    // The newest end is in view again, wherever the reader was in the log.
    act(() => harness.list!.onContentSizeChange?.(390, 900));
    expect(harness.scrollToOffset).toHaveBeenLastCalledWith({ animated: false, offset: 300 });
    expect(hasButton(container, "Back to chat")).toBe(false);
    expect(host.showWholeTranscript).toHaveBeenCalledOnce();
    expect(text(container)).not.toContain("Checked everything.");
    expect(text(container)).toContain("Your flight moved.");
  });

  it("reads back by itself until it has something to open on, never calling itself empty", async () => {
    const quiet = ownRun("Quiet hour.");
    const older = ownRun("Quieter still.");
    const talk = Array.from({ length: 7 }, (_, index) =>
      answeredAsk(`Question ${index}`, `Answer ${index}`),
    ).flat();
    const host = fakeHost(chatFor({ earlier: true, entries: quiet, run: null }));
    const pages = [
      chatFor({ earlier: true, entries: [...older, ...quiet], run: null }),
      chatFor({ earlier: true, entries: [...talk, ...older, ...quiet], run: null }),
    ];
    let empty = false;
    // The pane asks from an effect. Let the current act finish the page instead of
    // starting another act with host.move while React is committing.
    const loadEarlier = host.loadEarlierTranscript.getMockImplementation()!;
    host.loadEarlierTranscript.mockImplementation(async (...args) => {
      empty ||= text(document.body).includes("What would you like to do?");
      const next = pages.shift();
      if (!next) return false;
      host.holdEarlier(next);
      return loadEarlier(...args);
    });
    const { container } = await mount(host, chatId);
    await settle();
    expect(empty).toBe(false);
    expect(host.loadEarlierTranscript.mock.calls).toEqual([
      [chatId, { chat: true }],
      [chatId, { chat: true }],
    ]);
    expect(text(container)).toContain("Answer 0");
  });

  it.each([
    ["fails", () => Promise.reject(new TypeError("The connection was lost.")), "Try again"],
    ["brings nothing", () => Promise.resolve(false), "Nothing said lately"],
  ])("asks once when a page %s, and leaves the next to the reader", async (_case, answer, end) => {
    const host = fakeHost(chatFor({ earlier: true, entries: ownRun("Quiet hour."), run: null }));
    let settlePage = (): void => undefined;
    host.loadEarlierTranscript.mockImplementation(async () => {
      await new Promise<void>((resolve) => (settlePage = resolve));
      return answer();
    });
    const { container } = await mount(host, chatId);
    expect(text(container)).toContain("Loading messages…");
    const land = async () => {
      await act(async () => settlePage());
      await settle();
      expect(text(container)).not.toContain("Loading messages…");
      expect(text(container)).toContain(end);
      expect(text(container)).not.toContain("What would you like to do?");
    };
    await land();
    expect(host.loadEarlierTranscript).toHaveBeenCalledOnce();
    // Cut again to the very same rows, as a reconnect can: that is history not asked for yet.
    harness.cuts += 1;
    act(host.publishTranscript);
    expect(host.loadEarlierTranscript).toHaveBeenCalledTimes(2);
    expect(text(container)).toContain("Loading messages…");
    await land();
    expect(host.loadEarlierTranscript).toHaveBeenCalledTimes(2);
  });

  it("says nothing was said yet at the start of its history", async () => {
    const host = fakeHost(chatFor({ entries: ownRun("Quiet hour."), run: null }));
    const { container } = await mount(host, chatId);
    expect(text(container)).toContain("Nothing said yet");
    expect(host.loadEarlierTranscript).not.toHaveBeenCalled();
  });

  it("opens on what a link names in its own work, and goes back to the chat for good", async () => {
    const [woke, run, report] = ownRun("Checked everything.");
    const host = fakeHost(
      chatFor({
        entries: [...answeredAsk("When is the flight?", "Friday at 9."), woke!, run!, report!],
        run: null,
      }),
    );
    host.loadEarlierTranscript.mockResolvedValue(true);
    const { container, headers } = await mount(host, chatId, { messageId: report!.id });
    await settle();
    expect(text(container)).toContain("Checked everything.");
    expect(headers.at(-1)?.chat?.whole).toBe(true);
    expect(harness.scrollToIndex).toHaveBeenCalled();
    await act(async () => headers.at(-1)!.chat!.show(false));
    await settle();
    expect(headers.at(-1)?.chat?.whole).toBe(false);
    expect(text(container)).not.toContain("Checked everything.");
  });

  it("goes to what a link names in its own work only once all of it is drawn", async () => {
    const [woke, run, report] = ownRun("Checked everything.");
    const talk = answeredAsk("When is the flight?", "Friday at 9.");
    const host = fakeHost(chatFor({ earlier: true, entries: talk, run: null }));
    const reads: ((landed: boolean) => void)[] = [];
    host.loadEarlierTranscript.mockImplementation((_threadId, options) =>
      options?.throughItemId
        ? new Promise((resolve) => reads.push(resolve))
        : Promise.resolve(false),
    );
    const { container } = await mount(host, chatId, { messageId: report!.id });
    expect(harness.scrollToIndex).not.toHaveBeenCalled();
    act(() =>
      host.move(chatFor({ earlier: true, entries: [woke!, run!, report!, ...talk], run: null })),
    );
    await settle();
    // The chat asked for the whole, and read again for it: the first read then brings nothing.
    expect(reads).toHaveLength(2);
    await act(async () => {
      reads[0]!(false);
      reads[1]!(true);
    });
    await settle();
    expect(text(container)).toContain("Checked everything.");
    expect(harness.scrollToIndex).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ index: 1 }),
    );
  });
});

describe("a task this phone holds nothing of", () => {
  const prompt = "What would you like to do?";
  const unsaved = "This task isn't saved on this phone, so it needs a connection to open.";
  /** The connection as a person meets it once the quiet hold is over, with its retry. */
  function interrupted(host: ReturnType<typeof fakeHost>) {
    const { connection } = host.client;
    const retry = vi.fn();
    const told = new WeakMap<object, object>();
    Object.assign(host.client, {
      connection: {
        ...connection,
        getSnapshot: () => {
          const state = connection.getSnapshot();
          if (state.phase === "ready") return state;
          if (!told.has(state))
            told.set(state, {
              ...state,
              issue: { code: "connection", reason: "offline" },
              showInterruption: true,
            });
          return told.get(state);
        },
        retry,
      },
    });
    return retry;
  }
  const away = { connection: "offline", network: "offline" } as const;
  const nothing = (run: { id: string; status: "running" } | null = null) =>
    snapshotFor({ entries: [], run, threadId: workId });

  it("says it isn't saved here once that is known, tries again, then loads and shows it in place", async () => {
    const initial = nothing();
    const host = fakeHost({ ...initial, ...away });
    const retry = interrupted(host);
    const { container } = await mount(host, workId);
    // Until the phone has looked for a saved copy, nothing is claimed about one.
    expect(text(container)).not.toContain("isn't saved");
    expect(text(container)).not.toContain(prompt);
    expect(text(container)).not.toContain("You're offline");

    harness.savedStateRead = true;
    act(host.publishTranscript);
    expect(text(container)).toContain("You're offline");
    expect(text(container)).toContain(unsaved);
    expect(text(container)).not.toContain(prompt);
    await press(container, "Try again");
    expect(retry).toHaveBeenCalledOnce();

    const composer = container.querySelector('textarea[aria-label="Message"]');
    expect(composer).not.toBeNull();
    // The connection is back before the messages are.
    const { connection } = host.client;
    const { getSnapshot } = connection;
    const ready = { ...getSnapshot(), issue: null, phase: "ready" as const };
    Object.assign(connection, { getSnapshot: () => ready });
    host.move({ ...initial, ...away });
    expect(text(container)).toContain("Loading messages…");
    expect(text(container)).not.toContain("isn't saved");
    expect(text(container)).not.toContain(prompt);

    harness.cuts = 1;
    host.move(
      snapshotFor({
        entries: [wrote("The ferry leaves at nine", createId("run"), workId)],
        run: null,
        threadId: workId,
      }),
    );
    expect(text(container)).toContain("The ferry leaves at nine");
    expect(text(container)).not.toContain("Loading messages");
    expect(container.querySelector('textarea[aria-label="Message"]')).toBe(composer);
  });

  it("leaves out the row's own Working, which says nothing of why the task is empty", async () => {
    harness.savedStateRead = true;
    const host = fakeHost({ ...nothing({ id: createId("run"), status: "running" }), ...away });
    interrupted(host);
    const { container } = await mount(host, workId);
    expect(text(container)).toContain(unsaved);
    expect(text(container)).not.toContain("Working");
  });

  it("shows a saved transcript as it is, and a saved empty task as a new one, with no word of it", async () => {
    harness.savedStateRead = true;
    harness.cuts = 1;
    const saved = snapshotFor({
      entries: [wrote("The ferry leaves at nine", createId("run"), workId)],
      run: null,
      threadId: workId,
    });
    const host = fakeHost({ ...saved, ...away });
    interrupted(host);
    const { container } = await mount(host, workId);
    expect(text(container)).toContain("The ferry leaves at nine");
    expect(text(container)).not.toContain("isn't saved");
    expect(text(container)).not.toContain("Try again");

    const empty = fakeHost({
      ...snapshotFor({ entries: [], run: null, threadId: workId }),
      ...away,
    });
    interrupted(empty);
    const fresh = await mount(empty, workId);
    expect(text(fresh.container)).toContain(prompt);
    expect(text(fresh.container)).not.toContain("isn't saved");
  });

  it("says the same of a link to a task not in its list, with a way back", async () => {
    harness.savedStateRead = true;
    const unknown = createId("thread");
    const host = fakeHost({ ...nothing(), ...away });
    const retry = interrupted(host);
    const onGone = vi.fn();
    const { container } = await mount(host, unknown, { onGone });
    expect(text(container)).toContain(unsaved);
    expect(text(container)).not.toContain("deleted");
    await press(container, "Try again");
    expect(retry).toHaveBeenCalledOnce();
    await press(container, "Back");
    expect(onGone).toHaveBeenCalledOnce();
  });
});

describe("a cold link", () => {
  it("starts reading around the linked message once the conversation is synchronized", async () => {
    const chat = chatAtWork();
    const initial = snapshotFor({
      entries: chat.entries.slice(0, 6),
      run: null,
      threadId: conversationId,
    });
    const host = fakeHost({ ...initial, connection: "connecting" });
    await mount(host, conversationId, { messageId: chat.noteA.id });
    expect(host.loadEarlierTranscript).not.toHaveBeenCalled();
    await act(async () => host.move(initial));
    expect(host.loadEarlierTranscript).toHaveBeenCalledWith(conversationId, {
      throughItemId: chat.noteA.id,
    });
  });
});

describe("a link into Chat", () => {
  it("opens the Activity of the reply whose steps hold the linked message, at that reply", async () => {
    const chat = chatAtWork();
    const host = fakeHost(
      snapshotFor({ entries: chat.entries.slice(0, 6), run: null, threadId: conversationId }),
    );
    await mount(host, conversationId, { messageId: chat.noteA.id });

    expect(host.loadEarlierTranscript).toHaveBeenCalledWith(conversationId, {
      throughItemId: chat.noteA.id,
    });
    expect(harness.navigate).toHaveBeenCalledTimes(1);
    expect(harness.navigate).toHaveBeenCalledWith("ConversationActivity", {
      messageId: chat.noteA.id,
      deploymentId,
      threadId: conversationId,
      turnKey: `turn:run:${chat.runA}`,
    });
    // The question is row 0; the reply that answered it is row 1.
    expect(harness.scrollToIndex).toHaveBeenCalledWith(expect.objectContaining({ index: 1 }));
  });

  it("pages earlier only as the reader moves toward older messages, never as they read on down", async () => {
    const chat = chatAtWork();
    const host = fakeHost(
      snapshotFor({ earlier: true, entries: chat.entries, run: null, threadId: conversationId }),
    );
    await mount(host, conversationId);
    const list = () => harness.list!;
    const scroll = (y: number, own = true) =>
      act(() => {
        if (own) list().onScrollBeginDrag?.();
        list().onScroll?.({
          nativeEvent: {
            contentOffset: { x: 0, y },
            contentSize: { height: 2000, width: 390 },
            layoutMeasurement: { height: 600, width: 390 },
          },
        });
        if (own) list().onScrollEndDrag?.();
      });
    act(() => {
      list().onLayout?.({ nativeEvent: { layout: { height: 600, width: 390 } } });
      list().onContentSizeChange?.(390, 2000);
    });
    // At the foot, then the reader drags up into the top screen: the past is asked for.
    scroll(1400, false);
    scroll(500);
    await settle();
    expect(host.loadEarlierTranscript).toHaveBeenCalledTimes(1);
    // Reading on down within that same screen asks for nothing: a window of folded turns can sit
    // within a screen of its top wherever the reader is.
    scroll(560);
    scroll(590);
    await settle();
    expect(host.loadEarlierTranscript).toHaveBeenCalledTimes(1);
    scroll(540);
    await settle();
    expect(host.loadEarlierTranscript).toHaveBeenCalledTimes(2);
    // The reader flings down; mid-fling, rows given up above shrink the content and pull the
    // offset up to hold their place: that is no motion toward older messages.
    scroll(560);
    await act(async () =>
      host.move(
        snapshotFor({
          earlier: true,
          entries: chat.entries.slice(1),
          run: null,
          threadId: conversationId,
        }),
      ),
    );
    act(() => {
      list().onMomentumScrollBegin?.();
      list().onScroll?.({
        nativeEvent: {
          contentOffset: { x: 0, y: 300 },
          contentSize: { height: 1700, width: 390 },
          layoutMeasurement: { height: 600, width: 390 },
        },
      });
      list().onMomentumScrollEnd?.();
    });
    await settle();
    expect(host.loadEarlierTranscript).toHaveBeenCalledTimes(2);
    // Nor is a change of rows that leaves the content's height as it was: the offset the list moves
    // to hold the reader's place is no motion of theirs.
    scroll(700);
    await act(async () =>
      host.move(
        snapshotFor({
          earlier: true,
          entries: chat.entries.slice(7),
          run: null,
          threadId: conversationId,
        }),
      ),
    );
    act(() => {
      list().onMomentumScrollBegin?.();
      list().onScroll?.({
        nativeEvent: {
          contentOffset: { x: 0, y: 400 },
          contentSize: { height: 2000, width: 390 },
          layoutMeasurement: { height: 600, width: 390 },
        },
      });
      list().onMomentumScrollEnd?.();
    });
    await settle();
    expect(host.loadEarlierTranscript).toHaveBeenCalledTimes(2);
    // Text streaming into rows in place, with a new row array every event, leaves an upward drag
    // the reader's own.
    scroll(1400, false);
    for (const y of [1200, 900, 500]) {
      await act(async () =>
        host.move(
          snapshotFor({
            earlier: true,
            entries: chat.entries.slice(7),
            run: null,
            threadId: conversationId,
          }),
        ),
      );
      scroll(y);
    }
    await settle();
    expect(host.loadEarlierTranscript).toHaveBeenCalledTimes(3);
    // Nor is a row above the reader redrawn in place, as when the window gives up the start of a
    // long turn: as many rows, the same keys, but the offset moves to hold the reader's place.
    scroll(700);
    await act(async () =>
      host.move(
        snapshotFor({
          earlier: true,
          entries: [...chat.entries.slice(7), command(chat.runB, "send note")],
          run: null,
          threadId: conversationId,
        }),
      ),
    );
    act(() => {
      list().onMomentumScrollBegin?.();
      list().onScroll?.({
        nativeEvent: {
          contentOffset: { x: 0, y: 400 },
          contentSize: { height: 2000, width: 390 },
          layoutMeasurement: { height: 600, width: 390 },
        },
      });
      list().onMomentumScrollEnd?.();
    });
    await settle();
    expect(host.loadEarlierTranscript).toHaveBeenCalledTimes(3);
    // Nor is a bounce past the foot springing back, on a list barely taller than the screen.
    act(() => {
      for (const y of [300, 380, 340, 300]) {
        if (y === 380) list().onMomentumScrollBegin?.();
        list().onScroll?.({
          nativeEvent: {
            contentOffset: { x: 0, y },
            contentSize: { height: 900, width: 390 },
            layoutMeasurement: { height: 600, width: 390 },
          },
        });
      }
      list().onMomentumScrollEnd?.();
    });
    await settle();
    expect(host.loadEarlierTranscript).toHaveBeenCalledTimes(3);
  });

  it("pages earlier on an upward fling that crosses rows and jumps straight back to the tail", async () => {
    const chat = chatAtWork();
    const host = fakeHost(
      snapshotFor({ earlier: true, entries: chat.entries, run: null, threadId: conversationId }),
    );
    await mount(host, conversationId);
    const list = () => harness.list!;
    const rows = list().data! as readonly { kind?: string; key: string }[];
    const groups = rows.flatMap((row, index) => (row.kind === "group" ? [index] : []));
    const fling = (y: number, first: number) =>
      act(() => {
        list().onViewableItemsChanged?.({ viewableItems: [{ item: rows[first] }] });
        list().onScroll?.({
          nativeEvent: {
            contentOffset: { x: 0, y },
            contentSize: { height: 2000, width: 390 },
            layoutMeasurement: { height: 600, width: 390 },
          },
        });
      });
    act(() => {
      list().onLayout?.({ nativeEvent: { layout: { height: 600, width: 390 } } });
      list().onContentSizeChange?.(390, 2000);
    });
    fling(1400, groups.at(-1)!);
    act(() => list().onMomentumScrollBegin?.());
    fling(1000, groups.at(-1)!);
    fling(700, groups.at(-2)!);
    fling(400, groups.at(-3)!);
    act(() => list().onMomentumScrollEnd?.());
    await settle();
    expect(host.loadEarlierTranscript).toHaveBeenCalledTimes(1);

    const jump = document.querySelector('[aria-label="Jump to latest"]');
    expect(jump, "the jump pill").not.toBeNull();
    harness.scrollToOffset.mockClear();
    await act(async () => (jump as HTMLElement).click());
    expect(harness.scrollToOffset).toHaveBeenCalled();
  });

  it("keeps native drag ownership across a long pause until a touch is cancelled", async () => {
    const host = fakeHost(
      snapshotFor({ entries: chatAtWork().entries, run: null, threadId: conversationId }),
    );
    await mount(host, conversationId);
    vi.useFakeTimers();
    try {
      act(() => {
        harness.list?.onLayout?.({ nativeEvent: { layout: { height: 600, width: 390 } } });
        harness.list?.onScrollBeginDrag?.();
        vi.advanceTimersByTime(4_000);
      });
      harness.scrollToOffset.mockClear();
      act(() => harness.list?.onContentSizeChange?.(390, 2_000));
      expect(harness.scrollToOffset).not.toHaveBeenCalled();
      act(() => harness.list?.onTouchCancel?.());
      expect(harness.scrollToOffset).toHaveBeenCalledExactlyOnceWith({
        animated: false,
        offset: 1_400,
      });
      harness.scrollToOffset.mockClear();
      act(() => harness.list?.onContentSizeChange?.(390, 2_100));
      expect(harness.scrollToOffset).toHaveBeenCalledExactlyOnceWith({
        animated: false,
        offset: 1_500,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps paging earlier through a drag up while the rows above update in place", async () => {
    const chat = chatAtWork();
    const host = fakeHost(
      snapshotFor({ earlier: true, entries: chat.entries, run: null, threadId: conversationId }),
    );
    await mount(host, conversationId);
    const list = () => harness.list!;
    const sample = (y: number) =>
      act(() =>
        list().onScroll?.({
          nativeEvent: {
            contentOffset: { x: 0, y },
            contentSize: { height: 2000, width: 390 },
            layoutMeasurement: { height: 600, width: 390 },
          },
        }),
      );
    act(() => {
      list().onLayout?.({ nativeEvent: { layout: { height: 600, width: 390 } } });
      list().onContentSizeChange?.(390, 2000);
    });
    sample(1400);
    act(() => list().onScrollBeginDrag?.());
    sample(1300);
    for (const [index, y] of [1000, 700, 400].entries()) {
      await act(async () =>
        host.move(
          snapshotFor({
            earlier: true,
            entries: [
              ...chat.entries.slice(0, -1),
              command(chat.runB, `draft note ${index}`, true),
            ],
            run: null,
            threadId: conversationId,
          }),
        ),
      );
      sample(y);
    }
    act(() => list().onScrollEndDrag?.());
    await settle();
    expect(host.loadEarlierTranscript).toHaveBeenCalledTimes(1);
  });

  it("pages earlier on a drag up the rows above it redraw throughout, from its first sample", async () => {
    const chat = chatAtWork();
    const host = fakeHost(
      snapshotFor({ earlier: true, entries: chat.entries, run: null, threadId: conversationId }),
    );
    await mount(host, conversationId);
    const list = () => harness.list!;
    act(() => {
      list().onLayout?.({ nativeEvent: { layout: { height: 600, width: 390 } } });
      list().onContentSizeChange?.(390, 2000);
      list().onScroll?.({
        nativeEvent: {
          contentOffset: { x: 0, y: 900 },
          contentSize: { height: 2000, width: 390 },
          layoutMeasurement: { height: 600, width: 390 },
        },
      });
    });
    act(() => list().onScrollBeginDrag?.());
    for (const [index, y] of [700, 500, 300].entries()) {
      await act(async () =>
        host.move(
          snapshotFor({
            earlier: true,
            entries: [
              ...chat.entries.slice(0, -1),
              command(chat.runB, `draft note ${index}`, true),
            ],
            run: null,
            threadId: conversationId,
          }),
        ),
      );
      act(() =>
        list().onScroll?.({
          nativeEvent: {
            contentOffset: { x: 0, y },
            contentSize: { height: 2000, width: 390 },
            layoutMeasurement: { height: 600, width: 390 },
          },
        }),
      );
    }
    act(() => list().onScrollEndDrag?.());
    await settle();
    expect(host.loadEarlierTranscript).toHaveBeenCalled();
  });

  it("goes to a linked reply in place, opening nothing over it", async () => {
    const chat = chatAtWork();
    const host = fakeHost(
      snapshotFor({ entries: chat.entries.slice(0, 6), run: null, threadId: conversationId }),
    );
    await mount(host, conversationId, { messageId: chat.replyA.id });

    expect(harness.navigate).not.toHaveBeenCalled();
    expect(harness.scrollToIndex).toHaveBeenCalledWith(expect.objectContaining({ index: 1 }));
  });
});

describe("a message that joins the reply under way", () => {
  /**
   * The person asked, Opensteer did something, then the person said more and
   * the Host handed that to the same reply: the Run now goes on after it.
   */
  function joinedReply() {
    const runId = createId("run");
    const ask = said("Plan the trip to Lisbon", runId);
    const note = wrote("Checking flights first.", runId);
    const looked = thought(runId, "Looking at flights for Thursday.");
    const more = said("Also book the hotel", runId);
    const entries: TranscriptEntry[] = [ask, ran(runId), note, looked, more];
    return { ask, entries, looked, more, note, runId };
  }

  it("stands right under the person's last message, and the reply keeps typing in the same place as its work goes on", async () => {
    const reply = joinedReply();
    const host = fakeHost(
      snapshotFor({
        entries: reply.entries,
        run: { id: reply.runId, status: "running" },
        threadId: conversationId,
      }),
    );
    const { container } = await mount(host, conversationId);

    const replyRow = `turn:after:${reply.more.id}`;
    // What the reply did before the message said nothing of its own: no row
    // stands between the person's two messages, which sit as one person's do.
    expect(rows(container)).toEqual([
      { key: reply.ask.id, top: "0" },
      { key: reply.more.id, top: "4" },
      { key: replyRow, top: "10" },
    ]);
    const typing = container.querySelector('[aria-label="Opensteer is replying"]');
    expect(typing).not.toBeNull();

    // The reply's first step after the message lands: same row, same dots.
    const compared = thought(reply.runId, "Comparing hotels near the Alfama.");
    host.move(
      snapshotFor({
        entries: [...reply.entries, compared],
        run: { id: reply.runId, status: "running" },
        threadId: conversationId,
      }),
    );
    await settle();
    expect(rows(container).map(({ key }) => key)).toEqual([reply.ask.id, reply.more.id, replyRow]);
    expect(container.querySelector('[aria-label="Opensteer is replying"]')).toBe(typing);
    expect(typing?.isConnected).toBe(true);

    // Its menu, once it answers, opens the Activity of every step it took.
    const answer = wrote("Flights on Thursday and a hotel in the Alfama.", reply.runId);
    host.move(
      snapshotFor({
        entries: [
          ...reply.entries.map((entry) =>
            entry.kind === "run"
              ? { ...entry, replyMessageId: answer.id, status: "completed" as const }
              : entry,
          ),
          compared,
          answer,
        ],
        run: null,
        threadId: conversationId,
      }),
    );
    await settle();
    expect(rows(container).map(({ key }) => key)).toEqual([reply.ask.id, reply.more.id, replyRow]);
    const activity = [...container.querySelectorAll("button")].find(
      (item) =>
        item.textContent === "Run Details" && item.closest(`[data-row="${replyRow}"]`) !== null,
    );
    await act(async () => activity?.click());
    // The reply's own turn names its Activity: it began with that step.
    expect(harness.navigate).toHaveBeenCalledWith("ConversationActivity", {
      deploymentId,
      threadId: conversationId,
      turnKey: `turn:${compared.id}`,
    });
  });

  it("leaves no gap above a message waiting while the reply asks for approval", async () => {
    const runId = createId("run");
    const ask = said("Send Maya the agenda", runId);
    const waiting = said("And copy Sam", null);
    const host = fakeHost(
      snapshotFor({
        entries: [
          ask,
          ran(runId, { status: "waiting" }),
          thought(runId, "Drafting the email."),
          waiting,
        ],
        queue: [waitingInput(waiting, conversationId)],
        run: { id: runId, status: "waiting" },
        threadId: conversationId,
      }),
    );
    const { container } = await mount(host, conversationId);

    expect(rows(container)).toEqual([
      { key: ask.id, top: "0" },
      { key: waiting.id, top: "4" },
    ]);
  });

  it("opens a link to something said before the message at the reply that holds it", async () => {
    const reply = joinedReply();
    const host = fakeHost(
      snapshotFor({
        entries: reply.entries,
        run: { id: reply.runId, status: "running" },
        threadId: conversationId,
      }),
    );
    await mount(host, conversationId, { messageId: reply.note.id });

    // Named by the turn it was said in, which the reply going on never renames.
    expect(harness.navigate).toHaveBeenCalledWith("ConversationActivity", {
      messageId: reply.note.id,
      deploymentId,
      threadId: conversationId,
      turnKey: `turn:run:${reply.runId}`,
    });
    // The rows are the question, the message, and the reply under way.
    expect(harness.scrollToIndex).toHaveBeenCalledWith(expect.objectContaining({ index: 2 }));
  });
});

function answeredVisit(): RequestReceiptEntry {
  return {
    ...answered(null, "Schedule a visit"),
    requestKind: "person.question",
    outcome: "Fulfilled · Answered",
    question: {
      outcome: "answered",
      answers: [{ prompt: "Which day works?", answer: ["Friday"] }],
    },
  };
}

it("keeps a question in view when it grows past the foot and follows again after folding", async () => {
  const host = fakeHost(snapshotFor({ entries: [answeredVisit()], run: null, threadId: workId }));
  const { container } = await mount(host, workId);
  const resize = (height: number) => act(() => harness.list!.onContentSizeChange?.(390, height));
  act(() => {
    harness.list!.onLayout?.({ nativeEvent: { layout: { height: 600, width: 390 } } });
  });
  resize(800);
  expect(harness.scrollToOffset).toHaveBeenLastCalledWith({ animated: false, offset: 200 });
  harness.scrollToOffset.mockClear();
  await press(container, "Schedule a visit");
  resize(1600);
  expect(harness.scrollToOffset).not.toHaveBeenCalled();
  expect(text(container)).toContain("Which day works?");
  await press(container, "Schedule a visit");
  resize(800);
  expect(harness.scrollToOffset).toHaveBeenLastCalledWith({ animated: false, offset: 200 });
});

it.each([conversationId, workId])("opens the linked question in place in %s", async (threadId) => {
  const receipt = answeredVisit();
  const host = fakeHost(snapshotFor({ entries: [receipt], run: null, threadId }));
  const { container } = await mount(host, threadId, { requestId: receipt.requestId });
  expect(harness.navigate).not.toHaveBeenCalled();
  expect(text(container)).toContain("Which day works?");
  expect(text(container)).toContain("Friday");
});

describe("a link to an approval", () => {
  /** An exchange whose approval was answered on the way to its reply. */
  function exchange(question: string, answer: string) {
    const runId = createId("run");
    const ask = said(question, runId);
    const receipt = answered(runId);
    const reply = wrote(answer, runId);
    const entries: TranscriptEntry[] = [
      ask,
      ran(runId, { replyMessageId: reply.id, status: "completed" }),
      receipt,
      reply,
    ];
    return { ask, entries, receipt, reply, runId };
  }
  /** The same, with a message the person added after the approval, which joined the reply. */
  function joinedExchange(question: string, more: string, answer: string) {
    const runId = createId("run");
    const ask = said(question, runId);
    const receipt = answered(runId);
    const added = said(more, runId);
    const reply = wrote(answer, runId);
    const entries: TranscriptEntry[] = [
      ask,
      ran(runId, { replyMessageId: reply.id, status: "completed" }),
      receipt,
      added,
      reply,
    ];
    return { added, ask, entries, receipt, reply, runId };
  }

  it("opens the Activity holding the answer at its reply, counting only the rows drawn", async () => {
    const first = joinedExchange("Plan the trip", "Also book the hotel", "Booked both.");
    const second = exchange("Send Maya the agenda", "Sent it.");
    const host = fakeHost(
      snapshotFor({
        entries: [...first.entries, ...second.entries],
        run: null,
        threadId: conversationId,
      }),
    );
    const { container } = await mount(host, conversationId, {
      requestId: second.receipt.requestId,
    });

    // The first exchange's quiet stretch before the added message draws no row.
    expect(rows(container).map(({ key }) => key)).toEqual([
      first.ask.id,
      first.added.id,
      `turn:after:${first.added.id}`,
      second.ask.id,
      `turn:after:${second.ask.id}`,
    ]);
    expect(harness.navigate).toHaveBeenCalledTimes(1);
    expect(harness.navigate).toHaveBeenCalledWith("ConversationActivity", {
      messageId: second.receipt.id,
      deploymentId,
      threadId: conversationId,
      turnKey: `turn:run:${second.runId}`,
    });
    expect(harness.scrollToIndex).toHaveBeenCalledTimes(1);
    expect(harness.scrollToIndex).toHaveBeenCalledWith(expect.objectContaining({ index: 4 }));
  });

  it("goes to the reply after a message that joined once the approval was answered", async () => {
    const joined = joinedExchange("Plan the trip", "Also book the hotel", "Booked both.");
    const host = fakeHost(
      snapshotFor({ entries: joined.entries, run: null, threadId: conversationId }),
    );
    await mount(host, conversationId, { requestId: joined.receipt.requestId });

    // Named by the stretch that holds the answer, which the reply going on never renames.
    expect(harness.navigate).toHaveBeenCalledWith("ConversationActivity", {
      messageId: joined.receipt.id,
      deploymentId,
      threadId: conversationId,
      turnKey: `turn:run:${joined.runId}`,
    });
    // The question, the added message, then the reply.
    expect(harness.scrollToIndex).toHaveBeenCalledTimes(1);
    expect(harness.scrollToIndex).toHaveBeenCalledWith(expect.objectContaining({ index: 2 }));
  });

  it("opens only the Activity while its reply has no row yet, and never pages history for it", async () => {
    const runId = createId("run");
    const ask = said("Send Maya the agenda", runId);
    const receipt = answered(runId);
    const host = fakeHost(
      snapshotFor({
        earlier: true,
        entries: [ask, ran(runId, { status: "waiting" }), thought(runId, "Drafting."), receipt],
        requests: [approval(runId, "Copy Sam too?")],
        run: { id: runId, status: "waiting" },
        threadId: conversationId,
      }),
    );
    const { container } = await mount(host, conversationId, { requestId: receipt.requestId });

    expect(rows(container).map(({ key }) => key)).toEqual([ask.id]);
    expect(container.querySelector('[aria-label="Docked request"]')?.textContent).toBe(
      "Copy Sam too?",
    );
    expect(harness.navigate).toHaveBeenCalledTimes(1);
    expect(harness.navigate).toHaveBeenCalledWith("ConversationActivity", {
      messageId: receipt.id,
      deploymentId,
      threadId: conversationId,
      turnKey: `turn:run:${runId}`,
    });
    expect(harness.scrollToIndex).not.toHaveBeenCalled();
    expect(host.loadEarlierTranscript).not.toHaveBeenCalled();
  });

  it("offers to try an answer's link again when reading around its receipt fails on the way", async () => {
    const first = joinedExchange("Plan the trip", "Also book the hotel", "Booked both.");
    const second = exchange("Send Maya the agenda", "Sent it.");
    const host = fakeHost(
      snapshotFor({ earlier: true, entries: second.entries, run: null, threadId: conversationId }),
    );
    host.holdEarlier(
      snapshotFor({
        earlier: true,
        entries: [...first.entries, ...second.entries],
        run: null,
        threadId: conversationId,
      }),
    );
    host.loadEarlierTranscript.mockImplementationOnce(async () => {
      throw new TypeError("The connection was lost.");
    });
    const { container } = await mount(host, conversationId, {
      requestId: first.receipt.requestId,
    });
    await settle();
    expect(host.loadEarlierTranscript).toHaveBeenCalledTimes(1);
    await press(container, "Try again");
    await settle();
    expect(host.loadEarlierTranscript).toHaveBeenCalledTimes(2);
    expect(harness.navigate).toHaveBeenCalledWith(
      "ConversationActivity",
      expect.objectContaining({ messageId: first.receipt.id }),
    );
  });

  it("extends history backward to an answer's receipt on an earlier page while staying tail-anchored", async () => {
    const first = joinedExchange("Plan the trip", "Also book the hotel", "Booked both.");
    const second = exchange("Send Maya the agenda", "Sent it.");
    const host = fakeHost(
      snapshotFor({ earlier: true, entries: second.entries, run: null, threadId: conversationId }),
    );
    host.holdEarlier(
      snapshotFor({
        earlier: true,
        entries: [...first.entries, ...second.entries],
        run: null,
        threadId: conversationId,
      }),
    );
    await mount(host, conversationId, { requestId: first.receipt.requestId });

    expect(host.loadEarlierTranscript).toHaveBeenCalledTimes(1);
    expect(host.loadEarlierTranscript).toHaveBeenCalledWith(conversationId, {
      throughItemId: `request:${first.receipt.requestId}`,
    });
    expect(harness.navigate).toHaveBeenCalledWith("ConversationActivity", {
      messageId: first.receipt.id,
      deploymentId,
      threadId: conversationId,
      turnKey: `turn:run:${first.runId}`,
    });
    expect(harness.scrollToIndex).toHaveBeenCalledTimes(1);
    expect(harness.scrollToIndex).toHaveBeenCalledWith(expect.objectContaining({ index: 2 }));
  });

  it.each(["onScrollEndDrag", "onTouchCancel"] as const)(
    "holds a delayed receipt through an active drag until %s",
    async (endDrag) => {
      const first = joinedExchange("Plan the trip", "Also book the hotel", "Booked both.");
      const second = exchange("Send Maya the agenda", "Sent it.");
      const host = fakeHost(
        snapshotFor({
          earlier: true,
          entries: second.entries,
          run: null,
          threadId: conversationId,
        }),
      );
      host.holdEarlier(
        snapshotFor({
          entries: [...first.entries, ...second.entries],
          run: null,
          threadId: conversationId,
        }),
      );
      const release = Promise.withResolvers<void>();
      const loadEarlier = host.loadEarlierTranscript.getMockImplementation()!;
      host.loadEarlierTranscript.mockImplementationOnce(async (...args) => {
        await release.promise;
        return loadEarlier(...args);
      });
      await mount(host, conversationId, { requestId: first.receipt.requestId });
      expect(host.loadEarlierTranscript).toHaveBeenCalledTimes(1);
      act(() => harness.list?.onScrollBeginDrag?.());
      release.resolve();
      await settle();
      expect(harness.scrollToIndex).not.toHaveBeenCalled();
      expect(harness.navigate).not.toHaveBeenCalled();

      act(() => harness.list?.[endDrag]?.());
      expect(harness.scrollToIndex).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ index: 2 }),
      );
      expect(harness.navigate).toHaveBeenCalledExactlyOnceWith(
        "ConversationActivity",
        expect.objectContaining({ messageId: first.receipt.id }),
      );
      act(() => harness.list?.[endDrag]?.());
      expect(harness.scrollToIndex).toHaveBeenCalledTimes(1);
    },
  );

  it("leaves an approval still waiting in the composer, and moves nothing once it is answered", async () => {
    const runId = createId("run");
    const ask = said("Send Maya the agenda", runId);
    const drafting = thought(runId, "Drafting the email.");
    const request = approval(runId, "Send the note to Maya?");
    const host = fakeHost(
      snapshotFor({
        earlier: true,
        entries: [ask, ran(runId, { status: "waiting" }), drafting],
        requests: [request],
        run: { id: runId, status: "waiting" },
        threadId: conversationId,
      }),
    );
    const { container } = await mount(host, conversationId, { requestId: request.id });

    expect(container.querySelector('[aria-label="Docked request"]')?.textContent).toBe(
      "Send the note to Maya?",
    );
    // Answered, here or anywhere: its record lands in the reply's steps.
    host.move(
      snapshotFor({
        earlier: true,
        entries: [
          ask,
          ran(runId),
          drafting,
          { ...answered(runId), id: `request:${request.id}`, requestId: request.id },
        ],
        run: { id: runId, status: "running" },
        threadId: conversationId,
      }),
    );
    await settle();

    expect(container.querySelector('[aria-label="Docked request"]')).toBeNull();
    expect(harness.navigate).not.toHaveBeenCalled();
    expect(harness.scrollToIndex).not.toHaveBeenCalled();
    expect(host.loadEarlierTranscript).not.toHaveBeenCalled();
  });

  it("brings a task to the turn holding the answer, with nothing opened over it", async () => {
    const runA = createId("run");
    const runB = createId("run");
    const receipt = answered(runB, "Push to main?");
    const host = fakeHost(
      snapshotFor({
        entries: [
          said("Audit the repo", runA),
          ran(runA, { status: "completed" }),
          command(runA, "git status"),
          said("Now fix what you found", runB),
          ran(runB, { status: "completed" }),
          receipt,
          command(runB, "git push"),
        ],
        run: null,
        threadId: workId,
      }),
    );
    const { container } = await mount(host, workId, { requestId: receipt.requestId });

    expect(harness.navigate).not.toHaveBeenCalled();
    expect(harness.scrollToIndex).toHaveBeenCalledTimes(1);
    expect(harness.scrollToIndex).toHaveBeenCalledWith(expect.objectContaining({ index: 3 }));
    expect(text(container)).toContain("Push to main?");
  });
});

describe("surfaces belonging to one reply", () => {
  it("keeps each reply's apps and phones across joined stretches", async () => {
    const threadId = conversationId;
    const runId = createId("run");
    const ask = said("Use my notes and phone", runId);
    const joinedFirst = said("Keep the recipes", runId);
    const first = wrote("Your notes are filed.", runId, threadId);
    const joinedSecond = said("Include tomorrow", runId);
    const second = wrote("Your calendar is updated.", runId, threadId);
    const notes = clickingInNotes(runId, false);
    const calendar: ToolEntry = {
      ...notes,
      id: `tool:${runId}:calendar`,
      callId: `call-calendar-${runId}`,
      integration: {
        account: "This computer",
        computerApp: {
          app: "Calendar",
          bundleId: "com.apple.iCal",
          computer: "Mac mini",
          runnerId: DeviceIdSchema.parse(createId("runner")),
        },
        effect: "write",
        integration: "Computer use",
        operation: { name: "act", title: "Act" },
      },
    };
    const phone = (computer: string): ToolEntry => ({
      ...notes,
      id: `tool:${runId}:${computer}`,
      callId: `call-${computer}-${runId}`,
      integration: {
        account: "This computer",
        computerApp: null,
        phone: { computer, runnerId: DeviceIdSchema.parse(createId("runner")) },
        effect: "write",
        integration: "Computer use",
        operation: { name: "act", title: "Act" },
      },
    });
    const firstWork = [notes, phone("First phone"), joinedFirst, first];
    const initial: TranscriptFixtureSnapshot = {
      ...snapshotFor({
        entries: [ask, ran(runId, { replyMessageId: first.id, status: "completed" }), ...firstWork],
        machines: [],
        run: null,
        threadId,
      }),
      // None of the places it used is still a tab.
      tabs: tabStoreFixture([]),
      browserUses: [
        {
          sessionId: "reply-browser",
          threadId,
          runId,
          tabId: "reply-page",
          firstUsedAt: at,
          lastUsedAt: at,
          pageTitle: "Shared page",
          pageSite: "https://example.com",
        },
      ],
    };
    const host = fakeHost(initial);
    const { container } = await mount(host, threadId);
    /** What the reply's one pill hands its sheet. */
    const listedFor = (reply: MessageEntry): string[] => {
      const row = [...container.querySelectorAll<HTMLElement>("[data-row]")].find((item) =>
        item.textContent?.includes(reply.body),
      );
      if (!row) throw new Error(`Missing reply: ${reply.body}`);
      harness.navigate.mockClear();
      const pill = row.querySelector<HTMLElement>('[aria-label="1 page, 1 app, 1 phone used"]')!;
      act(() => pill.click());
      const [screen, { places }] = harness.navigate.mock.calls[0]! as [
        string,
        { places: readonly NamedPlace[] },
      ];
      expect(screen).toBe("ReplyPlaces");
      return places.map((place) => placeWords(place));
    };
    expect(listedFor(first)).toEqual([
      "Shared page, example.com, closed",
      "Notes, finished",
      "First phone, finished",
    ]);

    const secondRunId = createId("run");
    const secondAsk = said("Check Friday", secondRunId);
    const secondCalendar = { ...calendar, runId: secondRunId };
    const secondPhone = { ...phone("Second phone"), runId: secondRunId };
    const secondJoined = { ...joinedSecond, runId: secondRunId };
    const secondReply = { ...second, runId: secondRunId };
    host.move({
      ...initial,
      browserUses: [
        ...initial.browserUses,
        {
          sessionId: "reply-browser-2",
          threadId,
          runId: secondRunId,
          tabId: "reply-page",
          firstUsedAt: at,
          lastUsedAt: at,
          pageTitle: "Shared page",
          pageSite: "https://example.com",
        },
      ],
      transcripts: {
        ...initial.transcripts,
        [threadId]: [
          ask,
          ran(runId, {
            replyMessageId: first.id,
            status: "completed",
          }),
          ...firstWork,
          secondAsk,
          ran(secondRunId, {
            replyMessageId: secondReply.id,
            status: "completed",
          }),
          secondCalendar,
          secondPhone,
          secondJoined,
          secondReply,
        ],
      },
    });
    await settle();

    expect(listedFor(first)).toEqual([
      "Shared page, example.com, closed",
      "Notes, finished",
      "First phone, finished",
    ]);
    expect(listedFor(second)).toEqual([
      "Shared page, example.com, closed",
      "Calendar, finished",
      "Second phone, finished",
    ]);
  });
});

describe("a reply at work on a Mac", () => {
  /** The person asked, Opensteer began clicking in Notes, and the person said more while it did. */
  function joinedWhileClicking() {
    const runId = createId("run");
    const ask = said("Tidy my notes", runId);
    const more = said("Keep the recipes", runId);
    const entries: TranscriptEntry[] = [ask, ran(runId), clickingInNotes(runId, true), more];
    return { ask, entries, more, runId };
  }
  const closed = (reply: ReturnType<typeof joinedWhileClicking>) => [
    { key: reply.ask.id, top: "0" },
    { key: reply.more.id, top: "4" },
    { key: `turn:after:${reply.more.id}`, top: "10" },
  ];

  it("leaves no row for work on a Mac this reader is not shown", async () => {
    const reply = joinedWhileClicking();
    for (const machines of [
      // The session has ended, been swept or stopped elsewhere.
      macs(sessions([])),
      // The Mac went offline: its last report is nobody's to stop.
      macs({ ...sessions([notesSession(reply.runId)]), status: "offline" }),
      // Someone else's Mac: only its owner is shown its sessions.
      macs(null),
    ]) {
      const host = fakeHost(
        snapshotFor({
          entries: reply.entries,
          machines,
          run: { id: reply.runId, status: "running" },
          threadId: conversationId,
        }),
      );
      const { container } = await mount(host, conversationId);
      expect(rows(container)).toEqual(closed(reply));
    }
  });

  it("keeps a silent automatic turn's pending and confirmed computer Stop", async () => {
    const runId = createId("run");
    const entry = ran(runId, { startedBy: { kind: "platform", cause: "assignment-result" } });
    const working = (stopping: boolean, active: boolean) =>
      snapshotFor({
        entries: [{ ...entry, stopping }, clickingInNotes(runId, false)],
        machines: macs(sessions(active ? [notesSession(runId)] : [])),
        run: { id: runId, status: "running" },
        threadId: conversationId,
      });
    const host = fakeHost(working(false, true));
    const { container } = await mount(host, conversationId);
    let finish: (() => void) | undefined;
    host.stopComputerSession.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      return { ok: true, data: {} };
    });
    await press(container, "Stop using Mac");
    host.move(working(true, false));
    await settle();
    expect(container.textContent).toContain("Stopping");
    await act(async () => {
      finish?.();
    });
    await settle();
    expect(container.textContent).toContain("Stopped using Mac mini");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 3100));
    });
    await settle();
    expect(container.textContent).not.toContain("Stopped using Mac mini");
  }, 10000);

  it("keeps the reader's own Mac's line with Stop, then the Stop it leaves for three seconds, then closes the gap", async () => {
    const reply = joinedWhileClicking();
    const working = (machines: readonly MachineSummary[]) =>
      snapshotFor({
        entries: reply.entries,
        machines,
        run: { id: reply.runId, status: "running" },
        threadId: conversationId,
      });
    const session = notesSession(reply.runId);
    const host = fakeHost(working(macs(sessions([session]))));
    const { container } = await mount(host, conversationId);

    // A turn straight after the message that started its Run is drawn under that message's place.
    const lineRow = `turn:after:${reply.ask.id}`;
    expect(rows(container)).toEqual([
      { key: reply.ask.id, top: "0" },
      { key: lineRow, top: "10" },
      { key: reply.more.id, top: "10" },
      { key: `turn:after:${reply.more.id}`, top: "10" },
    ]);
    const line = () => container.querySelector(`[data-row="${lineRow}"]`)?.textContent ?? "";
    expect(line()).toContain("On Mac mini");
    // While the reply works, its app is reached from the conversation's header,
    // not from a chip or a Watch on the line.
    expect(hasButton(container, "Watch")).toBe(false);
    expect(hasButton(container, "Notes")).toBe(false);

    await press(container, "Stop using Mac");
    expect(host.stopComputerSession).toHaveBeenCalledWith({ sessionId: session.sessionId });
    // The Host took the Mac back: the session leaves the list, and the line says so.
    host.move(working(macs(sessions([]))));
    await settle();
    expect(rows(container).map(({ key }) => key)).toContain(lineRow);
    expect(line()).toContain("Stopped using Mac mini");

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 3_100));
    });
    await settle();
    expect(rows(container)).toEqual(closed(reply));
  }, 10_000);

  it("draws background work on the reader's Mac under its direct message, and nothing for it when not shown or not live", async () => {
    const runId = createId("run");
    const ask = said("File my receipts as they come in", runId);
    const answer: MessageEntry = { ...wrote("I'll keep filing them.", runId), direct: true };
    const filing = clickingInNotes(runId, false);
    const entries: TranscriptEntry[] = [ask, ran(runId, { background: true }), answer, filing];
    const background = (machines: readonly MachineSummary[], offline = false) =>
      snapshotFor({
        entries,
        machines,
        offline,
        run: { id: runId, status: "running" },
        work: { ...idleTaskWork, phase: "background" },
        threadId: conversationId,
      });

    const shown = await mount(
      fakeHost(background(macs(sessions([notesSession(runId)])))),
      conversationId,
    );
    expect(rows(shown.container).map(({ key }) => key)).toEqual([
      ask.id,
      answer.id,
      `turn:after:${answer.id}`,
      "working",
    ]);
    expect(
      shown.container.querySelector(`[data-row="turn:after:${answer.id}"]`)?.textContent,
    ).toContain("On Mac mini");

    for (const snapshot of [
      background(macs(sessions([]))),
      background(macs(sessions([notesSession(runId)])), true),
    ]) {
      const { container } = await mount(fakeHost(snapshot), conversationId);
      expect(rows(container).map(({ key }) => key)).toEqual([ask.id, answer.id, "working"]);
    }
  });
});

describe("a conversation's own title in its bar", () => {
  it("keeps the conversation's name plain, whatever the connection", async () => {
    const chat = chatAtWork();
    const host = fakeHost({
      ...snapshotFor({
        entries: chat.entries,
        run: { id: chat.runB, status: "running" },
        threadId: conversationId,
      }),
      connection: "offline",
    });
    const { container } = await mount(host, conversationId, { header: true });

    expect(text(container)).toContain(conversationTitle);
    expect(hasButton(container, conversationTitle)).toBe(false);
    expect(hasButton(container, "Try again")).toBe(false);
  });

  // Ways the conversation's actions can go missing: its title answers a tap
  // with nothing, or moving them to the title strands them beside a page,
  // where there is no title; or they appear twice where there is one.
  it("offers Find in the title, which a page beside it keeps, and never on the composer", async () => {
    const host = fakeHost(snapshotFor({ entries: [], run: null, threadId: conversationId }));
    const chat = await mount(host, conversationId, { header: true });
    const named = (name: string) =>
      [...chat.container.querySelectorAll("button")].filter(
        (candidate) => candidate.textContent === name,
      );
    expect(named("Find…")).toHaveLength(1);

    await press(chat.container, "Find…");
    expect(harness.navigate).toHaveBeenCalledWith("ThreadFind", {
      deploymentId,
      threadId: conversationId,
    });

    const beside = await mount(
      fakeHost(snapshotFor({ entries: [], run: null, threadId: workId })),
      workId,
      { withPage: { page: null, showTab: null } },
    );
    expect(hasButton(beside.container, "Find…")).toBe(false);
  });

  it("gives a lost connection no line of its own on a docked Request", async () => {
    const runId = createId("run");
    const host = fakeHost({
      ...snapshotFor({
        entries: [],
        requests: [approval(runId, "Continue?")],
        run: { id: runId, status: "waiting" },
        threadId: workId,
      }),
      connection: "offline",
    });
    const { container } = await mount(host, workId);

    const docked = container.querySelector('[aria-label="Docked request"]');
    expect(docked?.textContent).toBe("Continue?");
    expect(docked?.getAttribute("data-reason")).toBeNull();
  });

  it("keeps a task's name plain", async () => {
    const host = fakeHost(snapshotFor({ entries: [], run: null, threadId: workId }));
    const { container } = await mount(host, workId, { header: true });

    const title = base.threads.find(({ id }) => id === workId)?.title ?? "";
    expect(text(container)).toContain(title);
    expect(hasButton(container, title)).toBe(false);
  });
});

describe("the bar over a conversation", () => {
  // At rest against the scroll edge, iOS gives the bar the large style's
  // ground when one is set. Under a conversation's transparent bar that ground
  // hides what scrolls under it, drops the pre-glass blur, and on iPhone Duo's
  // front screen leaves a strip of the conversation showing above the bar.
  it("keeps the same see-through bar at rest against the scroll edge", async () => {
    const host = fakeHost(snapshotFor({ entries: [], run: null, threadId: conversationId }));
    const options: Record<string, unknown> = { ...stackScreenOptions };
    harness.setOptions = (next) => Object.assign(options, next);
    function Bar(): ReactNode {
      useThreadHeader({
        deploymentId,
        fallbackTitle: conversationTitle,
        header: null,
        hostClient: host.client,
        threadId: conversationId,
      });
      return null;
    }
    const root = createRoot(document.body.appendChild(document.createElement("div")));
    roots.push(root);
    await act(async () => root.render(<Bar />));

    expect(options).toMatchObject({
      headerStyle: { backgroundColor: "transparent" },
      headerTransparent: true,
    });
    expect(options).not.toHaveProperty("headerLargeStyle");
  });
});

describe("a phone carrying a steering decision from the previous release", () => {
  const chatKey = `${deploymentId}:${userId}:${conversationId}`;
  const held = {
    createdAt: at,
    draftText: "Use the staging list instead",
    idempotencyKey: "request:held",
    messageIdempotencyKey: "message:held",
    optionId: "reject",
    requestId: "req_0192f4a1-4444-4000-8000-000000000004",
    text: "Use the staging list instead",
    threadId: conversationId,
    userId,
  };

  function previousRelease(): MemoryPrivateFilesystem {
    const files = new MemoryPrivateFilesystem();
    files.put(
      "/private/drafts-v3.json",
      JSON.stringify({
        drafts: { [chatKey]: { text: held.draftText, updatedAt: at, userId } },
        pending: {},
        pendingSteers: { [chatKey]: held },
        schemaVersion: 3,
      }),
    );
    return files;
  }

  it("keeps a previous release's steering words for review without repeating its approval", async () => {
    const chat = chatAtWork();
    // The decision was acknowledged before the upgrade: the Host refuses to take it again.
    const host = fakeHost(
      snapshotFor({ entries: chat.entries.slice(0, 6), run: null, threadId: conversationId }),
    );
    host.dispatch.mockImplementation(async (command: { readonly type: string }) => {
      if (command.type === "request.respond") {
        throw new HostClientRequestError({
          code: "conflict",
          message: "This request is no longer pending.",
          status: 409,
        });
      }
      return { type: command.type, message: { id: createId("message"), threadId: workId } };
    });
    const { container } = await mount(host, conversationId, { files: previousRelease() });

    expect(host.dispatch).not.toHaveBeenCalled();
    expect(container.querySelector('[aria-label="Message"]')).not.toBeNull();

    await type(container, "Message", "One more thing");
    expect(button(container, "Send message").disabled).toBe(false);
  });

  it("keeps words saved beside files and a quote with them, sends nothing on its own, then sends all of it once", async () => {
    const chat = chatAtWork();
    const quote = {
      attribution: "Opensteer",
      excerpt: "Design review at 2:00.",
      messageId: chat.replyA.id,
    };
    const file = {
      attachmentId: "att_0192f4a1-5555-4000-8000-000000000005",
      expiresAt: null,
      localUri: null,
      mediaType: "application/pdf",
      name: "agenda.pdf",
      sizeBytes: 2048,
      status: "ready",
    };
    const files = new MemoryPrivateFilesystem();
    files.put(
      "/private/drafts-v3.json",
      JSON.stringify({
        drafts: {
          [chatKey]: { attachments: [file], quote, text: held.draftText, updatedAt: at, userId },
        },
        pending: {},
        pendingSteers: { [chatKey]: held },
        schemaVersion: 3,
      }),
    );
    const host = fakeHost(
      snapshotFor({ entries: chat.entries.slice(0, 6), run: null, threadId: conversationId }),
    );
    const { container, drafts } = await mount(host, conversationId, { files });

    // Nothing leaves the phone by itself, and the draft is whole.
    expect(host.dispatch).not.toHaveBeenCalled();
    expect(
      container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')?.value,
    ).toBe(held.draftText);
    expect(container.querySelector('[aria-label^="Replying to "]')?.textContent).toContain(
      quote.attribution,
    );
    expect(drafts.readDraft(deploymentId, userId, conversationId)?.attachments).toEqual([file]);

    await press(container, "Send message");
    expect(host.dispatch.mock.calls.map(([command]) => command)).toEqual([
      expect.objectContaining({
        content: [
          { text: held.text, type: "text" },
          {
            artifactId: file.attachmentId,
            mediaType: file.mediaType,
            name: file.name,
            sizeBytes: file.sizeBytes,
            type: "artifact",
          },
        ],
        delivery: "auto",
        quotedMessageId: quote.messageId,
        threadId: conversationId,
        type: "thread.sendMessage",
      }),
    ]);
  });

  it("leaves an approval still waiting where it is, to be answered with its buttons", async () => {
    const chat = chatAtWork();
    const approval = {
      callId: "call-approval",
      cancellationReason: null,
      createdAt: at,
      id: held.requestId,
      kind: "harness.approval",
      mode: "live",
      originatingOccurrenceId: null,
      originatingRunId: chat.runB,
      originatingThreadId: conversationId,
      payload: { kind: "harness.approval" },
      presentation: {
        kind: "choice",
        options: [
          { hint: "allow-once", id: "allow", label: "Allow once" },
          { hint: "reject-once", id: "reject", label: "Reject" },
        ],
        title: "Send the note to Maya?",
      },
      requestedBy: userId,
      requiredActor: "requester",
      resolvedAt: null,
      resolvedBy: null,
      response: null,
      status: "pending",
    } as Request;
    const host = fakeHost(
      snapshotFor({
        entries: chat.entries,
        requests: [approval],
        run: { id: chat.runB, status: "waiting" },
        threadId: conversationId,
      }),
    );
    const { container } = await mount(host, conversationId, { files: previousRelease() });

    expect(sent(host.dispatch)).toEqual([]);
    expect(container.querySelector('[aria-label="Docked request"]')).not.toBeNull();
  });
});

describe("a task", () => {
  function taskAtWork() {
    const runId = createId("run");
    const ask = said("Reconcile August", runId);
    const note = wrote("Opening the statements.", runId, workId);
    const entries: TranscriptEntry[] = [
      ask,
      ran(runId),
      note,
      command(runId, "open statements", true),
    ];
    return { entries, note, runId };
  }

  it("opens queued and sent artifacts with the pane's attachment reader", async () => {
    const attachment = {
      artifactId: createId("attachment"),
      mediaType: "text/plain",
      name: "notes.txt",
      sizeBytes: 5,
      type: "artifact" as const,
    };
    const waiting = { ...said("Read these notes", null), attachments: [attachment] };
    const sent = {
      ...said("Earlier notes", null),
      attachments: [{ ...attachment, artifactId: createId("attachment"), name: "earlier.txt" }],
    };
    const host = fakeHost(
      snapshotFor({
        entries: [sent],
        queue: [
          {
            ...waitingInput(waiting, workId),
            message: { ...waitingInput(waiting, workId).message, content: [attachment] },
          },
        ],
        run: null,
        threadId: workId,
      }),
    );
    const read = vi.spyOn(host.client, "readAttachment").mockResolvedValue(new Blob(["notes"]));
    const { container } = await mount(host, workId);
    await press(container, "notes.txt, TXT · 5 B");
    await press(container, "earlier.txt, TXT · 5 B");
    expect(read.mock.calls).toEqual([[attachment.artifactId], [sent.attachments[0]!.artifactId]]);
  });

  it("opens a settled task's intermediate message from a link", async () => {
    const task = taskAtWork();
    const answer = wrote("The statements reconcile.", task.runId, workId);
    const entries = task.entries.map((entry) =>
      entry.kind === "run"
        ? { ...entry, replyMessageId: answer.id, status: "completed" as const }
        : entry.kind === "tool"
          ? { ...entry, state: "done" as const }
          : entry,
    );
    const host = fakeHost(
      snapshotFor({
        entries: [
          ...entries,
          ...Array.from({ length: 35 }, (_, i) => wrote(`Later ${i}`, task.runId, workId)),
          answer,
        ],
        run: null,
        threadId: workId,
      }),
    );
    const { container } = await mount(host, workId, { messageId: task.note.id });
    expect(text(container)).toContain(task.note.body);
    expect(text(container)).toContain(answer.body);
    expect(container.querySelector('[aria-expanded="true"]')).not.toBeNull();
    expect(harness.scrollToIndex).toHaveBeenCalledTimes(1);
    expect(harness.navigate).not.toHaveBeenCalled();
  });

  it.each([
    ["at the old end", 1000, 1000, 0, "follow"],
    ["cancelled", 1000, null, 0, "follow"],
    ["reading back", 950, 950, 0, "stay"],
    ["at the new end", 1150, 1150, 0, "there"],
    ["last move up at release", 1000, 950, 0, "stay"],
    ["upward fling at release", 1000, 950, -0.7, "stay"],
    ["upward fling before the next scroll", 1000, 1000, -0.7, "stay"],
    ["reached the new end at release", 1000, 1150, 0, "there"],
    ["still moving down", 1000, 1100, 0.7, "follow"],
  ] as const)(
    "follows a reply that finishes during a drag only if still needed (%s)",
    async (_case, sampledY, releaseY, velocity, expected) => {
      const runId = createId("run");
      const answer = wrote(
        "| Day | Total |\n|---|---|\n" + "| Monday | 12 |\n".repeat(30),
        runId,
        workId,
      );
      const host = fakeHost(
        snapshotFor({
          entries: [ran(runId), { ...answer, streaming: true }],
          run: { id: runId, status: "running" },
          threadId: workId,
        }),
      );
      const { container } = await mount(host, workId);
      const list = () => harness.list!;
      const metrics = (y: number, height: number) => ({
        contentOffset: { x: 0, y },
        contentSize: { height, width: 390 },
        layoutMeasurement: { height: 600, width: 390 },
      });
      const scroll = (y: number, height: number) =>
        list().onScroll?.({ nativeEvent: metrics(y, height) });
      act(() => {
        list().onLayout?.({ nativeEvent: { layout: { height: 600, width: 390 } } });
        list().onContentSizeChange?.(390, 1600);
        list().onScrollBeginDrag?.();
        scroll(700, 1600);
        scroll(1000, 1600);
      });
      harness.scrollToOffset.mockClear();
      const final = { ...answer, body: answer.body + "| Tuesday | 18 |\n\nThe total is 378." };
      await act(async () =>
        host.move(
          snapshotFor({
            entries: [ran(runId, { replyMessageId: answer.id, status: "completed" }), final],
            run: null,
            threadId: workId,
          }),
        ),
      );
      expect(text(container)).toContain("The total is 378.");
      act(() => {
        list().onContentSizeChange?.(390, 1750);
        if (sampledY !== 1000) scroll(sampledY, 1750);
      });
      expect(harness.scrollToOffset).not.toHaveBeenCalled();
      act(() => {
        if (releaseY === null) list().onTouchCancel?.();
        else
          list().onScrollEndDrag?.({
            nativeEvent: { ...metrics(releaseY, 1750), velocity: { x: 0, y: velocity } },
          });
      });
      if (expected === "follow")
        expect(harness.scrollToOffset).toHaveBeenCalledExactlyOnceWith({
          animated: false,
          offset: 1150,
        });
      else expect(harness.scrollToOffset).not.toHaveBeenCalled();
      expect(hasButton(container, "Jump to latest")).toBe(expected === "stay");
    },
  );

  it.each([
    ["ios", [1030, 1015, 1000], -1, 501, "read back"],
    ["android", [999], 0.125, undefined, "read back"],
    ["ios", [970, 990, 1000], 0.7, 1000, "follow"],
    ["android", [970, 990, 1000], -0.7, undefined, "follow"],
    ["ios", [1020, 1030], 0, 1000, "follow"],
    ["android", [999], 0, undefined, "follow"],
  ] as const)(
    "respects a flick when a reply first grows during momentum (%s, %s, velocity %s)",
    async (os, samples, velocity, target, intent) => {
      const runId = createId("run");
      const answer = wrote(
        "August transactions\n\n" + "Payment received.\n\n".repeat(40),
        runId,
        workId,
      );
      const reply = (body: string) =>
        snapshotFor({
          entries: [ran(runId), { ...answer, body, streaming: true }],
          run: { id: runId, status: "running" },
          threadId: workId,
        });
      const host = fakeHost(reply(answer.body));
      const { container } = await mount(host, workId);
      const list = () => harness.list!;
      const metrics = (y: number) => ({
        contentOffset: { x: 0, y },
        contentSize: { height: 1600, width: 390 },
        layoutMeasurement: { height: 600, width: 390 },
      });
      const { Platform } = await import("react-native");
      const previous = Platform.OS;
      try {
        Object.assign(Platform, { OS: os });
        act(() => {
          list().onLayout?.({ nativeEvent: { layout: metrics(1000).layoutMeasurement } });
          list().onContentSizeChange?.(390, 1600);
          list().onScroll?.({ nativeEvent: metrics(1000) });
        });
        harness.scrollToOffset.mockClear();
        // The reader may still be within a point of the foot when they flick back.
        // On iOS, distinguish a reversal from a bounce that only returns to the foot.
        act(() => {
          list().onScrollBeginDrag?.();
          for (const y of samples) list().onScroll?.({ nativeEvent: metrics(y) });
          list().onScrollEndDrag?.({
            nativeEvent: {
              ...metrics(samples.at(-1)!),
              velocity: { x: 0, y: velocity },
              ...(target !== undefined && { targetContentOffset: { x: 0, y: target } }),
            },
          });
          list().onMomentumScrollBegin?.();
        });
        expect(harness.scrollToOffset).not.toHaveBeenCalled();
        // The next layout arrives before the first frame away. Pinning to 1250
        // would take the first 250 points of the reader's screen out of view.
        await act(async () => host.move(reply(answer.body + "Refund issued.\n\n".repeat(7))));
        expect(text(container)).toContain("Refund issued.");
        act(() => list().onContentSizeChange?.(390, 1850));
        if (intent === "read back") expect(harness.scrollToOffset).not.toHaveBeenCalled();
        else
          expect(harness.scrollToOffset).toHaveBeenCalledExactlyOnceWith({
            animated: false,
            offset: 1250,
          });
        expect(hasButton(container, "Jump to latest")).toBe(intent === "read back");
      } finally {
        Object.assign(Platform, { OS: previous });
      }
    },
  );

  it("keeps the tail pinned when a live task settles and folds", async () => {
    const task = taskAtWork();
    const answer = wrote("The statements reconcile.", task.runId, workId);
    const host = fakeHost(
      snapshotFor({
        entries: [...task.entries, answer],
        run: { id: task.runId, status: "running" },
        threadId: workId,
      }),
    );
    const { container } = await mount(host, workId);
    expect(text(container)).toContain(task.note.body);
    expect(container.querySelector('[aria-expanded="true"]')).not.toBeNull();
    act(() => {
      harness.list!.onLayout?.({ nativeEvent: { layout: { height: 600, width: 390 } } });
      harness.list!.onContentSizeChange?.(390, 1600);
    });
    const settled = task.entries.map((entry) =>
      entry.kind === "run"
        ? { ...entry, replyMessageId: answer.id, status: "completed" as const }
        : entry.kind === "tool"
          ? { ...entry, state: "done" as const }
          : entry,
    );
    await act(async () =>
      host.move(snapshotFor({ entries: [...settled, answer], run: null, threadId: workId })),
    );
    expect(text(container)).not.toContain(task.note.body);
    expect(text(container)).toContain(answer.body);
    expect(container.querySelector('[aria-expanded="false"]')).not.toBeNull();
    harness.scrollToOffset.mockClear();
    act(() => harness.list!.onContentSizeChange?.(390, 800));
    expect(harness.scrollToOffset).toHaveBeenLastCalledWith({ animated: false, offset: 200 });
  });

  it("shows queued bubbles after the transcript with actions, its steps and its own Stop", async () => {
    const task = taskAtWork();
    const waiting = said("Include the card fees", null);
    const host = fakeHost(
      snapshotFor({
        entries: [...task.entries, waiting],
        queue: [waitingInput(waiting, workId)],
        run: { id: task.runId, status: "running" },
        threadId: workId,
      }),
    );
    const { container, headers } = await mount(host, workId);

    const tray = container.querySelector('[aria-label="Queued messages"]');
    expect(tray?.textContent).toContain("Up next");
    expect(tray?.textContent).toContain(waiting.body);
    for (const control of ["Steer", "Edit", "Remove"]) {
      expect(hasButton(container, control)).toBe(true);
    }
    expect(text(container)).toContain(task.note.body);
    expect(
      container.querySelector(
        'button[aria-description="Hides this reply\'s steps"][aria-expanded="true"]',
      ),
    ).not.toBeNull();
    expect(button(container, "Stop the task").dataset["kind"]).toBe("stop");
    expect(hasButton(container, "Stop the reply")).toBe(false);
    expect(headers.at(-1)?.title).toBe(base.threads.find(({ id }) => id === workId)?.title);
  });

  it("queues on a held Send, and Stop takes its place", async () => {
    const task = taskAtWork();
    const host = fakeHost(
      snapshotFor({
        entries: task.entries,
        run: { id: task.runId, status: "running" },
        threadId: workId,
      }),
    );
    const { container } = await mount(host, workId);
    await type(container, "Message", "Then the fees");
    const held = button(container, "Send message");
    await act(async () => {
      held.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
    });
    await settle();
    expect(host.dispatch.mock.calls.map(([command]) => command)).toContainEqual(
      expect.objectContaining({ delivery: "queue", type: "thread.sendMessage" }),
    );
    // The same button, so the press that queued still ends on it (`ComposerAction` ignores that).
    expect(button(container, "Stop the task")).toBe(held);
  });

  it.each([false, true])(
    "stops a parent with delegated work and own Run active: %s",
    async (active) => {
      const task = taskAtWork();
      const work = { ...idleTaskWork, tasks: { ...idleTaskWork.tasks, working: 2 } };
      const host = fakeHost(
        snapshotFor({
          entries: active ? task.entries : [],
          run: active ? { id: task.runId, status: "running" } : null,
          threadId: workId,
          work,
        }),
      );
      const { container } = await mount(host, workId);
      expect(text(container)).toContain("Waiting on 2 tasks");
      await press(container, "Stop the task");
      expect(host.stopTask).toHaveBeenCalledExactlyOnceWith(workId);
      expect(host.stopRun).not.toHaveBeenCalled();
    },
  );

  it("says an offline task Stop didn't go out", async () => {
    const task = taskAtWork();
    const running = snapshotFor({
      entries: task.entries,
      run: { id: task.runId, status: "running" },
      threadId: workId,
    });
    const host = fakeHost({ ...running, network: "offline" });
    const { container } = await mount(host, workId);

    await press(container, "Stop the task");
    expect(host.stopTask).not.toHaveBeenCalled();
    expect(text(container)).toContain("Not stopped");
  });

  it("keeps a task Stop uncertain when only its own Run is known to be stopping", async () => {
    const task = taskAtWork();
    const work = { ...idleTaskWork, tasks: { ...idleTaskWork.tasks, working: 1 } };
    const running = {
      entries: task.entries,
      run: { id: task.runId, status: "running" as const },
      threadId: workId,
      work,
    };
    const host = fakeHost(snapshotFor(running));
    host.stopTask.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    const { container } = await mount(host, workId);
    await press(container, "Stop the task");
    expect(text(container)).toContain("Couldn't confirm");

    const [ask, , ...rest] = task.entries;
    host.move(
      snapshotFor({
        ...running,
        entries: [ask!, ran(task.runId, { stopping: true }), ...rest],
      }),
    );
    await settle();
    expect(text(container)).toContain("Couldn't confirm");
  });

  it("keeps a lost reply Stop uncertain until the original Run starts stopping", async () => {
    const chat = chatAtWork();
    const running = snapshotFor({
      entries: chat.entries,
      run: { id: chat.runB, status: "running" },
      threadId: conversationId,
    });
    const host = fakeHost(running);
    host.stopRun.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    const { container } = await mount(host, conversationId);
    await press(container, "Stop the reply");
    expect(host.stopRun).toHaveBeenCalledExactlyOnceWith(conversationId);
    expect(text(container)).toContain("Couldn't confirm");
    host.move({ ...running, network: "offline" });
    host.move(running);
    await settle();
    expect(text(container)).toContain("Couldn't confirm");
    expect(text(container)).not.toContain("Not stopped");

    host.move(
      snapshotFor({
        entries: chat.entries.map((entry) =>
          entry.kind === "run" && entry.runId === chat.runB ? { ...entry, stopping: true } : entry,
        ),
        run: { id: chat.runB, status: "running" },
        threadId: conversationId,
      }),
    );
    await settle();
    expect(text(container)).not.toContain("Couldn't confirm");
  });

  it("settles an unconfirmed reply Stop when a different Run starts", async () => {
    const chat = chatAtWork();
    const running = snapshotFor({
      entries: chat.entries,
      run: { id: chat.runB, status: "running" },
      threadId: conversationId,
    });
    const host = fakeHost(running);
    host.stopRun.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    const { container } = await mount(host, conversationId);
    await press(container, "Stop the reply");
    expect(text(container)).toContain("Couldn't confirm");
    const next = snapshotFor({
      entries: chat.entries,
      run: { id: createId("run"), status: "running" },
      threadId: conversationId,
    });
    host.move({ ...running, network: "offline" });
    host.move(next);
    await settle();
    expect(hasButton(container, "Stop the reply")).toBe(true);
    expect(text(container)).not.toContain("Not stopped");
    expect(text(container)).not.toContain("Couldn't confirm");
  });

  it("keeps the same bubble when the Host queues a local message ahead of its pending sibling", async () => {
    const task = taskAtWork();
    const older = said("Older held bubble", null);
    const initial = snapshotFor({
      entries: [...task.entries, older],
      queue: [waitingInput(older, workId)],
      run: { id: task.runId, status: "running" },
      threadId: workId,
    });
    const host = fakeHost({ ...initial, network: "offline" });
    const { container } = await mount(host, workId);
    const outbox = hostMessageOutbox(host.client)!;
    const enqueue = (idempotencyKey: string, words: string) =>
      outbox.enqueue({
        content: [{ text: words, type: "text" }],
        delivery: "queue",
        idempotencyKey,
        threadId: workId,
        type: "thread.sendMessage",
      });
    await act(async () => {
      await enqueue("first-held", "First local bubble");
      await enqueue("second-held", "Second local bubble");
    });
    const body = (words: string) =>
      [...container.querySelectorAll("*")].find(
        (element) => element.childElementCount === 0 && element.textContent === words,
      );
    const first = body("First local bubble");
    const second = body("Second local bubble");
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    const confirmed = { ...said("First local bubble", null), clientSendKey: "first-held" };
    const queue = [waitingInput(older, workId), waitingInput(confirmed, workId)];
    const eventMessage = toMessageEntry(
      { ...queue[1]!.message, clientSendKey: "first-held" },
      "queue",
      queue[1]!.input,
    )!;
    const state = snapshotFor({
      entries: [...task.entries, older, eventMessage],
      queue: [queue[0]!],
      run: { id: task.runId, status: "running" },
      threadId: workId,
    });
    host.move({ ...state, network: "offline" });
    await settle();
    expect(body("First local bubble")).toBe(first);
    expect(text(container).indexOf("Older held bubble")).toBeLessThan(
      text(container).indexOf("First local bubble"),
    );
    // The independent queue read carries the new row, even if its view has no alias.
    host.move({
      ...snapshotFor({
        entries: [...task.entries, older, eventMessage],
        queue,
        run: { id: task.runId, status: "running" },
        threadId: workId,
      }),
      network: "offline",
    });
    await settle();
    expect(body("First local bubble")).toBe(first);
    expect(body("Second local bubble")).toBe(second);
    expect(text(container).indexOf("Older held bubble")).toBeLessThan(
      text(container).indexOf("First local bubble"),
    );
    expect(text(container).indexOf("First local bubble")).toBeLessThan(
      text(container).indexOf("Second local bubble"),
    );
  });

  it("keeps an idle task's first bubble mounted when a run takes it directly", async () => {
    const initial = snapshotFor({ entries: [], run: null, threadId: workId });
    const host = fakeHost(initial);
    const ack = Promise.withResolvers<Awaited<ReturnType<typeof host.dispatch>>>();
    host.dispatch.mockReturnValueOnce(ack.promise);
    const { container } = await mount(host, workId);
    const outbox = hostMessageOutbox(host.client)!;
    const body = () =>
      [...container.querySelectorAll("*")].find(
        (element) => element.childElementCount === 0 && element.textContent === "Launch the task",
      );
    try {
      await act(async () => {
        await outbox.enqueue({
          content: [{ text: "Launch the task", type: "text" }],
          delivery: "queue",
          idempotencyKey: "starts-run",
          threadId: workId,
          type: "thread.sendMessage",
        });
      });
      const bubble = body();
      expect(bubble).toBeDefined();
      // Reduce Motion must skip the initial transparent frame, even before acknowledgement.
      expect(bubble!.closest("[data-bubble-rise]")).toBeNull();
      const runId = createId("run");
      const message = { ...said("Launch the task", runId), clientSendKey: "starts-run" };
      host.move(
        snapshotFor({
          entries: [message],
          run: { id: runId, status: "running" },
          threadId: workId,
        }),
      );
      await settle();
      expect(body()).toBe(bubble);
    } finally {
      ack.resolve({
        type: "thread.sendMessage",
        message: { id: createId("message"), threadId: workId },
      });
    }
  });

  it("keeps a waiting bubble mounted through direct admission when its busy task goes idle first", async () => {
    const task = taskAtWork();
    const busy = snapshotFor({
      entries: task.entries,
      run: { id: task.runId, status: "running" },
      threadId: workId,
    });
    const idle = snapshotFor({ entries: task.entries, run: null, threadId: workId });
    const host = fakeHost({ ...busy, network: "offline" });
    const ack = Promise.withResolvers<Awaited<ReturnType<typeof host.dispatch>>>();
    host.dispatch.mockReturnValueOnce(ack.promise);
    const { container } = await mount(host, workId);
    const outbox = hostMessageOutbox(host.client)!;
    const body = () =>
      [...container.querySelectorAll("*")].find(
        (element) => element.childElementCount === 0 && element.textContent === "Then file it",
      );
    try {
      await act(async () => {
        await outbox.enqueue({
          content: [{ text: "Then file it", type: "text" }],
          delivery: "queue",
          idempotencyKey: "after-the-run",
          threadId: workId,
          type: "thread.sendMessage",
        });
      });
      // The run ends while the phone still can't send: the message will start the next one.
      host.move({ ...idle, network: "offline" });
      await settle();
      const bubble = body();
      expect(bubble).toBeDefined();
      host.move(idle);
      await settle();
      expect(host.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({ idempotencyKey: "after-the-run" }),
        expect.anything(),
      );
      expect(body()).toBe(bubble);
      const runId = createId("run");
      const message = { ...said("Then file it", runId), clientSendKey: "after-the-run" };
      host.move(
        snapshotFor({
          entries: [...task.entries, message],
          run: { id: runId, status: "running" },
          threadId: workId,
        }),
      );
      await settle();
      expect(body()).toBe(bubble);
    } finally {
      ack.resolve({
        type: "thread.sendMessage",
        message: { id: createId("message"), threadId: workId },
      });
    }
  });

  it("marks a message that joins a running task, and leaves Chat unmarked", async () => {
    const task = taskAtWork();
    const steer = said("Check the other statement too", task.runId);
    const host = fakeHost(
      snapshotFor({
        entries: [...task.entries, steer],
        run: { id: task.runId, status: "running" },
        threadId: workId,
      }),
    );
    const { container } = await mount(host, workId);
    expect(
      container.querySelector('[aria-label="Steered into the running turn"]')?.textContent,
    ).toBe("Steer");
    const chat = chatAtWork();
    const chatHost = fakeHost(
      snapshotFor({
        entries: [...chat.entries, said("Also check tomorrow", chat.runB)],
        run: { id: chat.runB, status: "running" },
        threadId: conversationId,
      }),
    );
    const mountedChat = await mount(chatHost, conversationId);
    expect(
      mountedChat.container.querySelector('[aria-label="Steered into the running turn"]'),
    ).toBeNull();
  });

  it("shows the first two waiting bubbles, expands the rest, and edits one in place", async () => {
    const task = taskAtWork();
    const waiting = [
      "First queued ask",
      "Second queued ask",
      "Third queued ask",
      "Fourth queued ask",
    ].map((body) => said(body, null));
    const host = fakeHost(
      snapshotFor({
        entries: [...task.entries, ...waiting],
        queue: waiting.map((entry) => waitingInput(entry, workId)),
        run: { id: task.runId, status: "running" },
        threadId: workId,
      }),
    );
    const { container } = await mount(host, workId);
    expect(text(container)).toContain(waiting[0]!.body);
    expect(text(container)).toContain(waiting[1]!.body);
    expect(text(container)).not.toContain(waiting[2]!.body);
    await press(container, "Show 2 more");
    expect(text(container)).toContain(waiting[2]!.body);
    expect(text(container)).toContain(waiting[3]!.body);
    await press(container, "Show fewer");
    expect(text(container)).not.toContain(waiting[2]!.body);

    await press(container, "Edit");
    expect(host.editWaitingMessage).toHaveBeenCalledWith(workId, waiting[0]!.id);
    expect(editField(container)?.value).toBe(waiting[0]!.body);
    await type(container, "Edit message", "First queued ask, but shorter");
    expect(host.editor.touch).toHaveBeenCalled();
    // The last keystroke, a reference, is still on its way from the field when Save is tapped.
    const words = `First queued ask, but shorter, like [Fix login](opensteer:${otherWorkId})`;
    composerEditorFake.ahead = words;
    await press(container, "Save");
    expect(host.editor.save).toHaveBeenCalledWith([{ text: words, type: "text" }], 0);
    // The message is changed where it waits; nothing is taken back or sent anew.
    expect(host.client.cancelThreadInput).not.toHaveBeenCalled();
    expect(sent(host.dispatch)).not.toContain("thread.sendMessage");
    expect(editField(container)).toBeNull();
  });

  it("keeps an oversized queued edit writable until it fits", async () => {
    const waiting = said("Old", null);
    const host = fakeHost(
      snapshotFor({
        entries: [waiting],
        queue: [waitingInput(waiting, workId)],
        run: null,
        threadId: workId,
      }),
    );
    const { container } = await mount(host, workId);
    await tapWaiting(container, waiting.body);
    await type(container, "Edit message", "x".repeat(messageTextPartMaxLength + 1));
    await press(container, "Save");
    expect(host.editor.save).not.toHaveBeenCalled();
    expect(text(container)).toContain("too long");
    expect(editField(container)?.disabled).toBe(false);
    expect(editField(container)?.value.length).toBe(messageTextPartMaxLength + 1);
    await type(container, "Edit message", "Shorter");
    await press(container, "Save");
    expect(host.editor.save).toHaveBeenCalledWith([{ text: "Shorter", type: "text" }], 0);
  });

  it("keeps a waiting edit open while composing and releases Save for the completed text", async () => {
    const waiting = said("Include the card fees", null);
    const host = fakeHost(
      snapshotFor({
        entries: [waiting],
        queue: [waitingInput(waiting, workId)],
        run: null,
        threadId: workId,
      }),
    );
    const { container } = await mount(host, workId);
    await tapWaiting(container, waiting.body);
    await type(container, "Edit message", "未確定");
    composerEditorFake.composing = true;
    composerEditorFake.ahead = "未確定の編集";
    await press(container, "Save");
    expect(host.editor.save).not.toHaveBeenCalled();
    expect(host.editor.cancel).not.toHaveBeenCalled();
    expect(editField(container)?.value).toBe("未確定の編集");
    composerEditorFake.composing = false;
    await press(container, "Save");
    expect(host.editor.save).toHaveBeenCalledWith([{ text: "未確定の編集", type: "text" }], 0);
    expect(editField(container)).toBeNull();
  });

  it("lets a waiting message go on as it was when its edit is cancelled", async () => {
    const task = taskAtWork();
    const waiting = said("Include the card fees", null);
    const host = fakeHost(
      snapshotFor({
        entries: [...task.entries, waiting],
        queue: [waitingInput(waiting, workId)],
        run: { id: task.runId, status: "running" },
        threadId: workId,
      }),
    );
    const { container } = await mount(host, workId);
    await tapWaiting(container, waiting.body);
    await type(container, "Edit message", "Leave out the card fees");
    await press(container, "Cancel");
    expect(host.editor.cancel).toHaveBeenCalled();
    expect(host.editor.save).not.toHaveBeenCalled();
    expect(editField(container)).toBeNull();
    expect(text(container)).toContain(waiting.body);
  });

  it("retries a lost save reply as the same edit after the message leaves the queue", async () => {
    const task = taskAtWork();
    const waiting = said("Include the card fees", null);
    const run = { id: task.runId, status: "running" } as const;
    const host = fakeHost(
      snapshotFor({
        entries: [...task.entries, waiting],
        queue: [waitingInput(waiting, workId)],
        run,
        threadId: workId,
      }),
    );
    host.editor.save.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    const { container } = await mount(host, workId);
    await tapWaiting(container, waiting.body);
    await type(container, "Edit message", "Include the card fees and the FX rate");
    await press(container, "Save");
    await act(async () =>
      host.move(
        snapshotFor({
          entries: [...task.entries, { ...waiting, runId: task.runId }],
          queue: [],
          run,
          threadId: workId,
        }),
      ),
    );
    expect(hasButton(container, "Send as new message…")).toBe(false);
    expect(text(container)).toContain("Couldn’t confirm");
    expect(editField(container)?.disabled).toBe(true);
    // A delayed field snapshot must not undo the attempted edit on retry.
    composerEditorFake.ahead = waiting.body;
    await press(container, "Save");
    expect(host.editor.save).toHaveBeenCalledTimes(2);
    const [first, retry] = host.editor.save.mock.calls;
    expect(retry).toEqual(first);
    expect(editField(container)).toBeNull();
  });

  it.each(["before", "after"])(
    "retries the same edit when its save reply is lost %s switching apps",
    async (when) => {
      const task = taskAtWork();
      const waiting = said("Include the card fees", null);
      const run = { id: task.runId, status: "running" } as const;
      const host = fakeHost(
        snapshotFor({
          entries: [...task.entries, waiting],
          queue: [waitingInput(waiting, workId)],
          run,
          threadId: workId,
        }),
      );
      const reply = Promise.withResolvers<never>();
      host.editor.save.mockReturnValueOnce(reply.promise);
      const { container } = await mount(host, workId);
      await tapWaiting(container, waiting.body);
      const words = "Include the card fees and the FX rate";
      await type(container, "Edit message", words);
      await press(container, "Save");
      const loseReply = () => reply.reject(new TypeError("Lost the reply"));
      if (when === "before") await act(async () => loseReply());
      await act(async () => harness.appListeners.forEach((listener) => listener("background")));
      if (when === "after") await act(async () => loseReply());
      expect(host.editor.releaseLease).toHaveBeenCalledOnce();
      expect(host.editor.cancel).not.toHaveBeenCalled();
      await act(async () =>
        host.move(
          snapshotFor({
            entries: [...task.entries, { ...waiting, body: words, runId: task.runId }],
            queue: [],
            run,
            threadId: workId,
          }),
        ),
      );
      await act(async () => harness.appListeners.forEach((listener) => listener("active")));
      await settle();
      expect(hasButton(container, "Send as new message…")).toBe(false);
      await press(container, "Save");
      expect(host.editor.save).toHaveBeenCalledTimes(2);
      expect(host.editor.save.mock.calls[1]).toEqual(host.editor.save.mock.calls[0]);
      expect(host.editWaitingMessage).toHaveBeenCalledOnce();
    },
  );

  it("keeps an edit the agent took first, and hands it to the composer as a new message", async () => {
    const task = taskAtWork();
    const waiting = said("Include the card fees", null);
    const queued = snapshotFor({
      entries: [...task.entries, waiting],
      queue: [waitingInput(waiting, workId)],
      run: { id: task.runId, status: "running" },
      threadId: workId,
    });
    const host = fakeHost(queued);
    const { container } = await mount(host, workId);
    await tapWaiting(container, waiting.body);
    await type(container, "Edit message", "Include the card fees and the FX rate");
    // The edit's lease lapsed and a Run took the message meanwhile.
    await act(async () =>
      host.move(
        snapshotFor({
          entries: [...task.entries, { ...waiting, runId: task.runId }],
          queue: [],
          run: { id: task.runId, status: "running" },
          threadId: workId,
        }),
      ),
    );
    // Said as soon as it is gone, so Save is never offered for words with nowhere to go.
    expect(editField(container)?.value).toBe("Include the card fees and the FX rate");
    expect(text(container)).toContain("Your agent already took this message");
    expect(hasButton(container, "Save")).toBe(false);
    await press(container, "Send as new message…");
    expect(host.editor.save).not.toHaveBeenCalled();
    expect(editField(container)).toBeNull();
    expect(
      container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')?.value,
    ).toBe("Include the card fees and the FX rate");
  });

  it("lets the reader make room in a full reply without dropping the waiting edit", async () => {
    const waiting = said("Include the notes", null);
    const item = waitingInput(waiting, workId);
    const part = {
      type: "artifact" as const,
      artifactId: createId("attachment"),
      name: "notes.txt",
      mediaType: "text/plain",
    };
    const host = fakeHost(
      snapshotFor({
        entries: [waiting],
        queue: [
          { ...item, message: { ...item.message, content: [...item.message.content, part] } },
        ],
        run: null,
        threadId: workId,
      }),
    );
    const { container, drafts } = await mount(host, workId);
    await act(async () => {
      await drafts.writeDraft(deploymentId, userId, workId, "Existing reply");
      await drafts.writeDraftAttachments(
        deploymentId,
        userId,
        workId,
        Array.from({ length: 10 }, (_, index) => ({
          attachmentId: createId("attachment"),
          expiresAt: null,
          localUri: null,
          mediaType: "text/plain",
          name: `file-${index}.txt`,
          sizeBytes: 1,
          status: "ready" as const,
        })),
      );
    });
    const originalDraft = drafts.readDraft(deploymentId, userId, workId);
    await tapWaiting(container, waiting.body);
    await type(container, "Edit message", "Words returning from the waiting message");
    await act(async () =>
      host.move(snapshotFor({ entries: [waiting], queue: [], run: null, threadId: workId })),
    );
    await press(container, "Send as new message…");
    expect(editField(container)?.value).toBe("Words returning from the waiting message");
    expect(text(container)).toContain("Too many files");
    expect(drafts.readDraft(deploymentId, userId, workId)).toEqual(originalDraft);
    await press(container, "Edit reply draft");
    await type(container, "Message", "Edited reply");
    await press(container, "Remove file-9.txt");
    await press(container, "Back to waiting edit");
    expect(editField(container)?.value).toBe("Words returning from the waiting message");
    await press(container, "Send as new message…");
    const merged = drafts.readDraft(deploymentId, userId, workId);
    expect(merged?.text).toBe("Words returning from the waiting message\nEdited reply");
    expect(merged?.attachments?.map(({ name }) => name)).toEqual([
      "notes.txt",
      ...Array.from({ length: 9 }, (_, index) => `file-${index}.txt`),
    ]);
  });

  it("shows a message another device is editing, and lets it go from here", async () => {
    const task = taskAtWork();
    const waiting = said("Include the card fees", null);
    const host = fakeHost(
      snapshotFor({
        entries: [...task.entries, waiting],
        queue: [
          {
            ...waitingInput(waiting, workId),
            lease: {
              deviceLabel: "Alex's iPad",
              expiresAt: "2026-10-09T10:02:00.000Z",
              leaseId: "lease-elsewhere",
            },
          },
        ],
        run: { id: task.runId, status: "running" },
        threadId: workId,
      }),
    );
    const { container } = await mount(host, workId);
    expect(text(container)).toContain("Being edited on Alex's iPad");
    expect(hasButton(container, "Edit")).toBe(false);
    await tapWaiting(container, waiting.body);
    expect(host.editWaitingMessage).not.toHaveBeenCalled();
    await press(container, "Release");
    expect(host.releaseWaitingMessage).toHaveBeenCalledWith(workId, waiting.id);
  });

  it("keeps typed words through a same-viewer history reset that empties and refills the queue", async () => {
    const task = taskAtWork();
    const waiting = said("Include the card fees", null);
    const initial = snapshotFor({
      entries: [...task.entries, waiting],
      queue: [waitingInput(waiting, workId)],
      run: { id: task.runId, status: "running" },
      threadId: workId,
    });
    const host = fakeHost(initial);
    const { container } = await mount(host, workId);
    await tapWaiting(container, waiting.body);
    await type(container, "Edit message", "Card fees, FX and the wire charge");
    // The reset forgets what was read; the queue is read again a moment later.
    await act(async () =>
      host.move(
        snapshotFor({
          entries: task.entries,
          queue: [],
          run: { id: task.runId, status: "running" },
          threadId: workId,
        }),
      ),
    );
    await act(async () => host.move(initial));
    expect(editField(container)?.value).toBe("Card fees, FX and the wire charge");
    expect(host.editor.cancel).not.toHaveBeenCalled();
  });

  it("follows a version saved elsewhere until words are typed, then offers them as a new message", async () => {
    const task = taskAtWork();
    const waiting = said("Include the card fees", null);
    const initial = snapshotFor({
      entries: [...task.entries, waiting],
      queue: [waitingInput(waiting, workId)],
      run: { id: task.runId, status: "running" },
      threadId: workId,
    });
    const host = fakeHost(initial);
    const { container } = await mount(host, workId);
    await tapWaiting(container, waiting.body);
    const first = savedElsewhere(waitingInput(waiting, workId), "Card fees and FX", 1);
    await act(async () => host.move(withWaiting(initial, first)));
    // The newer version opens from its full body, read under the lease, never the queue's preview.
    const opened = (await host.editWaitingMessage.mock.results[0]!.value) as {
      read: ReturnType<typeof vi.fn>;
    };
    expect(opened.read).toHaveBeenCalledWith(1);
    expect(editField(container)?.value).toBe("Card fees and FX");

    await type(container, "Edit message", "Card fees, FX and the wire charge");
    await act(async () => host.move(withWaiting(initial, savedElsewhere(first, "Only FX", 2))));
    expect(text(container)).toContain("This message changed elsewhere");
    expect(hasButton(container, "Save")).toBe(false);
    await press(container, "Send as new message…");
    expect(host.editor.save).not.toHaveBeenCalled();
    expect(editField(container)).toBeNull();
    expect(
      container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')?.value,
    ).toBe("Card fees, FX and the wire charge");
  });

  it("opens an edit only from the full body: locked while opening, and taken again after a refusal", async () => {
    const task = taskAtWork();
    const waiting = said("Original", null);
    const host = fakeHost(
      snapshotFor({
        entries: [...task.entries, waiting],
        queue: [waitingInput(waiting, workId)],
        run: { id: task.runId, status: "running" },
        threadId: workId,
      }),
    );
    let refuse!: (error: Error) => void;
    host.editWaitingMessage.mockImplementationOnce(
      () => new Promise((_resolve, reject) => (refuse = reject)),
    );
    const { container } = await mount(host, workId);
    await tapWaiting(container, waiting.body);
    // Nothing can be typed against the preview while the full body is read.
    expect(editField(container)?.disabled).toBe(true);
    await act(async () =>
      refuse(
        new HostClientRequestError({
          code: "conflict",
          message: "Being edited on Alex's iPad",
          status: 409,
        }),
      ),
    );
    await settle();
    expect(text(container)).toContain("This message can’t be edited right now.");

    await press(container, "Try again");
    await settle();
    expect(host.editWaitingMessage).toHaveBeenCalledTimes(2);
    expect(editField(container)?.disabled).toBe(false);
    await type(container, "Edit message", "Words typed once it opened");
    await press(container, "Save");
    expect(host.editor.save).toHaveBeenCalledWith(
      [{ text: "Words typed once it opened", type: "text" }],
      0,
    );
  });

  it("lets a waiting message go while its task is out of sight, keeping the words for the return", async () => {
    const task = taskAtWork();
    const waiting = said("Include the card fees", null);
    const initial = snapshotFor({
      entries: [...task.entries, waiting],
      queue: [waitingInput(waiting, workId)],
      run: { id: task.runId, status: "running" },
      threadId: workId,
    });
    const host = fakeHost(initial);
    const { container, root, pane } = await mount(host, workId);
    await tapWaiting(container, waiting.body);
    await type(container, "Edit message", "Include the card fees and the FX rate");

    // Another task pushed over this one.
    harness.focused = false;
    await act(async () => root.render(pane(() => undefined)));
    expect(host.editor.cancel).toHaveBeenCalledTimes(1);
    harness.focused = true;
    await act(async () => root.render(pane(() => undefined)));
    await settle();
    expect(host.editWaitingMessage).toHaveBeenCalledTimes(2);
    expect(editField(container)?.value).toBe("Include the card fees and the FX rate");

    // The app goes to the background, and the iPad saves meanwhile.
    await act(() => harness.appListeners.forEach((listener) => listener("background")));
    expect(host.editor.cancel).toHaveBeenCalledTimes(2);
    await act(async () =>
      host.move(withWaiting(initial, savedElsewhere(waitingInput(waiting, workId), "Fees", 1))),
    );
    await act(() => harness.appListeners.forEach((listener) => listener("active")));
    await settle();
    expect(host.editWaitingMessage).toHaveBeenCalledTimes(3);
    expect(editField(container)?.value).toBe("Include the card fees and the FX rate");
    expect(text(container)).toContain("This message changed elsewhere");
  });

  it("leaves a task removed while it is open, once it is in front again", async () => {
    const entry = said("Is CI green yet?", null);
    const initial = snapshotFor({
      entries: [entry],
      queue: [waitingInput(entry, workId)],
      run: null,
      threadId: workId,
    });
    const host = fakeHost(initial);
    const onGone = vi.fn();
    const { container, root, pane } = await mount(host, workId, { onGone });
    harness.focused = false;
    await act(async () => root.render(pane(() => undefined)));
    await act(async () =>
      host.move({
        ...initial,
        inputQueues: {},
        threadLookups: { [workId]: "missing" },
        threads: initial.threads.filter((thread) => thread.id !== workId),
        transcripts: {},
      }),
    );
    expect(onGone).not.toHaveBeenCalled();
    // Said, with no Back of its own: the page's Back, or the companion's Close, is the way out.
    expect(container.textContent).toContain("This isn't available");
    expect([...container.querySelectorAll("button")].map((each) => each.textContent)).not.toContain(
      "Back",
    );
    harness.focused = true;
    await act(async () => root.render(pane(() => undefined)));
    await act(async () => root.render(pane(() => undefined)));
    expect(onGone).toHaveBeenCalledTimes(1);
  });

  it("pins footer growth and removal only while the reader stays at the tail", async () => {
    const task = taskAtWork();
    const waiting = said("A queued footer", null);
    const initial = snapshotFor({
      entries: task.entries,
      run: { id: task.runId, status: "running" },
      threadId: workId,
    });
    const host = fakeHost(initial);
    const { container } = await mount(host, workId);
    const list = () => harness.list!;
    act(() => {
      list().onLayout?.({ nativeEvent: { layout: { height: 600, width: 390 } } });
      list().onContentSizeChange?.(390, 1000);
    });
    const queued = {
      ...initial,
      inputQueues: {
        [workId]: {
          threadId: workId,
          paused: false,
          steerRunId: task.runId,
          items: [waitingInput(waiting, workId)],
        } as ThreadInputQueue,
      },
    };
    await act(async () => host.move(queued));
    expect(container.querySelector('[aria-label="Queued messages"]')).not.toBeNull();
    act(() => list().onContentSizeChange?.(390, 1200));
    expect(harness.scrollToOffset).toHaveBeenLastCalledWith({ animated: false, offset: 600 });
    await act(async () => host.move(initial));
    act(() => list().onContentSizeChange?.(390, 1000));
    expect(harness.scrollToOffset).toHaveBeenLastCalledWith({ animated: false, offset: 400 });
    act(() => {
      list().onScrollBeginDrag?.();
      list().onScroll?.({
        nativeEvent: {
          contentOffset: { x: 0, y: 0 },
          contentSize: { height: 1000, width: 390 },
          layoutMeasurement: { height: 600, width: 390 },
        },
      });
      list().onScrollEndDrag?.();
    });
    harness.scrollToOffset.mockReset();
    await act(async () => host.move(queued));
    act(() => list().onContentSizeChange?.(390, 1200));
    expect(harness.scrollToOffset).not.toHaveBeenCalled();
  });

  it("says nothing of a Stop that held nothing: the next message simply goes", async () => {
    const host = fakeHost(
      snapshotFor({ entries: [], paused: true, queue: [], run: null, threadId: workId }),
    );
    const { container } = await mount(host, workId);
    expect(container.querySelector('[aria-label="Queued messages"]')).toBeNull();
    expect(container.querySelector('[aria-label="Resume"]')).toBeNull();
  });

  it("shows an empty task's waiting message without the new-task prompt, and the prompt once it goes", async () => {
    const waiting = said("Start with these statements", null);
    const host = fakeHost(
      snapshotFor({
        entries: [],
        queue: [waitingInput(waiting, workId)],
        run: null,
        threadId: workId,
      }),
    );
    const { container } = await mount(host, workId);
    expect(container.querySelector('[aria-label="Queued message 1 of 1, up next"]')).not.toBeNull();
    expect(text(container)).toContain(waiting.body);
    expect(text(container)).not.toContain("What would you like to do?");
    await act(async () =>
      host.move(snapshotFor({ entries: [], queue: [], run: null, threadId: workId })),
    );
    expect(text(container)).toContain("What would you like to do?");
  });

  it("says its messages are loading, not that nothing was said, while it opens", async () => {
    const empty = snapshotFor({ entries: [], run: null, threadId: workId });
    const host = fakeHost({ ...empty, threadLookups: { [workId]: "loading" } });
    const { container } = await mount(host, workId);
    expect(text(container)).toContain("Loading messages…");
    expect(text(container)).not.toContain("What would you like to do?");
    await act(async () => host.move(empty));
    expect(text(container)).toContain("What would you like to do?");
  });

  it.each([false, true])(
    "holds queued work until a deliberate Resume (finger on Stop: %s)",
    async (held) => {
      const task = taskAtWork();
      const waiting = said("Include the card fees", null);
      const host = fakeHost(
        snapshotFor({
          entries: [...task.entries, waiting],
          run: { id: task.runId, status: "running" },
          queue: [waitingInput(waiting, workId)],
          threadId: workId,
        }),
      );
      const { container } = await mount(host, workId);
      const first = button(container, "Stop the task");
      await press(container, "Stop the task");
      if (held)
        await act(async () => {
          first.dispatchEvent(new Event("touchstart", { bubbles: true }));
        });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      host.move(
        snapshotFor({
          entries: [
            ...task.entries.map((entry) =>
              entry.kind === "run" ? { ...entry, status: "interrupted" as const } : entry,
            ),
            waiting,
          ],
          paused: true,
          queue: [waitingInput(waiting, workId)],
          run: null,
          threadId: workId,
        }),
      );
      try {
        await act(async () => vi.advanceTimersByTimeAsync(0));
        const next = button(container, "Resume");
        await act(async () => next.click());
        expect(host.stopTask).toHaveBeenCalledExactlyOnceWith(workId);
        expect(host.resumeThreadInputQueue).not.toHaveBeenCalled();
        if (!held) expect(next).not.toBe(first);
        await act(async () => vi.advanceTimersByTimeAsync(1_499));
        expect(next.disabled).toBe(true);
        await act(async () => {
          if (!held) next.dispatchEvent(new Event("touchstart", { bubbles: true }));
          await vi.advanceTimersByTimeAsync(1);
        });
        expect(next.disabled).toBe(true);
        await act(async () => {
          (held ? first : next).dispatchEvent(
            new Event(held ? "touchcancel" : "touchend", { bubbles: true }),
          );
          next.click();
        });
        expect(host.resumeThreadInputQueue).not.toHaveBeenCalled();
        expect(button(container, "Resume").disabled).toBe(false);
      } finally {
        vi.useRealTimers();
      }

      const queued = container.querySelector('[aria-label="Queued messages"]');
      expect(queued?.textContent).toContain(
        "Held. Press Resume to go on. What waits here goes first, before a new message.",
      );
      expect(queued?.textContent).toContain("Held");
      // Resume is the composer's own circle, as Stop was while the task worked.
      expect(container.querySelector('[aria-label="Resume"]')?.getAttribute("data-kind")).toBe(
        "resume",
      );
      await press(container, "Resume");
      expect(host.resumeThreadInputQueue).toHaveBeenCalledWith(workId, undefined);
    },
  );

  it.each(["INCLUDED_AI_LIMIT", "INCLUDED_AI_ENDED"])(
    "opens the AI settings that accept keys from %s on this computer",
    async (message) => {
      const harnessInstanceId = createId("harnessInstance");
      const runId = createId("run");
      const snapshot = snapshotFor({
        entries: [
          said("Reconcile August", runId),
          ran(runId, {
            harnessInstanceId,
            status: "failed",
            endedAt: at,
            error: { code: "harness_usage_limit", message, retryable: false },
          }),
        ],
        run: null,
        threadId: workId,
      });
      const host = fakeHost({
        ...snapshot,
        threads: snapshot.threads.map((thread) =>
          thread.id === workId
            ? {
                ...thread,
                harnessInstanceId,
                status: "failed" as const,
                modelSelection: ModelSelectionSchema.parse({
                  providerId: includedAiProvider,
                  modelId: includedAiModel,
                  options: {},
                }),
                failureCode: "harness_usage_limit",
                latestRunCompletedAt: at,
                usageLimitResetAt: null,
              }
            : thread,
        ),
      });
      const { container } = await mount(host, workId);
      expect(hasButton(container, "Wait")).toBe(message === "INCLUDED_AI_LIMIT");
      await press(container, "Add a key");
      expect(harness.navigate).toHaveBeenCalledExactlyOnceWith("SettingsAI", { deploymentId });
    },
  );

  it("waits out a usage limit in the turn it stopped, and offers Resume once it has reset", async () => {
    const runId = createId("run");
    const waiting = said("Include the card fees", null);
    const limited = (resetAt: string, scheduled = false) => {
      const snapshot = snapshotFor({
        entries: [
          said("Reconcile August", runId),
          ran(runId, {
            status: "failed",
            endedAt: at,
            error: {
              code: "harness_usage_limit",
              message: "You've hit your usage limit. Visit https://chatgpt.com/settings/usage.",
              retryable: false,
            },
          }),
          waiting,
        ],
        paused: true,
        queue: [waitingInput(waiting, workId)],
        run: null,
        threadId: workId,
      });
      return {
        ...snapshot,
        threads: snapshot.threads.map((thread) =>
          thread.id === workId
            ? {
                ...thread,
                status: "failed" as const,
                failureCode: "harness_usage_limit",
                latestRunCompletedAt: at,
                usageLimitResetAt: resetAt,
                ...(scheduled ? { limitRecovery: { runId, resetAt, autoResume: true } } : {}),
              }
            : thread,
        ),
      };
    };
    const host = fakeHost(limited(new Date(Date.now() + 3 * 24 * 60 * 60_000).toISOString()));
    const { container } = await mount(host, workId);
    const queued = () =>
      container.querySelector('[aria-label="Queued messages"]')?.textContent ?? "";

    expect(text(container)).toMatch(/ChatGPT usage limit reachedResets /u);
    expect(hasButton(container, "Resume at reset")).toBe(true);
    expect(hasButton(container, "Switch model")).toBe(false);
    expect(queued()).toContain("Held");
    expect(queued()).not.toContain("Press Resume");
    expect(container.querySelector('[aria-label="Resume"]')).toBeNull();

    const resetAt = new Date(Date.now() - 1_000).toISOString();
    await act(async () => host.move(limited(resetAt, true)));
    expect.soft(text(container)).toContain("Auto-resume pending");
    expect.soft(queued()).not.toContain("Press Resume");
    expect(hasButton(container, "Resume")).toBe(true);
    expect(host.resumeThreadInputQueue).not.toHaveBeenCalled();

    await act(async () => host.move(limited(resetAt)));
    expect(hasButton(container, "Resume now")).toBe(true);
    expect(queued()).toContain(
      "Held. Press Resume to go on. What waits here goes first, before a new message.",
    );
    expect(container.querySelector('[aria-label="Resume"]')).not.toBeNull();
  });
});

// Ways a finished task's title can fail: the bar drops "Finished" while the
// drawn transcript is a window from before the ending, and nothing on screen,
// nor its accessible name, says the task ended; or the bar keeps a second
// status line beside a menu that already says it.
describe("paging back through a long task", () => {
  it("leaves a failed page for an explicit retry and preserves the messages already shown", async () => {
    const latest = said("Latest question", createId("run"));
    const older = said("Previous question", createId("run"));
    const host = fakeHost(
      snapshotFor({ earlier: true, entries: [latest], run: null, threadId: workId }),
    );
    host.holdEarlier(snapshotFor({ entries: [older, latest], run: null, threadId: workId }));
    const pending = Promise.withResolvers<boolean>();
    host.loadEarlierTranscript.mockImplementationOnce(() => pending.promise);
    const { container } = await mount(host, workId);
    const earlier = button(container, "Earlier messages");
    await act(async () => earlier.click());
    expect(button(container, "Loading earlier messages")).toBe(earlier);
    expect(earlier.disabled).toBe(true);
    expect(earlier.getAttribute("aria-busy")).toBe("true");
    await act(async () => earlier.click());
    expect(host.loadEarlierTranscript).toHaveBeenCalledTimes(1);
    await act(async () => pending.reject(new Error("offline")));
    expect(container.textContent).toContain("Couldn’t load earlier messages.");
    expect(rows(container).map(({ key }) => key)).toEqual([latest.id]);
    const list = harness.list!;
    act(() => {
      list.onScrollBeginDrag?.();
      list.onScroll?.({
        nativeEvent: {
          contentOffset: { x: 0, y: 0 },
          contentSize: { height: 1400, width: 390 },
          layoutMeasurement: { height: 600, width: 390 },
        },
      });
      list.onScrollEndDrag?.();
    });
    expect(host.loadEarlierTranscript).toHaveBeenCalledTimes(1);
    await press(container, "Try loading earlier messages again");
    expect(host.loadEarlierTranscript).toHaveBeenCalledTimes(2);
    expect(rows(container).map(({ key }) => key)).toEqual([older.id, latest.id]);
    expect(container.textContent).not.toContain("Couldn’t load earlier messages.");
    expect(hasButton(container, "Earlier messages")).toBe(false);
  });

  it("keeps a turn the page edge cut off out of view until the page before it completes it", async () => {
    const runA = createId("run");
    const runB = createId("run");
    const askA = said("Audit the repo", runA);
    const askB = said("Now fix what you found", runB);
    // The page edge falls inside the first turn: its start is on the page before.
    const latest = [
      command(runA, "git log"),
      askB,
      ran(runB, { status: "completed" }),
      command(runB, "git push"),
    ];
    const host = fakeHost(
      snapshotFor({ earlier: true, entries: latest, run: null, threadId: workId }),
    );
    host.holdEarlier(
      snapshotFor({
        earlier: true,
        entries: [askA, ran(runA, { status: "completed" }), command(runA, "git status"), ...latest],
        run: null,
        threadId: workId,
      }),
    );
    const { container } = await mount(host, workId);
    const keys = () => rows(container).map(({ key }) => key);
    expect(keys()).toEqual([askB.id, `turn:run:${runB}`]);

    await act(async () => button(container, "Earlier messages").click());
    await settle();
    // Whole, it arrives above what was there, which the list holds still.
    expect(keys()).toEqual([askA.id, `turn:run:${runA}`, askB.id, `turn:run:${runB}`]);
  });

  it("never takes away a turn already on screen when a message joins it", async () => {
    const runId = createId("run");
    // The latest page is only the tail of one long turn, so it is drawn.
    const tail = [command(runId, "git log"), command(runId, "git diff", true)];
    const live = { id: runId, status: "running" as const };
    const host = fakeHost(
      snapshotFor({ earlier: true, entries: tail, run: live, threadId: workId }),
    );
    const { container } = await mount(host, workId);
    const turnKey = `turn:${tail[0]!.id}`;
    expect(rows(container).map(({ key }) => key)).toContain(turnKey);

    const steer = said("Also check the tests", runId);
    host.move(
      snapshotFor({
        earlier: true,
        entries: [...tail, steer, command(runId, "pnpm test", true)],
        run: live,
        threadId: workId,
      }),
    );
    await settle();
    expect(rows(container).map(({ key }) => key)).toContain(turnKey);
  });

  it("asks for the page before a screen ahead of the reader, only as they scroll", async () => {
    const host = fakeHost(
      snapshotFor({
        earlier: true,
        entries: [said("First", null), said("Second", null)],
        run: null,
        threadId: workId,
      }),
    );
    await mount(host, workId);
    const list = () => {
      if (harness.list === null) throw new Error("No transcript list.");
      return harness.list;
    };
    const at = (y: number) => ({
      nativeEvent: {
        contentOffset: { x: 0, y },
        contentSize: { height: 3000, width: 390 },
        layoutMeasurement: { height: 600, width: 390 },
      },
    });
    const drag = (y: number) =>
      act(() => {
        list().onScrollBeginDrag?.();
        list().onScroll?.(at(y));
        list().onScrollEndDrag?.();
      });
    // The list keeping the reader's place is not the reader scrolling.
    act(() => list().onScroll?.(at(100)));
    expect(host.loadEarlierTranscript).not.toHaveBeenCalled();
    drag(700);
    expect(host.loadEarlierTranscript).not.toHaveBeenCalled();
    // Within a screen of the top, well before its edge.
    drag(500);
    await settle();
    expect(host.loadEarlierTranscript).toHaveBeenCalledTimes(1);
  });
});

describe("a finished task's title", () => {
  it.each([
    ["a menu to rename it", false],
    ["a menu to open who asked", true],
  ] as const)(
    "says Finished when opened before its ending with %s",
    async (_, readableRequester) => {
      const earlierRun = createId("run");
      const endingRun = createId("run");
      const ask = said("Plan the Tokyo trip", earlierRun);
      const entries: TranscriptEntry[] = [
        ask,
        ran(earlierRun, { status: "completed" }),
        wrote("A first draft of the plan.", earlierRun, workId),
      ];
      const work = base.threads.find(({ id }) => id === workId)!;
      const assignment = AssignmentSummarySchema.parse({
        createdAt: "2026-10-25T10:00:00Z",
        updatedAt: "2026-10-25T10:05:00Z",
        currentRunId: endingRun,
        currentRunStatus: "completed",
        finishedAt: "2026-10-25T10:05:00Z",
        id: createId("delegation"),
        initialRunId: earlierRun,
        modelLabel: null,
        objectivePreview: "Plan trip",
        origin: "run",
        // The requesting task may be outside this snapshot.
        parentThreadId: readableRequester ? conversationId : createId("thread"),
        resultPreview: null,
        returnStatus: "delivered",
        revision: 2,
        status: "completed",
        workerThread: {
          id: work.id,
          environmentId: work.environmentId,
          status: "idle",
          pendingRequests: 0,
          title: work.title,
          icon: work.icon,
          color: work.color ?? undefined,
        },
      });
      const host = fakeHost({
        ...snapshotFor({ entries, run: null, threadId: workId }),
        assignments: { [assignment.id]: assignment },
      });
      const { container } = await mount(host, workId, { header: true, messageId: ask.id });
      expect(host.loadEarlierTranscript).toHaveBeenCalledWith(workId, { throughItemId: ask.id });
      // The window is from before the ending, so the transcript does not say it.
      expect(text(container)).not.toContain("Returned to");
      const bar = container.querySelector("header")!;
      const trigger = bar.querySelector('[aria-label$="Actions"]');
      expect(trigger?.getAttribute("aria-label")).toMatch(/, Finished\. Actions$/);
      expect(bar.textContent).not.toContain("Finished");
      expect(hasButton(container, "Mark Done")).toBe(true);
      expect(hasButton(container, "Rename…")).toBe(true);
    },
  );
});

describe("renaming a task on a phone", () => {
  it("renames an unassigned task through the cross-platform dialog and cancels empty, unchanged or dismissed edits", async () => {
    const client = new MockHostClient({ latencyMs: 0, automations: "absent" });
    try {
      await client.load();
      const { container } = await mount({ client }, workId, { header: true });
      const rename = vi.spyOn(client, "renameThread");
      expect(
        Object.values(client.getSnapshot().assignments).some(
          (assignment) => assignment.workerThread.id === workId,
        ),
      ).toBe(false);
      const original = client.getSnapshot().threads.find(({ id }) => id === workId)!.title;
      for (const value of ["", original, "cancelled", "A better name"]) {
        await act(async () => button(container, "Rename…").click());
        const field = container.querySelector<HTMLTextAreaElement>('[aria-label="Task title"]')!;
        await act(async () => {
          Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
            field,
            value,
          );
          field.dispatchEvent(new Event("input", { bubbles: true }));
        });
        await act(async () => button(container, value === "cancelled" ? "Cancel" : "Save").click());
        await settle();
      }
      expect(rename).toHaveBeenCalledTimes(1);
      expect(rename).toHaveBeenCalledWith(workId, "A better name");
      expect(client.getSnapshot().threads.find(({ id }) => id === workId)?.title).toBe(
        "A better name",
      );
      expect(text(container)).toContain("A better name");
      rename.mockRejectedValueOnce(
        new HostClientRequestError({ code: "forbidden", status: 403, message: "Rename refused" }),
      );
      await press(container, "Rename…");
      const field = container.querySelector<HTMLTextAreaElement>('[aria-label="Task title"]')!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
          field,
          "Refused name",
        );
        field.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await press(container, "Save");
      // The refusal in the presenter's words; the Host's own text stays off the screen.
      expect(text(container)).toContain("Not renamed. You don't have access.");
      expect(text(container)).not.toContain("Rename refused");
      expect(client.getSnapshot().threads.find(({ id }) => id === workId)?.title).toBe(
        "A better name",
      );
      await press(container, "Cancel");
    } finally {
      client.dispose();
    }
  });

  it.each(["generated", "same title chosen", "chosen at creation"])(
    "shows the mock Host's title lifecycle live (%s)",
    async (mode) => {
      const client = new MockHostClient({ latencyMs: 0, automations: "absent" });
      try {
        await client.load();
        const template = client.getSnapshot().threads.find((thread) => thread.purpose === "task")!;
        const seed = "Prepare the mobile launch with a detailed milestone schedule";
        const thread = await client.seedTask({
          accessMode: template.accessMode,
          environmentId: template.environmentId,
          harnessInstanceId: template.harnessInstanceId,
          modelSelection: template.modelSelection,
          title: seed,
          ...(mode !== "chosen at creation" ? { generateTitle: true } : {}),
        });
        const { headers, container } = await mount({ client }, thread.id, { header: true });
        await act(async () => {
          await client.dispatch({
            type: "thread.sendMessage",
            threadId: thread.id,
            content: [{ type: "text", text: seed }],
            idempotencyKey: `title-lifecycle:${mode}`,
          });
        });
        if (mode === "same title chosen")
          await act(async () => {
            await client.renameThread(thread.id, seed);
          });
        const transcript = client.getSnapshot().transcripts[thread.id];
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 150));
        });
        const title = mode === "generated" ? "Prepare the mobile launch with" : seed;
        expect(headers.at(-1)?.title).toBe(title);
        expect(text(container)).toContain(title);
        expect(client.getSnapshot().transcripts[thread.id]).toEqual(transcript);
      } finally {
        client.dispose();
      }
    },
  );
});

describe("task marks on a phone", () => {
  it("projects an icon-only change into the header without changing the title", async () => {
    const client = new MockHostClient({ latencyMs: 0, automations: "absent" });
    try {
      await client.load();
      const { color, title } = client.getSnapshot().threads.find(({ id }) => id === workId)!;
      const { container, headers } = await mount({ client }, workId, { header: true });
      // Its row in the list is where the icon is changed.
      expect(hasButton(container, "Change icon…")).toBe(false);
      await act(async () => {
        await client.dispatch({
          type: "thread.icon.set",
          threadId: workId,
          icon: "plane",
          idempotencyKey: "icon-plane",
        });
      });
      await settle();
      expect(headers.at(-1)).toMatchObject({ icon: "plane", color, title });
    } finally {
      client.dispose();
    }
  });
});

/*
 * A conversation in a pane that changes shape. What can go wrong: its text or
 * composer runs under a notch, a rail or a reserved region at the pane's side,
 * because only the bottom inset was ever applied; a reflow as the window folds
 * pulls a reader back to the newest entry from where they were reading, or
 * strands a reader who was following the newest entry above it.
 */
describe("a conversation in a pane that changes shape", () => {
  it("keeps its transcript and composer clear of the pane's own side and bottom insets", async () => {
    harness.insets = { bottom: 20, left: 44, right: 30, top: 0 };
    const host = fakeHost(
      snapshotFor({ entries: [], machines: [], run: null, threadId: conversationId }),
    );
    const { container } = await mount(host, conversationId);
    const dock = container.querySelector<HTMLElement>('[data-testid="composer-dock"]');
    expect(JSON.parse(dock?.dataset["style"] ?? "{}")).toMatchObject({
      paddingBottom: 20,
      paddingLeft: 8 + 44,
      paddingRight: 8 + 30,
    });
    // The dock floats over the transcript's foot, so the transcript ends clear
    // of all of it: what is docked, and the inset under it.
    act(() =>
      harness.layouts.get("composer-dock-stack")?.({
        nativeEvent: { layout: { height: 180, width: 316 } },
      }),
    );
    expect(flatten(harness.list?.contentContainerStyle)).toMatchObject({
      paddingBottom: 180 + 20 + 16,
      paddingLeft: 16 + 44,
      paddingRight: 16 + 30,
    });
  });

  it("follows the newest entry through a reflow, and leaves a reader who scrolled back where they are", async () => {
    const host = fakeHost(
      snapshotFor({ entries: [], machines: [], run: null, threadId: conversationId }),
    );
    const { container } = await mount(host, conversationId);
    const list = () => {
      if (harness.list === null) throw new Error("No transcript list.");
      return harness.list;
    };
    const layout = (height: number, width: number) => ({
      nativeEvent: { layout: { height, width } },
    });
    act(() => {
      list().onLayout?.(layout(600, 390));
      list().onContentSizeChange?.(390, 2000);
    });
    expect(harness.scrollToOffset).toHaveBeenLastCalledWith({ animated: false, offset: 1400 });

    // However near the foot, a drag up is reading back; only the foot follows again.
    const near = (y: number) =>
      act(() => {
        list().onScrollBeginDrag?.();
        list().onScroll?.({
          nativeEvent: {
            contentOffset: { x: 0, y },
            contentSize: { height: 2000, width: 390 },
            layoutMeasurement: { height: 600, width: 390 },
          },
        });
        list().onScrollEndDrag?.();
      });
    near(1350);
    harness.scrollToOffset.mockReset();
    act(() => list().onContentSizeChange?.(390, 2000));
    expect(harness.scrollToOffset).not.toHaveBeenCalled();
    // The pill takes them back, and is gone once they follow again.
    await press(container, "Jump to latest");
    expect(harness.scrollToOffset).toHaveBeenLastCalledWith({ animated: true, offset: 1400 });
    expect(container.querySelector('[aria-label="Jump to latest"]')).toBeNull();

    // With the keyboard up the newest entry is past its inset, not under it.
    const inset = (bottom: number) =>
      list().renderScrollComponent?.({}).props.onContentInsetChange?.({ bottom, top: 0 });
    act(() => {
      inset(300);
      list().onContentSizeChange?.(390, 2100);
    });
    expect(harness.scrollToOffset).toHaveBeenLastCalledWith({ animated: false, offset: 1800 });
    // Where the end was before the keyboard leaves the newest entry under it:
    // a reader who stops there is reading back, and is not pulled down.
    const drag = (y: number) =>
      act(() => {
        list().onScrollBeginDrag?.();
        list().onScroll?.({
          nativeEvent: {
            contentOffset: { x: 0, y },
            contentSize: { height: 2100, width: 390 },
            layoutMeasurement: { height: 600, width: 390 },
          },
        });
        list().onScrollEndDrag?.();
      });
    drag(1500);
    harness.scrollToOffset.mockReset();
    act(() => list().onContentSizeChange?.(390, 2200));
    expect(harness.scrollToOffset).not.toHaveBeenCalled();
    drag(1800);
    act(() => inset(0));

    // Unfolded: the same text, wider, is shorter.
    harness.scrollToOffset.mockReset();
    act(() => {
      list().onLayout?.(layout(700, 744));
      list().onContentSizeChange?.(744, 1500);
    });
    expect(harness.scrollToOffset).toHaveBeenLastCalledWith({ animated: false, offset: 800 });

    // The reader drags back into the history.
    act(() => {
      list().onScrollBeginDrag?.();
      list().onScroll?.({
        nativeEvent: {
          contentOffset: { x: 0, y: 200 },
          contentSize: { height: 1500, width: 744 },
          layoutMeasurement: { height: 700, width: 744 },
        },
      });
      list().onScrollEndDrag?.();
    });
    harness.scrollToOffset.mockReset();
    act(() => {
      list().onLayout?.(layout(600, 390));
      list().onContentSizeChange?.(390, 2000);
    });
    expect(harness.scrollToOffset).not.toHaveBeenCalled();
  });
});

it("goes on taking words once the task is Done elsewhere", async () => {
  const initial = snapshotFor({ entries: [], run: null, threadId: workId });
  const host = fakeHost(initial);
  const { container } = await mount(host, workId);
  host.move({
    ...initial,
    threads: initial.threads.map((thread) =>
      thread.id === workId ? { ...thread, doneAt: at } : thread,
    ),
  });
  await settle();
  expect(text(container)).toContain("Done · Sending reopens it");
  expect(container.querySelector("textarea, input")).not.toBeNull();
});

// Ways a task's page can fail on a phone: it gives no way back to the
// conversation it works for, or offers a way into one the reader cannot open.
describe("a task's way back", () => {
  const withParent = (parentThreadId: string) => {
    const snapshot = snapshotFor({ entries: [], run: null, threadId: workId });
    return {
      ...snapshot,
      threads: snapshot.threads.map((thread) =>
        thread.id === workId ? { ...thread, parentThreadId } : thread,
      ),
    };
  };

  it("leads back to the conversation it works for by name, at the top of the task", async () => {
    const { container } = await mount(fakeHost(withParent(conversationId)), workId);
    const back = button(container, `Back to ${conversationTitle}`);
    expect(back.textContent).toBe(conversationTitle);
    expect(container.querySelector("button")).toBe(back);
  });

  it("offers none into a conversation the reader cannot open", async () => {
    const { container } = await mount(fakeHost(withParent(createId("thread"))), workId);
    expect(container.querySelector('[aria-label^="Back to"]')).toBeNull();
  });
});

async function enableDictation(
  model: "installed" | "download" = "installed",
  microphone: "granted" | "denied" = "granted",
) {
  let listener: ((event: DictationEvent) => void) | undefined;
  let session = "";
  let seq = 0;
  const port: DictationPort = {
    availability: async () => ({
      available: true,
      locale: "en-US",
      languageName: "English",
      model,
      microphone,
    }),
    start: vi.fn(async (id) => {
      session = id;
      seq = 0;
    }),
    download: vi.fn(async (id) => {
      session = id;
      seq = 0;
    }),
    stop: vi.fn(async () => undefined),
    cancel: vi.fn(async () => undefined),
    subscribe: (next) => {
      listener = next;
      return () => {
        listener = undefined;
      };
    },
    openMicrophoneSettings: vi.fn(async () => undefined),
  };
  dictation.dispose();
  dictation = new DictationController({ port, createId: () => crypto.randomUUID() });
  await dictation.refresh();
  return {
    port,
    emit: async (payload: object) => {
      await act(async () => listener?.({ session, seq: ++seq, ...payload } as DictationEvent));
      await settle();
    },
  };
}

describe("Send while dictation is being saved", () => {
  const words = "Check my calendar";
  const original = { attribution: "Agent", excerpt: "Monday", messageId: createId("message") };
  const later = { attribution: "Agent", excerpt: "Friday", messageId: createId("message") };

  async function open(kind: "reply" | "task" | "picker", quoted = false, sendToStop = false) {
    const speech = await enableDictation();
    const host = fakeHost(snapshotFor({ entries: [], run: null, threadId: workId }));
    const files = new MemoryPrivateFilesystem();
    const drafts = createThreadDraftStore({
      filePath: "/private/words.json",
      now: () => new Date(at),
      privateFiles: files,
      saveRetryDelaysMs: [],
    });
    await drafts.load();
    const key = kind === "reply" ? workId : newTaskDraftKey(newDraftId);
    const choice = newTaskExecution(host.client.getSnapshot(), undefined).selection!;
    const gone = { selection: { ...choice, harnessInstanceId: createId("harnessInstance") } };
    if (kind === "picker") await drafts.writePick(deploymentId, userId, key, gone, undefined);
    if (quoted) await drafts.writeDraftQuote(deploymentId, userId, key, original);
    harness.drafts = drafts;
    harness.activeHost = host.client;
    connectFixtureOutbox(host.client, drafts);
    const enqueue = vi.spyOn(hostMessageOutbox(host.client)!, "enqueue");
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    const showTask = async (threadId: string) => {
      await act(async () =>
        root.render(
          <ThreadPane
            deploymentId={deploymentId}
            hostClient={host.client}
            onGone={vi.fn()}
            onOpenThread={vi.fn()}
            requestId={null}
            threadId={threadId}
          />,
        ),
      );
    };
    if (kind === "reply") await showTask(workId);
    else {
      const { NewTaskPane } = await import("../screens/new-task.js");
      await act(async () =>
        root.render(
          <NewTaskPane
            groupId={null}
            onGroup={() => undefined}
            autoFocus={false}
            deploymentId={deploymentId}
            hostClient={host.client}
            onStarted={() => false}
            avoidKeyboard={false}
          />,
        ),
      );
    }
    await settle();
    await press(container, "Start dictation (English)");
    await speech.emit({ type: "listening" });
    await speech.emit({ type: "text", finalized: [words], volatile: [] });
    await press(container, sendToStop ? "Send message" : "Stop dictation");
    const write = files.writeFileAtomic.bind(files);
    const save = Promise.withResolvers<void>();
    const held = vi.spyOn(files, "writeFileAtomic").mockImplementationOnce(async (...args) => {
      await save.promise;
      await write(...args);
    });
    await speech.emit({ type: "ended", reason: "completed", error: null });
    expect(held).toHaveBeenCalledOnce();
    if (!sendToStop) {
      const send = button(container, kind === "picker" ? "Choose an AI" : "Send message");
      expect(send.disabled).toBe(false);
      await act(async () => {
        send.click();
        send.click();
      });
    }
    await settle();
    expect(enqueue).not.toHaveBeenCalled();
    expect(host.dispatch).not.toHaveBeenCalled();
    const release = async (failure?: Error) => {
      await act(async () => {
        if (failure) save.reject(failure);
        else save.resolve();
        await drafts.flush().catch(() => undefined);
      });
      await settle();
    };
    const read = () => drafts.readDraft(deploymentId, userId, key);
    return {
      choice,
      container,
      drafts,
      enqueue,
      files,
      gone,
      held,
      host,
      key,
      read,
      release,
      showTask,
      write,
    };
  }

  it.each(["reply", "task"] as const)("queues the shown words once for %s", async (kind) => {
    const { enqueue, host, release } = await open(kind);
    await release();
    expect(enqueue).toHaveBeenCalledOnce();
    expect(host.dispatch.mock.calls.map(([command]) => command)).toMatchObject([
      {
        type: kind === "reply" ? "thread.sendMessage" : "thread.start",
        content: [{ type: "text", text: words }],
      },
    ]);
  });

  it("opens one AI picker after the write and sends only its choice", async () => {
    const { choice, drafts, enqueue, gone, host, key, release } = await open("picker");
    expect(harness.navigate).not.toHaveBeenCalled();
    await release();
    expect(harness.navigate).toHaveBeenCalledOnce();
    const attempt = harness.navigate.mock.calls[0]![1].pickerAttemptId;
    expect(attempt).toBeTruthy();
    expect(enqueue).not.toHaveBeenCalled();
    await act(async () => {
      await drafts.writePick(deploymentId, userId, key, { selection: choice }, gone);
      finishFirstMessagePickerAttempt(attempt, choice);
    });
    await settle();
    expect(enqueue).toHaveBeenCalledOnce();
    expect(host.dispatch.mock.calls.map(([command]) => command)).toMatchObject([
      {
        type: "thread.start",
        execution: { harnessInstanceId: choice.harnessInstanceId },
        content: [{ type: "text", text: words }],
      },
    ]);
  });

  it.each([
    { before: original, after: later },
    { before: original, after: null },
    { before: null, after: later },
  ])(
    "sends the quote at the tap and keeps the next choice ($before, $after)",
    async ({ before, after }) => {
      const { drafts, enqueue, host, key, read, release } = await open("reply", !!before);
      let changed!: Promise<void>;
      await act(async () => {
        changed = drafts.writeDraftQuote(deploymentId, userId, key, after);
      });
      expect(read()?.quote ?? null).toEqual(after);
      expect(enqueue).not.toHaveBeenCalled();
      await release();
      await act(async () => changed);
      expect(enqueue).toHaveBeenCalledOnce();
      expect(host.dispatch).toHaveBeenCalledOnce();
      const command = host.dispatch.mock.calls[0]![0];
      expect(command).toMatchObject({
        type: "thread.sendMessage",
        content: [{ type: "text", text: words }],
      });
      if (before) expect(command).toHaveProperty("quotedMessageId", before.messageId);
      else expect(command).not.toHaveProperty("quotedMessageId");
      expect(read()?.text ?? "").toBe("");
      expect(read()?.quote ?? null).toEqual(after);
    },
  );

  it.each([
    ["reply", false],
    ["reply", true],
    ["task", false],
    ["task", true],
  ] as const)(
    "reads a native correction before sending the %s (Send stops dictation: %s)",
    async (kind, sendToStop) => {
      const { enqueue, host, release } = await open(kind, false, sendToStop);
      composerEditorFake.ahead = "Check our calendar";
      await release();
      expect(composerEditorFake.ahead).toBeNull();
      expect(enqueue).toHaveBeenCalledOnce();
      expect(host.dispatch.mock.calls.map(([command]) => command)).toMatchObject([
        { content: [{ type: "text", text: "Check our calendar" }] },
      ]);
    },
  );

  it.each(["reply", "task"] as const)(
    "leaves a native composition in the %s field",
    async (kind) => {
      const { enqueue, read, release } = await open(kind);
      composerEditorFake.composing = true;
      composerEditorFake.ahead = "Still composing";
      await release();
      expect(enqueue).not.toHaveBeenCalled();
      expect(read()?.text).toBe("Still composing");
    },
  );

  it.each([later, null])(
    "sends once if clearing the draft fails with a new quote %s",
    async (after) => {
      const { container, drafts, files, held, host, key, read, release, write } = await open(
        "reply",
        true,
      );
      let changed!: Promise<void>;
      await act(async () => {
        changed = drafts.writeDraftQuote(deploymentId, userId, key, after);
      });
      // The held write saves the words. Let the bind succeed, then fail just the clear.
      held.mockImplementationOnce(write).mockRejectedValueOnce(new Error("No space left"));
      await release();
      expect(host.dispatch).toHaveBeenCalledOnce();
      if (hasButton(container, "Send message")) await press(container, "Send message");
      await act(async () => changed);
      expect(host.dispatch).toHaveBeenCalledOnce();
      expect(host.dispatch.mock.calls[0]![0]).toMatchObject({
        quotedMessageId: original.messageId,
        content: [{ type: "text", text: words }],
      });
      expect(read()?.text ?? "").toBe("");
      expect(read()?.quote ?? null).toEqual(after);
      const reopened = createThreadDraftStore({
        filePath: "/private/words.json",
        now: () => new Date(at),
        privateFiles: files,
      });
      await reopened.load();
      const saved = reopened.readDraft(deploymentId, userId, key);
      expect(saved?.text ?? "").toBe("");
      expect(saved?.quote ?? null).toEqual(after);
    },
  );

  it("uses the outbox receipt when Send is pressed on a reopened, uncleared draft", async () => {
    const { container, drafts, enqueue, files, held, host, key, release, showTask, write } =
      await open("reply", true);
    await act(async () => {
      void drafts.writeDraftQuote(deploymentId, userId, key, later).catch(() => undefined);
    });
    held.mockImplementationOnce(write).mockRejectedValue(new Error("No space left"));
    await release();
    expect(host.dispatch).toHaveBeenCalledOnce();
    expect(drafts.readDraft(deploymentId, userId, key)).toMatchObject({ text: "", quote: later });
    held.mockRestore();
    host.move(snapshotFor({ entries: [], run: null, threadId: otherWorkId }));
    await showTask(otherWorkId);
    const reopened = createThreadDraftStore({
      filePath: "/private/words.json",
      now: () => new Date(at),
      privateFiles: files,
    });
    await reopened.load();
    harness.drafts = reopened;
    host.move(snapshotFor({ entries: [], run: null, threadId: workId }));
    await showTask(workId);
    expect(reopened.readDraft(deploymentId, userId, key)).toMatchObject({ text: words });
    await press(container, "Send message");
    expect(enqueue).toHaveBeenCalledTimes(2);
    expect(enqueue.mock.calls[1]![0].idempotencyKey).toBe(enqueue.mock.calls[0]![0].idempotencyKey);
    expect(host.dispatch).toHaveBeenCalledOnce();
    expect(reopened.readDraft(deploymentId, userId, key)?.text ?? "").toBe("");
  });

  it("keeps a later quote with an edit that takes the place of the preview", async () => {
    const { drafts, enqueue, key, read, release } = await open("reply", true);
    await act(async () => {
      void drafts.writeDraftQuote(deploymentId, userId, key, later);
      void drafts.writeDraft(deploymentId, userId, key, "Edited");
    });
    await release();
    await act(async () => drafts.flush());
    expect(enqueue).not.toHaveBeenCalled();
    expect(read()).toMatchObject({ quote: later, text: "Edited" });
  });

  it.each(["reply", "task"] as const)(
    "keeps a failed save out of the outbox for %s",
    async (kind) => {
      const { drafts, enqueue, key, release } = await open(kind);
      await release(new Error("Storage unavailable"));
      expect(enqueue).not.toHaveBeenCalled();
      expect(drafts.readDictatedText(deploymentId, userId, key)).toEqual({
        text: words,
        unsaved: true,
      });
    },
  );

  it("leaves the words in the original task when the person switches tasks", async () => {
    const { drafts, enqueue, host, read, release, showTask } = await open("reply");
    host.move(snapshotFor({ entries: [], run: null, threadId: otherWorkId }));
    await showTask(otherWorkId);
    await release();
    expect(enqueue).not.toHaveBeenCalled();
    expect(read()?.text).toBe(words);
    expect(drafts.readDraft(deploymentId, userId, otherWorkId)).toBeNull();
  });
});

it("dictates at the caret, cancels preview, adopts edits and sends finalized words once", async () => {
  const speech = await enableDictation();
  const host = fakeHost(snapshotFor({ entries: [], run: null, threadId: workId }));
  const { container } = await mount(host, workId);
  await type(container, "Message", "Hi there");
  const field = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')!;
  await act(async () => {
    composerEditorFake.select?.({ start: 2, end: 2 });
  });
  await press(container, "Start dictation (English)");
  await speech.emit({ type: "listening" });
  await speech.emit({ type: "text", finalized: [], volatile: ["my"] });
  expect(field.value).toBe("Hi my there");
  await press(container, "Cancel dictation");
  expect(field.value).toBe("Hi there");
  await act(async () => composerEditorFake.select?.({ start: 3, end: 8 }));
  await press(container, "Start dictation (English)");
  await speech.emit({ type: "listening" });
  await speech.emit({ type: "text", finalized: [], volatile: ["my"] });
  expect(field.value).toBe("Hi my");
  expect(selectionCalls.at(-1)).toEqual({ text: "Hi my", start: 5, end: 5 });
  const calls = selectionCalls.length;
  await act(async () => composerEditorFake.select?.({ start: 0, end: 0 }));
  await speech.emit({ type: "text", finalized: [], volatile: ["my"] });
  expect(selectionCalls).toHaveLength(calls);
  await speech.emit({ type: "text", finalized: [], volatile: ["my friend"] });
  expect(selectionCalls.at(-1)).toEqual({ text: "Hi my friend", start: 12, end: 12 });
  await type(container, "Message", "Hi my there!");
  expect(speech.port.cancel).toHaveBeenCalled();
  expect(field.value).toBe("Hi my there!");
  await press(container, "Start dictation (English)");
  await speech.emit({ type: "listening" });
  await speech.emit({ type: "text", finalized: ["friend"], volatile: [] });
  await press(container, "Send message");
  await press(container, "Send message");
  expect(speech.port.stop).toHaveBeenCalledTimes(1);
  await speech.emit({ type: "ended", reason: "completed", error: null });
  expect(host.dispatch.mock.calls[0]?.[0]).toMatchObject({
    type: "thread.sendMessage",
    content: [{ type: "text", text: "Hi my there! friend" }],
  });
  expect(sent(host.dispatch)).toHaveLength(1);
  expect(selectionCalls).toContainEqual({ text: "Hi my there! friend", start: 19, end: 19 });
});

it("queues words still being dictated into an empty draft on a held Send", async () => {
  const speech = await enableDictation();
  const run = { id: createId("run"), status: "running" } as const;
  const host = fakeHost(snapshotFor({ entries: [], run, threadId: workId }));
  const { container } = await mount(host, workId);
  await press(container, "Start dictation (English)");
  await speech.emit({ type: "listening" });
  await speech.emit({ type: "text", finalized: ["Then the fees"], volatile: [] });
  await act(async () => {
    button(container, "Send message").dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true }),
    );
  });
  await speech.emit({ type: "ended", reason: "completed", error: null });
  expect(host.dispatch.mock.calls.map(([command]) => command)).toMatchObject([
    { content: [{ text: "Then the fees", type: "text" }], delivery: "queue" },
  ]);
});

it("keeps denied permission actionable and downloads without starting the microphone", async () => {
  let speech = await enableDictation("installed", "denied");
  const host = fakeHost(snapshotFor({ entries: [], run: null, threadId: workId }));
  const { container } = await mount(host, workId);
  await press(container, "Start dictation (English)");
  await press(container, "Open Settings");
  expect(speech.port.openMicrophoneSettings).toHaveBeenCalledOnce();
  speech = await enableDictation("download");
  // Re-render the existing composer against its new runtime.
  await type(container, "Message", "download");
  await press(container, "Start dictation (English)");
  await speech.emit({ type: "downloading", progress: 0.42 });
  expect(text(container)).toContain("42%");
  await speech.emit({ type: "ended", reason: "completed", error: null });
  expect(text(container)).toContain("English is ready");
  expect(speech.port.start).not.toHaveBeenCalled();
});

it.each(["failed", "aborted", "unmount", "blur", "read-only"])(
  "does not send after dictation %s",
  async (outcome) => {
    const speech = await enableDictation();
    const host = fakeHost(snapshotFor({ entries: [], run: null, threadId: workId }));
    const { container } = await mount(host, workId);
    await press(container, "Start dictation (English)");
    await speech.emit({ type: "listening" });
    await speech.emit({ type: "text", finalized: ["hello"], volatile: [] });
    await press(container, "Send message");
    if (outcome === "aborted") await type(container, "Message", "edited while finishing");
    if (outcome === "read-only") {
      const next = snapshotFor({ entries: [], run: null, threadId: workId });
      host.move({
        ...next,
        threads: next.threads.map((t) => (t.id === workId ? { ...t, status: "archived" } : t)),
      });
      await settle();
    }
    if (outcome === "unmount") await act(async () => roots.pop()?.unmount());
    if (outcome === "blur")
      await act(async () => {
        for (const cleanup of harness.focusCleanups) cleanup();
      });
    await speech.emit({
      type: "ended",
      reason: outcome === "failed" ? "failed" : "completed",
      error: outcome === "failed" ? "recognition-failed" : null,
    });
    expect(sent(host.dispatch)).toHaveLength(0);
  },
);

it("hides an unsupported mic and disables it while another composer owns dictation", async () => {
  const host = fakeHost(snapshotFor({ entries: [], run: null, threadId: workId }));
  const { container } = await mount(host, workId);
  expect(hasButton(container, "Start dictation (English)")).toBe(false);
  await act(async () => {
    await enableDictation();
  });
  await type(container, "Message", "refresh");
  await act(async () =>
    dictation.start({
      owner: "another",
      read: () => ({ text: "", selection: { start: 0, end: 0 } }),
      commit: () => undefined,
    }),
  );
  expect(button(container, "Start dictation (English)").disabled).toBe(true);
  await act(async () => dictation.cancel("another"));
});

it("clears a failed draft warning when dictation saves the typed words", async () => {
  const speech = await enableDictation();
  const host = fakeHost(snapshotFor({ entries: [], run: null, threadId: workId }));
  const files = new MemoryPrivateFilesystem();
  const { container, drafts } = await mount(host, workId, { files });
  const failure = new Error("The phone's storage is full.");
  vi.spyOn(files, "writeFileAtomic")
    .mockRejectedValueOnce(failure)
    .mockRejectedValueOnce(failure)
    .mockRejectedValueOnce(failure);
  await type(container, "Message", "Typed words");
  const warning = "This draft could not be saved on this phone.";
  await act(async () => {
    await vi.waitFor(
      () => expect(drafts.readDraftUnsaved(deploymentId, userId, workId)).toBe(true),
      {
        timeout: 1700,
      },
    );
  });
  expect(text(container)).toContain(warning);
  await act(async () => composerEditorFake.select?.({ start: 11, end: 11 }));
  await press(container, "Start dictation (English)");
  await speech.emit({ type: "listening" });
  await speech.emit({ type: "text", finalized: ["and more"], volatile: [] });
  await speech.emit({ type: "ended", reason: "completed", error: null });
  expect(drafts.readDraft(deploymentId, userId, workId)?.text).toBe("Typed words and more");
  expect(text(container)).not.toContain(warning);
});

it("recovers dictation that finished after leaving a full reply draft", async () => {
  const speech = await enableDictation();
  const host = fakeHost(snapshotFor({ entries: [], run: null, threadId: workId }));
  const files = new MemoryPrivateFilesystem();
  const { container } = await mount(host, workId, { files });
  const saved = "x".repeat(messageTextPartMaxLength - 10);
  const dictated = "These words must all survive.";
  await type(container, "Message", saved);
  await act(async () => composerEditorFake.select?.({ start: saved.length, end: saved.length }));
  await press(container, "Start dictation (English)");
  await speech.emit({ type: "listening" });
  await speech.emit({ type: "text", finalized: [dictated], volatile: [] });
  await act(async () => roots.pop()?.unmount());
  await speech.emit({ type: "ended", reason: "completed", error: null });
  const reopened = await mount(host, workId, { files });
  expect(reopened.drafts.readDraft(deploymentId, userId, workId)?.text).toBe(saved);
  await press(reopened.container, "Copy dictated text");
  const { setStringAsync } = await import("expo-clipboard");
  expect(setStringAsync).toHaveBeenCalledWith(dictated);
});

it("does not send an empty message when Send finishes a microphone with no speech", async () => {
  const speech = await enableDictation();
  const host = fakeHost(snapshotFor({ entries: [], run: null, threadId: workId }));
  const { container } = await mount(host, workId);
  await press(container, "Start dictation (English)");
  await press(container, "Send message");
  await speech.emit({ type: "ended", reason: "completed", error: null });
  expect(sent(host.dispatch)).toHaveLength(0);
  expect(text(container)).toContain("No speech detected");
});

function voiceController(phase: VoiceSnapshot["phase"]) {
  let snapshot: VoiceSnapshot = { ...idleVoiceSnapshot, available: true, phase };
  const listeners = new Set<() => void>();
  const controller: VoiceControls = {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => snapshot,
    subscribeLevel: () => () => undefined,
    start: vi.fn(async () => undefined),
    startFresh: vi.fn(async () => undefined),
    stop: vi.fn(),
    openThread: vi.fn(async () => null),
    setMuted: vi.fn(),
    dismissNotice: vi.fn(),
  };
  const publish = (patch: Partial<VoiceSnapshot>) => {
    snapshot = { ...snapshot, ...patch };
    for (const listener of listeners) listener();
  };
  return {
    controller,
    move: (phase: VoiceSnapshot["phase"]) => publish({ phase }),
    publish,
  };
}

it("steps dictation aside while voice is active and restores it when idle", async () => {
  const speech = await enableDictation();
  const voice = voiceController("idle");
  const host = fakeHost(snapshotFor({ entries: [], run: null, threadId: workId }));
  const { container, root, pane } = await mount(host, workId);
  await act(async () =>
    root.render(<VoiceContext value={voice.controller}>{pane(() => undefined)}</VoiceContext>),
  );
  expect(hasButton(container, "Start dictation (English)")).toBe(true);
  for (const phase of ["connecting", "listening", "hearing", "thinking", "speaking"] as const) {
    await act(async () => voice.move(phase));
    expect(hasButton(container, "Start dictation (English)"), phase).toBe(false);
    expect(speech.port.start).not.toHaveBeenCalled();
  }
  await act(async () => voice.move("idle"));
  await press(container, "Start dictation (English)");
  expect(speech.port.start).toHaveBeenCalledOnce();
});

it("docks voice above a task composer, floats without one and ignores unfocused docks", async () => {
  const voice = voiceController("listening");
  const host = fakeHost(snapshotFor({ entries: [], run: null, threadId: workId }));
  const { container, root, pane } = await mount(host, workId);
  const draw = async (composer: boolean) =>
    act(async () =>
      root.render(
        <VoiceContext value={voice.controller}>
          <section aria-label="Overlay">
            <VoiceOverlay />
          </section>
          <section aria-label="Task">{composer ? pane(() => undefined) : null}</section>
        </VoiceContext>,
      ),
    );
  const bar = '[aria-label="Voice: Listening"]';
  await draw(true);
  expect(container.querySelector('[aria-label="Task"]')?.querySelector(bar)).not.toBeNull();
  expect(container.querySelector('[aria-label="Overlay"]')?.querySelector(bar)).toBeNull();
  const composer = container.querySelector('[aria-label="Composer"]')!;
  expect(
    container.querySelector(bar)!.compareDocumentPosition(composer) &
      Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  await draw(false);
  expect(container.querySelector('[aria-label="Overlay"]')?.querySelector(bar)).not.toBeNull();
  await draw(true);
  expect(container.querySelector('[aria-label="Overlay"]')?.querySelector(bar)).toBeNull();
  harness.focused = false;
  await draw(true);
  expect(container.querySelector('[aria-label="Task"]')?.querySelector(bar)).toBeNull();
  expect(container.querySelector('[aria-label="Overlay"]')?.querySelector(bar)).not.toBeNull();
  harness.focused = true;
  harness.currentRoute = { name: "Thread" };
  await draw(true);
  expect(container.querySelector('[aria-label="Task"]')?.querySelector(bar)).not.toBeNull();
  expect(container.querySelector('[aria-label="Overlay"]')?.querySelector(bar)).toBeNull();
});

it("floats active voice while its dock's pane is hidden and docks again when visible", async () => {
  const voice = voiceController("listening");
  const host = fakeHost(snapshotFor({ entries: [], run: null, threadId: workId }));
  const { container, root, pane } = await mount(host, workId);
  const draw = async (hidden: boolean) =>
    act(async () =>
      root.render(
        <VoiceContext value={voice.controller}>
          <section aria-label="Overlay">
            <VoiceOverlay />
          </section>
          <section aria-label="Task">
            <Pane hidden={hidden}>{pane(() => undefined)}</Pane>
          </section>
        </VoiceContext>,
      ),
    );
  const bar = '[aria-label="Voice: Listening"]';
  for (const hidden of [true, false, true]) {
    await draw(hidden);
    expect(container.querySelector('[aria-label="Task"]')?.querySelector(bar) !== null).toBe(
      !hidden,
    );
    expect(container.querySelector('[aria-label="Overlay"]')?.querySelector(bar) !== null).toBe(
      hidden,
    );
  }
});

/** The Voice Thread as the Host hands it over: a conversation with no composer. */
function voiceThreadSnapshot(input: {
  readonly entries?: readonly TranscriptEntry[];
  readonly requests?: readonly Request[];
}): TranscriptFixtureSnapshot {
  const snapshot = snapshotFor({
    entries: input.entries ?? [],
    run: null,
    requests: input.requests ?? [],
    threadId: workId,
  });
  return {
    ...snapshot,
    voiceThreadId: workId,
    threads: snapshot.threads.map((thread) =>
      thread.id === workId ? { ...thread, role: "conversation", title: "Voice" } : thread,
    ),
    waitingRequests: (input.requests ?? []).map(waitingOn),
  };
}

function waitingOn(request: Request): TranscriptFixtureSnapshot["waitingRequests"][number] {
  return {
    assignments: [],
    presentation: null,
    request,
    subagent: null,
  } as unknown as TranscriptFixtureSnapshot["waitingRequests"][number];
}

function askedHere(title: string): Request {
  return { ...approval(createId("run"), title), originatingThreadId: workId } as Request;
}

it("docks one request at a time: this task's own first, a task's question behind it", async () => {
  const own = askedHere("Use Numbers on Mac mini?");
  const asked = approval(createId("run"), "Confirm the reservation?");
  const fromTask = {
    ...waitingOn(asked),
    presentation: { threadId: workId, workerThread: { id: conversationId, title: "Book a table" } },
  } as unknown as TranscriptFixtureSnapshot["waitingRequests"][number];
  const cards = (container: HTMLElement) =>
    container.querySelectorAll('[aria-label="Docked request"]');

  const both = await mount(
    fakeHost({
      ...snapshotFor({ entries: [], requests: [own], run: null, threadId: workId }),
      waitingRequests: [waitingOn(own), fromTask],
    }),
    workId,
  );
  expect(cards(both.container)).toHaveLength(1);
  expect(text(both.container)).toContain("Use Numbers on Mac mini?");
  expect(text(both.container)).not.toContain("Confirm the reservation?");

  const taskOnly = await mount(
    fakeHost({
      ...snapshotFor({ entries: [], requests: [], run: null, threadId: workId }),
      waitingRequests: [fromTask],
    }),
    workId,
  );
  expect(cards(taskOnly.container)).toHaveLength(1);
  expect(text(taskOnly.container)).toContain("Confirm the reservation?");
});

function drawVoice(voice: ReturnType<typeof voiceController>, pane: ReactNode): ReactNode {
  return (
    <VoiceContext value={voice.controller}>
      <section aria-label="Overlay">
        <VoiceOverlay />
      </section>
      <section aria-label="Pane">{pane}</section>
    </VoiceContext>
  );
}

const inDock = (container: HTMLElement, selector: string) =>
  container.querySelector('[data-testid="composer-dock"]')?.querySelector(selector) ?? null;

describe("the Voice Thread", () => {
  it("offers an explicit fresh start on the named computer only after removal, then keeps these calls readable", async () => {
    const voice = voiceController("idle");
    voice.publish({ available: false });
    const original = voiceThreadSnapshot({ entries: [said("Keep these words", null)] });
    const removed = { id: workId, createdAt: at, removed: true };
    const settings = {
      ...original.personalSettings!,
      voiceThreadId: workId,
      voiceHistories: [removed],
    };
    const snapshot = { ...original, personalSettings: settings };
    const host = fakeHost(snapshot);
    harness.activeHost = host.client;
    const onOpenThread = vi.fn();
    const { container, root, pane } = await mount(host, workId, { onOpenThread });
    await act(async () =>
      root.render(
        drawVoice(
          voice,
          pane(() => undefined),
        ),
      ),
    );
    const replacement = voiceRecovery(snapshot)!.account!;
    expect(text(container)).toContain(replacement.label);
    expect(text(container)).toContain("Approval will be required");
    expect(container.querySelector('[aria-label^="Model:"]')).toBeNull();
    expect(voice.controller.startFresh).not.toHaveBeenCalled();
    await press(container, `Start fresh with ${replacement.label}`);
    expect(voice.controller.startFresh).toHaveBeenCalledExactlyOnceWith(workId, {
      environmentId: replacement.environmentId,
      harnessInstanceId: replacement.harnessInstanceId,
    });
    expect(voice.controller.start).not.toHaveBeenCalled();
    const next = createId("thread");
    host.move({
      ...snapshot,
      voiceThreadId: next,
      personalSettings: {
        ...settings,
        voiceThreadId: next,
        voiceHistories: [{ id: next, createdAt: at, removed: false }, removed],
      },
    });
    await settle();
    expect(text(container)).toContain("Keep these words");
    expect(onOpenThread).not.toHaveBeenCalled();
    await press(container, "Open current Voice history");
    expect(onOpenThread).toHaveBeenCalledExactlyOnceWith(next);
    expect(container.querySelector('[aria-label="Composer"], [aria-label^="Model:"]')).toBeNull();
    expect(hasButton(container, "Talk to Opensteer")).toBe(false);
    expect(hasButton(container, "Start fresh")).toBe(false);
    await act(async () => voice.move("listening"));
    expect(inDock(container, '[aria-label="Voice: Listening"]')).not.toBeNull();
  });

  it("never offers to replace an offline computer, or starts without an eligible account", async () => {
    const voice = voiceController("idle");
    voice.publish({ available: false });
    const original = voiceThreadSnapshot({});
    const offline = {
      ...original,
      environments: original.environments.map((item) => ({ ...item, connected: false })),
      personalSettings: {
        ...original.personalSettings!,
        voiceThreadId: workId,
        voiceHistories: [{ id: workId, createdAt: at, removed: false }],
      },
    };
    const host = fakeHost(offline);
    harness.activeHost = host.client;
    const { container, root, pane } = await mount(host, workId);
    await act(async () =>
      root.render(
        drawVoice(
          voice,
          pane(() => undefined),
        ),
      ),
    );
    expect(button(container, "Talk to Opensteer").disabled).toBe(true);
    expect(hasButton(container, "Start fresh")).toBe(false);
    host.move({
      ...offline,
      personalSettings: {
        ...offline.personalSettings,
        voiceHistories: [{ id: workId, createdAt: at, removed: true }],
      },
    });
    await settle();
    expect(text(container)).toContain("Connect a computer");
    expect(button(container, "Start fresh").disabled).toBe(true);
    expect(voice.controller.startFresh).not.toHaveBeenCalled();
  });

  it("offers a call where the composer would be, and the call's bar takes that place", async () => {
    const voice = voiceController("idle");
    const host = fakeHost(voiceThreadSnapshot({}));
    harness.activeHost = host.client;
    const { container, root, pane } = await mount(host, workId);
    await act(async () =>
      root.render(
        drawVoice(
          voice,
          pane(() => undefined),
        ),
      ),
    );

    expect(container.querySelector('[aria-label="Composer"]')).toBeNull();
    expect(inDock(container, '[aria-label="Talk to Opensteer"]')).not.toBeNull();
    await press(container, "Talk to Opensteer");
    expect(voice.controller.start).toHaveBeenCalledOnce();
    await press(container, `Model: ${base.threads.find(({ id }) => id === workId)!.modelLabel}`);
    expect(harness.navigate).toHaveBeenCalledExactlyOnceWith("ThreadSettings", {
      deploymentId,
      threadId: workId,
    });

    await act(async () => voice.move("listening"));
    expect(inDock(container, '[aria-label="Voice: Listening"]')).not.toBeNull();
    expect(hasButton(container, "Talk to Opensteer")).toBe(false);
    // The model is the start bar's, so a call leaves no way to change it.
    expect(container.querySelector('[aria-label^="Model:"]')).toBeNull();
    expect(
      container.querySelector('[aria-label="Overlay"]')?.querySelector('[aria-label^="Voice:"]'),
    ).toBeNull();

    await act(async () => voice.move("idle"));
    expect(inDock(container, '[aria-label="Talk to Opensteer"]')).not.toBeNull();
  });

  it("keeps the way to retry under a notice, and says why when voice cannot start", async () => {
    const voice = voiceController("idle");
    const host = fakeHost(voiceThreadSnapshot({}));
    harness.activeHost = host.client;
    const { container, root, pane } = await mount(host, workId);
    await act(async () =>
      root.render(
        drawVoice(
          voice,
          pane(() => undefined),
        ),
      ),
    );
    await act(async () =>
      voice.publish({
        notice: { action: null, kind: "connection-failed", message: "Couldn't connect." },
      }),
    );
    expect(text(container)).toContain("Couldn't connect.");
    expect(button(container, "Talk to Opensteer").disabled).toBe(false);
    await act(async () => voice.publish({ available: false, notice: null }));
    expect(button(container, "Talk to Opensteer").disabled).toBe(true);
    expect(text(container)).toContain("Voice isn’t available right now");
  });

  it("docks what it asks while no call is on, and only the call's bar carries it on a call", async () => {
    const request = askedHere("Send the note to Maya?");
    const voice = voiceController("idle");
    const host = fakeHost(voiceThreadSnapshot({ requests: [request] }));
    harness.activeHost = host.client;
    const { container, root, pane } = await mount(host, workId);
    await act(async () =>
      root.render(
        drawVoice(
          voice,
          pane(() => undefined),
        ),
      ),
    );
    const cards = () => container.querySelectorAll('[aria-label="Docked request"]');
    expect(cards()).toHaveLength(1);

    await act(async () => voice.move("listening"));
    expect(cards()).toHaveLength(0);
    await act(async () =>
      voice.publish({ ask: { kind: "request", others: 2, requestId: request.id } }),
    );
    expect(cards()).toHaveLength(1);
    const bar = container.querySelector('[aria-label="Voice: Listening"]')!;
    expect(
      cards()[0]!.compareDocumentPosition(bar) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(text(container)).toContain("2 more waiting");
  });

  it("carries the question on the bar over a screen with no dock", async () => {
    const request = askedHere("Send the note to Maya?");
    const voice = voiceController("listening");
    const host = fakeHost(voiceThreadSnapshot({ requests: [request] }));
    harness.activeHost = host.client;
    const { container, root } = await mount(host, workId);
    await act(async () => root.render(drawVoice(voice, null)));
    await act(async () =>
      voice.publish({ ask: { kind: "request", others: 0, requestId: request.id } }),
    );
    const overlay = container.querySelector('[aria-label="Overlay"]')!;
    expect(overlay.querySelectorAll('[aria-label="Docked request"]')).toHaveLength(1);
    expect(text(container)).not.toContain("more waiting");
  });

  it("does not dock on a task's own composer what the call's bar already carries", async () => {
    const worked = askedHere("Book the flight?");
    const voice = voiceController("listening");
    const host = fakeHost({
      ...snapshotFor({ entries: [], requests: [worked], run: null, threadId: workId }),
      waitingRequests: [waitingOn(worked)],
    });
    harness.activeHost = host.client;
    const { container, root, pane } = await mount(host, workId);
    await act(async () =>
      root.render(
        drawVoice(
          voice,
          pane(() => undefined),
        ),
      ),
    );
    const cards = () => container.querySelectorAll('[aria-label="Docked request"]');
    expect(cards()).toHaveLength(1);
    await act(async () =>
      voice.publish({ ask: { kind: "request", others: 0, requestId: worked.id } }),
    );
    expect(cards()).toHaveLength(1);
  });

  it("shows the Passwords offer on the bar in the Request's place", async () => {
    const voice = voiceController("listening");
    const host = fakeHost(voiceThreadSnapshot({}));
    harness.activeHost = host.client;
    const { container, root, pane } = await mount(host, workId);
    await act(async () =>
      root.render(
        drawVoice(
          voice,
          pane(() => undefined),
        ),
      ),
    );
    await act(async () =>
      voice.publish({
        ask: {
          kind: "passwords",
          offer: { credential: "login", need: "not-set-up", site: "example.com" },
        },
      }),
    );
    expect(occurrences(container, "Opensteer Passwords")).toBe(1);
  });

  it("reads a call's opening as a divider here, and the same words as a message anywhere else", async () => {
    const opening = said(voiceCallSeed, null);
    const divider = `[aria-label="${voiceCallSeed} at ${formatClockTime(opening.createdAt)}"]`;
    const voice = fakeHost(voiceThreadSnapshot({ entries: [opening] }));
    const onVoice = await mount(voice, workId);
    expect(onVoice.container.querySelector(divider)).not.toBeNull();

    const task = fakeHost(snapshotFor({ entries: [opening], run: null, threadId: workId }));
    const onTask = await mount(task, workId);
    expect(onTask.container.querySelector(divider)).toBeNull();
    expect(text(onTask.container)).toContain(voiceCallSeed);
  });

  it("redraws neither the pane nor the composer for a caption's tokens or the task count", async () => {
    const voice = voiceController("hearing");
    const host = fakeHost(snapshotFor({ entries: [], run: null, threadId: workId }));
    harness.activeHost = host.client;
    const { container, root, pane } = await mount(host, workId);
    await act(async () =>
      root.render(
        drawVoice(
          voice,
          pane(() => undefined),
        ),
      ),
    );
    const renders = harness.paneRenders;
    for (const heard of ["Book", "Book the", "Book the flight"])
      await act(async () => voice.publish({ heard }));
    await act(async () => voice.publish({ tasks: 2 }));
    expect(text(container)).toContain("Book the flight");
    expect(text(container)).toContain("2 tasks");
    expect(harness.paneRenders).toBe(renders);
  });
});

it.each(["voice", "task"] as const)(
  "edits and forks what was said in a task, never in a Voice conversation: %s",
  async (purpose) => {
    // Opened from a saved start, before the settings that name it as Voice are read.
    const snapshot = snapshotFor({ entries: [said("Hello", null)], run: null, threadId: workId });
    const host = fakeHost({
      ...snapshot,
      voiceThreadId: null,
      threads: snapshot.threads.map((thread) =>
        thread.id === workId ? { ...thread, purpose } : thread,
      ),
    });
    const { container } = await mount(host, workId);
    expect(text(container)).toContain("Hello");
    for (const action of ["Edit from here", "Fork from here"])
      expect(text(container).includes(action)).toBe(purpose === "task");
  },
);

it("offers voice on Home's composer but not on a new task's", async () => {
  const { FirstMessageComposer } = await import("./first-message.js");
  const host = fakeHost({
    ...snapshotFor({ entries: [], run: null, threadId: workId }),
    voiceThreadId: null,
  });
  const { container, root } = await mount(host, workId);
  const voice = voiceController("idle");
  const staged = {
    items: [],
    notice: null,
    pick: vi.fn(),
    remove: vi.fn(),
    retry: vi.fn(),
  } as unknown as Parameters<typeof FirstMessageComposer>[0]["staged"];
  const draw = (home: boolean) => (
    <VoiceContext value={voice.controller}>
      <FirstMessageComposer
        blocker={null}
        execution={newTaskExecution(host.client.getSnapshot(), undefined)}
        hostClient={host.client}
        inputRef={{ current: null }}
        onChangeText={vi.fn()}
        onChooseAI={vi.fn()}
        onSend={vi.fn()}
        placeholder="Task"
        quote={null}
        onRemoveQuote={vi.fn()}
        savedAttachmentKeys={[]}
        selectionLabel="Choose AI"
        sending={false}
        staged={staged}
        text=""
        avoidKeyboard={false}
        usageScope={{ deploymentId: "test-deployment", userId: "test-user" }}
        {...(home ? { voice: true } : {})}
      >
        {null}
      </FirstMessageComposer>
    </VoiceContext>
  );
  await act(async () => root.render(draw(true)));
  expect(hasButton(container, "Talk to Opensteer")).toBe(true);
  await press(container, "Talk to Opensteer");
  expect(voice.controller.start).toHaveBeenCalledOnce();
  await act(async () => root.render(draw(false)));
  expect(hasButton(container, "Talk to Opensteer")).toBe(false);
  await act(async () => voice.move("listening"));
  expect(container.querySelector('[aria-label="Voice: Listening"]')).not.toBeNull();
});

it("blurs the Android reply when Back hides the software keyboard", async () => {
  const { Keyboard, Platform } = await import("react-native");
  const platform = Platform.OS;
  const hide = new Set<() => void>();
  const events = vi.spyOn(Keyboard, "addListener").mockImplementation((name, listener) => {
    const handle = listener as () => void;
    if (name === "keyboardDidHide") hide.add(handle);
    return { remove: () => hide.delete(handle) };
  });
  try {
    Object.assign(Platform, { OS: "android" });
    const host = fakeHost(snapshotFor({ entries: [], run: null, threadId: workId }));
    const { container } = await mount(host, workId, { tabDock: true });
    const editor = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')!;
    harness.blur.mockImplementation(() => editor.blur());
    await focus(container);
    expect(document.activeElement).toBe(editor);
    await act(async () => {
      for (const handler of hide) handler();
    });
    expect(harness.blur).toHaveBeenCalledOnce();
    expect(document.activeElement).not.toBe(editor);
    expect(hide.size).toBe(0);
  } finally {
    events.mockRestore();
    Object.assign(Platform, { OS: platform });
  }
});

async function mountDockedReply() {
  const { TabDockRoomContext, TabDockYieldContext } = await import("../shell/tab-dock-room.js");
  const host = fakeHost(snapshotFor({ entries: [], run: null, threadId: workId }));
  const { container, root, pane } = await mount(host, workId, { tabDock: true });
  const release = vi.fn();
  const yieldRow = vi.fn(() => release);
  await act(async () =>
    root.render(
      <TabDockRoomContext value={{ reserve: 100, reserved: { value: 1 } } as never}>
        <TabDockYieldContext value={yieldRow}>{pane(() => undefined)}</TabDockYieldContext>
      </TabDockRoomContext>,
    ),
  );
  const shape = () =>
    container.querySelector('[aria-label="Composer"]')?.getAttribute("data-shape");
  const editor = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')!;
  return { container, editor, release, shape, yieldRow };
}

it("says nothing of the main computer while it is there, and its offline status in the header", async () => {
  const initial = snapshotFor({ entries: [], run: null, threadId: workId });
  const host = fakeHost(initial);
  const { container, headers } = await mount(host, workId, { header: true });
  const id = initial.threads.find((thread) => thread.id === workId)!.environmentId;
  const environment = initial.environments.find((env) => env.id === id)!;
  const name =
    initial.machines.find((machine) => machine.id === environment.runnerId)?.name ??
    environment.name;
  const menu = () =>
    container.querySelector("header [data-menu-title]")?.getAttribute("data-menu-title");
  // The main computer is where a task is expected to run, so nothing says it.
  expect(menu()).not.toContain("Runs on");
  expect(headers.at(-1)?.connectionLabel).toBeNull();
  await focus(container);
  const bar = container.querySelector('[aria-label="Composer"]')!;
  expect(bar.querySelector('[aria-label^="Runs on "]')).toBeNull();
  expect(bar.textContent).not.toContain(name);
  host.move({
    ...initial,
    loadedResources: ["environment", "harness", "harness-catalog"],
    environments: initial.environments.map((env) =>
      env.id === id ? { ...env, status: "disconnected", connected: false } : env,
    ),
  });
  await settle();
  expect(container.querySelector("header")?.textContent).toContain(`${name} offline`);
  host.move({
    ...initial,
    loadedResources: ["environment", "harness", "harness-catalog"],
    environments: initial.environments.map((env) =>
      env.id === id
        ? {
            ...env,
            connected: false,
            managedWorkspace: true,
            status: "disconnected",
            workspaceReturn: {
              reason: "restarting",
              expectedAt: "2026-12-26T12:02:00.000Z",
              expiresAt: "2026-12-26T12:04:00.000Z",
            },
          }
        : env,
    ),
  });
  await settle();
  expect(container.querySelector("header")?.textContent).toContain("Restarting, about 2 min");
  expect(container.querySelector("header")?.textContent).not.toContain("offline");
  const returning = host.client.getSnapshot();
  host.move({ ...returning, mainComputer: mockMainComputerStatus("moving-packing") });
  await settle();
  expect(text(container)).toContain("Switching to Alex's MacBook Pro.");
  expect(container.querySelector("header")?.textContent).not.toContain("Restarting");
  expect(container.querySelector("header")?.textContent).not.toContain("offline");
  host.move({ ...returning, mainComputer: mockMainComputerStatus("ok") });
  await settle();
  expect(container.querySelector("header")?.textContent).toContain("Restarting, about 2 min");
  // A Cloud Computer that a task wakes is asleep, not gone.
  host.move({
    ...initial,
    loadedResources: ["environment", "harness", "harness-catalog"],
    environments: initial.environments.map((env) =>
      env.id === id
        ? {
            ...env,
            can: { executeTasks: true, wakeWorkspace: true },
            connected: false,
            managedWorkspace: true,
            status: "disconnected",
          }
        : env,
    ),
  });
  await settle();
  expect(container.querySelector("header")?.textContent).toContain(`${name} asleep`);
  // Tapping back into the reply starts it, even when the field already has focus.
  const wake = vi.fn(async () => ({ ok: true, data: {} }));
  Object.defineProperty(host.client.rpc, "machines.wakeWorkspace", {
    configurable: true,
    value: wake,
  });
  await act(async () => {
    container
      .querySelector('textarea[aria-label="Message"]')!
      .dispatchEvent(new Event("touchstart", { bubbles: true }));
  });
  expect(wake.mock.calls).toEqual([[{ environmentId: id }]]);
  await type(container, "Message", "A");
  await type(container, "Message", "And");
  expect(wake.mock.calls).toEqual([[{ environmentId: id }]]);
  expect(container.querySelector("header")?.textContent).toContain(`${name} waking`);
  // Sent, it says what the task waits for, not "Starting" on a computer that is asleep.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const asleep = host.client.getSnapshot() as typeof initial;
  const run = { createdAt: at, id: "run_1", runOrdinal: 1, threadId: workId };
  host.move({
    ...asleep,
    runQueue: [{ ...run, status: "queued" }],
    threads: asleep.threads.map((thread) =>
      thread.id === workId ? { ...thread, status: "running" } : thread,
    ),
  });
  await act(async () => vi.advanceTimersByTimeAsync(0));
  expect(container.textContent).toContain(
    `Waking ${environment.name}. This starts once it connects.`,
  );
  expect(container.querySelector("header")?.textContent).toContain(`${name} waking`);
  // After a minute it says that this is long, and not of a wake that is as long as most.
  await act(async () => vi.advanceTimersByTimeAsync(45_000));
  expect(container.textContent).not.toContain("longer than usual");
  await act(async () => vi.advanceTimersByTimeAsync(15_000));
  expect(container.textContent).toContain("once it connects. This is taking longer than usual.");
  vi.useRealTimers();
  // Opened while it sleeps, the task starts it at once.
  await mount(host, workId, {});
  expect(wake).toHaveBeenCalledTimes(2);
});

it("shows the Account notice when opening a task and while its reply waits", async () => {
  const initial = snapshotFor({
    entries: [said("Check the receipts", null)],
    run: null,
    threadId: workId,
  });
  const id = initial.threads.find((thread) => thread.id === workId)!.environmentId;
  const asleep: TranscriptFixtureSnapshot = {
    ...initial,
    loadedResources: ["environment", "harness", "harness-catalog"],
    environments: initial.environments.map((env) =>
      env.id === id
        ? {
            ...env,
            can: { executeTasks: true, wakeWorkspace: true },
            connected: false,
            managedWorkspace: true,
            status: "disconnected",
          }
        : env,
    ),
  };
  const host = fakeHost(asleep);
  const message = "This computer rests until 2027-01-08 00:00 UTC.";
  const reset = "your time (2027-01-08 00:00 UTC).";
  const wake = vi.fn(async () => ({
    ok: false,
    error: { code: "runner_offline", reason: "workspace-wake-notice", message },
  }));
  Object.defineProperty(host.client.rpc, "machines.wakeWorkspace", {
    configurable: true,
    value: wake,
  });
  const { container } = await mount(host, workId, { header: true });
  await settle();
  expect(wake).toHaveBeenCalledOnce();
  expect(occurrences(container, reset)).toBe(1);
  expect(container.querySelector("header")?.textContent).not.toMatch(/asleep|waking/iu);
  await type(container, "Message", "Check the dates");
  const run = {
    createdAt: at,
    id: "run_1",
    runOrdinal: 1,
    threadId: workId,
    status: "queued",
  } as const;
  const queued: TranscriptFixtureSnapshot = {
    ...asleep,
    runQueue: [run],
    threads: asleep.threads.map((thread) =>
      thread.id === workId ? { ...thread, status: "running" } : thread,
    ),
  };
  host.move(queued);
  await settle();
  expect(occurrences(container, reset)).toBe(1);
  expect(text(container)).not.toContain("This starts once it connects.");
  expect(text(container)).toContain("Queued.");
  host.move({ ...queued, runQueue: [{ ...run, startHoldReason: "previous-stop-unconfirmed" }] });
  await settle();
  expect(text(container)).toContain("couldn’t confirm the last Run stopped");
  expect(occurrences(container, reset)).toBe(1);
  host.move(initial);
  await settle();
  expect(text(container)).not.toContain(reset);
});

it("opens a linked task once when it arrives after the screen", async () => {
  const message = said("Check the changes", null);
  const initial = snapshotFor({ entries: [message], run: null, threadId: workId });
  const environmentId = initial.threads.find(({ id }) => id === workId)!.environmentId;
  const loaded: TranscriptFixtureSnapshot = {
    ...initial,
    environments: initial.environments.map((env) =>
      env.id === environmentId
        ? {
            ...env,
            can: { executeTasks: true, wakeWorkspace: true },
            connected: false,
            managedWorkspace: true,
            status: "disconnected",
          }
        : env,
    ),
  };
  const host = fakeHost({
    ...loaded,
    environments: [],
    threadLookups: { [workId]: "loading" },
    threads: loaded.threads.filter(({ id }) => id !== workId),
    transcripts: {},
  });
  const wake = vi.fn(async () => ({ ok: true, data: {} }));
  Object.defineProperty(host.client.rpc, "machines.wakeWorkspace", {
    configurable: true,
    value: wake,
  });
  const { rerender } = await mount(host, workId, { messageId: message.id });
  expect(wake).not.toHaveBeenCalled();
  await act(async () => host.move({ ...loaded, environments: [] }));
  expect(wake).not.toHaveBeenCalled();
  await act(async () => host.move(loaded));
  expect(wake.mock.calls).toEqual([[{ environmentId }]]);

  // Returning is not a new opening, even after the duplicate guard has expired.
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
  onTestFinished(() => clock.mockRestore());
  harness.focused = false;
  await rerender();
  harness.focused = true;
  await rerender();
  expect(wake).toHaveBeenCalledOnce();
});

it("leaves a computer asleep when the app returns to a task", async () => {
  const initial = snapshotFor({ entries: [], run: null, threadId: workId });
  const environmentId = initial.threads.find(({ id }) => id === workId)!.environmentId;
  const host = fakeHost(initial);
  const wake = vi.fn(async () => ({ ok: true, data: {} }));
  Object.defineProperty(host.client.rpc, "machines.wakeWorkspace", {
    configurable: true,
    value: wake,
  });
  const { root, pane, container } = await mount(host, workId);
  const show = async (focused: boolean) => {
    harness.focused = focused;
    await act(async () => root.render(pane(() => undefined)));
  };
  await show(false);
  await act(async () =>
    host.move({
      ...initial,
      environments: initial.environments.map((env) =>
        env.id === environmentId
          ? {
              ...env,
              can: { executeTasks: true, wakeWorkspace: true },
              connected: false,
              managedWorkspace: true,
              status: "disconnected",
            }
          : env,
      ),
    }),
  );
  await act(() => harness.appListeners.forEach((listener) => listener("background")));
  await act(() => harness.appListeners.forEach((listener) => listener("active")));
  expect(wake).not.toHaveBeenCalled();
  await show(true);
  expect(wake).not.toHaveBeenCalled();
  // An app that only comes to the front again, as after a glance at the lock screen, asks nothing.
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
  onTestFinished(() => clock.mockRestore());
  await act(() => harness.appListeners.forEach((listener) => listener("background")));
  await act(() => harness.appListeners.forEach((listener) => listener("active")));
  expect(wake).not.toHaveBeenCalled();
  await type(container, "Message", "A");
  expect(wake.mock.calls).toEqual([[{ environmentId }]]);
});

it("offers references while an @ is open at the caret", async () => {
  const { container, editor } = await mountDockedReply();
  await focus(container);
  await type(container, "Message", "Check @ this");
  await act(async () => composerEditorFake.select!({ start: 7, end: 7 }));
  expect(editor.value).toBe("Check @ this");
  expect(container.querySelector('[aria-label="References"]')).not.toBeNull();
  await type(container, "Message", "Check ");
  expect(container.querySelector('[aria-label="References"]')).toBeNull();
  await type(container, "Message", "@");
  await act(async () => composerEditorFake.select!({ start: 1, end: 1 }));
  expect(container.querySelector('[aria-label="References"]')).not.toBeNull();
});

it("holds the reply at its current width while the + menu takes focus", async () => {
  const { container, editor, release, shape, yieldRow } = await mountDockedReply();
  const actions = () => container.querySelector('[aria-label="Thread actions"]')!;
  const touch = async (element: Element) => {
    await act(async () => {
      element.dispatchEvent(new Event("touchstart", { bubbles: true }));
    });
  };
  const close = async () => {
    await act(async () => {
      actions().dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Escape" }));
    });
  };
  await touch(actions());
  expect(shape()).toBe("capsule");
  expect(yieldRow).not.toHaveBeenCalled();
  await close();

  await focus(container);
  await touch(actions());
  await act(async () => editor.blur());
  expect(shape()).toBe("rounded");
  expect(release).not.toHaveBeenCalled();
  await close();
  expect(shape()).toBe("capsule");
  expect(release).toHaveBeenCalledOnce();

  // SwiftUI can dismiss without a close event. The next transcript touch releases the row.
  await focus(container);
  await touch(actions());
  await act(async () => editor.blur());
  expect(shape()).toBe("rounded");
  await touch(container.querySelector('[data-testid="transcript-list"]')!);
  expect(shape()).toBe("capsule");
  expect(release).toHaveBeenCalledTimes(2);
  expect(container.querySelector('textarea[aria-label="Message"]')).toBe(editor);
});

it("gives a focused reply the whole row, then restores the switch beside the same draft", async () => {
  const { container, editor, release, shape, yieldRow } = await mountDockedReply();
  expect(shape()).toBe("capsule");
  expect(yieldRow).not.toHaveBeenCalled();
  await focus(container);
  expect(yieldRow).toHaveBeenCalledOnce();
  expect(shape()).toBe("rounded");
  const draft = "Try the other cover\nwith a smaller title";
  await type(container, "Message", draft);
  expect(release).not.toHaveBeenCalled();
  await act(async () => editor.blur());
  expect(release).toHaveBeenCalledOnce();
  expect(shape()).toBe("capsule");
  expect(container.querySelector('[data-testid="composer-rest-line"]')?.textContent).toBe(
    "Try the other cover",
  );
  await focus(container);
  expect(container.querySelector('textarea[aria-label="Message"]')).toBe(editor);
  expect(editor.value).toBe(draft);
  expect(shape()).toBe("rounded");
});

it("shows what a first message carries over its resting line, and keeps the dock beside it", async () => {
  const { FirstMessageComposer } = await import("./first-message.js");
  const { TabDockYieldContext } = await import("../shell/tab-dock-room.js");
  const host = fakeHost(snapshotFor({ entries: [], run: null, threadId: workId }));
  const { container, root } = await mount(host, workId);
  let yields = 0;
  const stepAside = () => {
    yields += 1;
    return () => {
      yields -= 1;
    };
  };
  const file = (status: "uploading" | "error" | "ready") => ({
    attachmentId: status === "ready" ? "attachment-1" : null,
    error: status === "error" ? "The connection dropped." : null,
    localUri: "file:///private/report.pdf",
    mediaType: "application/pdf",
    name: "report.pdf",
    retryable: true,
    sizeBytes: 2048,
    status,
  });
  const draw = (input: {
    readonly items?: readonly ReturnType<typeof file>[];
    readonly notice?: string | null;
    readonly quote?: boolean;
  }) => (
    <TabDockYieldContext value={stepAside}>
      <FirstMessageComposer
        blocker={null}
        execution={newTaskExecution(host.client.getSnapshot(), undefined)}
        hostClient={host.client}
        inputRef={{ current: null }}
        onChangeText={vi.fn()}
        onChooseAI={vi.fn()}
        onSend={vi.fn()}
        placeholder="Task"
        quote={
          input.quote === true
            ? { attribution: "Opensteer", excerpt: "The flight is booked", messageId: "msg-1" }
            : null
        }
        onRemoveQuote={vi.fn()}
        savedAttachmentKeys={[]}
        selectionLabel="Choose AI"
        sending={false}
        staged={
          {
            dismissNotice: vi.fn(),
            items: input.items ?? [],
            notice: input.notice ?? null,
            pick: vi.fn(),
            remove: vi.fn(),
            retry: vi.fn(),
            waiting: false,
          } as unknown as Parameters<typeof FirstMessageComposer>[0]["staged"]
        }
        tabDock
        text=""
        avoidKeyboard={false}
        usageScope={{ deploymentId: "test-deployment", userId: "test-user" }}
      >
        {null}
      </FirstMessageComposer>
    </TabDockYieldContext>
  );
  const shape = () =>
    container.querySelector<HTMLElement>('[aria-label="Composer"]')?.dataset["shape"];
  const cases = [
    [{ items: [file("ready")] }, "report.pdf"],
    [{ items: [file("uploading")] }, "Uploading…"],
    [{ items: [file("error")] }, "report.pdf couldn’t upload."],
    [{ notice: "2 files were not added." }, "2 files were not added."],
    [{ quote: true }, "The flight is booked"],
  ] as const;
  for (const [carried, said] of cases) {
    await act(async () => root.render(draw(carried)));
    expect(text(container)).toContain(said);
    // Nothing it carries opens the bar or sends the dock away: only being used does.
    expect(shape()).toBe("capsule");
    expect(yields).toBe(0);
  }
});

it("hands a new task to its transcript, with the page Ask started it from, without showing the empty starter again", async () => {
  const { NewTaskPane } = await import("../screens/new-task.js");
  const page = includedPage();
  const host = fakeHost(snapshotFor({ entries: [], run: null, threadId: workId }));
  const drafts = createThreadDraftStore({
    filePath: "/private/new-task.json",
    now: () => new Date(at),
    privateFiles: new MemoryPrivateFilesystem(),
  });
  await drafts.load();
  const draftKey = newTaskDraftKey(newDraftId);
  await drafts.writeDraft(deploymentId, userId, draftKey, "Research this question");
  await drafts.writeDraftPlaces(deploymentId, userId, draftKey, [page]);
  harness.drafts = drafts;
  connectFixtureOutbox(host.client, drafts);
  harness.activeHost = host.client;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  const onStarted = vi.fn(() => {
    root.render(
      <ThreadPane
        deploymentId={deploymentId}
        hostClient={host.client}
        onGone={vi.fn()}
        onOpenThread={vi.fn()}
        requestId={null}
        threadId={workId}
      />,
    );
    return true;
  });
  await act(async () =>
    root.render(
      <NewTaskPane
        groupId={null}
        onGroup={() => undefined}
        autoFocus={false}
        deploymentId={deploymentId}
        hostClient={host.client}
        onStarted={onStarted}
        avoidKeyboard={false}
      />,
    ),
  );
  // The page stands on the message at rest and while it is written.
  expect(text(container)).toContain("Research page");
  const flashes: string[] = [];
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      for (const added of record.addedNodes) {
        if (added.textContent?.includes("Research something and write it up")) {
          flashes.push(added.textContent);
        }
      }
    }
  });
  observer.observe(container, { childList: true, subtree: true });
  try {
    await act(async () => {
      const send = container.querySelector<HTMLButtonElement>('[aria-label="Send message"]');
      expect(send?.disabled).toBe(false);
      send!.click();
    });
    await settle();
    expect(onStarted).toHaveBeenCalledExactlyOnceWith(workId);
    // The task drew it from what this phone sent, before its own transcript came back.
    expect(flashes).toEqual([]);
    expect(host.dispatch.mock.calls.map(([command]) => command)).toEqual([
      expect.objectContaining({
        type: "thread.start",
        content: [{ type: "text", text: "Research this question" }, page],
      }),
    ]);
  } finally {
    observer.disconnect();
  }
});

it("becomes the task as Send is pressed, before the Host has made it", async () => {
  const { NewTaskPane } = await import("../screens/new-task.js");
  const host = fakeHost(snapshotFor({ entries: [], run: null, threadId: workId }));
  const answer = Promise.withResolvers<Awaited<ReturnType<typeof host.dispatch>>>();
  host.dispatch.mockReturnValueOnce(answer.promise);
  const { container, drafts, root } = await mount(host, workId);
  harness.activeHost = host.client;
  await drafts.writeDraft(deploymentId, userId, newTaskDraftKey(newDraftId), "Compare quotes");
  const onStarted = vi.fn(() => true);
  await act(async () =>
    root.render(
      <NewTaskPane
        groupId={null}
        onGroup={() => undefined}
        autoFocus={false}
        deploymentId={deploymentId}
        hostClient={host.client}
        onStarted={onStarted}
        avoidKeyboard={false}
      />,
    ),
  );
  expect(text(container)).toContain("What do you want to get done?");

  await press(container, "Send message");
  await settle();
  expect(sent(host.dispatch)).toEqual(["thread.start"]);
  expect(onStarted).not.toHaveBeenCalled();
  expect(text(container)).not.toContain("What do you want to get done?");
  expect(occurrences(container, "Compare quotes")).toBe(1);

  await act(async () =>
    answer.resolve({
      type: "thread.start",
      message: { id: createId("message"), threadId: workId },
    }),
  );
  await settle();
  expect(onStarted).toHaveBeenCalledExactlyOnceWith(workId);
  // Under the task fading in, this screen still shows what was sent.
  expect(occurrences(container, "Compare quotes")).toBe(1);
  expect(text(container)).not.toContain("What do you want to get done?");
  // Covered by the task, it is Home again for the next one.
  await act(async () => {
    for (const listener of harness.navigationListeners.get("transitionEnd") ?? []) listener();
  });
  expect(text(container)).toContain("What do you want to get done?");
  expect(occurrences(container, "Compare quotes")).toBe(0);
});

it("says when this phone couldn't queue a new task, and the words are there to send again", async () => {
  const { NewTaskPane } = await import("../screens/new-task.js");
  const { ClientOperationError } = await import("@opensteer/client/connections");
  const host = fakeHost(snapshotFor({ entries: [], run: null, threadId: workId }));
  const { container, drafts, root } = await mount(host, workId);
  harness.activeHost = host.client;
  const enqueue = vi.spyOn(hostMessageOutbox(host.client)!, "enqueue").mockRejectedValueOnce(
    new ClientOperationError("Too many messages waiting.", "blocked", {
      kind: "local",
      reason: "queue-full",
      retryable: false,
    }),
  );
  const draftKey = newTaskDraftKey(newDraftId);
  await drafts.writeDraft(deploymentId, userId, draftKey, "Compare quotes");
  const onStarted = vi.fn(() => true);
  await act(async () =>
    root.render(
      <NewTaskPane
        groupId={null}
        onGroup={() => undefined}
        autoFocus={false}
        deploymentId={deploymentId}
        hostClient={host.client}
        onStarted={onStarted}
        avoidKeyboard={false}
      />,
    ),
  );
  await press(container, "Send message");
  await settle();
  expect(text(container)).toContain("Too many messages waiting.");
  expect(host.dispatch).not.toHaveBeenCalled();
  expect(drafts.readDraft(deploymentId, userId, draftKey)?.text).toBe("Compare quotes");

  await press(container, "Send message");
  await settle();
  // The same words are the same send, whichever try carried them.
  expect(enqueue.mock.calls[1]![0].idempotencyKey).toBe(enqueue.mock.calls[0]![0].idempotencyKey);
  expect(onStarted).toHaveBeenCalledExactlyOnceWith(workId);
  expect(drafts.readDraft(deploymentId, userId, draftKey)).toBeNull();
});

it("names the page of a new task the Home refused, with what can be done", async () => {
  const { NewTaskPane } = await import("../screens/new-task.js");
  const host = fakeHost(snapshotFor({ entries: [], run: null, threadId: workId }));
  host.dispatch.mockRejectedValueOnce(
    new HostClientRequestError({ code: "forbidden", message: "No", status: 403 }),
  );
  const { container, drafts, root } = await mount(host, workId);
  harness.activeHost = host.client;
  const draftKey = newTaskDraftKey(newDraftId);
  await drafts.writeDraft(deploymentId, userId, draftKey, "Compare quotes");
  await drafts.writeDraftPlaces(deploymentId, userId, draftKey, [includedPage()]);
  await act(async () =>
    root.render(
      <NewTaskPane
        groupId={null}
        onGroup={() => undefined}
        autoFocus={false}
        deploymentId={deploymentId}
        hostClient={host.client}
        onStarted={() => true}
        avoidKeyboard={false}
      />,
    ),
  );
  await press(container, "Send message");
  await settle();
  expect(text(container)).toContain("Not sent.");
  expect(text(container)).toContain("Your reading list");
  expect(text(container)).toContain("Edit");
});

// A cold offline Home swallowed a refused save: the words stayed on screen
// while a relaunch brought back only the older draft.
it("says a refused Home draft isn't saved, before and after the computer answers", async () => {
  const { NewTaskPane } = await import("../screens/new-task.js");
  class FullFilesystem extends MemoryPrivateFilesystem {
    full = false;
    override async writeFileAtomic(path: string, content: Uint8Array | string): Promise<void> {
      if (this.full) throw new Error("This device has no space left.");
      await super.writeFileAtomic(path, content);
    }
  }
  const files = new FullFilesystem();
  const drafts = createThreadDraftStore({
    filePath: "/private/new-task.json",
    now: () => new Date(at),
    privateFiles: files,
    saveRetryDelaysMs: [0],
  });
  await drafts.load();
  harness.drafts = drafts;
  const online = snapshotFor({ entries: [], run: null, threadId: workId });
  const host = fakeHost({ ...online, connection: "offline", network: "offline" });
  harness.activeHost = host.client;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () =>
    root.render(
      <NewTaskPane
        groupId={null}
        onGroup={() => undefined}
        autoFocus={false}
        hostClient={host.client}
        onStarted={() => false}
        deploymentId={deploymentId}
        avoidKeyboard={false}
      />,
    ),
  );
  await type(container, "Message", "Book the flights");
  await act(async () => drafts.flush());
  expect(text(container)).not.toContain("Couldn't save this draft");
  files.full = true;
  await type(container, "Message", "Book the flights for Friday");
  await act(async () => {
    await expect(drafts.flush()).rejects.toThrow("This device has no space left.");
  });
  expect(
    container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')?.value,
  ).toBe("Book the flights for Friday");
  expect(text(container)).toContain("Couldn't save this draft on this device.");

  host.move(online);
  await settle();
  expect(text(container)).toContain("Couldn't save this draft on this device.");
  files.full = false;
  await type(container, "Message", "Book the flights for Friday morning");
  await act(async () => drafts.flush());
  expect(text(container)).not.toContain("Couldn't save this draft");
  const relaunched = createThreadDraftStore({
    filePath: "/private/new-task.json",
    now: () => new Date(at),
    privateFiles: files,
  });
  await relaunched.load();
  expect(relaunched.readDraft(deploymentId, userId, newTaskDraftKey(newDraftId))?.text).toBe(
    "Book the flights for Friday morning",
  );
});

describe("a new task Ask started", () => {
  const included = includedPage;

  async function open(files: MemoryPrivateFilesystem) {
    const { NewTaskPane } = await import("../screens/new-task.js");
    const host = fakeHost(snapshotFor({ entries: [], run: null, threadId: workId }));
    const drafts = createThreadDraftStore({
      filePath: "/private/new-task.json",
      now: () => new Date(at),
      privateFiles: files,
    });
    await drafts.load();
    harness.drafts = drafts;
    harness.activeHost = host.client;
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () =>
      root.render(
        <NewTaskPane
          groupId={null}
          onGroup={() => undefined}
          autoFocus={false}
          deploymentId={deploymentId}
          hostClient={host.client}
          onStarted={() => false}
          avoidKeyboard={false}
        />,
      ),
    );
    await settle();
    return { container, drafts, root };
  }
  const field = (container: HTMLElement) =>
    container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')?.value;

  it("keeps the words and the page when it is left unsent and opened again", async () => {
    const files = new MemoryPrivateFilesystem();
    const first = await open(files);
    await act(() =>
      first.drafts.writeDraftPlaces(deploymentId, userId, newTaskDraftKey(newDraftId), [
        included(),
      ]),
    );
    await act(async () => first.container.querySelector<HTMLTextAreaElement>("textarea")!.focus());
    await type(first.container, "Message", "Compare these");
    await act(async () => first.drafts.flush());
    expect(text(first.container)).toContain("Research page");
    await act(async () => first.root.render(<div />));

    const again = await open(files);
    expect(field(again.container)).toBe("Compare these");
    await act(async () => again.container.querySelector<HTMLTextAreaElement>("textarea")!.focus());
    expect(text(again.container)).toContain("Research page");
    await press(again.container, "Remove Research page");
    await act(async () => again.root.render(<div />));

    // Removed, it stays removed; the words stay.
    const third = await open(files);
    expect(field(third.container)).toBe("Compare these");
    expect(text(third.container)).not.toContain("Research page");
  });

  it("never shows another reader's Ask page", async () => {
    const files = new MemoryPrivateFilesystem();
    const page = included();
    const seeded = createThreadDraftStore({
      filePath: "/private/new-task.json",
      now: () => new Date(at),
      privateFiles: files,
    });
    // The reader before asked about this page and signed out without sending.
    await seeded.writeDraftPlaces(
      deploymentId,
      "usr_previous-reader",
      newTaskDraftKey(newDraftId),
      [page],
    );
    const { container } = await open(files);
    expect(text(container)).toContain("What do you want to get done?");
    expect(text(container)).not.toContain("Research page");
  });

  it("dictates on Home, keeps into the draft, steps aside for voice, and sends directly from the dictation bar", async () => {
    const speech = await enableDictation();
    const voice = voiceController("idle");
    const { NewTaskPane } = await import("../screens/new-task.js");
    const files = new MemoryPrivateFilesystem();
    const host = fakeHost(snapshotFor({ entries: [], run: null, threadId: workId }));
    const drafts = createThreadDraftStore({
      filePath: "/private/new-task.json",
      now: () => new Date(at),
      privateFiles: files,
    });
    await drafts.load();
    harness.drafts = drafts;
    harness.activeHost = host.client;
    const key = newTaskDraftKey(newDraftId);
    connectFixtureOutbox(host.client, drafts);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () =>
      root.render(
        <VoiceContext value={voice.controller}>
          <NewTaskPane
            groupId={null}
            onGroup={() => undefined}
            autoFocus={false}
            deploymentId={deploymentId}
            hostClient={host.client}
            onStarted={() => false}
            avoidKeyboard={false}
          />
        </VoiceContext>,
      ),
    );
    await settle();

    expect(hasButton(container, "Start dictation (English)")).toBe(true);
    await act(async () => voice.move("listening"));
    expect(hasButton(container, "Start dictation (English)")).toBe(false);
    await act(async () => voice.move("idle"));
    expect(hasButton(container, "Start dictation (English)")).toBe(true);

    // Live preview, cancel restores empty draft.
    await press(container, "Start dictation (English)");
    await speech.emit({ type: "listening" });
    await speech.emit({ type: "text", finalized: [], volatile: ["Draft words"] });
    expect(field(container)).toBe("Draft words");
    await press(container, "Cancel dictation");
    expect(field(container)).toBe("");

    // Keep saves into Home's draft without sending.
    await press(container, "Start dictation (English)");
    await speech.emit({ type: "listening" });
    await speech.emit({ type: "text", finalized: ["Check my calendar"], volatile: [] });
    await press(container, "Stop dictation");
    await speech.emit({ type: "ended", reason: "completed", error: null });
    expect(drafts.readDraft(deploymentId, userId, key)?.text).toBe("Check my calendar");
    expect(field(container)).toBe("Check my calendar");
    expect(host.dispatch).not.toHaveBeenCalled();

    // Send directly from DictationBar stops, saves, and starts the new task with the combined words.
    await press(container, "Start dictation (English)");
    await speech.emit({ type: "listening" });
    await speech.emit({ type: "text", finalized: ["for tomorrow"], volatile: [] });
    await press(container, "Send message");
    expect(speech.port.stop).toHaveBeenCalled();
    await speech.emit({ type: "ended", reason: "completed", error: null });
    await settle();
    expect(host.dispatch.mock.calls.map(([command]) => command)).toEqual([
      expect.objectContaining({
        type: "thread.start",
        content: [{ type: "text", text: "Check my calendar for tomorrow" }],
      }),
    ]);
  });
});

describe("the Run's page above the conversation", () => {
  const pageTab = TabIdSchema.parse("tab_run-page");
  const nextTab = TabIdSchema.parse("tab_next-page");
  const entered = (runId: string, threadId: string, sequence = "1", tabId: TabId = pageTab) =>
    PlaceEnteredEventViewSchema.parse({
      type: "place.entered",
      eventId: createId("event"),
      environmentId: createId("environment"),
      runId,
      threadId,
      sequence,
      createdAt: at,
      data: { tabId, title: `Live page ${sequence}`, site: "https://example.com" },
    });
  /** The person's tabs with the Run's page among them. */
  const withPage = (snapshot: TranscriptFixtureSnapshot): TranscriptFixtureSnapshot => ({
    ...snapshot,
    tabs: tabStoreFixture([
      tabFixture({ tabId: pageTab, url: "https://example.com/" }),
      tabFixture({ tabId: nextTab }),
    ]),
  });
  const card = (container: HTMLElement) => container.querySelector('[data-testid="run-page"]');
  // The page takes its height from the room the pane is laid out in.
  const layOut = () =>
    act(() =>
      harness.layouts.get("run-page-slot")?.({
        nativeEvent: { layout: { height: 800, width: 390 } },
      }),
    );

  // The page's size as the pane lays it out.
  const pageSize = (container: HTMLElement) =>
    JSON.parse(
      container.querySelector('[data-testid="run-page-picture"]')?.getAttribute("data-style") ??
        "null",
    ) as { readonly height?: number; readonly width?: number } | null;

  it.each([conversationId, workId])(
    "keeps %s's card through thinking, Requests and list gaps, switches, then hands off to reply chips",
    async (threadId) => {
      const runId = createId("run");
      const entries = [said("Find the page", runId), ran(runId)];
      const initial = withPage(
        snapshotFor({ entries, run: { id: runId, status: "running" }, threadId }),
      );
      const host = fakeHost(initial);
      const { container } = await mount(host, threadId);
      await layOut();
      expect(card(container)).toBeNull();
      await act(async () => host.runPlaces.accept(entered(runId, threadId)));
      expect(card(container)).toBeNull();
      host.paint();
      const original = card(container);
      expect(original).not.toBeNull();
      expect(
        original?.querySelector('button[aria-label="Live page 1, example.com"]'),
      ).not.toBeNull();
      // The page is watched through this device's own binding of its tab.
      expect(host.client.activateTab).toHaveBeenCalledExactlyOnceWith(pageTab);
      const session = host.client.tabViewer(pageTab)!;
      if (session.kind !== "page") throw new Error("Expected a page binding");
      expect(host.client.retainBrowserWatch).toHaveBeenCalledExactlyOnceWith(
        session.sessionId,
        pageTab,
      );
      expect(harness.mediaTarget).toEqual({
        kind: "browser",
        sessionId: session.sessionId,
        surfaceId: pageTab,
      });
      const image = container.querySelector<HTMLImageElement>("img[src]")!;
      expect(image).not.toBeNull();
      await act(() => image.dispatchEvent(new Event("load")));
      for (const patch of [
        { browserSessions: [] },
        { connection: "connecting" as const },
        snapshotFor({
          entries,
          requests: [approval(runId, "Continue?")],
          run: { id: runId, status: "waiting" },
          threadId,
        }),
      ]) {
        host.move({ ...initial, ...patch, tabs: initial.tabs });
        expect(card(container)).toBe(original);
        expect(container.querySelector("img[src]")).toBe(image);
      }
      host.drop();
      expect(container.querySelector("img[src]")).toBe(image);
      host.rebind(pageTab, "bsn_00000000-0000-4000-8000-000000000002");
      expect(card(container)).toBe(original);
      expect(container.querySelector("img[src]")).toBe(image);
      expect(host.client.retainBrowserWatch).toHaveBeenLastCalledWith(
        "bsn_00000000-0000-4000-8000-000000000002",
        pageTab,
      );
      await act(async () => host.runPlaces.accept(entered(runId, threadId, "3", nextTab)));
      // Another tab is another page: it starts afresh, with no picture of the last one.
      expect(card(container)?.textContent).toContain("Live page 3");
      expect(container.querySelector("img[src]")).toBeNull();
      const entry = entered(runId, threadId, "3", nextTab);
      const reply = wrote("Here is your page", runId, threadId);
      await act(() => {
        host.move(
          snapshotFor({
            entries: [
              entries[0]!,
              ran(runId, { status: "completed", replyMessageId: reply.id }),
              {
                kind: "place",
                id: entry.eventId,
                createdAt: at,
                runId,
                ...entry.data,
              },
              reply,
            ],
            run: null,
            threadId,
          }),
        );
        host.runPlaces.end(runId);
      });
      expect(card(container)).toBeNull();
      expect(
        container.querySelector('button[aria-label="Live page 3, example.com, closed"]'),
      ).not.toBeNull();
    },
  );

  // A Mac window is on the media plane; a phone's screen stays on the display socket (below).
  it.each(["window"] as const)(
    "watches the %s tab by its exact tab ID, with a still while asleep",
    async (kind) => {
      const runId = createId("run");
      const nativeTab = TabIdSchema.parse(`tab_native-${kind}`);
      const initial = {
        ...snapshotFor({
          entries: [ran(runId)],
          run: { id: runId, status: "running" },
          machines: [],
          threadId: conversationId,
        }),
        tabs: tabStoreFixture([
          tabFixture({
            tabId: nativeTab,
            kind,
            computer: { computerId: DeviceIdSchema.parse(macMini!.id), name: "Mac mini" },
          }),
        ]),
      };
      const host = fakeHost(initial);
      const still = {
        width: 300,
        height: 600,
        revision: "still-1",
        image: "data:image/png;base64,AA==",
      };
      let answerStill: ((result: { still: typeof still }) => void) | undefined;
      const readStill = vi.fn(
        () =>
          new Promise<{ still: typeof still }>((resolve) => {
            answerStill = resolve;
          }),
      );
      Object.assign(host.client, { readBrowserTabStill: readStill });
      host.runPlaces.accept(
        PlaceEnteredEventViewSchema.parse({
          ...entered(runId, conversationId),
          data: { tabId: nativeTab, title: "Native place", site: null },
        }),
      );
      const { container } = await mount(host, conversationId, { header: true });
      await layOut();
      const target = { kind: "display", source: { kind: "tab", tabId: nativeTab } };
      const preview = () => container.querySelector("[data-native-preview]");
      expect(JSON.parse(preview()!.getAttribute("data-target")!)).toEqual(target);
      expect(card(container)).toBeNull();
      expect(host.client.activateTab).not.toHaveBeenCalled();

      await act(() => {
        harness.displayReport?.({
          phase: "failed",
          reason: "asleep",
          stale: true,
          hasPicture: false,
        });
        answerStill?.({ still });
      });
      expect(readStill).toHaveBeenCalledExactlyOnceWith(nativeTab, undefined);
      const original = card(container);
      expect(original).not.toBeNull();
      expect(pageSize(container)?.width).toBe(
        Math.floor((pageSize(container)!.height! * 300) / 600),
      );
      expect(original!.querySelector("img[src]")?.getAttribute("src")).toBe(still.image);
      await act(() =>
        harness.displayReport?.({
          phase: "failed",
          reason: "asleep",
          stale: true,
          hasPicture: false,
        }),
      );
      expect(original!.textContent).toContain("Not live right now.");
      expect(original!.querySelector('[data-testid="run-page-stale"]')).not.toBeNull();

      if (kind === "window") {
        await act(() =>
          harness.displayReport?.({
            phase: "live",
            stale: false,
            hasPicture: true,
            displayWindow: true,
            viewportWidth: 300,
            viewportHeight: 600,
            geometryRevision: 7,
          }),
        );
        expect(original!.querySelector("img[src]")).toBeNull();
        expect(original!.querySelector('[data-testid="run-page-waiting"]')).toBeNull();
        await act(() =>
          harness.displayReport?.({
            phase: "protected",
            reason: "minimized",
            stale: true,
            hasPicture: false,
          }),
        );
        expect(original!.querySelector("img[src]")).toBeNull();
        expect(original!.textContent).toContain("Native place is minimized on Mac mini.");
        expect(original!.textContent).not.toContain("Try again");
      }

      const samePreview = preview();
      expect(JSON.parse(samePreview!.getAttribute("data-target")!)).toEqual(target);
      const renders = harness.nativeRenders;
      const reply = wrote("Still streaming", runId, conversationId);
      host.move({
        ...(host.client.getSnapshot() as TranscriptFixtureSnapshot),
        transcripts: { [conversationId]: [ran(runId), reply] },
      });
      expect(harness.nativeRenders).toBe(renders);
      await press(container, kind === "window" ? "Native place" : "Native place, last picture");
      expect(harness.dispatch).toHaveBeenLastCalledWith(
        expect.objectContaining({
          name: "WorkspaceBrowser",
          params: expect.objectContaining({ tabId: nativeTab }),
        }),
      );
      expect(host.client.activateTab).not.toHaveBeenCalled();
      await act(() => harness.appListeners.forEach((listener) => listener("background")));
      expect(preview()?.getAttribute("data-active")).toBe("false");
      expect(card(container)).toBe(original);
      expect(preview()).toBe(samePreview);
    },
  );

  // Failure mode: a phone Run place asks the media plane for a tab source the Home refuses, so
  // it never shows a picture; or it draws another Run's session at the phone.
  it("keeps a phone card while its session is unresolved, and binds only its Run's display session", async () => {
    const runId = createId("run");
    const nativeTab = TabIdSchema.parse("tab_native-phone");
    const initial = {
      ...snapshotFor({
        entries: [ran(runId)],
        run: { id: runId, status: "running" },
        machines: [],
        threadId: conversationId,
      }),
      tabs: tabStoreFixture([
        tabFixture({
          tabId: nativeTab,
          kind: "phone",
          computer: { computerId: DeviceIdSchema.parse(macMini!.id), name: "Mac mini" },
        }),
      ]),
    };
    const host = fakeHost(initial);
    host.runPlaces.accept(
      PlaceEnteredEventViewSchema.parse({
        ...entered(runId, conversationId),
        data: { tabId: nativeTab, title: "Native place", site: null },
      }),
    );
    // As the Host does, the Run's activity in that exact tab comes with the entry.
    host.placeActivity.apply({
      type: "host.place-activity",
      activity: {
        tabId: nativeTab,
        threadId: conversationId,
        runId,
        generation: 1,
        seq: 1,
        order: 1,
        at: Date.now(),
        expiresAt: Date.now() + 15_000,
        pointer: null,
        geometryRevision: 0,
      },
    });
    const { container } = await mount(host, conversationId, { header: true });
    await layOut();
    // Unresolved, the thumb-zone control names the place and nothing draws it.
    expect(card(container)).toBeNull();
    expect(
      container.querySelector(
        '[data-testid="floating-working-control"] button[aria-label="Native place, Agent working"]',
      ),
    ).not.toBeNull();
    expect(container.querySelector("[data-phone-preview]")).toBeNull();
    // Nothing asks the media plane for the phone, which the Home refuses.
    expect(container.querySelector("[data-native-preview]")).toBeNull();
    const session = {
      ...notesSession(runId),
      display: { state: "live" },
    } as unknown as ComputerUseSessionSummary;
    const otherRun = {
      ...session,
      runId: createId("run"),
      sessionId: ComputerUseSessionIdSchema.parse("cus_00000000-0000-4000-8000-0000000000bb"),
    };
    host.move({ ...initial, machines: [...macs(sessions([otherRun, session]))] });
    const source = { kind: "task-session", sessionId: session.sessionId };
    const folded = container.querySelector(
      '[data-testid="floating-working-control"] [data-phone-preview]',
    );
    expect(JSON.parse(folded!.getAttribute("data-source")!)).toEqual(source);
    expect(card(container)).toBeNull();
    await act(() => harness.phoneReport?.({ kind: "drawn", width: 300, height: 600 }));
    const original = card(container);
    expect(original).not.toBeNull();
    expect(pageSize(container)?.width).toBe(Math.floor((pageSize(container)!.height! * 300) / 600));
    expect(original!.querySelector('[data-testid="run-page-waiting"]')).not.toBeNull();
    await act(() => harness.phoneReport?.({ kind: "drawn", width: 300, height: 600 }));
    expect(original!.querySelector('[data-testid="run-page-waiting"]')).toBeNull();
    const preview = original!.querySelector("[data-phone-preview]");
    expect(JSON.parse(preview!.getAttribute("data-source")!)).toEqual(source);
    expect(container.querySelector("[data-native-preview]")).toBeNull();
    const renders = harness.phoneRenders;
    const reply = wrote("Still streaming", runId, conversationId);
    host.move({
      ...(host.client.getSnapshot() as TranscriptFixtureSnapshot),
      transcripts: { [conversationId]: [ran(runId), reply] },
    });
    expect(harness.phoneRenders).toBe(renders);
    // A press opens exactly its tab; only a page binds a viewer here.
    await press(container, "Native place, Agent working, last picture");
    expect(harness.dispatch).toHaveBeenLastCalledWith(
      expect.objectContaining({
        name: "WorkspaceBrowser",
        params: expect.objectContaining({ tabId: nativeTab }),
      }),
    );
    expect(host.client.activateTab).not.toHaveBeenCalled();
    await act(() => harness.appListeners.forEach((listener) => listener("background")));
    expect(container.querySelector("[data-phone-preview]")?.getAttribute("data-active")).toBe(
      "false",
    );
    host.move({ ...initial, machines: [] });
    expect(card(container)).toBe(original);
    expect(container.querySelector("[data-phone-preview]")).toBe(preview);
  });

  it("keeps one picture and its size through fold, unfold and a dropped connection, and lets go only when hidden", async () => {
    const runId = createId("run");
    const initial = withPage(
      snapshotFor({
        entries: [ran(runId)],
        run: { id: runId, status: "running" },
        threadId: conversationId,
      }),
    );
    const host = fakeHost(initial);
    host.runPlaces.accept(entered(runId, conversationId));
    const { container, rerender } = await mount(host, conversationId, { header: true });
    await layOut();
    host.paint();
    const size = pageSize(container);
    expect(size?.height).toBeGreaterThan(0);
    await press(container, "Fold page");
    expect(card(container)).toBeNull();
    // Folded, the thumb-zone control draws the picture the page held, from the same watch.
    expect(
      container.querySelector('[data-testid="floating-working-control"] img[src]'),
    ).not.toBeNull();
    await press(container, "Live page 1, example.com");
    expect(card(container)!.querySelector("img[src]")).not.toBeNull();
    expect(pageSize(container)).toEqual(size);
    expect(host.painted).toBe(1);
    expect(host.client.retainBrowserWatch).toHaveBeenCalledOnce();
    expect(host.watchRelease).not.toHaveBeenCalled();
    // A dropped connection keeps the page, its size and its last picture, dimmed.
    expect(card(container)!.querySelector('[data-testid="run-page-stale"]')).toBeNull();
    host.drop();
    expect(card(container)!.querySelector("img[src]")).not.toBeNull();
    expect(pageSize(container)).toEqual(size);
    expect(card(container)!.querySelector('[data-testid="run-page-stale"]')).not.toBeNull();
    await press(container, "Live page 1, example.com, last picture");
    expect(harness.dispatch).toHaveBeenLastCalledWith({
      type: "PUSH",
      name: "WorkspaceBrowser",
      params: { deploymentId, threadId: conversationId, tabId: pageTab },
    });
    harness.inView = false;
    await rerender();
    expect(host.watchRelease).toHaveBeenCalledOnce();
    harness.inView = true;
    await rerender();
    expect(host.client.retainBrowserWatch).toHaveBeenCalledTimes(2);
  });

  it("starts the transcript under the bar whatever tabs the conversation holds, and only the Run's page takes room above it", async () => {
    const runId = createId("run");
    const held = [{ taskId: conversationId }];
    const tabs = (usedBy: typeof held) =>
      tabStoreFixture([
        tabFixture({ tabId: pageTab, url: "https://example.com/", usedBy }),
        tabFixture({ tabId: nextTab, usedBy }),
      ]);
    const initial = {
      ...snapshotFor({
        entries: [ran(runId)],
        run: { id: runId, status: "running" },
        threadId: conversationId,
      }),
      tabs: tabs([]),
    };
    const host = fakeHost(initial);
    const { container } = await mount(host, conversationId);
    await layOut();
    const top = () => flatten(harness.list?.contentContainerStyle)["paddingTop"] as number;
    const controls = () =>
      [...container.querySelectorAll("button")].map(
        (button) => button.getAttribute("aria-label") ?? button.textContent,
      );
    const rest = top();
    const drawn = controls();
    // Holding tabs, with no Run page to show, draws nothing and takes no room: the Run
    // says where it is, and the replies name the pages it used.
    host.move({ ...initial, tabs: tabs(held) });
    expect(controls()).toEqual(drawn);
    expect(top()).toBe(rest);
    // The Run's page opens above the conversation and the transcript starts under it.
    await act(async () => host.runPlaces.accept(entered(runId, conversationId)));
    host.paint();
    expect(card(container)).not.toBeNull();
    // The bar is zero tall here, so the page reaches 240 below it.
    act(() =>
      harness.layouts.get("run-page")?.({ nativeEvent: { layout: { height: 240, width: 390 } } }),
    );
    expect(top()).toBe(rest + 240);
    // Folded, it gives the room back; the held tabs take none of it.
    await press(container, "Fold page");
    expect(card(container)).toBeNull();
    expect(top()).toBe(rest);
  });

  it("shows its tab in the browser page beside the conversation, in place", async () => {
    const runId = createId("run");
    const initial = withPage(
      snapshotFor({
        entries: [ran(runId)],
        run: { id: runId, status: "running" },
        threadId: workId,
      }),
    );
    const host = fakeHost(initial);
    host.runPlaces.accept(entered(runId, workId));
    const showTab = vi.fn();
    const { container } = await mount(host, workId, { withPage: { page: null, showTab } });
    await press(container, "Live page 1, example.com");
    expect(showTab).toHaveBeenCalledExactlyOnceWith(pageTab);
    expect(harness.dispatch).not.toHaveBeenCalled();
  });
});

it("draws the scoped conversation cut on its first pane render", async () => {
  const source = new MockHostClient({ latencyMs: 0 });
  await source.load();
  const fixture = conversationHistoryHost(source);
  try {
    await fixture.client.load();
    const activate = vi.spyOn(fixture.client, "activateThread");
    const { container } = await mount(fixture, source.getSnapshot().threads[0]!.id);
    await vi.waitFor(
      () => {
        for (let index = 0; index < 10; index += 1)
          expect(text(container), "The task did not draw its history page").toContain(
            `Visible conversation question ${index}`,
          );
      },
      { timeout: 1000 },
    );
    expect(activate).toHaveBeenCalledOnce();
  } finally {
    fixture.client.dispose();
    source.dispose();
  }
});

vi.mock("../ui/ai-sharing.js", () => import("../../test-support/ai-sharing.js"));

vi.mock("../report-mail.js", () => ({ contactSupport: vi.fn() }));

it("keeps a declined message's text, files and quote without claiming or dispatching it", async () => {
  aiSharingTestPermission.allowed = false;
  const host = fakeHost(snapshotFor({ entries: [], run: null, threadId: workId }));
  const { container, drafts } = await mount(host, workId);
  await act(async () => {
    await drafts.writeDraft(deploymentId, userId, workId, "Keep my words");
    await drafts.writeDraftQuote(deploymentId, userId, workId, {
      messageId: "msg_quote",
      attribution: "Earlier reply",
      excerpt: "Keep my quote",
    });
    await drafts.writeDraftAttachments(deploymentId, userId, workId, [
      {
        attachmentId: "art_file",
        expiresAt: null,
        localUri: null,
        name: "notes.txt",
        mediaType: "text/plain",
        sizeBytes: 4,
        status: "ready",
      },
    ]);
  });
  const before = structuredClone(drafts.readDraft(deploymentId, userId, workId));
  await press(container, "Send message");
  expect(drafts.readDraft(deploymentId, userId, workId)).toEqual(before);
  expect(host.dispatch).not.toHaveBeenCalledWith(
    expect.objectContaining({ type: "thread.sendMessage" }),
  );
});

it("hides the composer and shows the ended notice on the phone when the task's chat or connected agent ended", async () => {
  for (const [origin, expected] of [
    [
      "chat",
      "This chat ended, so this task takes no new messages. Start a new task, or add the chat again on Messaging.",
    ],
    [
      "agent",
      "This connected agent's access ended, so this task takes no new messages. Start a new task, or reconnect it from Connected agents.",
    ],
  ] as const) {
    const snap = snapshotFor({ entries: [], run: null, threadId: workId });
    const host = fakeHost({
      ...snap,
      threads: snap.threads.map((candidate) =>
        candidate.id === workId ? { ...candidate, endedOrigin: origin } : candidate,
      ),
    });
    const { container } = await mount(host, workId);
    expect(container.querySelector('[aria-label="Send message"]')).toBeNull();
    expect(text(container)).toContain(expected);
  }
});

it("says on the phone that a task whose computer was removed can't run again, instead of its composer", async () => {
  const snap = snapshotFor({ entries: [], run: null, threadId: workId });
  const environmentId = snap.threads.find(({ id }) => id === workId)?.environmentId;
  const host = fakeHost({
    ...snap,
    environments: [
      ...snap.environments.filter(({ id }) => id !== environmentId),
      // Another place the person still has, so the places are known.
      ...(snap.environments.some(({ id }) => id !== environmentId)
        ? []
        : [{ ...snap.environments[0]!, id: "env_still_here" }]),
    ],
  });
  const { container } = await mount(host, workId);
  expect(container.querySelector('[aria-label="Send message"]')).toBeNull();
  expect(text(container)).toContain(
    "This task’s computer was removed, so this task can’t run again.",
  );
});

it("reserves pillRowClearance above the transcript only while the connection is interrupted", async () => {
  const connected = fakeHost(snapshotFor({ entries: [], run: null, threadId: workId }));
  await mount(connected, workId);
  const connectedTop = flatten(harness.list?.contentContainerStyle)["paddingTop"] as number;
  expect(connectedTop).toBe(12);

  const interrupted = fakeHost({
    ...snapshotFor({ entries: [], run: null, threadId: workId }),
    connectionInterrupted: true,
  });
  await mount(interrupted, workId);
  const interruptedTop = flatten(harness.list?.contentContainerStyle)["paddingTop"] as number;
  expect(interruptedTop).toBeGreaterThan(connectedTop + 30);
});

describe("offline consumers after a cold launch", () => {
  async function offline() {
    const { offlineAttachment } = await import("../../test-support/offline-attachment.js");
    const f = await offlineAttachment();
    await f.client.waitForInitialShell();
    return { ...f, host: f.selection().hostClient! };
  }
  it("opens a remote link and settles Opening without preconnecting", async () => {
    const { openMobileTab } = await import("../browser/open-tab.js");
    const native = await import("../../modules/phone-display/src/preconnect.js");
    const preconnect = vi.spyOn(native, "preconnectNativeMediaLink");
    const { host, deploymentId, fetch, openWebSocket, authorization } = await offline();
    const failed = vi.fn();
    const dispatch = vi.fn();
    const address = "https://example.com/";
    await openMobileTab({
      hostClient: host,
      deploymentId,
      address,
      failed,
      target: { kind: "page", url: address, profileId: createId("browserProfile") },
      navigation: {
        dispatch,
        getState: () => ({
          key: "stack",
          index: 0,
          routes: [{ key: "opening", ...dispatch.mock.calls[0]?.[0] }],
        }),
      } as never,
    });
    expect(dispatch).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: "POP", source: "opening" }),
    );
    expect(failed).toHaveBeenCalledOnce();
    expect(preconnect).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(openWebSocket).not.toHaveBeenCalled();
    expect(authorization).not.toHaveBeenCalled();
  });
  it("mounts a media surface without opening a native link", async () => {
    const { MobileMediaSurface } = await import("../browser/mobile-media-surface.js");
    const { host, fetch, openWebSocket, authorization } = await offline();
    const container = document.createElement("div");
    const root = createRoot(container);
    roots.push(root);
    await act(async () =>
      root.render(
        <MobileMediaSurface
          hostClient={host}
          target={null}
          active
          mode="watch"
          upscale
          cornerRadius={0}
          onState={() => {}}
        />,
      ),
    );
    expect(container.childElementCount).toBe(0);
    expect(fetch).not.toHaveBeenCalled();
    expect(openWebSocket).not.toHaveBeenCalled();
    expect(authorization).not.toHaveBeenCalled();
  });
  it("queues Send in the published client's outbox", async () => {
    const { client, host, threadId, fetch, openWebSocket, authorization } = await offline();
    harness.activeHost = host;
    const { container } = await mount({ client: host }, threadId, { drafts: client.drafts });
    await focus(container);
    await type(container, "Message", "Offline reply");
    await press(container, "Send message");
    expect(hostMessageOutbox(host)!.getSnapshot().messages).toMatchObject([
      {
        command: { threadId, content: [{ type: "text", text: "Offline reply" }] },
        attempted: false,
      },
    ]);
    expect(fetch).not.toHaveBeenCalled();
    expect(openWebSocket).not.toHaveBeenCalled();
    expect(authorization).not.toHaveBeenCalled();
  });
});

describe("forking a task on the phone", () => {
  async function startFork(stayFocused: boolean) {
    const forkedId = createId("thread");
    const snapshot = snapshotFor({ entries: [said("Hello", null)], run: null, threadId: workId });
    const host = fakeHost({
      ...snapshot,
      voiceThreadId: null,
      threads: snapshot.threads.map((thread) =>
        thread.id === workId ? { ...thread, purpose: "task" as const } : thread,
      ),
    });
    const onOpenThread = vi.fn();
    const { container } = await mount(host, workId, { onOpenThread });
    const answer = Promise.withResolvers<Awaited<ReturnType<typeof host.dispatch>>>();
    host.dispatch.mockReturnValueOnce(answer.promise);
    await press(container, "Fork from here");
    expect(host.dispatch).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ type: "thread.fork", threadId: workId }),
    );
    if (!stayFocused) harness.focused = false;
    await act(async () => {
      answer.resolve({ type: "thread.fork", threadId: forkedId } as never);
    });
    await settle();
    return { forkedId, onOpenThread };
  }

  it("does not jump to the fork after the person leaves this screen", async () => {
    const { onOpenThread } = await startFork(false);
    expect(onOpenThread).not.toHaveBeenCalled();
  });

  it("opens the fork when this task is still in front", async () => {
    const { forkedId, onOpenThread } = await startFork(true);
    expect(onOpenThread).toHaveBeenCalledExactlyOnceWith(forkedId);
  });
});
