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
  browserFrameCornerRadii,
  browserPictureContentRect,
} from "@opensteer/shared/browserPresentation";
import {
  MediaLinkClient,
  type BinaryMediaTransport,
  type BinaryMediaTransportCallbacks,
  type MediaSubscriptionCallbacks,
  type MediaSubscriptionHandle,
  type MediaViewPhase,
  type MediaViewState,
} from "@opensteer/client/media";

/** Stage box geometry in CSS pixels plus DPR and ground fill for atomic worker letterboxing. */
export interface MediaSurfacePresentation {
  readonly width: number;
  readonly height: number;
  readonly dpr: number;
  readonly allowUpscale: boolean;
  readonly background: string;
}

/** Exact backing-pixel picture rectangle last painted inside a stage-backed canvas. */
export interface MediaPaintedStageBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly backingWidth: number;
  readonly backingHeight: number;
}

export type ViewerWorkerCommand =
  | { readonly type: "connect-ws"; readonly url: string }
  | { readonly type: "init-port-mode" }
  | { readonly type: "connect-port"; readonly request: number; readonly port: MessagePort | null }
  | { readonly type: "preconnect" | "release-preconnect"; readonly key: string }
  | {
      readonly type: "attach";
      readonly key: string;
      readonly target: MediaSubscribeTarget;
      readonly mode: "control" | "watch";
      readonly canvas: OffscreenCanvas;
      readonly viewLongSide: number;
      readonly visible: boolean;
      readonly surface?: MediaSurfacePresentation | null;
    }
  | { readonly type: "resize"; readonly key: string; readonly viewLongSide: number }
  | {
      readonly type: "surface";
      readonly key: string;
      readonly surface: MediaSurfacePresentation | null;
    }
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
  /** No frame of the current subscription has been drawn: what the canvas shows is an earlier picture. */
  readonly stale: boolean;
  /**
   * What the canvas shows: nothing yet (or nothing again: a protected picture is cleared), the
   * poster, or a decoded frame.
   */
  readonly picture: "none" | "poster" | "frame";
  /** The CONFIG of the frame drawn, once one is; before that, the newest CONFIG. */
  readonly config: MediaConfigBody | null;
  readonly posterSize?: { readonly width: number; readonly height: number };
  /** Present when painted into a stage-backed canvas; describes the exact picture sub-rect in backing pixels. */
  readonly stageBox?: MediaPaintedStageBox;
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
      readonly request: number;
    };

/** This browser has no decoder for the stream's H.264: `readMediaPicture` offers no Retry. */
const decoderUnsupportedReason = "decoder-unsupported";

const bufferedPictureSettleMs = 250;
const decoderStallMs = 900;
const maxDecodeAgeMs = 1_800;
const maxStagedConfigs = 8;

function isValidSurface(
  surface: MediaSurfacePresentation | null | undefined,
): surface is MediaSurfacePresentation {
  return (
    surface !== null &&
    surface !== undefined &&
    Number.isFinite(surface.width) &&
    surface.width > 0 &&
    Number.isFinite(surface.height) &&
    surface.height > 0 &&
    Number.isFinite(surface.dpr) &&
    surface.dpr > 0
  );
}

function samePaintedStageBox(
  left: MediaPaintedStageBox | null,
  right: MediaPaintedStageBox | null,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return (
    left.x === right.x &&
    left.y === right.y &&
    left.width === right.width &&
    left.height === right.height &&
    left.backingWidth === right.backingWidth &&
    left.backingHeight === right.backingHeight
  );
}

function sameSurface(
  left: MediaSurfacePresentation | null,
  right: MediaSurfacePresentation | null,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return (
    left.width === right.width &&
    left.height === right.height &&
    left.dpr === right.dpr &&
    left.allowUpscale === right.allowUpscale &&
    left.background === right.background
  );
}

function traceRoundedRect(
  ctx: OffscreenCanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  radii: readonly [number, number, number, number],
): void {
  if (typeof ctx.roundRect === "function") {
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, [...radii]);
    return;
  }
  const [tl, tr, br, bl] = radii;
  ctx.beginPath();
  ctx.moveTo(x + tl, y);
  ctx.lineTo(x + w - tr, y);
  if (tr > 0) ctx.arcTo(x + w, y, x + w, y + tr, tr);
  ctx.lineTo(x + w, y + h - br);
  if (br > 0) ctx.arcTo(x + w, y + h, x + w - br, y + h, br);
  ctx.lineTo(x + bl, y + h);
  if (bl > 0) ctx.arcTo(x, y + h, x, y + h - bl, bl);
  ctx.lineTo(x, y + tl);
  if (tl > 0) ctx.arcTo(x, y, x + tl, y, tl);
  ctx.closePath();
}

const H264_DECODER_CONFIGS: readonly VideoDecoderConfig[] = [
  { codec: "avc1.640033", hardwareAcceleration: "prefer-hardware", optimizeForLatency: true },
  { codec: "avc1.640033", hardwareAcceleration: "no-preference", optimizeForLatency: true },
  { codec: "avc1.42e033", hardwareAcceleration: "prefer-software", optimizeForLatency: true },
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
  #surface: MediaSurfacePresentation | null = null;
  #state: MediaViewState = { phase: "connecting", stale: true };
  #picture: ViewerSurfaceSnapshot["picture"] = "none";
  #posterSize: { readonly width: number; readonly height: number } | null = null;
  #paintImmediately = true;
  #recovering = false;
  #config: MediaConfigBody | null = null;
  /** Staged per-epoch configs so a new CONFIG never tears down an active decoder prematurely. */
  readonly #configsByEpoch = new Map<number, MediaConfigBody>();
  #displayedConfig: MediaConfigBody | null = null;
  #displayedEpoch: number | null = null;
  #displayedGeometryRevision: number | null = null;
  #paintedStageBox: MediaPaintedStageBox | null = null;
  #publishedStageBox: MediaPaintedStageBox | null = null;

  #decoder: VideoDecoder | null = null;
  #decoderConfigIndex = 0;
  #decoderProducedFrame = false;
  #activeCodec: MediaFrameHeader["codec"] | null = null;
  #activeDecodeEpoch: number | null = null;
  #activeDecodeWidth = 0;
  #activeDecodeHeight = 0;
  #displayedPosition: FramePosition | null = null;
  #decodeTimestamp = 0;
  #waitingForKey = true;
  #lastKeyReqMs = -Infinity;
  #keyReqTimer: ReturnType<typeof setTimeout> | null = null;
  readonly #queued: MediaFrameHeader[] = [];
  readonly #decodedMeta = new Map<
    number,
    {
      readonly submitted: number;
      readonly header: MediaFrameHeader;
      readonly config: MediaConfigBody | null;
    }
  >();
  #lastArrival = 0;
  #lastOutput = 0;
  #progressTimer: ReturnType<typeof setTimeout> | null = null;
  #settleTimer: ReturnType<typeof setTimeout> | null = null;

  #pendingPaint: {
    readonly picture: VideoFrame | ImageBitmap;
    readonly width: number;
    readonly height: number;
    readonly header: MediaFrameHeader;
    readonly config: MediaConfigBody | null;
  } | null = null;
  /** Last painted picture retained in stage-presentation mode so stage resizes repaint without flashing. */
  #retainedPicture: {
    readonly picture: VideoFrame | ImageBitmap;
    readonly width: number;
    readonly height: number;
    config: MediaConfigBody | null;
    readonly isPoster: boolean;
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
    surface: MediaSurfacePresentation | null = null,
  ) {
    this.key = key;
    this.#canvas = canvas;
    this.#ctx = canvas.getContext("2d", { alpha: false });
    canvas.addEventListener?.("contextlost", this.#contextLost);
    canvas.addEventListener?.("contextrestored", this.#contextRestored);
    this.#emit = emit;
    this.#subscribe = subscribe;
    this.#viewLongSide = viewLongSide;
    this.#surface = isValidSurface(surface) ? surface : null;
    if (visible) this.setVisible(true);
    else this.#publish();
  }

  resize(viewLongSide: number): void {
    this.#viewLongSide = viewLongSide;
    this.#handle?.setViewLongSide(viewLongSide);
  }

  setSurface(surface: MediaSurfacePresentation | null): void {
    const next = isValidSurface(surface) ? surface : null;
    if (sameSurface(this.#surface, next)) return;
    this.#surface = next;
    if (!next) {
      this.#releaseRetainedPicture();
      this.#paintedStageBox = null;
      if (this.#publishedStageBox !== null) this.#publish();
      return;
    }
    if (
      this.#retainedPicture &&
      !this.#closed &&
      !this.#protected() &&
      this.#ctx &&
      !this.#ctx.isContextLost?.()
    ) {
      const ok = this.#draw(
        this.#retainedPicture.picture,
        this.#retainedPicture.width,
        this.#retainedPicture.height,
        this.#retainedPicture.config,
        this.#retainedPicture.isPoster,
      );
      if (!ok) {
        this.#failRetainedRedraw(this.#retainedPicture.isPoster);
      } else if (!samePaintedStageBox(this.#paintedStageBox, this.#publishedStageBox)) {
        this.#publish();
      }
    }
  }

  /** A hidden view holds no subscription; showing it again subscribes, which brings a keyframe. */
  setVisible(visible: boolean): void {
    if (this.#closed || this.#unplayable || visible === (this.#handle !== null)) return;
    if (visible) {
      this.#handle = this.#subscribe(
        {
          onState: (state) => this.onState(state),
          onReset: () => {
            this.#config = null;
            this.#configsByEpoch.clear();
            this.#resetPictureDecodes();
          },
          onConfig: (config) => this.onConfig(config),
          onFrame: (header, payload) => this.onFrame(header, payload),
          onPoster: (header, payload) => this.onPoster(header, payload),
        },
        this.#viewLongSide,
      );
      return;
    }
    this.#resetPictureDecodes();
    this.#releaseRetainedPicture();
    this.#config = null;
    this.#configsByEpoch.clear();
    this.#handle?.unsubscribe();
    this.#handle = null;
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
    // Stage each epoch's CONFIG without tearing down the live decoder prematurely:
    // the active decoder switches cleanly when the first frame of the new epoch arrives.
    this.#configsByEpoch.delete(config.epoch);
    this.#configsByEpoch.set(config.epoch, config);
    if (this.#configsByEpoch.size > maxStagedConfigs) {
      const oldest = this.#configsByEpoch.keys().next().value;
      if (oldest !== undefined && oldest !== config.epoch) this.#configsByEpoch.delete(oldest);
    }
    this.#config = config;
    if (this.#picture === "frame") {
      // A late CONFIG can describe a frame already drawn by this subscription.
      if (this.#displayedConfig || this.#state.stale || this.#displayedEpoch !== config.epoch)
        return;
      if (this.#retainedPicture && !this.#retainedPicture.isPoster && this.#surface) {
        const ok = this.#draw(
          this.#retainedPicture.picture,
          this.#retainedPicture.width,
          this.#retainedPicture.height,
          config,
          false,
        );
        if (!ok) {
          this.#failRetainedRedraw(false);
          return;
        }
        this.#retainedPicture.config = config;
      }
      this.#displayedConfig = config;
      this.#displayedGeometryRevision = config.geometryRevision;
    }
    this.#publish();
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
        let retained = false;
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
          const posterConfig = this.#configForEpoch(header.epoch);
          if (!this.#draw(bitmap, header.width, header.height, posterConfig, true)) return;
          if (this.#surface) {
            this.#retainPicture(bitmap, header.width, header.height, posterConfig, true);
            retained = true;
          }
          this.#picture = "poster";
          this.#posterSize = { width: header.width, height: header.height };
          this.#publish();
        } finally {
          if (!retained) bitmap.close();
        }
      })
      .catch(() => undefined);
  }

  onFrame(header: MediaFrameHeader, payload: Uint8Array): void {
    if (this.#closed) return;
    // Frames that cannot be shown still return credit. Restoration needs a fresh keyframe.
    if (this.#protected() || this.#ctx?.isContextLost?.()) {
      this.#waitingForKey = true;
      this.#handle?.acknowledged(header);
      return;
    }
    const key = isKeyFrame(header);
    // Drop late frames belonging to an epoch strictly older than the active decode epoch
    // across both H.264 and JPEG pipelines.
    if (this.#activeDecodeEpoch !== null && header.epoch < this.#activeDecodeEpoch) {
      this.#handle?.acknowledged(header);
      return;
    }
    // Switching codecs within a subscription invalidates the outgoing pipeline cleanly while
    // retaining the currently displayed picture until the replacement frame paints.
    if (this.#activeCodec !== null && this.#activeCodec !== header.codec) {
      if (!key) {
        this.#waitingForKey = true;
        this.#handle?.acknowledged(header);
        if (!this.#recovering) this.#askForKeyframe();
        return;
      }
      if (this.#activeCodec === MediaCodec.H264_ANNEX_B) {
        this.#closeDecoder({
          preservePendingPaint: true,
          immediatePaint: this.#picture === "none",
        });
      } else {
        this.#cancelJpegDecodes();
      }
      this.#activeCodec = null;
    }
    if (header.codec === MediaCodec.JPEG) {
      this.#activeCodec = MediaCodec.JPEG;
      this.#activeDecodeEpoch = header.epoch;
      this.#decodeJpegFrame(header, payload);
      return;
    }
    // Switch epochs only once a frame of the new epoch actually arrives.
    if (this.#activeDecodeEpoch !== null && header.epoch > this.#activeDecodeEpoch) {
      if (!key) {
        this.#waitingForKey = true;
        this.#handle?.acknowledged(header);
        if (!this.#recovering) this.#askForKeyframe();
        return;
      }
      if (header.width !== this.#activeDecodeWidth || header.height !== this.#activeDecodeHeight) {
        this.#switchDecoderForResize();
      }
    } else if (
      key &&
      this.#activeDecodeWidth > 0 &&
      (header.width !== this.#activeDecodeWidth || header.height !== this.#activeDecodeHeight)
    ) {
      this.#switchDecoderForResize();
    }
    // The Host starts every subscription at a keyframe. Flushing or recovering the decoder
    // can require another keyframe during the same subscription.
    if (this.#waitingForKey && !key) {
      this.#handle?.acknowledged(header);
      if (!this.#recovering) this.#askForKeyframe();
      return;
    }
    if (!this.#ensureH264Decoder()) {
      this.#handle?.acknowledged(header);
      return;
    }
    this.#recovering = false;

    this.#waitingForKey = false;
    this.#cancelKeyReqTimer();
    const decoder = this.#decoder!;
    const timestamp = ++this.#decodeTimestamp;
    this.#lastArrival = performance.now();
    this.#decodedMeta.set(timestamp, {
      submitted: this.#lastArrival,
      header,
      config: this.#configForEpoch(header.epoch),
    });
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
      this.#activeCodec = header.codec;
      this.#activeDecodeEpoch = header.epoch;
      this.#activeDecodeWidth = header.width;
      this.#activeDecodeHeight = header.height;
    } catch (error) {
      this.#recoverDecoder(error);
      return;
    }
    this.#watchProgress(decoder);
    this.#scheduleSettleFlush(decoder);
  }

  dispose(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#canvas.removeEventListener?.("contextlost", this.#contextLost);
    this.#canvas.removeEventListener?.("contextrestored", this.#contextRestored);
    this.#resetPictureDecodes();
    this.#releaseRetainedPicture();
    this.#configsByEpoch.clear();
    this.#handle?.unsubscribe();
    this.#handle = null;
  }

  #ensureH264Decoder(): boolean {
    if (this.#decoder && this.#decoder.state === "configured") return true;
    if (this.#decoder) this.#closeDecoder();
    if (typeof VideoDecoder === "undefined" || typeof EncodedVideoChunk === "undefined")
      return this.#cannotPlay();
    // Each profile this browser refuses outright falls back to the next; refusing all of them
    // means it cannot play the stream at all.
    for (;;) {
      const decoder: VideoDecoder = new VideoDecoder({
        output: (frame) => this.#onDecodedVideoFrame(decoder, frame),
        error: (error) => {
          if (decoder === this.#decoder) this.#recoverDecoder(error);
        },
      });
      try {
        decoder.configure(
          H264_DECODER_CONFIGS[this.#decoderConfigIndex] ?? H264_DECODER_CONFIGS[0]!,
        );
        decoder.addEventListener("dequeue", () => this.#releaseCredit(decoder));
        this.#decoder = decoder;
        this.#decoderProducedFrame = false;
        return true;
      } catch (error) {
        try {
          decoder.close();
        } catch {
          // Ignore.
        }
        if (!(
          error instanceof TypeError ||
          (error instanceof DOMException && error.name === "NotSupportedError")
        )) {
          this.#recoverDecoder();
          return false;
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
    this.#releaseRetainedPicture();
    this.#handle?.unsubscribe();
    this.#handle = null;
    this.#publish();
    return false;
  }

  #releaseCredit(decoder: VideoDecoder): void {
    if (decoder !== this.#decoder) return;
    // Credit is cumulative. One dequeue can take the entire replay in one turn.
    const taken = this.#queued.length - decoder.decodeQueueSize;
    if (taken > 0) {
      const last = this.#queued[taken - 1]!;
      if (taken === this.#queued.length) this.#queued.length = 0;
      else this.#queued.splice(0, taken);
      this.#handle?.acknowledged(last);
    }
    if (decoder.decodeQueueSize === 0) this.#scheduleSettleFlush(decoder);
  }

  #watchProgress(decoder: VideoDecoder): void {
    if (decoder !== this.#decoder || this.#progressTimer !== null) return;
    const oldest = this.#decodedMeta.values().next().value;
    if (!oldest) return;
    const deadline = Math.min(
      oldest.submitted + maxDecodeAgeMs,
      Math.max(oldest.submitted, this.#lastOutput) + decoderStallMs,
    );
    const delay = deadline - performance.now();
    if (delay <= 0) {
      this.#recoverDecoder();
      return;
    }
    this.#progressTimer = setTimeout(() => {
      this.#progressTimer = null;
      this.#watchProgress(decoder);
    }, Math.ceil(delay));
  }

  #scheduleSettleFlush(decoder: VideoDecoder): void {
    if (
      decoder !== this.#decoder ||
      this.#settleTimer !== null ||
      !this.#decodedMeta.size ||
      this.#waitingForKey
    )
      return;
    // Drain only after both input and output have been quiet. A busy queue wakes this
    // check on dequeue. The independent progress deadline handles a wedged queue.
    const quietSince = Math.max(this.#lastArrival, this.#lastOutput);
    this.#settleTimer = setTimeout(
      () => {
        this.#settleTimer = null;
        if (decoder !== this.#decoder || !this.#decodedMeta.size || decoder.decodeQueueSize > 0)
          return;
        if (Math.max(this.#lastArrival, this.#lastOutput) !== quietSince) {
          this.#scheduleSettleFlush(decoder);
          return;
        }
        this.#waitingForKey = true;
        void decoder.flush().catch(() => {
          if (decoder === this.#decoder) this.#recoverDecoder();
        });
      },
      Math.max(0, Math.ceil(quietSince + bufferedPictureSettleMs - performance.now())),
    );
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
    this.#decoderProducedFrame = true;
    this.#lastOutput = performance.now();
    // An older chunk can no longer supply the newest picture.
    for (const timestamp of this.#decodedMeta.keys()) {
      if (timestamp > frame.timestamp) break;
      this.#decodedMeta.delete(timestamp);
    }
    if (this.#decodedMeta.size === 0) this.#cancelSettleTimer();
    // Coalesce to the single newest decoded frame per animation frame without regressing order.
    if (
      !this.#queuePendingPaint(
        frame,
        frame.displayWidth || frame.codedWidth,
        frame.displayHeight || frame.codedHeight,
        meta.header,
        meta.config,
      )
    ) {
      frame.close();
    }
  }

  #queuePendingPaint(
    picture: VideoFrame | ImageBitmap,
    width: number,
    height: number,
    header: MediaFrameHeader,
    config: MediaConfigBody | null,
  ): boolean {
    if (this.#pendingPaint && !isNewerFrame(header, this.#pendingPaint.header)) return false;
    if (this.#displayedPosition && !isNewerFrame(header, this.#displayedPosition)) return false;
    this.#pendingPaint?.picture.close();
    this.#pendingPaint = { picture, width, height, header, config };
    this.#schedulePaint();
    return true;
  }

  #schedulePaint(): void {
    if (this.#rafId !== null || this.#closed) return;
    const paint = () => {
      this.#rafId = null;
      const pending = this.#pendingPaint;
      this.#pendingPaint = null;
      if (!pending) return;
      const { picture, width, height, header, config } = pending;
      const resolvedConfig = this.#resolveFrameConfig(header.epoch, config);
      let retained = false;
      try {
        if (this.#closed) return;
        if (this.#draw(picture, width, height, resolvedConfig, false)) {
          if (this.#surface) {
            this.#retainPicture(picture, width, height, resolvedConfig, false);
            retained = true;
          }
          this.#shown(header, resolvedConfig);
        } else if (this.#ctx?.isContextLost?.()) this.#contextLost();
        else this.#recoverDecoder();
      } finally {
        if (!retained) picture.close();
      }
    };
    if (!this.#paintImmediately && typeof requestAnimationFrame === "function") {
      this.#rafId = requestAnimationFrame(paint);
    } else {
      paint();
    }
  }

  #decodeJpegFrame(header: MediaFrameHeader, payload: Uint8Array): void {
    const entry = { header, payload, config: this.#configForEpoch(header.epoch) };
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
            this.#handle?.acknowledged(header);
            handedOff = this.#queuePendingPaint(
              bitmap,
              header.width,
              header.height,
              header,
              frameConfig,
            );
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

  #configForEpoch(epoch: number): MediaConfigBody | null {
    return this.#configsByEpoch.get(epoch) ?? (this.#config?.epoch === epoch ? this.#config : null);
  }

  #resolveFrameConfig(epoch: number, config: MediaConfigBody | null): MediaConfigBody | null {
    return config?.epoch === epoch ? config : this.#configForEpoch(epoch);
  }

  #shown(header: MediaFrameHeader, config: MediaConfigBody | null): void {
    const { epoch } = header;
    const nextConfig = this.#resolveFrameConfig(epoch, config);
    const geometryRevision = nextConfig?.geometryRevision ?? 0;
    const changed =
      this.#picture !== "frame" ||
      this.#displayedConfig !== nextConfig ||
      this.#displayedEpoch !== epoch ||
      this.#displayedGeometryRevision !== geometryRevision ||
      !samePaintedStageBox(this.#paintedStageBox, this.#publishedStageBox);
    this.#paintImmediately = false;
    this.#picture = "frame";
    this.#posterSize = null;
    this.#displayedConfig = nextConfig;
    this.#displayedEpoch = epoch;
    this.#displayedGeometryRevision = geometryRevision;
    this.#displayedPosition = { epoch, sequence: header.sequence };
    // decoded() can synchronously publish the transition to fresh. All fields must
    // already name the drawn picture when that callback runs.
    const previous = this.#state;
    this.#handle?.decoded(header);
    if (changed && this.#state === previous) this.#publish();
  }

  readonly #contextLost = () => {
    if (this.#closed) return;
    this.#clearPicture();
    this.#publish();
  };

  readonly #contextRestored = () => {
    if (this.#closed || this.#protected()) return;
    this.#waitingForKey = true;
    this.#askForKeyframe();
  };

  #retainPicture(
    picture: VideoFrame | ImageBitmap,
    width: number,
    height: number,
    config: MediaConfigBody | null,
    isPoster: boolean,
  ): void {
    const previous = this.#retainedPicture;
    this.#retainedPicture = { picture, width, height, config, isPoster };
    if (previous && previous.picture !== picture) {
      try {
        previous.picture.close();
      } catch {
        // Ignore close errors.
      }
    }
  }

  #releaseRetainedPicture(): void {
    const retained = this.#retainedPicture;
    this.#retainedPicture = null;
    if (!retained) return;
    try {
      retained.picture.close();
    } catch {
      // Ignore close errors.
    }
  }

  #draw(
    picture: VideoFrame | ImageBitmap,
    width: number,
    height: number,
    config: MediaConfigBody | null = null,
    isPoster = false,
  ): boolean {
    const ctx = this.#ctx;
    if (!ctx || width < 1 || height < 1 || ctx.isContextLost?.()) return false;
    try {
      const surface = this.#surface;
      if (!surface) {
        this.#paintedStageBox = null;
        if (this.#canvas.width !== width) this.#canvas.width = width;
        if (this.#canvas.height !== height) this.#canvas.height = height;
        ctx.drawImage(picture, 0, 0, width, height);
        return !ctx.isContextLost?.();
      }

      const backingW = Math.max(1, Math.round(surface.width * surface.dpr));
      const backingH = Math.max(1, Math.round(surface.height * surface.dpr));
      if (this.#canvas.width !== backingW) this.#canvas.width = backingW;
      if (this.#canvas.height !== backingH) this.#canvas.height = backingH;

      const container = { left: 0, top: 0, width: surface.width, height: surface.height };
      const capture =
        config && (config.captureRevision !== undefined || config.crop)
          ? {
              width: config.crop?.width ?? config.viewportWidth,
              height: config.crop?.height ?? config.viewportHeight,
            }
          : undefined;
      const rect = config
        ? browserPictureContentRect(
            container,
            {
              rasterWidth: config.captureWidth || width,
              rasterHeight: config.captureHeight || height,
              viewportWidth: config.viewportWidth,
              viewportHeight: config.viewportHeight,
              capture,
            },
            surface.allowUpscale,
          )
        : browserPictureContentRect(
            container,
            {
              rasterWidth: width,
              rasterHeight: height,
              viewportWidth: width,
              viewportHeight: height,
            },
            isPoster || surface.allowUpscale,
          );
      if (!rect) return false;

      const radii = browserFrameCornerRadii(container, rect);
      const hasRadius = radii.some((r) => r > 0);
      const dx = rect.left * surface.dpr;
      const dy = rect.top * surface.dpr;
      const dw = rect.width * surface.dpr;
      const dh = rect.height * surface.dpr;
      const fullBleed =
        !hasRadius &&
        dx <= 0.5 &&
        dy <= 0.5 &&
        Math.abs(dw - backingW) <= 1 &&
        Math.abs(dh - backingH) <= 1;

      if ("imageSmoothingEnabled" in ctx) ctx.imageSmoothingEnabled = true;
      if ("imageSmoothingQuality" in ctx) ctx.imageSmoothingQuality = "high";

      if (fullBleed) {
        ctx.drawImage(picture, 0, 0, backingW, backingH);
        const ok = !ctx.isContextLost?.();
        if (ok) {
          this.#paintedStageBox = {
            x: 0,
            y: 0,
            width: backingW,
            height: backingH,
            backingWidth: backingW,
            backingHeight: backingH,
          };
        }
        return ok;
      }

      if (typeof ctx.fillRect === "function") {
        ctx.fillStyle = surface.background;
        ctx.fillRect(0, 0, backingW, backingH);
      }
      if (hasRadius && typeof ctx.save === "function" && typeof ctx.clip === "function") {
        const scaledRadii = [
          radii[0] * surface.dpr,
          radii[1] * surface.dpr,
          radii[2] * surface.dpr,
          radii[3] * surface.dpr,
        ] as const;
        ctx.save();
        try {
          traceRoundedRect(ctx, dx, dy, dw, dh, scaledRadii);
          ctx.clip();
          ctx.drawImage(picture, dx, dy, dw, dh);
        } finally {
          ctx.restore();
        }
      } else {
        ctx.drawImage(picture, dx, dy, dw, dh);
      }
      const ok = !ctx.isContextLost?.();
      if (ok) {
        const x = Math.max(0, Math.min(backingW - 1, Math.round(dx)));
        const y = Math.max(0, Math.min(backingH - 1, Math.round(dy)));
        this.#paintedStageBox = {
          x,
          y,
          width: Math.max(1, Math.min(backingW - x, Math.round(dw))),
          height: Math.max(1, Math.min(backingH - y, Math.round(dh))),
          backingWidth: backingW,
          backingHeight: backingH,
        };
      }
      return ok;
    } catch {
      return false;
    }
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
    this.#releaseRetainedPicture();
    this.#configsByEpoch.clear();
    this.#ctx?.clearRect(0, 0, this.#canvas.width, this.#canvas.height);
    this.#picture = "none";
    this.#posterSize = null;
    this.#displayedConfig = null;
    this.#displayedEpoch = null;
    this.#displayedGeometryRevision = null;
    this.#displayedPosition = null;
    this.#paintedStageBox = null;
  }

  #failRetainedRedraw(isPoster: boolean): void {
    this.#releaseRetainedPicture();
    this.#paintedStageBox = null;
    if (isPoster) {
      if (this.#picture === "poster") {
        this.#picture = "none";
        this.#posterSize = null;
      }
      if (this.#ctx?.isContextLost?.()) this.#contextLost();
      else this.#publish();
      return;
    }
    if (this.#picture === "frame") {
      this.#picture = "none";
      this.#displayedConfig = null;
      this.#displayedEpoch = null;
      this.#displayedGeometryRevision = null;
      this.#displayedPosition = null;
    }
    if (this.#ctx?.isContextLost?.()) {
      this.#contextLost();
      return;
    }
    this.#recoverDecoder();
    this.#publish();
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

  #recoverDecoder(error?: unknown): void {
    if (this.#closed) return;
    const unsupported = error instanceof Error && error.name === "NotSupportedError";
    // A stall before first output is as much a reason to try the next profile as a decode error.
    if (this.#decoder && (unsupported || !this.#decoderProducedFrame)) {
      if (this.#decoderConfigIndex + 1 < H264_DECODER_CONFIGS.length) {
        this.#decoderConfigIndex += 1;
      } else if (unsupported) {
        this.#cannotPlay();
        return;
      }
    }
    this.#closeDecoder();
    this.#recovering = true;
    this.#askForKeyframe();
  }

  #cancelJpegDecodes(): void {
    this.#pictureRevision += 1;
    const last = this.#queuedJpeg?.header ?? this.#activeJpeg;
    if (last) this.#handle?.acknowledged(last);
    this.#activeJpeg = null;
    this.#queuedJpeg = null;
    this.#displayedJpeg = null;
    this.#failedJpeg = null;
    this.#cancelKeyReqTimer();
  }

  #resetPictureDecodes(): void {
    this.#closeDecoder();
    this.#cancelJpegDecodes();
    this.#activeCodec = null;
    this.#displayedPosition = null;
    this.#recovering = false;
    this.#lastKeyReqMs = -Infinity;
  }

  /**
   * Replaces the H.264 decoder on an incoming coded-dimension change while preserving
   * any already-decoded pending paint and keeping mid-stream updates on rAF.
   */
  #switchDecoderForResize(): void {
    this.#closeDecoder({ preservePendingPaint: true, immediatePaint: this.#picture === "none" });
  }

  #closeDecoder(options?: {
    readonly preservePendingPaint?: boolean;
    readonly immediatePaint?: boolean;
  }): void {
    const preservePendingPaint = options?.preservePendingPaint === true;
    this.#paintImmediately = options?.immediatePaint ?? true;
    if (!preservePendingPaint) {
      if (this.#rafId !== null) cancelAnimationFrame(this.#rafId);
      this.#rafId = null;
      this.#pendingPaint?.picture.close();
      this.#pendingPaint = null;
    }
    if (this.#progressTimer !== null) clearTimeout(this.#progressTimer);
    this.#progressTimer = null;
    this.#cancelSettleTimer();
    this.#cancelKeyReqTimer();
    this.#waitingForKey = true;
    this.#activeDecodeEpoch = null;
    this.#activeDecodeWidth = 0;
    this.#activeDecodeHeight = 0;
    this.#decodedMeta.clear();
    const decoder = this.#decoder;
    this.#decoder = null;
    const last = this.#queued.at(-1);
    this.#queued.length = 0;
    if (last) this.#handle?.acknowledged(last);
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
    const posterSize =
      this.#picture === "poster"
        ? (this.#posterSize ?? { width: this.#canvas.width, height: this.#canvas.height })
        : undefined;
    this.#publishedStageBox = this.#paintedStageBox;
    this.#emit({
      key: this.key,
      phase: state.phase,
      ...(state.reason !== undefined ? { reason: state.reason } : {}),
      stale: state.stale || this.#picture !== "frame",
      picture: this.#picture,
      ...(posterSize ? { posterSize } : {}),
      ...(this.#paintedStageBox ? { stageBox: this.#paintedStageBox } : {}),
      config: this.#picture === "frame" ? this.#displayedConfig : this.#config,
      displayedEpoch: this.#displayedEpoch,
      displayedGeometryRevision: this.#displayedGeometryRevision,
    });
  }
}

let linkClient: MediaLinkClient | null = null;
const surfaces = new Map<string, StreamCanvasDecoder>();
const queuedAttachments: Array<Extract<ViewerWorkerCommand, { type: "attach" }>> = [];
let nextPortRequest = 0;
let waitingForPort: { request: number; bind: (port: MessagePort | null) => void } | null = null;
const preconnects = new Map<string, () => void>();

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
    cmd.surface ?? null,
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
  const request = ++nextPortRequest;
  waitingForPort = {
    request,
    bind(port) {
      if (port) inner = createPortTransport(port, callbacks);
      else callbacks.onClose(1006, "port-unavailable");
    },
  };
  self.postMessage({ type: "port-needed", request } satisfies ViewerWorkerEvent);
  return {
    get readyState() {
      return inner?.readyState ?? "connecting";
    },
    send(record) {
      inner?.send(record);
    },
    close(code, reason) {
      if (waitingForPort?.request === request) waitingForPort = null;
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
      idleDisconnectMs: 15_000,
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
        if (waitingForPort?.request !== cmd.request) {
          try {
            cmd.port?.postMessage({ type: "close", code: 1000, reason: "stale-port" });
          } catch {
            // The port may already be disconnected.
          }
          cmd.port?.close();
          return;
        }
        const { bind } = waitingForPort;
        waitingForPort = null;
        bind(cmd.port);
        return;
      }
      case "preconnect": {
        const release = linkClient?.preconnect(() => preconnects.delete(cmd.key));
        if (release) preconnects.set(cmd.key, release);
        return;
      }
      case "release-preconnect":
        preconnects.get(cmd.key)?.();
        preconnects.delete(cmd.key);
        return;
      case "attach":
        attachSurface(cmd);
        return;
      case "resize": {
        const active = surfaces.get(cmd.key);
        if (active) {
          active.resize(cmd.viewLongSide);
        } else {
          const queuedIdx = queuedAttachments.findIndex((entry) => entry.key === cmd.key);
          if (queuedIdx !== -1) {
            queuedAttachments[queuedIdx] = {
              ...queuedAttachments[queuedIdx]!,
              viewLongSide: cmd.viewLongSide,
            };
          }
        }
        return;
      }
      case "surface": {
        const active = surfaces.get(cmd.key);
        if (active) {
          active.setSurface(cmd.surface);
        } else {
          const queuedIdx = queuedAttachments.findIndex((entry) => entry.key === cmd.key);
          if (queuedIdx !== -1) {
            queuedAttachments[queuedIdx] = {
              ...queuedAttachments[queuedIdx]!,
              surface: cmd.surface,
            };
          }
        }
        return;
      }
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
        waitingForPort = null;
        preconnects.clear();
        for (const s of surfaces.values()) s.dispose();
        surfaces.clear();
        linkClient?.dispose();
        linkClient = null;
        return;
    }
  };
}
