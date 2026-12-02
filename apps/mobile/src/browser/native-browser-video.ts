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
  browserVideoFunctions,
  type BrowserVideoMetadata,
  type NativeBrowserVideo,
} from "../computers/phone-display-native.js";
import { mobileBrowserFrameMaxBytes } from "./browser-frame.js";
import { browserPictureFence } from "./native-browser-picture.js";

const keyframeRetryDelayMs = 750;
const maxKeyframeRetries = 2;
/** Sustained error-free playback required after rendered output before resetting error count. */
const healthyPlaybackResetMs = 500;

export function browserVideoMetadata(frame: BrowserFrameView, epoch: number): BrowserVideoMetadata {
  const { header } = frame;
  const region = header.capture ?? { width: header.rasterWidth, height: header.rasterHeight };
  return {
    epoch,
    seq: header.seq ?? 0,
    width: header.rasterWidth,
    height: header.rasterHeight,
    pts: header.pts ?? 0,
    key: header.key === true,
    regionWidth: region.width,
    regionHeight: region.height,
    upscale: header.capture === undefined,
    cornerRadius: browserCropCue.radius,
  };
}

function sameVideoPresentation(a: BrowserFrameView, b: BrowserFrameView): boolean {
  return (
    browserPictureFence(a) === browserPictureFence(b) &&
    a.header.rasterWidth === b.header.rasterWidth &&
    a.header.rasterHeight === b.header.rasterHeight
  );
}

/**
 * Feeds ordered H.264 access units straight from `BrowserFrameStore.subscribeVideo`
 * to the native `PhoneBrowserVideo` view without re-rendering React on every chunk
 * (state only updates on first frame, geometry/size changes, or taking over from a
 * sibling JPEG settle still).
 *
 * Every delivered H.264 chunk's receipt is settled via `settle(delivery)` exactly once
 * on ALL paths — including hidden/backgrounded views, decode errors, backpressure drops,
 * and unmount — so the Host's watch ACK window never stalls.
 */
export function useNativeBrowserVideo(input: {
  readonly enabled: boolean;
  readonly visible: boolean;
  readonly frames: BrowserFrameStore;
  readonly sessionId: string;
  readonly tabId: string;
  readonly settle: (delivery: BrowserFrameView) => void;
  readonly preserveLastFrame?: boolean;
  /** The frameId of any sibling JPEG still currently drawn, so video knows when to take focus back. */
  readonly stillFrameId?: number;
}) {
  const {
    enabled,
    visible,
    frames,
    sessionId,
    tabId,
    settle,
    preserveLastFrame = false,
    stillFrameId = -1,
  } = input;
  const view = useRef<NativeBrowserVideo | null>(null);
  const epoch = useRef(0);
  const clearVersion = useRef(0);
  const consecutiveErrors = useRef(0);
  const needsKeyframe = useRef(false);
  const keyframeRetries = useRef(0);
  const viewHidden = useRef(false);
  const keyframeRetryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const healthyResetTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [drawn, setDrawn] = useState<BrowserFrameView | null>(null);
  const drawnRef = useRef<BrowserFrameView | null>(null);
  drawnRef.current = drawn;
  const latestFrameIdRef = useRef(-1);
  const stillFrameIdRef = useRef(stillFrameId);
  stillFrameIdRef.current = stillFrameId;

  const clearKeyframeRetry = useCallback(() => {
    if (keyframeRetryTimer.current !== null) {
      clearTimeout(keyframeRetryTimer.current);
      keyframeRetryTimer.current = null;
    }
  }, []);

  const clearHealthyReset = useCallback(() => {
    if (healthyResetTimer.current !== null) {
      clearTimeout(healthyResetTimer.current);
      healthyResetTimer.current = null;
    }
  }, []);

  const subscribeInvalidation = useCallback(
    (listener: () => void) =>
      enabled ? frames.subscribe(sessionId, listener, tabId) : () => undefined,
    [enabled, frames, sessionId, tabId],
  );
  const invalidation = useSyncExternalStore(
    subscribeInvalidation,
    useCallback(() => frames.invalidationKey?.(sessionId, tabId) ?? 0, [frames, sessionId, tabId]),
  );

  const identity = preserveLastFrame ? tabId : `${sessionId}:${tabId}`;

  // Clear native pixels in the same layout pass that loses visibility or changes target.
  useLayoutEffect(() => {
    const clear = () => {
      const next = ++epoch.current;
      consecutiveErrors.current = 0;
      needsKeyframe.current = false;
      keyframeRetries.current = 0;
      viewHidden.current = false;
      clearKeyframeRetry();
      clearHealthyReset();
      void browserVideoFunctions(view.current)
        ?.clearBrowserVideo(next)
        .catch(() => undefined);
      drawnRef.current = null;
      latestFrameIdRef.current = -1;
      setDrawn(null);
    };
    clear();
    return clear;
  }, [clearHealthyReset, clearKeyframeRetry, enabled, frames, identity, invalidation, visible]);

  // Subscribe to ordered H.264 deliveries whenever enabled & visible.
  useLayoutEffect(() => {
    if (!enabled || !visible || !frames.subscribeVideo) return;
    const owned = new Set<BrowserFrameView>();
    let disposed = false;

    const release = (delivery: BrowserFrameView) => {
      if (owned.delete(delivery)) settle(delivery);
    };

    const requestKeyframeRecovery = (isKeyRejected: boolean) => {
      // Do not spam keyframe requests while the native view is hidden/backgrounded;
      // shownAgain requests a fresh IDR as soon as the view returns.
      if (viewHidden.current) return;
      if (!needsKeyframe.current) {
        needsKeyframe.current = true;
        clearKeyframeRetry();
        frames.requestKeyframe?.(sessionId, tabId);
        return;
      }
      // If a requested IDR itself was rejected (e.g. layer or SurfaceTexture transiently not ready),
      // schedule bounded retries so the keyframe latch never sticks permanently while active,
      // yet never loops endlessly if the view is detached or hidden.
      if (
        isKeyRejected &&
        keyframeRetryTimer.current === null &&
        keyframeRetries.current < maxKeyframeRetries
      ) {
        keyframeRetries.current += 1;
        const delayMs = keyframeRetryDelayMs * keyframeRetries.current;
        keyframeRetryTimer.current = setTimeout(() => {
          keyframeRetryTimer.current = null;
          if (disposed || !needsKeyframe.current || viewHidden.current) return;
          frames.requestKeyframe?.(sessionId, tabId);
        }, delayMs);
      }
    };

    const unsubscribe = frames.subscribeVideo(sessionId, tabId, (delivery) => {
      if (disposed) {
        settle(delivery);
        return;
      }
      owned.add(delivery);
      const native = browserVideoFunctions(view.current);
      const size = delivery.data.byteLength;
      if (
        native === null ||
        delivery.header.surfaceId !== tabId ||
        delivery.header.encoding !== "h264" ||
        size < 1 ||
        size > mobileBrowserFrameMaxBytes
      ) {
        release(delivery);
        return;
      }
      const bytes =
        delivery.data instanceof Uint8Array ? delivery.data : new Uint8Array(delivery.data);
      const frameEpoch = epoch.current;
      const beforeClear = clearVersion.current;
      native
        .decodeBrowserVideo(bytes, browserVideoMetadata(delivery, frameEpoch))
        .then(
          (accepted) => {
            if (disposed || epoch.current !== frameEpoch || clearVersion.current !== beforeClear) {
              return;
            }
            if (accepted) {
              // Do not reset consecutiveErrors on input acceptance: Android MediaCodec accepts input
              // asynchronously before decode output, and iOS can fail asynchronously after enqueue.
              // Only sustained error-free playback after native frameEnqueued clears consecutiveErrors.
              needsKeyframe.current = false;
              keyframeRetries.current = 0;
              viewHidden.current = false;
              clearKeyframeRetry();
              const prevLatest = latestFrameIdRef.current;
              latestFrameIdRef.current = Math.max(prevLatest, delivery.header.frameId);
              const prev = drawnRef.current;
              const hiddenBehindStill =
                prev !== null &&
                stillFrameIdRef.current >= 0 &&
                prevLatest < stillFrameIdRef.current &&
                latestFrameIdRef.current >= stillFrameIdRef.current;
              if (prev === null || hiddenBehindStill || !sameVideoPresentation(prev, delivery)) {
                drawnRef.current = delivery;
                setDrawn(delivery);
              }
            } else {
              requestKeyframeRecovery(delivery.header.key === true);
            }
          },
          () => {
            if (!disposed && epoch.current === frameEpoch && clearVersion.current === beforeClear) {
              requestKeyframeRecovery(delivery.header.key === true);
            }
          },
        )
        .finally(() => release(delivery));
    });

    // If a shared H.264 stream was already live before this view became visible (e.g. sharedWatch
    // on a static page), request a fresh IDR immediately so the new surface paints at once.
    const existing = frames.get(sessionId, tabId);
    if (existing?.header.surfaceId === tabId && existing.header.encoding === "h264") {
      needsKeyframe.current = true;
      frames.requestKeyframe?.(sessionId, tabId);
    }

    return () => {
      unsubscribe();
      disposed = true;
      clearKeyframeRetry();
      for (const delivery of owned) release(delivery);
    };
  }, [clearKeyframeRetry, enabled, frames, invalidation, sessionId, settle, tabId, visible]);

  // While hidden/not ready, settle any H.264 chunk immediately so Host's watch ACK never stalls.
  useEffect(() => {
    if (!enabled || visible || !frames.subscribeVideo) return;
    return frames.subscribeVideo(sessionId, tabId, (delivery) => {
      settle(delivery);
    });
  }, [enabled, frames, sessionId, settle, tabId, visible]);

  const frameEnqueued = useCallback(
    (event: { nativeEvent: { epoch: number; seq: number; width: number; height: number } }) => {
      if (event.nativeEvent.epoch > 0 && event.nativeEvent.epoch < epoch.current) return;
      if (consecutiveErrors.current > 0 && healthyResetTimer.current === null) {
        const currentEpoch = epoch.current;
        healthyResetTimer.current = setTimeout(() => {
          healthyResetTimer.current = null;
          if (epoch.current === currentEpoch) {
            consecutiveErrors.current = 0;
          }
        }, healthyPlaybackResetMs);
      }
    },
    [],
  );

  const decodeError = useCallback(
    (event: { nativeEvent: { epoch: number; reason: string } }) => {
      if (event.nativeEvent.epoch > 0 && event.nativeEvent.epoch < epoch.current) return;
      clearVersion.current++;
      keyframeRetries.current = 0;
      clearKeyframeRetry();
      clearHealthyReset();
      drawnRef.current = null;
      latestFrameIdRef.current = -1;
      setDrawn(null);
      consecutiveErrors.current += 1;
      if (consecutiveErrors.current >= 2) {
        const next = ++epoch.current;
        void browserVideoFunctions(view.current)
          ?.clearBrowserVideo(next)
          .catch(() => undefined);
        frames.fallbackVideoToJpeg?.(sessionId, tabId);
      } else {
        const next = ++epoch.current;
        needsKeyframe.current = true;
        void browserVideoFunctions(view.current)
          ?.resetBrowserVideo(next)
          .catch(() => undefined);
        frames.requestKeyframe?.(sessionId, tabId);
      }
    },
    [clearHealthyReset, clearKeyframeRetry, frames, sessionId, tabId],
  );

  const cleared = useCallback(
    (event: { nativeEvent: { epoch: number } }) => {
      if (event.nativeEvent.epoch > 0 && event.nativeEvent.epoch < epoch.current) return;
      clearVersion.current++;
      viewHidden.current = true;
      keyframeRetries.current = 0;
      clearKeyframeRetry();
      clearHealthyReset();
      drawnRef.current = null;
      latestFrameIdRef.current = -1;
      setDrawn(null);
    },
    [clearHealthyReset, clearKeyframeRetry],
  );

  const shownAgain = useCallback(
    (event: { nativeEvent: { epoch: number } }) => {
      if (event.nativeEvent.epoch > 0 && event.nativeEvent.epoch < epoch.current) return;
      if (!enabled || !visible) return;
      viewHidden.current = false;
      keyframeRetries.current = 0;
      needsKeyframe.current = true;
      clearKeyframeRetry();
      frames.requestKeyframe?.(sessionId, tabId);
    },
    [clearKeyframeRetry, enabled, frames, sessionId, tabId, visible],
  );

  const activeDrawn = enabled && visible && drawn?.header.surfaceId === tabId ? drawn : null;
  return {
    view,
    drawn: activeDrawn,
    latestFrameId:
      activeDrawn !== null ? Math.max(activeDrawn.header.frameId, latestFrameIdRef.current) : -1,
    frameEnqueued,
    decodeError,
    cleared,
    shownAgain,
  };
}
