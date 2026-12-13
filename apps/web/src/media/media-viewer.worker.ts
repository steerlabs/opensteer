/**
 * Dedicated off-main-thread Web / Desktop Media Viewer Worker.
 *
 * Runs 100% outside React's main thread:
 * - Connects either directly to `wss://<host>/v1/media` (Web) or receives a
 *   zero-copy `MessagePort` piped straight from Desktop Main's `HostTransport`
 *   (Electron Desktop, preserving `connect-src 'self'` CSP).
 * - Owns `MediaLinkClient`, hardware `VideoDecoder`, and each stream's
 *   `OffscreenCanvas` (2D context).
 * - Returns credit when frames leave the decode queue and coalesces decoded `VideoFrame`s
 *   to the single latest picture per animation frame.
 * - A hidden surface holds no subscription; it subscribes again when shown.
 * - Sends lightweight state snapshots to React ONLY when they change — zero
 *   main-thread work per video frame.
 */

import {
  MediaCodec,
  MediaPosterMime,
  isKeyFrame,
  normalizeH264ZeroReorder,
  type MediaConfigBody,
  type MediaFrameHeader,
  type MediaPosterHeader,
  type MediaSubscribeTarget,
} from "@opensteer/media";
import {
  MediaLinkClient,
  type BinaryMediaTransport,
  type BinaryMediaTransportCallbacks,
  type MediaSubscriptionCallbacks,
  type MediaSubscriptionHandle,
  type MediaViewPhase,
  type MediaViewState,
} from "@opensteer/client/media";

export type ViewerWorkerCommand =
  | { readonly type: "connect-ws"; readonly url: string }
  | { readonly type: "init-port-mode" }
  | { readonly type: "connect-port"; readonly port: MessagePort }
  | {
      readonly type: "attach";
      readonly key: string;
      readonly target: MediaSubscribeTarget;
      readonly mode: "control" | "watch";
      readonly canvas: OffscreenCanvas;
      readonly viewLongSide: number;
      readonly visible: boolean;
    }
  | { readonly type: "resize"; readonly key: string; readonly viewLongSide: number }
  | { readonly type: "visible"; readonly key: string; readonly visible: boolean }
  | { readonly type: "detach"; readonly key: string }
  | { readonly type: "pause" }
  | { readonly type: "resume" }
  | { readonly type: "reconnect" }
  | { readonly type: "nudge-reconnect" }
  | { readonly type: "dispose" };

/** One surface as the UI reads it. */
export interface ViewerSurfaceSnapshot {
  readonly key: string;
  readonly phase: MediaViewPhase;
  /**
   * Set when `phase` is `failed`: `no-picture`, `asleep`, `update-required`, the viewer's own
   * `decoder-unsupported` (this browser cannot decode the stream) or `media-plane-unsupported`
   * (the decode worker failed), or the Host's reason; when `protected`, the Host's reason.
   */
  readonly reason?: string;
  /** No frame of the current subscription has been decoded: what the canvas shows is an earlier picture. */
  readonly stale: boolean;
  /**
   * What the canvas shows: nothing yet (or nothing again: a protected picture is cleared), the
   * poster, or a decoded frame.
   */
  readonly picture: "none" | "poster" | "frame";
  /** The CONFIG of the frame drawn, once one is; before that, the newest CONFIG. */
  readonly config: MediaConfigBody | null;
  readonly displayedEpoch: number | null;
  readonly displayedGeometryRevision: number | null;
}

export type ViewerWorkerEvent =
  | {
      readonly type: "state";
      readonly snapshot: ViewerSurfaceSnapshot;
    }
  | {
      readonly type: "port-needed";
    }
  | {
      readonly type: "port-closed";
      readonly code: number;
      readonly reason: string;
    };

/** This browser has no decoder for the stream's H.264: `readMediaPicture` offers no Retry. */
const decoderUnsupportedReason = "decoder-unsupported";

const bufferedPictureSettleMs = 250;

const H264_DECODER_CONFIGS: readonly VideoDecoderConfig[] = [
  { codec: "avc1.640033", hardwareAcceleration: "prefer-hardware", optimizeForLatency: true },
  { codec: "avc1.640033", hardwareAcceleration: "no-preference", optimizeForLatency: true },
  { codec: "avc1.42e033", hardwareAcceleration: "no-preference", optimizeForLatency: true },
];

type FramePosition = Pick<MediaFrameHeader, "epoch" | "sequence">;

function isNewerFrame(a: FramePosition, b: FramePosition): boolean {
  return a.epoch > b.epoch || (a.epoch === b.epoch && a.sequence > b.sequence);
}

function createWebSocketTransport(
  url: string,
  callbacks: BinaryMediaTransportCallbacks,
): BinaryMediaTransport {
  const ws = new WebSocket(url);
  ws.binaryType = "arraybuffer";
  let state: BinaryMediaTransport["readyState"] = "connecting";

  ws.onopen = () => {
    state = "open";
    callbacks.onOpen();
  };
  ws.onmessage = (event) => {
    if (event.data instanceof ArrayBuffer) {
      callbacks.onMessage(new Uint8Array(event.data));
    }
  };
  ws.onclose = (event) => {
    state = "closed";
    callbacks.onClose(event.code, event.reason);
  };
  ws.onerror = () => {
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
      ws.close();
    }
  };

  return {
    get readyState() {
      return state;
    },
    send(record) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(
          record.buffer instanceof ArrayBuffer
            ? new Uint8Array(record.buffer, record.byteOffset, record.byteLength)
            : record.slice(),
        );
      }
    },
    close(code, reason) {
      state = "closed";
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close(code ?? 1000, reason ?? "");
      }
    },
  };
}

function createPortTransport(
  port: MessagePort,
  callbacks: BinaryMediaTransportCallbacks,
): BinaryMediaTransport {
  let state: BinaryMediaTransport["readyState"] = "open";
  port.onmessage = (event) => {
    const data = event.data;
    if (data instanceof Uint8Array) {
      callbacks.onMessage(data);
    } else if (data instanceof ArrayBuffer) {
      callbacks.onMessage(new Uint8Array(data));
    } else if (data && typeof data === "object" && (data as { type?: unknown }).type === "close") {
      state = "closed";
      const closed = data as { code?: number; reason?: string };
      callbacks.onClose(closed.code ?? 1006, closed.reason ?? "port-closed");
    }
  };
  port.start();
  queueMicrotask(() => {
    if (state === "open") callbacks.onOpen();
  });

  return {
    get readyState() {
      return state;
    },
    send(record) {
      if (state !== "open") return;
      // Electron's MessagePortMain does not unpack Blink ArrayBuffer transfer lists;
      // post an exact-size Uint8Array inline so Main receives it intact.
      const copy =
        record.byteOffset === 0 && record.byteLength === record.buffer.byteLength
          ? record
          : record.slice();
      port.postMessage(copy);
    },
    close(code, reason) {
      if (state === "closed") return;
      state = "closed";
      try {
        port.postMessage({ type: "close", code: code ?? 1000, reason: reason ?? "" });
        port.close();
      } catch {
        // Ignore.
      }
    },
  };
}

export type MediaSurfaceSubscriber = (
  callbacks: MediaSubscriptionCallbacks,
  viewLongSide: number,
) => MediaSubscriptionHandle;

export class StreamCanvasDecoder {
  readonly key: string;
  readonly #canvas: OffscreenCanvas;
  readonly #ctx: OffscreenCanvasRenderingContext2D | null;
  readonly #emit: (snapshot: ViewerSurfaceSnapshot) => void;
  readonly #subscribe: MediaSurfaceSubscriber;

  #handle: MediaSubscriptionHandle | null = null;
  #viewLongSide: number;
  #state: MediaViewState = { phase: "connecting", stale: true };
  #picture: ViewerSurfaceSnapshot["picture"] = "none";
  #config: MediaConfigBody | null = null;
  #displayedConfig: MediaConfigBody | null = null;
  #displayedEpoch: number | null = null;
  #displayedGeometryRevision: number | null = null;

  #decoder: VideoDecoder | null = null;
  #decoderConfigIndex = 0;
  #decodeTimestamp = 0;
  #waitingForKey = true;
  #lastKeyReqMs = -Infinity;
  #keyReqTimer: ReturnType<typeof setTimeout> | null = null;
  readonly #queued: MediaFrameHeader[] = [];
  readonly #decodedMeta = new Map<
    number,
    { readonly header: MediaFrameHeader; readonly config: MediaConfigBody | null }
  >();
  #settleTimer: ReturnType<typeof setTimeout> | null = null;

  #pendingPaint: {
    readonly picture: VideoFrame | ImageBitmap;
    readonly width: number;
    readonly height: number;
    readonly epoch: number;
    readonly config: MediaConfigBody | null;
  } | null = null;
  #rafId: number | null = null;
  #displayedJpeg: FramePosition | null = null;
  #failedJpeg: FramePosition | null = null;
  #activeJpeg: MediaFrameHeader | null = null;
  #queuedJpeg: {
    readonly header: MediaFrameHeader;
    readonly payload: Uint8Array;
    readonly config: MediaConfigBody | null;
  } | null = null;
  /** Invalidates bitmap decodes when the subscription or picture is reset. */
  #pictureRevision = 0;
  #closed = false;
  /** This browser cannot decode the stream; nothing subscribes again. */
  #unplayable = false;

  constructor(
    key: string,
    canvas: OffscreenCanvas,
    emit: (snapshot: ViewerSurfaceSnapshot) => void,
    subscribe: MediaSurfaceSubscriber,
    viewLongSide: number,
    visible = true,
  ) {
    this.key = key;
    this.#canvas = canvas;
    this.#ctx = canvas.getContext("2d", { alpha: false });
    this.#emit = emit;
    this.#subscribe = subscribe;
    this.#viewLongSide = viewLongSide;
    if (visible) this.setVisible(true);
    else this.#publish();
  }

  resize(viewLongSide: number): void {
    this.#viewLongSide = viewLongSide;
    this.#handle?.setViewLongSide(viewLongSide);
  }

  /** A hidden view holds no subscription; showing it again subscribes, which brings a keyframe. */
  setVisible(visible: boolean): void {
    if (this.#closed || this.#unplayable || visible === (this.#handle !== null)) return;
    if (visible) {
      this.#handle = this.#subscribe(
        {
          onState: (state) => this.onState(state),
          onReset: () => this.#resetPictureDecodes(),
          onConfig: (config) => this.onConfig(config),
          onFrame: (header, payload) => this.onFrame(header, payload),
          onPoster: (header, payload) => this.onPoster(header, payload),
        },
        this.#viewLongSide,
      );
      return;
    }
    this.#handle?.unsubscribe();
    this.#handle = null;
    this.#resetPictureDecodes();
    this.#state = { phase: "connecting", stale: true };
    this.#publish();
  }

  onState(state: MediaViewState): void {
    if (this.#closed) return;
    this.#state = state;
    if (state.phase === "protected") this.#clearPicture();
    this.#publish();
  }

  onConfig(config: MediaConfigBody): void {
    if (this.#closed) return;
    // Retry the preferred hardware profile on a fresh epoch instead of staying downgraded.
    if (this.#config?.epoch !== config.epoch) this.#decoderConfigIndex = 0;
    this.#config = config;
    if (this.#picture !== "frame") this.#publish();
  }

  onPoster(header: MediaPosterHeader, payload: Uint8Array): void {
    if (
      this.#closed ||
      this.#picture === "frame" ||
      this.#pendingPaint !== null ||
      this.#protected() ||
      !this.#ctx
    ) {
      return;
    }
    const mime = header.mime === MediaPosterMime.WEBP ? "image/webp" : "image/jpeg";
    const revision = this.#pictureRevision;
    const blobBytes =
      payload.buffer instanceof ArrayBuffer
        ? new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength)
        : payload.slice();
    void createImageBitmap(new Blob([blobBytes], { type: mime }))
      .then((bitmap) => {
        try {
          if (
            this.#closed ||
            this.#picture === "frame" ||
            this.#pendingPaint !== null ||
            this.#protected() ||
            revision !== this.#pictureRevision
          ) {
            return;
          }
          this.#drawBitmap(bitmap, header.width, header.height);
          this.#picture = "poster";
          this.#publish();
        } finally {
          bitmap.close();
        }
      })
      .catch(() => undefined);
  }

  onFrame(header: MediaFrameHeader, payload: Uint8Array): void {
    if (this.#closed) return;
    // A protected picture stays off screen: a frame still in flight for it is acknowledged unseen.
    if (this.#protected()) {
      this.#handle?.acknowledged(header);
      return;
    }
    if (header.codec === MediaCodec.JPEG) {
      this.#decodeJpegFrame(header, payload);
      return;
    }

    const key = isKeyFrame(header);
    // The Host starts every subscription at a keyframe. Flushing or recovering the decoder
    // can require another keyframe during the same subscription.
    if (this.#waitingForKey && !key) {
      this.#handle?.acknowledged(header);
      this.#askForKeyframe();
      return;
    }
    if (!this.#ensureH264Decoder()) return;

    this.#waitingForKey = false;
    this.#cancelKeyReqTimer();
    const decoder = this.#decoder!;
    const timestamp = ++this.#decodeTimestamp;
    this.#decodedMeta.set(timestamp, { header, config: this.#config });
    this.#queued.push(header);
    try {
      const normalized = key ? normalizeH264ZeroReorder(payload) : payload;
      const chunkBytes =
        normalized.buffer instanceof ArrayBuffer
          ? new Uint8Array(normalized.buffer, normalized.byteOffset, normalized.byteLength)
          : normalized.slice();
      decoder.decode(
        new EncodedVideoChunk({ type: key ? "key" : "delta", timestamp, data: chunkBytes }),
      );
    } catch {
      this.#recoverDecoder();
      return;
    }
    this.#scheduleSettleFlush(decoder);
  }

  dispose(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#handle?.unsubscribe();
    this.#handle = null;
    if (this.#rafId !== null) {
      cancelAnimationFrame(this.#rafId);
      this.#rafId = null;
    }
    this.#resetPictureDecodes();
  }

  #ensureH264Decoder(): boolean {
    if (this.#decoder && this.#decoder.state === "configured") return true;
    this.#closeDecoder();
    if (typeof VideoDecoder === "undefined") return this.#cannotPlay();
    // Each profile this browser refuses outright falls back to the next; refusing all of them
    // means it cannot play the stream at all.
    for (;;) {
      const decoder: VideoDecoder = new VideoDecoder({
        output: (frame) => this.#onDecodedVideoFrame(decoder, frame),
        error: (error) => {
          if (decoder !== this.#decoder) return;
          if (this.#decoderConfigIndex + 1 < H264_DECODER_CONFIGS.length) {
            this.#decoderConfigIndex += 1;
          } else if ((error as { name?: unknown } | null)?.name === "NotSupportedError") {
            this.#cannotPlay();
            return;
          }
          this.#recoverDecoder();
        },
      });
      try {
        decoder.configure(
          H264_DECODER_CONFIGS[this.#decoderConfigIndex] ?? H264_DECODER_CONFIGS[0]!,
        );
        decoder.addEventListener("dequeue", () => this.#releaseCredit(decoder));
        this.#decoder = decoder;
        return true;
      } catch {
        try {
          decoder.close();
        } catch {
          // Ignore.
        }
        if (this.#decoderConfigIndex + 1 >= H264_DECODER_CONFIGS.length) return this.#cannotPlay();
        this.#decoderConfigIndex += 1;
      }
    }
  }

  /**
   * This browser cannot decode the stream: the surface stops asking for pictures it cannot show
   * and says so (`decoder-unsupported`). Subscribing again cannot change that.
   */
  #cannotPlay(): false {
    if (this.#unplayable || this.#closed) return false;
    this.#unplayable = true;
    this.#resetPictureDecodes();
    this.#handle?.unsubscribe();
    this.#handle = null;
    this.#publish();
    return false;
  }

  #releaseCredit(decoder: VideoDecoder): void {
    if (decoder !== this.#decoder) return;
    // A decoder may hold accepted chunks for several frames before producing a picture.
    while (this.#queued.length > decoder.decodeQueueSize) {
      const header = this.#queued.shift()!;
      this.#handle?.acknowledged(header);
    }
  }

  #scheduleSettleFlush(decoder: VideoDecoder): void {
    if (this.#settleTimer !== null || this.#decodedMeta.size === 0) return;
    this.#settleTimer = setTimeout(() => {
      this.#settleTimer = null;
      if (
        decoder !== this.#decoder ||
        decoder.state !== "configured" ||
        this.#decodedMeta.size === 0
      ) {
        return;
      }
      if (decoder.decodeQueueSize > 0) {
        this.#scheduleSettleFlush(decoder);
        return;
      }
      // Static captures may stop before the decoder emits a held picture. Flush drains the
      // buffer and makes WebCodecs require a key chunk again as soon as it is called.
      this.#waitingForKey = true;
      void decoder.flush().catch(() => undefined);
    }, bufferedPictureSettleMs);
  }

  #cancelSettleTimer(): void {
    if (this.#settleTimer === null) return;
    clearTimeout(this.#settleTimer);
    this.#settleTimer = null;
  }

  #onDecodedVideoFrame(decoder: VideoDecoder, frame: VideoFrame): void {
    this.#releaseCredit(decoder);
    const meta = decoder === this.#decoder ? this.#decodedMeta.get(frame.timestamp) : undefined;
    if (!meta) {
      frame.close();
      return;
    }
    this.#cancelSettleTimer();
    // An older chunk can no longer supply the newest picture.
    for (const timestamp of this.#decodedMeta.keys()) {
      if (timestamp > frame.timestamp) break;
      this.#decodedMeta.delete(timestamp);
    }
    if (this.#decodedMeta.size > 0) this.#scheduleSettleFlush(decoder);
    this.#handle?.decoded(meta.header);
    // Coalesce to the single newest decoded frame per animation frame.
    this.#pendingPaint?.picture.close();
    this.#pendingPaint = {
      picture: frame,
      width: frame.displayWidth || frame.codedWidth,
      height: frame.displayHeight || frame.codedHeight,
      epoch: meta.header.epoch,
      config: meta.config,
    };
    this.#schedulePaint();
  }

  #schedulePaint(): void {
    if (this.#rafId !== null || this.#closed) return;
    const paint = () => {
      this.#rafId = null;
      const pending = this.#pendingPaint;
      this.#pendingPaint = null;
      if (!pending) return;
      const { picture, width, height } = pending;
      if (this.#closed) {
        picture.close();
        return;
      }
      try {
        if (this.#ctx && width > 0 && height > 0) {
          if (this.#canvas.width !== width || this.#canvas.height !== height) {
            this.#canvas.width = width;
            this.#canvas.height = height;
          }
          this.#ctx.drawImage(picture, 0, 0, width, height);
        }
        this.#shown(pending.epoch, pending.config);
      } finally {
        picture.close();
      }
    };
    if (typeof requestAnimationFrame === "function") {
      this.#rafId = requestAnimationFrame(paint);
    } else {
      paint();
    }
  }

  #decodeJpegFrame(header: MediaFrameHeader, payload: Uint8Array): void {
    const entry = { header, payload, config: this.#config };
    // Bound JPEG decoding to 1 active createImageBitmap + 1 newest pending slot so slow
    // decodes drop superseded intermediates instead of piling up parallel bitmap allocations.
    if (this.#activeJpeg !== null) {
      if (this.#queuedJpeg && !isNewerFrame(header, this.#queuedJpeg.header)) {
        this.#handle?.acknowledged(header);
        return;
      }
      if (this.#queuedJpeg) {
        this.#handle?.acknowledged(this.#queuedJpeg.header);
      }
      this.#queuedJpeg = entry;
      return;
    }
    this.#startJpegDecode(entry);
  }

  #startJpegDecode(entry: {
    readonly header: MediaFrameHeader;
    readonly payload: Uint8Array;
    readonly config: MediaConfigBody | null;
  }): void {
    const { header, payload, config: frameConfig } = entry;
    this.#activeJpeg = header;
    const revision = this.#pictureRevision;
    const blobBytes =
      payload.buffer instanceof ArrayBuffer
        ? new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength)
        : payload.slice();
    void createImageBitmap(new Blob([blobBytes], { type: "image/jpeg" }))
      .then(
        (bitmap) => {
          let handedOff = false;
          try {
            if (revision !== this.#pictureRevision || this.#closed || this.#protected()) return;
            this.#activeJpeg = null;
            if (this.#displayedJpeg && !isNewerFrame(header, this.#displayedJpeg)) {
              this.#handle?.acknowledged(header);
              return;
            }
            this.#displayedJpeg = { epoch: header.epoch, sequence: header.sequence };
            if (!this.#failedJpeg || !isNewerFrame(this.#failedJpeg, header)) {
              this.#failedJpeg = null;
              this.#cancelKeyReqTimer();
            }
            this.#handle?.decoded(header);
            this.#pendingPaint?.picture.close();
            this.#pendingPaint = {
              picture: bitmap,
              width: header.width,
              height: header.height,
              epoch: header.epoch,
              config: frameConfig,
            };
            handedOff = true;
            this.#schedulePaint();
          } finally {
            if (!handedOff) bitmap.close();
            if (revision === this.#pictureRevision && !this.#closed && !this.#protected()) {
              this.#drainQueuedJpeg();
            }
          }
        },
        () => {
          if (revision !== this.#pictureRevision || this.#closed) return;
          this.#activeJpeg = null;
          this.#handle?.acknowledged(header);
          const queuedIsNewer =
            this.#queuedJpeg !== null && isNewerFrame(this.#queuedJpeg.header, header);
          if (
            !queuedIsNewer &&
            (!this.#displayedJpeg || !isNewerFrame(this.#displayedJpeg, header))
          ) {
            if (!this.#failedJpeg || isNewerFrame(header, this.#failedJpeg)) {
              this.#failedJpeg = { epoch: header.epoch, sequence: header.sequence };
            }
            this.#askForKeyframe();
          }
          if (!this.#protected()) {
            this.#drainQueuedJpeg();
          }
        },
      )
      .catch(() => undefined);
  }

  #drainQueuedJpeg(): void {
    if (this.#activeJpeg !== null || this.#queuedJpeg === null) return;
    const next = this.#queuedJpeg;
    this.#queuedJpeg = null;
    this.#startJpegDecode(next);
  }

  #shown(epoch: number, config: MediaConfigBody | null): void {
    const nextConfig = config ?? this.#displayedConfig;
    const geometryRevision = nextConfig?.geometryRevision ?? 0;
    const changed =
      this.#picture !== "frame" ||
      this.#displayedConfig !== nextConfig ||
      this.#displayedEpoch !== epoch ||
      this.#displayedGeometryRevision !== geometryRevision;
    this.#picture = "frame";
    this.#displayedConfig = nextConfig;
    this.#displayedEpoch = epoch;
    this.#displayedGeometryRevision = geometryRevision;
    if (changed) this.#publish();
  }

  #drawBitmap(bitmap: ImageBitmap, width: number, height: number): void {
    if (!this.#ctx || width < 1 || height < 1) return;
    if (this.#canvas.width !== width || this.#canvas.height !== height) {
      this.#canvas.width = width;
      this.#canvas.height = height;
    }
    this.#ctx.drawImage(bitmap, 0, 0, width, height);
  }

  #protected(): boolean {
    return this.#state.phase === "protected";
  }

  /**
   * The producer withholds the picture (`protected`): nothing it showed stays on the canvas, and
   * nothing decoded or decoding before now is drawn later. The next picture starts at a keyframe.
   */
  #clearPicture(): void {
    this.#resetPictureDecodes();
    this.#ctx?.clearRect(0, 0, this.#canvas.width, this.#canvas.height);
    this.#picture = "none";
    this.#displayedConfig = null;
    this.#displayedEpoch = null;
    this.#displayedGeometryRevision = null;
  }

  #askForKeyframe(): void {
    const remaining = 1_000 - (performance.now() - this.#lastKeyReqMs);
    if (remaining > 0) {
      if (this.#keyReqTimer === null) {
        this.#keyReqTimer = setTimeout(() => {
          this.#keyReqTimer = null;
          if (this.#closed || !this.#handle || this.#protected()) return;
          if (!this.#waitingForKey) return;
          this.#failedJpeg = null;
          this.#lastKeyReqMs = performance.now();
          this.#handle.requestKeyframe();
        }, remaining);
      }
      return;
    }
    this.#cancelKeyReqTimer();
    this.#failedJpeg = null;
    this.#lastKeyReqMs = performance.now();
    this.#handle?.requestKeyframe();
  }

  #cancelKeyReqTimer(): void {
    if (this.#keyReqTimer === null) return;
    clearTimeout(this.#keyReqTimer);
    this.#keyReqTimer = null;
  }

  #recoverDecoder(): void {
    if (this.#closed) return;
    this.#closeDecoder();
    this.#lastKeyReqMs = -Infinity;
    this.#askForKeyframe();
  }

  #resetPictureDecodes(): void {
    this.#pictureRevision += 1;
    this.#closeDecoder();
    if (this.#activeJpeg) {
      this.#handle?.acknowledged(this.#activeJpeg);
      this.#activeJpeg = null;
    }
    if (this.#queuedJpeg) {
      this.#handle?.acknowledged(this.#queuedJpeg.header);
      this.#queuedJpeg = null;
    }
    this.#displayedJpeg = null;
    this.#failedJpeg = null;
    this.#cancelKeyReqTimer();
    this.#lastKeyReqMs = -Infinity;
  }

  #closeDecoder(): void {
    this.#cancelSettleTimer();
    this.#cancelKeyReqTimer();
    this.#waitingForKey = true;
    this.#decodedMeta.clear();
    this.#pendingPaint?.picture.close();
    this.#pendingPaint = null;
    const decoder = this.#decoder;
    this.#decoder = null;
    for (const header of this.#queued.splice(0)) this.#handle?.acknowledged(header);
    if (!decoder || decoder.state === "closed") return;
    try {
      decoder.close();
    } catch {
      // Ignore.
    }
  }

  #publish(): void {
    if (this.#closed) return;
    const state: MediaViewState = this.#unplayable
      ? { phase: "failed", reason: decoderUnsupportedReason, stale: true }
      : this.#state;
    this.#emit({
      key: this.key,
      phase: state.phase,
      ...(state.reason !== undefined ? { reason: state.reason } : {}),
      stale: state.stale,
      picture: this.#picture,
      config: this.#displayedConfig ?? this.#config,
      displayedEpoch: this.#displayedEpoch,
      displayedGeometryRevision: this.#displayedGeometryRevision,
    });
  }
}

let linkClient: MediaLinkClient | null = null;
const surfaces = new Map<string, StreamCanvasDecoder>();
const queuedAttachments: Array<Extract<ViewerWorkerCommand, { type: "attach" }>> = [];
let pendingPort: MessagePort | null = null;
let waitingForPortBind: ((port: MessagePort) => void) | null = null;

function emitState(snapshot: ViewerSurfaceSnapshot): void {
  self.postMessage({ type: "state", snapshot } satisfies ViewerWorkerEvent);
}

function attachSurface(cmd: Extract<ViewerWorkerCommand, { type: "attach" }>): void {
  surfaces.get(cmd.key)?.dispose();
  const client = linkClient;
  if (!client) {
    queuedAttachments.push(cmd);
    return;
  }
  const decoder = new StreamCanvasDecoder(
    cmd.key,
    cmd.canvas,
    emitState,
    (callbacks, viewLongSide) =>
      client.subscribe({
        target: cmd.target,
        mode: cmd.mode,
        viewLongSide,
        callbacks,
      }),
    cmd.viewLongSide,
    cmd.visible,
  );
  surfaces.set(cmd.key, decoder);
}

function setLinkClient(next: MediaLinkClient): void {
  linkClient?.dispose();
  linkClient = next;
  for (const pending of queuedAttachments.splice(0)) {
    attachSurface(pending);
  }
}

function createDeferredPortTransport(
  callbacks: BinaryMediaTransportCallbacks,
): BinaryMediaTransport {
  let inner: BinaryMediaTransport | null = null;
  let closed = false;
  let explicitClose = false;
  const queuedSends: Uint8Array[] = [];

  const bindPort = (port: MessagePort) => {
    if (closed) {
      try {
        port.close();
      } catch {
        // Ignore.
      }
      return;
    }
    inner = createPortTransport(port, {
      onOpen: () => {
        if (closed) return;
        for (const rec of queuedSends.splice(0)) inner?.send(rec);
        callbacks.onOpen();
      },
      onMessage: (record) => callbacks.onMessage(record),
      onClose: (code, reason) => {
        if (closed) return;
        closed = true;
        callbacks.onClose(code, reason);
        // Any remote/Main-initiated close (even code 1000) must request a fresh port
        // whenever subscriptions are still active; only suppress on explicit client close or 4010.
        if (!explicitClose && code !== 4010) {
          self.postMessage({ type: "port-closed", code, reason } satisfies ViewerWorkerEvent);
        }
      },
    });
  };

  if (pendingPort) {
    const port = pendingPort;
    pendingPort = null;
    bindPort(port);
  } else {
    waitingForPortBind = bindPort;
    self.postMessage({ type: "port-needed" } satisfies ViewerWorkerEvent);
  }

  return {
    get readyState() {
      if (closed) return "closed";
      return inner ? inner.readyState : "connecting";
    },
    send(record) {
      if (closed) return;
      if (inner) inner.send(record);
      else if (queuedSends.length < 128) queuedSends.push(record);
    },
    close(code, reason) {
      if (closed) return;
      closed = true;
      explicitClose = true;
      queuedSends.length = 0;
      if (waitingForPortBind === bindPort) waitingForPortBind = null;
      inner?.close(code, reason);
    },
  };
}

/** WebCodecs H.264 level 5.1 (`avc1.640033`) decodes up to 4096 pixels on the long side. */
const maxDecodableLongSide = 4_096;

function initPortModeClient(): void {
  if (linkClient) return;
  setLinkClient(
    new MediaLinkClient((cb) => createDeferredPortTransport(cb), {
      maxLongSide: maxDecodableLongSide,
      autoReconnect: false,
    }),
  );
}

const isDedicatedWorker =
  typeof self !== "undefined" &&
  typeof (self as { document?: unknown }).document === "undefined" &&
  typeof self.postMessage === "function";

if (isDedicatedWorker) {
  self.onmessage = (event: MessageEvent<ViewerWorkerCommand>) => {
    const cmd = event.data;
    if (!cmd || typeof cmd !== "object") return;
    switch (cmd.type) {
      case "connect-ws":
        setLinkClient(
          new MediaLinkClient((cb) => createWebSocketTransport(cmd.url, cb), {
            maxLongSide: maxDecodableLongSide,
            idleDisconnectMs: 15_000,
          }),
        );
        return;
      case "init-port-mode":
        initPortModeClient();
        return;
      case "connect-port": {
        initPortModeClient();
        if (waitingForPortBind) {
          const bind = waitingForPortBind;
          waitingForPortBind = null;
          bind(cmd.port);
          return;
        }
        pendingPort?.close();
        pendingPort = cmd.port;
        linkClient?.reconnect();
        return;
      }
      case "attach":
        attachSurface(cmd);
        return;
      case "resize":
        surfaces.get(cmd.key)?.resize(cmd.viewLongSide);
        return;
      case "visible":
        surfaces.get(cmd.key)?.setVisible(cmd.visible);
        return;
      case "detach": {
        const existing = surfaces.get(cmd.key);
        if (existing) {
          surfaces.delete(cmd.key);
          existing.dispose();
        }
        return;
      }
      case "pause":
        linkClient?.pause();
        return;
      case "resume":
        linkClient?.resume();
        return;
      case "reconnect":
        linkClient?.reconnect();
        return;
      case "nudge-reconnect":
        linkClient?.nudgeReconnect();
        return;
      case "dispose":
        waitingForPortBind = null;
        pendingPort?.close();
        pendingPort = null;
        for (const s of surfaces.values()) s.dispose();
        surfaces.clear();
        linkClient?.dispose();
        linkClient = null;
        return;
    }
  };
}
