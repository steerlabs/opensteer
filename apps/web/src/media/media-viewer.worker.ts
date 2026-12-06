/**
 * Dedicated off-main-thread Web / Desktop Media Viewer Worker.
 *
 * Runs 100% outside React's main thread:
 * - Connects either directly to `wss://<host>/v1/media` (Web) or receives a
 *   zero-copy `MessagePort` piped straight from Desktop Main's `HostTransport`
 *   (Electron Desktop, preserving `connect-src 'self'` CSP).
 * - Owns `MediaLinkClient`, hardware `VideoDecoder`, and each stream's
 *   `OffscreenCanvas` (2D context).
 * - ACKs at decoder output (never at draw) and coalesces decoded `VideoFrame`s
 *   to the single latest picture per animation frame.
 * - A hidden surface holds no subscription; it subscribes again when shown.
 * - Sends lightweight state snapshots to React ONLY when they change — zero
 *   main-thread work per video frame.
 */

import {
  MediaCodec,
  MediaPosterMime,
  isKeyFrame,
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

const H264_DECODER_CONFIGS: readonly VideoDecoderConfig[] = [
  { codec: "avc1.640033", hardwareAcceleration: "prefer-hardware", optimizeForLatency: true },
  { codec: "avc1.640033", hardwareAcceleration: "no-preference", optimizeForLatency: true },
  { codec: "avc1.42e033", hardwareAcceleration: "no-preference", optimizeForLatency: true },
];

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
  readonly #decodedMeta = new Map<
    number,
    { readonly header: MediaFrameHeader; readonly config: MediaConfigBody | null }
  >();

  #pendingPaint: {
    readonly frame: VideoFrame;
    readonly epoch: number;
    readonly config: MediaConfigBody | null;
  } | null = null;
  #rafId: number | null = null;
  #jpegDecodeToken = 0;
  /** Bumped each time the picture is cleared: a poster decoding since then is never drawn. */
  #cleared = 0;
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
    this.#closeDecoder();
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
    if (this.#closed || this.#picture === "frame" || this.#protected() || !this.#ctx) return;
    const mime = header.mime === MediaPosterMime.WEBP ? "image/webp" : "image/jpeg";
    const cleared = this.#cleared;
    void createImageBitmap(new Blob([payload.slice()], { type: mime }))
      .then((bitmap) => {
        if (this.#closed || this.#picture === "frame" || cleared !== this.#cleared) {
          bitmap.close();
          return;
        }
        this.#drawBitmap(bitmap, header.width, header.height);
        bitmap.close();
        this.#picture = "poster";
        this.#publish();
      })
      .catch(() => undefined);
  }

  onFrame(header: MediaFrameHeader, payload: Uint8Array): void {
    if (this.#closed) return;
    // A protected picture stays off screen: a frame still in flight for it is acknowledged unseen.
    if (this.#protected()) {
      this.#handle?.decoded(header);
      return;
    }
    if (header.codec === MediaCodec.JPEG) {
      this.#decodeJpegFrame(header, payload);
      return;
    }

    const key = isKeyFrame(header);
    // Only this decoder's own failures leave it without a reference: the Host starts
    // every subscription at a keyframe.
    if (this.#waitingForKey && !key) {
      this.#askForKeyframe();
      return;
    }
    if (!this.#ensureH264Decoder()) return;

    this.#waitingForKey = false;
    const decoder = this.#decoder!;
    const timestamp = ++this.#decodeTimestamp;
    this.#decodedMeta.set(timestamp, { header, config: this.#config });
    try {
      const chunkBytes =
        payload.buffer instanceof ArrayBuffer
          ? new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength)
          : payload.slice();
      decoder.decode(
        new EncodedVideoChunk({ type: key ? "key" : "delta", timestamp, data: chunkBytes }),
      );
    } catch {
      this.#decodedMeta.delete(timestamp);
      this.#recoverDecoder();
    }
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
    this.#closeDecoder();
  }

  #ensureH264Decoder(): boolean {
    if (this.#decoder && this.#decoder.state === "configured") return true;
    this.#closeDecoder();
    if (typeof VideoDecoder === "undefined") return this.#cannotPlay();
    // Each profile this browser refuses outright falls back to the next; refusing all of them
    // means it cannot play the stream at all.
    for (;;) {
      const decoder = new VideoDecoder({
        output: (frame) => this.#onDecodedVideoFrame(frame),
        error: (error) => {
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
    this.#closeDecoder();
    this.#handle?.unsubscribe();
    this.#handle = null;
    this.#publish();
    return false;
  }

  #onDecodedVideoFrame(frame: VideoFrame): void {
    const meta = this.#decodedMeta.get(frame.timestamp);
    this.#decodedMeta.delete(frame.timestamp);
    if (this.#closed || !meta) {
      frame.close();
      return;
    }
    // Acknowledged at decoder output, never at draw.
    this.#handle?.decoded(meta.header);
    // Coalesce to the single newest decoded frame per animation frame.
    this.#pendingPaint?.frame.close();
    this.#pendingPaint = { frame, epoch: meta.header.epoch, config: meta.config };
    this.#schedulePaint();
  }

  #schedulePaint(): void {
    if (this.#rafId !== null || this.#closed) return;
    const paint = () => {
      this.#rafId = null;
      const pending = this.#pendingPaint;
      this.#pendingPaint = null;
      if (!pending) return;
      const { frame } = pending;
      if (this.#closed) {
        frame.close();
        return;
      }
      try {
        const w = frame.displayWidth || frame.codedWidth;
        const h = frame.displayHeight || frame.codedHeight;
        if (this.#ctx && w > 0 && h > 0) {
          if (this.#canvas.width !== w || this.#canvas.height !== h) {
            this.#canvas.width = w;
            this.#canvas.height = h;
          }
          this.#ctx.drawImage(frame, 0, 0, w, h);
        }
        this.#shown(pending.epoch, pending.config);
      } finally {
        frame.close();
      }
    };
    if (typeof requestAnimationFrame === "function") {
      this.#rafId = requestAnimationFrame(paint);
    } else {
      paint();
    }
  }

  #decodeJpegFrame(header: MediaFrameHeader, payload: Uint8Array): void {
    const token = ++this.#jpegDecodeToken;
    const frameConfig = this.#config;
    void createImageBitmap(new Blob([payload.slice()], { type: "image/jpeg" }))
      .then((bitmap) => {
        if (this.#closed) {
          bitmap.close();
          return;
        }
        this.#handle?.decoded(header);
        if (token !== this.#jpegDecodeToken) {
          bitmap.close();
          return;
        }
        this.#drawBitmap(bitmap, header.width, header.height);
        bitmap.close();
        this.#shown(header.epoch, frameConfig);
      })
      .catch(() => this.#askForKeyframe());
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
    this.#cleared += 1;
    this.#jpegDecodeToken += 1;
    this.#closeDecoder();
    this.#ctx?.clearRect(0, 0, this.#canvas.width, this.#canvas.height);
    this.#picture = "none";
    this.#displayedConfig = null;
    this.#displayedEpoch = null;
    this.#displayedGeometryRevision = null;
  }

  #askForKeyframe(): void {
    const now = performance.now();
    if (now - this.#lastKeyReqMs < 1_000) return;
    this.#lastKeyReqMs = now;
    this.#handle?.requestKeyframe();
  }

  #recoverDecoder(): void {
    if (this.#closed) return;
    this.#closeDecoder();
    this.#lastKeyReqMs = -Infinity;
    this.#askForKeyframe();
  }

  #closeDecoder(): void {
    this.#waitingForKey = true;
    this.#decodedMeta.clear();
    this.#pendingPaint?.frame.close();
    this.#pendingPaint = null;
    if (!this.#decoder) return;
    try {
      this.#decoder.close();
    } catch {
      // Ignore.
    }
    this.#decoder = null;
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
