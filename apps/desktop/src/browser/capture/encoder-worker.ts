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
      readonly readable: ReadableStream<VideoFrame>;
      readonly uplinkPort: MessagePort;
    }
  | {
      readonly type: "update-config";
      readonly captureId: number;
      /** Monotonic config sequence from TabStream (decoupled from wire epoch). */
      readonly epoch: number;
      readonly config: PageConfigPayload;
    }
  | { readonly type: "still"; readonly captureId: number; readonly jpeg: Uint8Array<ArrayBuffer> }
  | {
      readonly type: "stop";
      readonly captureId: number;
    };

const H264_CODEC_CANDIDATES = [
  "avc1.640033",
  "avc1.64002a",
  "avc1.4d4028",
  "avc1.42e033",
  "avc1.42e028",
] as const;
const H264_ACCEL_CANDIDATES = ["prefer-hardware", "no-preference"] as const;
const REFINE_DELAYS_MS = [100, 250, 600, 1200] as const;
const POSTER_MAX_LONG_SIDE = 640;
const ENCODER_STALL_WATCHDOG_MS = 2_500;

export class StreamEncoderWorker {
  readonly captureId: number;
  readonly #stream: number;
  readonly #sessionGen: number;
  readonly #uplinkPort: MessagePort;
  readonly #credit = new MediaCredit();
  readonly #pending = new PendingSample<VideoFrame>((frame) => frame.close());
  readonly #ratePlan: MediaRatePlan;
  readonly #pendingEncodeMeta: Array<{
    readonly epoch: number;
    readonly refineGeneration: number | null;
    readonly width: number;
    readonly height: number;
  }> = [];

  #hostConfigSeq = 0;
  #localEpoch = 1;
  #config: PageConfigPayload;
  #maxLongSide: number;
  #scaleCanvas: OffscreenCanvas | null = null;
  #scaleCtx: OffscreenCanvasRenderingContext2D | null = null;
  #sequence = 0;
  #currentKeySequence = 0;
  #needsKey = true;
  #configSentEpoch = 0;
  #codecString: string | null = null;
  #hardwareAcceleration: HardwareAcceleration = "prefer-hardware";
  #encoder: VideoEncoder | null = null;
  #encoderWidth = 0;
  #encoderHeight = 0;
  #encoderBitrate = 0;
  #encoderFps = 0;
  #encoding = false;
  #lastEncodedTimestamp = 0;
  /** The last picture; it shows the page as it is now unless a resize made it `#stale`. */
  #retainedFrame: VideoFrame | null = null;
  #stale = false;
  /** What this worker last told the TabStream; a session starts owing its first picture. */
  #owed = true;
  #cadenceTimer: ReturnType<typeof setTimeout> | null = null;
  #refineTimer: ReturnType<typeof setTimeout> | null = null;
  #refineStep = 0;
  #refineConverged = false;
  #refineDeferred = false;
  #refineGeneration = 0;
  #posterEmittedForEpoch = 0;
  #posterInFlight = false;
  #stalledSinceMs: number | null = null;
  #watchdogTimer: ReturnType<typeof setInterval> | null = null;
  #reader: ReadableStreamDefaultReader<VideoFrame> | null = null;
  #closed = false;
  #minFrameIntervalMs = 0;
  #lastSubmittedMs = -Infinity;
  /** The frame rate the encoder page caps capture at; the page applies each change to its track. */
  #captureFps: number;

  constructor(msg: Extract<WorkerInbound, { type: "start" }>) {
    this.captureId = msg.captureId;
    this.#stream = msg.stream;
    this.#sessionGen = Math.max(1, msg.epoch) & 0xffff;
    this.#config = msg.config;
    this.#maxLongSide = clampLongSide(msg.maxLongSide);
    this.#uplinkPort = msg.uplinkPort;
    this.#ratePlan = new MediaRatePlan(msg.maxFps, msg.maxBitrateBps);
    this.#minFrameIntervalMs = msg.maxFps > 0 ? 1000 / msg.maxFps : 0;
    this.#captureFps = msg.maxFps;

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

    const reader = msg.readable.getReader();
    this.#reader = reader;
    this.#watchdogTimer = setInterval(() => this.#checkWatchdog(), 500);
    this.#notify({ type: "started" });
    void this.#pumpReadable(reader);
  }

  get #wireEpoch(): number {
    return (((this.#sessionGen & 0xffff) << 16) | (this.#localEpoch & 0xffff)) >>> 0;
  }

  #bumpLocalEpoch(): void {
    if (this.#localEpoch >= 0xffff) {
      this.#fail("epoch-wrap");
      return;
    }
    this.#localEpoch += 1;
    this.#sequence = 0;
    this.#currentKeySequence = 0;
    this.#needsKey = true;
  }

  updateConfig(configSeq: number, config: PageConfigPayload): void {
    if (this.#closed || configSeq <= this.#hostConfigSeq) return;
    this.#hostConfigSeq = configSeq;
    const previousConfig = this.#config;
    const previous = captureSize(previousConfig);
    this.#config = config;
    this.#bumpLocalEpoch();
    if (this.#closed) return;
    const expected = captureSize(config);
    const retained = this.#retainedFrame;
    if (previousConfig.geometryRevision !== config.geometryRevision) {
      // A new geometry revision (a navigation, a scale change) outdates the picture even at the
      // same size: re-encoding it would show the previous document as the current one.
      this.#stale = true;
    } else if (previous.width !== expected.width || previous.height !== expected.height) {
      // Chromium may already have delivered the post-resize frame before captureRevision settled.
      this.#stale =
        retained === null ||
        Math.abs((retained.displayWidth || retained.codedWidth) - expected.width) > 2 ||
        Math.abs((retained.displayHeight || retained.codedHeight) - expected.height) > 2;
    }
    if (this.#stale) {
      // Never stamp the new geometry onto a pre-resize picture: the next real frame or a
      // pushed still replaces it.
      this.#pending.clear();
      this.#clearRefineTimer();
      this.#clearCadenceTimer();
    }
    this.#keyframe();
  }

  /**
   * Decodes a still of the page as it is now; it becomes the picture, sent as an IDR. A still
   * shows the page at the config it arrived under, so one that a config change overtakes while it
   * decodes is dropped rather than stamped with the new geometry.
   */
  async pushStill(jpeg: Uint8Array<ArrayBuffer>): Promise<void> {
    const configSeq = this.#hostConfigSeq;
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
    if (this.#closed || this.#hostConfigSeq !== configSeq) {
      // The TabStream takes another.
      frame.close();
      return;
    }
    this.#needsKey = true;
    this.#onSourceFrame(frame);
  }

  async stop(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#clearTimers();
    try {
      await this.#emitPosterIfNeeded(true);
    } catch {
      // Best-effort final thumbnail.
    }
    this.#pending.clear();
    this.#pendingEncodeMeta.length = 0;
    this.#retainedFrame?.close();
    this.#retainedFrame = null;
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

  async #pumpReadable(reader: ReadableStreamDefaultReader<VideoFrame>): Promise<void> {
    try {
      while (!this.#closed) {
        const { value: frame, done } = await reader.read();
        if (done || !frame) break;
        if (this.#closed) {
          frame.close();
          break;
        }
        this.#onSourceFrame(frame);
      }
      if (!this.#closed) {
        this.#fail("track-ended");
      }
    } catch (error) {
      if (!this.#closed) {
        this.#fail(error instanceof Error ? error.message : "capture-read-failed");
      }
    }
  }

  #onSourceFrame(frame: VideoFrame): void {
    // Update single retained frame (cloning keeps zero-copy GPU handle reference!).
    try {
      const clone = frame.clone();
      this.#retainedFrame?.close();
      this.#retainedFrame = clone;
      this.#stale = false;
    } catch {
      // If clone fails, proceed with direct frame.
    }

    this.#pending.replace(frame);
    this.#clearRefineTimer();
    this.#tryEncodeNext();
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
      if (elapsed < this.#minFrameIntervalMs * 0.85) {
        const cadenceWaitMs = Math.max(1, Math.ceil(this.#minFrameIntervalMs - elapsed));
        this.#armCadenceTimer(cadenceWaitMs);
        return;
      }
    }
    this.#clearCadenceTimer();
    const queueSize = this.#encoder?.encodeQueueSize ?? 0;
    if (!this.#credit.canEncode(now, queueSize)) return;

    const frame = this.#pending.take();
    if (!frame) return;
    this.#startEncode(frame);
  }

  #startEncode(frame: VideoFrame, refineGeneration: number | null = null): void {
    this.#encoding = true;
    if (refineGeneration === null) this.#restartRefine();
    void this.#encodeFrame(frame, refineGeneration).finally(() => {
      this.#encoding = false;
      if (this.#closed) return;
      if (this.#pending.hasPending) {
        this.#tryEncodeNext();
      } else if (this.#refineDeferred) {
        this.#resumeDeferredRefine();
      }
    });
  }

  #nextTimestamp(preferredMicros: number): number {
    const candidate =
      Number.isFinite(preferredMicros) && preferredMicros >= 0
        ? Math.round(preferredMicros)
        : Math.round(performance.now() * 1_000);
    const next =
      candidate > this.#lastEncodedTimestamp ? candidate : this.#lastEncodedTimestamp + 1_000;
    this.#lastEncodedTimestamp = next;
    return next;
  }

  async #encodeFrame(frame: VideoFrame, refineGeneration: number | null): Promise<void> {
    let encodedFrame: VideoFrame | null = null;
    try {
      if (this.#closed) return;
      const rawW = frame.displayWidth || frame.codedWidth;
      const rawH = frame.displayHeight || frame.codedHeight;
      if (rawW < 2 || rawH < 2) return;

      const longSide = Math.max(rawW, rawH);
      const scale = longSide > this.#maxLongSide ? this.#maxLongSide / longSide : 1;
      const width = evenDimension(rawW * scale);
      const height = evenDimension(rawH * scale);
      if (width < 2 || height < 2) return;

      const ensured = await this.#ensureEncoder(width, height);
      if (!ensured || this.#closed || !this.#encoder) return;

      const epoch = this.#wireEpoch;
      if (this.#configSentEpoch !== epoch) {
        this.#configSentEpoch = epoch;
        this.#sendControl(
          encodeControlRecord({
            type: MediaRecordType.CONFIG,
            stream: this.#stream,
            body: {
              epoch,
              codec: MediaCodec.H264_ANNEX_B,
              viewportWidth: this.#config.viewportWidth,
              viewportHeight: this.#config.viewportHeight,
              captureWidth: width,
              captureHeight: height,
              deviceScaleFactor: this.#config.deviceScaleFactor,
              geometryRevision: this.#config.geometryRevision,
              ...(this.#config.captureRevision !== undefined
                ? { captureRevision: this.#config.captureRevision }
                : {}),
              ...(this.#config.crop ? { crop: this.#config.crop } : {}),
            },
          }),
        );
      }

      const ts = this.#nextTimestamp(frame.timestamp);
      // Zero-copy direct GPU encode when native dimensions fit and timestamp is monotonic;
      // wrap timestamp on re-encodes so VideoToolbox never sees duplicate timestamps.
      let targetFrame: VideoFrame;
      if (rawW === width && rawH === height) {
        if (frame.timestamp === ts) {
          targetFrame = frame;
        } else {
          encodedFrame = new VideoFrame(frame, { timestamp: ts });
          targetFrame = encodedFrame;
        }
      } else {
        if (
          !this.#scaleCanvas ||
          this.#scaleCanvas.width !== width ||
          this.#scaleCanvas.height !== height
        ) {
          this.#scaleCanvas = new OffscreenCanvas(width, height);
          this.#scaleCtx = this.#scaleCanvas.getContext("2d", { alpha: false });
          if (this.#scaleCtx) {
            this.#scaleCtx.imageSmoothingEnabled = true;
            this.#scaleCtx.imageSmoothingQuality = "high";
          }
        }
        if (!this.#scaleCtx) return;
        this.#scaleCtx.drawImage(frame, 0, 0, rawW, rawH, 0, 0, width, height);
        encodedFrame = new VideoFrame(this.#scaleCanvas, { timestamp: ts });
        targetFrame = encodedFrame;
      }

      const keyFrame = this.#needsKey;
      this.#needsKey = false;
      this.#lastSubmittedMs = performance.now();
      this.#pendingEncodeMeta.push({
        epoch,
        refineGeneration: keyFrame ? null : refineGeneration,
        width,
        height,
      });
      try {
        this.#encoder.encode(targetFrame, { keyFrame });
      } catch (encodeError) {
        this.#pendingEncodeMeta.pop();
        throw encodeError;
      }
    } catch (error) {
      this.#fail(error instanceof Error ? error.message : "encode-failed");
    } finally {
      encodedFrame?.close();
      frame.close();
    }
  }

  async #ensureEncoder(width: number, height: number): Promise<boolean> {
    const plan = this.#ratePlan.plan(width, height);
    this.#minFrameIntervalMs = plan.fps > 0 ? 1000 / plan.fps : 0;

    if (
      this.#encoder &&
      this.#encoder.state === "configured" &&
      this.#encoderWidth === width &&
      this.#encoderHeight === height
    ) {
      // Coalesce small bitrate changes between encodes.
      if (
        plan.bitrateBps <= this.#encoderBitrate * 0.95 ||
        (plan.bitrateBps - this.#encoderBitrate) / Math.max(1, this.#encoderBitrate) >= 0.15 ||
        plan.fps !== this.#encoderFps
      ) {
        this.#encoderBitrate = plan.bitrateBps;
        this.#encoderFps = plan.fps;
        this.#encoder.configure({
          codec: this.#codecString!,
          width,
          height,
          bitrate: plan.bitrateBps,
          framerate: plan.fps,
          avc: { format: "annexb" },
          hardwareAcceleration: this.#hardwareAcceleration,
          latencyMode: "realtime",
        });
      }
      return true;
    }

    // Pick first supported H.264 profile once (serialized by #encoding).
    if (!this.#codecString) {
      outer: for (const accel of H264_ACCEL_CANDIDATES) {
        for (const candidate of H264_CODEC_CANDIDATES) {
          const support = await VideoEncoder.isConfigSupported({
            codec: candidate,
            width,
            height,
            bitrate: plan.bitrateBps,
            framerate: plan.fps,
            avc: { format: "annexb" },
            hardwareAcceleration: accel,
            latencyMode: "realtime",
          });
          if (this.#closed) return false;
          if (support.supported) {
            this.#codecString = candidate;
            this.#hardwareAcceleration = accel;
            break outer;
          }
        }
      }
      if (!this.#codecString) {
        this.#fail("no-supported-h264-encoder");
        return false;
      }
    }

    // Dimension change -> bump local epoch cleanly without colliding with #hostConfigSeq!
    if (
      this.#encoderWidth !== 0 &&
      (this.#encoderWidth !== width || this.#encoderHeight !== height)
    ) {
      this.#bumpLocalEpoch();
      if (this.#closed) return false;
    }

    if (this.#encoder) {
      try {
        this.#encoder.close();
      } catch {
        // Ignore.
      }
      this.#pendingEncodeMeta.length = 0;
    }

    const encoder = new VideoEncoder({
      output: (chunk) => {
        if (this.#encoder !== encoder) return;
        this.#onEncodedChunk(chunk);
      },
      error: (err) => {
        if (this.#encoder !== encoder) return;
        this.#fail(err.message || "video-encoder-error");
      },
    });
    encoder.configure({
      codec: this.#codecString,
      width,
      height,
      bitrate: plan.bitrateBps,
      framerate: plan.fps,
      avc: { format: "annexb" },
      hardwareAcceleration: this.#hardwareAcceleration,
      latencyMode: "realtime",
    });

    this.#encoder = encoder;
    this.#encoderWidth = width;
    this.#encoderHeight = height;
    this.#encoderBitrate = plan.bitrateBps;
    this.#encoderFps = plan.fps;
    this.#needsKey = true;
    return true;
  }

  #onEncodedChunk(chunk: EncodedVideoChunk): void {
    const meta = this.#pendingEncodeMeta.shift();
    if (this.#closed || chunk.byteLength < 1) return;
    const now = performance.now();
    this.#stalledSinceMs = null;

    // Discard in-flight chunks encoded under a superseded epoch (e.g. before
    // updateConfig bumped #localEpoch) so they are never stamped with the newer epoch.
    if (!meta || meta.epoch !== this.#wireEpoch) {
      if (this.#pending.hasPending) {
        this.#tryEncodeNext();
      }
      return;
    }

    // Guard oversized payloads before writeFrameHeaderInto so an unexpectedly large
    // hardware chunk never throws uncaught inside the VideoEncoder callback.
    if (chunk.byteLength > MEDIA_MAX_FRAME_PAYLOAD_BYTES) {
      this.#needsKey = true;
      if (this.#pending.hasPending) {
        this.#tryEncodeNext();
      }
      return;
    }

    const epoch = meta.epoch;
    const key = chunk.type === "key";
    const sequence = ++this.#sequence;
    if (key) this.#currentKeySequence = sequence;
    else if (this.#currentKeySequence === 0) this.#currentKeySequence = sequence;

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

    this.#credit.sent(epoch, sequence, totalBytes, now);
    // Electron's MessagePortMain does not unpack Blink TransferableMessage ArrayBuffer
    // transfers; post the Uint8Array directly so Blink serializes it inline over Mojo.
    this.#uplinkPort.postMessage(out);

    if (isRefine && meta.refineGeneration === this.#refineGeneration) {
      const frameBudgetBytes = this.#encoderBitrate / 8 / Math.max(1, this.#encoderFps);
      const convergedBytes = Math.min(2_048, Math.max(256, Math.floor(0.25 * frameBudgetBytes)));
      if (chunk.byteLength <= convergedBytes) this.#refineConverged = true;
    }

    if (key && this.#owed) {
      this.#owed = false;
      this.#notify({ type: "picture", owed: false });
    }

    // Drain any withheld newest raw frame immediately if credit allows.
    if (this.#pending.hasPending) {
      this.#tryEncodeNext();
    }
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
        if (acked && this.#encoderWidth > 0 && this.#encoderHeight > 0) {
          this.#ratePlan.acknowledged(acked.delayMs, now, this.#encoderWidth, this.#encoderHeight);
        }
        this.#tryEncodeNext();
        if (!this.#pending.hasPending && this.#refineDeferred) this.#resumeDeferredRefine();
      } else if (rec.type === MediaRecordType.KEYREQ) {
        this.#needsKey = true;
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
        this.#keyframe();
      } else if (rec.type === MediaRecordType.RATE) {
        this.#ratePlan.setLimits(rec.maxFps || 60, rec.maxBitrateBps || null);
        if (rec.maxFps > 0 && rec.maxFps !== this.#captureFps) {
          this.#captureFps = rec.maxFps;
          this.#notify({ type: "capture-rate", maxFps: rec.maxFps });
        }
        let qualityImproved = false;
        if (this.#encoderWidth > 0 && this.#encoderHeight > 0) {
          const plan = this.#ratePlan.plan(this.#encoderWidth, this.#encoderHeight);
          this.#minFrameIntervalMs = plan.fps > 0 ? 1000 / plan.fps : 0;
          qualityImproved =
            (plan.bitrateBps - this.#encoderBitrate) / Math.max(1, this.#encoderBitrate) >= 0.15 ||
            plan.fps > this.#encoderFps;
        } else {
          this.#minFrameIntervalMs = rec.maxFps > 0 ? 1000 / rec.maxFps : 0;
        }
        let sideChanged = false;
        if (rec.maxLongSide > 0) {
          const nextCap = clampLongSide(rec.maxLongSide);
          sideChanged = nextCap !== this.#maxLongSide;
          this.#maxLongSide = nextCap;
        }
        if ((sideChanged || qualityImproved) && this.#retainedFrame && !this.#stale) {
          if (!this.#pending.hasPending) {
            this.#queueRetainedFrame();
            this.#tryEncodeNext(true);
          }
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
  }

  #owe(): void {
    if (this.#owed) return;
    this.#owed = true;
    this.#notify({ type: "picture", owed: true });
  }

  #queueRetainedFrame(): void {
    if (!this.#retainedFrame) return;
    try {
      this.#pending.replace(this.#retainedFrame.clone());
    } catch {
      // Ignore clone failures.
    }
  }

  #armCadenceTimer(delayMs: number): void {
    if (this.#cadenceTimer !== null || this.#closed) return;
    this.#cadenceTimer = setTimeout(() => {
      this.#cadenceTimer = null;
      this.#tryEncodeNext();
      if (!this.#pending.hasPending && this.#refineDeferred) this.#resumeDeferredRefine();
    }, delayMs);
  }

  #clearCadenceTimer(): void {
    if (this.#cadenceTimer !== null) {
      clearTimeout(this.#cadenceTimer);
      this.#cadenceTimer = null;
    }
  }

  #restartRefine(): void {
    this.#clearRefineTimer();
    this.#refineStep = 0;
    this.#refineConverged = false;
    this.#refineGeneration += 1;
    this.#scheduleRefine();
  }

  #scheduleRefine(): void {
    if (this.#closed || this.#refineStep >= REFINE_DELAYS_MS.length) return;
    const delay =
      REFINE_DELAYS_MS[this.#refineStep]! - (REFINE_DELAYS_MS[this.#refineStep - 1] ?? 0);
    this.#refineTimer = setTimeout(() => {
      this.#refineTimer = null;
      if (this.#closed || this.#stale || !this.#retainedFrame || this.#pending.hasPending) return;
      if (this.#refineConverged) {
        this.#refineStep += 1;
        if (this.#refineStep >= REFINE_DELAYS_MS.length) {
          void this.#emitPosterIfNeeded(false);
        } else {
          this.#scheduleRefine();
        }
        return;
      }
      this.#runRefineStep();
    }, delay);
  }

  #resumeDeferredRefine(): void {
    if (
      !this.#refineDeferred ||
      this.#closed ||
      this.#stale ||
      !this.#retainedFrame ||
      this.#pending.hasPending
    )
      return;
    if (this.#refineStep >= REFINE_DELAYS_MS.length) {
      this.#refineDeferred = false;
      return;
    }
    this.#refineDeferred = false;
    this.#runRefineStep();
  }

  #runRefineStep(): void {
    if (!this.#retainedFrame) return;
    const now = performance.now();
    if (this.#encoding) {
      this.#refineDeferred = true;
      return;
    }
    if (!this.#credit.canEncode(now, this.#encoder?.encodeQueueSize ?? 0)) {
      this.#refineDeferred = true;
      return;
    }
    if (
      Number.isFinite(this.#lastSubmittedMs) &&
      this.#minFrameIntervalMs > 0 &&
      now - this.#lastSubmittedMs < this.#minFrameIntervalMs * 0.85
    ) {
      this.#refineDeferred = true;
      this.#armCadenceTimer(
        Math.max(1, Math.ceil(this.#minFrameIntervalMs - (now - this.#lastSubmittedMs))),
      );
      return;
    }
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
      const canvas = new OffscreenCanvas(dstW, dstH);
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.drawImage(frame, 0, 0, dstW, dstH);
      const blob = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.72 });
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

  #checkWatchdog(): void {
    if (this.#closed) return;
    const now = performance.now();
    // 1. Detect wedged hardware encoder queue.
    const queueSize = this.#encoder?.encodeQueueSize ?? 0;
    if (queueSize >= 3) {
      this.#stalledSinceMs ??= now;
      if (now - this.#stalledSinceMs >= ENCODER_STALL_WATCHDOG_MS) {
        this.#fail("encoder-queue-stalled");
        return;
      }
    } else {
      this.#stalledSinceMs = null;
    }
    // 2. Drain any withheld frame once cadence/credit opens.
    if (this.#pending.hasPending) {
      this.#tryEncodeNext();
    }
  }

  #sendControl(record: Uint8Array): void {
    this.#uplinkPort.postMessage(record);
  }

  #clearRefineTimer(): void {
    this.#refineDeferred = false;
    if (this.#refineTimer !== null) {
      clearTimeout(this.#refineTimer);
      this.#refineTimer = null;
    }
  }

  #clearTimers(): void {
    this.#clearCadenceTimer();
    this.#clearRefineTimer();
    if (this.#watchdogTimer !== null) {
      clearInterval(this.#watchdogTimer);
      this.#watchdogTimer = null;
    }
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

/** The raster a frame of this geometry has. */
function captureSize(config: PageConfigPayload): { width: number; height: number } {
  return {
    width: Math.round((config.crop?.width ?? config.viewportWidth) * config.deviceScaleFactor),
    height: Math.round((config.crop?.height ?? config.viewportHeight) * config.deviceScaleFactor),
  };
}

function evenDimension(value: number): number {
  const rounded = Math.round(value);
  return Math.max(2, rounded - (rounded % 2));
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
      return;
    } else if (msg.type === "update-config") {
      active.updateConfig(msg.epoch, msg.config);
    } else if (msg.type === "still") {
      void active.pushStill(msg.jpeg);
    } else if (msg.type === "stop") {
      const current = active;
      active = null;
      void current.stop();
    }
  };
}
