/**
 * Dedicated per-stream Web Worker for Electron GPU tab capture -> hardware H.264.
 *
 * Runs completely off the encoder window's main thread and pipes 40-byte
 * `media-wire` binary records directly over a `MessagePort` to the Runner
 * `utilityProcess` (`MediaUplink`), bypassing Desktop Main and the local
 * Runtime WebSocket entirely.
 *
 * Key invariants:
 * - Pre-encode credit + single-slot `PendingSample<VideoFrame>`: NEVER drops an
 *   encoded H.264 frame, so the reference chain never breaks under load.
 * - Single serialized encode path: never runs concurrent `isConfigSupported`
 *   probes or creates duplicate `VideoEncoder` instances.
 * - Strictly monotonic wire epoch `(sessionGen << 16) | localEpoch` owned by
 *   this worker, decoupled from `#hostConfigSeq` so geometry updates and
 *   dimension changes never collide or drop alternate resizes.
 * - `CONFIG` is posted with the first IDR of its epoch, never at submit: an encode that a
 *   resize, a recovery or an error supersedes leaves no orphaned `CONFIG` behind, and an
 *   epoch that carried no frame is reused.
 * - Strictly monotonic frame timestamps on every re-encode (`REFINE`, `KEYREQ`,
 *   `RATE`) so VideoToolbox never rejects repeated timestamps.
 * - Single allocation + single `chunk.copyTo(buf.subarray(40))` transferred
 *   zero-copy over the `MessagePort`.
 * - Zero 4K CPU JPEGs: crisp static text is achieved via hardware H.264 `REFINE`
 *   deltas in a bounded burst after quiescence; small <=640 px `POSTER`
 *   thumbnails are emitted off-main-thread on settle/stop for `TabStills`.
 * - Always keeps its last picture: a keyframe request re-encodes it as an IDR at
 *   once. It reports `{ type: "picture", owed }` when it has no current picture to
 *   give and when it delivered one; the `TabStream` escalates in between, and a
 *   still it pushes is decoded here and becomes the picture, so viewers only ever
 *   see H.264.
 */

import {
  MEDIA_BROWSER_WARM_FPS,
  MEDIA_FRAME_HEADER_BYTES,
  MEDIA_MAX_FRAME_PAYLOAD_BYTES,
  MediaCodec,
  MediaCredit,
  MediaFrameFlags,
  MediaPosterMime,
  MediaRatePlan,
  MediaRecordType,
  PendingSample,
  decodeMediaRecord,
  encodeControlRecord,
  encodePosterRecord,
  motionFirstLongSide,
  writeFrameHeaderInto,
} from "@opensteer/media";

interface PageConfigPayload {
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly deviceScaleFactor: number;
  readonly geometryRevision: number;
  readonly captureRevision?: number;
  readonly crop?: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
}

interface CachedCodecPayload {
  readonly codec: string;
  readonly hardwareAcceleration: HardwareAcceleration;
  readonly bitrateMode?: VideoEncoderBitrateMode;
}

type WorkerInbound =
  | {
      readonly type: "start";
      readonly captureId: number;
      readonly stream: number;
      /** Strictly monotonic session generation from TabStream (occupies upper 16 bits of wire epoch). */
      readonly epoch: number;
      readonly maxLongSide: number;
      readonly maxBitrateBps: number;
      readonly maxFps: number;
      readonly config: PageConfigPayload;
      readonly cachedCodec?: CachedCodecPayload;
      readonly readable?: ReadableStream<VideoFrame>;
      readonly uplinkPort: MessagePort;
    }
  | {
      readonly type: "swap-source";
      readonly captureId: number;
      readonly readable: ReadableStream<VideoFrame>;
    }
  | {
      readonly type: "detach-source";
      readonly captureId: number;
    }
  | {
      readonly type: "update-config";
      readonly captureId: number;
      /** Monotonic config sequence from TabStream (decoupled from wire epoch). */
      readonly epoch: number;
      readonly config: PageConfigPayload;
    }
  | {
      readonly type: "still";
      readonly captureId: number;
      readonly jpeg: Uint8Array<ArrayBuffer>;
      readonly forceKey?: boolean;
    }
  | {
      readonly type: "stop";
      readonly captureId: number;
    };

interface PendingEncodeMeta {
  readonly epoch: number;
  /** The geometry this frame was submitted under; superseded once it is no longer current. */
  readonly config: PageConfigPayload;
  readonly keyFrame: boolean;
  readonly refineGeneration: number | null;
  readonly width: number;
  readonly height: number;
  readonly submittedAtMs: number;
}

type EncoderCreationReason = "initial" | "dimension-change" | "recovery";

const H264_CODEC_CANDIDATES = [
  "avc1.640033",
  "avc1.64002a",
  "avc1.4d4028",
  "avc1.42e033",
  "avc1.42e028",
] as const;
const H264_ACCEL_CANDIDATES = ["prefer-hardware", "no-preference"] as const;
const H264_SOFTWARE_ACCEL_CANDIDATES = ["prefer-software", "no-preference"] as const;
const REFINE_DELAYS_MS = [100, 250, 600, 1200] as const;
const POSTER_QUIESCENCE_MS = REFINE_DELAYS_MS[REFINE_DELAYS_MS.length - 1]!;
const POSTER_MAX_LONG_SIDE = 640;
const RESIZE_EXPECTED_SIZE_TIMEOUT_MS = 150;
const CAPTURE_RATE_HYSTERESIS_MS = 500;
const MIN_REENCODE_DELTA_US = 16_667;
const MAX_REENCODE_DELTA_US = 1_000_000;
const ENCODER_FIRST_FRAME_STALL_MS = 3_000;
const ENCODER_STALL_WATCHDOG_MS = 1_200;
const ENCODER_WATCHDOG_INTERVAL_MS = 400;
const ENCODER_LIVE_CONFIGURE_INTERVAL_MS = 1_000;
const ENCODER_RECOVERY_WINDOW_MS = 30_000;
const ENCODER_SOFTWARE_FALLBACK_AFTER = 2;
const ENCODER_MAX_RECOVERIES = 3;
const SOFTWARE_MAX_LONG_SIDE = 1_600;
const SOFTWARE_MAX_FPS = 30;
const UPLINK_UPSCALE_HOLD_MS = 2_000;
const UPLINK_UPSCALE_HEADROOM = 1.15;
const SOURCE_SCALE_SETTLE_MS = 1_500;
const SOURCE_SCALE_MIN_FRAMES = 2;
const ASPECT_RATIO_TOLERANCE = 0.02;
const CHURN_WINDOW_MS = 5_000;
const CHURN_ENCODER_RECREATIONS = 3;
const CHURN_KEY_REQUESTS = 4;
const CHURN_REPORT_INTERVAL_MS = 30_000;
/** An IDR this small for its raster holds a flat picture: text or images cost far more. */
const BLANK_IDR_MAX_BYTES_PER_PIXEL = 0.002;

export class StreamEncoderWorker {
  readonly captureId: number;
  readonly #stream: number;
  readonly #sessionGen: number;
  readonly #uplinkPort: MessagePort;
  readonly #credit = new MediaCredit();
  readonly #pending = new PendingSample<VideoFrame>((frame) => frame.close());
  readonly #ratePlan: MediaRatePlan;
  readonly #pendingEncodeMeta = new Map<number, PendingEncodeMeta>();
  #recoveryTimestamps: number[] = [];

  #hostConfigSeq = 0;
  #localEpoch = 1;
  #config: PageConfigPayload;
  #maxLongSide: number;
  #hostMaxFps: number;
  #sequence = 0;
  #currentKeySequence = 0;
  #needsKey = true;
  /** Completion-based IDR obligation: cleared only once a valid current-geometry IDR actually emits. */
  #keyFrameObligation = true;
  /** Output reference chain is broken (dropped chunk/IDR); suppress deltas until a key emits. */
  #outputNeedsKey = true;
  #submitting = false;
  #configSentEpoch = 0;
  #codecString: string | null = null;
  #hardwareAcceleration: HardwareAcceleration = "prefer-hardware";
  #bitrateMode: VideoEncoderBitrateMode | undefined = undefined;
  // Neither a cache hit nor a successful capability probe proves configure() worked.
  #usedCachedCodec = false;
  readonly #failedCodecs = new Set<string>();
  #probeConfig = "";
  #softwarePinned = false;
  #encoder: VideoEncoder | null = null;
  #encoderWidth = 0;
  #encoderHeight = 0;
  #encoderBitrate = 0;
  #encoderFps = 0;
  #encoderHasProduced = false;
  #needsEncoderReset = false;
  #lastLiveConfigureMs = -Infinity;
  #encoding = false;
  #lastEncodedTimestamp = -1;
  #lastSubmittedPerfUs = -Infinity;
  /** The last picture; it shows the page as it is now unless a resize made it `#stale`. */
  #retainedFrame: VideoFrame | null = null;
  #stale = false;
  #expectedCaptureSize: { readonly width: number; readonly height: number } | null = null;
  #rejectedStaleSourceSizes: Array<{ readonly width: number; readonly height: number }> = [];
  #expectedCaptureDeadlineMs = 0;
  /** Debounced raw live-track capture size so transient Chromium HiDPI AutoScaler flips do not restart the encoder. */
  #stableSourceSize: { readonly width: number; readonly height: number } | null = null;
  #pendingSourceSize: {
    readonly width: number;
    readonly height: number;
    readonly sinceMs: number;
    frames: number;
  } | null = null;
  /** What this worker last told the TabStream; a session starts owing its first picture. */
  #owed = true;
  #cadenceTimer: ReturnType<typeof setTimeout> | null = null;
  #refineTimer: ReturnType<typeof setTimeout> | null = null;
  #refineTimerDueAtMs = Infinity;
  #lastActivityMs = -Infinity;
  #refineStep = 0;
  #refineConverged = false;
  #refineDeferred = false;
  #refineGeneration = 0;
  #posterEmittedForEpoch = 0;
  #posterInFlight = false;
  #posterCanvas: OffscreenCanvas | null = null;
  #posterCtx: OffscreenCanvasRenderingContext2D | null = null;
  #watchdogTimer: ReturnType<typeof setInterval> | null = null;
  #reader: ReadableStreamDefaultReader<VideoFrame> | null = null;
  #sourceGen = 0;
  #closed = false;
  #minFrameIntervalMs = 0;
  #lastSubmittedMs = -Infinity;
  /** The frame rate the encoder page caps capture at. */
  #captureFps: number;
  #lastCaptureRateSyncMs = -Infinity;
  #captureRateTimer: ReturnType<typeof setTimeout> | null = null;
  /** Producer-side uplink shrink hysteresis state so uplink oscillation does not flap rungs. */
  #uplinkLongSide: number | null = null;
  #uplinkLastShrinkMs = -Infinity;
  /** Structural counters for this session, reported only when a burst makes them interesting. */
  readonly #encoderCreations: Record<EncoderCreationReason, number> = {
    initial: 0,
    "dimension-change": 0,
    recovery: 0,
  };
  #keyRequests = 0;
  #idrs = 0;
  #blankIdrs = 0;
  readonly #recentRecreations: number[] = [];
  readonly #recentKeyRequests: number[] = [];
  #lastChurnReportMs = -Infinity;

  constructor(msg: Extract<WorkerInbound, { type: "start" }>) {
    this.captureId = msg.captureId;
    this.#stream = msg.stream;
    this.#sessionGen = Math.max(1, msg.epoch & 0xffff);
    this.#config = msg.config;
    this.#maxLongSide = clampLongSide(msg.maxLongSide);
    this.#hostMaxFps = msg.maxFps > 0 ? msg.maxFps : 60;
    this.#uplinkPort = msg.uplinkPort;
    this.#ratePlan = new MediaRatePlan(msg.maxFps, msg.maxBitrateBps);
    this.#minFrameIntervalMs = msg.maxFps > 0 ? 1000 / msg.maxFps : 0;
    this.#captureFps = this.#hostMaxFps;
    if (msg.cachedCodec) {
      this.#codecString = msg.cachedCodec.codec;
      this.#hardwareAcceleration = msg.cachedCodec.hardwareAcceleration;
      this.#bitrateMode = msg.cachedCodec.bitrateMode;
      this.#usedCachedCodec = true;
    }

    this.#uplinkPort.onmessage = (event) => this.#onHostRecord(event.data);
    this.#uplinkPort.onmessageerror = () => this.#fail("uplink-port-error");
    this.#uplinkPort.addEventListener?.("close", () => this.#fail("uplink-port-closed"));
    this.#uplinkPort.start();

    this.#sendControl(
      encodeControlRecord({
        type: MediaRecordType.OPEN,
        stream: this.#stream,
        body: { codec: MediaCodec.H264_ANNEX_B },
      }),
    );

    this.#notify({ type: "started" });
    if (msg.readable) {
      this.#attachReadable(msg.readable);
    }
  }

  get #wireEpoch(): number {
    return (((this.#sessionGen & 0xffff) << 16) | (this.#localEpoch & 0xffff)) >>> 0;
  }

  /** Starts a new epoch, or keeps the current one when no frame was ever sent on it. */
  #renewEpoch(): void {
    this.#needsKey = true;
    this.#keyFrameObligation = true;
    this.#outputNeedsKey = true;
    if (this.#sequence === 0) return;
    if (this.#localEpoch >= 0xffff) {
      this.#fail("epoch-wrap");
      return;
    }
    this.#localEpoch += 1;
    this.#sequence = 0;
    this.#currentKeySequence = 0;
  }

  updateConfig(configSeq: number, config: PageConfigPayload): void {
    if (this.#closed || configSeq <= this.#hostConfigSeq) return;
    this.#hostConfigSeq = configSeq;
    this.#pendingSourceSize = null;
    const previousConfig = this.#config;
    const previous = captureSize(previousConfig);
    const staleSizes: Array<{ readonly width: number; readonly height: number }> = [];
    if (previous.width > 0 && previous.height > 0) staleSizes.push(previous);
    if (
      this.#stableSourceSize &&
      (this.#stableSourceSize.width !== previous.width ||
        this.#stableSourceSize.height !== previous.height)
    ) {
      staleSizes.push(this.#stableSourceSize);
    }
    this.#config = config;
    this.#renewEpoch();
    if (this.#closed) return;
    const expected = captureSize(config);
    // H.264 codes even sides: a change that rounds away keeps the encoder and its source size.
    const sizeChanged = !sameCodedSize(
      previous.width,
      previous.height,
      expected.width,
      expected.height,
    );
    const retained = this.#retainedFrame;
    const retainedWidth = retained ? retained.displayWidth || retained.codedWidth : 0;
    const retainedHeight = retained ? retained.displayHeight || retained.codedHeight : 0;
    // Chromium may already have delivered the post-resize frame before captureRevision settled.
    const retainedMatches =
      sizeChanged &&
      retained !== null &&
      matchesExpectedCaptureSize(
        retainedWidth,
        retainedHeight,
        expected,
        Math.max(2_560, this.#maxLongSide),
        staleSizes,
      );
    if (previousConfig.geometryRevision !== config.geometryRevision) {
      // A new geometry revision (a navigation, a scale change) outdates the picture even at the
      // same size: re-encoding it would show the previous document as the current one.
      this.#stale = true;
    } else if (sizeChanged) {
      this.#stale = !retainedMatches;
    }
    if (sizeChanged) {
      this.#stableSourceSize = retainedMatches
        ? { width: retainedWidth, height: retainedHeight }
        : null;
    }
    if (this.#stale && sizeChanged && expected.width > 0 && expected.height > 0) {
      this.#expectedCaptureSize = expected;
      this.#rejectedStaleSourceSizes = staleSizes;
      this.#expectedCaptureDeadlineMs = performance.now() + RESIZE_EXPECTED_SIZE_TIMEOUT_MS;
    } else if (sizeChanged) {
      this.#expectedCaptureSize = null;
      this.#rejectedStaleSourceSizes = [];
      this.#expectedCaptureDeadlineMs = 0;
    }
    if (this.#stale) {
      // Never stamp the new geometry onto a pre-resize picture: the next real frame or a
      // pushed still replaces it.
      this.#pending.clear();
      this.#syncWatchdog();
      this.#clearRefineTimer();
      this.#clearCadenceTimer();
    }
    this.#keyframe();
  }

  /**
   * Decodes a still of the page as it is now; it becomes the picture, sent as an IDR when
   * `forceKey` is true (owed picture / initial still) or as a normal delta when pumped during
   * trackless lock-screen mode. Drops stills overtaken by a config change or a restored live track.
   */
  async pushStill(jpeg: Uint8Array<ArrayBuffer>, forceKey = true): Promise<void> {
    const configSeq = this.#hostConfigSeq;
    const sourceGen = this.#sourceGen;
    let frame: VideoFrame;
    try {
      const bitmap = await createImageBitmap(new Blob([jpeg], { type: "image/jpeg" }));
      try {
        frame = new VideoFrame(bitmap, { timestamp: Math.round(performance.now() * 1_000) });
      } finally {
        bitmap.close();
      }
    } catch {
      // The TabStream takes another.
      return;
    }
    if (this.#closed || this.#hostConfigSeq !== configSeq || this.#sourceGen !== sourceGen) {
      // A resize/navigation or a restored live capture track overtook this decode.
      frame.close();
      return;
    }
    if (forceKey) this.#needsKey = true;
    this.#onSourceFrame(frame, true);
  }

  /** Replaces the active capture track stream without tearing down the worker or uplink. */
  swapSource(readable: ReadableStream<VideoFrame>): void {
    if (this.#closed) {
      void readable.cancel().catch(() => undefined);
      return;
    }
    this.#attachReadable(readable);
  }

  /** Detaches the current capture track stream while staying alive in trackless still mode. */
  detachSource(): void {
    if (this.#closed) return;
    this.#sourceGen += 1;
    const previous = this.#reader;
    this.#reader = null;
    if (previous) {
      void previous.cancel().catch(() => undefined);
    }
  }

  async stop(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#sourceGen += 1;
    this.#clearTimers();
    try {
      // Older Hosts still call keepTabPoster for browser posters, including sleep transitions.
      await this.#emitPosterIfNeeded(true);
    } catch {
      // Best-effort final thumbnail.
    }
    this.#pending.clear();
    this.#pendingEncodeMeta.clear();
    this.#retainedFrame?.close();
    this.#retainedFrame = null;
    this.#posterCanvas = null;
    this.#posterCtx = null;
    try {
      await this.#reader?.cancel();
    } catch {
      // Ignore reader cancel errors.
    }
    this.#reader = null;
    if (this.#encoder) {
      try {
        this.#encoder.close();
      } catch {
        // Ignore close errors.
      }
      this.#encoder = null;
    }
    try {
      this.#uplinkPort.close();
    } catch {
      // Ignore close errors.
    }
  }

  #attachReadable(readable: ReadableStream<VideoFrame>): void {
    const gen = ++this.#sourceGen;
    const previous = this.#reader;
    const reader = readable.getReader();
    this.#reader = reader;
    if (previous) {
      void previous.cancel().catch(() => undefined);
    }
    void this.#pumpReadable(reader, gen);
  }

  async #pumpReadable(reader: ReadableStreamDefaultReader<VideoFrame>, gen: number): Promise<void> {
    try {
      while (!this.#closed && this.#sourceGen === gen) {
        const { value: frame, done } = await reader.read();
        if (done || !frame) break;
        if (this.#closed || this.#sourceGen !== gen) {
          frame.close();
          break;
        }
        this.#onSourceFrame(frame);
      }
      if (!this.#closed && this.#sourceGen === gen) {
        this.#reader = null;
        this.#notify({ type: "source-ended", reason: "track-ended" });
      }
    } catch (error) {
      if (!this.#closed && this.#sourceGen === gen) {
        this.#reader = null;
        this.#notify({
          type: "source-ended",
          reason: error instanceof Error ? error.message : "capture-read-failed",
        });
      }
    }
  }

  #onSourceFrame(frame: VideoFrame, fromStill = false): void {
    const rawW = frame.displayWidth || frame.codedWidth;
    const rawH = frame.displayHeight || frame.codedHeight;
    if (this.#expectedCaptureSize !== null) {
      const expected = this.#expectedCaptureSize;
      const captureBound = Math.max(2_560, this.#maxLongSide);
      const matchesExpected = matchesExpectedCaptureSize(
        rawW,
        rawH,
        expected,
        captureBound,
        this.#rejectedStaleSourceSizes,
      );
      if (matchesExpected || performance.now() >= this.#expectedCaptureDeadlineMs) {
        this.#expectedCaptureSize = null;
        this.#rejectedStaleSourceSizes = [];
        this.#expectedCaptureDeadlineMs = 0;
      } else if (!fromStill) {
        frame.close();
        return;
      }
    }

    if (rawW >= 2 && rawH >= 2) {
      this.#observeSourceSize(rawW, rawH, fromStill);
    }

    // Update single retained frame (cloning keeps zero-copy GPU handle reference!).
    try {
      const clone = frame.clone();
      this.#retainedFrame?.close();
      this.#retainedFrame = clone;
      this.#stale = false;
    } catch {
      // If clone fails, proceed with direct frame.
    }

    // Host reserves the 1 fps browser RATE for viewerless linger. Keep sampling the
    // track so rejoin can request the latest picture without restarting capture.
    if (this.#warm) {
      this.#settleWarmPicture();
      frame.close();
      return;
    }
    this.#pending.replace(frame);
    this.#tryEncodeNext();
    this.#syncWatchdog();
    this.#restartRefine();
  }

  #tryEncodeNext(force = false): void {
    if (this.#closed || this.#encoding || !this.#pending.hasPending) return;
    const now = performance.now();
    if (
      !force &&
      !this.#needsKey &&
      Number.isFinite(this.#lastSubmittedMs) &&
      this.#minFrameIntervalMs > 0
    ) {
      const elapsed = now - this.#lastSubmittedMs;
      // Match MacWindowVideo's cadence slack (up to half a 60 Hz frame / 25% of interval)
      // so slight Viz IPC jitter never delays the next vsync into a setTimeout bubble.
      const slackMs = Math.min(this.#minFrameIntervalMs * 0.25, 1_000 / 120);
      const minGapMs = Math.max(0, this.#minFrameIntervalMs - slackMs);
      if (elapsed < minGapMs) {
        const cadenceWaitMs = Math.max(1, Math.ceil(this.#minFrameIntervalMs - elapsed));
        this.#armCadenceTimer(cadenceWaitMs);
        return;
      }
    }
    this.#clearCadenceTimer();
    const queueSize = this.#encoder?.encodeQueueSize ?? 0;
    if (queueSize >= 2 && this.#shouldDrainForLiveConfigure(now)) {
      // Pause new submissions only when the encoder queue is already deep (>= 2) so a waiting
      // bitrate/fps reconfigure applies promptly without introducing a full-drain bubble.
      return;
    }
    if (!this.#credit.canEncode(now, queueSize)) return;

    const frame = this.#pending.take();
    if (!frame) return;
    this.#startEncode(frame);
    this.#syncWatchdog();
  }

  #startEncode(frame: VideoFrame, refineGeneration: number | null = null): void {
    // Fast synchronous path on steady-state configured encoders: zero Promise/microtask overhead per 60 fps frame.
    if (this.#tryEncodeSync(frame, refineGeneration)) {
      if (this.#closed) return;
      if (this.#pending.hasPending) {
        this.#tryEncodeNext();
      } else {
        this.#resumeDeferredRefine();
      }
      return;
    }
    this.#encoding = true;
    void this.#encodeFrame(frame, refineGeneration).finally(() => {
      this.#encoding = false;
      if (this.#closed) return;
      if (this.#pending.hasPending) {
        this.#tryEncodeNext();
      } else {
        this.#resumeDeferredRefine();
      }
    });
  }

  #tryEncodeSync(frame: VideoFrame, refineGeneration: number | null): boolean {
    if (
      this.#closed ||
      this.#needsEncoderReset ||
      !this.#encoder ||
      this.#encoder.state !== "configured" ||
      !this.#codecString
    ) {
      return false;
    }
    const rawW = frame.displayWidth || frame.codedWidth;
    const rawH = frame.displayHeight || frame.codedHeight;
    if (rawW < 2 || rawH < 2) {
      frame.close();
      return true;
    }
    const { width, height } = this.#outputSize(rawW, rawH);
    if (width < 2 || height < 2) {
      frame.close();
      return true;
    }
    if (this.#encoderWidth !== width || this.#encoderHeight !== height) {
      return false;
    }
    let encodedFrame: VideoFrame | null = null;
    try {
      const rawPlan = this.#ratePlan.plan(width, height);
      const fps = this.#softwarePinned ? Math.min(rawPlan.fps, SOFTWARE_MAX_FPS) : rawPlan.fps;
      this.#minFrameIntervalMs = fps > 0 ? 1000 / fps : 0;
      if (!this.#maybeLiveConfigure(width, height)) return true;
      if (this.#closed || !this.#encoder || this.#stale) return true;
      encodedFrame = this.#submitToEncoder(frame, width, height, refineGeneration);
    } catch (error) {
      this.#failEncode(error);
    } finally {
      encodedFrame?.close();
      frame.close();
    }
    return true;
  }

  #maybeLiveConfigure(width: number, height: number): boolean {
    if (!this.#encoder || !this.#codecString) return false;
    const now = performance.now();
    const due = this.#liveConfigureDue(width, height, now);
    if (!due || this.#encoder.encodeQueueSize >= 2) return true;
    this.#encoderBitrate = due.bitrateBps;
    this.#encoderFps = due.fps;
    this.#lastLiveConfigureMs = now;
    try {
      this.#encoder.configure(
        this.#buildEncoderConfig(
          this.#codecString,
          width,
          height,
          due.bitrateBps,
          due.fps,
          this.#hardwareAcceleration,
          this.#bitrateMode,
        ),
      );
    } catch (configureError) {
      this.#recoverEncoder(
        configureError instanceof Error ? configureError.message : "encoder-configure-failed",
        0,
      );
      return false;
    }
    this.#syncCaptureConstraints();
    return true;
  }

  #submitToEncoder(
    frame: VideoFrame,
    width: number,
    height: number,
    refineGeneration: number | null,
  ): VideoFrame | null {
    const encoder = this.#encoder;
    if (!encoder) return null;
    const ts = this.#nextTimestamp(frame.timestamp);
    let encodedFrame: VideoFrame | null = null;
    let targetFrame: VideoFrame;
    if (frame.timestamp === ts) {
      targetFrame = frame;
    } else {
      encodedFrame = new VideoFrame(frame, { timestamp: ts });
      targetFrame = encodedFrame;
    }

    const keyFrame = this.#needsKey;
    this.#needsKey = false;
    if (keyFrame) this.#keyFrameObligation = true;
    const submittedAtMs = performance.now();
    this.#lastSubmittedMs = submittedAtMs;
    this.#pendingEncodeMeta.set(ts, {
      epoch: this.#wireEpoch,
      config: this.#config,
      keyFrame,
      refineGeneration: keyFrame ? null : refineGeneration,
      width,
      height,
      submittedAtMs,
    });
    this.#syncWatchdog();
    this.#submitting = true;
    try {
      encoder.encode(targetFrame, { keyFrame });
    } catch (encodeError) {
      this.#pendingEncodeMeta.delete(ts);
      this.#recoverEncoder(encodeError instanceof Error ? encodeError.message : "encode-failed", 0);
    } finally {
      this.#submitting = false;
    }
    return encodedFrame;
  }

  #nextTimestamp(preferredMicros: number): number {
    const nowPerfUs = Math.round(performance.now() * 1_000);
    const candidate =
      Number.isFinite(preferredMicros) && preferredMicros >= 0
        ? Math.round(preferredMicros)
        : nowPerfUs;
    let next: number;
    if (candidate > this.#lastEncodedTimestamp) {
      next = candidate;
    } else {
      const elapsedUs = Number.isFinite(this.#lastSubmittedPerfUs)
        ? nowPerfUs - this.#lastSubmittedPerfUs
        : MIN_REENCODE_DELTA_US;
      const clampedUs = Math.max(MIN_REENCODE_DELTA_US, Math.min(MAX_REENCODE_DELTA_US, elapsedUs));
      next = Math.max(0, this.#lastEncodedTimestamp) + clampedUs;
    }
    this.#lastEncodedTimestamp = next;
    this.#lastSubmittedPerfUs = nowPerfUs;
    return next;
  }

  async #encodeFrame(frame: VideoFrame, refineGeneration: number | null): Promise<void> {
    let encodedFrame: VideoFrame | null = null;
    try {
      if (this.#closed) return;
      const rawW = frame.displayWidth || frame.codedWidth;
      const rawH = frame.displayHeight || frame.codedHeight;
      if (rawW < 2 || rawH < 2) return;

      const { width, height } = this.#outputSize(rawW, rawH);
      if (width < 2 || height < 2) return;

      const configSeqBefore = this.#hostConfigSeq;
      let ensured = false;
      try {
        ensured = await this.#ensureEncoder(width, height);
      } catch (ensureError) {
        this.#recoverEncoder(
          ensureError instanceof Error ? ensureError.message : "encoder-configure-failed",
          0,
        );
        return;
      }
      if (!ensured || this.#closed || this.#warm || !this.#encoder) return;
      // Never stamp a pre-resize/pre-navigation frame with a newer config epoch if updateConfig
      // arrived while #ensureEncoder awaited codec capability probes.
      if (this.#hostConfigSeq !== configSeqBefore || this.#stale) return;

      encodedFrame = this.#submitToEncoder(frame, width, height, refineGeneration);
    } catch (error) {
      this.#failEncode(error);
    } finally {
      encodedFrame?.close();
      frame.close();
    }
  }

  #desiredCaptureLongSide(): number {
    return this.#softwarePinned
      ? Math.min(this.#maxLongSide, SOFTWARE_MAX_LONG_SIDE)
      : this.#maxLongSide;
  }

  get #warm(): boolean {
    return this.#hostMaxFps === MEDIA_BROWSER_WARM_FPS;
  }

  #desiredCaptureFps(): number {
    const baseFps =
      this.#encoderWidth > 0 && this.#encoderHeight > 0
        ? this.#ratePlan.plan(this.#encoderWidth, this.#encoderHeight).fps
        : this.#hostMaxFps;
    return this.#softwarePinned ? Math.min(baseFps, SOFTWARE_MAX_FPS) : baseFps;
  }

  #effectiveMaxLongSide(rawW: number, rawH: number): number {
    const limit = this.#desiredCaptureLongSide();
    const uplinkBps = this.#ratePlan.uplink.estimate;
    const now = performance.now();
    if (uplinkBps === null) {
      if (
        this.#uplinkLongSide !== null &&
        now - this.#uplinkLastShrinkMs < UPLINK_UPSCALE_HOLD_MS
      ) {
        return Math.min(limit, this.#uplinkLongSide);
      }
      this.#uplinkLongSide = null;
      return limit;
    }
    const viewportLongSide = Math.max(this.#config.viewportWidth, this.#config.viewportHeight);
    const oneXFloor = Math.min(
      limit,
      Math.max(960, Math.min(1_600, viewportLongSide > 0 ? viewportLongSide : 1_280)),
    );
    const twoXCap =
      viewportLongSide > 0 ? Math.min(limit, Math.max(oneXFloor, viewportLongSide * 2)) : limit;
    const minFloor = Math.min(limit, 640);
    const desired = Math.min(
      limit,
      motionFirstLongSide(uplinkBps, rawW, rawH, minFloor, oneXFloor, limit, twoXCap),
    );
    const current = this.#uplinkLongSide === null ? limit : Math.min(limit, this.#uplinkLongSide);
    if (desired < current) {
      this.#uplinkLongSide = desired;
      this.#uplinkLastShrinkMs = now;
      return desired;
    }
    if (desired > current) {
      if (now - this.#uplinkLastShrinkMs < UPLINK_UPSCALE_HOLD_MS) return current;
      const withHeadroom = Math.min(
        limit,
        motionFirstLongSide(
          Math.floor(uplinkBps / UPLINK_UPSCALE_HEADROOM),
          rawW,
          rawH,
          minFloor,
          oneXFloor,
          limit,
          twoXCap,
        ),
      );
      if (withHeadroom <= current) return current;
      this.#uplinkLongSide = withHeadroom >= limit ? null : withHeadroom;
      return Math.min(limit, withHeadroom);
    }
    return current;
  }

  #syncCaptureConstraints(forceImmediate = false): void {
    if (this.#closed) return;
    const nextFps = this.#desiredCaptureFps();
    if (nextFps === this.#captureFps) {
      this.#clearCaptureRateTimer();
      return;
    }
    const now = performance.now();
    const elapsed = now - this.#lastCaptureRateSyncMs;
    if (forceImmediate || elapsed >= CAPTURE_RATE_HYSTERESIS_MS) {
      this.#clearCaptureRateTimer();
      this.#captureFps = nextFps;
      this.#lastCaptureRateSyncMs = now;
      this.#notify({ type: "capture-rate", maxFps: nextFps });
      return;
    }
    if (this.#captureRateTimer === null) {
      const waitMs = Math.max(1, Math.ceil(CAPTURE_RATE_HYSTERESIS_MS - elapsed));
      this.#captureRateTimer = setTimeout(() => {
        this.#captureRateTimer = null;
        this.#syncCaptureConstraints();
      }, waitMs);
    }
  }

  #clearCaptureRateTimer(): void {
    if (this.#captureRateTimer !== null) {
      clearTimeout(this.#captureRateTimer);
      this.#captureRateTimer = null;
    }
  }

  /**
   * Tracks the settled raw capture raster from live frames. Aspect-ratio changes apply
   * immediately; same-aspect Chromium HiDPI AutoScaler scale flips must persist before
   * updating `#stableSourceSize`, letting WebCodecs GPU-scale transient dips in-place.
   */
  #observeSourceSize(rawW: number, rawH: number, fromStill: boolean): void {
    const current = this.#stableSourceSize;
    if (fromStill) {
      if (current && !sameAspectRatio(current.width, current.height, rawW, rawH)) {
        this.#stableSourceSize = { width: rawW, height: rawH };
        this.#pendingSourceSize = null;
      }
      return;
    }
    if (!current || !sameAspectRatio(current.width, current.height, rawW, rawH)) {
      this.#stableSourceSize = { width: rawW, height: rawH };
      this.#pendingSourceSize = null;
      return;
    }
    if (sameCodedSize(rawW, rawH, current.width, current.height)) {
      this.#pendingSourceSize = null;
      return;
    }
    const now = performance.now();
    const pending = this.#pendingSourceSize;
    if (pending && Math.abs(rawW - pending.width) <= 2 && Math.abs(rawH - pending.height) <= 2) {
      pending.frames += 1;
      if (
        pending.frames >= SOURCE_SCALE_MIN_FRAMES &&
        now - pending.sinceMs >= SOURCE_SCALE_SETTLE_MS
      ) {
        this.#stableSourceSize = { width: rawW, height: rawH };
        this.#pendingSourceSize = null;
      }
    } else {
      this.#pendingSourceSize = { width: rawW, height: rawH, sinceMs: now, frames: 1 };
    }
  }

  #outputSize(rawW: number, rawH: number): { width: number; height: number } {
    const source = this.#stableSourceSize ?? { width: rawW, height: rawH };
    const scale = Math.min(
      1,
      this.#effectiveMaxLongSide(source.width, source.height) /
        Math.max(source.width, source.height),
    );
    return {
      width: evenDimension(source.width * scale),
      height: evenDimension(source.height * scale),
    };
  }

  #retainedSizeChanged(): boolean {
    const retained = this.#retainedFrame;
    if (!retained) return false;
    const rawW = retained.displayWidth || retained.codedWidth;
    const rawH = retained.displayHeight || retained.codedHeight;
    if (rawW < 2 || rawH < 2) return false;
    const { width, height } = this.#outputSize(rawW, rawH);
    return width !== this.#encoderWidth || height !== this.#encoderHeight;
  }

  #shouldDrainForLiveConfigure(now: number): boolean {
    if (this.#encoderWidth <= 0 || this.#encoderHeight <= 0) return false;
    if (this.#retainedSizeChanged()) return false;
    return this.#liveConfigureDue(this.#encoderWidth, this.#encoderHeight, now) !== null;
  }

  #liveConfigureDue(
    width: number,
    height: number,
    now: number,
  ): { readonly bitrateBps: number; readonly fps: number } | null {
    if (
      this.#needsEncoderReset ||
      !this.#encoder ||
      this.#encoder.state !== "configured" ||
      this.#encoderWidth !== width ||
      this.#encoderHeight !== height
    ) {
      return null;
    }
    const rawPlan = this.#ratePlan.plan(width, height);
    const fps = this.#softwarePinned ? Math.min(rawPlan.fps, SOFTWARE_MAX_FPS) : rawPlan.fps;
    const bitrateBps = rawPlan.bitrateBps;
    const bitrateCut = bitrateBps <= this.#encoderBitrate * 0.95;
    const severeCut = bitrateBps <= this.#encoderBitrate * 0.75;
    const bitrateRaise =
      (bitrateBps - this.#encoderBitrate) / Math.max(1, this.#encoderBitrate) >= 0.1;
    // Allow stepping all the way to the full plan ceiling (e.g. 18 -> 20 Mbps = 11.1%).
    const hitsCeiling =
      bitrateBps > this.#encoderBitrate && bitrateBps >= this.#ratePlan.ceilingBps(width, height);
    const fpsChanged = fps !== this.#encoderFps;
    if (!bitrateCut && !bitrateRaise && !hitsCeiling && !fpsChanged) return null;
    const intervalOk =
      this.#lastLiveConfigureMs === -Infinity ||
      now - this.#lastLiveConfigureMs >= ENCODER_LIVE_CONFIGURE_INTERVAL_MS;
    if (!severeCut && !intervalOk) return null;
    return { bitrateBps, fps };
  }

  #buildEncoderConfig(
    codec: string,
    width: number,
    height: number,
    bitrate: number,
    framerate: number,
    hardwareAcceleration: HardwareAcceleration,
    bitrateMode: VideoEncoderBitrateMode | undefined,
  ): VideoEncoderConfig {
    return {
      codec,
      width,
      height,
      bitrate,
      framerate,
      avc: { format: "annexb" },
      hardwareAcceleration,
      latencyMode: "realtime",
      ...(bitrateMode ? { bitrateMode } : {}),
    };
  }

  async #ensureEncoder(width: number, height: number): Promise<boolean> {
    const rawPlan = this.#ratePlan.plan(width, height);
    const fps = this.#softwarePinned ? Math.min(rawPlan.fps, SOFTWARE_MAX_FPS) : rawPlan.fps;
    const plan = { bitrateBps: rawPlan.bitrateBps, fps };
    this.#minFrameIntervalMs = plan.fps > 0 ? 1000 / plan.fps : 0;

    if (
      !this.#needsEncoderReset &&
      this.#encoder &&
      this.#encoder.state === "configured" &&
      this.#encoderWidth === width &&
      this.#encoderHeight === height
    ) {
      return this.#maybeLiveConfigure(width, height);
    }

    const probeConfig = `${width}x${height}@${plan.fps}/${plan.bitrateBps}`;
    if (this.#probeConfig !== probeConfig) {
      this.#failedCodecs.clear();
      this.#probeConfig = probeConfig;
    }
    if (!this.#codecString) {
      const accelCandidates = this.#softwarePinned
        ? H264_SOFTWARE_ACCEL_CANDIDATES
        : H264_ACCEL_CANDIDATES;
      outer: for (const accel of accelCandidates) {
        for (const candidate of H264_CODEC_CANDIDATES) {
          for (const mode of ["variable", undefined, "constant"] as const) {
            if (this.#failedCodecs.has(codecKey(candidate, accel, mode))) continue;
            try {
              const support = await VideoEncoder.isConfigSupported(
                this.#buildEncoderConfig(
                  candidate,
                  width,
                  height,
                  plan.bitrateBps,
                  plan.fps,
                  accel,
                  mode,
                ),
              );
              if (this.#closed) return false;
              if (support.supported) {
                this.#codecString = candidate;
                this.#hardwareAcceleration = accel;
                this.#bitrateMode = mode;
                break outer;
              }
            } catch {
              if (this.#closed) return false;
            }
          }
        }
      }
      if (!this.#codecString) {
        this.#fail("no-supported-h264-encoder");
        return false;
      }
    }

    const reason: EncoderCreationReason = this.#needsEncoderReset
      ? "recovery"
      : this.#encoderWidth === 0
        ? "initial"
        : "dimension-change";
    // An epoch has one coded size.
    if (
      this.#encoderWidth !== 0 &&
      (this.#encoderWidth !== width || this.#encoderHeight !== height)
    ) {
      this.#renewEpoch();
      if (this.#closed) return false;
    }

    if (this.#encoder) {
      try {
        this.#encoder.close();
      } catch {
        // Ignore.
      }
      this.#pendingEncodeMeta.clear();
      this.#syncWatchdog();
    }

    const encoder = new VideoEncoder({
      output: (chunk) => {
        if (this.#encoder !== encoder) return;
        this.#onEncodedChunk(chunk);
      },
      error: (err) => {
        if (this.#encoder !== encoder) return;
        this.#recoverEncoder(err.message || "video-encoder-error", 0);
      },
    });
    try {
      encoder.configure(
        this.#buildEncoderConfig(
          this.#codecString,
          width,
          height,
          plan.bitrateBps,
          plan.fps,
          this.#hardwareAcceleration,
          this.#bitrateMode,
        ),
      );
    } catch {
      try {
        encoder.close();
      } catch {
        // Ignore.
      }
      this.#rejectCodec();
      return this.#ensureEncoder(width, height);
    }

    this.#usedCachedCodec = true;
    this.#encoder = encoder;
    this.#encoderWidth = width;
    this.#encoderHeight = height;
    this.#encoderBitrate = plan.bitrateBps;
    this.#encoderFps = plan.fps;
    this.#encoderHasProduced = false;
    this.#needsEncoderReset = false;
    this.#lastLiveConfigureMs = -Infinity;
    this.#needsKey = true;
    this.#keyFrameObligation = true;
    this.#encoderCreations[reason] += 1;
    if (reason !== "initial") this.#noteChurn(this.#recentRecreations);
    this.#syncCaptureConstraints();
    return true;
  }

  #takeEncodeMeta(timestamp: number): {
    readonly meta: PendingEncodeMeta | undefined;
    readonly skippedCurrentKey: boolean;
  } {
    if (this.#pendingEncodeMeta.has(timestamp)) {
      const matched = this.#pendingEncodeMeta.get(timestamp)!;
      let skippedCurrentKey = false;
      for (const [key, entry] of this.#pendingEncodeMeta) {
        this.#pendingEncodeMeta.delete(key);
        if (
          key < timestamp &&
          entry.keyFrame &&
          entry.epoch === this.#wireEpoch &&
          entry.config === this.#config
        ) {
          skippedCurrentKey = true;
        }
        if (key >= timestamp) break;
      }
      return { meta: matched, skippedCurrentKey };
    }
    const first = this.#pendingEncodeMeta.entries().next();
    if (first.done) return { meta: undefined, skippedCurrentKey: false };
    if (timestamp > 0 && timestamp < first.value[0]) {
      return { meta: undefined, skippedCurrentKey: false };
    }
    this.#pendingEncodeMeta.delete(first.value[0]);
    return { meta: first.value[1], skippedCurrentKey: false };
  }

  /** An IDR of the current geometry is being encoded, so whoever asks for one is about to get it. */
  #keyFrameInFlight(): boolean {
    const epoch = this.#wireEpoch;
    for (const meta of this.#pendingEncodeMeta.values()) {
      if (meta.keyFrame && meta.epoch === epoch && meta.config === this.#config) return true;
    }
    return false;
  }

  /** Retries an unfulfilled keyframe obligation from the pending or retained picture. */
  #retryKeyFrame(): void {
    if (this.#closed || this.#keyFrameInFlight()) return;
    this.#needsKey = true;
    if (!this.#pending.hasPending && this.#retainedFrame && !this.#stale) {
      this.#queueRetainedFrame();
    }
    if (this.#submitting) {
      this.#armCadenceTimer(1);
      return;
    }
    this.#tryEncodeNext();
  }

  /** Encodes the newest withheld frame, or takes up the refinement an encode held back. */
  #encodeWithheld(): void {
    if (this.#keyFrameObligation && !this.#keyFrameInFlight()) {
      this.#retryKeyFrame();
      return;
    }
    if (this.#pending.hasPending) {
      this.#tryEncodeNext();
    } else {
      this.#resumeDeferredRefine();
    }
  }

  #onEncodedChunk(chunk: EncodedVideoChunk): void {
    const { meta, skippedCurrentKey } = this.#takeEncodeMeta(chunk.timestamp);
    this.#syncWatchdog();
    if (this.#closed) return;
    const metaIsCurrent =
      meta !== undefined && meta.epoch === this.#wireEpoch && meta.config === this.#config;
    const validCurrentKey =
      metaIsCurrent &&
      chunk.type === "key" &&
      chunk.byteLength >= 1 &&
      chunk.byteLength <= MEDIA_MAX_FRAME_PAYLOAD_BYTES;
    if (
      !validCurrentKey &&
      (skippedCurrentKey ||
        (metaIsCurrent && meta.keyFrame && (chunk.byteLength < 1 || chunk.type !== "key")))
    ) {
      this.#keyFrameObligation = true;
      if (!this.#keyFrameInFlight()) this.#needsKey = true;
    }
    if (chunk.byteLength < 1) {
      this.#encodeWithheld();
      return;
    }
    const now = performance.now();
    this.#encoderHasProduced = true;
    this.#usedCachedCodec = false;

    // Discard in-flight chunks encoded under superseded geometry so they are never stamped with
    // the newer one. A reused epoch number alone does not tell them apart; their config does.
    if (!meta || !metaIsCurrent) {
      if (!meta) {
        this.#needsKey = true;
        this.#keyFrameObligation = true;
        this.#outputNeedsKey = true;
      }
      this.#encodeWithheld();
      return;
    }

    // Guard oversized payloads before writeFrameHeaderInto so an unexpectedly large
    // hardware chunk never throws uncaught inside the VideoEncoder callback.
    // Do not immediately loop-retry the identical retained frame if the encoder keeps
    // returning >4 MiB IDRs; wait for the next incoming frame, KEYREQ, or RATE change.
    if (chunk.byteLength > MEDIA_MAX_FRAME_PAYLOAD_BYTES) {
      this.#needsKey = true;
      this.#keyFrameObligation = false;
      this.#outputNeedsKey = true;
      this.#encodeWithheld();
      return;
    }

    const epoch = meta.epoch;
    const key = chunk.type === "key";
    // Nothing decodes before its CONFIG and IDR, or after an earlier encoded picture in the
    // reference chain was dropped (e.g. an oversized mid-epoch IDR).
    if (!key && (this.#configSentEpoch !== epoch || this.#outputNeedsKey)) {
      if (!this.#keyFrameInFlight()) this.#needsKey = true;
      this.#encodeWithheld();
      return;
    }
    const sequence = ++this.#sequence;
    if (key) {
      this.#needsKey = false;
      this.#keyFrameObligation = false;
      this.#outputNeedsKey = false;
      this.#currentKeySequence = sequence;
      this.#idrs += 1;
      if (chunk.byteLength < meta.width * meta.height * BLANK_IDR_MAX_BYTES_PER_PIXEL) {
        this.#blankIdrs += 1;
      }
    }

    const isRefine = meta.refineGeneration !== null && !key;
    const flags =
      (key ? MediaFrameFlags.KEY : MediaFrameFlags.NONE) |
      (isRefine ? MediaFrameFlags.REFINE : MediaFrameFlags.NONE);

    const totalBytes = MEDIA_FRAME_HEADER_BYTES + chunk.byteLength;
    const out = new Uint8Array(totalBytes);
    writeFrameHeaderInto(out, {
      flags,
      codec: MediaCodec.H264_ANNEX_B,
      stream: this.#stream,
      epoch,
      sequence,
      keySequence: this.#currentKeySequence,
      payloadLength: chunk.byteLength,
      ptsMicros: Math.max(0, Math.round(chunk.timestamp >= 0 ? chunk.timestamp : now * 1_000)),
      width: meta.width,
      height: meta.height,
    });
    chunk.copyTo(out.subarray(MEDIA_FRAME_HEADER_BYTES));

    if (this.#configSentEpoch !== epoch) {
      this.#configSentEpoch = epoch;
      this.#sendConfig(meta);
    }
    this.#credit.sent(epoch, sequence, totalBytes, now);
    // Electron's MessagePortMain does not unpack Blink TransferableMessage ArrayBuffer
    // transfers; post the Uint8Array directly so Blink serializes it inline over Mojo.
    this.#uplinkPort.postMessage(out);

    if (isRefine && meta.refineGeneration === this.#refineGeneration) {
      const frameBudgetBytes = this.#encoderBitrate / 8 / Math.max(1, this.#encoderFps);
      const convergedBytes = Math.min(2_048, Math.max(256, Math.floor(0.25 * frameBudgetBytes)));
      if (chunk.byteLength <= convergedBytes && !this.#refineConverged) {
        this.#refineConverged = true;
        this.#schedulePosterOnConvergence(now);
      }
    }

    if (key) this.#settlePicture();

    // Drain any withheld newest raw frame immediately if credit allows, or resume deferred refinement.
    this.#encodeWithheld();
  }

  #sendConfig({ epoch, config, width, height }: PendingEncodeMeta): void {
    this.#sendControl(
      encodeControlRecord({
        type: MediaRecordType.CONFIG,
        stream: this.#stream,
        body: {
          epoch,
          codec: MediaCodec.H264_ANNEX_B,
          viewportWidth: config.viewportWidth,
          viewportHeight: config.viewportHeight,
          captureWidth: width,
          captureHeight: height,
          deviceScaleFactor: config.deviceScaleFactor,
          geometryRevision: config.geometryRevision,
          ...(config.captureRevision !== undefined
            ? { captureRevision: config.captureRevision }
            : {}),
          ...(config.crop ? { crop: config.crop } : {}),
        },
      }),
    );
  }

  #onHostRecord(data: unknown): void {
    if (this.#closed) return;
    const raw =
      data instanceof Uint8Array
        ? data
        : data instanceof ArrayBuffer
          ? new Uint8Array(data)
          : ArrayBuffer.isView(data)
            ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
            : null;
    if (!raw) return;

    try {
      const rec = decodeMediaRecord(raw);
      const now = performance.now();
      if (rec.type === MediaRecordType.ACK) {
        const acked = this.#credit.ack(rec.epoch, rec.sequence, now);
        if (
          acked &&
          this.#encoderWidth > 0 &&
          this.#encoderHeight > 0 &&
          this.#ratePlan.acknowledged(acked.delayMs, now, this.#encoderWidth, this.#encoderHeight)
        ) {
          this.#syncCaptureConstraints();
        }
        this.#tryEncodeNext();
        this.#resumeDeferredRefine();
      } else if (rec.type === MediaRecordType.KEYREQ) {
        this.#keyRequests += 1;
        this.#noteChurn(this.#recentKeyRequests);
        // On uplink connect/reconnect (epoch=0), reset producer credit so frames dropped
        // while disconnected can never deadlock encoding, and re-send OPEN + CONFIG + IDR.
        if (rec.epoch === 0) {
          this.#credit.reset();
          this.#configSentEpoch = 0;
          this.#sendControl(
            encodeControlRecord({
              type: MediaRecordType.OPEN,
              stream: this.#stream,
              body: { codec: MediaCodec.H264_ANNEX_B },
            }),
          );
        }
        // One IDR answers every request made before it is sent; another would only blur the
        // picture again for the refinement to sharpen. Keep the obligation armed until one emits.
        this.#keyFrameObligation = true;
        if (!this.#keyFrameInFlight()) {
          this.#needsKey = true;
          this.#keyframe();
        }
      } else if (rec.type === MediaRecordType.RATE) {
        let hostFpsChanged = false;
        if (rec.maxFps > 0 && rec.maxFps !== this.#hostMaxFps) {
          this.#hostMaxFps = rec.maxFps;
          hostFpsChanged = true;
        }
        this.#ratePlan.setLimits(this.#hostMaxFps, rec.maxBitrateBps || null);
        let sideChanged = false;
        if (rec.maxLongSide > 0) {
          const nextCap = clampLongSide(rec.maxLongSide);
          if (nextCap !== this.#maxLongSide) {
            this.#maxLongSide = nextCap;
            sideChanged = this.#retainedSizeChanged();
          }
        }
        this.#syncCaptureConstraints(hostFpsChanged);
        if (this.#warm) {
          this.#settleWarmPicture();
          this.#pending.clear();
          this.#clearCadenceTimer();
          this.#clearRefineTimer();
          this.#syncWatchdog();
          return;
        }
        let qualityImproved = false;
        if (this.#encoderWidth > 0 && this.#encoderHeight > 0) {
          const plan = this.#ratePlan.plan(this.#encoderWidth, this.#encoderHeight);
          const effectiveFps = this.#softwarePinned
            ? Math.min(plan.fps, SOFTWARE_MAX_FPS)
            : plan.fps;
          this.#minFrameIntervalMs = effectiveFps > 0 ? 1000 / effectiveFps : 0;
          qualityImproved =
            (plan.bitrateBps - this.#encoderBitrate) / Math.max(1, this.#encoderBitrate) >= 0.1 ||
            effectiveFps > this.#encoderFps;
        } else {
          const effectiveFps = this.#desiredCaptureFps();
          this.#minFrameIntervalMs = effectiveFps > 0 ? 1000 / effectiveFps : 0;
        }
        if ((sideChanged || qualityImproved) && this.#retainedFrame && !this.#stale) {
          if (!this.#pending.hasPending) {
            this.#queueRetainedFrame();
            this.#tryEncodeNext(true);
          }
          this.#restartRefine();
        }
        if (this.#pending.hasPending) {
          this.#clearCadenceTimer();
          this.#tryEncodeNext();
        }
      } else if (rec.type === MediaRecordType.CLOSE) {
        this.#fail(rec.body.reason ?? "uplink-closed");
      }
    } catch {
      // Ignore malformed host records.
    }
  }

  /** Re-encodes the kept picture as an IDR at once, or reports one owed when it is not current. */
  #keyframe(): void {
    if (!this.#retainedFrame || this.#stale) {
      this.#owe();
      return;
    }
    if (!this.#pending.hasPending) this.#queueRetainedFrame();
    this.#tryEncodeNext();
    this.#restartRefine();
  }

  // With no viewer the retained frame is the deliverable. Otherwise TabStream's
  // missing-picture ladder would restart a healthy capture at its live budget.
  #settleWarmPicture(): void {
    if (this.#retainedFrame && !this.#stale) this.#settlePicture();
  }

  #settlePicture(): void {
    if (!this.#owed) return;
    this.#owed = false;
    this.#notify({ type: "picture", owed: false });
  }

  #owe(): void {
    if (this.#owed) return;
    this.#owed = true;
    this.#notify({ type: "picture", owed: true });
  }

  #queueRetainedFrame(): void {
    if (!this.#retainedFrame || this.#warm) return;
    try {
      this.#pending.replace(this.#retainedFrame.clone());
      this.#syncWatchdog();
    } catch {
      // Ignore clone failures.
    }
  }

  #armCadenceTimer(delayMs: number): void {
    if (this.#cadenceTimer !== null || this.#closed) return;
    this.#cadenceTimer = setTimeout(() => {
      this.#cadenceTimer = null;
      this.#tryEncodeNext();
      this.#resumeDeferredRefine();
    }, delayMs);
  }

  #clearCadenceTimer(): void {
    if (this.#cadenceTimer !== null) {
      clearTimeout(this.#cadenceTimer);
      this.#cadenceTimer = null;
    }
  }

  #restartRefine(): void {
    this.#lastActivityMs = performance.now();
    this.#refineStep = 0;
    this.#refineConverged = false;
    this.#refineDeferred = false;
    this.#refineGeneration += 1;
    this.#scheduleRefine();
  }

  #targetRefineDelayMs(): number | null {
    if (this.#refineConverged) {
      return this.#refineStep < REFINE_DELAYS_MS.length ? POSTER_QUIESCENCE_MS : null;
    }
    return this.#refineStep < REFINE_DELAYS_MS.length ? REFINE_DELAYS_MS[this.#refineStep]! : null;
  }

  #armRefineTimer(delayMs: number): void {
    const dueAtMs = performance.now() + delayMs;
    // Reuse early wakeups during motion, but preempt a later poster deadline.
    if (this.#closed || this.#refineTimerDueAtMs <= dueAtMs) return;
    if (this.#refineTimer !== null) clearTimeout(this.#refineTimer);
    this.#refineTimerDueAtMs = dueAtMs;
    this.#refineTimer = setTimeout(() => {
      this.#refineTimer = null;
      this.#refineTimerDueAtMs = Infinity;
      this.#onRefineTimer();
    }, delayMs);
  }

  #scheduleRefine(): void {
    if (this.#closed || this.#warm) return;
    const targetDelay = this.#targetRefineDelayMs();
    if (targetDelay === null) return;
    const now = performance.now();
    const delay = Number.isFinite(this.#lastActivityMs)
      ? Math.max(1, Math.ceil(this.#lastActivityMs + targetDelay - now))
      : targetDelay;
    this.#armRefineTimer(delay);
  }

  #schedulePosterOnConvergence(now: number): void {
    if (this.#closed || this.#warm || this.#stale || !this.#retainedFrame) return;
    if (this.#refineStep >= REFINE_DELAYS_MS.length) return;
    this.#clearRefineTimer();
    const remaining = Number.isFinite(this.#lastActivityMs)
      ? this.#lastActivityMs + POSTER_QUIESCENCE_MS - now
      : POSTER_QUIESCENCE_MS;
    if (remaining <= 0) {
      this.#refineStep = REFINE_DELAYS_MS.length;
      void this.#emitPosterIfNeeded(false);
    } else {
      this.#armRefineTimer(Math.ceil(remaining));
    }
  }

  #onRefineTimer(): void {
    if (this.#closed || this.#warm || this.#stale || !this.#retainedFrame) return;
    const targetDelay = this.#targetRefineDelayMs();
    if (targetDelay === null) return;
    const now = performance.now();
    if (Number.isFinite(this.#lastActivityMs)) {
      const remaining = this.#lastActivityMs + targetDelay - now;
      if (remaining > 0) {
        this.#armRefineTimer(Math.ceil(remaining));
        return;
      }
    }
    this.#attemptRefineStep();
  }

  #attemptRefineStep(): void {
    if (this.#closed || this.#warm || this.#stale || !this.#retainedFrame) return;
    if (this.#refineStep >= REFINE_DELAYS_MS.length) return;
    if (this.#refineConverged) {
      this.#refineDeferred = false;
      this.#refineStep = REFINE_DELAYS_MS.length;
      void this.#emitPosterIfNeeded(false);
      return;
    }
    const now = performance.now();
    if (
      this.#pending.hasPending ||
      this.#encoding ||
      this.#pendingEncodeMeta.size > 0 ||
      !this.#credit.canEncode(now, this.#encoder?.encodeQueueSize ?? 0)
    ) {
      // Blocked by pending source frames, in-flight encodes, or credit: hold this step
      // instead of expiring all attempts while congested, and resume when credit/queue clears.
      this.#refineDeferred = true;
      return;
    }
    const elapsed = now - this.#lastSubmittedMs;
    if (Number.isFinite(this.#lastSubmittedMs) && elapsed < this.#minFrameIntervalMs * 0.85) {
      this.#refineDeferred = true;
      this.#armCadenceTimer(Math.max(1, Math.ceil(this.#minFrameIntervalMs - elapsed)));
      return;
    }
    this.#refineDeferred = false;
    this.#refineStep += 1;
    try {
      this.#startEncode(this.#retainedFrame.clone(), this.#refineGeneration);
    } catch {
      // Ignore clone errors.
    }
    if (this.#refineStep >= REFINE_DELAYS_MS.length) {
      void this.#emitPosterIfNeeded(false);
    } else {
      this.#scheduleRefine();
    }
  }

  #resumeDeferredRefine(): void {
    if (!this.#refineDeferred || this.#refineTimer !== null) return;
    this.#attemptRefineStep();
  }

  async #emitPosterIfNeeded(force: boolean): Promise<void> {
    const epoch = this.#wireEpoch;
    if (this.#posterInFlight || !this.#retainedFrame) return;
    if (!force && this.#posterEmittedForEpoch === epoch) return;
    this.#posterInFlight = true;
    let frame: VideoFrame | null = null;
    try {
      frame = this.#retainedFrame.clone();
      const srcW = frame.displayWidth || frame.codedWidth;
      const srcH = frame.displayHeight || frame.codedHeight;
      if (srcW < 2 || srcH < 2) return;
      const scale = Math.min(1, POSTER_MAX_LONG_SIDE / Math.max(srcW, srcH));
      const dstW = Math.max(2, Math.round(srcW * scale));
      const dstH = Math.max(2, Math.round(srcH * scale));
      if (!this.#posterCanvas) {
        this.#posterCanvas = new OffscreenCanvas(dstW, dstH);
        this.#posterCtx = this.#posterCanvas.getContext("2d");
      } else if (this.#posterCanvas.width !== dstW || this.#posterCanvas.height !== dstH) {
        this.#posterCanvas.width = dstW;
        this.#posterCanvas.height = dstH;
      }
      const ctx = this.#posterCtx;
      if (!ctx) return;
      ctx.drawImage(frame, 0, 0, dstW, dstH);
      const blob = await this.#posterCanvas.convertToBlob({ type: "image/jpeg", quality: 0.72 });
      const jpegBytes = new Uint8Array(await blob.arrayBuffer());
      if (jpegBytes.byteLength === 0) return;
      this.#posterEmittedForEpoch = epoch;
      const record = encodePosterRecord(
        {
          mime: MediaPosterMime.JPEG,
          stream: this.#stream,
          epoch,
          width: dstW,
          height: dstH,
        },
        jpegBytes,
      );
      this.#uplinkPort.postMessage(record);
    } catch {
      // Poster is best-effort; never interrupt video.
    } finally {
      frame?.close();
      this.#posterInFlight = false;
    }
  }

  // A withheld frame also needs recovery if credit opens without another source frame.
  #syncWatchdog(): void {
    if (!this.#closed && (this.#pendingEncodeMeta.size || this.#pending.hasPending)) {
      this.#watchdogTimer ??= setInterval(
        () => this.#checkWatchdog(),
        ENCODER_WATCHDOG_INTERVAL_MS,
      );
    } else if (this.#watchdogTimer !== null) {
      clearInterval(this.#watchdogTimer);
      this.#watchdogTimer = null;
    }
  }

  #checkWatchdog(): void {
    if (this.#closed) return;
    const now = performance.now();
    // 1. Detect wedged hardware encoder from oldest pending encode (even at queueSize 1 or 2).
    const oldest = this.#pendingEncodeMeta.values().next();
    if (!oldest.done) {
      const queueSize = this.#encoder?.encodeQueueSize ?? 0;
      const stallLimitMs = this.#encoderHasProduced
        ? ENCODER_STALL_WATCHDOG_MS
        : ENCODER_FIRST_FRAME_STALL_MS;
      const stalledMs = now - oldest.value.submittedAtMs;
      if (stalledMs >= stallLimitMs) {
        if (queueSize === 0 && this.#encoderHasProduced) {
          // Proven realtime encoder silently dropped a trailing frame without wedging its queue:
          // clear stale metadata and re-encode retained picture without counting a recovery.
          this.#pendingEncodeMeta.clear();
          this.#syncWatchdog();
          this.#needsKey = true;
          if (this.#retainedFrame && !this.#stale && !this.#pending.hasPending) {
            this.#queueRetainedFrame();
          }
          this.#tryEncodeNext(true);
          return;
        }
        this.#recoverEncoder("encoder-queue-stalled", stalledMs);
        return;
      }
    }
    // 2. Drain any withheld frame once cadence/credit opens.
    if (this.#pending.hasPending) {
      this.#tryEncodeNext();
    }
  }

  #rejectCodec(): void {
    if (this.#codecString) {
      this.#failedCodecs.add(
        codecKey(this.#codecString, this.#hardwareAcceleration, this.#bitrateMode),
      );
      // WebCodecs defaults omitted `bitrateMode` to `"variable"`, so rejecting either
      // skips the equivalent variant rather than spending a recovery retry on it.
      if (this.#bitrateMode === "variable" || this.#bitrateMode === undefined) {
        this.#failedCodecs.add(codecKey(this.#codecString, this.#hardwareAcceleration, "variable"));
        this.#failedCodecs.add(codecKey(this.#codecString, this.#hardwareAcceleration, undefined));
      }
    }
    this.#codecString = null;
    this.#bitrateMode = undefined;
    this.#usedCachedCodec = false;
  }

  #recoverEncoder(reason: string, stalledMs: number): void {
    if (this.#closed) return;
    const now = performance.now();
    this.#recoveryTimestamps = this.#recoveryTimestamps.filter(
      (timestamp) => now - timestamp <= ENCODER_RECOVERY_WINDOW_MS,
    );
    if (this.#recoveryTimestamps.length >= ENCODER_MAX_RECOVERIES) {
      this.#fail(reason);
      return;
    }
    this.#recoveryTimestamps.push(now);
    if (this.#usedCachedCodec || !this.#encoderHasProduced) this.#rejectCodec();
    if (
      this.#recoveryTimestamps.length >= ENCODER_SOFTWARE_FALLBACK_AFTER &&
      !this.#softwarePinned
    ) {
      this.#softwarePinned = true;
      this.#codecString = null;
      this.#bitrateMode = undefined;
    }

    const previous = this.#encoder;
    this.#encoder = null;
    if (previous) {
      try {
        previous.close();
      } catch {
        // Ignore close errors on a wedged encoder.
      }
    }
    this.#pendingEncodeMeta.clear();
    this.#syncWatchdog();
    this.#needsEncoderReset = true;
    this.#pendingSourceSize = null;
    this.#encoderHasProduced = false;
    this.#lastLiveConfigureMs = -Infinity;
    this.#needsKey = true;
    this.#keyFrameObligation = true;

    this.#notify({
      type: "diagnostic",
      kind: "encoder-recovered",
      reason,
      stalledMs: Math.round(stalledMs),
      softwarePinned: this.#softwarePinned,
      recoveriesInWindow: this.#recoveryTimestamps.length,
      width: this.#encoderWidth,
      height: this.#encoderHeight,
    });

    this.#syncCaptureConstraints(true);
    if (this.#retainedFrame && !this.#stale && !this.#pending.hasPending) {
      this.#queueRetainedFrame();
    }
    this.#tryEncodeNext(true);
  }

  /** Counts one structural event; a burst of them within `CHURN_WINDOW_MS` is reported. */
  #noteChurn(recent: number[]): void {
    const now = performance.now();
    recent.push(now);
    for (const times of [this.#recentRecreations, this.#recentKeyRequests]) {
      while (times.length > 0 && now - times[0]! > CHURN_WINDOW_MS) times.shift();
    }
    if (
      (this.#recentRecreations.length < CHURN_ENCODER_RECREATIONS &&
        this.#recentKeyRequests.length < CHURN_KEY_REQUESTS) ||
      now - this.#lastChurnReportMs < CHURN_REPORT_INTERVAL_MS
    ) {
      return;
    }
    this.#lastChurnReportMs = now;
    this.#notify({
      type: "diagnostic",
      kind: "stream-churn",
      recreationsInWindow: this.#recentRecreations.length,
      keyRequestsInWindow: this.#recentKeyRequests.length,
      initialEncoders: this.#encoderCreations.initial,
      dimensionChanges: this.#encoderCreations["dimension-change"],
      recoveries: this.#encoderCreations.recovery,
      keyRequests: this.#keyRequests,
      idrs: this.#idrs,
      blankIdrs: this.#blankIdrs,
      width: this.#encoderWidth,
      height: this.#encoderHeight,
    });
  }

  #sendControl(record: Uint8Array): void {
    this.#uplinkPort.postMessage(record);
  }

  #clearRefineTimer(): void {
    this.#refineDeferred = false;
    if (this.#refineTimer !== null) {
      clearTimeout(this.#refineTimer);
      this.#refineTimer = null;
      this.#refineTimerDueAtMs = Infinity;
    }
  }

  #clearTimers(): void {
    this.#clearCadenceTimer();
    this.#clearRefineTimer();
    this.#clearCaptureRateTimer();
    if (this.#watchdogTimer !== null) {
      clearInterval(this.#watchdogTimer);
      this.#watchdogTimer = null;
    }
  }

  #failEncode(error: unknown): void {
    this.#fail(error instanceof Error ? error.message : "encode-failed");
  }

  #fail(reason: string): void {
    if (this.#closed) return;
    this.#notify({ type: "fatal", reason });
    void this.stop();
  }

  /** Tells the encoder page, which relays it to the TabStream. */
  #notify(message: Record<string, unknown>): void {
    if (typeof self !== "undefined" && typeof self.postMessage === "function") {
      self.postMessage({ ...message, captureId: this.captureId });
    }
  }
}

function codecKey(
  codec: string,
  acceleration: HardwareAcceleration,
  mode?: VideoEncoderBitrateMode,
): string {
  return `${codec}/${acceleration}/${mode ?? "default"}`;
}

function sameAspectRatio(w1: number, h1: number, w2: number, h2: number): boolean {
  const aspect1 = w1 / h1;
  const aspect2 = w2 / h2;
  return Math.abs(aspect2 - aspect1) <= aspect1 * ASPECT_RATIO_TOLERANCE;
}

/** The raster a frame of this geometry has. */
function captureSize(config: PageConfigPayload): { width: number; height: number } {
  return {
    width: Math.round((config.crop?.width ?? config.viewportWidth) * config.deviceScaleFactor),
    height: Math.round((config.crop?.height ?? config.viewportHeight) * config.deviceScaleFactor),
  };
}

function matchesExpectedCaptureSize(
  rawW: number,
  rawH: number,
  expected: { readonly width: number; readonly height: number },
  captureBound: number,
  staleSizes: ReadonlyArray<{ readonly width: number; readonly height: number }>,
): boolean {
  if (Math.abs(rawW - expected.width) <= 2 && Math.abs(rawH - expected.height) <= 2) {
    return true;
  }
  const expectedLong = Math.max(expected.width, expected.height);
  if (expectedLong <= 0) return false;
  const clampedScale = expectedLong > captureBound ? captureBound / expectedLong : 1;
  if (clampedScale < 1) {
    const clampedW = Math.round(expected.width * clampedScale);
    const clampedH = Math.round(expected.height * clampedScale);
    if (Math.abs(rawW - clampedW) <= 4 && Math.abs(rawH - clampedH) <= 4) {
      return true;
    }
  }
  // Never mistake a stale pre-resize frame for a HiDPI-scaled post-resize frame.
  for (const stale of staleSizes) {
    if (Math.abs(rawW - stale.width) <= 4 && Math.abs(rawH - stale.height) <= 4) {
      return false;
    }
  }
  // Chromium's HiDPI WebContentsAutoScaler may upscale captures up to 2x (clamped to captureBound)
  // while preserving the viewport aspect ratio (e.g. 669x845@2x -> 2007x2535 at 1.5x).
  const rawLong = Math.max(rawW, rawH);
  const hiDpiScale = rawLong / expectedLong;
  if (hiDpiScale > 1 && hiDpiScale <= 2.02 && rawLong <= captureBound + 4) {
    const scaledW = expected.width * hiDpiScale;
    const scaledH = expected.height * hiDpiScale;
    return Math.abs(rawW - scaledW) <= 4 && Math.abs(rawH - scaledH) <= 4;
  }
  return false;
}

function evenDimension(value: number): number {
  const rounded = Math.round(value);
  return Math.max(2, rounded - (rounded % 2));
}

function sameCodedSize(w1: number, h1: number, w2: number, h2: number): boolean {
  return evenDimension(w1) === evenDimension(w2) && evenDimension(h1) === evenDimension(h2);
}

function clampLongSide(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 2_560;
  return Math.max(256, Math.min(3_840, Math.round(value)));
}

let active: StreamEncoderWorker | null = null;

const isDedicatedWorker =
  typeof self !== "undefined" &&
  typeof (self as { document?: unknown }).document === "undefined" &&
  typeof self.postMessage === "function";

if (isDedicatedWorker) {
  self.onmessage = (event: MessageEvent<WorkerInbound>) => {
    const msg = event.data;
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "start") {
      void active?.stop();
      active = new StreamEncoderWorker(msg);
    } else if (active?.captureId !== msg.captureId) {
      if (msg.type === "swap-source") {
        void msg.readable.cancel().catch(() => undefined);
      }
      return;
    } else if (msg.type === "swap-source") {
      active.swapSource(msg.readable);
    } else if (msg.type === "detach-source") {
      active.detachSource();
    } else if (msg.type === "update-config") {
      active.updateConfig(msg.epoch, msg.config);
    } else if (msg.type === "still") {
      void active.pushStill(msg.jpeg, msg.forceKey ?? true);
    } else if (msg.type === "stop") {
      const current = active;
      active = null;
      void current.stop();
    }
  };
}
