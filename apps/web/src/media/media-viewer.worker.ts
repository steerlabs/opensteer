/**
 * Dedicated off-main-thread Web / Desktop Media Viewer Worker.
 *
 * Runs 100% outside React's main thread:
 * - Connects either directly to `wss://<host>/v1/media` (Web) or receives a
 *   zero-copy `MessagePort` piped straight from Desktop Main's `HostTransport`
 *   (Electron Desktop, preserving `connect-src 'self'` CSP).
 * - Owns `MediaLinkClient`, hardware `VideoDecoder`, and each stream's
 *   `OffscreenCanvas` (2D context).
 * - ACKs immediately on `VideoDecoder` `dequeue` (never blocking on `output`
 *   or `requestAnimationFrame`), suppresses painting stale catch-up frames
 *   below `replayThrough`, and coalesces decoded `VideoFrame`s to the single
 *   latest picture per animation frame.
 * - Sends lightweight metadata/state updates to React ONLY on status/config
 *   changes — zero main-thread work per video frame!
 */

import {
  MediaCodec,
  MediaPosterMime,
  isKeyFrame,
  type MediaConfigBody,
  type MediaFrameHeader,
  type MediaPosterHeader,
} from "@opensteer/media";
import {
  MediaLinkClient,
  type BinaryMediaTransport,
  type BinaryMediaTransportCallbacks,
  type MediaSubscriptionHandle,
  type MediaSubscriptionStatus,
} from "@opensteer/client/media";

export type ViewerWorkerCommand =
  | { readonly type: "connect-ws"; readonly url: string }
  | { readonly type: "init-port-mode" }
  | { readonly type: "connect-port"; readonly port: MessagePort }
  | {
      readonly type: "attach";
      readonly key: string;
      readonly sessionId: string;
      readonly surfaceId: string;
      readonly mode: "control" | "watch";
      readonly canvas: OffscreenCanvas;
      readonly maxLongSide: number;
    }
  | { readonly type: "resize"; readonly key: string; readonly maxLongSide: number }
  | { readonly type: "detach"; readonly key: string }
  | { readonly type: "pause" }
  | { readonly type: "resume" }
  | { readonly type: "reconnect" }
  | { readonly type: "nudge-reconnect" }
  | { readonly type: "dispose" };

export interface ViewerSurfaceSnapshot {
  readonly key: string;
  readonly status: MediaSubscriptionStatus;
  readonly reason?: string;
  readonly config: MediaConfigBody | null;
  readonly displayedEpoch: number | null;
  readonly displayedGeometryRevision: number | null;
  readonly hasLiveFrame: boolean;
  readonly stale: boolean;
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

export class StreamCanvasDecoder {
  readonly key: string;
  readonly #canvas: OffscreenCanvas;
  readonly #ctx: OffscreenCanvasRenderingContext2D | null;
  readonly #emit: (snapshot: ViewerSurfaceSnapshot) => void;

  #handle: MediaSubscriptionHandle | null = null;
  #status: MediaSubscriptionStatus = "connecting";
  #reason: string | undefined;
  #config: MediaConfigBody | null = null;
  #displayedConfig: MediaConfigBody | null = null;
  #displayedEpoch: number | null = null;
  #displayedGeometryRevision: number | null = null;
  #hasLiveFrame = false;
  #stale = false;

  #decoder: VideoDecoder | null = null;
  #decoderConfigIndex = 0;
  #decodeTimestamp = 0;
  #waitingForKey = true;
  #lastKeyReqMs = -Infinity;
  #lastDecoded: { epoch: number; sequence: number } | null = null;
  #replayThrough: { epoch: number; sequence: number } | null = null;
  readonly #pendingAckQueue: Array<{ epoch: number; sequence: number }> = [];
  readonly #decodedMeta = new Map<
    number,
    { epoch: number; sequence: number; geometryRevision: number; config: MediaConfigBody | null }
  >();

  #pendingPaintFrame: VideoFrame | null = null;
  #pendingPaintMeta: {
    epoch: number;
    geometryRevision: number;
    config: MediaConfigBody | null;
  } | null = null;
  #rafId: number | null = null;
  #jpegDecodeToken = 0;
  #closed = false;

  constructor(
    key: string,
    canvas: OffscreenCanvas,
    emit: (snapshot: ViewerSurfaceSnapshot) => void,
  ) {
    this.key = key;
    this.#canvas = canvas;
    this.#ctx = canvas.getContext("2d", { alpha: false });
    this.#emit = emit;
  }

  bind(handle: MediaSubscriptionHandle): void {
    this.#handle = handle;
  }

  resize(maxLongSide: number): void {
    this.#handle?.setMaxLongSide(maxLongSide);
  }

  onStatus(status: MediaSubscriptionStatus, reason?: string): void {
    if (this.#closed) return;
    this.#status = status;
    this.#reason = reason;
    if (status === "connecting" || status === "starting") {
      this.#stale = this.#hasLiveFrame;
      // Preserve delta-resume continuity when our H.264 decoder is still configured
      // or a live JPEG picture is already painted on the canvas; otherwise require a fresh keyframe.
      const jpegReady = this.#hasLiveFrame && this.#config?.codec === MediaCodec.JPEG;
      const h264Ready = this.#decoder !== null && this.#decoder.state === "configured";
      if (!jpegReady && !h264Ready) {
        this.#waitingForKey = true;
        this.#lastDecoded = null;
        this.#handle?.clearHave();
      }
    } else if (
      status === "asleep" ||
      status === "paused" ||
      status === "unavailable" ||
      status === "update-required"
    ) {
      this.#stale = this.#hasLiveFrame;
      this.#waitingForKey = true;
      this.#lastDecoded = null;
      this.#replayThrough = null;
      this.#handle?.clearHave();
    }
    this.#publish();
  }

  onCaughtUp(epoch: number): void {
    if (this.#closed) return;
    if (
      this.#status !== "live" ||
      !this.#hasLiveFrame ||
      !this.#stale ||
      this.#displayedEpoch !== epoch ||
      this.#config?.epoch !== epoch
    ) {
      return;
    }
    const jpegReady = this.#config.codec === MediaCodec.JPEG;
    const h264Ready =
      !this.#waitingForKey && this.#decoder !== null && this.#decoder.state === "configured";
    if (jpegReady || h264Ready) {
      this.#stale = false;
      this.#publish();
    }
  }

  onStreamReset(): void {
    if (this.#closed) return;
    // The Host stream closed or was replaced by a new instance whose wire epoch/sequence
    // may restart from 0x00010001 / seq 1; clear decode dedupe state, drop queued old-stream
    // ACKs, and reset the decoder so old in-flight frames cannot ACK on the new stream.
    this.#waitingForKey = true;
    this.#lastDecoded = null;
    this.#replayThrough = null;
    this.#config = null;
    this.#decodedMeta.clear();
    this.#pendingAckQueue.length = 0;
    if (this.#decoder) {
      try {
        this.#decoder.close();
      } catch {
        // Ignore.
      }
      this.#decoder = null;
    }
  }

  onConfig(config: MediaConfigBody): void {
    if (this.#closed) return;
    const prev = this.#config;
    this.#config = config;
    const decoderConfigured = this.#decoder !== null && this.#decoder.state === "configured";
    const epochOrStreamChanged =
      !prev ||
      prev.epoch !== config.epoch ||
      prev.codec !== config.codec ||
      prev.captureWidth !== config.captureWidth ||
      prev.captureHeight !== config.captureHeight;
    if (!decoderConfigured || epochOrStreamChanged) {
      this.#waitingForKey = true;
    }
    // Retry preferred hardware profile on fresh CONFIG epochs instead of permanently staying downgraded.
    this.#decoderConfigIndex = 0;
    if (!this.#hasLiveFrame) {
      this.#publish();
    }
  }

  onReplayThrough(replay: { readonly epoch: number; readonly sequence: number }): void {
    if (this.#closed) return;
    this.#replayThrough = { epoch: replay.epoch, sequence: replay.sequence };
  }

  onPoster(header: MediaPosterHeader, payload: Uint8Array): void {
    if (this.#closed || this.#hasLiveFrame || !this.#ctx) return;
    const mime = header.mime === MediaPosterMime.WEBP ? "image/webp" : "image/jpeg";
    const blob = new Blob([payload.slice()], { type: mime });
    void createImageBitmap(blob)
      .then((bitmap) => {
        if (this.#closed || this.#hasLiveFrame || !this.#ctx) {
          bitmap.close();
          return;
        }
        this.#drawBitmap(bitmap, header.width, header.height);
        bitmap.close();
      })
      .catch(() => undefined);
  }

  onFrame(header: MediaFrameHeader, payload: Uint8Array): void {
    if (this.#closed) return;
    if (header.codec === MediaCodec.JPEG) {
      this.#decodeJpegFrame(header, payload);
      return;
    }

    const key = isKeyFrame(header);
    // When a second local canvas joins our shared stream and triggers a GOP replay
    // from the Host ring, skip frames we already decoded without re-decoding the GOP.
    if (
      !this.#waitingForKey &&
      this.#lastDecoded !== null &&
      (header.epoch < this.#lastDecoded.epoch ||
        (header.epoch === this.#lastDecoded.epoch && header.sequence <= this.#lastDecoded.sequence))
    ) {
      this.#handle?.sendAck(header.epoch, header.sequence);
      return;
    }
    if (this.#waitingForKey && !key) {
      // Ack skipped pre-key deltas AND send rate-limited KEYREQ so a reconnected stream
      // that resumed with deltas never freezes awaiting an IDR on a static page.
      this.#handle?.sendAck(header.epoch, header.sequence);
      const now = performance.now();
      if (now - this.#lastKeyReqMs >= 1_000) {
        this.#lastKeyReqMs = now;
        this.#handle?.requestKeyframe(header.epoch);
      }
      return;
    }

    if (!this.#ensureH264Decoder()) {
      this.#handle?.sendAck(header.epoch, header.sequence);
      return;
    }

    this.#waitingForKey = false;
    this.#lastDecoded = { epoch: header.epoch, sequence: header.sequence };
    const decoder = this.#decoder!;
    const timestamp = ++this.#decodeTimestamp; // Strictly monotonic per-decoder key correlating output frame -> metadata
    this.#decodedMeta.set(timestamp, {
      epoch: header.epoch,
      sequence: header.sequence,
      geometryRevision: this.#config?.geometryRevision ?? 0,
      config: this.#config,
    });
    this.#pendingAckQueue.push({ epoch: header.epoch, sequence: header.sequence });

    try {
      const chunkBytes =
        payload.buffer instanceof ArrayBuffer
          ? new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength)
          : payload.slice();
      decoder.decode(
        new EncodedVideoChunk({
          type: key ? "key" : "delta",
          timestamp,
          data: chunkBytes,
        }),
      );
    } catch {
      this.#decodedMeta.delete(timestamp);
      this.#pendingAckQueue.pop();
      this.#recoverDecoder(header.epoch);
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
    this.#pendingPaintFrame?.close();
    this.#pendingPaintFrame = null;
    this.#decodedMeta.clear();
    this.#pendingAckQueue.length = 0;
    if (this.#decoder) {
      try {
        this.#decoder.close();
      } catch {
        // Ignore.
      }
      this.#decoder = null;
    }
  }

  #ensureH264Decoder(): boolean {
    if (this.#decoder && this.#decoder.state === "configured") return true;
    if (typeof VideoDecoder === "undefined") return false;
    if (this.#decoder) {
      try {
        this.#decoder.close();
      } catch {
        // Ignore.
      }
      this.#decodedMeta.clear();
    }
    const decoder = new VideoDecoder({
      output: (frame) => this.#onDecodedVideoFrame(frame),
      error: () => {
        if (this.#decoderConfigIndex + 1 < H264_DECODER_CONFIGS.length) {
          this.#decoderConfigIndex += 1;
        }
        this.#recoverDecoder(this.#config?.epoch ?? 0);
      },
    });
    decoder.ondequeue = () => {
      // WebCodecs coalesces `dequeue` events under load; drain down to current
      // `decodeQueueSize` and send ONE cumulative ACK for the highest dequeued frame.
      let last: { epoch: number; sequence: number } | undefined;
      while (this.#pendingAckQueue.length > decoder.decodeQueueSize) {
        last = this.#pendingAckQueue.shift();
      }
      if (last && !this.#closed) {
        this.#handle?.sendAck(last.epoch, last.sequence);
      }
    };
    const cfg = H264_DECODER_CONFIGS[this.#decoderConfigIndex] ?? H264_DECODER_CONFIGS[0]!;
    decoder.configure(cfg);
    this.#decoder = decoder;
    return true;
  }

  #onDecodedVideoFrame(frame: VideoFrame): void {
    if (this.#closed) {
      frame.close();
      return;
    }
    const timestamp = frame.timestamp;
    const meta = this.#decodedMeta.get(timestamp);
    this.#decodedMeta.delete(timestamp);

    // Suppress intermediate cached GOP frames until caught up to `replayThrough`.
    if (
      meta &&
      this.#replayThrough &&
      meta.epoch === this.#replayThrough.epoch &&
      meta.sequence < this.#replayThrough.sequence
    ) {
      frame.close();
      return;
    }
    if (
      meta &&
      this.#replayThrough &&
      (meta.epoch > this.#replayThrough.epoch || meta.sequence >= this.#replayThrough.sequence)
    ) {
      this.#replayThrough = null;
    }

    // Coalesce to the single newest decoded frame per animation frame!
    this.#pendingPaintFrame?.close();
    this.#pendingPaintFrame = frame;
    this.#pendingPaintMeta = meta
      ? { epoch: meta.epoch, geometryRevision: meta.geometryRevision, config: meta.config }
      : {
          epoch: this.#config?.epoch ?? 0,
          geometryRevision: this.#config?.geometryRevision ?? 0,
          config: this.#config,
        };
    this.#schedulePaint();
  }

  #schedulePaint(): void {
    if (this.#rafId !== null || this.#closed) return;
    const paint = () => {
      this.#rafId = null;
      const frame = this.#pendingPaintFrame;
      const meta = this.#pendingPaintMeta;
      this.#pendingPaintFrame = null;
      this.#pendingPaintMeta = null;
      if (!frame || this.#closed) {
        frame?.close();
        return;
      }
      try {
        if (this.#ctx) {
          const w = frame.displayWidth || frame.codedWidth;
          const h = frame.displayHeight || frame.codedHeight;
          if (w > 0 && h > 0) {
            if (this.#canvas.width !== w || this.#canvas.height !== h) {
              this.#canvas.width = w;
              this.#canvas.height = h;
            }
            this.#ctx.drawImage(frame, 0, 0, w, h);
          }
        }
        const nextConfig = meta?.config ?? this.#displayedConfig;
        const changed =
          !this.#hasLiveFrame ||
          this.#stale ||
          this.#displayedConfig !== nextConfig ||
          this.#displayedEpoch !== (meta?.epoch ?? null) ||
          this.#displayedGeometryRevision !== (meta?.geometryRevision ?? null);
        this.#hasLiveFrame = true;
        this.#stale = false;
        this.#displayedConfig = nextConfig;
        this.#displayedEpoch = meta?.epoch ?? this.#displayedEpoch;
        this.#displayedGeometryRevision = meta?.geometryRevision ?? this.#displayedGeometryRevision;
        if (changed) this.#publish();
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
    const blob = new Blob([payload.slice()], { type: "image/jpeg" });
    void createImageBitmap(blob)
      .then((bitmap) => {
        if (this.#closed) {
          bitmap.close();
          return;
        }
        this.#handle?.sendAck(header.epoch, header.sequence);
        if (token !== this.#jpegDecodeToken) {
          bitmap.close();
          return;
        }
        this.#drawBitmap(bitmap, header.width, header.height);
        bitmap.close();
        const geometryRevision = frameConfig?.geometryRevision ?? 0;
        const changed =
          !this.#hasLiveFrame ||
          this.#stale ||
          this.#displayedConfig !== frameConfig ||
          this.#displayedEpoch !== header.epoch ||
          this.#displayedGeometryRevision !== geometryRevision;
        this.#hasLiveFrame = true;
        this.#stale = false;
        this.#displayedConfig = frameConfig;
        this.#displayedEpoch = header.epoch;
        this.#displayedGeometryRevision = geometryRevision;
        if (changed) this.#publish();
      })
      .catch(() => {
        this.#handle?.sendAck(header.epoch, header.sequence);
      });
  }

  #drawBitmap(bitmap: ImageBitmap, width: number, height: number): void {
    if (!this.#ctx || width < 1 || height < 1) return;
    if (this.#canvas.width !== width || this.#canvas.height !== height) {
      this.#canvas.width = width;
      this.#canvas.height = height;
    }
    this.#ctx.drawImage(bitmap, 0, 0, width, height);
  }

  #recoverDecoder(epoch: number): void {
    if (this.#closed) return;
    // Cumulatively ACK the highest queued sequence before clearing so Host drains discarded credit.
    const lastQueued = this.#pendingAckQueue[this.#pendingAckQueue.length - 1];
    if (lastQueued) {
      this.#handle?.sendAck(lastQueued.epoch, lastQueued.sequence);
    }
    this.#waitingForKey = true;
    this.#lastDecoded = null;
    this.#replayThrough = null;
    this.#handle?.clearHave();
    this.#decodedMeta.clear();
    this.#pendingAckQueue.length = 0;
    if (this.#decoder) {
      try {
        this.#decoder.close();
      } catch {
        // Ignore.
      }
      this.#decoder = null;
    }
    this.#lastKeyReqMs = performance.now();
    this.#handle?.requestKeyframe(epoch);
  }

  #publish(): void {
    this.#emit({
      key: this.key,
      status: this.#status,
      ...(this.#reason !== undefined ? { reason: this.#reason } : {}),
      config: this.#displayedConfig ?? this.#config,
      displayedEpoch: this.#displayedEpoch,
      displayedGeometryRevision: this.#displayedGeometryRevision,
      hasLiveFrame: this.#hasLiveFrame,
      stale: this.#stale,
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
  if (!linkClient) {
    queuedAttachments.push(cmd);
    return;
  }
  const decoder = new StreamCanvasDecoder(cmd.key, cmd.canvas, emitState);
  const handle = linkClient.subscribe({
    sessionId: cmd.sessionId,
    surfaceId: cmd.surfaceId,
    mode: cmd.mode,
    maxLongSide: cmd.maxLongSide,
    callbacks: {
      onStatus: (status, reason) => decoder.onStatus(status, reason),
      onCaughtUp: (epoch) => decoder.onCaughtUp(epoch),
      onConfig: (config) => decoder.onConfig(config),
      onReplayThrough: (replay) => decoder.onReplayThrough(replay),
      onFrame: (header, payload) => decoder.onFrame(header, payload),
      onPoster: (header, payload) => decoder.onPoster(header, payload),
      onStreamReset: () => decoder.onStreamReset(),
    },
  });
  decoder.bind(handle);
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

function initPortModeClient(): void {
  if (linkClient) return;
  setLinkClient(
    new MediaLinkClient((cb) => createDeferredPortTransport(cb), { autoReconnect: false }),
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
        setLinkClient(new MediaLinkClient((cb) => createWebSocketTransport(cmd.url, cb)));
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
        surfaces.get(cmd.key)?.resize(cmd.maxLongSide);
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
