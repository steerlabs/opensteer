import { presentClientIssue } from "@opensteer/client/feedback";
import { preconnectPage } from "../../media/media-viewer-registry.js";
import type { ViewerSurfaceSnapshot } from "../../media/media-viewer-client.js";
import {
  viewerPictureStatus,
  browserPictureUnplayable,
  useMediaPictureSource,
} from "./browser-picture.js";
import {
  browserCloseUnconfirmed,
  browserSiteForTab,
  browserRestartFailure,
  browserSiteLabel,
  browserSleepWords,
  browserNotReady,
  browserStartFailure,
  browserViewState,
  browserWakeLine,
  dismissBrowserSession,
  tabWakingWords,
  restartPooledBrowser,
  type BrowserCommand,
  type BrowserFrameView,
  type BrowserSessionSummary,
  type BrowserTabSummary,
  type HostClient,
  type HostSnapshot,
  type PlaceItem,
} from "@opensteer/client/host";
import {
  forgetTabStill,
  useTabStill,
  useBrowserPresentationWait,
  useBrowserSleep,
  useBrowserViewerSurface,
  useHostSelector,
  useTab,
} from "@opensteer/client/react";
import {
  classifyNavigationError,
  deriveBrowserSecurityState,
  type BrowserSurfaceId,
  TabTargetSchema,
} from "@opensteer/core";
import { BrowserErrorPage } from "./browser-error-page.js";
import { beginLocalPage, finishLocalOpening } from "../workspace/navigation.js";
import type { DesktopBrowserPresentationTarget } from "@opensteer/protocol/desktop";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { useNavigate } from "react-router";
import type { ChromeConnectEnvironment } from "../chrome/chrome-environment.js";
import { Dialog } from "../dialog.js";
import { Icon } from "../icon.js";
import { LastPictureChip } from "../last-picture-chip.js";
import { SurfaceMenu, type SurfaceMenuItem } from "../surface-menu.js";
import { useToast } from "../toast.js";
import { AgentCursors } from "../workspace/agent-cursors.js";
import type { BrowserPresentation } from "../workspace/identity.js";
import { PlaceMark } from "../workspace/place-mark.js";
import { ViewerPoint } from "../point/viewer-point.js";
import { ProfileChip } from "../workspace/profile-chip.js";
import { useTabCloser, useTabCloseGuard, useTabKeyCloser } from "../workspace/tab-closer.js";
import { useOptionalWorkspace } from "../workspace/workspace-context.js";
import { BrowserToolbar } from "./browser-chrome.js";
import { useBrowserCommandKeys } from "./browser-command-keys.js";
import { BrowserDownloads } from "./browser-downloads.js";
import { BrowserExtensions } from "./browser-extensions.js";
import { BrowserPageDialog } from "./browser-page-dialog.js";
import { BrowserPasskeyBar } from "./browser-passkey-bar.js";
import {
  BrowserSignInPopover,
  browserSignInLabel,
  signedInMessage,
  type BrowserSignInClient,
} from "./browser-sign-in.js";
import {
  BrowserViewport,
  NativeBrowserViewport,
  browserTargetViewport,
  sameBrowserFrameGeometry,
  type BrowserKeyboardHandle,
} from "./browser-viewport.js";
import { NativeAgentCursors } from "./native-agent-cursors.js";
import { useNativeAutofill } from "./native-autofill.js";
import { PasswordSaveBubble } from "./password-save-bubble.js";
import {
  nativeBrowserGeometry,
  useBrowserPresentationMode,
  useNativeBrowserPresentation,
} from "./native-browser-presentation.js";

/** The catalog still is keyed by the selected tab and cannot subscribe or accept input. */
export function BrowserOpeningStill({
  hostClient,
  tabId,
}: {
  hostClient: HostClient;
  tabId: BrowserSurfaceId;
}) {
  const tab = useTab(hostClient, tabId);
  const still = useTabStill(
    hostClient,
    tab?.kind === "page" ? tabId : null,
    tab ? `${tab.updatedAt}|${tab.state}` : "",
  );
  return still ? (
    <img alt="" className="browser-opening-still" draggable={false} src={still.uri} />
  ) : null;
}

/** What signing a page in with Chrome needs from the Deployment on screen. */
export interface BrowserChromeSignIn {
  readonly client: BrowserSignInClient;
  readonly environment: ChromeConnectEnvironment;
  readonly online: boolean;
}

interface BrowserReads {
  readonly session: BrowserSessionSummary | null;
  readonly profiles: HostSnapshot["browserProfiles"];
}

function sameReads(left: BrowserReads, right: BrowserReads): boolean {
  return left.session === right.session && left.profiles === right.profiles;
}

/**
 * One exact browser tab in the middle: the desktop presents its local page;
 * other viewers draw its stream. Navigation and dialog answers name this tab,
 * without activating it for another viewer. Its marks say who is in the page.
 */
export function PlaceBrowserView({
  activationError,
  localSessionId,
  connected,
  lastingReason,
  onRetry,
  chromeSignIn,
  compact,
  marks,
  hostClient,
  leading,
  onLeavePage,
  onReportError,
  place,
  presentation,
  sessionId,
  tabId,
  trailing,
  visible,
}: {
  readonly activationError: string | null;
  readonly localSessionId?: string | undefined;
  readonly connected: boolean;
  readonly lastingReason: string | null;
  readonly onRetry: () => void;
  readonly chromeSignIn: BrowserChromeSignIn | null;
  /** A phone: navigation moves into the page's menu. */
  readonly compact: boolean;
  /** The tasks in this page, as buttons. */
  readonly marks: ReactNode;
  readonly hostClient: HostClient;
  /** First in the row: the drawer's button on narrow screens. */
  readonly leading: ReactNode;
  /** F6 in the page: where the keyboard goes next. */
  readonly onLeavePage: () => void;
  readonly onReportError: (error: unknown) => void;
  /** What the catalog last said about this tab, so the chrome outlives it. */
  readonly place: PlaceItem | null;
  /** Who the page browses as, in words: its profile and computer. */
  readonly presentation: BrowserPresentation | null;
  readonly sessionId: string;
  readonly tabId: BrowserSurfaceId;
  /** Last in the row: the conversation's button while it is put away. */
  readonly trailing: ReactNode;
  readonly visible: boolean;
}) {
  const select = useCallback(
    (snapshot: HostSnapshot): BrowserReads => ({
      profiles: snapshot.browserProfiles,
      session: snapshot.browserSessions.find((session) => session.id === sessionId) ?? null,
    }),
    [sessionId],
  );
  const reads = useHostSelector(hostClient, select, sameReads);
  const { session } = reads;
  // This tab's own row and the exact page a viewer holds: nothing else.
  const listed = useTab(hostClient, tabId);
  const profileId = session?.profileId ?? listed?.profile?.profileId;
  const whole = useHostSelector(hostClient, (snapshot) => snapshot.tabs.complete);
  const viewed = useBrowserViewerSurface(hostClient, sessionId, tabId);
  const toast = useToast();
  const navigate = useNavigate();
  const workspace = useOptionalWorkspace();
  const [signInOpen, setSignInOpen] = useState(false);
  const [menuButton, setMenuButton] = useState<HTMLButtonElement | null>(null);
  const closeTab = useTabCloser();
  const closeTabByKey = useTabKeyCloser();
  const [keyboardOffered, setKeyboardOffered] = useState(false);
  const [fitAvailable, setFitAvailable] = useState(false);
  const stageRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<HTMLDivElement>(null);
  const keyboardRef = useRef<BrowserKeyboardHandle | null>(null);
  // The catalog row as the page chrome reads it: the viewer's surface adds what the page shows now.
  const row = useMemo(
    () =>
      listed
        ? {
            id: listed.tabId,
            state: listed.state === "open" ? ("live" as const) : ("suspended" as const),
            title: listed.title,
            site: listed.url ?? "",
            documentId: viewed?.documentId ?? null,
            loading: viewed?.loading ?? false,
            navigationFailed: viewed?.navigationFailed ?? false,
            // Until the page is shown, both directions stay offered.
            canGoBack: viewed?.canGoBack ?? true,
            canGoForward: viewed?.canGoForward ?? true,
          }
        : undefined,
    [listed, viewed],
  );
  // Asleep or not yet started: selecting it wakes it, and nothing is retained meanwhile.
  const localCandidate =
    !!listed && listed.computer.computerId === workspace?.localMachine?.machineId;
  const offlineHere = localCandidate && listed?.unavailableCode === "computer-offline";
  const dormant = !listed || (listed.state !== "open" && !offlineHere);
  const sessionReady = !dormant && session?.state === "ready";
  const nativeSessionId = localSessionId ?? sessionId;
  const detected = useBrowserPresentationMode(
    hostClient,
    sessionId,
    !localSessionId && (sessionReady || (localCandidate && !dormant)),
  );
  const mode = localSessionId ? { mode: "native" as const, error: null } : detected;
  const native = mode.mode === "native";
  const [report, setReport] = useState<{ target: string; snapshot: ViewerSurfaceSnapshot } | null>(
    null,
  );
  // Retry subscribes to the picture again.
  const [pictureKey, setPictureKey] = useState(0);
  const [paintedTab, setPaintedTab] = useState<string | null>(null);
  const [picture, setPicture] = useState<BrowserFrameView | null>(null);
  const [fitPreview, setFitPreview] = useState(false);
  const [finding, setFinding] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [dismissedError, setDismissedError] = useState<string | null>(null);
  const retained = useRef<{
    key: string;
    sessionId: string;
    surfaceId: string;
    release: () => void;
  } | null>(null);
  const retired = useRef<(() => void)[]>([]);
  const [retentionFailure, setRetentionFailure] = useState<{
    hostClient: HostClient;
    key: string;
    message: string;
  } | null>(null);
  const viewerKey = JSON.stringify([sessionId, tabId, native]);
  const retentionError =
    retentionFailure?.hostClient === hostClient && retentionFailure.key === viewerKey
      ? retentionFailure.message
      : null;

  const tabListed = listed !== undefined;
  // Held while the page is hidden as well: the client pauses its picture then and
  // keeps the last one, so showing the page again shows the tab at once.
  const watchable = sessionReady && tabListed;
  const {
    error: presentationError,
    presented: presentationPresented,
    retry: retryPresentation,
  } = useBrowserPresentationWait(hostClient, sessionId, tabId, visible && watchable && !native);
  useLayoutEffect(() => {
    if (!watchable || mode.error) {
      retained.current?.release();
      retained.current = null;
      for (const release of retired.current.splice(0)) release();
      return;
    }
    if (mode.mode === "pending") return;
    const key = viewerKey;
    if (retained.current?.key === key) return;
    try {
      const previous = retained.current;
      // Same-session switch: release first so BrowserWatchStore hands off the already-admitted
      // Control WebSocket synchronously with zero reconnect.
      if (previous && previous.sessionId === sessionId) {
        retained.current = null;
        previous.release();
      }
      const release = hostClient.retainBrowserViewer(sessionId, tabId, { selected: true });
      if (previous && previous.sessionId !== sessionId) {
        const status = hostClient.browserViewerState(previous.sessionId, previous.surfaceId);
        if (status.admitted || status.status === "live") retired.current.push(previous.release);
        else previous.release();
      }
      retained.current = { key, release, sessionId, surfaceId: tabId };
      setRetentionFailure(null);
    } catch (error) {
      retained.current?.release();
      retained.current = null;
      for (const release of retired.current.splice(0)) release();
      setRetentionFailure({
        hostClient,
        key,
        message: "This tab can’t be shown.",
      });
      onReportError(error);
    }
  }, [
    hostClient,
    mode.error,
    mode.mode,
    native,
    onReportError,
    sessionId,
    tabId,
    watchable,
    viewerKey,
  ]);
  useLayoutEffect(
    () => () => {
      retained.current?.release();
      retained.current = null;
      for (const release of retired.current.splice(0)) release();
    },
    [],
  );
  const subscribeViewer = useCallback(
    (listener: () => void) =>
      hostClient.subscribeBrowserViewer?.(sessionId, tabId, listener) ??
      hostClient.browserFrames.subscribe(sessionId, listener, tabId),
    [hostClient, sessionId, tabId],
  );
  const readViewer = useCallback(
    () => hostClient.browserViewerState(sessionId, tabId),
    [hostClient, sessionId, tabId],
  );
  const viewer = useSyncExternalStore(subscribeViewer, readViewer, readViewer);
  const readAuthority = () => hostClient.browserFrames.invalidationKey?.(sessionId, tabId);
  const authority = useSyncExternalStore(subscribeViewer, readAuthority, readAuthority);
  const pictureTarget = JSON.stringify([sessionId, tabId, authority, pictureKey]);
  const mediaState = report?.target === pictureTarget ? report.snapshot : null;
  const setMediaState = useCallback(
    (snapshot: ViewerSurfaceSnapshot | null) => {
      if (snapshot?.phase === "protected") forgetTabStill(hostClient, tabId);
      setReport(snapshot ? { target: pictureTarget, snapshot } : null);
    },
    [hostClient, pictureTarget, tabId],
  );
  // One state for the person from the control socket and the picture together, and the input
  // it lets through: keys whenever the socket is admitted, a pointer only on a fresh picture.
  const view = browserViewState(viewer, viewerPictureStatus(mediaState), "control");
  // A Cloud Computer's browser sleeps and wakes; every other browser is `not-pooled` and shows
  // nothing of it.
  const sleep = useBrowserSleep(hostClient, tabId, viewed?.reopenedAt);
  const pooled = sleep.browser.kind !== "not-pooled";
  const [restartAsked, setRestartAsked] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const restartBrowser = () => {
    if (sleep.browser.kind === "not-pooled") return;
    setRestarting(true);
    void restartPooledBrowser(hostClient, sleep.browser.computerId)
      .catch((error: unknown) => toast.error(browserRestartFailure(error)))
      .finally(() => setRestarting(false));
  };
  const subscribePasskeys = useCallback(
    (listener: () => void) =>
      hostClient.browserPasskeys?.subscribe(sessionId, tabId, listener) ?? (() => {}),
    [hostClient, sessionId, tabId],
  );
  const readPasskeys = useCallback(
    () => hostClient.browserPasskeys?.get(sessionId, tabId) ?? null,
    [hostClient, sessionId, tabId],
  );
  const passkey = useSyncExternalStore(subscribePasskeys, readPasskeys, readPasskeys);

  const local =
    native &&
    tabListed &&
    !dormant &&
    (!!localSessionId || (session?.state !== "closed" && session?.state !== "failed"));
  const handoff = local
    ? "admitted"
    : !watchable || mode.error || viewer.error || retentionError || presentationError
      ? "terminal"
      : viewer.admitted || viewer.status === "live"
        ? "admitted"
        : "pending";
  useLayoutEffect(() => {
    if (handoff !== "pending") for (const release of retired.current.splice(0)) release();
  }, [sessionId, tabId, handoff]);
  const nativePresentation = useNativeBrowserPresentation({
    active: local || (mode.mode === "pending" && watchable && !mode.error && !presentationError),
    handoff,
    sessionId: nativeSessionId,
    surfaceId: tabId,
    stageRef,
    onUnavailable: (surfaceId) => hostClient.invalidatePageBinding?.(surfaceId, sessionId) ?? false,
  });
  useEffect(() => {
    if (
      nativePresentation.placement?.sessionId === nativeSessionId &&
      nativePresentation.placement.surfaceId === tabId &&
      !nativePresentation.placement.parked
    )
      presentationPresented();
  }, [nativePresentation.placement, presentationPresented, nativeSessionId, tabId]);
  const nativeTarget = nativePresentation.target;
  const placement = nativePresentation.placement;
  const localNavigation = nativePresentation.navigation;
  const localReady =
    local &&
    (!!localNavigation ||
      (placement?.sessionId === nativeSessionId && placement.surfaceId === tabId));
  const geometry = nativeBrowserGeometry(placement);
  const parked = native && placement?.parked === true;
  const showNative = native && !parked;
  const streamed = mode.mode === "streamed" || parked;
  const pictureSource = useMediaPictureSource(hostClient, streamed);
  const fullscreen = showNative && nativePresentation.fullscreen;
  const nativePlacement = showNative ? placement : null;
  useLayoutEffect(() => {
    if (streamed) return;
    setReport(null);
    setPaintedTab(null);
    setPicture(null);
    setFitAvailable(false);
  }, [streamed]);
  const nativeExtensionsTarget = useMemo<DesktopBrowserPresentationTarget | null>(
    () =>
      nativePlacement
        ? {
            presentationId: nativePlacement.presentationId,
            revision: nativePlacement.revision,
          }
        : null,
    [nativePlacement?.presentationId, nativePlacement?.revision],
  );
  const nativeEditing = useMemo(
    () =>
      nativePlacement
        ? (hostClient.browserFrames.editing?.target(
            nativePlacement.sessionId,
            nativePlacement.surfaceId,
          ) ?? null)
        : null,
    [hostClient, nativePlacement?.sessionId, nativePlacement?.surfaceId],
  );
  const autofillShown = useNativeAutofill(
    nativeEditing,
    nativePlacement,
    nativePresentation.placementStore,
  );
  // Native or streamed, a tab's save offer arrives on this viewer's editing target.
  const savingTarget = useMemo(
    () => hostClient.browserFrames.editing?.target(sessionId, tabId) ?? null,
    [hostClient, sessionId, tabId],
  );
  const focusPage = useCallback(
    () => (showNative ? nativePresentation.focusPage() : keyboardRef.current?.focus()),
    [nativePresentation.focusPage, showNative],
  );
  const viewerLive = sessionReady && tabListed && viewer.status === "live";
  const live = viewerLive || localReady;
  const closeFind = () => {
    setFinding(false);
    setFindQuery("");
    if (nativePresentation.bridge && nativeTarget.current)
      void nativePresentation.bridge
        .stopFind(nativeTarget.current)
        .then(nativePresentation.focusPage)
        .catch(onReportError);
  };
  const find = (query: string, forward: boolean, findNext: boolean) => {
    const target = nativeTarget.current;
    if (!showNative || !target || !nativePresentation.bridge) return;
    if (!query) {
      void nativePresentation.bridge.stopFind(target).catch(onReportError);
      return;
    }
    void nativePresentation.bridge
      .find({ ...target, query, forward, findNext })
      .catch(onReportError);
  };
  useEffect(() => {
    if (!parked || !finding) return;
    setFinding(false);
    setFindQuery("");
    if (nativePresentation.bridge && nativeTarget.current)
      void nativePresentation.bridge.stopFind(nativeTarget.current).catch(onReportError);
  }, [finding, nativePresentation.bridge, nativeTarget, onReportError, parked]);
  useEffect(() => {
    setFinding(false);
    setFindQuery("");
    setSignInOpen(false);
    setKeyboardOffered(false);
    setFitPreview(false);
    setDismissedError(null);
    setPicture(null);
  }, [sessionId, tabId]);

  useEffect(() => {
    if (!visible) {
      setSignInOpen(false);
    }
  }, [visible]);
  // Shift+F6 brings the keyboard back to the page it left.
  const pageReady = visible && live;
  // A page opened from the start page takes the keyboard its field gave up,
  // as a browser hands it to the page, once its first picture can take keys;
  // never from somewhere the keyboard is in use.
  const takeKeyboard = useRef(false);
  useEffect(() => {
    takeKeyboard.current =
      document.activeElement === null || document.activeElement === document.body;
  }, [sessionId, tabId]);
  useEffect(() => {
    if (!nativePlacement || !takeKeyboard.current) return;
    takeKeyboard.current = false;
    const active = document.activeElement;
    if (active === null || active === document.body) nativePresentation.focusPage();
  }, [nativePlacement, nativePresentation.focusPage]);
  useEffect(() => {
    if (!pageReady) return;
    const handleKey = (event: KeyboardEvent) => {
      if (event.key !== "F6" || !event.shiftKey || event.defaultPrevented) return;
      event.preventDefault();
      if (showNative) nativePresentation.focusPage();
      else keyboardRef.current?.focus();
    };
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, [pageReady, showNative, nativePresentation.focusPage]);
  useEffect(() => {
    if (!keyboardOffered) return;
    const timer = window.setTimeout(() => setKeyboardOffered(false), 8_000);
    return () => window.clearTimeout(timer);
  }, [keyboardOffered]);

  const [inputEpoch, setInputEpoch] = useState(0);
  const send = useCallback(
    (command: BrowserCommand) => {
      if (command.type.startsWith("navigation.")) setInputEpoch((value) => value + 1);
      try {
        if (
          localReady &&
          (localSessionId || !viewerLive || !connected) &&
          "surfaceId" in command &&
          command.surfaceId === tabId
        ) {
          const dispatch = nativePresentation.command;
          switch (command.type) {
            case "navigation.go":
              void dispatch({ type: command.type, url: command.url }).catch(onReportError);
              return true;
            case "navigation.reload":
              void dispatch({ type: command.type, ignoreCache: command.ignoreCache }).catch(
                onReportError,
              );
              return true;
            case "navigation.goToHistory":
              void dispatch({ type: command.type, index: command.index }).catch(onReportError);
              return true;
            case "navigation.stop":
            case "navigation.back":
            case "navigation.forward":
              void dispatch({ type: command.type }).catch(onReportError);
              return true;
          }
        }
        hostClient.sendBrowserCommand(sessionId, command);
        return true;
      } catch (error) {
        onReportError(error);
        return false;
      }
    },
    [
      connected,
      hostClient,
      localReady,
      localSessionId,
      nativePresentation.command,
      onReportError,
      sessionId,
      tabId,
      viewerLive,
    ],
  );
  useEffect(() => {
    if (localSessionId ? !localReady : !live) return;
    const queued = finishLocalOpening(hostClient, tabId);
    if (queued) send({ type: "navigation.go", url: queued, surfaceId: tabId, typed: true });
  }, [hostClient, live, localReady, localSessionId, send, tabId]);
  const acceptFrame = useCallback(
    (frame: BrowserFrameView) => {
      setPicture((previous) => (sameBrowserFrameGeometry(previous, frame) ? previous : frame));
      if (!presentationPresented()) return;
      setPaintedTab(pictureTarget);
      if (!takeKeyboard.current) return;
      takeKeyboard.current = false;
      // After the presented picture has rendered, when the page can take keys.
      requestAnimationFrame(() => {
        const active = document.activeElement;
        if (active === null || active === document.body) keyboardRef.current?.focus();
      });
    },
    [pictureTarget, presentationPresented],
  );

  const catalogTab = dormant || !tabListed ? undefined : row;
  // A page waking keeps its row's title and site until it commits: never a blank address.
  const committed =
    viewed && !(row?.site && (viewed.url === "" || viewed.url === "about:blank"))
      ? viewed
      : undefined;
  const tab = useMemo<BrowserTabSummary | undefined>(
    () =>
      catalogTab && committed
        ? {
            active: false,
            documentId: catalogTab.documentId ?? undefined,
            favicon: committed.favicon ?? undefined,
            id: catalogTab.id,
            loading: committed.loading,
            navigationFailed: committed.navigationFailed,
            sizedByAgent: committed.sizedByAgent,
            title: committed.title,
            url: committed.url,
          }
        : undefined,
    [catalogTab, committed],
  );
  const navigation = localNavigation ?? (viewed ? { ...listed, ...viewed } : listed);
  const failed = navigation?.navigationError;
  const crashed =
    failed?.kind === "crashed" ||
    (!localNavigation && (viewed?.residency ?? listed?.residency) === "crashed");
  const crashedUrl = listed?.url ?? "";
  const crashedError = useMemo(
    () =>
      crashed && !failed
        ? classifyNavigationError({
            code: "RENDERER_CRASHED",
            failedUrl: crashedUrl,
            platform: "chromium",
          })
        : null,
    [crashed, crashedUrl, failed],
  );
  const navigationError = failed ?? crashedError;
  const navigationFailed =
    !!navigationError ||
    (!localNavigation && !!(tab?.navigationFailed || catalogTab?.navigationFailed));
  const committedUrl =
    (localNavigation?.url && localNavigation.url !== "about:blank" ? localNavigation.url : null) ??
    tab?.url ??
    catalogTab?.site ??
    "";
  const url =
    navigation?.pendingUrl ||
    navigationError?.failedUrl ||
    (committedUrl.startsWith("chrome-error:") || committedUrl === "about:blank"
      ? listed?.url && listed.url !== "about:blank" && !listed.url.startsWith("chrome-error:")
        ? listed.url
        : ""
      : committedUrl);
  const canGoBack = localNavigation?.canGoBack ?? catalogTab?.canGoBack;
  const canGoForward = localNavigation?.canGoForward ?? catalogTab?.canGoForward;
  const history = navigation?.history ?? undefined;
  const security = deriveBrowserSecurityState(
    navigation?.pendingUrl || committedUrl,
    navigationError,
  );
  const tabForChrome = useMemo<BrowserTabSummary | undefined>(
    () =>
      tab ??
      (catalogTab
        ? {
            active: false,
            id: catalogTab.id,
            title: catalogTab.title,
            url: catalogTab.site ?? "",
          }
        : place
          ? { active: false, id: tabId, title: place.title, url: place.site ?? "" }
          : undefined),
    [catalogTab, place, tab, tabId],
  );
  const shownTab = useMemo(
    () => (tabForChrome ? { ...tabForChrome, url } : undefined),
    [tabForChrome, url],
  );
  const omnibox = useMemo(
    () => ({
      hostClient,
      choice: profileId ? ({ kind: "profile", profileId } as const) : ({ kind: "guest" } as const),
    }),
    [hostClient, profileId],
  );
  const site = browserSiteForTab({
    navigationFailed: navigationFailed || !!navigation?.pendingUrl,
    url: committedUrl,
  });
  const dialog = session?.dialog && session.dialog.surfaceId === tabId ? session.dialog : null;
  const signIn = chromeSignIn && signInOpen && site !== null && live ? chromeSignIn : null;
  const blocked = signIn !== null;
  const pageReachable = live && !dialog;
  const pageFollowsView = !parked && tab?.sizedByAgent !== undefined;
  const loading = navigation?.loading ?? navigation?.progress != null;
  const zoomFactor = localNavigation?.zoomFactor ?? placement?.zoomFactor ?? 1;
  const zoom = useMemo(
    () =>
      localReady && !parked
        ? {
            factor: zoomFactor,
            change: (direction: -1 | 0 | 1) => {
              const factor = Math.min(
                5,
                Math.max(0.25, Math.round(zoomFactor * 100 + direction * 10) / 100),
              );
              void nativePresentation
                .command(direction === 0 ? { type: "zoom.reset" } : { type: "zoom.set", factor })
                .catch(onReportError);
            },
          }
        : undefined,
    [localReady, nativePresentation.command, onReportError, parked, zoomFactor],
  );
  useBrowserCommandKeys({
    autofillShown,
    visible,
    live: live && !dialog,
    native: showNative,
    zoom: zoom?.change,
    loading,
    hardReload: session?.navigationVersion === 1,
    canGoBack,
    canGoForward,
    stageRef,
    surfaceId: tabId,
    finding,
    findQuery,
    setFinding,
    find,
    closeFind,
    stopFind: () => {
      if (nativePresentation.bridge && nativeTarget.current)
        void nativePresentation.bridge.stopFind(nativeTarget.current).catch(onReportError);
    },
    fullscreen,
    exitFullscreen: () => {
      if (nativeTarget.current)
        void nativePresentation.bridge?.exitFullscreen(nativeTarget.current).catch(onReportError);
    },
    onLeavePage,
    // Declared below; called only from a key event, after render.
    stop: () => stop(),
    send,
    onReportError,
  });
  const navigateTo = useCallback(
    (next: string, typed = true) => {
      send({ surfaceId: tabId, type: "navigation.go", url: next, typed });
    },
    [send, tabId],
  );
  const stop = useCallback(
    () => send({ surfaceId: tabId, type: "navigation.stop" }),
    [send, tabId],
  );
  const goBack = useCallback(
    () => send({ surfaceId: tabId, type: "navigation.back" }),
    [send, tabId],
  );
  const goForward = useCallback(
    () => send({ surfaceId: tabId, type: "navigation.forward" }),
    [send, tabId],
  );
  const reload = useCallback(
    () => send({ surfaceId: tabId, type: "navigation.reload" }),
    [send, tabId],
  );
  const goToHistory = useCallback(
    (index: number) => send({ type: "navigation.goToHistory", surfaceId: tabId, index }),
    [send, tabId],
  );

  // Fit takes the page back from an agent's or another view's size: the
  // same floor-aware size this view follows on a desktop, the phone's own.
  const fit = () => {
    const rect = stageRef.current?.getBoundingClientRect();
    const size =
      native && rect
        ? { width: Math.round(rect.width), height: Math.round(rect.height) }
        : browserTargetViewport(rect ?? null, compact);
    if (size) send({ ...size, surfaceId: tabId, type: "viewport.set" });
  };
  const manageProfiles = () => void navigate("/settings/sign-ins/browsers");
  // Only saved profiles keep extensions, so the store and extension options open in this page's profile.
  const openInProfile = (url: string) => {
    if (!profileId) return;
    const show = workspace?.nav.beginPlaceOperation();
    const target = TabTargetSchema.parse({ kind: "page", url, profileId });
    const opening = beginLocalPage(hostClient, target, workspace?.localMachine?.machineId ?? null);
    if (opening) {
      show?.({ kind: "tab", tabId: opening });
      return;
    }
    const release = preconnectPage(hostClient, target, workspace?.localMachine?.machineId ?? null);
    void hostClient.openTab(target).then(
      (opened) => {
        if (!show?.standing()) release?.();
        show?.({ kind: "tab", tabId: opened.tabId });
      },
      (error: unknown) => {
        release?.();
        onReportError(error);
      },
    );
  };

  useTabCloseGuard(
    tabId,
    localReady ? nativePresentation.command : null,
    localSessionId ? undefined : sessionId,
  );
  const requestClose = useCallback(() => {
    if (place) closeTab(place);
  }, [place, closeTab]);
  useEffect(
    () =>
      nativePresentation.bridge?.onEvent((event) => {
        if (
          event.type === "close-requested" &&
          event.surfaceId === tabId &&
          event.presentationId === nativeTarget.current?.presentationId &&
          event.revision === nativeTarget.current.revision &&
          place
        )
          // Sent only for ⌘W pressed in the page.
          closeTabByKey(place, event.held);
      }),
    [nativePresentation.bridge, nativeTarget, closeTabByKey, place, tabId],
  );
  const hasBrowser = session !== null || dormant || localReady;
  const menu: SurfaceMenuItem[] = hasBrowser
    ? [
        ...(compact
          ? [
              {
                disabled: !pageReachable || canGoBack === false,
                icon: "arrow-left" as const,
                label: "Back",
                onSelect: () => send({ surfaceId: tabId, type: "navigation.back" }),
              },
              {
                disabled: !pageReachable || canGoForward === false,
                icon: "arrow-right" as const,
                label: "Forward",
                onSelect: () => send({ surfaceId: tabId, type: "navigation.forward" }),
              },
              loading
                ? {
                    disabled: !pageReachable,
                    icon: "close" as const,
                    label: "Stop",
                    onSelect: stop,
                  }
                : {
                    disabled: !pageReachable,
                    icon: "reload" as const,
                    label: "Reload",
                    onSelect: () => send({ surfaceId: tabId, type: "navigation.reload" }),
                  },
              // A phone never resizes the page by itself, so a page an agent
              // sized wider than the screen is fitted from here.
              ...(!parked && fitAvailable
                ? [
                    {
                      disabled: !live,
                      icon: "fit" as const,
                      label: "Fit page to view",
                      onSelect: fit,
                    },
                  ]
                : []),
            ]
          : []),
        ...(chromeSignIn
          ? [
              {
                detail: site ? browserSiteLabel(site) : "Open a website first",
                disabled: !live || !chromeSignIn.online || dialog !== null || site === null,
                icon: "unlock" as const,
                label: browserSignInLabel,
                onSelect: () => setSignInOpen(true),
              },
            ]
          : []),
        {
          icon: "shield",
          label: "Profiles and agent access…",
          onSelect: manageProfiles,
        },
        ...(pooled
          ? [
              {
                detail: browserSleepWords.restartDetail,
                disabled: restarting || sleep.browser.kind === "restarting",
                icon: "repeat" as const,
                label: browserSleepWords.restart,
                onSelect: () => setRestartAsked(true),
              },
            ]
          : []),
        {
          danger: true,
          disabled: !place,
          icon: "close",
          label: "Close tab",
          onSelect: requestClose,
        },
      ]
    : [];

  const closeUnconfirmed = browserCloseUnconfirmed(session, sleep.closeUnconfirmed);
  const [dismissingUnconfirmed, setDismissingUnconfirmed] = useState(false);
  const dismissUnconfirmed = () => {
    if (!closeUnconfirmed || dismissingUnconfirmed) return;
    setDismissingUnconfirmed(true);
    void dismissBrowserSession(hostClient, closeUnconfirmed.sessionId)
      .catch(onReportError)
      .finally(() => setDismissingUnconfirmed(false));
  };
  const startFailure = browserStartFailure(sleep.browser);
  // Nothing the person does helps a browser being set up or paused: its words, and no action.
  const notReady = browserNotReady(sleep.browser);
  // A Home that speaks another media wire is told to update; Retry would not help.
  const mediaUpdateRequiredError =
    streamed && mediaState?.phase === "failed" && mediaState.reason === "update-required"
      ? "Update Opensteer to view this browser tab."
      : null;
  // Pictures come only from the media viewer: a browser without one cannot show a streamed tab.
  const pictureUnavailable =
    streamed && pictureSource === null
      ? "This browser can’t draw pages from your computer. Update it, or use the Opensteer app."
      : null;
  const ended =
    local && !nativePresentation.error
      ? null
      : lastingReason
        ? { title: lastingReason, detail: null }
        : closeUnconfirmed
          ? { title: closeUnconfirmed.title, detail: closeUnconfirmed.detail }
          : startFailure
            ? { title: startFailure.title, detail: startFailure.detail }
            : notReady
              ? { title: notReady.title, detail: notReady.detail }
              : activationError
                ? { title: activationError, detail: null }
                : dormant
                  ? null
                  : placeEnded(
                      session,
                      tabListed,
                      whole,
                      mediaUpdateRequiredError ??
                        pictureUnavailable ??
                        presentationError ??
                        (viewer.error ? presentClientIssue(viewer.error).title : null) ??
                        retentionError ??
                        mode.error ??
                        nativePresentation.error,
                    );
  const prePaint = !ended && (dormant || (streamed ? paintedTab !== pictureTarget : !placement));
  const [waitingTab, setWaitingTab] = useState<string | null>(null);
  useEffect(() => {
    setWaitingTab(null);
    if (!prePaint || !visible) return;
    const timer = window.setTimeout(() => setWaitingTab(tabId), 1000);
    return () => window.clearTimeout(timer);
  }, [prePaint, tabId, visible]);
  const waiting = prePaint && waitingTab === tabId;
  // V10: a tab that was asleep says it is waking, at once and with its address, from the moment it
  // is asleep here until its first picture: the stage is never empty and never says the browser
  // is starting. Nothing about frames changes.
  const asleepHere = listed?.state === "asleep";
  const [wokenTab, setWokenTab] = useState<string | null>(null);
  useEffect(() => {
    if (asleepHere) setWokenTab(tabId);
    else if (!prePaint) setWokenTab(null);
  }, [asleepHere, prePaint, tabId]);
  // The Home says the tab sleeps: selecting it wakes it, so the picture waits for that, never Retry.
  const pictureAsleep = streamed && view.waking;
  const waking = prePaint && (asleepHere || wokenTab === tabId || pictureAsleep);
  // Until a frame of the current subscription is decoded the picture is the page as it last was:
  // it stays, dimmed under its own chip, and takes no pointer. Keys still go to the page.
  const stale = streamed && view.stale && !prePaint;
  // A picture that failed says why. Retry subscribes again and is offered only where that can
  // help: a browser that cannot play the picture says so, with the reason, and offers nothing.
  const pictureFailure =
    !streamed || dormant
      ? null
      : view.unplayable !== null
        ? { ...browserPictureUnplayable(view.unplayable), retry: false }
        : view.retry && view.error
          ? { ...presentClientIssue(view.error), retry: true }
          : null;
  const [stalePulse, setStalePulse] = useState(0);
  // A tap or key on the picture while the browser wakes is not sent, and the picture says so.
  const [refused, setRefused] = useState(false);
  useEffect(() => {
    if (!stale) setRefused(false);
  }, [stale]);
  const refuse = () => {
    setStalePulse((count) => count + 1);
    if (pooled) setRefused(true);
  };
  const wakeOnPicture =
    pooled && stale
      ? browserWakeLine(sleep.browser, sleep.elapsedMs, { picture: true, refused })
      : null;
  const wakeAlone =
    pooled && prePaint ? browserWakeLine(sleep.browser, sleep.elapsedMs, { picture: false }) : null;
  // The note a tab that came back by reloading says once: until it is dismissed, the page is
  // touched, or the person leaves it.
  const shownNote = useRef<{ readonly key: string; readonly seen: () => void } | null>(null);
  useEffect(() => {
    const key = visible && sleep.note ? sleep.noteKey : null;
    if (shownNote.current && shownNote.current.key !== key) shownNote.current.seen();
    shownNote.current = key ? { key, seen: sleep.seen } : null;
  }, [sleep.note, sleep.noteKey, sleep.seen, visible]);

  const fitLabel = placement
    ? `Fit page to view: ${tab?.sizedByAgent ? "an agent set" : "page is"} ${placement.viewport.width} × ${placement.viewport.height}`
    : "Fit page to view";
  const nativeFitAvailable =
    geometry && (geometry.fitAvailable || geometry.sized || tab?.sizedByAgent === true);
  // A native page can be used while the Host is still binding its viewer.
  const syncFailed =
    local && connected && !viewerLive && (activationError || viewer.error || retentionError);
  const notice =
    (navigationFailed && !navigationError
      ? "This page could not be loaded. Reload to try again."
      : null) ?? (!ended && session?.error !== dismissedError ? session?.error : null);
  // A tab whose row names a site is not blank while it wakes or waits for its first picture.
  const blankPage =
    (!row?.site || row.site === "about:blank") && (url === "" || url === "about:blank");
  return (
    <>
      <div
        className={`browser-view${showNative ? " browser-view--native" : ""}`}
        data-browser-session={sessionId}
        data-browser-tab={tabId}
        ref={viewRef}
      >
        <BrowserToolbar
          activeTab={shownTab}
          addressEnabled={!!navigationError && !dialog}
          localAddress={localReady}
          failure={navigationError}
          history={history}
          onHistory={goToHistory}
          progress={localNavigation ? undefined : navigation?.progress}
          progressStore={localNavigation ? nativePresentation.progressStore : undefined}
          security={security}
          zoom={zoom}
          syncing={local && !connected}
          omnibox={omnibox}
          chip={
            presentation ? (
              <ProfileChip
                disabled={!live}
                hostClient={hostClient}
                onManageProfiles={manageProfiles}
                place={place}
                presentation={presentation}
              />
            ) : null
          }
          compact={compact}
          disabled={!pageReachable}
          focusAddress={live && blankPage}
          find={
            finding && showNative
              ? {
                  query: findQuery,
                  activeMatch: nativePresentation.findResult?.activeMatch ?? 0,
                  matches: nativePresentation.findResult?.matches ?? 0,
                  onQuery: (query) => {
                    setFindQuery(query);
                    find(query, true, false);
                  },
                  onStep: (forward) => find(findQuery, forward, true),
                  onClose: closeFind,
                }
              : null
          }
          notice={
            notice ? (
              <>
                <span>{notice}</span>
                <button
                  aria-label="Dismiss notice"
                  className="icon-btn"
                  type="button"
                  onClick={() => {
                    setDismissedError(session?.error ?? null);
                  }}
                >
                  <Icon name="close" />
                </button>
              </>
            ) : syncFailed ? (
              <>
                <span>This tab couldn’t sync.</span>
                {activationError ? (
                  <button className="btn btn--small" type="button" onClick={onRetry}>
                    Try again
                  </button>
                ) : null}
              </>
            ) : null
          }
          leading={leading}
          loading={loading}
          mark={
            !shownTab?.url || shownTab.url === "about:blank" ? (
              <Icon name="search" />
            ) : place ? (
              <PlaceMark hostClient={hostClient} icon={place.icon} />
            ) : null
          }
          canGoBack={canGoBack}
          canGoForward={canGoForward}
          onBack={goBack}
          onForward={goForward}
          onNavigate={navigateTo}
          onNavigated={focusPage}
          onReload={reload}
          onStop={stop}
          trailing={
            <>
              {marks}
              {place && streamed && live && picture && !stale && !blocked && !dialog ? (
                <ViewerPoint
                  key={tabId}
                  stage={stageRef}
                  place={place}
                  documentId={shownTab?.documentId}
                />
              ) : null}
              {(compact && !fullscreen && !parked) ||
              !(native ? nativeFitAvailable || fullscreen : fitAvailable) ? null : (
                <button
                  aria-label={fullscreen ? "Exit full screen" : "Fit page to view"}
                  className="icon-btn browser-fit"
                  disabled={!live}
                  onClick={() => {
                    if (fullscreen && nativeTarget.current)
                      void nativePresentation.bridge
                        ?.exitFullscreen(nativeTarget.current)
                        .catch(onReportError);
                    else fit();
                  }}
                  onMouseEnter={() => setFitPreview(true)}
                  onMouseLeave={() => setFitPreview(false)}
                  onFocus={() => setFitPreview(true)}
                  onBlur={() => setFitPreview(false)}
                  title={fullscreen ? "Exit full screen" : native ? fitLabel : "Fit page to view"}
                  type="button"
                >
                  <Icon name={fullscreen ? "compact" : "fit"} />
                </button>
              )}
              {showNative && nativePresentation.bridge?.extensions ? (
                <BrowserExtensions
                  appZoomFactor={placement?.appZoomFactor ?? 1}
                  bridge={nativePresentation.bridge}
                  onOpenTab={openInProfile}
                  onReportError={onReportError}
                  target={nativeExtensionsTarget}
                />
              ) : null}
              <BrowserDownloads />
              {menu.length > 0 ? (
                <SurfaceMenu
                  buttonRef={setMenuButton}
                  items={menu}
                  label="Browser options"
                  onOpen={() => setSignInOpen(false)}
                />
              ) : null}
              {trailing}
            </>
          }
        />
        {sleep.note ? (
          <div className="browser-return-note-band">
            <div className="browser-return-note" role="status">
              <p className="browser-return-note__text">{sleep.note.line}</p>
              <button
                aria-label={browserSleepWords.dismiss}
                className="icon-btn browser-return-note__close"
                onClick={sleep.seen}
                type="button"
              >
                <Icon name="close" />
              </button>
            </div>
          </div>
        ) : null}
        <BrowserPasskeyBar
          key={passkey?.requestId ?? "notice"}
          state={passkey}
          onContinue={async () => {
            await hostClient.browserPasskeys?.continue(sessionId, tabId);
          }}
        />
        <div
          className="browser-stage"
          data-native={(showNative && !navigationError) || undefined}
          data-connection={showNative ? undefined : view.connection}
          onKeyDownCapture={pooled && stale && !view.keyboard ? refuse : undefined}
          onPointerDownCapture={sleep.note ? sleep.seen : undefined}
          ref={stageRef}
        >
          {live ? <PasswordSaveBubble target={savingTarget} /> : null}
          {streamed && viewer.inputError ? (
            <div className="browser-action-error" role="status">
              {presentClientIssue(viewer.inputError).title}
            </div>
          ) : null}
          {navigationError && !lastingReason && !nativePresentation.error ? (
            <BrowserErrorPage
              key={JSON.stringify([tabId, navigationError.kind, navigationError.failedUrl])}
              error={navigationError}
              enabled={pageReachable && !loading}
              connected={connected}
              canGoBack={canGoBack !== false}
              onBack={goBack}
              onReload={reload}
              onNavigate={navigateTo}
            />
          ) : ended ? (
            <div className="place-state" role="status">
              <p className="place-state__title">{ended.title}</p>
              {ended.detail ? <p className="place-state__detail">{ended.detail}</p> : null}
              {presentationError ? (
                <button className="btn" onClick={retryPresentation} type="button">
                  Retry viewing
                </button>
              ) : null}
              {closeUnconfirmed && !lastingReason ? (
                <button
                  className="btn"
                  disabled={dismissingUnconfirmed}
                  onClick={dismissUnconfirmed}
                  type="button"
                >
                  {closeUnconfirmed.action}
                </button>
              ) : startFailure && !lastingReason ? (
                <button
                  className="btn"
                  disabled={restarting}
                  onClick={restartBrowser}
                  type="button"
                >
                  {restarting ? browserSleepWords.trying : browserSleepWords.tryAgain}
                </button>
              ) : activationError && !lastingReason ? (
                <button className="btn" onClick={onRetry} type="button">
                  Try again
                </button>
              ) : null}
            </div>
          ) : dormant ? null : !streamed ? (
            <>
              <NativeBrowserViewport
                bounds={placement?.bounds ?? null}
                stage={placement?.stage ?? null}
                sized={geometry?.sized ?? false}
                previewing={fitPreview}
              />
              {placement && geometry ? (
                <NativeAgentCursors
                  geometry={geometry}
                  hostClient={hostClient}
                  // Each page is new cursors: none glides from the page before.
                  key={`browser:${placement.sessionId}:${placement.surfaceId}`}
                  placeKey={`browser:${placement.sessionId}:${placement.surfaceId}`}
                  placement={placement}
                  placementStore={nativePresentation.placementStore}
                />
              ) : null}
            </>
          ) : (
            <>
              <BrowserViewport
                key={pictureTarget}
                activeSurfaceId={tabId}
                documentId={shownTab?.documentId}
                inputEpoch={`${inputEpoch}:${catalogTab?.documentId ?? ""}:${url}:${tab?.loading ?? catalogTab?.loading ?? false}`}
                canInput={visible && pageReachable && !blocked && view.keyboard}
                cover={
                  stale && view.shows === "last-picture" ? (
                    <div
                      aria-hidden
                      className={
                        wakeOnPicture?.dimNow ? "browser-stale browser-stale--now" : "browser-stale"
                      }
                      onPointerDown={refuse}
                    >
                      <LastPictureChip
                        pulse={stalePulse}
                        {...(wakeOnPicture
                          ? { label: wakeOnPicture.text }
                          : pictureAsleep
                            ? { label: tabWakingWords }
                            : {})}
                      />
                    </div>
                  ) : null
                }
                openingStill={
                  visible &&
                  prePaint &&
                  watchable &&
                  viewer.status !== "unavailable" &&
                  !viewer.error &&
                  mediaState?.phase !== "protected" &&
                  (!mediaState || mediaState.picture === "none") ? (
                    <BrowserOpeningStill hostClient={hostClient} tabId={tabId} />
                  ) : null
                }
                frames={hostClient.browserFrames}
                keyboardRef={keyboardRef}
                live={live}
                pictureKey={pictureKey}
                pictureSource={watchable && viewer.status !== "unavailable" ? pictureSource : null}
                occluded={blocked}
                onCommand={send}
                onPictureState={setMediaState}
                onOpenLink={(url) => {
                  const target = TabTargetSchema.parse(
                    listed?.profile
                      ? { kind: "page", url, profileId: listed.profile.profileId }
                      : { kind: "page", url, guest: true, computerId: listed?.computer.computerId },
                  );
                  const opening = beginLocalPage(
                    hostClient,
                    target,
                    workspace?.localMachine?.machineId ?? null,
                  );
                  if (opening)
                    workspace?.nav.beginPlaceOperation()({ kind: "tab", tabId: opening });
                  else void hostClient.openTab(target).catch(onReportError);
                }}
                onFitAvailable={setFitAvailable}
                onFramePresented={acceptFrame}
                onLeave={onLeavePage}
                onTouchTap={() => setKeyboardOffered(true)}
                pageFollowsView={pageFollowsView}
                phoneLayout={compact}
                sessionId={sessionId}
                sizeOwner={parked ? "other" : viewed?.sizeOwner}
                viewportRef={viewportRef}
                visible={visible}
              />
              <AgentCursors
                hostClient={hostClient}
                picture={picture?.header.surfaceId === tabId ? picture : null}
                placeKey={place?.key ?? `browser:${sessionId}:${tabId}`}
                sessionId={sessionId}
                tabId={tabId}
                variant="middle"
                viewportRef={viewportRef}
              />
            </>
          )}
          {pooled && stale ? (
            <p className="visually-hidden" role="status">
              {wakeOnPicture?.text ?? ""}
            </p>
          ) : null}
          {navigationError ? null : pictureFailure && !ended ? (
            <div className="place-state" role="status">
              <p className="place-state__title">{pictureFailure.title}</p>
              {pictureFailure.detail ? (
                <p className="place-state__detail">{pictureFailure.detail}</p>
              ) : null}
              {pictureFailure.retry ? (
                <button
                  className="btn"
                  onClick={() => setPictureKey((key) => key + 1)}
                  type="button"
                >
                  Retry
                </button>
              ) : null}
            </div>
          ) : wakeAlone ? (
            <div className="browser-status browser-status--wake" role="status">
              {wakeAlone.text}
            </div>
          ) : waking ? (
            <div className="place-state" role="status">
              <BrowserOpening address={listed?.url ?? row?.site ?? ""} waking />
            </div>
          ) : waiting ? (
            <div className="browser-status" role="status">
              {connected && (dormant || session?.state === "starting")
                ? "Starting browser…"
                : `Waiting for ${place?.device?.name ?? "computer"}…`}
            </div>
          ) : null}
          {streamed && compact && keyboardOffered && pageReachable && !blocked ? (
            <button
              className="browser-keyboard-offer"
              onClick={() => {
                setKeyboardOffered(false);
                keyboardRef.current?.focus();
              }}
              type="button"
            >
              <Icon name="keyboard" />
              Keyboard
            </button>
          ) : null}
          {dialog && !ended ? (
            <BrowserPageDialog
              dialog={dialog}
              key={dialog.id}
              live={live}
              onAnswer={(accept, promptText) =>
                send({
                  accept,
                  dialogId: dialog.id,
                  ...(promptText === undefined ? {} : { promptText }),
                  surfaceId: tabId,
                  type: "dialog.respond",
                })
              }
              site={site ? browserSiteLabel(site) : null}
            />
          ) : null}
        </div>
      </div>
      {signIn && site !== null && menuButton && session ? (
        <BrowserSignInPopover
          anchor={menuButton}
          client={signIn.client}
          environment={signIn.environment}
          onClose={() => setSignInOpen(false)}
          onSignedIn={(outcome) => {
            send({ surfaceId: tabId, type: "navigation.reload" });
            toast.success(signedInMessage(outcome));
          }}
          sessionId={sessionId}
          site={site}
          url={url}
        />
      ) : null}
      {restartAsked ? (
        <Dialog
          title={browserSleepWords.restartTitle}
          onClose={() => setRestartAsked(false)}
          footer={
            <>
              <button
                className="btn btn--ghost"
                onClick={() => setRestartAsked(false)}
                type="button"
              >
                {browserSleepWords.restartCancel}
              </button>
              <button
                className="btn btn--danger"
                onClick={() => {
                  setRestartAsked(false);
                  restartBrowser();
                }}
                type="button"
              >
                {browserSleepWords.restartConfirm}
              </button>
            </>
          }
        >
          <p>{browserSleepWords.restartBody}</p>
        </Dialog>
      ) : null}
    </>
  );
}

/**
 * Why this exact tab cannot be shown, specifically, or null while it can.
 * Nothing here picks another tab: a tab that goes while shown hands the
 * middle to its successor, so this is what an address naming a tab never
 * listed here (an old link, Back to a closed tab) shows.
 */
function placeEnded(
  session: BrowserSessionSummary | null,
  tabListed: boolean,
  whole: boolean,
  viewerError: string | null,
): { readonly title: string; readonly detail: string | null } | null {
  if (!session || session.state === "closed")
    return { detail: null, title: "This browser was closed" };
  if (session.state === "failed")
    return { detail: session.error, title: "This browser stopped working" };
  // Only a list the client holds whole proves a tab missing from it closed.
  if (session.state === "ready" && !tabListed && whole)
    return { detail: null, title: "This tab was closed" };
  if (viewerError) return { detail: viewerError, title: "This tab can’t be shown" };
  return null;
}

export function BrowserOpening({
  address,
  waking = false,
}: {
  readonly address: string;
  /** V10: a sleeping tab says it is waking, above its address. */
  readonly waking?: boolean;
}) {
  if (waking)
    return (
      <>
        <span aria-hidden="true" className="spinner" />
        <p className="place-state__title">{tabWakingWords}</p>
        <p className="place-state__detail">{address}</p>
      </>
    );
  return (
    <>
      <span aria-label={`Opening ${address}`} className="spinner" />
      <p className="place-state__title">Opening…</p>
    </>
  );
}
