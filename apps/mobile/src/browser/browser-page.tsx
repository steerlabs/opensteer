import { PagePreview, TabSwipeStage, useSwipeArrival } from "./tab-swipe-stage.js";
import { pagePictureStyle } from "./browser-frame.js";
import { useTabSwipe } from "./tab-swipe.js";
import { useTabZoom } from "../shell/tab-zoom.js";
import { useVoiceAction } from "../voice/use-voice-action.js";
import { readPageCandidate } from "@opensteer/client/composer-shelf";
import { presentClientIssue } from "@opensteer/client/feedback";
import { useTabSuggestions } from "./tab-suggestions.js";
import { BrowserErrorPage } from "./browser-error-page.js";
import { HistorySheet, type HistoryDirection } from "./history-sheet.js";
import { closeOnPhone, deviceOwnsTab, useTabChrome } from "./local-tabs.js";
import { BrowserPageMenu, type BrowserPageMenuAction } from "./browser-page-menu.js";
import { editingClipboardMaxBytes } from "@opensteer/protocol/editing";
import {
  useBrowserSleep,
  useBrowserController,
  useHostSelector,
  usePlaceActingTasks,
  useTabPreviewImage,
  useTabStrip,
} from "@opensteer/client/react";
import {
  workspaceBrowsers,
  browserRestartFailure,
  browserSleepWords,
  passkeyNotice,
  passwordSaveResultMessage,
  restartPooledBrowser,
  browserSiteForTab,
  browserTabTitle,
  browserViewState,
  parseNavigationInput,
  webSearchUrl,
  type BrowserCommand,
  type BrowserSessionSummary,
  type HostedBrowserState,
  browserPagePart,
  type HostClient,
} from "@opensteer/client/host";
import { BrowserSurfaceIdSchema, type BrowserPageContentPart } from "@opensteer/core";
import * as Clipboard from "expo-clipboard";
import * as Haptics from "expo-haptics";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type Ref,
} from "react";
import { useIsFocused } from "@react-navigation/native";
import {
  AccessibilityInfo,
  Alert,
  I18nManager,
  Linking,
  Platform,
  Pressable,
  Share,
  StyleSheet,
  useWindowDimensions,
  View,
  type HostInstance,
  type LayoutChangeEvent,
} from "react-native";
import { useSafeAreaFrame } from "react-native-safe-area-context";
import {
  GestureDetector,
  usePanGesture,
  usePinchGesture,
  useSimultaneousGestures,
} from "react-native-gesture-handler";
import { scheduleOnRN } from "react-native-worklets";
import Animated, {
  useAnimatedStyle,
  useDerivedValue,
  useSharedValue,
  withSpring,
  withTiming,
  type SharedValue,
} from "react-native-reanimated";
import type { EditingOperation } from "@opensteer/client/editing";
import type { BrowserAutofillState } from "@opensteer/client/host";
import type { EditingCaret, EditingContext } from "@opensteer/protocol/editing";
import { createMobileBrowserEditing } from "./browser-editing.js";
import {
  NativeEditingProxy,
  type NativeEditingProxyHandle,
} from "../../modules/remote-text-input/src/editing-proxy.js";
import { LegacyInput } from "../../modules/remote-text-input/src/legacy-input.js";
import type { EditingTargetAbilities } from "@opensteer/client/editing";
import { tapFloor } from "../layout.js";
import { bottomBarHeight, useBottomBar } from "../shell/bottom-bar.js";
import { useRailDock } from "../shell/rail-dock.js";
import { color, material, radius, space, touchTarget } from "../theme.js";
import type { ComputerSymbol } from "../screens/settings-model.js";
import type { NativeMenuOption, NativeMenuSection } from "../thread/composer-menu.js";
import { useAppForeground } from "../ui/foreground.js";
import { GlassSurface } from "../ui/glass.js";
import { useHeld, useVeiledGeometry } from "../ui/held.js";
import { useNativeLayoutMetrics } from "../ui/native-layout.js";
import { appear, duration, exit, move } from "../ui/motion.js";
import {
  TopBandRow,
  useContentInsets,
  usePaneClearance,
  usePaneGeometry,
  usePaneInView,
  useTopBand,
} from "../ui/pane.js";
import { physicalInset, physicalMargin } from "../ui/physical-edges.js";
import { AppText, Notice } from "../ui/primitives.js";
import { useStatusBarVeil } from "../ui/status-bar-veil.js";
import { Symbol } from "../ui/symbol.js";
import { topBarExtent, topRowRegion } from "../ui/top-band.js";
import { AddressCapsule, AddressEditor, AddressField, OpenTabSuggestions } from "./address-bar.js";
import { collapseGeometry, miniPillHeight } from "./bar-collapse.js";
import { BrowserStream, submitBrowserCommand, useBrowserFeedState } from "./browser-stream.js";
import {
  regularWidth,
  pageTopInset,
  pageViewport,
  useDesktopSite,
  type PageViewport,
  useBrowserViewportFollow,
} from "./browser-viewport.js";
import { ChromeSignInAction } from "./chrome-sign-in-action.js";
import { LoginChips } from "./login-chips.js";
import { PasswordSaveBanner } from "./password-save-banner.js";
import { createPageAutofill } from "./page-autofill.js";
import { pageSite, viewedPage } from "./surface-route.js";
import { usePlaceStanding } from "./place-agents.js";
import { ToolbarLeave, ToolbarTabs, useNativeBarAway, useTabsInMore } from "./place-bar.js";
import { FitToScreenChip } from "./fit-chip.js";
import { FloatingPlaceBanner, PlaceVoiceDock, usePlaceBanner } from "./place-foot.js";
import { barFloats } from "./floating-bar.js";
import { PageChromeProvider, PageEdge, useFloatingBar, type PageChrome } from "./floating-page.js";
import { headBarGap } from "./toolbar-model.js";
import { PageRail } from "./page-rail.js";
import { useKeyboardVisible } from "../ui/keyboard.js";
import type { PagePresence } from "../ui/page-presence.js";
import { Toolbar, ToolbarButton, ToolbarCapsule, ToolbarMenu } from "./toolbar.js";
import { systemBrowserLabel } from "./system-browser.js";
import { failureWords, refusal } from "../ui/client-feedback.js";
import { useStandsAtFoot } from "../tabs/pins.js";
import { tabActionSpecs } from "../tabs/tab-actions.js";
import type { SentencePart } from "../ui/sentence-parts.js";
import { PageDialog } from "./page-dialog.js";
import { OfflineCover, OfflinePill, useOfflineStanding } from "./offline-cover.js";
import type { PhoneBrowserManager, PhoneTabPresentation } from "../phone-browser/manager.js";
import { sameChromePresentation, usePhoneTabSelector } from "../phone-browser/presentation.js";

const identityPresentation = (
  presentation: PhoneTabPresentation | null,
): PhoneTabPresentation | null => presentation;

/** What a control on a page this phone draws was for, when its own browser refuses it. */
const localCommandWords = { label: "reach this page" } as const;

/** How long a fill that did not happen is said, over a page the person is still using. */
const fillNoticeMs = 5000;
/** What the page's bar adds while a Thread is beside it. */
export interface PagePairChrome {
  /** Ask, and whose Thread is beside the page, as More's own sections. */
  readonly menu: readonly NativeMenuSection[];
}

/** Room left beside or under a page that is worth offering Fit for, as a share of its place. */
const fitBand = 0.15;
/** A gutter this wide holds Fit's words; a narrower one holds only its glyph. */
const fitWordsWidth = 160;
/** How far a page can be pinched in: enough to read a desktop page's small print. */
const maxZoom = 4;

/** Where a page runs, when that is another device than the one in the person's hand. */
export interface PageDevice {
  readonly glyph: ComputerSymbol;
  readonly name: string;
  readonly online: boolean;
  /** That device's own page. */
  readonly onOpen: () => void;
}

/**
 * One browser page, used as Safari is used on a phone: the page as large as
 * its place allows, with one bar and nothing else around it: the way out, the
 * page's address with the agent leading the tab under it, Ask, the tabs and
 * ⋯. It sits under the page, with the page's history in ⋯, and first there
 * the device the page runs on where that is not this phone; where the page has
 * a regular width it sits over it instead, with Back and Forward beside the
 * address, as Safari on iPad has it. While an agent in the tab waits on the
 * person, a banner at the page's foot says so, with Answer.
 *
 * Unless a Thread is beside it, the bar floats over the page, shrinks to a
 * small pill as the person reads down and returns as they head back, whether
 * the page runs on this phone or is streamed from elsewhere.
 *
 * The page keeps its aspect ratio and follows the settled space in this pane,
 * which reaches under a floating bar; the bar moving never resizes it. A
 * capable stream requests mobile layout below 600 points. If another viewer
 * or an agent owns the size, only an explicit Fit can take it over.
 *
 * Tapping a field the page reports opens the keyboard at once, and the page
 * slides up so the caret stays in view over it rather than shrinking. The
 * person and the agent use the page at the same time; nothing here takes it
 * from either.
 */
export function BrowserPage(props: {
  readonly nativeContent?: ReactNode;
  readonly hosted?: {
    menu: NativeMenuOption[];
    state: HostedBrowserState;
    tab: HostedBrowserState["tabs"][number] | undefined;
  };
  readonly presence: PagePresence;
  readonly connected: boolean;
  readonly hostClient: HostClient;
  /** The page being read, whenever it changes, for the composer to include. */
  readonly onViewing: (page: BrowserPageContentPart | null) => void;
  /** The person is typing into the page, and the page's pane should make room. */
  readonly onTyping: (typing: boolean) => void;
  /** Until activation, a page has navigation controls but no stream or input target. */
  readonly session: BrowserSessionSummary | null;
  readonly sessionId: string | undefined;
  readonly pendingStatus?: ReactNode;
  /**
   * This phone's own browser, for a page it draws itself: the page's title, address, history and
   * dialogs are read from it, and the bar's controls answered by it at once, Host or no Host.
   */
  readonly phoneManager?: PhoneBrowserManager | null;
  /**
   * A page this phone held until a long time offline paused it: its own view is gone, but the
   * page keeps its place, its bar and the calm cover that says so, with a way to try again.
   */
  readonly localExpired?: boolean;
  readonly tabId: string;
  readonly editAddress: boolean;
  /** A new tab of this browser's profile, at this address, opened by the person. */
  readonly onOpenTab: (url: string) => void;
  /** Another tab of this browser, chosen from its address or its suggestions. */
  readonly onSwitchTab: (tabId: string) => void;
  /** Which way the page came from another tab, by tab order; 0 when it opened here. */
  readonly arrival?: -1 | 0 | 1;
  /** The device the page runs on, where that is not this one. */
  readonly device?: PageDevice | null;
  /** Transient page-level action notices rendered under the top chrome rather than pushing it down. */
  readonly notices?: ReactNode;
  readonly pair?: PagePairChrome | null;
  /** Pin or Unpin, in More; null where the tab takes no pin. */
  readonly pinChoice?: NativeMenuOption | null;
}): ReactNode {
  const { hostClient, onSwitchTab, onTyping, onViewing, session, sessionId, tabId } = props;
  const { interactive } = props.presence;
  const hostedTab = props.hosted?.tab;
  const surfaceId = BrowserSurfaceIdSchema.parse(tabId);
  useNativeBarAway();
  const local =
    (props.nativeContent !== undefined && props.nativeContent !== null) ||
    props.localExpired === true;
  const opening = !local && session === null;
  const localManager = local ? (props.phoneManager ?? null) : null;
  // What this phone's own browser says of the page, ignoring rapid progress and geometry ticks
  // which are handled by leaf UI-thread subscribers.
  const localPresentation = usePhoneTabSelector(
    localManager,
    tabId,
    identityPresentation,
    sameChromePresentation,
  );
  const foreground = useAppForeground();
  const network = useHostSelector(hostClient, (snapshot) => snapshot.network);
  const hostDialog = session?.dialog?.surfaceId === tabId ? session.dialog : null;
  // While this phone's own browser holds the page its word on a dialog is the only one: one it
  // has answered (or never had) is never brought back by an older word of the Host's.
  const dialog = local && localPresentation !== null ? localPresentation.dialog : hostDialog;
  const [prompt, setPrompt] = useState<{ readonly id: string; readonly text: string } | null>(null);
  const promptText = prompt?.id === dialog?.id ? (prompt?.text ?? "") : "";
  // This tab's own row (ignoring progress-only patches), and the exact page a viewer holds.
  const listed = useTabChrome(hostClient, tabId);
  // A Cloud Computer's browser sleeps and wakes; every other browser is `not-pooled` and shows
  // nothing of it.
  const { controller, surface: viewer } = useBrowserController(hostClient, sessionId, tabId);
  const sizeOwner = viewer?.sizeOwner;
  const sleep = useBrowserSleep(hostClient, tabId, viewer?.reopenedAt);
  const pooledComputer = sleep.browser.kind === "not-pooled" ? null : sleep.browser.computerId;
  const [restarting, setRestarting] = useState(false);
  const restartBrowser = () => {
    if (pooledComputer === null) return;
    setRestarting(true);
    void restartPooledBrowser(hostClient, pooledComputer)
      .catch((error: unknown) =>
        Alert.alert(browserSleepWords.restartRefusedTitle, browserRestartFailure(error)),
      )
      .finally(() => setRestarting(false));
  };
  const askRestart = () =>
    Alert.alert(browserSleepWords.restartTitle, browserSleepWords.restartBody, [
      { style: "cancel", text: browserSleepWords.restartCancel },
      { onPress: restartBrowser, style: "destructive", text: browserSleepWords.restartConfirm },
    ]);
  // The note a page that came back by reloading says once: until it is dismissed, the page is
  // touched, or the person leaves it.
  const noteShown = props.presence.shown && sleep.note !== null;
  const shownNote = useRef<{ readonly key: string; readonly seen: () => void } | null>(null);
  useEffect(() => {
    const key = noteShown ? sleep.noteKey : null;
    if (shownNote.current && shownNote.current.key !== key) shownNote.current.seen();
    shownNote.current = key ? { key, seen: sleep.seen } : null;
  }, [noteShown, sleep.noteKey, sleep.seen]);
  const noteWords = noteShown && sleep.note ? `${sleep.note.title}. ${sleep.note.detail}` : null;
  useEffect(() => {
    if (noteWords !== null) AccessibilityInfo.announceForAccessibility(noteWords);
  }, [noteWords]);
  // The row as the page chrome reads it: the viewer's page adds what the page shows now.
  const row = useMemo(
    () =>
      listed
        ? {
            title: listed.title,
            site: listed.url ?? "",
            documentId: viewer?.documentId ?? null,
            loading: viewer?.loading ?? false,
            navigationFailed: viewer?.navigationFailed ?? false,
            // Until the page is shown, both directions stay offered.
            canGoBack: viewer?.canGoBack ?? true,
            canGoForward: viewer?.canGoForward ?? true,
          }
        : undefined,
    [listed, viewer],
  );
  const catalogTab = row?.documentId == null ? undefined : row;
  // A page waking keeps its row's title and site until it commits: never a blank address.
  const committed =
    viewer && !(row?.site && (viewer.url === "" || viewer.url === "about:blank"))
      ? viewer
      : undefined;
  const liveTab = useMemo(
    () =>
      catalogTab && committed
        ? {
            active: false,
            documentId: catalogTab.documentId ?? undefined,
            favicon: committed.favicon ?? undefined,
            id: surfaceId,
            loading: committed.loading,
            navigationFailed: committed.navigationFailed,
            sizedByAgent: committed.sizedByAgent,
            title: committed.title,
            url: committed.url,
          }
        : undefined,
    [catalogTab, committed, surfaceId],
  );
  // The page on this phone as its own browser has it. While it wakes it may say nothing yet, or
  // about:blank: the row's own title and address stand in, so the bar never goes blank.
  const waking =
    localPresentation !== null &&
    (localPresentation.url === "" || localPresentation.url === "about:blank") &&
    !!listed?.url &&
    listed.url !== "about:blank";
  const localTab = useMemo(
    () =>
      localPresentation
        ? {
            active: false,
            documentId: localPresentation.documentId || undefined,
            favicon: viewer?.favicon ?? undefined,
            id: surfaceId,
            loading: localPresentation.loading,
            navigationFailed: localPresentation.navigationFailed,
            title: (waking ? "" : localPresentation.title) || listed?.title || "",
            url: waking ? (listed?.url ?? "") : localPresentation.url || (listed?.url ?? ""),
          }
        : undefined,
    [listed?.title, listed?.url, localPresentation, surfaceId, viewer?.favicon, waking],
  );
  const tab = hostedTab
    ? {
        id: surfaceId,
        title: hostedTab.title,
        url: hostedTab.committedUrl || hostedTab.url,
        active: true,
        loading: hostedTab.loading,
        navigationFailed: !!hostedTab.loadError,
        documentId: hostedTab.documentId,
      }
    : (localTab ??
      liveTab ??
      (catalogTab
        ? {
            id: surfaceId,
            title: catalogTab.title,
            url: catalogTab.site,
            active: false,
            navigationFailed: catalogTab.navigationFailed,
          }
        : undefined));
  // A newer local document must never inherit an older Host error or history.
  const navigation = localPresentation ?? viewer ?? listed;
  const navigationError = navigation?.navigationError ?? null;
  const crashed = navigation?.residency === "crashed" || navigationError?.kind === "crashed";
  const failed = crashed || navigationError !== null;
  const navigationFailed =
    failed ||
    (localTab ? localTab.navigationFailed : tab?.navigationFailed || catalogTab?.navigationFailed);
  const addressUrl = hostedTab
    ? hostedTab.pendingUrl || hostedTab.url
    : (navigation?.pendingUrl ?? navigationError?.failedUrl ?? tab?.url ?? listed?.url ?? "");
  const history = props.hosted
    ? props.hosted.state.history?.tabId === hostedTab?.id
      ? (props.hosted.state.history ?? null)
      : null
    : (navigation?.history ?? null);
  const hasHistory = history !== null && history.entries.length > 1;
  const [showHistory, setShowHistory] = useState<HistoryDirection | null>(null);
  const shield = !foreground && local && (localPresentation?.isGuest ?? listed?.profile === null);
  const [problem, setProblem] = useState<string | null>(null);
  const [addressOpen, setAddressOpen] = useState(props.editAddress);
  // Null shows the page's own address; anything else is the person's, kept
  // until they go there or put it away.
  const [addressDraft, setAddressDraft] = useState<string | null>(null);
  const draftValue = addressDraft ?? (addressUrl === "about:blank" ? "" : addressUrl);
  const proxy = useRef<NativeEditingProxyHandle>(null);
  const menuInteraction = useRef(0);
  useEffect(
    () => () => {
      menuInteraction.current++;
    },
    [],
  );
  const [mayType, setMayType] = useState(false);
  const [typing, setTyping] = useState(false);
  const tapContextId = useRef<string | null>(null);
  const tapReopenUntil = useRef(0);
  const tapReopenTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearTapReopen = useCallback(() => {
    tapContextId.current = null;
    tapReopenUntil.current = 0;
    if (tapReopenTimer.current !== null) {
      clearTimeout(tapReopenTimer.current);
      tapReopenTimer.current = null;
    }
  }, []);
  useEffect(() => clearTapReopen, [clearTapReopen]);
  const [pageFocused, setPageFocused] = useState(true);
  const [inputEpoch, setInputEpoch] = useState(0);
  const [signingIn, setSigningIn] = useState(false);
  useEffect(() => () => onTyping(false), [onTyping]);
  // The Home's still of the page: what the view shows while the media link has drawn nothing yet,
  // and what seeds initial aspect ratio before the first live frame or native poster reports size.
  const { picture: still, onError: onStillError } = useTabPreviewImage(
    hostClient,
    local ? null : (listed ?? null),
    {
      enabled: props.presence.shown,
      stamp: catalogTab?.documentId ?? "",
    },
  );
  const cardZoom = useTabZoom();
  const [arrivalId] = useState(() => cardZoom?.activeId?.(tabId) ?? null);
  const stage = useRef<HostInstance>(null);
  const reportStage = useCallback(() => {
    if (!props.presence.shown || !cardZoom?.stage) return;
    stage.current?.measureInWindow?.((x, y, width, height) => {
      if (width > 0 && height > 0) cardZoom.stage(tabId, { x, y, width, height });
    });
  }, [cardZoom, props.presence.shown, tabId]);
  const [reportedAspect, setReportedAspect] = useState<number | null>(null);
  const [drawnGeometry, setDrawnGeometry] = useState<number | null>(null);
  const onPageSize = useCallback((size: { readonly height: number; readonly width: number }) => {
    if (size.width > 0 && size.height > 0) setReportedAspect(size.width / size.height);
  }, []);
  const stillAspect =
    still !== null && still.width > 0 && still.height > 0 ? still.width / still.height : null;
  const feed = useBrowserFeedState(hostClient, sessionId, tabId);
  const subscribePasskeys = useCallback(
    (listener: () => void) =>
      sessionId === undefined
        ? () => {}
        : (hostClient.browserPasskeys?.subscribe(sessionId, tabId, listener) ?? (() => {})),
    [hostClient, sessionId, tabId],
  );
  const readPasskeys = useCallback(
    () =>
      sessionId === undefined ? null : (hostClient.browserPasskeys?.get(sessionId, tabId) ?? null),
    [hostClient, sessionId, tabId],
  );
  const passkey = useSyncExternalStore(subscribePasskeys, readPasskeys, readPasskeys);

  const latestSend = useRef<(command: BrowserCommand) => boolean>(() => false);
  const clipboard = useMemo(() => {
    let port: Promise<
      import("../../modules/remote-text-input/src/clipboard.js").MobileClipboardPort
    > | null = null;
    return {
      write: async (
        items: readonly import("@opensteer/client/editing").EditingClipboardPayloadItem[],
      ) => {
        port ??= import("../../modules/remote-text-input/src/clipboard.js").then((module) =>
          module.createMobileClipboardPort(),
        );
        return (await port).write(items);
      },
    };
  }, []);
  const editing = useMemo(
    () =>
      createMobileBrowserEditing(
        hostClient,
        sessionId,
        tabId,
        (command) => latestSend.current(command),
        clipboard,
      ),
    [hostClient, sessionId, tabId, clipboard],
  );
  const editingState = useSyncExternalStore(editing.subscribe, editing.get);
  const editable = !editingState.negotiated || editingState.context?.field != null;
  useEffect(() => {
    if (!editable) {
      setTyping(false);
      const remaining = tapReopenUntil.current - Date.now();
      if (remaining > 0) {
        setMayType(true);
        if (tapReopenTimer.current !== null) clearTimeout(tapReopenTimer.current);
        tapReopenTimer.current = setTimeout(() => {
          tapReopenTimer.current = null;
          tapReopenUntil.current = 0;
          setMayType(false);
        }, remaining);
      } else {
        setMayType(false);
      }
    }
  }, [editable]);
  useEffect(() => {
    if (!interactive || !props.connected || local) {
      setTyping(false);
      return;
    }
    return editing.activate((message) => {
      setProblem(message);
      if (!editing.get().negotiated) setTyping(false);
    });
  }, [editing, interactive, local, props.connected]);
  const [confirmingLogin, setConfirmingLogin] = useState<string | null>(null);
  const [fillNotice, setFillNotice] = useState<string | null>(null);
  useEffect(() => {
    if (fillNotice === null) return;
    const timer = setTimeout(() => setFillNotice(null), fillNoticeMs);
    return () => clearTimeout(timer);
  }, [fillNotice]);
  const [saveNotice, setSaveNotice] = useState<{
    title: string;
    detail: string | readonly SentencePart[];
  } | null>(null);
  useEffect(() => {
    if (saveNotice === null) return;
    const timer = setTimeout(() => setSaveNotice(null), fillNoticeMs);
    return () => clearTimeout(timer);
  }, [saveNotice]);
  const passwordSave = editingState.passwordSave;
  useEffect(() => {
    const result = passwordSave?.result;
    if (!passwordSave || !result) return;
    const said = passwordSaveResultMessage(result);
    void Haptics.notificationAsync(
      said?.ok
        ? Haptics.NotificationFeedbackType.Success
        : Haptics.NotificationFeedbackType.Warning,
    );
    const { offer } = passwordSave.offer;
    if (said)
      setSaveNotice(
        said.ok && offer.kind === "save"
          ? {
              title: said.message,
              detail: [
                { address: offer.username },
                " · ",
                { address: pageSite(offer.origin) ?? offer.origin },
              ],
            }
          : { title: "Your login wasn’t saved", detail: said.message },
      );
    editing.clearPasswordSave();
  }, [editing, passwordSave]);
  const autofill = useMemo(
    () =>
      createPageAutofill({
        editing,
        authenticate: async () =>
          (await import("../thread/password-approval-auth.js")).authenticatePasswordApproval(
            "fill",
          ),
        onConfirming: setConfirmingLogin,
        // The device check can take the app out of the foreground and the
        // keyboard with it; the person is still typing into the field.
        onChosen: () => {
          setFillNotice(null);
          setPageFocused(true);
          setTyping(true);
        },
        onFilled: () => void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success),
        onUnfilled: (detail) => {
          void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
          setFillNotice(detail);
        },
      }),
    [editing],
  );
  useEffect(() => autofill.stop, [autofill]);
  const chooseLogin = useCallback(
    (loginId: string) => {
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      void autofill.choose(loginId);
    },
    [autofill],
  );
  // Keys, text and clipboard need only the admitted control socket, never a current picture.
  const channelReady =
    interactive &&
    props.connected &&
    session?.state === "ready" &&
    browserViewState(feed, null, "control").keyboard;
  // A page on this phone answers its own controls while its browser holds it live, and until a
  // long time offline pauses it: the Host is not asked, and need not be there.
  const localReady =
    local &&
    localManager !== null &&
    localPresentation !== null &&
    localPresentation.live &&
    localPresentation.offlineStanding !== "offline-expired";
  const ready = props.hosted
    ? interactive && !!hostedTab && props.hosted.state.phase === "live"
    : local
      ? localReady
      : channelReady;
  // A locally created page doesn't need a separate browser channel. A borrowed page's
  // channel can be down even when the app is connected.
  const offlineStanding = localPresentation?.offlineStanding ?? null;
  const offline = useOfflineStanding(
    offlineStanding === "offline-covered" && props.connected && deviceOwnsTab(hostClient, surfaceId)
      ? "online"
      : offlineStanding,
  );
  // A tap the page answers by focusing a field brings the keyboard up, as a
  // tap on a field does in Safari. Only a page that reports its fields can say
  // so; on an older one the tap offers the keyboard instead.
  const fieldFocused = editingState.negotiated && editingState.context?.field != null;
  const fieldContextId = editingState.context?.contextId ?? null;
  useEffect(() => {
    if (mayType && fieldFocused && ready) {
      if (!typing) {
        clearTapReopen();
        setMayType(false);
        setTyping(true);
      } else if (fieldContextId !== tapContextId.current) {
        clearTapReopen();
        setMayType(false);
      }
    }
  }, [clearTapReopen, fieldContextId, fieldFocused, mayType, ready, typing]);

  const contextSession = useHostSelector(hostClient, () =>
    controller.hosted?.contextSession(tabId),
  );
  const document = controller.hosted?.document(tabId);
  const hostedDocument = document && pageSite(document.url) ? document.documentId : undefined;
  const viewed =
    props.hosted || tab === undefined || sessionId === undefined
      ? null
      : viewedPage({ id: sessionId }, { ...tab, navigationFailed: navigationFailed === true });
  const viewedKey =
    viewed === null
      ? null
      : `${viewed.documentId ?? ""}\u0000${viewed.tabId}\u0000${viewed.url}\u0000${viewed.title}`;
  const latestViewed = useRef(viewed);
  latestViewed.current = viewed;
  useEffect(() => {
    onViewing(latestViewed.current);
    if (!contextSession || !hostedDocument) return;
    let current = true;
    void readPageCandidate(hostClient, { sessionId: contextSession, tabId })
      .then((candidate) => {
        if (current && candidate.documentId === hostedDocument)
          onViewing(browserPagePart(candidate));
      })
      .catch(() => {
        // Leave context empty when the page changed or Home no longer authorizes it.
      });
    return () => {
      current = false;
    };
  }, [onViewing, viewedKey, contextSession, hostedDocument, hostClient, tabId]);
  useEffect(() => () => onViewing(null), [onViewing]);
  // A page's prompt takes the keyboard too, so its answer and buttons stay above it.
  const prompting = dialog?.type === "prompt";
  useEffect(
    () => onTyping(typing || addressOpen || prompting),
    [addressOpen, onTyping, prompting, typing],
  );

  // The page's place: its width, whether it is regular, and the room it rests
  // in. The resting room is kept while the keyboard is up, so the page keeps
  // its size and slides instead of shrinking under it.
  const [width, setWidth] = useState(0);
  const frame = useSafeAreaFrame();
  const pageWidth = width > 0 ? width : frame.width;
  const regular = pageWidth >= regularWidth;
  const [room, setRoom] = useState({ height: 0, width: 0 });
  const [visibleHeight, setVisibleHeight] = useState(0);
  const lifted = typing || addressOpen || prompting;
  const onStage = (event: LayoutChangeEvent) => {
    reportStage();
    const { height, width: stageWidth } = event.nativeEvent.layout;
    setVisibleHeight(height);
    // The keyboard only takes height: while it is up, the resting height is
    // kept and anything else — a rotation, a pane resizing beside it — is
    // measured anew. A page opened straight into its address has no resting
    // room yet, so its first measure stands for it until the keyboard goes.
    setRoom((current) =>
      (current.height === height && current.width === stageWidth) ||
      (lifted && current.height > 0 && current.width === stageWidth)
        ? current
        : { height, width: stageWidth },
    );
  };
  const pair = props.pair ?? null;
  // Every unpaired page has its bar float over it. A page on this phone scrolls under the bar; a
  // streamed page keeps one size beneath it, the bar resting over its foot (or above its head)
  // until the person reads down. Its question then stands on the bar's glass, never in its room.
  // Hosted frames size themselves and do not report scroll to the native toolbar.
  const floats = !props.hosted && barFloats({ paired: pair !== null });
  const banner = usePlaceBanner(hostClient, floats ? null : tabId, lifted);
  // Where the page rests: its place, less the banner's room at its foot.
  const rested = useMemo(
    () => ({ height: Math.max(0, room.height - banner.height), width: room.width }),
    [room.height, room.width, banner.height],
  );
  const supportsMobile = viewer?.mobileViewport !== undefined;
  const siteMode = useDesktopSite(hostClient, tabId);
  const viewport = pageViewport(rested, supportsMobile, siteMode.desktop);
  // Activity and an explicit agent size are independent. Opening a page to
  // watch a running task must leave its breakpoints and coordinates intact.
  const acting = usePlaceActingTasks(hostClient, tabId).length > 0;
  const agentInControl = acting || viewer?.sizedByAgent === true;
  const canClaimFit = sizeOwner === "other" || agentInControl;
  const compactLayout = supportsMobile && rested.width > 0 && rested.width < regularWidth;
  // Give the decoder the whole target rectangle during a resize. Constraining a
  // new portrait frame to an old desktop poster would fit it twice for a frame.
  const autoFit = compactLayout && !canClaimFit && viewport !== null;
  const awaitingLayout =
    autoFit &&
    (reportedAspect === null ||
      viewer?.mobileViewport !== (viewport.mobile === true) ||
      drawnGeometry !== viewer.geometryRevision);
  // Native can draw before the first size callback. Leave it the full stage
  // until a real picture defines the bounds for zoom, input and Fit.
  const aspect = awaitingLayout
    ? viewport.width / viewport.height
    : (reportedAspect ?? stillAspect ?? 0);
  const picture = pictureBox(rested, aspect);
  const follow = useCallback(
    (size: PageViewport) =>
      sessionId !== undefined &&
      submitBrowserCommand(controller, sessionId, { ...size, surfaceId, type: "viewport.follow" }),
    [controller, sessionId, surfaceId],
  );
  const noteClaim = useBrowserViewportFollow({
    enabled: !local && ready && !!viewer && props.presence.shown,
    pageWidth: rested.width,
    supportsMobile,
    size: lifted || dialog !== null ? null : viewport,
    sizeOwner,
    agentInControl,
    follow,
  });

  // A control the page refused because its feed went away: the stale picture's
  // chip acknowledges it, rather than any words about the connection.
  const [refusals, setRefusals] = useState(0);
  // The bar's controls on a page this phone draws go to its own browser, at once: no Host round
  // trip, and nothing lost while the Host is away. What it refuses is said over the page.
  const sendLocal = (command: BrowserCommand): boolean => {
    const manager = localManager;
    if (manager === null) return false;
    const run =
      command.type === "navigation.go"
        ? manager.go(surfaceId, command.url)
        : command.type === "navigation.back"
          ? manager.goBack(surfaceId)
          : command.type === "navigation.goToHistory"
            ? manager.goToHistory(surfaceId, command.index)
            : command.type === "navigation.forward"
              ? manager.goForward(surfaceId)
              : command.type === "navigation.reload"
                ? manager.reload(surfaceId)
                : command.type === "navigation.stop"
                  ? manager.stop(surfaceId)
                  : command.type === "dialog.respond"
                    ? manager.respondDialog(surfaceId, {
                        accept: command.accept,
                        dialogId: command.dialogId,
                        ...(command.promptText === undefined
                          ? {}
                          : { promptText: command.promptText }),
                      })
                    : null;
    if (run === null) return false;
    void run.catch((error: unknown) =>
      setProblem(failureWords(error, localCommandWords) ?? "That didn’t reach the page."),
    );
    return true;
  };
  const send = (command: BrowserCommand, historyUrl?: string): boolean => {
    if (!ready) return false;
    if (command.type.startsWith("navigation.")) {
      setInputEpoch((value) => value + 1);
      editing.dismissMenu();
    }
    const targeted = { ...command, surfaceId };
    if (props.hosted && command.type === "navigation.goToHistory") {
      return !!(
        hostedTab &&
        historyUrl !== undefined &&
        controller.hosted?.history(hostedTab.id, { index: command.index, url: historyUrl })
      );
    }
    if (props.hosted) return controller.sendBrowserCommand(undefined, targeted);
    if (local) return controller.sendBrowserCommand(sessionId, command, sendLocal);
    const taken = sessionId !== undefined && submitBrowserCommand(controller, sessionId, targeted);
    if (!taken) setRefusals((count) => count + 1);
    return taken;
  };
  latestSend.current = send;
  const retryFailedUrl = !crashed ? (navigationError?.failedUrl ?? null) : null;
  const retryPage = useCallback(() => {
    if (retryFailedUrl) latestSend.current({ type: "navigation.go", url: retryFailedUrl });
    else latestSend.current({ type: "navigation.reload" });
  }, [retryFailedUrl]);
  const navigateBack = useCallback(() => {
    void latestSend.current({ type: "navigation.back" });
  }, []);
  const navigateForward = useCallback(() => {
    void latestSend.current({ type: "navigation.forward" });
  }, []);
  const searchErrorHost = useCallback((host: string) => {
    void latestSend.current({ type: "navigation.go", url: webSearchUrl(host) });
  }, []);
  const openAddressEditor = useCallback(() => setAddressOpen(true), []);
  const showBackHistory = useCallback(() => setShowHistory("back"), []);
  const showForwardHistory = useCallback(() => setShowHistory("forward"), []);
  const onPageLayout = useCallback((event: LayoutChangeEvent) => {
    setWidth(event.nativeEvent.layout.width);
  }, []);
  // A return to service may precede admission of the remote control channel. Keep the retry
  // until the page can actually take it, and never loop on a repeated offline error.
  const link = useRef({ connected: props.connected, network });
  const retryWhenReady = useRef(false);
  useEffect(() => {
    const previous = link.current;
    link.current = { connected: props.connected, network };
    if (navigationError?.kind !== "offline" || crashed) {
      retryWhenReady.current = false;
      return;
    }
    if (
      (!previous.connected && props.connected) ||
      (previous.network !== "online" && network === "online")
    )
      retryWhenReady.current = true;
    if (retryWhenReady.current && interactive && ready && network !== "offline") {
      retryWhenReady.current = false;
      latestSend.current({ type: "navigation.go", url: navigationError.failedUrl });
    }
  }, [crashed, interactive, navigationError, network, props.connected, ready]);
  // The address is editable during activation. Only an explicit submission
  // can navigate, and a later edit, cancel or tab switch supersedes it.
  const submitted = useRef<string | null>(null);
  const changeDraft = (text: string | null) => {
    submitted.current = null;
    setAddressDraft(text);
  };
  const go = useCallback(
    (url: string) => {
      if (!latestSend.current({ type: "navigation.go", url, typed: true })) return;
      if (session !== null && hostClient.browserPreferences)
        hostClient.browserPreferences.lastBrowsingChoice = session.profileId
          ? { kind: "profile", profileId: session.profileId }
          : { kind: "guest" };
      setProblem(null);
      setAddressDraft(null);
      setAddressOpen(false);
    },
    [hostClient, session],
  );
  useEffect(() => {
    if (!interactive || !addressOpen || !props.connected) submitted.current = null;
    if (!ready || submitted.current === null) return;
    const url = submitted.current;
    submitted.current = null;
    go(url);
  }, [addressOpen, go, interactive, props.connected, ready]);
  const navigate = () => {
    const address = draftValue.trim();
    if (!address) return;
    const parsed = address === "about:blank" ? null : parseNavigationInput(address);
    const url =
      address === "about:blank"
        ? address
        : parsed?.kind === "url"
          ? parsed.url
          : parsed?.kind === "search"
            ? webSearchUrl(parsed.query)
            : null;
    if (url === null) {
      setProblem("Enter a valid website address.");
      return;
    }
    if (ready) go(url);
    else if (interactive && props.connected) submitted.current = url;
  };
  // Closing takes the tab off the list; an agent working in it keeps working.
  const closeTab = () => {
    const closing = closeOnPhone(hostClient, surfaceId);
    if (closing) {
      void closing.catch(() => Alert.alert("Couldn’t finish closing the tab."));
      return;
    }
    void workspaceBrowsers(hostClient)
      .closeTabs([surfaceId])
      .then((result) => {
        const failed = result.failed.find((item) => item.tabId === surfaceId);
        if (failed)
          setProblem(
            failureWords(refusal(failed.error.code, failed.error.message), tabActionSpecs.close),
          );
      })
      .catch((error: unknown) => setProblem(failureWords(error, tabActionSpecs.close)));
  };
  const openTab = () => {
    props.onOpenTab("about:blank");
  };
  // Only an explicit choice can take over the size from a second viewer or an agent.
  const setPageLayout = (desktop: boolean) => {
    const next = pageViewport(rested, supportsMobile, desktop);
    if (tab === undefined || next === null) return;
    const apply = () => {
      if (!send({ type: "viewport.set", surfaceId: tab.id, ...next })) return;
      siteMode.choose(desktop);
      noteClaim(next);
    };
    if (agentInControl)
      Alert.alert(
        desktop ? "Request the desktop site?" : "Fit this page to your screen?",
        acting
          ? "An agent is working on this page. Resizing it may move controls the agent is using."
          : "An agent set this page’s size for its work. It will see the page at your size from now on.",
        [
          { style: "cancel", text: "Cancel" },
          { onPress: apply, text: desktop ? "Continue" : "Fit" },
        ],
      );
    else apply();
  };
  const fit = () => setPageLayout(false);

  const navigationProblem =
    navigationFailed && !failed ? "This page could not be loaded. Reload to try again." : null;
  const pageProblem = problem ?? navigationProblem;
  const site = pageSite(addressUrl);
  const title = tab ? browserTabTitle(tab) : "Page";
  const signInSite =
    session?.state === "ready" && tab
      ? browserSiteForTab({ navigationFailed: navigationFailed === true, url: tab.url })
      : null;
  const pageUrl = site === null ? null : addressUrl;
  const place = useMemo(() => ({ hostClient, tabId }), [hostClient, tabId]);
  const loading = props.hosted
    ? hostedTab?.loading === true
    : !failed &&
      (opening
        ? props.pendingStatus == null
        : (localPresentation?.loading ?? viewer?.loading ?? listed?.loading ?? false));
  // A browser that reports where its history goes says so; one that does not
  // leaves both ways open, as it did before it could say. This phone's own browser always says.
  const canGoBack = hostedTab
    ? hostedTab.canGoBack
    : localPresentation
      ? localPresentation.canGoBack
      : viewer?.canGoBack !== false;
  const canGoForward = hostedTab
    ? hostedTab.canGoForward
    : localPresentation
      ? localPresentation.canGoForward
      : viewer?.canGoForward !== false;

  // The pages of this same browser, profile and computer, in the one list's order: the address
  // swipes between them.
  const strip = useTabStrip(hostClient);
  const browser =
    listed?.kind === "page"
      ? `${listed.computer.computerId}:${listed.profile?.profileId ?? ""}`
      : null;
  const tabIds = useMemo(() => {
    const tabs = hostClient.getSnapshot().tabs;
    // From a pin it goes among the pins, and from the list among the list, as each is drawn.
    const pins = new Set<string>(strip.pinned);
    return strip.ordered.filter((id) => {
      if (pins.has(id) !== pins.has(tabId)) return false;
      const other = tabs.get(id);
      return (
        other?.kind === "page" &&
        `${other.computer.computerId}:${other.profile?.profileId ?? ""}` === browser
      );
    }) as readonly string[];
  }, [browser, hostClient, strip, tabId]);
  const tabs = useTabSuggestions(hostClient, addressOpen);
  const otherTabs = useMemo(() => tabs.filter(({ id }) => id !== tabId), [tabId, tabs]);
  const position = useMemo(() => tabIds.indexOf(tabId), [tabId, tabIds]);
  const fitted =
    picture.height > 0 &&
    Math.abs(picture.width - rested.width) <= 2 &&
    Math.abs(picture.height - rested.height) <= 2;
  // A still can decode before the first surface record or layout. Keep the card
  // or swipe preview until we know whose size to show and have drawn it.
  const framing =
    !local &&
    (!viewer || (supportsMobile && !viewport) || (autoFit && (awaitingLayout || !fitted)));
  const swipeArrived = useSwipeArrival();
  const pictureReady = useCallback(
    (presentation: "ready" | "protected") => {
      if (presentation === "protected" || !framing) swipeArrived?.();
      if (arrivalId === null) return;
      if (presentation === "protected") cardZoom?.cancel(arrivalId);
      else if (!framing) cardZoom?.arrived(arrivalId);
    },
    [arrivalId, cardZoom, framing, swipeArrived],
  );
  useEffect(() => {
    if (local && (localPresentation?.mount || failed || props.localExpired || hostedTab))
      pictureReady("ready");
  }, [failed, hostedTab, local, localPresentation?.mount, pictureReady, props.localExpired]);
  const navigationKey = `${inputEpoch}:${catalogTab?.documentId ?? ""}:${tab?.url ?? ""}:${loading}`;
  useEffect(() => {
    editing.dismissMenu();
  }, [ready, navigationKey, editing]);
  const pageMenu =
    ready &&
    editingState.menu &&
    (editingState.menu.geometryRevision === undefined ||
      editingState.menu.geometryRevision === drawnGeometry)
      ? editingState.menu
      : null;
  const menuScope = useRef({ ready, navigationKey });
  menuScope.current = { ready, navigationKey };
  const pageAction = (action: BrowserPageMenuAction) => {
    if (!pageMenu || !ready) return;
    const interaction = ++menuInteraction.current;
    if (action === "copy" || action === "cut") {
      if (
        !pageMenu.selection ||
        editingState.context?.field?.sensitive ||
        (action === "cut" && !pageMenu.editable)
      )
        return;
      const contextId = editingState.menuContext;
      if (contextId) editing.send({ kind: action, contextId });
    } else if (action === "select-all") {
      // CZ3: made for the field the menu was opened in, and refused in any other.
      const contextId = editingState.menuContext;
      if (contextId) editing.send({ kind: "command", command: "selectAll", contextId });
    } else if (action === "paste") {
      if (!pageMenu.editable) return;
      // CZ5: made for the field the menu was opened in, and refused in any other.
      const context = editingState.menuContext;
      if (!context) return;
      void Clipboard.getStringAsync()
        .then((text) => {
          if (
            !menuScope.current.ready ||
            menuInteraction.current !== interaction ||
            menuScope.current.navigationKey !== navigationKey ||
            editing.get().context?.contextId !== context
          )
            return;
          const bytes = new TextEncoder().encode(text);
          if (bytes.length > editingClipboardMaxBytes) {
            setProblem("Clipboard too large.");
            return;
          }
          if (bytes.length)
            editing.send({
              kind: "paste",
              items: [{ type: "text/plain", bytes }],
              contextId: context,
            });
        })
        .catch(() => setProblem("Clipboard unavailable."));
    } else if (action === "copy-link" && pageMenu.linkUrl) {
      void clipboard
        .write([{ type: "text/plain", bytes: new TextEncoder().encode(pageMenu.linkUrl) }])
        .then((outcome) => {
          if (outcome !== "written" && outcome !== "empty") setProblem(`Clipboard ${outcome}.`);
        })
        .catch(() => setProblem("Clipboard unavailable."));
    } else if (action === "open-link" && pageMenu.linkUrl) {
      props.onOpenTab(pageMenu.linkUrl);
    }
    editing.dismissMenu();
  };

  // The bar is over the page where it is wide, and always while a Thread is beside it.
  const top = regular || pair !== null;
  const { fontScale } = useWindowDimensions();
  const arrival = props.arrival ?? 0;
  const edge = top ? "top" : "bottom";
  const screenReaderEnabled = useScreenReaderEnabled();
  const keyboardUp = useKeyboardVisible();
  // A streamed page's save offer stands over its foot, at the bar's resting edge.
  const offeringSave =
    !!passwordSave && !passwordSave.result && passwordSave.offer.offer.kind === "save";
  const floating = useFloatingBar(
    edge,
    !floats ||
      addressOpen ||
      dialog !== null ||
      signingIn ||
      offline.cover ||
      failed ||
      typing ||
      offeringSave,
  );
  // A streamed page's ends are known only where it runs: a new document arriving brings its bar
  // back whole, as reaching the top of a page on this phone does.
  const streamedDocument = local ? null : (catalogTab?.documentId ?? null);
  const expandBar = floating.expand;
  useEffect(() => {
    if (streamedDocument !== null) expandBar();
  }, [expandBar, streamedDocument]);
  const focused = useIsFocused();
  const paneInView = usePaneInView();
  const paneGeometry = usePaneGeometry();
  const liveBand = useTopBand();
  const liveInsets = useContentInsets();
  const veilEligible =
    Platform.OS === "ios" &&
    local &&
    floats &&
    top &&
    focused &&
    paneInView &&
    !addressOpen &&
    dialog === null &&
    !signingIn &&
    !offline.cover &&
    !screenReaderEnabled &&
    foreground;
  // Only the status-bar veil needs the page itself to hear the bar shrink: the bar, its edges and
  // the picture follow it on the UI thread, so a page with no veil does not render again for it.
  const veiledShrunk = () => veilEligible && floating.shrunk.get();
  const wantVeil = useSyncExternalStore(floating.shrunk.subscribe, veiledShrunk, veiledShrunk);
  const {
    band,
    holding: veilHolding,
    insets: heldInsets,
    veil,
  } = useVeiledGeometry({
    geometry: paneGeometry,
    liveBand,
    liveInsets,
    wantVeil,
  });
  useStatusBarVeil(veil);
  const bottomBar = useBottomBar();
  const pageTop = pageTopInset(
    frame,
    heldInsets.top,
    usePaneClearance().top,
    useNativeLayoutMetrics(),
  );
  const rail = useRailDock();
  const standing = usePlaceStanding(hostClient, tabId);
  // One bottom baseline across all phones: level with TabDock, PageRail and Home's composer.
  const footOutset = keyboardUp ? 0 : bottomBar.bottom;
  const sides = useMemo(
    () => ({ left: heldInsets.left, right: heldInsets.right }),
    [heldInsets.left, heldInsets.right],
  );
  const footView = useStandsAtFoot(tabId);
  const [liveFootHeight, setLiveFootHeight] = useState(0);
  const [liveHeadHeight, setLiveHeadHeight] = useState(0);
  // Keep latest chrome measurements across address editing / veiling and commit them as soon as
  // the hold releases so layout changes during a hold (e.g. voice dock appearing) are never lost.
  const onFootHeight = useCallback((height: number) => {
    setLiveFootHeight((current) => (current === height ? current : height));
  }, []);
  const onHeadHeight = useCallback((height: number) => {
    setLiveHeadHeight((current) => (current === height ? current : height));
  }, []);
  const holdChromeHeight = addressOpen || veilHolding;
  const footHeight = useHeld(liveFootHeight, holdChromeHeight);
  const headHeight = useHeld(liveHeadHeight, holdChromeHeight);
  const headRegion = band.inBand
    ? band.under
    : headHeight > 0
      ? headHeight
      : topRowRegion(band, headBarGap);
  const wouldVeil =
    Platform.OS === "ios" && local && floats && top && band.inBand && !screenReaderEnabled;
  const rtl = I18nManager.isRTL;
  const syncTarget = floating.syncTarget;
  useEffect(() => {
    if (!floats) return;
    const miniH = miniPillHeight(fontScale);
    const restCenterFromEdge = top
      ? band.inBand
        ? band.rowTop + topBarExtent / 2
        : band.rowTop + headBarGap.above + topBarExtent / 2
      : bottomBar.bottom + bottomBarHeight / 2;
    const collapsedEdgeOffset = top
      ? band.inBand
        ? wouldVeil
          ? space[12]
          : band.rowTop + (topBarExtent - miniH) / 2
        : band.rowTop + headBarGap.above
      : Math.max(
          space[4],
          Math.min(bottomBar.bottom, tapFloor(heldInsets.bottom, Platform.OS === "ios")),
        );
    const barOriginX = top ? band.left : heldInsets.left;
    const column =
      top && band.inBand && !wouldVeil
        ? { left: band.left, right: Math.max(band.left, pageWidth - band.right) }
        : { left: heldInsets.left, right: Math.max(heldInsets.left, pageWidth - heldInsets.right) };
    syncTarget({
      barOriginX,
      collapsedEdgeOffset,
      column,
      fontScale,
      hasStandingDot: standing !== null,
      restCenterFromEdge,
      rtl,
    });
  }, [
    band.inBand,
    band.left,
    band.right,
    band.rowTop,
    bottomBar.bottom,
    floats,
    fontScale,
    heldInsets.bottom,
    heldInsets.left,
    heldInsets.right,
    pageWidth,
    rtl,
    standing,
    syncTarget,
    top,
    wouldVeil,
  ]);
  const chrome = useMemo(
    (): PageChrome | null =>
      local
        ? {
            barInsets: {
              bottom: footHeight,
              // A bar floating at the head covers the page's top (at least the full top band on Duo);
              // with the bar at the foot, the page starts clear of the status bar and scrolls under it.
              // A paired standing head puts the page below it in flow.
              top: top
                ? floats
                  ? Math.max(headRegion, band.inBand ? band.under : 0)
                  : 0
                : pageTop,
            },
            onPageScroll: floats ? floating.onPageScroll : null,
          }
        : null,
    [
      band.inBand,
      band.under,
      floating.onPageScroll,
      floats,
      footHeight,
      headRegion,
      pageTop,
      local,
      top,
    ],
  );
  // On the narrowest phones Tabs waits in More so the capsule keeps room for both the site and its pill.
  const barWidth =
    width > 0
      ? Math.max(0, width - (top ? band.left + band.right : heldInsets.left + heldInsets.right))
      : null;
  const swipe = useTabSwipe(
    interactive && position > 0 ? tabIds[position - 1] : undefined,
    interactive && position >= 0 ? tabIds[position + 1] : undefined,
    Math.max(0, pageWidth - heldInsets.left - heldInsets.right),
    onSwitchTab,
  );
  const voice = useVoiceAction();
  const tabsInMore = useTabsInMore(barWidth, rail ? "rail" : "bar");
  const device = props.device ?? null;
  const menu: NativeMenuSection[] = [
    [
      ...(device === null
        ? []
        : [
            {
              icon: device.glyph,
              id: "device",
              label: `Runs on ${device.online ? device.name : `${device.name} · Offline`}`,
              onPress: device.onOpen,
            } satisfies NativeMenuOption,
          ]),
      {
        disabled: !ready,
        icon: "arrow.clockwise",
        id: "reload",
        label: "Reload",
        onPress: retryPage,
      },
      ...(regular
        ? []
        : [
            {
              disabled: !ready || !canGoBack,
              icon: "chevron.backward",
              id: "back",
              label: "Back",
              onPress: () => void send({ type: "navigation.back" }),
            } satisfies NativeMenuOption,
            {
              disabled: !ready || !canGoForward,
              icon: "chevron.forward",
              id: "forward",
              label: "Forward",
              onPress: () => void send({ type: "navigation.forward" }),
            } satisfies NativeMenuOption,
          ]),
      ...(props.hosted?.menu ?? []),
      ...(hasHistory
        ? [
            {
              disabled: !ready,
              icon: "clock",
              id: "history",
              label: "Tab history",
              onPress: () => setShowHistory("all"),
            } satisfies NativeMenuOption,
          ]
        : []),
      {
        disabled: !local && !channelReady,
        icon: "plus.square.on.square",
        id: "new-tab",
        label: "New tab",
        onPress: openTab,
      },
      // A page on this phone always fills its place: there is nothing to fit.
      ...(local || !compactLayout
        ? []
        : [
            {
              id: "website-layout",
              icon: siteMode.desktop ? "smartphone" : "desktopcomputer",
              label: siteMode.desktop ? "Request mobile website" : "Request desktop website",
              disabled: !ready || !tab || !viewport,
              onPress: () => setPageLayout(!siteMode.desktop),
            } satisfies NativeMenuOption,
          ]),
      ...(local || (fitted && !canClaimFit)
        ? []
        : [
            {
              disabled: !ready || tab === undefined,
              icon: "arrow.up.left.and.arrow.down.right",
              id: "fit",
              label: "Fit to screen",
              onPress: fit,
            } satisfies NativeMenuOption,
          ]),
    ],
    pageUrl === null
      ? []
      : [
          {
            icon: "link",
            id: "copy",
            label: "Copy link",
            onPress: () => void Clipboard.setStringAsync(pageUrl),
          },
          {
            icon: "square.and.arrow.up",
            id: "share",
            label: "Share…",
            onPress: () => void Share.share({ message: pageUrl, url: pageUrl }).catch(noop),
          },
          {
            icon: "safari",
            id: "open",
            label: systemBrowserLabel,
            onPress: () => void Linking.openURL(pageUrl).catch(noop),
          },
        ],
    signInSite === null
      ? []
      : [
          {
            icon: "person.badge.key",
            id: "chrome",
            label: "Sign in with Chrome",
            onPress: () => setSigningIn(true),
          },
        ],
    tabsInMore === null ? [] : [tabsInMore],
    voice ? [{ id: "voice", ...voice }] : [],
    ...(pair?.menu ?? []),
    ...(pooledComputer === null
      ? []
      : [
          [
            {
              // No mark: Reload's arrow would say it does the same thing.
              disabled: restarting || sleep.browser.kind === "restarting",
              id: "restart-browser",
              label: browserSleepWords.restart,
              onPress: askRestart,
            } satisfies NativeMenuOption,
          ],
        ]),
    [
      ...(props.pinChoice ? [props.pinChoice] : []),
      {
        destructive: true,
        disabled: props.hosted
          ? !props.connected
          : !local && (!props.connected || session?.state !== "ready" || !tab),
        icon: "xmark.circle",
        id: "close",
        label: "Close tab",
        onPress: closeTab,
      },
    ],
  ];

  const hasBackHistory = hasHistory && history.entries.some((entry) => entry.index < history.index);
  const hasForwardHistory =
    hasHistory && history.entries.some((entry) => entry.index > history.index);
  const backButton = useMemo(
    () =>
      regular
        ? {
            enabled: ready && canGoBack,
            onPress: navigateBack,
            onLongPress: hasBackHistory ? showBackHistory : undefined,
          }
        : null,
    [canGoBack, hasBackHistory, navigateBack, ready, regular, showBackHistory],
  );
  const forwardButton = useMemo(
    () =>
      regular
        ? {
            enabled: ready && canGoForward,
            onLongPress: hasForwardHistory ? showForwardHistory : undefined,
            onPress: navigateForward,
          }
        : null,
    [canGoForward, hasForwardHistory, navigateForward, ready, regular, showForwardHistory],
  );
  const addressCapsule = (
    <AddressCapsule
      place={place}
      acting={acting}
      arriving={arrival !== 0}
      back={backButton}
      favicon={failed || navigation?.pendingUrl ? null : (liveTab?.favicon ?? null)}
      forward={forwardButton}
      hideAgentPill={pair !== null}
      loading={loading}
      localManager={localManager}
      progress={viewer?.progress ?? null}
      onEdit={openAddressEditor}
      swipe={swipe}
      secure={
        !navigationFailed &&
        !navigation?.pendingUrl &&
        (navigation?.security ? navigation.security === "https" : addressUrl.startsWith("https://"))
      }
      site={site}
      wide={regular}
    />
  );
  const more = <ToolbarMenu label="More" sections={menu} symbol="ellipsis" title={title} />;
  const bar = (
    <Toolbar edge={top ? "top" : "bottom"} testID="page-toolbar">
      <ToolbarLeave />
      {addressCapsule}
      {rail ? null : <ToolbarTabs width={barWidth} />}
      {rail ? null : more}
    </Toolbar>
  );
  const cancelAddress = () => {
    changeDraft(null);
    setAddressOpen(false);
  };
  const switchFromEditor = (next: string) => {
    changeDraft(null);
    setAddressOpen(false);
    onSwitchTab(next);
  };
  const topAddressField = (
    <AddressField
      draft={draftValue}
      editable
      inTopRow
      onCancel={cancelAddress}
      onChange={changeDraft}
      onGo={navigate}
    />
  );
  const editor = (
    <AddressEditor
      draft={draftValue}
      editable
      onCancel={cancelAddress}
      onChange={changeDraft}
      onGo={navigate}
      onSwitch={switchFromEditor}
      tabs={otherTabs}
      under={false}
    />
  );
  const topSuggestionsOverlay =
    top && addressOpen ? (
      <View
        pointerEvents="box-none"
        style={[
          styles.suggestionsOverlay,
          {
            left: heldInsets.left + space[12],
            right: heldInsets.right + space[12],
            top: headRegion + space[8],
          },
        ]}
        testID="address-suggestions-overlay"
      >
        <OpenTabSuggestions draft={draftValue} onSwitch={switchFromEditor} tabs={otherTabs} />
      </View>
    ) : null;
  const keyboardOpen = typing && ready && editable && tab !== undefined;
  const railShown = rail !== null && !keyboardUp && !addressOpen && !keyboardOpen;
  const railNode =
    rail === null ? null : (
      <PageRail
        more={more}
        rail={rail}
        shown={railShown}
        tabs={<ToolbarTabs placement="rail" width={null} />}
      />
    );

  // Where a streamed page stands. It cannot scroll beneath the status bar, nor the band a floating
  // head stands in, so it starts below them (`streamTop`). Under a floating head it rests below
  // the bar and rises into its room as the bar shrinks (`pageHead`); a floating foot covers the
  // page's own foot until then (`pageFoot`). A standing bar covers nothing, and only the place's
  // question takes room at its foot. The page's size changes with none of them.
  const streamTop = top ? band.under : pageTop;
  const pageHead = floats && top ? Math.max(0, headRegion - band.under) : 0;
  const pageFoot = floats ? (keyboardOpen ? 0 : footHeight) : banner.height;
  const clear = { height: Math.max(0, room.height - pageHead - pageFoot), width: rested.width };
  const { progress: barProgress, reduceMotion: barReduceMotion } = floating;
  const pictureTop = useDerivedValue(
    () => pageHead * (1 - collapseGeometry(barProgress.value, barReduceMotion)),
    [barProgress, barReduceMotion, pageHead],
  );

  const slide = useSharedValue(0);
  const caret = editingState.context?.caret ?? null;
  const slideTo = keyboardOpen ? slideFor(caret, picture.height, visibleHeight - pageHead) : 0;
  useEffect(() => {
    slide.value = withTiming(slideTo, { duration: duration.enter });
  }, [slide, slideTo]);
  const zoom = usePageZoom(picture, pictureTop, keyboardOpen || addressOpen);
  const offer =
    ready && tab !== undefined && !autoFit && !lifted && !zoom.zoomed
      ? fitOffer(clear, picture)
      : null;
  // Capturing zoom itself also sends the gesture's native event handlers to the UI thread.
  const { x: zoomX, y: zoomY, scale: zoomScale } = zoom;
  const placed = useAnimatedStyle(() => ({
    transform: [
      { translateX: zoomX.value },
      { translateY: pictureTop.value + zoomY.value + slide.value },
      { scale: zoomScale.value },
    ],
  }));

  const label = site === null ? title : `${title}, ${site}`;
  const expandBase = site ?? title;
  const expandLabel =
    standing === "needs-you"
      ? `${expandBase}, agent asking`
      : standing === "acting"
        ? `${expandBase}, agent working`
        : expandBase;
  const pageDialog =
    dialog === null ? null : (
      <PageDialog
        channelReady={localReady || channelReady}
        dialog={dialog}
        onAnswer={(accept) =>
          send({
            type: "dialog.respond",
            accept,
            dialogId: dialog.id,
            ...(accept && dialog.type === "prompt" ? { promptText } : {}),
          })
        }
        onPrompt={(text) => setPrompt({ id: dialog.id, text })}
        promptText={promptText}
        site={site}
      />
    );
  const historySheet =
    showHistory && hasHistory && !shield ? (
      <HistorySheet
        history={history}
        direction={showHistory}
        onClose={() => setShowHistory(null)}
        onJump={(index, url) => {
          setShowHistory(null);
          send({ type: "navigation.goToHistory", index }, url);
        }}
      />
    ) : null;
  const errorPage = failed ? (
    <BrowserErrorPage
      error={navigationError}
      crashed={crashed}
      ready={ready}
      top={chrome?.barInsets?.top ?? pageHead}
      bottom={chrome?.barInsets?.bottom ?? (floats ? pageFoot : 0)}
      onBack={canGoBack ? navigateBack : null}
      onRetry={retryPage}
      onSearch={searchErrorHost}
    />
  ) : null;
  const restoreBar = () => {
    // The pill is outside the stream. End its fling just as a touch on the picture would,
    // or the next wheel step can immediately shrink the bar again.
    if (!local) setInputEpoch((value) => value + 1);
    expandBar();
  };
  // An unpaired page's bars float over its edges, the same over a page on this phone and a
  // streamed one. The foot also carries what stands on the bar, and rides it as it shrinks.
  const floatingHead =
    floats && top ? (
      <PageEdge
        band={band}
        bar={addressOpen ? topAddressField : bar}
        edge="top"
        floating={addressOpen ? null : floating}
        label={expandLabel}
        onExpand={restoreBar}
        onHeight={onHeadHeight}
        testID="page-head-floating"
      />
    ) : null;
  const footEdge = (lead: ReactNode) => (
    <PageEdge
      bar={top ? null : addressOpen ? editor : bar}
      edge="bottom"
      edgeRef={footView}
      floating={floats && !top && !addressOpen ? floating : null}
      label={expandLabel}
      lead={lead}
      onExpand={restoreBar}
      onHeight={onFootHeight}
      outset={footOutset}
      sides={sides}
      testID="page-foot-edge"
    />
  );
  if (local)
    return (
      <View onLayout={onPageLayout} style={styles.page} testID="browser-page">
        {top && !floats ? (
          // Standing over the page beside a Thread: inside iPhone Duo's top band or clear of safe top.
          <TopBandRow
            band={band}
            gap={headBarGap}
            onLayout={(event) => onHeadHeight(event.nativeEvent.layout.height)}
            testID="page-head"
          >
            {addressOpen ? topAddressField : bar}
          </TopBandRow>
        ) : null}
        <View style={styles.native} testID="local-page">
          <View
            style={[
              styles.native,
              !top ? physicalMargin(heldInsets.left, heldInsets.right, rtl) : null,
            ]}
            ref={stage}
            collapsable={false}
            onLayout={reportStage}
            testID="local-content"
          >
            <TabSwipeStage swipe={swipe}>
              <PageChromeProvider value={chrome}>{props.nativeContent}</PageChromeProvider>
            </TabSwipeStage>
            {errorPage}
            {offline.cover ? <OfflineCover onRetry={() => hostClient.connection.retry()} /> : null}
            {pageDialog}
          </View>
          {props.notices === null || props.notices === undefined ? null : (
            <View
              pointerEvents="box-none"
              style={[
                styles.localTopNotice,
                physicalInset(heldInsets.left, heldInsets.right, rtl),
                {
                  top: top ? (floats ? headRegion : 0) : pageTop,
                },
              ]}
              testID="page-notices"
            >
              {props.notices}
            </View>
          )}
          {addressOpen ? (
            <Pressable
              accessibilityLabel="Keep this page"
              accessibilityRole="button"
              onPress={cancelAddress}
              style={styles.dim}
            />
          ) : null}
          {floatingHead}
          {footEdge(
            <>
              {offline.pill && !failed ? <OfflinePill /> : null}
              {problem !== null ? (
                <Animated.View entering={appear} exiting={exit} style={styles.localNotice}>
                  <Notice
                    action={{ label: "OK", onPress: () => setProblem(null) }}
                    detail={problem}
                    title="That didn’t reach the page"
                    tone="neutral"
                  />
                </Animated.View>
              ) : null}
              <FloatingPlaceBanner hostClient={hostClient} tabId={tabId} />
              <PlaceVoiceDock />
            </>,
          )}
        </View>
        {topSuggestionsOverlay}
        {railNode}
        {historySheet}
        {shield ? (
          <View style={styles.shield} accessibilityViewIsModal testID="guest-privacy-shield">
            <Symbol name="lock" size={32} tint={color.muted} weight="medium" />
            <AppText role="bodyMedium" tone="muted">
              Guest
            </AppText>
          </View>
        ) : null}
      </View>
    );
  return (
    <View onLayout={onPageLayout} style={styles.page} testID="browser-page">
      {historySheet}
      {pageMenu ? (
        <BrowserPageMenu
          basicInput={editingState.input === "basic"}
          menu={pageMenu}
          sensitive={editingState.context?.field?.sensitive === true}
          onAction={pageAction}
          onDismiss={editing.dismissMenu}
        />
      ) : null}
      {top && !floats ? (
        <TopBandRow
          band={band}
          gap={headBarGap}
          onLayout={(event) => onHeadHeight(event.nativeEvent.layout.height)}
          testID="page-head"
        >
          {addressOpen ? topAddressField : bar}
        </TopBandRow>
      ) : streamTop > 0 ? (
        <View style={{ height: streamTop }} />
      ) : null}
      <View
        style={[
          styles.column,
          physicalMargin(heldInsets.left, heldInsets.right, rtl),
          // A floating bar stands over the page, which reaches the screen's foot beneath it.
          floats ? null : { paddingBottom: footOutset },
        ]}
        testID="page-column"
      >
        <GestureDetector gesture={zoom.gesture}>
          <View
            ref={stage}
            collapsable={false}
            onLayout={onStage}
            style={styles.stage}
            testID="page-stage"
          >
            <TabSwipeStage swipe={swipe} restingHeight={room.height} bannerInset={banner.reserve}>
              {session === null ? (
                <View style={styles.pending} pointerEvents="box-none" testID="pending-page">
                  {props.pendingStatus ?? (
                    <PagePreview tab={listed} picture={still} onError={onStillError} />
                  )}
                </View>
              ) : (
                <Animated.View
                  style={[styles.picture, pagePictureStyle(room.width, aspect), placed]}
                >
                  <BrowserStream
                    controller={controller}
                    // The device check takes the app inactive; keeping the stream keeps
                    // its connection, and with it the offer the person chose from.
                    active={props.presence.shown || confirmingLogin !== null}
                    held={props.presence.held || confirmingLogin !== null}
                    tabId={tabId}
                    documentId={liveTab?.documentId}
                    hostClient={hostClient}
                    interactive
                    inputEnabled={interactive && !addressOpen && !failed && pageMenu === null}
                    inputEpoch={`${navigationKey}:${keyboardOpen}:${slideTo}`}
                    label={label}
                    onPageSize={onPageSize}
                    onPicture={pictureReady}
                    onStillError={onStillError}
                    onPresentedGeometry={setDrawnGeometry}
                    onPointerDown={() => {
                      if (sleep.note) sleep.seen();
                      setPageFocused(true);
                      menuInteraction.current++;
                      editing.dismissMenu();
                      proxy.current?.interrupt();
                    }}
                    zoom={zoom.scale}
                    zoomScale={zoom.zoomBucket}
                    onScroll={() => {
                      clearTapReopen();
                      setMayType(false);
                    }}
                    {...(floats ? { onTravel: floating.onTravel } : {})}
                    onTap={() => {
                      setAddressOpen(false);
                      setAddressDraft(null);
                      setPageFocused(true);
                      // A page that reports its fields keeps the keyboard up from one
                      // field to the next and puts it away when nothing has focus.
                      if (!editing.get().negotiated) setTyping(false);
                      tapContextId.current = editing.get().context?.contextId ?? null;
                      if (typing) tapReopenUntil.current = Date.now() + 500;
                      setMayType(true);
                    }}
                    session={session}
                    stalePulse={refusals}
                    still={still}
                  />
                </Animated.View>
              )}
            </TabSwipeStage>
            {offer !== null ? (
              <Animated.View
                entering={appear}
                exiting={exit}
                pointerEvents="box-none"
                style={[
                  styles.fitBand,
                  offer.place === "below"
                    ? {
                        bottom: pageFoot,
                        height: clear.height - picture.height,
                        left: 0,
                        right: 0,
                      }
                    : { bottom: pageFoot, right: 0, top: pageHead, width: picture.left },
                ]}
                testID="page-fit-band"
              >
                <FitToScreenChip onPress={fit} words={offer.words} />
              </Animated.View>
            ) : null}
            {errorPage}
            {addressOpen ? (
              <Pressable
                accessibilityLabel="Keep this page"
                accessibilityRole="button"
                onPress={() => {
                  setAddressDraft(null);
                  setAddressOpen(false);
                }}
                style={styles.dim}
              />
            ) : null}
            {(props.notices === null || props.notices === undefined) &&
            pageProblem === null &&
            !feed.inputError &&
            !passkey &&
            !fillNotice &&
            !saveNotice &&
            !sleep.note ? null : (
              <View pointerEvents="box-none" style={[styles.stageTopStack, { top: pageHead }]}>
                {props.notices === null || props.notices === undefined ? null : (
                  <View pointerEvents="box-none" testID="page-notices">
                    {props.notices}
                  </View>
                )}
                {pageProblem === null &&
                !feed.inputError &&
                !passkey &&
                !fillNotice &&
                !saveNotice &&
                !sleep.note ? null : (
                  <View pointerEvents="box-none" style={styles.top}>
                    {passkey ? (
                      <View style={styles.card}>
                        <AppText role="secondary">{passkeyNotice}</AppText>
                      </View>
                    ) : null}
                    {pageProblem !== null ? (
                      <Notice detail={pageProblem} title="Page unavailable" tone="neutral" />
                    ) : feed.inputError ? (
                      // The page refused a touch or key, and says why; the next one clears it.
                      <Notice
                        detail={presentClientIssue(feed.inputError).title}
                        title="That didn’t reach the page"
                        tone="neutral"
                      />
                    ) : fillNotice !== null ? (
                      <Animated.View entering={appear} exiting={exit}>
                        <Notice
                          detail={fillNotice}
                          title="Your login wasn’t filled"
                          tone="neutral"
                        />
                      </Animated.View>
                    ) : saveNotice !== null ? (
                      <Animated.View entering={appear} exiting={exit}>
                        <Notice
                          detail={saveNotice.detail}
                          title={saveNotice.title}
                          tone="neutral"
                        />
                      </Animated.View>
                    ) : sleep.note !== null ? (
                      <Animated.View entering={appear} exiting={exit}>
                        <Notice
                          action={{ label: browserSleepWords.dismiss, onPress: sleep.seen }}
                          detail={sleep.note.detail}
                          title={sleep.note.title}
                          tone="neutral"
                        />
                      </Animated.View>
                    ) : null}
                  </View>
                )}
              </View>
            )}
            {pageDialog}
            {passwordSave &&
            !passwordSave.result &&
            passwordSave.offer.offer.kind === "save" &&
            !signingIn &&
            !keyboardOpen ? (
              <PasswordSaveBanner
                bottom={space[12] + pageFoot}
                onAnswer={(save) => {
                  void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                  editing.answerPasswordSave(save);
                }}
                save={passwordSave}
              />
            ) : null}
            {signingIn && sessionId !== undefined && signInSite !== null && tab !== undefined ? (
              <View style={[styles.card, styles.bottom, { bottom: space[12] + pageFoot }]}>
                <View style={styles.row}>
                  <View style={styles.grow}>
                    <ChromeSignInAction
                      connected={props.connected}
                      hostClient={hostClient}
                      key={`${sessionId}:${signInSite}`}
                      sessionId={sessionId}
                      tabId={tabId}
                      site={signInSite}
                      url={tab.url}
                    />
                  </View>
                  <Pressable
                    accessibilityLabel="Close"
                    accessibilityRole="button"
                    hitSlop={space[8]}
                    onPress={() => setSigningIn(false)}
                    style={styles.iconButton}
                  >
                    <Symbol name="xmark" size={13} tint={color.muted} weight="semibold" />
                  </Pressable>
                </View>
              </View>
            ) : !keyboardOpen && mayType && ready && editable && !editingState.negotiated ? (
              <Animated.View
                entering={appear}
                exiting={exit}
                style={[styles.keyboard, { bottom: space[12] + pageFoot }]}
              >
                <Pressable
                  accessibilityHint="Types into the page"
                  accessibilityLabel="Keyboard"
                  accessibilityRole="button"
                  onPress={() => {
                    setPageFocused(true);
                    setTyping(true);
                  }}
                  style={({ pressed }) => pressed && styles.pressed}
                >
                  <GlassSurface interactive shape="capsule" style={styles.keyboardFace}>
                    <Symbol name="keyboard" size={19} tint={color.text} />
                  </GlassSurface>
                </Pressable>
              </Animated.View>
            ) : null}
            {banner.row}
          </View>
        </GestureDetector>
        {ready && tab !== undefined && !addressOpen && !dialog && !signingIn ? (
          <PageTyping
            ref={proxy}
            focused={pageFocused}
            softKeyboard={keyboardOpen}
            onBlur={() => {
              clearTapReopen();
              setPageFocused(false);
              setTyping(false);
              setMayType(false);
            }}
            onDone={() => {
              clearTapReopen();
              setTyping(false);
              setMayType(false);
            }}
            context={editingState.context}
            abilities={editingState.abilities}
            legacy={!editingState.negotiated}
            sendOperation={(operation) => editing.send(operation)}
            autofill={editingState.autofill}
            confirmingLogin={confirmingLogin}
            onChooseLogin={chooseLogin}
          />
        ) : null}
        {/* Standing beside a Thread, the bar is at the head and a call's dock in the foot's room. */}
        {floats || keyboardOpen ? null : <PlaceVoiceDock />}
      </View>
      {floatingHead}
      {/* The page's own keyboard bar takes the foot while the person types into the page. */}
      {floats && !keyboardOpen
        ? footEdge(
            <>
              <FloatingPlaceBanner hostClient={hostClient} tabId={tabId} />
              <PlaceVoiceDock />
            </>,
          )
        : null}
      {topSuggestionsOverlay}
      {railNode}
    </View>
  );
}

function useScreenReaderEnabled(): boolean {
  const [enabled, setEnabled] = useState(false);
  useEffect(() => {
    let mounted = true;
    void Promise.resolve(AccessibilityInfo.isScreenReaderEnabled?.())
      .then((value) => {
        if (mounted && typeof value === "boolean") setEnabled(value);
      })
      .catch(() => undefined);
    const subscription = AccessibilityInfo.addEventListener?.("screenReaderChanged", (value) =>
      setEnabled(value),
    );
    return () => {
      mounted = false;
      subscription?.remove?.();
    };
  }, []);
  return enabled;
}

/**
 * Pinching the page in, on this phone alone: the page itself never changes,
 * so the agent and every other screen keep seeing it as it is. Two fingers
 * zoom and move the picture; one finger still scrolls and taps the page,
 * through the picture as it is drawn. Let go near its own size and it
 * settles back; it starts again at its own size whenever the page's shape
 * changes or the keyboard comes up.
 */
function usePageZoom(
  picture: { readonly height: number; readonly left: number; readonly width: number },
  /** Where the picture's top stands in its place now: lower while a floating head rests over it. */
  top: { readonly value: number },
  held: boolean,
): {
  readonly gesture: ReturnType<typeof useSimultaneousGestures>;
  readonly scale: SharedValue<number>;
  readonly x: SharedValue<number>;
  readonly y: SharedValue<number>;
  /** Pinched past its own size, so it may reach into the room around its place. */
  readonly zoomed: boolean;
  readonly zoomBucket: number;
} {
  const { height, left, width } = picture;
  const [zoomed, setZoomed] = useState(false);
  const [zoomBucket, setZoomBucket] = useState(1);
  const scale = useSharedValue(1);
  const x = useSharedValue(0);
  const y = useSharedValue(0);
  // Each gesture keeps its own starting point. A pinch both zooms and follows
  // the fingers, so while one is under way the two-finger pan only keeps
  // its own start current, and carries on from wherever the pinch left off.
  const pinchStart = useSharedValue({ focalX: 0, focalY: 0, scale: 1, x: 0, y: 0 });
  const panStart = useSharedValue({ x: 0, y: 0 });
  const pinching = useSharedValue(false);
  useEffect(() => {
    scale.value = withSpring(1, settle);
    x.value = withSpring(0, settle);
    y.value = withSpring(0, settle);
    setZoomed(false);
    setZoomBucket(1);
  }, [height, held, scale, width, x, y]);
  const pinch = usePinchGesture({
    enabled: !held && width > 0,
    onActivate: (event) => {
      "worklet";
      pinching.value = true;
      scheduleOnRN(setZoomed, true);
      pinchStart.value = {
        focalX: event.focalX - left,
        focalY: event.focalY - top.value,
        scale: scale.value,
        x: x.value,
        y: y.value,
      };
    },
    onUpdate: (event) => {
      "worklet";
      const placed = pinched(
        pinchStart.value,
        // The fingers are measured from the page's place; the picture may be inset in it.
        { focalX: event.focalX - left, focalY: event.focalY - top.value, scale: event.scale },
        { height, width },
      );
      scale.value = placed.scale;
      x.value = placed.x;
      y.value = placed.y;
    },
    onDeactivate: () => {
      "worklet";
      pinching.value = false;
      if (scale.value < 1.05) {
        scale.value = withSpring(1, settle);
        x.value = withSpring(0, settle);
        y.value = withSpring(0, settle);
        scheduleOnRN(setZoomed, false);
        scheduleOnRN(setZoomBucket, 1);
      } else {
        // Ask for enough pixels to cover the settled zoom without sending updates during the pinch.
        scheduleOnRN(setZoomBucket, Math.min(maxZoom, Math.ceil(scale.value)));
      }
    },
  });
  const pan = usePanGesture({
    enabled: !held && width > 0,
    maxPointers: 2,
    minPointers: 2,
    onActivate: () => {
      "worklet";
      panStart.value = { x: x.value, y: y.value };
    },
    onUpdate: (event) => {
      "worklet";
      if (pinching.value) {
        panStart.value = { x: x.value - event.translationX, y: y.value - event.translationY };
        return;
      }
      x.value = clampTo(panStart.value.x + event.translationX, width, scale.value);
      y.value = clampTo(panStart.value.y + event.translationY, height, scale.value);
    },
  });
  const gesture = useSimultaneousGestures(pinch, pan);
  return { gesture, scale, x, y, zoomed, zoomBucket };
}

const settle = { damping: 24, stiffness: 240 } as const;

// Worklets capture their helpers at definition time, before later declarations are initialized.
/** Keeps a zoomed picture covering its own place: no gap opens at either edge. */
function clampTo(offset: number, size: number, scale: number): number {
  "worklet";
  return Math.min(0, Math.max(size - size * Math.max(scale, 1), offset));
}

/**
 * Where a pinch puts the picture: the point of the page that was under the
 * fingers when the pinch began stays under them as they spread and move.
 */
export function pinched(
  start: {
    readonly focalX: number;
    readonly focalY: number;
    readonly scale: number;
    readonly x: number;
    readonly y: number;
  },
  now: { readonly focalX: number; readonly focalY: number; readonly scale: number },
  size: { readonly height: number; readonly width: number },
): { readonly scale: number; readonly x: number; readonly y: number } {
  "worklet";
  const scale = Math.min(maxZoom, Math.max(0.85, start.scale * now.scale));
  const pageX = (start.focalX - start.x) / start.scale;
  const pageY = (start.focalY - start.y) / start.scale;
  return {
    scale,
    x: clampTo(now.focalX - pageX * scale, size.width, scale),
    y: clampTo(now.focalY - pageY * scale, size.height, scale),
  };
}

/**
 * The page at its own shape in its room: as wide as the room and pinned to
 * its top, or, where that would be taller than the room, as tall as the room
 * and centred across it.
 */
export function pictureBox(
  room: { readonly height: number; readonly width: number },
  aspect: number,
): { readonly height: number; readonly left: number; readonly width: number } {
  "worklet";
  if (room.width <= 0 || room.height <= 0 || !(aspect > 0)) return { height: 0, left: 0, width: 0 };
  const byWidth = room.width / aspect;
  if (byWidth <= room.height) return { height: byWidth, left: 0, width: room.width };
  const width = room.height * aspect;
  return { height: room.height, left: (room.width - width) / 2, width };
}

/**
 * Where to offer Fit: in the room a page leaves under it, or, for a page fitted
 * by its height, in the gutter trailing it. Nothing goes over the page, so a
 * gutter with no room for the control offers nothing; Fit stays in More.
 */
export function fitOffer(
  room: { readonly height: number; readonly width: number },
  picture: { readonly height: number; readonly left: number; readonly width: number },
): { readonly place: "below" | "side"; readonly words: boolean } | null {
  if (picture.height <= 0) return null;
  if (room.height - picture.height > room.height * fitBand) return { place: "below", words: true };
  const gutter = picture.left;
  if (gutter * 2 <= room.width * fitBand || gutter < touchTarget + space[8]) return null;
  return { place: "side", words: gutter >= fitWordsWidth };
}

/**
 * How far the page slides up so the caret clears the keyboard: none while it
 * is already in view, otherwise enough to put it a little above the middle of
 * what is left, and never so far that the page's foot leaves its place.
 */
export function slideFor(caret: EditingCaret | null, pageHeight: number, visible: number): number {
  if (caret === null || pageHeight <= 0 || visible <= 0) return 0;
  const margin = space[24];
  const top = caret.y * pageHeight;
  const bottom = (caret.y + caret.height) * pageHeight;
  if (bottom + margin <= visible && top >= margin) return 0;
  const lowest = Math.min(0, visible - pageHeight);
  return Math.max(lowest, Math.min(0, visible * 0.4 - top));
}

function noop(): void {}

/**
 * The page keyboard's own bar, where the page's bar was: the proxy the
 * system keyboard types through, and Done. It uses the same proxy as phone
 * and Mac take-over. While the page offers saved logins for the field, the
 * proxy's capsule draws in to its glyph and the logins take its place; the
 * proxy stays mounted, because it holds the keyboard.
 */
export function PageTyping(props: {
  readonly onDone: () => void;
  readonly focused?: boolean;
  readonly softKeyboard?: boolean;
  readonly onBlur?: () => void;
  readonly context: EditingContext | null;
  readonly sendOperation: (operation: EditingOperation) => boolean;
  readonly abilities?: EditingTargetAbilities;
  readonly legacy?: boolean;
  readonly ref?: Ref<NativeEditingProxyHandle>;
  readonly autofill?: BrowserAutofillState | null;
  readonly confirmingLogin?: string | null;
  readonly onChooseLogin?: (loginId: string) => void;
}): ReactNode {
  const offer = props.autofill?.offer;
  const chooseLogin = props.onChooseLogin;
  const input =
    props.legacy && props.softKeyboard !== false ? (
      <LegacyInput sendOperation={props.sendOperation} onDone={props.onDone} />
    ) : (
      <NativeEditingProxy
        ref={props.ref ?? null}
        context={props.context}
        focused={props.focused ?? true}
        softKeyboard={props.softKeyboard ?? true}
        sendOperation={props.sendOperation}
        onDone={props.onBlur ?? props.onDone}
        {...(props.abilities ? { abilities: props.abilities } : {})}
      />
    );
  // Fabric reparenting resigns the native responder even when the proxy stays mounted.
  return (
    <View
      collapsable={false}
      accessibilityElementsHidden={props.softKeyboard === false}
      importantForAccessibility={props.softKeyboard === false ? "no-hide-descendants" : "auto"}
      pointerEvents={props.softKeyboard === false ? "none" : "auto"}
      style={props.softKeyboard === false ? styles.hardwareInput : undefined}
    >
      <Toolbar edge="bottom" {...(props.softKeyboard === false ? {} : { testID: "page-typing" })}>
        <Animated.View
          layout={move}
          style={offer && chooseLogin ? styles.typingRound : styles.typingField}
        >
          <ToolbarCapsule style={styles.grow}>
            <View style={styles.typingGlyph}>
              <Symbol name="keyboard" size={16} tint={color.muted} />
            </View>
            {input}
          </ToolbarCapsule>
        </Animated.View>
        {offer && chooseLogin ? (
          <LoginChips
            busy={props.confirmingLogin ?? props.autofill?.pending ?? null}
            offer={offer}
            onChoose={chooseLogin}
          />
        ) : null}
        <ToolbarButton label="Done" onPress={props.onDone} selected symbol="checkmark" />
      </Toolbar>
    </View>
  );
}

const styles = StyleSheet.create({
  shield: {
    ...StyleSheet.absoluteFill,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: color.background,
    gap: space[12],
    zIndex: 20,
  },
  hardwareInput: { position: "absolute", width: 1, height: 1, overflow: "hidden" },
  bottom: { bottom: space[12], left: space[12], position: "absolute", right: space[12] },
  card: {
    ...material.float,
    borderRadius: radius.lg,
    gap: space[8],
    padding: space[12] - (1 - StyleSheet.hairlineWidth),
  },
  dim: { ...StyleSheet.absoluteFill, backgroundColor: "rgba(0, 0, 0, 0.5)" },
  fitBand: { alignItems: "center", justifyContent: "center", position: "absolute" },
  grow: { flex: 1, minWidth: 0 },
  iconButton: {
    alignItems: "center",
    height: touchTarget,
    justifyContent: "center",
    width: touchTarget,
  },
  // A round control in the corner, clear of the page's own controls along its edges.
  keyboard: { bottom: space[12], position: "absolute", right: space[12], zIndex: 6 },
  keyboardFace: {
    alignItems: "center",
    height: touchTarget + space[4],
    justifyContent: "center",
    width: touchTarget + space[4],
  },
  column: { flex: 1, minHeight: 0 },
  localNotice: { paddingBottom: space[8], paddingHorizontal: space[12] },
  localTopNotice: { position: "absolute" },
  native: { flex: 1, minHeight: 0 },
  page: { flex: 1, minHeight: 0 },
  // Zoom grows the picture from its top-leading corner, where its offset is measured from.
  pending: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: color.surfaceElevated,
  },
  picture: { transformOrigin: "left top" },
  pressed: { opacity: 0.7 },
  row: { alignItems: "center", flexDirection: "row", gap: space[8] },
  stage: { backgroundColor: color.background, flex: 1, minHeight: 0, overflow: "hidden" },
  stageTopStack: { left: 0, position: "absolute", right: 0, top: 0 },
  suggestionsOverlay: { position: "absolute" },
  top: { gap: space[8], paddingHorizontal: space[12], paddingTop: space[12] },
  typingField: { flex: 1, minWidth: 0 },
  typingRound: { width: touchTarget },
  typingGlyph: { paddingEnd: space[4], paddingStart: space[14] },
});
