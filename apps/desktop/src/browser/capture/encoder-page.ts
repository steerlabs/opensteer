/**
 * Acquires GPU tab capture (`chromeMediaSource: "tab"`, surviving screen lock,
 * with `getDisplayMedia` fallback) and transfers its VideoFrame stream and uplink
 * port into a dedicated encoder worker. When the OS screen is locked or a track
 * ends, keeps the worker alive in trackless still mode and swaps a live track back
 * in seamlessly on unlock.
 */
interface MediaStreamTrackProcessorLike {
  readonly readable: ReadableStream<VideoFrame>;
}

declare const MediaStreamTrackProcessor: {
  new (init: { readonly track: MediaStreamTrack }): MediaStreamTrackProcessorLike;
};

interface EncoderBridge {
  sendEvent(event: Record<string, unknown>): void;
}

interface StartPayload {
  readonly type: "start";
  readonly captureId: number;
  readonly stream: number;
  readonly epoch: number;
  readonly maxLongSide: number;
  readonly maxBitrateBps: number;
  readonly maxFps: number;
  readonly config: Record<string, unknown>;
  readonly mediaSourceId?: string;
  readonly trackless?: boolean;
}

interface SwapSourcePayload {
  readonly type: "swap-source";
  readonly captureId: number;
  readonly mediaSourceId?: string;
  readonly maxFps: number;
  readonly maxLongSide: number;
}

type MessagePayload =
  | StartPayload
  | SwapSourcePayload
  | {
      readonly type: "update-config";
      readonly captureId: number;
      readonly epoch: number;
      readonly config: Record<string, unknown>;
    }
  | {
      readonly type: "still";
      readonly captureId: number;
      readonly jpeg: Uint8Array;
      readonly forceKey?: boolean;
    }
  | { readonly type: "stop"; readonly captureId: number };

interface CachedCodecConfig {
  readonly codec: string;
  readonly hardwareAcceleration: HardwareAcceleration;
  readonly bitrateMode?: VideoEncoderBitrateMode;
}

const H264_CODEC_CANDIDATES = [
  "avc1.640033",
  "avc1.64002a",
  "avc1.4d4028",
  "avc1.42e033",
  "avc1.42e028",
] as const;
const H264_ACCEL_CANDIDATES = ["prefer-hardware", "no-preference"] as const;

interface ActiveSession {
  readonly stream: number;
  readonly worker: Worker;
  mediaStream: MediaStream | undefined;
  track: MediaStreamTrack | undefined;
  sourceGen: number;
  swapping: boolean;
  started: boolean;
  sourceMode: "track" | "still";
  maxFps: number;
  maxLongSide: number;
  fallbackReason: string | undefined;
}

interface PendingStart {
  readonly uplinkPort: MessagePort;
  readonly worker: Worker;
}

const bridge = (window as unknown as { opensteerMediaEncoder: EncoderBridge })
  .opensteerMediaEncoder;
const workerUrl = new URL("./worker.js", window.location.href);
const sessions = new Map<number, ActiveSession>();
const pendingStarts = new Map<number, PendingStart>();
let cachedCodec: CachedCodecConfig | undefined;

async function probeDefaultCodec(): Promise<CachedCodecConfig | undefined> {
  if (typeof VideoEncoder === "undefined" || typeof VideoEncoder.isConfigSupported !== "function") {
    return undefined;
  }
  for (const hardwareAcceleration of H264_ACCEL_CANDIDATES) {
    for (const codec of H264_CODEC_CANDIDATES) {
      const base: VideoEncoderConfig = {
        codec,
        width: 1920,
        height: 1080,
        bitrate: 4_000_000,
        framerate: 30,
        avc: { format: "annexb" },
        hardwareAcceleration,
        latencyMode: "realtime",
      };
      try {
        const vbr = await VideoEncoder.isConfigSupported({ ...base, bitrateMode: "variable" });
        if (vbr.supported) return { codec, hardwareAcceleration, bitrateMode: "variable" };
      } catch {
        // Fall through to default bitrateMode when variable mode is unsupported or rejected.
      }
      try {
        const fallback = await VideoEncoder.isConfigSupported(base);
        if (fallback.supported) return { codec, hardwareAcceleration };
      } catch {
        // Fall through to constant bitrateMode as a last resort.
      }
      try {
        const cbr = await VideoEncoder.isConfigSupported({ ...base, bitrateMode: "constant" });
        if (cbr.supported) return { codec, hardwareAcceleration, bitrateMode: "constant" };
      } catch {
        // Try next candidate.
      }
    }
  }
  return undefined;
}

void probeDefaultCodec()
  .then((result) => {
    cachedCodec = result;
  })
  .catch(() => undefined);

function stopMediaTracks(mediaStream: MediaStream | undefined): void {
  for (const track of mediaStream?.getTracks() ?? []) track.stop();
}

function clampLongSide(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 2_560;
  return Math.max(256, Math.min(3_840, Math.round(value)));
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function workerErrorReason(error: ErrorEvent): string {
  return error.message || "worker-error";
}

function isSourceUnavailableError(error: unknown): boolean {
  const name = error instanceof Error ? error.name : "";
  const message = reasonOf(error);
  return (
    name === "NotReadableError" ||
    /could not start video source/i.test(message) ||
    /screen.*locked/i.test(message)
  );
}

/**
 * Cap capture frame rate while keeping native source aspect ratio. Never pass
 * width/height to track.applyConstraints(), because Chromium's VideoTrackAdapter
 * crops/squashes display dimensions into a square without shrinking Viz capture.
 */
function captureConstraints(maxFps: number): MediaTrackConstraints {
  const fps = maxFps > 0 ? maxFps : 60;
  return {
    frameRate: { ideal: fps, max: fps },
    resizeMode: "none",
  } as MediaTrackConstraints;
}

function acquireCaptureStream(options: {
  readonly mediaSourceId?: string;
  readonly maxFps: number;
  readonly maxLongSide: number;
  readonly isCancelled?: () => boolean;
}): Promise<MediaStream> {
  const fps = options.maxFps > 0 ? options.maxFps : 60;
  // Keep at least a 2560px Retina ceiling on Viz so a desktop viewer joining after
  // a mobile viewer gets full sharpness without restarting the capture track; WebCodecs
  // VideoEncoder scales directly on the GPU to any lower target long side.
  const captureBound = Math.max(2_560, clampLongSide(options.maxLongSide));
  if (options.mediaSourceId && typeof navigator.mediaDevices.getUserMedia === "function") {
    // Electron's getMediaSourceId() registers GUM_TAB_VIDEO_CAPTURE, which Chromium's
    // VideoCaptureManager::OnScreenLocked leaves alive when the OS screen locks.
    // Blink's SelectResolutionPolicyFromCandidates only selects ANY_WITHIN_LIMIT when
    // minWidth/minHeight > 1, maxWidth/maxHeight < kMaxScreenCastDimension, and
    // floor(100 * minW / minH) != floor(100 * maxW / maxH); (2x4 vs bound x bound)
    // yields 50 != 100 so Viz dynamically matches every tab resize without letterboxing.
    const tabConstraints = {
      audio: false,
      video: {
        mandatory: {
          chromeMediaSource: "tab",
          chromeMediaSourceId: options.mediaSourceId,
          minWidth: 2,
          minHeight: 4,
          maxWidth: captureBound,
          maxHeight: captureBound,
          maxFrameRate: fps,
        },
      },
    } as unknown as MediaStreamConstraints;
    return navigator.mediaDevices.getUserMedia(tabConstraints).catch((error: unknown) => {
      if (
        options.isCancelled?.() ||
        isSourceUnavailableError(error) ||
        typeof navigator.mediaDevices.getDisplayMedia !== "function"
      ) {
        throw error;
      }
      // Fall back to getDisplayMedia if legacy tab constraints fail for a non-lock reason.
      return navigator.mediaDevices.getDisplayMedia({
        audio: false,
        video: captureConstraints(fps),
      });
    });
  }
  return navigator.mediaDevices.getDisplayMedia({
    audio: false,
    video: captureConstraints(fps),
  });
}

function stopSession(captureId: number, reason?: string): void {
  const session = sessions.get(captureId);
  if (!session) return;

  sessions.delete(captureId);
  session.sourceGen += 1;
  const { mediaStream, stream, worker, started } = session;
  session.mediaStream = undefined;
  session.track = undefined;
  if (started) {
    // Give the worker time to send its final thumbnail before terminating it.
    try {
      worker.postMessage({ type: "stop", captureId });
      setTimeout(() => worker.terminate(), 500);
    } catch {
      worker.terminate();
    }
  } else {
    worker.terminate();
  }
  stopMediaTracks(mediaStream);

  if (!started) {
    bridge.sendEvent({
      type: "start-failed",
      captureId,
      stream,
      reason: reason ?? "capture-cancelled-during-start",
    });
  } else if (reason !== undefined) {
    bridge.sendEvent({ type: "fatal", captureId, stream, reason });
  }
}

function handleSourceLost(
  captureId: number,
  session: ActiveSession,
  expectedGen: number | null,
  reason: string,
  notifyWorkerDetach: boolean,
): void {
  if (sessions.get(captureId) !== session) return;
  if (expectedGen !== null && session.sourceGen !== expectedGen) return;
  if (session.sourceMode === "still") return;

  session.sourceGen += 1;
  const previous = session.mediaStream;
  session.mediaStream = undefined;
  session.track = undefined;
  session.sourceMode = "still";
  stopMediaTracks(previous);

  if (notifyWorkerDetach) {
    try {
      session.worker.postMessage({ type: "detach-source", captureId });
    } catch {
      // Ignore detach error; worker failure is handled separately.
    }
  }

  if (!session.started) {
    session.fallbackReason = reason;
    return;
  }
  bridge.sendEvent({ type: "source-lost", captureId, stream: session.stream, reason });
}

function attachTrack(
  captureId: number,
  session: ActiveSession,
  mediaStream: MediaStream,
  track: MediaStreamTrack,
): void {
  const gen = ++session.sourceGen;
  const previous = session.mediaStream;
  session.mediaStream = mediaStream;
  session.track = track;
  session.sourceMode = "track";
  session.fallbackReason = undefined;
  stopMediaTracks(previous);
  track.addEventListener("ended", () => {
    handleSourceLost(captureId, session, gen, "track-ended", true);
  });
}

async function handleStart(payload: StartPayload, uplinkPort: MessagePort): Promise<void> {
  const { stream, captureId } = payload;
  if (pendingStarts.has(captureId) || sessions.has(captureId)) {
    uplinkPort.close();
    return;
  }

  let pending: PendingStart | undefined;
  let failed = false;
  let acquiring = false;
  let deferredFailureReason: string | null = null;
  function failStart(reason: string): void {
    if (failed) return;
    failed = true;
    if (pendingStarts.get(captureId) === pending) pendingStarts.delete(captureId);
    uplinkPort.close();
    pending?.worker.terminate();
    if (acquiring) {
      // Defer start-failed until acquireCaptureStream settles so Main does not grant
      // the next capture's display slot while this capture's acquisition is still in flight.
      deferredFailureReason = reason;
      return;
    }
    bridge.sendEvent({ type: "start-failed", captureId, stream, reason });
  }

  const initialMaxFps = payload.maxFps > 0 ? payload.maxFps : 60;
  const initialMaxLongSide = clampLongSide(payload.maxLongSide);

  let mediaStream: MediaStream | undefined;
  let track: MediaStreamTrack | undefined;
  let readable: ReadableStream<VideoFrame> | undefined;
  let sourceMode: "track" | "still" = payload.trackless ? "still" : "track";
  let fallbackReason: string | undefined = payload.trackless ? "screen-locked" : undefined;

  try {
    // Start the worker concurrently with acquisition. A worker error can arrive
    // while the source is still pending; dispose of any late tracks below.
    const worker = new Worker(workerUrl);
    pending = { uplinkPort, worker };
    worker.onerror = (error) => failStart(workerErrorReason(error));
    worker.onmessageerror = () => failStart("worker-message-error");
    pendingStarts.set(captureId, pending);

    if (!payload.trackless) {
      acquiring = true;
      try {
        mediaStream = await acquireCaptureStream({
          ...(payload.mediaSourceId !== undefined ? { mediaSourceId: payload.mediaSourceId } : {}),
          maxFps: initialMaxFps,
          maxLongSide: initialMaxLongSide,
          isCancelled: () => failed || pendingStarts.get(captureId) !== pending,
        });
      } catch (error) {
        if (failed || pendingStarts.get(captureId) !== pending) {
          throw new Error(deferredFailureReason ?? "capture-cancelled-during-acquire");
        }
        if (isSourceUnavailableError(error)) {
          sourceMode = "still";
          fallbackReason = reasonOf(error);
        } else {
          throw error;
        }
      } finally {
        acquiring = false;
      }
    }

    // Only acknowledge cancellation/worker failure once capture acquisition has settled. Main can
    // grant the next request once this capture can no longer ask for a frame.
    if (failed || pendingStarts.get(captureId) !== pending) {
      throw new Error(deferredFailureReason ?? "capture-cancelled-during-acquire");
    }
    pendingStarts.delete(captureId);

    if (sourceMode === "track") {
      track = mediaStream?.getVideoTracks()[0];
      if (!track) throw new Error("getDisplayMedia returned no video track");
      const processor = new MediaStreamTrackProcessor({ track });
      readable = processor.readable;
    }

    const session: ActiveSession = {
      stream,
      worker,
      mediaStream: undefined,
      track: undefined,
      sourceGen: 0,
      swapping: false,
      started: false,
      sourceMode,
      maxFps: initialMaxFps,
      maxLongSide: initialMaxLongSide,
      fallbackReason,
    };
    sessions.set(captureId, session);
    if (mediaStream && track) {
      attachTrack(captureId, session, mediaStream, track);
    }

    worker.onerror = (error) => stopSession(captureId, workerErrorReason(error));
    worker.onmessageerror = () => stopSession(captureId, "worker-message-error");

    worker.onmessage = (event) => {
      const msg = event.data as Record<string, unknown> | null;
      if (sessions.get(captureId) !== session || msg?.captureId !== captureId) return;
      if (msg.type === "started" && !session.started) {
        session.started = true;
        bridge.sendEvent({
          type: "started",
          captureId,
          stream,
          ...(session.sourceMode === "still"
            ? {
                sourceMode: "still",
                ...(session.fallbackReason !== undefined ? { reason: session.fallbackReason } : {}),
              }
            : {}),
        });
      } else if (msg.type === "picture" && session.started) {
        bridge.sendEvent({ type: "picture", captureId, stream, owed: msg.owed === true });
      } else if (msg.type === "source-ended") {
        handleSourceLost(
          captureId,
          session,
          null,
          typeof msg.reason === "string" ? msg.reason : "track-ended",
          false,
        );
      } else if (msg.type === "capture-rate" && typeof msg.maxFps === "number") {
        session.maxFps = msg.maxFps > 0 ? msg.maxFps : session.maxFps;
        if (typeof msg.maxLongSide === "number" && msg.maxLongSide > 0) {
          session.maxLongSide = clampLongSide(msg.maxLongSide);
        }
        const activeTrack = session.track;
        if (!activeTrack) return;
        // Constraints replace the track's whole set; keep width/height unconstrained so
        // VideoTrackAdapter never distorts aspect ratio.
        void activeTrack
          .applyConstraints(captureConstraints(session.maxFps))
          .catch((error: unknown) => {
            if (sessions.get(captureId) !== session) return;
            bridge.sendEvent({
              type: "diagnostic",
              kind: "constraints-failed",
              captureId,
              stream,
              reason: reasonOf(error),
            });
          });
      } else if (msg.type === "diagnostic" && typeof msg.kind === "string") {
        bridge.sendEvent({ ...msg, captureId, stream });
      } else if (msg.type === "fatal") {
        stopSession(captureId, typeof msg.reason === "string" ? msg.reason : "worker-fatal");
      }
    };

    const workerStartMessage = {
      type: "start",
      captureId: payload.captureId,
      stream: payload.stream,
      epoch: payload.epoch,
      maxLongSide: payload.maxLongSide,
      maxBitrateBps: payload.maxBitrateBps,
      maxFps: payload.maxFps,
      config: payload.config,
      ...(cachedCodec ? { cachedCodec } : {}),
      ...(readable ? { readable } : {}),
      uplinkPort,
    };
    const transferables: Transferable[] = readable
      ? [readable as unknown as Transferable, uplinkPort]
      : [uplinkPort];
    worker.postMessage(workerStartMessage, transferables);
  } catch (error) {
    const reason = reasonOf(error);
    if (pending && sessions.get(captureId)?.worker === pending.worker) {
      uplinkPort.close();
      stopSession(captureId, reason);
    } else {
      stopMediaTracks(mediaStream);
      if (deferredFailureReason !== null) {
        const failure = deferredFailureReason;
        deferredFailureReason = null;
        bridge.sendEvent({ type: "start-failed", captureId, stream, reason: failure });
      } else {
        failStart(reason);
      }
    }
  }
}

async function handleSwapSource(payload: SwapSourcePayload): Promise<void> {
  const { captureId } = payload;
  const session = sessions.get(captureId);
  if (!session || !session.started) {
    bridge.sendEvent({
      type: "source-swap-failed",
      captureId,
      stream: session?.stream ?? 0,
      reason: "session-unavailable",
    });
    return;
  }
  if (session.swapping) {
    bridge.sendEvent({
      type: "source-swap-failed",
      captureId,
      stream: session.stream,
      reason: "swap-already-in-progress",
    });
    return;
  }

  session.swapping = true;
  let mediaStream: MediaStream | undefined;
  try {
    const maxFps = session.maxFps || payload.maxFps;
    const maxLongSide = session.maxLongSide || payload.maxLongSide;
    mediaStream = await acquireCaptureStream({
      ...(payload.mediaSourceId !== undefined ? { mediaSourceId: payload.mediaSourceId } : {}),
      maxFps,
      maxLongSide,
    });
    if (sessions.get(captureId) !== session) {
      stopMediaTracks(mediaStream);
      bridge.sendEvent({
        type: "source-swap-failed",
        captureId,
        stream: session.stream,
        reason: "capture-stopped-during-swap",
      });
      return;
    }
    const track = mediaStream.getVideoTracks()[0];
    if (!track) throw new Error("Capture returned no video track");
    const processor = new MediaStreamTrackProcessor({ track });
    attachTrack(captureId, session, mediaStream, track);
    session.worker.postMessage({ type: "swap-source", captureId, readable: processor.readable }, [
      processor.readable as unknown as Transferable,
    ]);
    bridge.sendEvent({ type: "source-ready", captureId, stream: session.stream });
  } catch (error) {
    stopMediaTracks(mediaStream);
    bridge.sendEvent({
      type: "source-swap-failed",
      captureId,
      stream: session.stream,
      reason: reasonOf(error),
    });
  } finally {
    session.swapping = false;
  }
}

window.addEventListener("message", (event) => {
  if (event.source !== window || event.origin !== window.location.origin) return;
  const data = event.data as { type?: unknown; payload?: MessagePayload } | null;
  if (data?.type !== "opensteer-media-encoder:message") return;
  const message = data.payload;
  if (!message || typeof message !== "object") return;

  const { captureId } = message;
  if (message.type === "start") {
    const uplinkPort = event.ports[0];
    if (uplinkPort) void handleStart(message, uplinkPort);
  } else if (message.type === "swap-source") {
    void handleSwapSource(message);
  } else if (message.type === "stop") {
    const pending = pendingStarts.get(captureId);
    pendingStarts.delete(captureId);
    pending?.uplinkPort.close();
    stopSession(captureId);
  } else if (message.type === "update-config" || message.type === "still") {
    const session = sessions.get(captureId);
    if (!session?.started) return;
    try {
      if (
        message.type === "still" &&
        message.jpeg instanceof Uint8Array &&
        message.jpeg.buffer instanceof ArrayBuffer &&
        message.jpeg.byteOffset === 0 &&
        message.jpeg.byteLength === message.jpeg.buffer.byteLength
      ) {
        session.worker.postMessage(message, [message.jpeg.buffer]);
      } else {
        session.worker.postMessage(message);
      }
    } catch (error) {
      stopSession(captureId, reasonOf(error));
    }
  }
});

bridge.sendEvent({ type: "ready" });
