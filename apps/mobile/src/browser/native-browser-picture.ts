import type { BrowserFrameStore, BrowserFrameView } from "@opensteer/client/host";
import { browserCropCue } from "@opensteer/shared/browserPresentation";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  pictureFunctions,
  type NativePicture,
  type PictureMetadata,
} from "../computers/phone-display-native.js";
import { mobileBrowserFrameMaxBytes } from "./browser-frame.js";
import { emptyPictureTally, tracePicture, type PictureTally } from "./picture-trace.js";

/**
 * The geometry a picture is aimed with. A newer delivery under another fence
 * supersedes a decode in progress; one under the same fence lets it finish.
 */
export function browserPictureFence(frame: BrowserFrameView): string {
  const { header } = frame;
  return [
    header.surfaceId,
    header.viewportWidth,
    header.viewportHeight,
    header.geometryRevision ?? "",
    header.capture?.revision ?? "",
  ].join(":");
}

export function browserPictureMetadata(
  frame: BrowserFrameView,
  generation: number,
): PictureMetadata {
  const { header } = frame;
  const region = header.capture ?? { width: header.rasterWidth, height: header.rasterHeight };
  return {
    generation,
    fence: browserPictureFence(frame),
    width: header.rasterWidth,
    height: header.rasterHeight,
    regionWidth: region.width,
    regionHeight: region.height,
    upscale: header.capture === undefined,
    // The view rounds only the corners where the picture floats free of it.
    cornerRadius: browserCropCue.radius,
  };
}

/**
 * Feeds one tab's deliveries straight from the frame store to the native
 * picture view, without a render per delivery. Each delivery's receipt is
 * returned exactly once: when the view settles it, when it is never sent
 * because the tab is not on screen, or when the view goes away first. The
 * picture that drives input is the one the view reported drawn, never merely
 * the newest received.
 */
export function useNativeBrowserPicture(input: {
  readonly enabled: boolean;
  /** The view is on screen and its page is ready; anything else clears it. */
  readonly visible: boolean;
  readonly frames: BrowserFrameStore;
  readonly sessionId: string;
  readonly tabId: string;
  /** Returns one delivery's receipt. */
  readonly settle: (delivery: BrowserFrameView) => void;
  readonly preserveLastFrame?: boolean;
  /**
   * When true, a sibling `useNativeBrowserVideo` owns all H.264 deliveries and
   * their receipts; this hook ignores H.264 frames without settling them.
   */
  readonly ignoreH264?: boolean;
}) {
  const {
    enabled,
    visible,
    frames,
    sessionId,
    tabId,
    settle,
    preserveLastFrame = false,
    ignoreH264 = false,
  } = input;
  const view = useRef<NativePicture | null>(null);
  // What this view was offered and answered, for a development build's trace.
  const tally = useRef<PictureTally>(emptyPictureTally());
  const counter = useRef(0);
  const generation = useRef(0);
  // Native clear events and presentation promises can reach JS in either order.
  const clearVersion = useRef(0);
  // The newest delivery whose receipt this view has taken, so none is returned twice.
  const handled = useRef<BrowserFrameView | null>(null);
  const [drawn, setDrawn] = useState<BrowserFrameView | null>(null);
  const drawnNow = useRef(drawn);
  drawnNow.current = drawn;
  // The view can draw again after dropping its pixels by itself: the newest picture is drawn anew.
  const replay = useRef(false);
  const [replays, setReplays] = useState(0);
  // Re-renders only when this tab's picture appears or goes, not per delivery.
  const subscribe = useCallback(
    (listener: () => void) =>
      enabled ? frames.subscribe(sessionId, listener, tabId) : () => undefined,
    [enabled, frames, sessionId, tabId],
  );
  const getPresent = useCallback(
    () => enabled && frames.get(sessionId, tabId)?.header.surfaceId === tabId,
    [enabled, frames, sessionId, tabId],
  );
  const present = useSyncExternalStore(subscribe, getPresent, getPresent);
  const invalidation = useSyncExternalStore(
    subscribe,
    useCallback(() => frames.invalidationKey?.(sessionId, tabId) ?? 0, [frames, sessionId, tabId]),
  );

  // Pixels and the input they aim go in the same layout pass that loses them.
  const shown = enabled && visible && (present || preserveLastFrame);
  const identity = preserveLastFrame ? tabId : `${sessionId}:${tabId}`;
  useLayoutEffect(() => {
    const clear = () => {
      // Never a call that waits for the main thread (pictureFunctions). A clear that cannot
      // reach a view not mounted yet is made good by the next picture, whose newer generation
      // the view takes as this clear would have.
      void pictureFunctions(view.current)
        ?.clear(++generation.current)
        .catch(() => undefined);
      setDrawn(null);
    };
    clear();
    return clear;
  }, [enabled, frames, identity, invalidation, shown]);
  useLayoutEffect(() => {
    // The view could draw again while this page was hidden: nothing to draw again. Shown later,
    // the page waits for a new delivery; the one it returned while hidden stays returned.
    if (!enabled || !shown) {
      replay.current = false;
      return;
    }
    const owned = new Set<BrowserFrameView>();
    const current = generation.current;
    let disposed = false;
    // A picture drawn again was already returned: its receipt is not returned twice.
    let returned: BrowserFrameView | null = null;
    if (replay.current) {
      replay.current = false;
      returned = handled.current;
      handled.current = null;
    }
    const release = (delivery: BrowserFrameView) => {
      if (owned.delete(delivery) && delivery !== returned) settle(delivery);
    };
    const pump = () => {
      const latest = frames.get(sessionId, tabId);
      if (latest === null || latest === handled.current) return;
      if (latest.header.encoding === "h264") {
        // When the video surface is active it owns H.264 receipts; otherwise settle
        // immediately so unexpected H.264 frames never stall the watch window.
        if (!ignoreH264) {
          handled.current = latest;
          settle(latest);
        }
        return;
      }
      handled.current = latest;
      owned.add(latest);
      if (latest.header.watchToken && latest !== returned)
        frames.claim?.(sessionId, tabId, latest.header.watchToken);
      const native = pictureFunctions(view.current);
      const size = latest.data.byteLength;
      const picture = ++counter.current;
      const { rasterHeight, rasterWidth } = latest.header;
      if (
        native === null ||
        latest.header.surfaceId !== tabId ||
        size < 1 ||
        size > mobileBrowserFrameMaxBytes
      ) {
        tally.current.skipped += 1;
        tracePicture(
          `skipped surface=${tabId} picture=${picture} reason=${
            native === null
              ? "no-view"
              : latest.header.surfaceId !== tabId
                ? "other-surface"
                : size < 1
                  ? "empty"
                  : "too-large"
          } bytes=${size}`,
        );
        release(latest);
        return;
      }
      const bytes = latest.data instanceof Uint8Array ? latest.data : new Uint8Array(latest.data);
      const beforeClear = clearVersion.current;
      tally.current.offered += 1;
      tracePicture(
        `offered surface=${tabId} picture=${picture} size=${rasterWidth}x${rasterHeight} bytes=${size} generation=${current}`,
      );
      native
        .present(bytes, browserPictureMetadata(latest, current))
        .then(
          (outcome) => {
            tally.current[outcome] += 1;
            tracePicture(`answered surface=${tabId} picture=${picture} outcome=${outcome}`);
            if (
              !disposed &&
              outcome === "presented" &&
              owned.has(latest) &&
              generation.current === current &&
              clearVersion.current === beforeClear
            )
              setDrawn(latest);
          },
          // Refused before it reached the view (no tag yet): dropped, and offered again when the
          // view says it is shown.
          () => {
            tally.current.dropped += 1;
            tracePicture(
              `answered surface=${tabId} picture=${picture} outcome=dropped reason=refused`,
            );
          },
        )
        .finally(() => release(latest));
    };
    const unsubscribe = frames.subscribe(sessionId, pump, tabId);
    pump();
    return () => {
      unsubscribe();
      disposed = true;
      for (const delivery of owned) release(delivery);
      // The store's newest delivery was never this view's to draw now.
      const latest = frames.get(sessionId, tabId);
      if (
        latest !== null &&
        latest !== handled.current &&
        !(ignoreH264 && latest.header.encoding === "h264")
      ) {
        handled.current = latest;
        settle(latest);
      }
    };
  }, [enabled, frames, ignoreH264, invalidation, replays, sessionId, settle, shown, tabId]);

  // Whatever the store holds that this view will not draw is returned at once:
  // everything while hidden, and another tab's picture while shown.
  useEffect(() => {
    if (!enabled || shown) return;
    const discard = () => {
      const latest = frames.get(sessionId, tabId);
      if (latest === null || latest === handled.current) return;
      if (ignoreH264 && latest.header.encoding === "h264") return;
      // This tab's picture makes the view present, which then takes it.
      if (visible && latest.header.surfaceId === tabId) return;
      handled.current = latest;
      settle(latest);
    };
    discard();
    return frames.subscribe(sessionId, discard, tabId);
  }, [enabled, frames, ignoreH264, sessionId, settle, shown, tabId, visible]);

  const cleared = useCallback((event: { nativeEvent: { generation: number } }) => {
    if (event.nativeEvent.generation === generation.current) {
      clearVersion.current++;
      // Read before the next render: the view may say it can draw again in the same batch.
      drawnNow.current = null;
      setDrawn(null);
    }
  }, []);
  const shownAgain = useCallback(
    (event: { nativeEvent: { generation: number } }) => {
      tracePicture(
        `shown-again surface=${tabId} generation=${event.nativeEvent.generation} current=${generation.current} drawn=${drawnNow.current !== null}`,
      );
      // The view may not have been told the current generation (its clear came before it was
      // mounted): it is behind, never ahead, and takes the current one with the next picture.
      if (event.nativeEvent.generation > generation.current || drawnNow.current !== null) return;
      replay.current = true;
      setReplays((count) => count + 1);
    },
    [tabId],
  );
  return {
    view,
    present,
    drawn: shown && drawn?.header.surfaceId === tabId ? drawn : null,
    cleared,
    shownAgain,
    /** What this view was offered and answered so far. */
    tally: tally.current,
  };
}
