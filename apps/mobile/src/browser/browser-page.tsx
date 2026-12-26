import {
  PagePreview,
  SwipeOver,
  TabSwipeStage,
  useSwipeArrival,
  useSwipeTone,
  type NeighbourPlace,
} from "./tab-swipe-stage.js";
import { pagePictureStyle } from "./browser-frame.js";
import { useTabSwipe } from "./tab-swipe.js";
import { useTabZoom } from "../shell/tab-zoom.js";
import { useVoiceAction } from "../voice/use-voice-action.js";
import { readPageCandidate } from "@opensteer/client/composer-shelf";
import { presentClientIssue } from "@opensteer/client/feedback";
import { BrowserErrorPage } from "./browser-error-page.js";
import { HistorySheet, type HistoryDirection } from "./history-sheet.js";
import { closeOnPhone, useTabChrome } from "./local-tabs.js";
import { BrowserPageMenu, type BrowserPageMenuAction } from "./browser-page-menu.js";
import { editingClipboardMaxBytes } from "@opensteer/protocol/editing";
import {
  useTabReturn,
  useBrowserController,
  useHostSelector,
  usePlaceActingTasks,
  useTabPreviewImage,
  useTabStrip,
} from "@opensteer/client/react";
import {
  passkeyNotice,
  passwordSaveResultMessage,
  browserSiteForTab,
  browserTabTitle,
  browserViewState,
  webSearchUrl,
  type BrowserIdentityChoice,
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
  lazy,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type Ref,
} from "react";
import { HeaderHeightContext } from "@react-navigation/elements";
import { StackActions, useIsFocused, useNavigation } from "@react-navigation/native";
import {
  AccessibilityInfo,
  Alert,
  BackHandler,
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
import { bottomBarHeight } from "../shell/bottom-bar.js";
import { color, material, radius, space, touchTarget } from "../theme.js";
import type { ComputerSymbol } from "../screens/settings-model.js";
import type { NativeMenuOption, NativeMenuSection } from "../thread/composer-menu.js";
import { useAppForeground } from "../ui/foreground.js";
import { GlassSurface } from "../ui/glass.js";
import { useHeld, useVeiledGeometry } from "../ui/held.js";
import { appear, duration, exit, move } from "../ui/motion.js";
import {
  TopBandRow,
  useContentInsets,
  usePaneGeometry,
  usePaneInView,
  useTopBand,
} from "../ui/pane.js";
import { physicalInset, physicalMargin } from "../ui/physical-edges.js";
import { AppText, Notice } from "../ui/primitives.js";
import { useConnectionInBar } from "../ui/shell-gate.js";
import { usePageStatusBar, useStatusBarVeil } from "../ui/status-bar-veil.js";
import { Symbol } from "../ui/symbol.js";
import { topBarExtent, topRowRegion } from "../ui/top-band.js";
import { useBrowserHere } from "./browser-here.js";
import { PageProfileMenu } from "./page-profile.js";
import { AddressCapsule } from "./address-bar.js";
import { collapseGeometry, miniPillHeight } from "./bar-collapse.js";
import { BrowserStream, submitBrowserCommand, useBrowserFeedState } from "./browser-stream.js";
import {
  regularWidth,
  pageViewport,
  useDesktopSite,
  type PageViewport,
  useBrowserViewportFollow,
} from "./browser-viewport.js";
import { ChromeSignInAction } from "./chrome-sign-in-action.js";
import { LoginChips } from "./login-chips.js";
import { PasswordSaveBanner } from "./password-save-banner.js";
import { createPageAutofill } from "./page-autofill.js";
import { pageSite, viewedPage, type TabRoute } from "./surface-route.js";
import { leadPlaceStanding, useRankedPlaceAgents } from "./place-agents.js";
import { useNativeBarAway } from "./place-bar.js";
import { ToolbarDock, useChatChoices } from "./place-dock.js";
import { darkTone, PageToneProvider, toneOver } from "./page-tone.js";
import { FitToScreenChip } from "./fit-chip.js";
import { PlaceVoiceDock } from "./place-foot.js";
import { barFloats } from "./floating-bar.js";
import { PageChromeProvider, PageEdge, useFloatingBar, type PageChrome } from "./floating-page.js";
import { headBarGap, pageBarRoom } from "./toolbar-model.js";
import { usePlaceLayout } from "./place-layout.js";
import { PlaceRail } from "./place-rail.js";
import { openerOf } from "./popup-openers.js";
import { useSidebarVisible } from "../sidebar/sidebar-context.js";
import type { PagePresence } from "../ui/page-presence.js";
import { Toolbar, ToolbarButton, ToolbarCapsule, ToolbarGroup, ToolbarMenu } from "./toolbar.js";
import { systemBrowserLabel } from "./system-browser.js";
import { ActionLine, type ActionLineValue } from "../ui/action-line.js";
import { failureWords, useScreenAction } from "../ui/client-feedback.js";
import { useStandsAtFoot } from "../tabs/pins.js";
import { closeTabs, tabActionKey, tabActionSpecs } from "../tabs/tab-actions.js";
import type { SentencePart } from "../ui/sentence-parts.js";
import { PageDialog } from "./page-dialog.js";
import type { PhoneBrowserManager, PhoneTabPresentation } from "../phone-browser/manager.js";
import { pageRunsUnderBars } from "../phone-browser/page-place.js";
import { sameChromePresentation, usePhoneTabSelector } from "../phone-browser/presentation.js";

// Only a local page with a completed download needs the native Share button.
const PhoneBrowserDownload = lazy(async () => ({
  default: (await import("../../modules/phone-browser/index.js")).PhoneBrowserDownload,
}));

const identityPresentation = (
  presentation: PhoneTabPresentation | null,
): PhoneTabPresentation | null => presentation;

/** What a control on a page this phone draws was for, when its own browser refuses it. */
const localCommandWords = { label: "reach this page" } as const;

type PageNotice = ActionLineValue | { title: string; detail: string | readonly SentencePart[] };
const pageNoticeMs = 5000;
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
/** What holding Back or Forward does, for a screen reader. */
const holdHint = "Hold for this tab’s history";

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
 * its place allows, with one bar and nothing else around it: Back, and Forward
 * while there is somewhere to go, through the page's own history and never out
 * of the browser; the page's address between its menu and Reload; then chat and
 * Tabs, where the app's tab dock has them. The same bar stands
 * while a page loads, fails or comes back, on this phone or streamed. It sits
 * under the page, and over it where the page has a regular width; beside
 * iPhone Duo's vertical bar only the address does, and the rest stand in that
 * column. While an agent in the tab waits on the person, its row and its
 * pop-up say so.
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
  readonly deploymentId: string;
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
  readonly tabId: string;
  /** Where this page's search sent it, until it has gone there. */
  readonly goTo: TabRoute["goTo"];
  readonly onWent: () => void;
  /** Opens search: on this page's address, or for a new tab. */
  readonly onSearch: (address: string | null) => void;
  /** A link stays in this browser unless the person explicitly chooses another. */
  readonly onOpenTab: (url: string, identity?: BrowserIdentityChoice) => void;
  /** Another tab of this browser, swiped to from its address. */
  readonly onSwitchTab: (tabId: string) => void;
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
  const local = props.nativeContent !== undefined && props.nativeContent !== null;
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
  const download = localPresentation?.download;
  const hostDialog = session?.dialog?.surfaceId === tabId ? session.dialog : null;
  // While this phone's own browser holds the page its word on a dialog is the only one: one it
  // has answered (or never had) is never brought back by an older word of the Host's.
  const dialog = local && localPresentation !== null ? localPresentation.dialog : hostDialog;
  const [prompt, setPrompt] = useState<{ readonly id: string; readonly text: string } | null>(null);
  const suggested = (dialog !== null && local && localPresentation?.dialogDefault) || "";
  const promptText = prompt !== null && prompt.id === dialog?.id ? prompt.text : suggested;
  // This tab's own row (ignoring progress-only patches), and the exact page a viewer holds.
  const listed = useTabChrome(hostClient, tabId);

  const { controller, surface: viewer } = useBrowserController(hostClient, sessionId, tabId);
  const sizeOwner = viewer?.sizeOwner;
  const tabReturn = useTabReturn(hostClient, tabId, viewer?.reopenedAt);

  // The note a page that came back by reloading says once: until it is dismissed, the page is
  // touched, or the person leaves it.
  const noteShown = props.presence.shown && tabReturn.note !== null;
  const shownNote = useRef<{ readonly key: string; readonly seen: () => void } | null>(null);
  useEffect(() => {
    const key = noteShown ? tabReturn.noteKey : null;
    if (shownNote.current && shownNote.current.key !== key) shownNote.current.seen();
    shownNote.current = key ? { key, seen: tabReturn.seen } : null;
  }, [noteShown, tabReturn.noteKey, tabReturn.seen]);
  const noteWords =
    noteShown && tabReturn.note ? `${tabReturn.note.title}. ${tabReturn.note.detail}` : null;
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
  const [localProblem, setLocalProblem] = useState<string | null>(null);
  const closing = useScreenAction(
    hostClient,
    tabActionKey("close", surfaceId),
    tabActionSpecs.close,
  );
  const [notice, setNotice] = useState<PageNotice | null>(null);
  const noticeId = useRef(0);
  const editingNotice = useCallback((text: string) => {
    setNotice({ key: `editing:${++noticeId.current}`, tone: "muted", text });
  }, []);
  useEffect(() => {
    if (notice === null) return;
    const timer = setTimeout(() => setNotice(null), pageNoticeMs);
    return () => clearTimeout(timer);
  }, [notice]);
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
  // A card grows into the page itself, not the strips of its colour around it.
  const { left, right } = useContentInsets();
  const strips = useRef({ bottom: 0, top: 0 });
  const nativeBar = useContext(HeaderHeightContext) ?? 0;
  const reportStage = useCallback(() => {
    if (!props.presence.shown || !cardZoom?.stage) return;
    stage.current?.measureInWindow?.((x, y, width, height) => {
      // Android lays it out below the system's bar at first, which the page then puts away.
      if (nativeBar > 0 && Math.abs(y - nativeBar) < 1) return;
      const { bottom, top } = strips.current;
      const page = local
        ? { height: height - top - bottom, width: width - left - right, x: x + left, y: y + top }
        : { height, width, x, y };
      if (page.width > 0 && page.height > 0) cardZoom.stage(tabId, page);
    });
  }, [cardZoom, left, local, nativeBar, props.presence.shown, right, tabId]);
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
      editingNotice(message);
      if (!editing.get().negotiated) setTyping(false);
    });
  }, [editing, editingNotice, interactive, local, props.connected]);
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
      setNotice(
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
        onChosen: () => {
          setNotice(null);
          setPageFocused(true);
          setTyping(true);
        },
        onFilled: () => void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success),
        onUnfilled: (detail) => {
          void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
          setNotice({ title: "Your login wasn’t filled", detail });
        },
      }),
    [editing],
  );
  useEffect(() => autofill.stop, [autofill]);
  const chooseLogin = useCallback(
    (loginId: string) => {
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      autofill.choose(loginId);
    },
    [autofill],
  );
  // Keys, text and clipboard need only the admitted control socket, never a current picture.
  const channelReady =
    interactive &&
    props.connected &&
    session?.state === "ready" &&
    browserViewState(feed, null, "control").keyboard;
  // A page on this phone answers its own controls while its browser holds it live: the Host is
  // not asked, and need not be there.
  const localReady =
    local && localManager !== null && localPresentation !== null && localPresentation.mount;
  const ready = props.hosted
    ? interactive && !!hostedTab && props.hosted.state.phase === "live"
    : local
      ? localReady
      : channelReady;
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
      : viewedPage({ ...tab, navigationFailed: navigationFailed === true });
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
  useEffect(() => onTyping(typing || prompting), [onTyping, prompting, typing]);

  // The page's place: its width, whether it is regular, and the room it rests
  // in. The resting room is kept while the keyboard is up, so the page keeps
  // its size and slides instead of shrinking under it.
  const [width, setWidth] = useState(0);
  const frame = useSafeAreaFrame();
  const pageWidth = width > 0 ? width : frame.width;
  const regular = pageWidth >= regularWidth;
  const [room, setRoom] = useState({ height: 0, width: 0 });
  const [visibleHeight, setVisibleHeight] = useState(0);
  const lifted = typing || prompting;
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
  // until the person reads down.
  // Hosted frames size themselves and do not report scroll to the native toolbar.
  const floats = !props.hosted && barFloats({ paired: pair !== null });
  // Where the page rests: its place.
  const rested = useMemo(
    () => ({ height: room.height, width: room.width }),
    [room.height, room.width],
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
      setLocalProblem(failureWords(error, localCommandWords) ?? "That didn’t reach the page."),
    );
    return true;
  };
  const send = (command: BrowserCommand, historyUrl?: string): boolean => {
    if (!ready) return false;
    if (command.type.startsWith("navigation.")) {
      setNotice(null);
      setLocalProblem(null);
      closing.dismiss();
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
  // What a failed page's own buttons asked for, kept until the page can take it: a page still
  // coming back never leaves its button dead.
  const asked = useRef<BrowserCommand | null>(null);
  const askPage = useCallback((command: BrowserCommand) => {
    asked.current = latestSend.current(command) ? null : command;
  }, []);
  const retryPage = useCallback(
    () =>
      askPage(
        retryFailedUrl
          ? { type: "navigation.go", url: retryFailedUrl }
          : { type: "navigation.reload" },
      ),
    [askPage, retryFailedUrl],
  );
  const leaveFailedPage = useCallback(() => askPage({ type: "navigation.back" }), [askPage]);
  const navigateBack = useCallback(() => {
    void latestSend.current({ type: "navigation.back" });
  }, []);
  const navigateForward = useCallback(() => {
    void latestSend.current({ type: "navigation.forward" });
  }, []);
  const stopPage = useCallback(() => {
    void latestSend.current({ type: "navigation.stop" });
  }, []);
  const searchErrorHost = useCallback(
    (host: string) => askPage({ type: "navigation.go", url: webSearchUrl(host) }),
    [askPage],
  );
  const { goTo, onSearch, onWent } = props;
  const editAddress = useCallback(
    () => onSearch(addressUrl === "about:blank" ? "" : addressUrl),
    [addressUrl, onSearch],
  );
  const showBackHistory = useCallback(() => setShowHistory("back"), []);
  const showForwardHistory = useCallback(() => setShowHistory("forward"), []);
  const onPageLayout = useCallback((event: LayoutChangeEvent) => {
    setWidth(event.nativeEvent.layout.width);
  }, []);
  // A page that failed offline loads again once the connection returns, which may precede the
  // page's own readiness. It never loops on a repeated offline error, and an address chosen in
  // search goes instead of it.
  const failedUrl = navigationError?.failedUrl ?? null;
  const link = useRef({ connected: props.connected, failedUrl, network });
  useEffect(() => {
    const previous = link.current;
    link.current = { connected: props.connected, failedUrl, network };
    // What was asked of one failure is never sent to the next.
    if (previous.failedUrl !== failedUrl) asked.current = null;
    if (!failed || goTo !== undefined) {
      asked.current = null;
      return;
    }
    if (
      navigationError?.kind === "offline" &&
      !crashed &&
      ((!previous.connected && props.connected) ||
        (previous.network !== "online" && network === "online"))
    )
      asked.current ??= { type: "navigation.go", url: navigationError.failedUrl };
    if (asked.current && interactive && ready) askPage(asked.current);
  }, [
    askPage,
    crashed,
    failed,
    failedUrl,
    goTo,
    interactive,
    navigationError,
    network,
    props.connected,
    ready,
  ]);
  // An address chosen while the page was still coming back waits for it, and is sent once.
  const sent = useRef<TabRoute["goTo"]>(undefined);
  useEffect(() => {
    if (goTo === undefined || goTo === sent.current || !interactive || !ready) return;
    const { typed, url } = goTo;
    if (!latestSend.current({ type: "navigation.go", url, ...(typed ? { typed } : {}) })) return;
    sent.current = goTo;
    onWent();
  }, [goTo, interactive, onWent, ready]);
  // Closing takes the tab off the list; an agent working in it keeps working.
  const closeTab = () => {
    const localClose = closeOnPhone(hostClient, surfaceId);
    if (localClose) {
      void localClose.catch(() => Alert.alert("Couldn’t finish closing the tab."));
      return;
    }
    void closing.run(() => closeTabs(hostClient, [surfaceId]));
  };
  const openTab = () => onSearch(null);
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
  const closeNotice = closing.line ? (
    <View style={styles.card}>
      <ActionLine line={closing.line} onDismiss={closing.dismiss} />
    </View>
  ) : null;
  const hasNotice =
    navigationProblem || feed.inputError || passkey || notice || closeNotice || tabReturn.note;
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
  // Whichever browser draws the page says where its history goes; until it does, nowhere is offered.
  const directions = hostedTab ?? localPresentation ?? viewer;
  const canGoBack = ready && directions?.canGoBack === true;
  const canGoForward = ready && directions?.canGoForward === true;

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
  const position = useMemo(() => tabIds.indexOf(tabId), [tabId, tabIds]);
  // At the first page of its history, Back leaves a popup for the page that opened it. Closing the
  // popup returns there; one its row says is held, by a name known here or not, is only left.
  const opener = openerOf(hostClient, surfaceId);
  const leavePopup =
    opener === null
      ? null
      : () =>
          hostClient.getSnapshot().tabs.get(surfaceId)?.usedBy.length
            ? onSwitchTab(opener)
            : closeTab();
  const back = canGoBack
    ? navigateBack
    : ready && directions?.canGoBack === false
      ? leavePopup
      : null;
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
    if (!local || !(localPresentation?.mount || failed || hostedTab)) return;
    // The page's view is in its place, and draws in it a few frames later.
    const drawn = setTimeout(() => pictureReady("ready"), localDrawMs);
    return () => clearTimeout(drawn);
  }, [failed, hostedTab, local, localPresentation?.mount, pictureReady]);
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
            editingNotice("Clipboard too large.");
            return;
          }
          if (bytes.length)
            editing.send({
              kind: "paste",
              items: [{ type: "text/plain", bytes }],
              contextId: context,
            });
        })
        .catch(() => editingNotice("Clipboard unavailable."));
    } else if (action === "copy-link" && pageMenu.linkUrl) {
      void clipboard
        .write([{ type: "text/plain", bytes: new TextEncoder().encode(pageMenu.linkUrl) }])
        .then((outcome) => {
          if (outcome !== "written" && outcome !== "empty") editingNotice(`Clipboard ${outcome}.`);
        })
        .catch(() => editingNotice("Clipboard unavailable."));
    } else if (action === "open-link" && pageMenu.linkUrl) {
      props.onOpenTab(pageMenu.linkUrl);
    }
    editing.dismissMenu();
  };

  // The bar is over the page where it is wide, and always while a Thread is beside it.
  const top = regular || pair !== null;
  const { fontScale } = useWindowDimensions();
  const edge = top ? "top" : "bottom";
  const screenReaderEnabled = useScreenReaderEnabled();
  // A streamed page's save offer stands over its foot, at the bar's resting edge.
  const offeringSave =
    !!passwordSave && !passwordSave.result && passwordSave.offer.offer.kind === "save";
  const floating = useFloatingBar(
    edge,
    !floats || dialog !== null || signingIn || failed || typing || offeringSave,
  );
  // A streamed page's ends are known only where it runs: a new document arriving brings its bar
  // back whole, as reaching the top of a page on this phone does.
  const streamedDocument = local ? null : (catalogTab?.documentId ?? null);
  const expandBar = floating.expand;
  useEffect(() => {
    if (streamedDocument !== null) expandBar();
  }, [expandBar, streamedDocument]);
  const focused = useIsFocused();
  // This phone's own page needs no Home.
  useConnectionInBar(local ? hostClient.connection : null);
  // The page's leading edge is its own history's, at its first page too, as Safari's is: the
  // screen's swipe never takes the person out of the browser.
  const stack = useNavigation();
  const browserHere = useBrowserHere(hostClient, props.deploymentId);
  useLayoutEffect(() => {
    if (Platform.OS !== "ios") return;
    stack.setOptions({ gestureEnabled: false });
    return () => stack.setOptions({ gestureEnabled: true });
  }, [stack]);
  const answerDialog = (accept: boolean) => {
    if (dialog === null) return;
    send({
      type: "dialog.respond",
      accept,
      dialogId: dialog.id,
      ...(accept && dialog.type === "prompt" ? { promptText } : {}),
    });
  };
  // Android's Back dismisses the page's dialog, goes where the bar's does, and then out as any
  // screen's does.
  // The sidebar's drawer over the page is what the person sees, and closes first.
  const covered = useSidebarVisible();
  const goBack = dialog === null ? back : () => answerDialog(false);
  const takesBack = Platform.OS === "android" && goBack !== null && interactive && !covered;
  const latestBack = useRef(goBack);
  latestBack.current = goBack;
  useEffect(() => {
    if (!takesBack) return;
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      latestBack.current?.();
      return true;
    });
    return () => subscription.remove();
  }, [takesBack]);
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
    dialog === null &&
    !signingIn &&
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
  // A page of this phone's own says its colour; what covers it, or streams in, is the app's dark.
  const pageColor = localPresentation?.pageColor ?? null;
  const tone = failed || shield ? darkTone : toneOver(pageColor);
  const toneBefore = useSwipeTone(tone);
  usePageStatusBar(tone.scheme);
  const { foot: footOutset, keyboardUp, rail, rest, top: pageTop } = usePlaceLayout(heldInsets.top);
  const here = useRankedPlaceAgents(hostClient, tabId);
  const standing = leadPlaceStanding(here);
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
  const footHeight = useHeld(liveFootHeight, veilHolding);
  const headHeight = useHeld(liveHeadHeight, veilHolding);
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
      : rest + bottomBarHeight / 2;
    const collapsedEdgeOffset = top
      ? band.inBand
        ? wouldVeil
          ? space[12]
          : band.rowTop + (topBarExtent - miniH) / 2
        : band.rowTop + headBarGap.above
      : Math.max(space[4], Math.min(rest, tapFloor(heldInsets.bottom, Platform.OS === "ios")));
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
    rest,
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
  // What stands over the edges of a page of this phone's own.
  const heldBars = useMemo(
    () => ({
      bottom: footHeight,
      left: heldInsets.left,
      right: heldInsets.right,
      // A bar floating at the head covers the page's top (at least the full top band on Duo);
      // with the bar at the foot, the page starts clear of the status bar and scrolls under it.
      // A paired standing head puts the page below it in flow.
      top: top ? (floats ? Math.max(headRegion, band.inBand ? band.under : 0) : 0) : pageTop,
    }),
    [
      band.inBand,
      band.under,
      floats,
      footHeight,
      headRegion,
      heldInsets.left,
      heldInsets.right,
      pageTop,
      top,
    ],
  );
  const chrome = useMemo(
    (): PageChrome | null =>
      local
        ? {
            // The page's view reaches the screen's sides, so its own background stands beside it,
            // under iPhone Duo's rail or a landscape phone's cutout, as Safari's does.
            barInsets: heldBars,
            onPageScroll: floats ? floating.onPageScroll : null,
          }
        : null,
    [floating.onPageScroll, floats, heldBars, local],
  );
  const stripTop = local && !pageRunsUnderBars ? heldBars.top : 0;
  const stripBottom = local && !pageRunsUnderBars ? heldBars.bottom : 0;
  useLayoutEffect(() => {
    strips.current = { bottom: stripBottom, top: stripTop };
    if (stripBottom + stripTop > 0) reportStage();
  }, [reportStage, stripBottom, stripTop]);
  const barWidth =
    width > 0
      ? Math.max(0, width - (top ? band.left + band.right : heldInsets.left + heldInsets.right))
      : null;
  // Beside the rail the bar holds the address alone.
  const barRoom = pageBarRoom(rail === null ? barWidth : null);
  const forwardShown = canGoForward && barRoom.forward;
  const swipe = useTabSwipe(
    interactive && position > 0 ? tabIds[position - 1] : undefined,
    interactive && position >= 0 ? tabIds[position + 1] : undefined,
    pageWidth,
    onSwitchTab,
  );
  const voice = useVoiceAction();
  const chatChoices = useChatChoices(here, "Ask about this page");
  const device = props.device ?? null;
  const reload =
    ready && loading
      ? ({ disabled: false, icon: "xmark", id: "stop", label: "Stop", onPress: stopPage } as const)
      : ({
          disabled: !ready,
          icon: "arrow.clockwise",
          id: "reload",
          label: "Reload",
          onPress: retryPage,
        } as const);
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
      ...(barRoom.reload ? [] : [reload]),
      ...(canGoForward && !forwardShown
        ? [
            {
              icon: "chevron.forward",
              id: "forward",
              label: "Forward",
              onPress: navigateForward,
            } satisfies NativeMenuOption,
          ]
        : []),
      ...(props.hosted?.menu ?? []),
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
    // Beside a Thread the pair's own choices ask, and name who is here.
    pair === null ? chatChoices : [],
    voice ? [{ id: "voice", ...voice }] : [],
    ...(pair?.menu ?? []),

    [
      ...(props.pinChoice ? [props.pinChoice] : []),
      {
        destructive: true,
        disabled: props.hosted
          ? !props.connected
          : !local &&
            (!props.connected ||
              !(listed?.state === "unavailable" || (session?.state === "ready" && tab))),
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
  const pageHistory = (
    <ToolbarGroup accessibilityLabel="Page history" axis={rail ? "vertical" : "horizontal"}>
      <ToolbarButton
        disabled={back === null}
        label="Back"
        onPress={back ?? navigateBack}
        symbol={rtl ? "chevron.right" : "chevron.left"}
        {...(hasBackHistory ? { accessibilityHint: holdHint, onLongPress: showBackHistory } : {})}
      />
      {forwardShown ? (
        <ToolbarButton
          label="Forward"
          onPress={navigateForward}
          symbol={rtl ? "chevron.left" : "chevron.right"}
          {...(hasForwardHistory
            ? { accessibilityHint: holdHint, onLongPress: showForwardHistory }
            : {})}
        />
      ) : null}
    </ToolbarGroup>
  );
  const more = <ToolbarMenu label="More" sections={menu} symbol="ellipsis" title={title} />;
  const addressCapsule = (
    <AddressCapsule
      place={place}
      acting={acting}
      loading={loading}
      localManager={localManager}
      menu={
        listed ? (
          <PageProfileMenu
            here={browserHere}
            onManage={() =>
              stack.dispatch(
                StackActions.push("BrowserProfiles", { deploymentId: props.deploymentId }),
              )
            }
            hostClient={hostClient}
            tab={listed}
            url={
              ready
                ? hostedTab?.committedUrl ||
                  hostedTab?.url ||
                  localPresentation?.url ||
                  committed?.url ||
                  listed.url ||
                  null
                : null
            }
            onOpenTab={props.onOpenTab}
            pageActions={barRoom.more ? [] : menu}
          />
        ) : (
          more
        )
      }
      more={listed && barRoom.more ? more : null}
      progress={viewer?.progress ?? null}
      reload={
        barRoom.reload ? (
          <ToolbarButton
            disabled={reload.disabled}
            label={reload.label}
            onPress={reload.onPress}
            symbol={reload.icon}
          />
        ) : null
      }
      onEdit={editAddress}
      site={site}
      standing={standing}
      swipe={swipe}
    />
  );
  const toolbar = (
    <PageToneProvider from={toneBefore} tone={tone}>
      <Toolbar edge={top ? "top" : "bottom"} testID="page-toolbar">
        {rail ? null : pageHistory}
        {addressCapsule}
        {rail ? null : <ToolbarDock axis="horizontal" here={here} wide={regular} />}
      </Toolbar>
    </PageToneProvider>
  );
  const keyboardOpen = typing && ready && editable && tab !== undefined;
  const railShown = rail !== null && !keyboardUp && !keyboardOpen;
  const railNode =
    rail === null ? null : (
      <PageToneProvider from={toneBefore} tone={tone}>
        <PlaceRail here={here} history={pageHistory} rail={rail} shown={railShown} />
      </PageToneProvider>
    );

  // Where a streamed page stands. It cannot scroll beneath the status bar, nor the band a floating
  // head stands in, so it starts below them (`streamTop`). Under a floating head it rests below
  // the bar and rises into its room as the bar shrinks (`pageHead`); a floating foot covers the
  // page's own foot until then (`pageFoot`). A standing bar covers nothing. The page's size
  // changes with none of them.
  const streamTop = top ? band.under : pageTop;
  // What this place has around a streamed page's stage: its sides, and what it cannot scroll under.
  const streamEdges = {
    bottom: floats ? 0 : footOutset,
    left: heldInsets.left,
    right: heldInsets.right,
    top: top && !floats ? 0 : streamTop,
  };
  // The tabs swiped between are one browser's, so both are this phone's own or both streamed.
  const neighbourPlace = (id: string): NeighbourPlace =>
    local
      ? {
          ground: props.phoneManager?.getTabPresentation(id)?.pageColor ?? color.surfaceElevated,
          inset: pageRunsUnderBars ? { ...heldBars, bottom: 0, top: 0 } : heldBars,
        }
      : { ground: color.background, inset: streamEdges };
  const pageHead = floats && top ? Math.max(0, headRegion - band.under) : 0;
  const pageFoot = floats && !keyboardOpen ? footHeight : 0;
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
  const zoom = usePageZoom(picture, pictureTop, keyboardOpen);
  const edgeBack = useEdgeBack(Platform.OS === "ios" && canGoBack, rtl, navigateBack);
  const stageGesture = useSimultaneousGestures(zoom.gesture, edgeBack);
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
  const expandLabel = standing === "acting" ? `${expandBase}, agent working` : expandBase;
  const pageDialog =
    dialog === null ? null : (
      <PageDialog
        channelReady={localReady || channelReady}
        dialog={dialog}
        onAnswer={answerDialog}
        onPrompt={(text) => setPrompt({ id: dialog.id, text })}
        promptText={promptText}
        sides={local ? sides : undefined}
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
      top={chrome?.barInsets?.top ?? pageHead}
      bottom={chrome?.barInsets?.bottom ?? (floats ? pageFoot : 0)}
      sides={local ? sides : undefined}
      onBack={directions?.canGoBack === false ? null : leaveFailedPage}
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
        bar={toolbar}
        edge="top"
        floating={floating}
        label={expandLabel}
        onExpand={restoreBar}
        onHeight={onHeadHeight}
        testID="page-head-floating"
      />
    ) : null;
  const footEdge = (lead: ReactNode) => (
    <PageEdge
      bar={top ? null : toolbar}
      edge="bottom"
      edgeRef={footView}
      floating={floats && !top ? floating : null}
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
            {toolbar}
          </TopBandRow>
        ) : null}
        <View style={styles.native} testID="local-page">
          <View
            style={styles.native}
            ref={stage}
            collapsable={false}
            onLayout={reportStage}
            testID="local-content"
          >
            <TabSwipeStage
              around={noEdges}
              ground={pageColor ?? color.background}
              place={neighbourPlace}
              swipe={swipe}
            >
              <PageChromeProvider value={chrome}>{props.nativeContent}</PageChromeProvider>
            </TabSwipeStage>
            <SwipeOver swipe={swipe}>
              {errorPage}
              {pageDialog}
            </SwipeOver>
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
          {floatingHead}
          {footEdge(
            <>
              {closeNotice}
              {localProblem !== null ? (
                <Animated.View entering={appear} exiting={exit} style={styles.localNotice}>
                  <Notice
                    action={{ label: "OK", onPress: () => setLocalProblem(null) }}
                    detail={localProblem}
                    title="That didn’t reach the page"
                    tone="neutral"
                  />
                </Animated.View>
              ) : null}
              {download && localManager ? (
                <View style={styles.localNotice}>
                  <View style={[styles.card, styles.row]}>
                    <AppText role="secondary" style={styles.grow} numberOfLines={2}>
                      {download.state === "complete" ? "Downloaded" : "Couldn’t download"}{" "}
                      {download.name}
                    </AppText>
                    {download.state === "complete" ? (
                      <Suspense fallback={null}>
                        <PhoneBrowserDownload
                          downloadId={download.downloadId}
                          style={styles.iconButton}
                        />
                      </Suspense>
                    ) : null}
                    <Pressable
                      accessibilityLabel="Dismiss download"
                      accessibilityRole="button"
                      onPress={() => localManager.dismissDownload(tabId, download.downloadId)}
                      style={styles.iconButton}
                    >
                      <Symbol name="xmark" size={13} tint={color.muted} weight="semibold" />
                    </Pressable>
                  </View>
                </View>
              ) : null}
              <PlaceVoiceDock />
            </>,
          )}
        </View>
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
          {toolbar}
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
        <GestureDetector gesture={stageGesture}>
          <View
            ref={stage}
            collapsable={false}
            onLayout={onStage}
            style={styles.stage}
            testID="page-stage"
          >
            <TabSwipeStage
              around={streamEdges}
              ground={color.background}
              place={neighbourPlace}
              restingHeight={room.height}
              swipe={swipe}
            >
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
                    active={props.presence.shown}
                    held={props.presence.held}
                    tabId={tabId}
                    documentId={liveTab?.documentId}
                    hostClient={hostClient}
                    interactive
                    inputEnabled={interactive && !failed && pageMenu === null}
                    inputEpoch={`${navigationKey}:${keyboardOpen}:${slideTo}`}
                    label={label}
                    onPageSize={onPageSize}
                    onPicture={pictureReady}
                    onStillError={onStillError}
                    onPresentedGeometry={setDrawnGeometry}
                    onPointerDown={() => {
                      if (tabReturn.note) tabReturn.seen();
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
            <SwipeOver swipe={swipe}>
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
              {(props.notices === null || props.notices === undefined) && !hasNotice ? null : (
                <View pointerEvents="box-none" style={[styles.stageTopStack, { top: pageHead }]}>
                  {props.notices === null || props.notices === undefined ? null : (
                    <View pointerEvents="box-none" testID="page-notices">
                      {props.notices}
                    </View>
                  )}
                  {!hasNotice ? null : (
                    <View pointerEvents="box-none" style={styles.top}>
                      {passkey ? (
                        <View style={styles.card}>
                          <AppText role="secondary">{passkeyNotice}</AppText>
                        </View>
                      ) : null}
                      {closeNotice}
                      {notice &&
                        ("text" in notice ? (
                          <View style={styles.card}>
                            <ActionLine line={notice} onDismiss={() => setNotice(null)} />
                          </View>
                        ) : (
                          <Animated.View entering={appear} exiting={exit}>
                            <Notice detail={notice.detail} title={notice.title} tone="neutral" />
                          </Animated.View>
                        ))}
                      {navigationProblem !== null ? (
                        <Notice
                          detail={navigationProblem}
                          title="Page unavailable"
                          tone="neutral"
                        />
                      ) : feed.inputError ? (
                        // The page refused a touch or key, and says why; the next one clears it.
                        <Notice
                          detail={presentClientIssue(feed.inputError).title}
                          title="That didn’t reach the page"
                          tone="neutral"
                        />
                      ) : tabReturn.note !== null ? (
                        <Animated.View entering={appear} exiting={exit}>
                          <Notice
                            action={{ label: "Close", onPress: tabReturn.seen }}
                            detail={tabReturn.note.detail}
                            title={tabReturn.note.title}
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
            </SwipeOver>
          </View>
        </GestureDetector>
        {ready && tab !== undefined && !dialog && !signingIn ? (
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
            onChooseLogin={chooseLogin}
          />
        ) : null}
        {/* Standing beside a Thread, the bar is at the head and a call's dock in the foot's room. */}
        {floats || keyboardOpen ? null : <PlaceVoiceDock />}
      </View>
      {floatingHead}
      {/* The page's own keyboard bar takes the foot while the person types into the page. */}
      {floats && !keyboardOpen ? footEdge(<PlaceVoiceDock />) : null}
      {railNode}
    </View>
  );
}

/** How long a page's view takes to draw once it is put in its place. */
const localDrawMs = 150;

const noEdges = { bottom: 0, left: 0, right: 0, top: 0 } as const;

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

/**
 * A swipe in from the leading edge of a page streamed from elsewhere goes back through its history,
 * as this phone's own browser does over a page it draws.
 */
function useEdgeBack(enabled: boolean, rtl: boolean, onBack: () => void) {
  return usePanGesture({
    activeOffsetX: rtl ? -edgeWidth : edgeWidth,
    enabled,
    failOffsetY: [-edgeWidth, edgeWidth],
    hitSlop: rtl ? { right: 0, width: edgeWidth } : { left: 0, width: edgeWidth },
    maxPointers: 1,
    onDeactivate: (event) => {
      "worklet";
      const travel = rtl ? -event.translationX : event.translationX;
      if (!event.canceled && travel > 3 * edgeWidth) scheduleOnRN(onBack);
    },
  });
}

/** How near the edge the system's own back swipe starts. */
const edgeWidth = 20;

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
          <LoginChips busy={props.autofill?.pending ?? null} offer={offer} onChoose={chooseLogin} />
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
  stage: { flex: 1, minHeight: 0, overflow: "hidden" },
  stageTopStack: { left: 0, position: "absolute", right: 0, top: 0 },
  top: { gap: space[8], paddingHorizontal: space[12], paddingTop: space[12] },
  typingField: { flex: 1, minWidth: 0 },
  typingRound: { width: touchTarget },
  typingGlyph: { paddingEnd: space[4], paddingStart: space[14] },
});
