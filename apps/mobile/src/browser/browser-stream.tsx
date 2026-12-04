import { presentClientIssue } from "@opensteer/client/feedback";
import {
  browserWakeLine,
  getBrowserLastPicture,
  rememberBrowserLastPicture,
} from "@opensteer/client/host";
import { BrowserSurfaceIdSchema } from "@opensteer/protocol/browser";
import { createBrowserTouchGesture } from "@opensteer/shared/browserTouch";
import {
  useBrowserPresentationWait,
  useBrowserSleep,
  useBrowserTabAwake,
  useViewerGrace,
} from "@opensteer/client/react";
import type {
  BrowserCommand,
  BrowserFrameStore,
  BrowserFrameView,
  BrowserRasterDemand,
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
  Image,
  PanResponder,
  Platform,
  PixelRatio,
  Pressable,
  StyleSheet,
  Text,
  View,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { color, material, radius, space, type as textType } from "../theme.js";
import { usePaneGeometry } from "../ui/pane.js";
import { appear, dim, exit } from "../ui/motion.js";
import { LastPictureChip } from "../ui/last-picture-chip.js";
import Animated from "react-native-reanimated";
import {
  browserFrameContentRect,
  browserFrameCornerRadii,
  browserCropCue,
  browserRasterDensity,
} from "@opensteer/shared/browserPresentation";
import {
  mobileBrowserFrameKey,
  mobileBrowserPoint,
  nextMobileBrowserDecode,
  type MobileBrowserFrame,
} from "./browser-frame.js";
import {
  nativeBrowserVideoView,
  nativeMediaSurfaceView,
  nativePictureView,
  type NativeMediaStatePayload,
} from "../computers/phone-display-native.js";
import { hasMobileMediaHost } from "./media-host-registry.js";
import { useMobileMediaEndpoint } from "./use-mobile-media-endpoint.js";
import { browserPictureFence, useNativeBrowserPicture } from "./native-browser-picture.js";
import { useNativeBrowserVideo } from "./native-browser-video.js";
import { pictureTraceEnabled, pictureWait, tracePicture } from "./picture-trace.js";

export interface BrowserStreamProps {
  /** On screen in the foreground: pictures flow while it is. */
  readonly active: boolean;
  /**
   * An interactive view off screen keeps its viewer, without pictures, and its
   * last picture, so it shows again at once without asking the Host anew.
   */
  readonly held?: boolean;
  readonly hostClient: Pick<
    HostClient,
    | "browserPresentationDeadline"
    | "getSnapshot"
    | "markBrowserPagePresented"
    | "acceptBrowserWatchFrame"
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
  readonly session: Pick<BrowserSessionSummary, "id" | "state" | "updatedAt" | "mediaPlaneVersion">;
  /** Passive Run preview: retain the last presented picture of each recently visited tab. */
  readonly preserveLastFrame?: boolean;
  /** What a preview stays one picture for while its tab is rebound to another session. */
  readonly previewSessionId?: string;
  /**
   * The Run place's picture owner holds this tab's watch: the view only draws
   * what arrives, with no lease or words of its own; its caller shows the state.
   */
  readonly sharedWatch?: boolean;
  readonly style?: StyleProp<ViewStyle>;
  /**
   * How far this phone has pinched the picture in. A drag is measured on the
   * screen, so it scrolls the page by that much less at a larger zoom.
   */
  readonly zoom?: { readonly value: number };
  /** Bumped when the page refused a control: the stale picture's chip acknowledges it. */
  readonly stalePulse?: number;
}

interface FrameSlot {
  readonly frame: MobileBrowserFrame;
  /** The feed's delivery, whose token says the view is done with it. */
  readonly source: BrowserFrameView;
  readonly invalidation: string | number;
  readonly frames: BrowserFrameStore;
  readonly settle: () => void;
}

interface FrameSlots {
  readonly decoding: FrameSlot | null;
  readonly displayed: FrameSlot | null;
}

const emptySlots: FrameSlots = { decoding: null, displayed: null };

/**
 * Native presentation without changing page geometry. Tile previews use the
 * passive feed; an opened page uses one interactive feed for both its picture
 * and the person's input. When it
 * drops a picture — another tab, a closed browser, a lost connection — the
 * screen empties.
 *
 * Each picture returns its delivery credit once it is drawn, failed or
 * dropped. One that cannot be decoded leaves the last picture on screen
 * until a newer one arrives. A binary with the native
 * picture view decodes off the main thread there; an older one decodes
 * base64 data URIs through Image.
 *
 * A picture on screen says nothing over itself: whether an agent is acting is
 * the caller's to show, and a picture arriving is not news. Words appear only
 * while there is no picture to show.
 */
export function BrowserStream(props: BrowserStreamProps) {
  const reader = useRef({ client: props.hostClient, epoch: 0 });
  if (reader.current.client !== props.hostClient)
    reader.current = { client: props.hostClient, epoch: reader.current.epoch + 1 };
  return (
    <BrowserStreamView
      key={`${reader.current.epoch}:${props.preserveLastFrame && !props.interactive ? (props.previewSessionId ?? props.session.id) : props.session.id}`}
      {...props}
    />
  );
}

function BrowserStreamView({
  active: requestedActive,
  stalePulse = 0,
  hostClient,
  label,
  onPageSize,
  onPresentedGeometry,
  onScroll,
  onTap,
  onPointerDown,
  session,
  style,
  interactive = false,
  inputEnabled = true,
  inputEpoch,
  preserveLastFrame = false,
  sharedWatch = false,
  held = false,
  tabId,
  documentId,
  zoom,
}: BrowserStreamProps) {
  // Asking again takes the feed anew: a fresh subscription, fresh pictures.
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
  // What is drawn: the live picture, or the last one while the view is kept off screen.
  const drawn = active || kept;
  const preserve = preserveLastFrame && !interactive;
  const frames = interactive ? hostClient.browserFrames : hostClient.browserWatchFrames;
  // Fixed for the binary's lifetime, so one presenter owns this view's receipts.
  const [MediaSurface] = useState(nativeMediaSurfaceView);
  const [mediaUnsupportedSessionId, setMediaUnsupportedSessionId] = useState<string | null>(null);
  const browserMediaAvailable = useSyncExternalStore(
    useCallback(
      (listener) =>
        "subscribe" in hostClient && typeof hostClient.subscribe === "function"
          ? hostClient.subscribe(listener)
          : () => undefined,
      [hostClient],
    ),
    useCallback(() => hostClient.getSnapshot().browserMediaAvailable === true, [hostClient]),
  );
  const sessionKnownUnsupported =
    typeof session.updatedAt === "string" && session.mediaPlaneVersion !== 1;
  const hasMediaHost =
    MediaSurface !== null &&
    browserMediaAvailable &&
    !sessionKnownUnsupported &&
    mediaUnsupportedSessionId !== session.id &&
    hasMobileMediaHost(hostClient);
  const { endpoint: mediaEndpoint, refreshAuth: refreshMediaAuth } = useMobileMediaEndpoint(
    hostClient,
    hasMediaHost,
  );
  // Gate media plane steadily on the Host binding (not `drawn` or initial token fetch)
  // so the control viewer hold stays on `picture: false` and never flaps to legacy JPEG.
  const useMediaPlane = hasMediaHost;
  const mediaIdentity = preserve ? tabId : `${session.id}:${tabId}`;
  const [mediaState, setMediaState] = useState<NativeMediaStatePayload | null>(null);
  useEffect(() => {
    setMediaState(null);
  }, [mediaIdentity, useMediaPlane]);
  useEffect(() => {
    if (mediaState?.status === "unavailable" && mediaState.reason === "media-plane-unsupported") {
      setMediaUnsupportedSessionId(session.id);
    }
  }, [mediaState?.reason, mediaState?.status, session.id]);
  const [Picture] = useState(nativePictureView);
  const [BrowserVideo] = useState(nativeBrowserVideoView);
  const native = !useMediaPlane && Picture !== null;
  const nativeOrMedia = useMediaPlane || native;
  const videoCapable = native && BrowserVideo !== null;
  const invalidation = useSyncExternalStore(
    useCallback(
      (listener) => frames.subscribe(session.id, listener, tabId),
      [frames, session.id, tabId],
    ),
    useCallback(
      () => frames.invalidationKey?.(session.id, tabId) ?? 0,
      [frames, session.id, tabId],
    ),
  );
  const received = useBrowserFrame(frames, session.id, tabId, drawn && !nativeOrMedia);
  const [slots, setSlots] = useState<FrameSlots>(emptySlots);
  const slotsRef = useRef(slots);
  slotsRef.current = slots;
  // The delivery this view last finished with, so one that could not be
  // decoded is not tried again while the feed still holds it.
  const settledKey = useRef<string | null>(null);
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
    if (!active || (sharedWatch && !interactive)) return;
    try {
      const release = interactive
        ? hostClient.retainBrowserViewer(session.id, tabId, {
            ...(useMediaPlane ? { picture: false } : {}),
            captureRegion: true,
            rasterDemand: true,
            frameWindow: native,
            selected: true,
            ...(!useMediaPlane && videoCapable ? { video: true } : {}),
          })
        : awake && !useMediaPlane
          ? hostClient.retainBrowserWatch(session.id, tabId, {
              captureRegion: true,
              rasterDemand: true,
              frameWindow: native,
              ...(videoCapable ? { video: true } : {}),
            })
          : undefined;
      setLeaseError(null);
      return release;
    } catch {
      setLeaseError("This page can’t be shown.");
      return;
    }
  }, [
    active,
    attempt,
    awake,
    hostClient,
    interactive,
    native,
    session.id,
    sharedWatch,
    tabId,
    useMediaPlane,
    videoCapable,
  ]);
  // Held apart from the picture, so the picture coming and going reuses this socket. Off screen
  // it is still a viewer to the Home, which keeps the browser awake for it, so once nobody has
  // seen the page for the grace the hold keeps only the page and its last picture, with no
  // socket. The new hold is taken before the old one goes, so the page is never let go between.
  const seenRecently = useViewerGrace(active);
  const keptHold = useRef<(() => void) | null>(null);
  useEffect(() => {
    const previous = keptHold.current;
    keptHold.current = null;
    if (kept)
      try {
        keptHold.current = hostClient.retainBrowserViewer(
          session.id,
          tabId,
          seenRecently ? { picture: false } : { picture: false, connect: false },
        );
      } catch {
        // A Host without pictureless control reconnects when the picture returns.
      }
    previous?.();
  }, [hostClient, kept, seenRecently, session.id, tabId]);
  useEffect(
    () => () => {
      keptHold.current?.();
      keptHold.current = null;
    },
    [],
  );

  const finish = useCallback(
    (delivery: BrowserFrameView) => {
      settledKey.current = mobileBrowserFrameKey(delivery);
      const token = delivery.header.watchToken;
      if (token) hostClient.acceptBrowserWatchFrame(session.id, token, tabId);
    },
    [hostClient, session.id, tabId],
  );
  const picture = useNativeBrowserPicture({
    enabled: native,
    visible: drawn && ready,
    frames,
    sessionId: session.id,
    tabId,
    settle: finish,
    preserveLastFrame: preserve,
    ignoreH264: videoCapable,
  });
  const video = useNativeBrowserVideo({
    enabled: videoCapable,
    visible: drawn && ready,
    frames,
    sessionId: session.id,
    tabId,
    settle: finish,
    preserveLastFrame: preserve,
    stillFrameId: picture.drawn?.header.frameId ?? -1,
  });
  const mediaDrawn = useMemo<BrowserFrameView | null>(() => {
    if (!useMediaPlane || !mediaState?.hasLiveFrame) return null;
    const viewportWidth = mediaState.viewportWidth;
    const viewportHeight = mediaState.viewportHeight;
    const rasterWidth = mediaState.captureWidth ?? viewportWidth;
    const rasterHeight = mediaState.captureHeight ?? viewportHeight;
    if (!viewportWidth || !viewportHeight || !rasterWidth || !rasterHeight) return null;
    const parsedSurface = BrowserSurfaceIdSchema.safeParse(tabId);
    if (!parsedSurface.success) return null;
    const hasCapture =
      mediaState.captureRevision !== undefined ||
      (mediaState.cropWidth !== undefined && mediaState.cropHeight !== undefined);
    const captureWidth = mediaState.cropWidth ?? viewportWidth;
    const captureHeight = mediaState.cropHeight ?? viewportHeight;
    return {
      data: new ArrayBuffer(0),
      header: {
        encoding: mediaState.codec === 2 ? "jpeg" : "h264",
        frameId: Math.max(1, mediaState.epoch ?? mediaState.configEpoch ?? 1),
        geometryRevision: mediaState.geometryRevision ?? 0,
        rasterWidth,
        rasterHeight,
        surfaceId: parsedSurface.data,
        viewportWidth,
        viewportHeight,
        ...(hasCapture
          ? {
              capture: {
                width: captureWidth,
                height: captureHeight,
                revision: mediaState.captureRevision ?? 0,
              },
            }
          : {}),
      },
    };
  }, [mediaState, tabId, useMediaPlane]);
  const nativeDrawn = useMediaPlane
    ? mediaDrawn
    : pickNewerFrame(video.drawn, picture.drawn, video.latestFrameId);
  const showVideo = !useMediaPlane && video.drawn !== null && nativeDrawn === video.drawn;
  const showPicture = !useMediaPlane && picture.drawn !== null && nativeDrawn === picture.drawn;
  const frame =
    useMediaPlane || native
      ? nativeDrawn
      : received !== null && received.header.surfaceId === tabId
        ? received
        : null;

  useLayoutEffect(
    () => () => {
      if (nativeOrMedia) return;
      const delivery = frames.get(session.id, tabId);
      if (delivery) finish(delivery);
      const decoding = slotsRef.current.decoding;
      if (decoding) decoding.settle();
    },
    [finish, frames, nativeOrMedia, session.id, tabId],
  );

  // A layout effect, so pixels are gone before the next paint; they are also
  // hidden in render below.
  useLayoutEffect(() => {
    if (nativeOrMedia) return;
    if (!drawn || !ready || (frame === null && !preserve)) {
      const decoding = slotsRef.current.decoding;
      if (decoding) decoding.settle();
      const discarded = received ?? frames.get(session.id, tabId);
      if (discarded) finish(discarded);
      setSlots(emptySlots);
      return;
    }
    // Another tab's picture never stands in for the one now in front.
    const decoding = slotsRef.current.decoding;
    if (
      decoding &&
      (decoding.source.header.surfaceId !== tabId || decoding.invalidation !== invalidation)
    )
      decoding.settle();
    setSlots((current) => ({
      decoding:
        current.decoding?.source.header.surfaceId === tabId &&
        current.decoding.invalidation === invalidation &&
        current.decoding.frames === frames
          ? current.decoding
          : null,
      displayed:
        current.displayed?.source.header.surfaceId === tabId &&
        current.displayed.invalidation === invalidation &&
        current.displayed.frames === frames
          ? current.displayed
          : null,
    }));
  }, [
    drawn,
    finish,
    frame,
    frames,
    invalidation,
    nativeOrMedia,
    preserve,
    ready,
    received,
    session.id,
    tabId,
  ]);

  // Only convert when the native decoder slot is free. With one picture in
  // flight at a time, the feed's value once the slot frees is the latest.
  const decodingBusy = slots.decoding !== null;
  useEffect(() => {
    if (nativeOrMedia || !drawn || !ready || frame === null || decodingBusy) return;
    const next = nextMobileBrowserDecode({
      active: drawn,
      activeSurfaceId: frame.header.surfaceId,
      frame,
      inFlightFrameKey: null,
      settledFrameKey: settledKey.current,
    });
    if (next !== null) {
      setSlots((current) => ({
        ...current,
        decoding: { frame: next, source: frame, invalidation, frames, settle: () => finish(frame) },
      }));
    } else if (mobileBrowserFrameKey(frame) !== settledKey.current) {
      // Too large to convert here: dropped, so the feed can move on.
      finish(frame);
    }
  }, [drawn, decodingBusy, finish, frame, frames, invalidation, nativeOrMedia, ready]);

  const loaded = (slot: FrameSlot) => {
    if (slotsRef.current.decoding !== slot) return;
    // The interactive feed may paint again during a native decode. Showing
    // that completed picture avoids starvation while retaining exact tab and
    // geometry identity; the next decode takes the newest picture.
    const latest = frames.get(session.id, tabId);
    const current = interactive
      ? latest !== null &&
        latest.header.surfaceId === slot.source.header.surfaceId &&
        latest.header.viewportWidth === slot.source.header.viewportWidth &&
        latest.header.viewportHeight === slot.source.header.viewportHeight &&
        latest.header.geometryRevision === slot.source.header.geometryRevision &&
        latest.header.capture?.revision === slot.source.header.capture?.revision
      : latest === slot.source;
    setSlots((previous) => ({ decoding: null, displayed: current ? slot : previous.displayed }));
    slot.settle();
  };
  const failed = (slot: FrameSlot) => {
    if (slotsRef.current.decoding !== slot) return;
    setSlots((previous) => ({ ...previous, decoding: null }));
    slot.settle();
  };

  // Hidden in the render that loses the feed's picture, not an effect later.
  const visible = drawn && ready && (frame !== null || preserve);
  const displayedSlot =
    visible &&
    !nativeOrMedia &&
    slots.displayed?.source.header.surfaceId === tabId &&
    slots.displayed.invalidation === invalidation &&
    slots.displayed.frames === frames
      ? slots.displayed
      : null;
  const liveDisplayed: { readonly source: BrowserFrameView } | null = nativeOrMedia
    ? nativeDrawn && { source: nativeDrawn }
    : displayedSlot;
  const cached =
    preserve && active && ready
      ? (getBrowserLastPicture(frames, session.id, tabId) ??
        // The owner counts a picture the opened page kept as this tab's too.
        (sharedWatch ? getBrowserLastPicture(hostClient.browserFrames, session.id, tabId) : null))
      : null;
  const restored = liveDisplayed === null ? cached : null;
  const displayed = liveDisplayed ?? (restored ? { source: restored.frame } : null);
  const cacheInvalidation = useRef(invalidation);
  // An opened page keeps one picture as it leaves the screen, not one per frame.
  const leaving = useRef<{
    readonly source: BrowserFrameView;
    readonly invalidation: string | number;
  } | null>(null);
  useEffect(() => {
    const unchanged = cacheInvalidation.current === invalidation;
    cacheInvalidation.current = invalidation;
    if (!unchanged) leaving.current = null;
    if (!liveDisplayed || !unchanged) return;
    // LastPicture renders bytes as image data URIs; never store raw H.264 access units
    // or metadata-only frames from the native `/v1/media` plane (zero bytes cross JS).
    if (
      liveDisplayed.source.header.encoding === "h264" ||
      liveDisplayed.source.data.byteLength === 0
    )
      return;
    if (preserve) rememberBrowserLastPicture(frames, session.id, tabId, liveDisplayed.source);
    else if (interactive) leaving.current = { source: liveDisplayed.source, invalidation };
  }, [interactive, preserve, liveDisplayed?.source, frames, invalidation, session.id, tabId]);
  useEffect(() => {
    if (!interactive || !active) return;
    return () => {
      const last = leaving.current;
      leaving.current = null;
      if (
        last &&
        last.source.data.byteLength > 0 &&
        frames.invalidationKey?.(session.id, tabId) === last.invalidation
      )
        rememberBrowserLastPicture(frames, session.id, tabId, last.source);
    };
  }, [active, frames, interactive, session.id, tabId]);
  const decoding =
    visible &&
    !nativeOrMedia &&
    slots.decoding?.invalidation === invalidation &&
    slots.decoding.frames === frames
      ? slots.decoding
      : null;
  useEffect(() => {
    if (displayed !== null) presentationPresented();
  }, [displayed, presentationPresented]);
  const size = useRef({ width: 0, height: 0 });
  const origin = useRef({ x: 0, y: 0 });
  const [stageSize, setStageSize] = useState(size.current);
  const rasterDemand = useRef<BrowserRasterDemand | null>(null);
  const drawnHeader = displayed?.source.header;
  const geometryRevision = drawnHeader?.geometryRevision ?? null;
  useEffect(() => onPresentedGeometry?.(geometryRevision), [geometryRevision, onPresentedGeometry]);
  const contentRect = drawnHeader
    ? browserFrameContentRect(
        { ...stageSize, left: 0, top: 0 },
        drawnHeader.rasterWidth,
        drawnHeader.rasterHeight,
        drawnHeader.capture,
        "center",
      )
    : null;
  const density = browserRasterDensity(
    contentRect?.width ?? 0,
    drawnHeader?.capture?.width ?? drawnHeader?.viewportWidth ?? 0,
    PixelRatio.get(),
  );
  useLayoutEffect(() => {
    const demand = active && !useMediaPlane ? frames.rasterDemand?.(session.id, tabId) : undefined;
    rasterDemand.current = demand ?? null;
    return () => {
      demand?.release();
      rasterDemand.current = null;
    };
  }, [active, frames, session.id, tabId, useMediaPlane]);
  useLayoutEffect(() => {
    rasterDemand.current?.update(density);
  }, [active, density, frames, session.id, tabId, useMediaPlane]);

  const mediaStale = useMediaPlane && mediaState?.stale === true;
  const input = useRef({
    active,
    ready,
    interactive,
    inputEnabled,
    displayed,
    frame,
    feedState,
    mediaStale,
    onScroll,
    onTap,
    onPointerDown,
    zoom,
  });
  input.current = {
    active,
    ready,
    interactive,
    inputEnabled,
    displayed,
    frame,
    feedState,
    mediaStale,
    onScroll,
    onTap,
    onPointerDown,
    zoom,
  };
  const [pointerCursor, setPointerCursor] = useState<"auto" | "pointer">("auto");
  const cursorSequence = useRef(0);
  const cursorPointSequence = useRef(0);
  const hoverPoint = useRef<ReturnType<typeof mobileBrowserPoint>>(null);
  const touchContacts = useRef(0);
  const cursorExpiry = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cursorFrame = useRef<number | null>(null);
  const resetCursor = useCallback(() => {
    if (cursorFrame.current !== null) cancelAnimationFrame(cursorFrame.current);
    cursorFrame.current = null;
    hoverPoint.current = null;
    cursorSequence.current++;
    setPointerCursor("auto");
    if (cursorExpiry.current) clearTimeout(cursorExpiry.current);
    if (frames.cursor && tabId)
      submitBrowserCommand(hostClient, session.id, {
        type: "cursor.reset",
        surfaceId: BrowserSurfaceIdSchema.parse(tabId),
      });
  }, [frames.cursor, hostClient, session.id, tabId]);
  const [contact, setContact] = useState<{ x: number; y: number } | null>(null);
  const touchOrigin = useRef({ x: 0, y: 0 });
  const touchGesture = useMemo(() => {
    const send = (command: BrowserCommand) => submitBrowserCommand(hostClient, session.id, command);
    return createBrowserTouchGesture<NonNullable<ReturnType<typeof mobileBrowserPoint>>>({
      platform: Platform.OS === "android" ? "android" : "ios",
      usable: () => {
        const current = input.current;
        return (
          current.active &&
          current.ready &&
          current.interactive &&
          current.inputEnabled &&
          current.feedState === "synchronized" &&
          !current.mediaStale &&
          current.displayed !== null &&
          current.frame?.header.surfaceId === current.displayed.source.header.surfaceId
        );
      },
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
    });
  }, [hostClient, session.id, resetCursor]);
  const trackContacts = useCallback(
    (count: number) => {
      touchContacts.current = count;
      touchGesture.contacts(count);
    },
    [touchGesture],
  );
  const geometry = usePaneGeometry();
  const drawnGeometry = displayed ? browserPictureFence(displayed.source) : null;
  useLayoutEffect(() => {
    touchGesture.cancel();
    if (!active || !inputEnabled || feedState !== "synchronized") trackContacts(0);
  }, [
    geometry,
    drawnGeometry,
    active,
    inputEnabled,
    interactive,
    feed.admissionId,
    feedState,
    inputEpoch,
    session.id,
    tabId,
    touchGesture,
    trackContacts,
  ]);
  const cursorDocument = documentId;
  useEffect(() => {
    resetCursor();
    if (
      !interactive ||
      !active ||
      !inputEnabled ||
      feedState !== "synchronized" ||
      !tabId ||
      !frames.cursor
    )
      return;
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
      if (cursorExpiry.current) clearTimeout(cursorExpiry.current);
      cursorExpiry.current = setTimeout(() => setPointerCursor("auto"), 750);
    });
    const refresh = setInterval(() => {
      if (hoverPoint.current)
        submitBrowserCommand(hostClient, session.id, {
          type: "cursor.query",
          surfaceId: BrowserSurfaceIdSchema.parse(tabId),
          cursorSequence: cursorSequence.current,
          pointSequence: cursorPointSequence.current,
        });
    }, 300);
    return () => {
      unsubscribe();
      clearInterval(refresh);
      resetCursor();
    };
  }, [
    active,
    inputEnabled,
    interactive,
    feedState,
    feed.admissionId,
    cursorDocument,
    drawnGeometry,
    geometry,
    stageSize.height,
    stageSize.width,
    frames.cursor,
    hostClient,
    session.id,
    tabId,
    resetCursor,
  ]);

  useEffect(() => () => touchGesture.cancel(), [touchGesture]);
  const gestures = useMemo(() => {
    const usable = () => {
      const current = input.current;
      return (
        current.active &&
        current.ready &&
        current.interactive &&
        current.inputEnabled &&
        current.feedState === "synchronized" &&
        !current.mediaStale &&
        current.displayed !== null
      );
    };
    return PanResponder.create({
      onStartShouldSetPanResponder: usable,
      onMoveShouldSetPanResponder: usable,
      onPanResponderStart: (event) => trackContacts(event.nativeEvent.touches?.length ?? 1),
      onPanResponderEnd: (event) => trackContacts(event.nativeEvent.touches?.length ?? 0),
      onPanResponderGrant: (event) => {
        if (frames.cursor) resetCursor();
        const count = event.nativeEvent.touches?.length ?? 1;
        trackContacts(count);
        if (count > 1) return;
        touchGesture.cancel();
        const current = input.current;
        const source = usable() ? (current.displayed?.source ?? null) : null;
        const { locationX: x, locationY: y } = event.nativeEvent;
        const point = mobileBrowserPoint({ frame: source, ...size.current, x, y });
        if (!point || !source) return;
        current.onPointerDown?.();
        touchOrigin.current = { x, y };
        const rect = browserFrameContentRect(
          { ...size.current, left: 0, top: 0 },
          source.header.rasterWidth,
          source.header.rasterHeight,
          source.header.capture,
          "center",
        );
        touchGesture.start({
          point,
          x,
          y,
          drag: false,
          scale:
            (source.header.capture?.height ?? source.header.viewportHeight) /
            (rect?.height ?? 1) /
            Math.max(1, current.zoom?.value ?? 1),
        });
      },
      onPanResponderMove: (event, state) => {
        trackContacts(event.nativeEvent.touches?.length ?? 1);
        if ((event.nativeEvent.touches?.length ?? 1) > 1) return;
        const source = input.current.displayed?.source ?? null;
        const x = touchOrigin.current.x + state.dx;
        const y = touchOrigin.current.y + state.dy;
        const pinched = Math.max(1, input.current.zoom?.value ?? 1);
        const point = mobileBrowserPoint({
          frame: source,
          ...size.current,
          x: touchOrigin.current.x + state.dx / pinched,
          y: touchOrigin.current.y + state.dy / pinched,
          clampOutside: true,
        });
        if (point) touchGesture.move({ point, x, y });
      },
      onPanResponderRelease: () => {
        touchGesture.release();
        trackContacts(0);
      },
      onPanResponderTerminate: (event) => {
        touchGesture.cancel();
        trackContacts(event.nativeEvent.touches?.length ?? 0);
      },
    });
  }, [touchGesture, trackContacts, frames.cursor, resetCursor]);
  const shownWidth =
    displayed?.source.header.capture?.width ?? displayed?.source.header.viewportWidth ?? null;
  const shownHeight =
    displayed?.source.header.capture?.height ?? displayed?.source.header.viewportHeight ?? null;
  useEffect(() => {
    if (shownWidth !== null && shownHeight !== null)
      onPageSize?.({ height: shownHeight, width: shownWidth });
  }, [onPageSize, shownHeight, shownWidth]);
  // A Cloud Computer's browser waking, for the person's own view of the page; a Watch shows its
  // last picture as it always does. Every other browser is `not-pooled` and shows nothing new.
  const sleep = useBrowserSleep(hostClient, interactive && !sharedWatch ? (tabId ?? null) : null);
  const pooled = sleep.browser.kind !== "not-pooled";
  const browserWaits =
    sleep.browser.kind === "waking" ||
    sleep.browser.kind === "starting" ||
    sleep.browser.kind === "restarting";
  const pictureWaits =
    interactive &&
    !sharedWatch &&
    displayed !== null &&
    (feedState !== "synchronized" || (useMediaPlane && mediaState?.stale === true));
  const mediaUpdateRequiredError =
    useMediaPlane && mediaState?.status === "update-required"
      ? (mediaState.reason ?? "Update Opensteer to view this browser tab.")
      : null;
  // A tap on the picture while it wakes is not sent, and the picture says so.
  const [refused, setRefused] = useState(false);
  useEffect(() => {
    if (!pictureWaits) setRefused(false);
  }, [pictureWaits]);
  const wakeOnPicture =
    pooled && pictureWaits
      ? browserWakeLine(sleep.browser, sleep.elapsedMs, { picture: true, refused })
      : null;
  const wakeAlone =
    browserWaits && displayed === null
      ? browserWakeLine(sleep.browser, sleep.elapsedMs, { picture: false })
      : null;
  const wakeWords = wakeOnPicture?.text ?? wakeAlone?.text ?? null;
  useEffect(() => {
    if (wakeWords !== null) AccessibilityInfo.announceForAccessibility(wakeWords);
  }, [wakeWords]);
  // A development build says what a page that will not paint is waiting for.
  const waiting = usePictureWait({
    describe: () =>
      `surface=${tabId} feed=${feed.status} ${pictureWait(
        picture.tally,
        frames.get(session.id, tabId) !== null,
      )}`,
    waiting:
      native &&
      drawn &&
      ready &&
      !sharedWatch &&
      displayed === null &&
      feedState === "synchronized",
  });
  if (!requestedActive && !kept) return null;
  // The page as it last was, while it isn't arriving: marked as such, and
  // input waits for it to be readmitted. A tap there pulses the chip.
  const stale = pictureWaits;
  const pulse = tapped + stalePulse;
  const words = sharedWatch
    ? null
    : (mediaUpdateRequiredError ??
      presentationError ??
      leaseError ??
      (displayed === null
        ? browserWaits && feedError === null
          ? (wakeAlone?.text ?? null)
          : withPictureWait(streamLabel(session.state, feedState, feedError), waiting)
        : null));

  return (
    <View
      accessibilityLabel={label}
      onTouchStart={(event) => {
        trackContacts(event.nativeEvent.touches.length);
        if (stale) {
          setTapped((count) => count + 1);
          if (pooled) setRefused(true);
        }
      }}
      onTouchEnd={(event) => trackContacts(event.nativeEvent.touches.length)}
      onTouchCancel={(event) => {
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
      {useMediaPlane && MediaSurface && mediaEndpoint ? (
        <View key={`media:${mediaIdentity}`} pointerEvents="none" style={styles.image}>
          <MediaSurface
            accessibilityElementsHidden={!mediaDrawn}
            accessibilityIgnoresInvertColors
            accessibilityLabel={mediaDrawn ? label : undefined}
            active={active && ready}
            apiVersion={mediaEndpoint.apiVersion}
            authHeader={mediaEndpoint.authHeader}
            cornerRadius={browserCropCue.radius}
            endpointUrl={mediaEndpoint.endpointUrl}
            importantForAccessibility={mediaDrawn ? "auto" : "no-hide-descendants"}
            mode={interactive ? "control" : "watch"}
            onMediaState={(event) => {
              setMediaState(event.nativeEvent);
              if (event.nativeEvent.status === "auth-expired") {
                refreshMediaAuth();
              }
            }}
            preserve={preserve}
            sessionId={session.id}
            style={styles.image}
            surfaceId={tabId}
            upscale={mediaDrawn?.header.capture === undefined}
          />
        </View>
      ) : null}
      {Picture === null || useMediaPlane ? null : (
        <View
          key={preserve ? tabId : `${session.id}:${tabId}`}
          pointerEvents="none"
          style={[styles.image, { opacity: showPicture ? 1 : 0 }]}
        >
          <Picture
            accessibilityElementsHidden={!showPicture}
            accessibilityIgnoresInvertColors
            accessibilityLabel={showPicture ? label : undefined}
            importantForAccessibility={showPicture ? "auto" : "no-hide-descendants"}
            onCleared={picture.cleared}
            onShown={picture.shownAgain}
            ref={picture.view}
            style={styles.image}
          />
        </View>
      )}
      {BrowserVideo === null || !native ? null : (
        <View
          key={`video:${preserve ? tabId : `${session.id}:${tabId}`}`}
          pointerEvents="none"
          style={[styles.image, { opacity: showVideo ? 1 : 0 }]}
        >
          <BrowserVideo
            accessibilityElementsHidden={!showVideo}
            accessibilityIgnoresInvertColors
            accessibilityLabel={showVideo ? label : undefined}
            importantForAccessibility={showVideo ? "auto" : "no-hide-descendants"}
            onCleared={video.cleared}
            onDecodeError={video.decodeError}
            onFrameEnqueued={video.frameEnqueued}
            onShown={video.shownAgain}
            ref={video.view}
            style={styles.image}
          />
        </View>
      )}
      {(useMediaPlane || native) && liveDisplayed?.source.header.capture ? (
        <View
          pointerEvents="none"
          style={[styles.frame, framePlacement(stageSize, liveDisplayed.source.header)]}
        >
          <CropCues header={liveDisplayed.source.header} />
        </View>
      ) : null}
      {restored ? (
        <View
          pointerEvents="none"
          style={[styles.frame, framePlacement(stageSize, restored.frame.header)]}
        >
          <Image
            accessibilityLabel={label}
            fadeDuration={0}
            resizeMode="stretch"
            source={{ uri: restored.uri }}
            style={styles.image}
          />
          <CropCues header={restored.frame.header} />
        </View>
      ) : null}
      {/* One list, so the picture that finishes decoding stays mounted as it is shown. */}
      {[displayedSlot, decoding].map((slot) => {
        if (!slot) return null;
        const { header } = slot.source;
        return (
          <View
            key={slot.frame.key}
            pointerEvents="none"
            style={[
              styles.frame,
              framePlacement(stageSize, header),
              slot !== displayedSlot ? styles.hidden : null,
            ]}
          >
            <Image
              accessibilityElementsHidden={slot !== displayedSlot}
              accessibilityIgnoresInvertColors
              accessibilityLabel={slot === displayedSlot ? label : undefined}
              fadeDuration={0}
              importantForAccessibility={slot === displayedSlot ? "auto" : "no-hide-descendants"}
              onError={() => failed(slot)}
              onLoad={() => loaded(slot)}
              resizeMode="stretch"
              source={{ uri: slot.frame.uri }}
              style={styles.image}
            />
            {slot === displayedSlot ? <CropCues header={header} /> : null}
          </View>
        );
      })}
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
              !input.current.active ||
              !input.current.inputEnabled ||
              input.current.feedState !== "synchronized" ||
              input.current.mediaStale
            )
              return;
            const point = mobileBrowserPoint({
              frame: input.current.displayed?.source ?? null,
              ...size.current,
              x: pointer.offsetX,
              y: pointer.offsetY,
            });
            if (!point) {
              resetCursor();
              return;
            }
            hoverPoint.current = point;
            cursorPointSequence.current = ++cursorSequence.current;
            if (cursorFrame.current !== null) return;
            cursorFrame.current = requestAnimationFrame(() => {
              cursorFrame.current = null;
              const point = hoverPoint.current;
              if (point)
                submitBrowserCommand(hostClient, session.id, {
                  ...point,
                  type: "input.pointer",
                  action: "move",
                  button: "none",
                  cursorSequence: cursorPointSequence.current,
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
              input.current.active &&
              input.current.inputEnabled &&
              input.current.feedState === "synchronized" &&
              !input.current.mediaStale
            )
              submitBrowserCommand(hostClient, session.id, {
                ...point,
                type: "input.pointer",
                action: "leave",
                button: "none",
              });
          }}
          onPointerCancel={() => {
            resetCursor();
            touchGesture.cancel();
          }}
          {...gestures.panHandlers}
        />
      ) : null}
      {contact ? (
        <View
          pointerEvents="none"
          testID="browser-touch-contact"
          style={[styles.contact, { left: contact.x - 12, top: contact.y - 12 }]}
        />
      ) : null}
      {stale ? (
        <Animated.View
          entering={wakeOnPicture?.dimNow ? appear : dim}
          exiting={exit}
          pointerEvents="none"
          style={styles.stale}
        >
          <LastPictureChip
            pulse={pulse}
            {...(wakeOnPicture ? { label: wakeOnPicture.text } : {})}
          />
        </Animated.View>
      ) : null}
      {words === null ? null : (
        <View pointerEvents="box-none" style={styles.status}>
          <Text numberOfLines={3} style={styles.label}>
            {words}
          </Text>
          {feedError !== null || presentationError !== null || leaseError !== null ? (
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
/** Where a picture sits in the stage, round only at the corners where it floats free. */
function framePlacement(
  stage: { readonly width: number; readonly height: number },
  header: BrowserFrameView["header"],
): ViewStyle | null {
  const box = { ...stage, left: 0, top: 0 };
  const rect = browserFrameContentRect(
    box,
    header.rasterWidth,
    header.rasterHeight,
    header.capture,
    "center",
  );
  if (!rect) return null;
  const [topLeft, topRight, bottomRight, bottomLeft] = browserFrameCornerRadii(box, rect);
  return {
    ...rect,
    borderTopLeftRadius: topLeft,
    borderTopRightRadius: topRight,
    borderBottomRightRadius: bottomRight,
    borderBottomLeftRadius: bottomLeft,
  };
}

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

/** Unified frame arbitration between H.264 video and JPEG settle stills. */
function pickNewerFrame(
  a: BrowserFrameView | null,
  b: BrowserFrameView | null,
  aFrameId?: number,
): BrowserFrameView | null {
  if (a === null) return b;
  if (b === null) return a;
  const geomA = a.header.geometryRevision ?? 0;
  const geomB = b.header.geometryRevision ?? 0;
  if (geomA !== geomB) return geomA > geomB ? a : b;
  return (aFrameId ?? a.header.frameId) >= b.header.frameId ? a : b;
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

function useBrowserFrame(
  frames: BrowserFrameStore,
  sessionId: string,
  tabId: string,
  active: boolean,
) {
  const subscribe = useCallback(
    (listener: () => void) =>
      active ? frames.subscribe(sessionId, listener, tabId) : () => undefined,
    [active, frames, sessionId, tabId],
  );
  const getSnapshot = useCallback(
    () => (active ? frames.get(sessionId, tabId) : null),
    [active, frames, sessionId, tabId],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/**
 * Targeted channels publish their own readiness, independently of the session's
 * active page. Readers see the same state until something other than the
 * picture changes, so a page does not render again for every delivery.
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
  sessionId: string,
  tabId: string,
  interactive = true,
): BrowserFeedState {
  const subscribe = useCallback(
    (listener: () => void) =>
      interactive
        ? (hostClient.subscribeBrowserViewer?.(sessionId, tabId, listener) ??
          hostClient.browserFrames.subscribe(sessionId, listener, tabId))
        : hostClient.subscribeBrowserWatch(sessionId, tabId, listener),
    [hostClient, interactive, sessionId, tabId],
  );
  const last = useRef<BrowserFeedState | null>(null);
  const get = useCallback(() => {
    const { frame: _picture, ...state } = interactive
      ? hostClient.browserViewerState(sessionId, tabId)
      : hostClient.browserWatchState(sessionId, tabId);
    const previous = last.current;
    const keys = Object.keys(state) as (keyof BrowserFeedState)[];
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

export type BrowserFeedState = Omit<BrowserWatchState, "frame">;

const styles = StyleSheet.create({
  contact: {
    position: "absolute",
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
  frame: {
    position: "absolute",
    overflow: "hidden",
  },
  hidden: { opacity: 0 },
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

/** How long "Loading the page…" stands before a development build says what it waits for. */
export const pictureWaitMs = 4000;

/**
 * Development builds only: once a page has waited `pictureWaitMs` for its picture, one trace
 * line says what it is waiting for, and the wait is returned for its label to say too.
 */
function usePictureWait(input: {
  readonly describe: () => string;
  readonly waiting: boolean;
}): string | null {
  const [said, setSaid] = useState<string | null>(null);
  const describe = useRef(input.describe);
  describe.current = input.describe;
  const tracing = pictureTraceEnabled();
  useEffect(() => {
    if (!tracing || !input.waiting) {
      setSaid(null);
      return;
    }
    const timer = setTimeout(() => {
      const line = describe.current();
      tracePicture(`waiting ${line}`);
      setSaid(line.replace(/^surface=\S+ feed=\S+ /u, ""));
    }, pictureWaitMs);
    return () => clearTimeout(timer);
  }, [input.waiting, tracing]);
  return input.waiting ? said : null;
}

/** "Loading the page…", and in a development build what it has waited for. */
function withPictureWait(label: string, waiting: string | null): string {
  return waiting === null ? label : `${label} (development: ${waiting})`;
}
