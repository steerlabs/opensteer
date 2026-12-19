import { TabPicture, type TabPictureSource } from "../screens/tab-picture.js";
import { presentClientIssue } from "@opensteer/client/feedback";
import { browserViewState, browserWakeLine, tabWakingWords } from "@opensteer/client/host";
import { BrowserSurfaceIdSchema } from "@opensteer/protocol/browser";
import { createBrowserTouchGesture } from "@opensteer/shared/browserTouch";
import {
  forgetTabStill,
  useBrowserPresentationWait,
  useBrowserSleep,
  useBrowserTabAwake,
  useViewerGrace,
} from "@opensteer/client/react";
import type {
  BrowserCommand,
  BrowserFrameView,
  BrowserSessionSummary,
  BrowserWatchState,
  HostClient,
} from "@opensteer/client/host";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  AccessibilityInfo,
  PanResponder,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { color, material, radius, space, type as textType } from "../theme.js";
import { usePaneGeometry } from "../ui/pane.js";
import { appear, dim, dimOnOpen } from "../ui/motion.js";
import { LastPictureChip } from "../ui/last-picture-chip.js";
import Animated, { useAnimatedStyle, useSharedValue } from "react-native-reanimated";
import { browserCropCue } from "@opensteer/shared/browserPresentation";
import {
  browserPictureFence,
  framePlacement,
  isBrowserPictureCropped,
  mobileBrowserFrameContentRect,
  mobileBrowserPoint,
} from "./browser-frame.js";
import type { NativeMediaStatePayload } from "../computers/phone-display-native.js";
import { browserMediaPicture, mediaPictureStatus } from "./media-picture.js";
import { MobileMediaSurface } from "./mobile-media-surface.js";

export interface BrowserStreamProps {
  /** On screen in the foreground: pictures flow while it is. */
  readonly active: boolean;
  /**
   * An interactive view off screen keeps its viewer, without pictures, and its
   * last picture, so it shows again at once without asking the Host anew.
   */
  readonly held?: boolean;
  readonly controller?: Pick<
    HostClient,
    "retainBrowserWatch" | "retainBrowserViewer" | "sendBrowserCommand"
  >;
  readonly hostClient: Pick<
    HostClient,
    | "browserPresentationDeadline"
    | "getSnapshot"
    | "markBrowserPagePresented"
    | "browserFrames"
    | "browserWatchFrames"
    | "retainBrowserWatch"
    | "retainBrowserViewer"
    | "sendBrowserCommand"
    | "browserViewerState"
    | "browserWatchState"
    | "subscribeBrowserViewer"
    | "subscribeBrowserWatch"
  >;
  readonly interactive?: boolean;
  readonly inputEnabled?: boolean;
  readonly inputEpoch?: string;
  readonly tabId: string;
  readonly documentId?: string | undefined;
  /** What the picture shows, in the page's own words: its title and site. */
  readonly label: string;
  /** The page's own size, as each new picture reports it, so a preview takes its shape. */
  readonly onPageSize?: (size: { readonly height: number; readonly width: number }) => void;
  readonly onPresentedGeometry?: (revision: number | null) => void;
  readonly onPointerDown?: () => void;
  /** The person tapped the page: a field may now have focus. */
  readonly onTap?: () => void;
  /** The person scrolled the page. */
  readonly onScroll?: () => void;
  /**
   * How far the person's own scrolling carried the page, in screen points as it goes, its fling
   * included; positive reads down. The page's own position is known only where it runs.
   */
  readonly onTravel?: (dy: number) => void;
  readonly session: Pick<BrowserSessionSummary, "id" | "state">;
  /** The Home's still of the tab: its last picture while the media link has drawn none. */
  readonly still?: TabPictureSource | null;
  readonly onStillError?: (cacheKey: string) => void;
  /** The first drawable page, or a protected surface that must immediately lose its cover. */
  readonly onPicture?: ((presentation: "ready" | "protected") => void) | undefined;
  readonly style?: StyleProp<ViewStyle>;
  /**
   * How far this phone has pinched the picture in. A drag is measured on the
   * screen, so it scrolls the page by that much less at a larger zoom.
   */
  readonly zoom?: { readonly value: number };
  /** The settled zoom level used to request enough pixels for the magnified picture. */
  readonly zoomScale?: number;
  /** Bumped when the page refused a control: the stale picture's chip acknowledges it. */
  readonly stalePulse?: number;
}

/**
 * A browser tab on a phone: its picture from the media link, drawn natively (zero picture bytes
 * cross the JavaScript bridge), and the person's input over its control socket.
 *
 * The rules are the browser view's (`browserViewState`): until a frame of the current
 * subscription is decoded the picture is stale, and the view shows the media surface's last
 * picture or the Home's still of the tab, dimmed and labelled. Keys and editing work whenever
 * the control socket is admitted; a touch waits only while the picture is stale, and a picture
 * that fails offers Try again, which subscribes again.
 *
 * A picture on screen says nothing over itself: whether an agent is acting is the caller's to
 * show, and a picture arriving is not news. Words appear only while there is no picture to show.
 */
export function BrowserStream(props: BrowserStreamProps) {
  const reader = useRef({ client: props.hostClient, epoch: 0 });
  if (reader.current.client !== props.hostClient)
    reader.current = { client: props.hostClient, epoch: reader.current.epoch + 1 };
  // Key by hostClient + tabId (not session.id) so recoverable session rebinds keep the same
  // native surface mounted and preserve its last picture across re-subscription.
  return <BrowserStreamView key={`${reader.current.epoch}:${props.tabId}`} {...props} />;
}

function BrowserStreamView({
  active: requestedActive,
  stalePulse = 0,
  hostClient,
  controller = hostClient,
  label,
  onPageSize,
  onPicture,
  onStillError,
  onPresentedGeometry,
  onScroll,
  onTravel,
  onTap,
  onPointerDown,
  session,
  style,
  interactive = false,
  inputEnabled = true,
  inputEpoch,
  held = false,
  still = null,
  tabId,
  documentId,
  zoom,
  zoomScale,
}: BrowserStreamProps) {
  // Asking again takes the feed anew: a fresh subscription on both sockets.
  const [attempt, setAttempt] = useState(0);
  const ready = session.state === "ready";
  const {
    error: presentationError,
    presented: presentationPresented,
    retry: retryPresentation,
  } = useBrowserPresentationWait(
    hostClient,
    session.id,
    tabId ?? "",
    requestedActive && ready && interactive,
  );
  const active = requestedActive && !presentationError;
  const kept = interactive && held;
  const frames = interactive ? hostClient.browserFrames : hostClient.browserWatchFrames;
  const target = useMemo(
    () =>
      session.id && tabId
        ? { kind: "browser" as const, sessionId: session.id, surfaceId: tabId }
        : null,
    [session.id, tabId],
  );
  const mediaIdentity = `${session.id}:${tabId}:${attempt}`;
  const surfaceKey = `${tabId}:${attempt}`;
  const surfaceMounted = requestedActive || kept;
  // What the media surface last reported, kept only for the surface that reported it.
  const [reported, setReported] = useState<{
    readonly identity: string;
    readonly state: NativeMediaStatePayload;
  } | null>(null);
  // Tracks whether the mounted native surface holds a preserved non-protected picture across
  // same-tabId session rebinds, and suppresses cached stills after `protected` until live resumes.
  const [surfaceMemory, setSurfaceMemory] = useState<{
    readonly surfaceKey: string;
    readonly hasPreservedPicture: boolean;
    readonly protectedUntilLive: boolean;
  }>({
    surfaceKey,
    hasPreservedPicture: false,
    protectedUntilLive: false,
  });
  const currentSurfaceMemory =
    surfaceMemory.surfaceKey === surfaceKey
      ? surfaceMemory
      : { surfaceKey, hasPreservedPicture: false, protectedUntilLive: false };
  useEffect(() => {
    if (!surfaceMounted) {
      setSurfaceMemory((previous) =>
        previous.hasPreservedPicture ? { ...previous, hasPreservedPicture: false } : previous,
      );
    }
  }, [surfaceMounted]);
  const mediaState = reported?.identity === mediaIdentity ? reported.state : null;
  const onMediaState = useCallback(
    (state: NativeMediaStatePayload) => {
      if (state.phase === "protected") {
        forgetTabStill(hostClient as HostClient, tabId);
      }
      setReported((previous) =>
        previous &&
        previous.identity === mediaIdentity &&
        sameBrowserMediaState(previous.state, state)
          ? previous
          : { identity: mediaIdentity, state },
      );
      setSurfaceMemory((previous) => {
        const base =
          previous.surfaceKey === surfaceKey
            ? previous
            : { surfaceKey, hasPreservedPicture: false, protectedUntilLive: false };
        if (state.phase === "protected") {
          return {
            surfaceKey,
            hasPreservedPicture: false,
            protectedUntilLive: true,
          };
        }
        const isNonProtectedLive =
          state.phase === "live" && (!state.stale || state.hasPicture === true);
        const hasPreservedPicture = state.hasPicture === true;
        const protectedUntilLive = base.protectedUntilLive && !isNonProtectedLive;
        if (
          previous.surfaceKey === surfaceKey &&
          base.hasPreservedPicture === hasPreservedPicture &&
          base.protectedUntilLive === protectedUntilLive
        ) {
          return previous;
        }
        return {
          surfaceKey,
          hasPreservedPicture,
          protectedUntilLive,
        };
      });
    },
    [hostClient, mediaIdentity, surfaceKey, tabId],
  );
  const feed = useBrowserFeedState(hostClient, session.id, tabId, interactive);
  // Taps on a stale picture, which its chip acknowledges.
  const [tapped, setTapped] = useState(0);
  const feedState =
    feed.status === "live"
      ? "synchronized"
      : feed.status === "connecting"
        ? "connecting"
        : "disconnected";
  const feedError =
    feed.status === "unavailable" && feed.error ? presentClientIssue(feed.error).title : null;

  // A Watch of a sleeping tab shows its last picture: watching it would wake it.
  const awake = useBrowserTabAwake(hostClient, tabId);
  // The client bounds how many browser targets it holds; past that it refuses, and says so.
  const [leaseError, setLeaseError] = useState<string | null>(null);
  useEffect(() => {
    if (!active) return;
    try {
      const release = interactive
        ? controller.retainBrowserViewer(session.id, tabId, { selected: true })
        : awake
          ? controller.retainBrowserWatch(session.id, tabId)
          : undefined;
      setLeaseError(null);
      return release;
    } catch {
      setLeaseError("This page can’t be shown.");
      return;
    }
  }, [active, attempt, awake, controller, interactive, session.id, tabId]);
  // Held apart from the picture, so the picture coming and going reuses this socket. Off screen
  // it is still a viewer to the Home, which keeps the browser awake for it, so once nobody has
  // seen the page for the grace the hold keeps only the page, with no socket. The new hold is
  // taken before the old one goes, so the page is never let go between.
  const seenRecently = useViewerGrace(active);
  const keptHold = useRef<(() => void) | null>(null);
  useEffect(() => {
    const previous = keptHold.current;
    keptHold.current = null;
    if (kept)
      try {
        keptHold.current = controller.retainBrowserViewer(
          session.id,
          tabId,
          seenRecently ? {} : { connect: false },
        );
      } catch {
        // Past the client's bound: the page reconnects when it is shown again.
      }
    previous?.();
  }, [controller, kept, seenRecently, session.id, tabId]);
  useEffect(
    () => () => {
      keptHold.current?.();
      keptHold.current = null;
    },
    [],
  );

  // The frame the media surface shows, which input maps onto, and what the view rules make of it.
  // Visual priority: current live frame > preserved/current native picture > matching cached still > empty.
  const shownFrame = useMemo(() => browserMediaPicture(mediaState, tabId), [mediaState, tabId]);
  const isCropped = isBrowserPictureCropped(shownFrame?.header);
  const hasPreservedNativePicture =
    surfaceMounted &&
    currentSurfaceMemory.hasPreservedPicture &&
    !currentSurfaceMemory.protectedUntilLive;
  const hasNativePicture =
    mediaState !== null
      ? mediaState.hasPicture === true && mediaState.phase !== "protected"
      : hasPreservedNativePicture;
  const showsStill =
    shownFrame === null &&
    !hasNativePicture &&
    !currentSurfaceMemory.protectedUntilLive &&
    still !== null &&
    ready &&
    mediaState?.phase !== "protected";
  const presented =
    mediaState?.phase === "protected"
      ? "protected"
      : shownFrame !== null || hasNativePicture
        ? "ready"
        : null;
  useLayoutEffect(() => {
    if (presented) onPicture?.(presented);
  }, [onPicture, presented]);
  const picture = mediaPictureStatus(mediaState, showsStill || hasNativePicture);
  const view = browserViewState(feed, picture, interactive ? "control" : "watch");
  useEffect(() => {
    if (shownFrame !== null) presentationPresented();
  }, [shownFrame, presentationPresented]);
  const size = useRef({ width: 0, height: 0 });
  const origin = useRef({ x: 0, y: 0 });
  const [stageSize, setStageSize] = useState(size.current);
  const geometryRevision = shownFrame?.header.geometryRevision ?? null;
  useLayoutEffect(
    () => onPresentedGeometry?.(geometryRevision),
    [geometryRevision, onPresentedGeometry],
  );
  const shownWidth =
    shownFrame?.header.capture?.width ??
    shownFrame?.header.viewportWidth ??
    (hasNativePicture && mediaState?.posterWidth && mediaState.posterWidth > 0
      ? mediaState.posterWidth
      : null);
  const shownHeight =
    shownFrame?.header.capture?.height ??
    shownFrame?.header.viewportHeight ??
    (hasNativePicture && mediaState?.posterHeight && mediaState.posterHeight > 0
      ? mediaState.posterHeight
      : null);
  // Match the container to the decoded frame in the same commit. A passive effect
  // briefly fits the new portrait frame inside the old landscape letterbox.
  useLayoutEffect(() => {
    if (shownWidth !== null && shownHeight !== null)
      onPageSize?.({ height: shownHeight, width: shownWidth });
  }, [onPageSize, shownHeight, shownWidth]);
  const input = useRef({
    active,
    ready,
    interactive,
    inputEnabled,
    pointer: view.pointer,
    shownFrame,
    onScroll,
    onTravel,
    onTap,
    onPointerDown,
    zoom,
  });
  input.current = {
    active,
    ready,
    interactive,
    inputEnabled,
    pointer: view.pointer,
    shownFrame,
    onScroll,
    onTravel,
    onTap,
    onPointerDown,
    zoom,
  };
  /** A touch lands only on a picture of the current subscription, on an admitted socket. */
  const pointerUsable = useCallback(() => {
    const current = input.current;
    return (
      current.active &&
      current.ready &&
      current.interactive &&
      current.inputEnabled &&
      current.pointer &&
      current.shownFrame !== null
    );
  }, []);
  const [pointerCursor, setPointerCursor] = useState<"auto" | "pointer">("auto");
  const cursorSequence = useRef(0);
  const hoverPoint = useRef<ReturnType<typeof mobileBrowserPoint>>(null);
  const touchContacts = useRef(0);
  const cursorFrame = useRef<number | null>(null);
  const resetCursor = useCallback(() => {
    if (cursorFrame.current !== null) cancelAnimationFrame(cursorFrame.current);
    cursorFrame.current = null;
    hoverPoint.current = null;
    cursorSequence.current++;
    setPointerCursor("auto");
    if (frames.cursor && tabId)
      submitBrowserCommand(controller, session.id, {
        type: "cursor.reset",
        surfaceId: BrowserSurfaceIdSchema.parse(tabId),
      });
  }, [frames.cursor, controller, session.id, tabId]);
  const contactVisible = useSharedValue(0);
  const contactX = useSharedValue(0);
  const contactY = useSharedValue(0);
  const setContact = useCallback(
    (point: { x: number; y: number } | null) => {
      if (point === null) {
        contactVisible.value = 0;
        return;
      }
      contactX.value = point.x - 12;
      contactY.value = point.y - 12;
      contactVisible.value = 1;
    },
    [contactVisible, contactX, contactY],
  );
  const contactStyle = useAnimatedStyle(() => ({
    opacity: contactVisible.value,
    transform: [{ translateX: contactX.value }, { translateY: contactY.value }],
  }));
  // Snapshot geometry and zoom at gesture grant so moves map stably until an actual geometry change.
  const activeGesture = useRef<{
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
    readonly frame: BrowserFrameView;
    readonly fence: string;
    readonly zoom: number;
  } | null>(null);
  const touchGesture = useMemo(() => {
    const send = (command: BrowserCommand) => submitBrowserCommand(controller, session.id, command);
    return createBrowserTouchGesture<NonNullable<ReturnType<typeof mobileBrowserPoint>>>({
      platform: Platform.OS === "android" ? "android" : "ios",
      usable: pointerUsable,
      pointer: (point, action, button) =>
        send({ type: "input.pointer", ...point, action, button, clickCount: 1 }),
      wheel: (point, deltaX, deltaY) => send({ type: "input.wheel", ...point, deltaX, deltaY }),
      cancelPointer: (point) => {
        resetCursor();
        send({ type: "input.cancel", surfaceId: point.surfaceId });
      },
      contact: setContact,
      onTap: () => input.current.onTap?.(),
      onScroll: () => input.current.onScroll?.(),
      onTravel: (dy) => input.current.onTravel?.(dy),
    });
  }, [controller, session.id, pointerUsable, resetCursor, setContact]);
  const trackContacts = useCallback(
    (count: number) => {
      touchContacts.current = count;
      touchGesture.contacts(count);
    },
    [touchGesture],
  );
  const geometry = usePaneGeometry();
  const drawnGeometry = shownFrame ? browserPictureFence(shownFrame) : null;
  useLayoutEffect(() => {
    activeGesture.current = null;
    touchGesture.cancel();
    if (!active || !inputEnabled || !view.pointer) trackContacts(0);
  }, [
    geometry,
    drawnGeometry,
    active,
    inputEnabled,
    interactive,
    feed.admissionId,
    view.pointer,
    inputEpoch,
    session.id,
    tabId,
    touchGesture,
    trackContacts,
  ]);
  const cursorDocument = documentId;
  useEffect(() => {
    resetCursor();
    if (!interactive || !active || !inputEnabled || !view.keyboard || !tabId || !frames.cursor)
      return;
    // Pushed, never polled: the page's engine answers each hover move and its own cursor changes,
    // and a hint stands until the next one.
    const unsubscribe = frames.cursor.subscribe(session.id, tabId, (hint) => {
      const point = hoverPoint.current;
      if (
        !point ||
        hint.cursorSequence !== cursorSequence.current ||
        hint.documentId !== cursorDocument ||
        hint.geometryRevision !== point.geometryRevision ||
        hint.captureRevision !== (point.captureRevision ?? 0)
      )
        return;
      // RN 0.88 offers only iOS auto/pointer hover effects. Other shapes,
      // and Android's native pointer, need a platform cursor adapter.
      setPointerCursor(Platform.OS === "ios" && hint.cursor === "pointer" ? "pointer" : "auto");
    });
    return () => {
      unsubscribe();
      resetCursor();
    };
  }, [
    active,
    inputEnabled,
    interactive,
    view.keyboard,
    feed.admissionId,
    cursorDocument,
    drawnGeometry,
    geometry,
    stageSize.height,
    stageSize.width,
    frames.cursor,
    session.id,
    tabId,
    resetCursor,
  ]);

  useEffect(
    () => () => {
      activeGesture.current = null;
      touchGesture.cancel();
    },
    [touchGesture],
  );
  const gestures = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: pointerUsable,
        onMoveShouldSetPanResponder: pointerUsable,
        onPanResponderStart: (event) => trackContacts(event.nativeEvent.touches?.length ?? 1),
        onPanResponderEnd: (event) => trackContacts(event.nativeEvent.touches?.length ?? 0),
        onPanResponderGrant: (event) => {
          if (frames.cursor) resetCursor();
          const count = event.nativeEvent.touches?.length ?? 1;
          trackContacts(count);
          if (count > 1) return;
          activeGesture.current = null;
          touchGesture.cancel();
          const current = input.current;
          const source = pointerUsable() ? current.shownFrame : null;
          const stage = { width: size.current.width, height: size.current.height };
          const { locationX: x, locationY: y } = event.nativeEvent;
          const point = mobileBrowserPoint({ frame: source, ...stage, x, y });
          if (!point || !source) return;
          current.onPointerDown?.();
          const capturedZoom = Math.max(1, current.zoom?.value ?? 1);
          activeGesture.current = {
            x,
            y,
            width: stage.width,
            height: stage.height,
            frame: source,
            fence: browserPictureFence(source),
            zoom: capturedZoom,
          };
          const rect = mobileBrowserFrameContentRect({ ...stage, left: 0, top: 0 }, source.header);
          const timeStamp = event.nativeEvent.timestamp;
          touchGesture.start({
            point,
            x,
            y,
            drag: false,
            ...(Number.isFinite(timeStamp) ? { timeStamp } : {}),
            scale:
              (source.header.capture?.height ?? source.header.viewportHeight) /
              (rect?.height ?? 1) /
              capturedZoom,
          });
        },
        onPanResponderMove: (event, state) => {
          trackContacts(event.nativeEvent.touches?.length ?? 1);
          if ((event.nativeEvent.touches?.length ?? 1) > 1) return;
          const captured = activeGesture.current;
          if (!captured) return;
          const liveFrame = input.current.shownFrame;
          const liveFence = liveFrame ? browserPictureFence(liveFrame) : null;
          if (
            !pointerUsable() ||
            liveFence !== captured.fence ||
            size.current.width !== captured.width ||
            size.current.height !== captured.height
          ) {
            activeGesture.current = null;
            touchGesture.cancel();
            return;
          }
          const x = captured.x + state.dx;
          const y = captured.y + state.dy;
          const point = mobileBrowserPoint({
            frame: captured.frame,
            width: captured.width,
            height: captured.height,
            x: captured.x + state.dx / captured.zoom,
            y: captured.y + state.dy / captured.zoom,
            clampOutside: true,
          });
          const timeStamp = event.nativeEvent.timestamp;
          if (point)
            touchGesture.move({
              point,
              x,
              y,
              ...(Number.isFinite(timeStamp) ? { timeStamp } : {}),
            });
        },
        onPanResponderRelease: () => {
          activeGesture.current = null;
          touchGesture.release();
          trackContacts(0);
        },
        onPanResponderTerminate: (event) => {
          activeGesture.current = null;
          touchGesture.cancel();
          trackContacts(event.nativeEvent.touches?.length ?? 0);
        },
      }),
    [touchGesture, trackContacts, frames.cursor, pointerUsable, resetCursor],
  );
  // A Cloud Computer's browser waking, for the person's own view of the page; a Watch shows its
  // last picture as it always does. Every other browser is `not-pooled` and shows nothing new.
  const sleep = useBrowserSleep(hostClient, interactive ? (tabId ?? null) : null);
  const pooled = sleep.browser.kind !== "not-pooled";
  const browserWaits =
    sleep.browser.kind === "waking" ||
    sleep.browser.kind === "starting" ||
    sleep.browser.kind === "restarting";
  // The page as it last was, dimmed and labelled while it is not the page as it is now. A live
  // picture is never dimmed (`browserViewState`), also while its control socket reconnects.
  const waits = view.shows === "last-picture";
  // Only refusals during this wait should bring the chip up immediately.
  const pulse = tapped + stalePulse;
  const lastLive = useRef({ surface: "", pulse: 0 });
  const refused = pulse !== lastLive.current.pulse;
  useLayoutEffect(() => {
    if (view.shows === "picture") lastLive.current = { surface: surfaceKey, pulse };
  }, [pulse, surfaceKey, view.shows]);
  const wakeOnPicture =
    pooled && waits
      ? browserWakeLine(sleep.browser, sleep.elapsedMs, { picture: true, refused })
      : null;
  const wakeAlone =
    browserWaits && view.shows === "nothing"
      ? browserWakeLine(sleep.browser, sleep.elapsedMs, { picture: false })
      : null;
  const wakeWords = wakeOnPicture?.text ?? wakeAlone?.text ?? null;
  useEffect(() => {
    if (wakeWords !== null) AccessibilityInfo.announceForAccessibility(wakeWords);
  }, [wakeWords]);
  if (!requestedActive && !kept) return null;
  // The same rules as the web's: Retry only where it can help, a sleeping tab waking, never failed.
  const pictureError =
    view.connection !== "failed"
      ? null
      : view.unplayable !== null
        ? "This phone can’t play the page’s picture."
        : view.error
          ? presentClientIssue(view.error).title
          : null;
  const words =
    presentationError ??
    leaseError ??
    pictureError ??
    (view.shows === "nothing"
      ? browserWaits && feedError === null
        ? (wakeAlone?.text ?? null)
        : view.waking && feedError === null
          ? tabWakingWords
          : streamLabel(session.state, feedState, feedError)
      : null);
  const retry =
    feedError !== null || presentationError !== null || leaseError !== null || view.retry;

  // Delay only the first, uneventful join. A refused touch must always get feedback.
  const veil =
    wakeOnPicture?.dimNow || refused || retry
      ? "now"
      : interactive &&
          view.connection === "connecting" &&
          !view.waking &&
          !wakeOnPicture &&
          lastLive.current.surface !== surfaceKey
        ? "opening"
        : "reconnecting";

  return (
    <View
      accessibilityLabel={label}
      onTouchStart={(event) => {
        trackContacts(event.nativeEvent.touches.length);
        if (waits) setTapped((count) => count + 1);
      }}
      onTouchEnd={(event) => trackContacts(event.nativeEvent.touches.length)}
      onTouchCancel={(event) => {
        activeGesture.current = null;
        touchGesture.cancel();
        trackContacts(event.nativeEvent.touches.length);
      }}
      accessibilityHint={
        interactive
          ? "Tap to click. Drag to scroll. Hold for page actions. Two fingers zoom."
          : undefined
      }
      onLayout={(event) => {
        const { height, width, x, y } = event.nativeEvent.layout;
        if (
          size.current.width !== width ||
          size.current.height !== height ||
          origin.current.x !== x ||
          origin.current.y !== y
        ) {
          resetCursor();
          activeGesture.current = null;
          touchGesture.cancel();
        }
        size.current = { width, height };
        origin.current = { x, y };
        setStageSize((previous) =>
          previous.width === width && previous.height === height ? previous : { width, height },
        );
      }}
      style={[styles.stage, style]}
    >
      <View key={`media:${tabId}:${attempt}`} pointerEvents="none" style={styles.image}>
        <MobileMediaSurface
          accessibilityLabel={shownFrame || hasNativePicture ? label : undefined}
          accessibilityElementsHidden={!(shownFrame || hasNativePicture)}
          accessibilityIgnoresInvertColors
          active={active && ready}
          cornerRadius={browserCropCue.radius}
          hostClient={hostClient}
          importantForAccessibility={
            shownFrame || hasNativePicture ? "auto" : "no-hide-descendants"
          }
          mode={interactive ? "control" : "watch"}
          onState={onMediaState}
          preserve
          style={styles.image}
          target={target}
          upscale={!isCropped}
          zoomScale={zoomScale ?? 1}
        />
      </View>
      {shownFrame && isCropped ? (
        <View
          pointerEvents="none"
          style={[styles.frame, framePlacement(stageSize, shownFrame.header)]}
        >
          <CropCues header={shownFrame.header} />
        </View>
      ) : null}
      {showsStill ? (
        <View pointerEvents="none" style={[styles.image, styles.still]}>
          <TabPicture
            picture={still}
            onDisplay={() => onPicture?.("ready")}
            {...(onStillError ? { onError: onStillError } : {})}
          />
        </View>
      ) : null}
      {interactive ? (
        <View
          style={[styles.image, { cursor: pointerCursor }]}
          onPointerMove={(event) => {
            const pointer = event.nativeEvent;
            if (
              !frames.cursor ||
              Platform.OS !== "ios" ||
              pointer.pointerType === "touch" ||
              pointer.buttons !== 0 ||
              touchContacts.current > 0 ||
              !pointerUsable()
            )
              return;
            const point = mobileBrowserPoint({
              frame: input.current.shownFrame,
              ...size.current,
              x: pointer.offsetX,
              y: pointer.offsetY,
            });
            if (!point) {
              resetCursor();
              return;
            }
            hoverPoint.current = point;
            ++cursorSequence.current;
            if (cursorFrame.current !== null) return;
            cursorFrame.current = requestAnimationFrame(() => {
              cursorFrame.current = null;
              const point = hoverPoint.current;
              if (point)
                submitBrowserCommand(controller, session.id, {
                  ...point,
                  type: "input.pointer",
                  action: "move",
                  button: "none",
                  cursorSequence: cursorSequence.current,
                });
            });
          }}
          onPointerLeave={(event) => {
            const point = hoverPoint.current;
            resetCursor();
            if (
              point &&
              event.nativeEvent.buttons === 0 &&
              touchContacts.current === 0 &&
              pointerUsable()
            )
              submitBrowserCommand(controller, session.id, {
                ...point,
                type: "input.pointer",
                action: "leave",
                button: "none",
              });
          }}
          onPointerCancel={() => {
            resetCursor();
            activeGesture.current = null;
            touchGesture.cancel();
          }}
          {...gestures.panHandlers}
        />
      ) : null}
      {interactive ? (
        <Animated.View
          pointerEvents="none"
          testID="browser-touch-contact"
          style={[styles.contact, contactStyle]}
        />
      ) : null}
      {/* Remove the veil with the first live frame. An exit animation resets a
          delayed entry to full opacity even if the wait ended before it appeared. */}
      {waits ? (
        <Animated.View
          key={veil}
          entering={veil === "now" ? appear : veil === "opening" ? dimOnOpen : dim}
          pointerEvents="none"
          style={styles.stale}
          testID="browser-stale-picture"
        >
          <LastPictureChip
            pulse={pulse}
            {...(wakeOnPicture
              ? { label: wakeOnPicture.text }
              : view.waking
                ? { label: tabWakingWords }
                : {})}
          />
        </Animated.View>
      ) : null}
      {words === null ? null : (
        <View pointerEvents="box-none" style={styles.status}>
          <Text numberOfLines={3} style={styles.label}>
            {words}
          </Text>
          {retry ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Try again"
              accessibilityHint="Reconnects this page"
              onPress={() => {
                retryPresentation();
                setAttempt((current) => current + 1);
              }}
              style={styles.retry}
            >
              <Text style={styles.retryLabel}>Try again</Text>
            </Pressable>
          ) : null}
        </View>
      )}
    </View>
  );
}

/**
 * Hands one command to the page and says whether it was taken.
 *
 * The client refuses synchronously, for instance when the feed went away
 * after the view last drew, and an exception that escapes a touch or press
 * handler ends a Release app. A refused gesture is dropped; a refused action
 * is the caller's to report.
 */
export function submitBrowserCommand(
  hostClient: Pick<HostClient, "sendBrowserCommand">,
  sessionId: string,
  command: BrowserCommand,
): boolean {
  try {
    hostClient.sendBrowserCommand(sessionId, command);
    return true;
  } catch {
    return false;
  }
}

/** Fades the edges where a native capture is cut short of the page. */
function CropCues({ header }: { readonly header: BrowserFrameView["header"] }) {
  const { capture } = header;
  return (
    <>
      {capture && capture.width < header.viewportWidth ? <View style={styles.cropRight} /> : null}
      {capture && capture.height < header.viewportHeight ? (
        <View style={styles.cropBottom} />
      ) : null}
    </>
  );
}

/** What stands in for the picture while there is none. */
function streamLabel(
  sessionState: BrowserSessionSummary["state"],
  feedState: NonNullable<BrowserSessionSummary["watchViewerState"]>,
  feedError: string | null,
): string {
  if (feedError !== null) return feedError;
  if (sessionState === "closing") return "Closing page…";
  if (sessionState === "starting") return "Opening page…";
  return feedState === "synchronized" ? "Loading the page…" : "Connecting…";
}

const openingFeed: BrowserWatchState = { status: "connecting", error: null };

/**
 * Targeted channels publish their own readiness, independently of the session's
 * active page. Readers see the same state until it changes, so a page does not
 * render again for every message.
 */
export function useBrowserFeedState(
  hostClient: Pick<
    HostClient,
    | "browserViewerState"
    | "browserWatchState"
    | "subscribeBrowserViewer"
    | "subscribeBrowserWatch"
    | "browserFrames"
  >,
  sessionId: string | undefined,
  tabId: string,
  interactive = true,
): BrowserWatchState {
  const subscribe = useCallback(
    (listener: () => void) =>
      sessionId === undefined
        ? () => {}
        : interactive
          ? (hostClient.subscribeBrowserViewer?.(sessionId, tabId, listener) ??
            hostClient.browserFrames.subscribe(sessionId, listener, tabId))
          : hostClient.subscribeBrowserWatch(sessionId, tabId, listener),
    [hostClient, interactive, sessionId, tabId],
  );
  const last = useRef<BrowserWatchState | null>(null);
  const get = useCallback(() => {
    if (sessionId === undefined) return openingFeed;
    const state = interactive
      ? hostClient.browserViewerState(sessionId, tabId)
      : hostClient.browserWatchState(sessionId, tabId);
    const previous = last.current;
    const keys = Object.keys(state) as (keyof BrowserWatchState)[];
    if (
      previous !== null &&
      keys.length === Object.keys(previous).length &&
      keys.every((key) => Object.is(previous[key], state[key]))
    )
      return previous;
    last.current = state;
    return state;
  }, [hostClient, interactive, sessionId, tabId]);
  return useSyncExternalStore(subscribe, get, get);
}

const styles = StyleSheet.create({
  contact: {
    position: "absolute",
    left: 0,
    top: 0,
    width: 24,
    height: 24,
    borderRadius: 12,
    backgroundColor: "rgba(127,127,127,0.18)",
    borderWidth: 1,
    borderColor: "rgba(127,127,127,0.35)",
  },
  stage: {
    alignItems: "center",
    backgroundColor: color.surfaceCode,
    flex: 1,
    justifyContent: "center",
    minHeight: 0,
    overflow: "hidden",
    position: "relative",
    width: "100%",
  },
  image: { bottom: 0, left: 0, position: "absolute", right: 0, top: 0 },
  // A native frame can already be visible underneath while its presentation
  // event crosses the bridge, including in the margins of a shorter poster.
  still: { backgroundColor: color.surfaceCode },
  frame: {
    position: "absolute",
    overflow: "hidden",
  },
  cropRight: {
    position: "absolute",
    top: 0,
    bottom: 0,
    right: 0,
    width: browserCropCue.size,
    experimental_backgroundImage: browserCropCue.right,
  },
  cropBottom: {
    position: "absolute",
    bottom: 0,
    left: 0,
    right: 0,
    height: browserCropCue.size,
    experimental_backgroundImage: browserCropCue.bottom,
  },
  status: {
    alignItems: "center",
    bottom: 0,
    gap: space[10],
    justifyContent: "center",
    left: 0,
    paddingHorizontal: space[16],
    position: "absolute",
    right: 0,
    top: 0,
  },
  label: { ...textType.caption, color: color.muted, textAlign: "center" },
  // Enough to read as "not now" on a bright page, never enough to hide it.
  stale: { ...StyleSheet.absoluteFill, backgroundColor: "rgba(8, 8, 8, 0.3)" },
  retry: {
    ...material.control,
    alignItems: "center",
    borderRadius: radius.full,
    justifyContent: "center",
    minHeight: 44,
    paddingHorizontal: space[16],
  },
  retryLabel: { ...textType.secondaryMedium, color: color.text },
});

function sameBrowserMediaState(
  previous: NativeMediaStatePayload,
  next: NativeMediaStatePayload,
): boolean {
  if (
    previous.phase !== next.phase ||
    previous.reason !== next.reason ||
    previous.stale !== next.stale ||
    previous.hasPicture !== next.hasPicture ||
    previous.geometryRevision !== next.geometryRevision ||
    previous.viewportWidth !== next.viewportWidth ||
    previous.viewportHeight !== next.viewportHeight ||
    previous.captureRevision !== next.captureRevision ||
    previous.displayWindow !== next.displayWindow ||
    previous.posterWidth !== next.posterWidth ||
    previous.posterHeight !== next.posterHeight ||
    previous.cropWidth !== next.cropWidth ||
    previous.cropHeight !== next.cropHeight
  ) {
    return false;
  }
  const usesCaptureSize =
    previous.displayWindow === true || !previous.viewportWidth || !previous.viewportHeight;
  if (usesCaptureSize) {
    return (
      previous.captureWidth === next.captureWidth && previous.captureHeight === next.captureHeight
    );
  }
  return true;
}
