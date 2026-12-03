import type {
  BrowserFrameStore,
  BrowserFrameView,
  BrowserRasterDemand,
} from "@opensteer/client/host";
import {
  browserFrameContentRect,
  browserFrameCornerRadii,
  browserRasterDensity,
} from "@opensteer/shared/browserPresentation";
import { observeResize } from "@opensteer/shared/resizeObserver";

let h264Supported = false;
let h264ProbePromise: Promise<boolean> | null = null;

/** Synchronous read of the Retina WebCodecs H.264 probe result (populated eagerly on load). */
export function isBrowserH264Supported(): boolean {
  return h264Supported;
}

/**
 * Probes WebCodecs `VideoDecoder.isConfigSupported` against actual Retina
 * H.264 High and Constrained Baseline profiles so browsers without hardware
 * or Retina H.264 decode stay on JPEG without ever opting in.
 */
export function probeBrowserH264Support(): Promise<boolean> {
  if (h264ProbePromise) return h264ProbePromise;
  h264ProbePromise = (async () => {
    if (
      typeof VideoDecoder === "undefined" ||
      typeof EncodedVideoChunk === "undefined" ||
      typeof VideoDecoder.isConfigSupported !== "function"
    ) {
      h264Supported = false;
      return false;
    }
    const probes: readonly VideoDecoderConfig[] = [
      { codec: "avc1.640033", codedWidth: 2_560, codedHeight: 1_600, optimizeForLatency: true },
      { codec: "avc1.640032", codedWidth: 2_560, codedHeight: 1_600, optimizeForLatency: true },
      { codec: "avc1.42e032", codedWidth: 2_560, codedHeight: 1_600, optimizeForLatency: true },
      { codec: "avc1.640032", codedWidth: 1_920, codedHeight: 1_080, optimizeForLatency: true },
      { codec: "avc1.42e02a", codedWidth: 1_920, codedHeight: 1_080, optimizeForLatency: true },
    ];
    for (const config of probes) {
      try {
        const result = await VideoDecoder.isConfigSupported(config);
        if (result?.supported) {
          h264Supported = true;
          return true;
        }
      } catch {
        // Try next profile/level.
      }
    }
    h264Supported = false;
    return false;
  })();
  return h264ProbePromise;
}

if (typeof window !== "undefined") {
  void probeBrowserH264Support();
}

interface CanvasTarget {
  readonly allowUpscale: boolean;
  readonly canvas: HTMLCanvasElement;
  readonly context: CanvasRenderingContext2D;
  readonly eligible: boolean;
  readonly sessionId: string;
  readonly source: BrowserFrameStore;
  readonly presented: (frame: BrowserFrameView) => void;
  readonly demand: BrowserRasterDemand | null;
  active: boolean;
}
interface PendingVideoEntry {
  readonly frame: BrowserFrameView;
  readonly generation: number;
  readonly pts: number;
  readonly received: number;
  readonly settle: () => void;
  readonly timer: ReturnType<typeof setTimeout>;
}
interface Picture {
  readonly frame: BrowserFrameView;
  readonly key: string;
  readonly received: number;
  readonly receipts: Map<string, () => void>;
}
interface PresentationDiagnostic {
  readonly stage: "decode" | "draw" | "discard" | "failure";
  readonly frameId: number;
  readonly bytes: number;
  readonly durationMs: number;
}
const scopes = new WeakMap<object, Map<string, BrowserPicturePresenter>>();
const drawn = new WeakMap<HTMLCanvasElement, BrowserFrameView>();
const bindings = new WeakMap<
  HTMLCanvasElement,
  {
    readonly scope: object;
    readonly surfaceId: string;
    readonly invalidation: string | number | undefined;
  }
>();
export interface BrowserCanvasOptions {
  readonly preservePixels?: boolean;
  /** Inactive presenters observe authorization only, without decoding or frame credit. */
  readonly active?: boolean;
}
export const browserPicturePresentedEvent = "browser-picture-presented";
export function drawnBrowserFrame(canvas: HTMLCanvasElement | null): BrowserFrameView | null {
  return canvas ? (drawn.get(canvas) ?? null) : null;
}

/** Retained by exact authorised client/session/target, shared by Control and Watch. */
export function attachBrowserCanvas(
  source: BrowserFrameStore,
  sessionId: string,
  surfaceId: string,
  canvas: HTMLCanvasElement,
  presented: (frame: BrowserFrameView) => void,
  allowUpscale = false,
  options: BrowserCanvasOptions = {},
): () => void {
  const scope = source.scope ?? source;
  let targets = scopes.get(scope);
  if (!targets) {
    targets = new Map();
    scopes.set(scope, targets);
  }
  const key = JSON.stringify([sessionId, surfaceId]);
  let presenter = targets.get(key);
  if (!presenter) {
    presenter = new BrowserPicturePresenter(surfaceId);
    targets.set(key, presenter);
  }
  const detach = presenter.attach(source, sessionId, canvas, presented, allowUpscale, options);
  const current = presenter;
  return () => {
    detach();
    // React can replace a canvas in the same turn. Keep the in-flight decode
    // through that handoff, then release the bitmap if demand really ended.
    queueMicrotask(() => {
      if (!current.size && targets.get(key) === current) {
        current.dispose();
        targets.delete(key);
      }
    });
  };
}

class BrowserPicturePresenter {
  readonly #surfaceId: string;
  readonly #targets = new Set<CanvasTarget>();
  readonly diagnostics: PresentationDiagnostic[] = [];
  #decoding: Picture | null = null;
  #pending: Picture | null = null;
  #current: { picture: Picture; bitmap: ImageBitmap } | null = null;
  #scheduled: number | null = null;
  #ready: { picture: Picture; bitmap: ImageBitmap } | null = null;
  #disposed = false;
  #generation = 0;
  #revision = -1;
  #captureRevision = -1;
  #latestId = -1;
  #lastDrawnFrameId = -1;
  #videoOwner: { readonly source: BrowserFrameStore; readonly sessionId: string } | null = null;
  #videoUnsub: (() => void) | null = null;
  #videoDecoder: VideoDecoder | null = null;
  #videoConfiguredKey: string | null = null;
  #videoAwaitingKey = true;
  readonly #videoQueue: PendingVideoEntry[] = [];
  #consecutiveVideoErrors = 0;
  constructor(surfaceId: string) {
    this.#surfaceId = surfaceId;
  }
  get size(): number {
    return this.#targets.size;
  }

  attach(
    source: BrowserFrameStore,
    sessionId: string,
    canvas: HTMLCanvasElement,
    presented: (frame: BrowserFrameView) => void,
    allowUpscale: boolean,
    options: BrowserCanvasOptions,
  ): () => void {
    const context = canvas.getContext("2d", { alpha: false });
    if (!context) {
      const discard = () => {
        const frame = source.get(sessionId, this.#surfaceId);
        if (frame?.header.watchToken)
          source.accept?.(sessionId, this.#surfaceId, frame.header.watchToken);
      };
      const unsubscribe = source.subscribe(sessionId, discard, this.#surfaceId);
      discard();
      return unsubscribe;
    }
    let reported: BrowserFrameView | null = null;
    const target: CanvasTarget = {
      allowUpscale,
      canvas,
      context,
      eligible: options.active !== false,
      sessionId,
      source,
      presented: (frame) => {
        reported = frame;
        presented(frame);
      },
      demand:
        options.active !== false
          ? (source.rasterDemand?.(sessionId, this.#surfaceId) ?? null)
          : null,
      active: options.active !== false,
    };
    this.#targets.add(target);
    this.#syncVideoOwner();
    const read = () => {
      const binding = {
        scope: source.scope ?? source,
        surfaceId: this.#surfaceId,
        invalidation: source.invalidationKey?.(sessionId, this.#surfaceId),
      };
      const previous = bindings.get(canvas);
      const invalidated =
        previous &&
        (previous.scope !== binding.scope ||
          previous.surfaceId !== binding.surfaceId ||
          previous.invalidation !== binding.invalidation);
      bindings.set(canvas, binding);
      if (invalidated) {
        drawn.delete(canvas);
        layoutBrowserCanvas(canvas, null);
        context.clearRect(0, 0, canvas.width, canvas.height);
        canvas.dispatchEvent(new Event(browserPicturePresentedEvent, { bubbles: true }));
        this.#invalidate();
      }
      if (options.active === false) {
        target.active = false;
        this.#syncVideoOwner();
        return;
      }
      const frame = source.get(sessionId, this.#surfaceId);
      const token = frame?.header.watchToken;
      // H.264 chunks are owned by the ordered `subscribeVideo` callback on the single
      // owner source (Control > Watch). Non-owner sources ACK immediately so credit never stalls.
      if (frame?.header.encoding === "h264") {
        target.active = frame.header.surfaceId === this.#surfaceId;
        this.#syncVideoOwner();
        if (this.#videoOwner?.source !== source && token) {
          source.accept?.(sessionId, this.#surfaceId, token);
        }
        // If a newly-attached canvas joins an already-live static H.264 stream,
        // mirror an already-painted sibling canvas immediately if available.
        if (target.active && !drawn.get(canvas)) {
          for (const other of this.#targets) {
            if (other === target || !other.active) continue;
            const otherFrame = drawn.get(other.canvas);
            if (
              otherFrame?.header.encoding === "h264" &&
              other.canvas.width > 0 &&
              other.canvas.height > 0
            ) {
              try {
                if (canvas.width !== other.canvas.width) canvas.width = other.canvas.width;
                if (canvas.height !== other.canvas.height) canvas.height = other.canvas.height;
                context.drawImage(other.canvas, 0, 0);
                layoutBrowserCanvas(canvas, otherFrame, target.allowUpscale, target.demand);
                drawn.set(canvas, otherFrame);
                target.presented(otherFrame);
                canvas.dispatchEvent(new Event(browserPicturePresentedEvent, { bubbles: true }));
              } catch {
                drawn.delete(canvas);
              }
              break;
            }
          }
        }
        return;
      }
      if (token) source.claim?.(sessionId, this.#surfaceId, token);
      let settled = false;
      const settle = () => {
        if (settled) return;
        settled = true;
        if (token) source.accept?.(sessionId, this.#surfaceId, token);
      };
      target.active = frame?.header.surfaceId === this.#surfaceId;
      this.#syncVideoOwner();
      if (!target.active || !frame) {
        if (!options.preservePixels) {
          drawn.delete(canvas);
          layoutBrowserCanvas(canvas, null);
          context.clearRect(0, 0, canvas.width, canvas.height);
          canvas.dispatchEvent(new Event(browserPicturePresentedEvent, { bubbles: true }));
        }
        settle();
        if (![...this.#targets].some((entry) => entry.active)) this.#invalidate();
        return;
      }
      this.#receive(frame, token ? `target:${token}` : "", settle);
      if (this.#current && pictureKey(frame) === this.#current.picture.key) {
        this.#draw(target, this.#current);
        // A replay of the picture already drawn is this delivery's picture too.
        if (drawn.get(canvas) && reported !== frame) {
          reported = frame;
          presented(frame);
        }
      }
    };
    const unsubscribe = source.subscribe(sessionId, read, this.#surfaceId);
    const relayout = () => {
      const frame = drawn.get(canvas);
      if (frame) layoutBrowserCanvas(canvas, frame, target.allowUpscale, target.demand);
    };
    const stopResize = observeResize([canvas.parentElement ?? canvas], relayout);
    const stopDensity = target.demand ? observeDevicePixelRatio(relayout) : () => undefined;
    read();
    return () => {
      unsubscribe();
      stopResize();
      stopDensity();
      target.demand?.release();
      this.#targets.delete(target);
      this.#syncVideoOwner();
      if (!options.preservePixels) {
        drawn.delete(canvas);
        bindings.delete(canvas);
        layoutBrowserCanvas(canvas, null);
      }
      // This subscription deliberately discards every receipt it still owns.
      const frame = source.get(sessionId, this.#surfaceId);
      if (frame?.header.watchToken)
        source.accept?.(sessionId, this.#surfaceId, frame.header.watchToken);
      canvas.dispatchEvent(new Event(browserPicturePresentedEvent, { bubbles: true }));
    };
  }

  #syncVideoOwner(): void {
    let chosen: CanvasTarget | null = null;
    for (const target of this.#targets) {
      if (!target.eligible || !target.source.subscribeVideo) continue;
      if (!chosen) {
        chosen = target;
      } else if (chosen.source.mode !== "control" && target.source.mode === "control") {
        chosen = target;
      }
    }
    if (
      chosen &&
      this.#videoOwner &&
      this.#videoOwner.source === chosen.source &&
      this.#videoOwner.sessionId === chosen.sessionId
    ) {
      return;
    }
    this.#videoUnsub?.();
    this.#videoUnsub = null;
    this.#videoOwner = null;
    this.#resetVideoDecoder();
    this.#consecutiveVideoErrors = 0;
    if (!chosen || !chosen.source.subscribeVideo) return;
    const subscribeVideo = chosen.source.subscribeVideo;
    const owner = { source: chosen.source, sessionId: chosen.sessionId };
    this.#videoOwner = owner;
    this.#videoUnsub = subscribeVideo.call(
      owner.source,
      owner.sessionId,
      this.#surfaceId,
      (frame) => {
        this.#receiveVideo(owner.source, owner.sessionId, frame);
      },
    );
    const existing = owner.source.get(owner.sessionId, this.#surfaceId);
    if (existing?.header.surfaceId === this.#surfaceId && existing.header.encoding === "h264") {
      owner.source.requestKeyframe?.(owner.sessionId, this.#surfaceId);
    }
  }

  #receiveVideo(source: BrowserFrameStore, sessionId: string, frame: BrowserFrameView): void {
    const token = frame.header.watchToken;
    let settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      if (token) source.accept?.(sessionId, this.#surfaceId, token);
    };
    if (
      this.#disposed ||
      frame.header.encoding !== "h264" ||
      typeof VideoDecoder === "undefined" ||
      typeof EncodedVideoChunk === "undefined"
    ) {
      settle();
      return;
    }
    const key = frame.header.key === true;
    const revision = frame.header.geometryRevision ?? 0;
    const captureRevision = frame.header.capture?.revision ?? -1;
    if (
      (revision === this.#revision && captureRevision < this.#captureRevision) ||
      revision < this.#revision ||
      (revision === this.#revision && frame.header.frameId < this.#latestId)
    ) {
      if (revision === this.#revision && captureRevision === this.#captureRevision && !key) {
        // A dropped delta in the active GOP breaks reference frames; wait for a fresh IDR.
        this.#videoAwaitingKey = true;
        source.requestKeyframe?.(sessionId, this.#surfaceId);
      }
      settle();
      return;
    }
    if (revision > this.#revision || captureRevision > this.#captureRevision) {
      this.#revision = revision;
      this.#captureRevision = captureRevision;
      this.#lastDrawnFrameId = -1;
      if (this.#pending) this.#settle(this.#pending);
      this.#pending = null;
    }
    this.#latestId = frame.header.frameId;
    const codec = frame.header.codec!;
    const width = frame.header.rasterWidth;
    const height = frame.header.rasterHeight;
    const configKey = `${codec}:${width}x${height}`;
    const needsConfigure =
      !this.#videoDecoder ||
      this.#videoDecoder.state === "closed" ||
      this.#videoConfiguredKey !== configKey;
    if ((needsConfigure || this.#videoAwaitingKey) && !key) {
      this.#videoAwaitingKey = true;
      settle();
      source.requestKeyframe?.(sessionId, this.#surfaceId);
      return;
    }
    try {
      if (!this.#videoDecoder || this.#videoDecoder.state === "closed") {
        this.#videoDecoder = new VideoDecoder({
          output: (videoFrame) => this.#onVideoDecoded(videoFrame),
          error: () => this.#onVideoDecodeError(source, sessionId),
        });
        this.#videoConfiguredKey = null;
      }
      if (this.#videoConfiguredKey !== configKey) {
        this.#videoDecoder.configure({
          codec,
          codedWidth: width,
          codedHeight: height,
          optimizeForLatency: true,
        });
        this.#videoConfiguredKey = configKey;
      }
      this.#videoAwaitingKey = false;
      const pts = frame.header.pts ?? 0;
      const bytes = frame.data instanceof Uint8Array ? frame.data : new Uint8Array(frame.data);
      // Guarantee watchToken settles and recover the decoder if it holds a chunk for 2 s without output or error.
      const entry: PendingVideoEntry = {
        frame,
        generation: this.#generation,
        pts,
        received: performance.now(),
        settle: () => {
          clearTimeout(entry.timer);
          settle();
        },
        timer: setTimeout(() => {
          if (!this.#videoQueue.includes(entry)) return;
          this.#onVideoDecodeError(source, sessionId);
        }, 2_000),
      };
      this.#videoQueue.push(entry);
      this.#videoDecoder.decode(
        new EncodedVideoChunk({
          type: key ? "key" : "delta",
          timestamp: pts,
          data: bytes,
        }),
      );
    } catch {
      const last = this.#videoQueue.at(-1);
      if (last?.frame === frame) {
        this.#videoQueue.pop();
        last.settle();
      } else {
        settle();
      }
      this.#onVideoDecodeError(source, sessionId);
    }
  }

  #onVideoDecoded(videoFrame: VideoFrame): void {
    try {
      this.#consecutiveVideoErrors = 0;
      const timestamp = videoFrame.timestamp;
      let entry: PendingVideoEntry | undefined;
      while (this.#videoQueue.length > 0) {
        const head = this.#videoQueue[0]!;
        if (head.pts === timestamp) {
          this.#videoQueue.shift();
          entry = head;
          break;
        }
        if (head.pts > timestamp) {
          // Output timestamp precedes the queued head; leave future entries intact.
          break;
        }
        this.#videoQueue.shift();
        head.settle();
      }
      if (!entry) return;
      const { frame, generation, settle } = entry;
      const revision = frame.header.geometryRevision ?? 0;
      const captureRevision = frame.header.capture?.revision ?? -1;
      if (
        this.#disposed ||
        generation !== this.#generation ||
        revision !== this.#revision ||
        captureRevision !== this.#captureRevision ||
        frame.header.frameId < this.#lastDrawnFrameId
      ) {
        settle();
        return;
      }
      this.#lastDrawnFrameId = frame.header.frameId;
      for (const target of this.#targets) {
        if (!target.active || this.#disposed) continue;
        this.#drawVideo(target, videoFrame, frame);
      }
      if (this.#current && this.#current.picture.frame.header.frameId < frame.header.frameId) {
        this.#current.bitmap.close();
        this.#current = null;
      }
      settle();
    } finally {
      videoFrame.close();
    }
  }

  #drawVideo(target: CanvasTarget, videoFrame: VideoFrame, frame: BrowserFrameView): void {
    const { canvas, context } = target;
    const width = frame.header.rasterWidth;
    const height = frame.header.rasterHeight;
    try {
      if (canvas.width !== width) canvas.width = width;
      if (canvas.height !== height) canvas.height = height;
      context.drawImage(videoFrame, 0, 0, width, height);
      layoutBrowserCanvas(canvas, frame, target.allowUpscale, target.demand);
      drawn.set(canvas, frame);
      target.presented(frame);
      canvas.dispatchEvent(new Event(browserPicturePresentedEvent, { bubbles: true }));
    } catch {
      drawn.delete(canvas);
    }
  }

  #onVideoDecodeError(source: BrowserFrameStore, sessionId: string): void {
    this.#resetVideoDecoder();
    this.#consecutiveVideoErrors += 1;
    if (this.#consecutiveVideoErrors >= 2) {
      source.fallbackVideoToJpeg?.(sessionId, this.#surfaceId);
    } else {
      source.requestKeyframe?.(sessionId, this.#surfaceId);
    }
  }

  #resetVideoDecoder(): void {
    const decoder = this.#videoDecoder;
    this.#videoDecoder = null;
    this.#videoConfiguredKey = null;
    this.#videoAwaitingKey = true;
    while (this.#videoQueue.length > 0) {
      this.#videoQueue.shift()!.settle();
    }
    if (decoder && decoder.state !== "closed") {
      try {
        decoder.close();
      } catch {
        // Ignore decoder teardown error.
      }
    }
  }

  #receive(frame: BrowserFrameView, receiptKey: string, settle: () => void): void {
    const revision = frame.header.geometryRevision ?? 0;
    const captureRevision = frame.header.capture?.revision ?? -1;
    if (
      (revision === this.#revision && captureRevision < this.#captureRevision) ||
      revision < this.#revision ||
      (revision === this.#revision && frame.header.frameId < this.#latestId)
    ) {
      settle();
      return;
    }
    if (revision > this.#revision || captureRevision > this.#captureRevision) {
      this.#revision = revision;
      this.#captureRevision = captureRevision;
      this.#lastDrawnFrameId = -1;
      if (this.#pending) this.#settle(this.#pending);
      this.#pending = null;
    }
    const key = pictureKey(frame);
    const matching = [this.#decoding, this.#pending, this.#current?.picture].find(
      (picture) => picture?.key === key,
    );
    if (matching) {
      if (this.#current?.picture === matching) settle();
      else matching.receipts.set(receiptKey, settle);
      return;
    }
    this.#latestId = frame.header.frameId;
    const picture: Picture = {
      frame,
      key,
      received: performance.now(),
      receipts: new Map([[receiptKey, settle]]),
    };
    if (this.#pending) {
      this.#diagnose("discard", this.#pending, 0);
      this.#settle(this.#pending);
    }
    this.#pending = picture;
    this.#decode();
  }

  #decode(): void {
    if (this.#disposed || this.#decoding || this.#scheduled !== null || !this.#pending) return;
    const picture = this.#pending;
    const generation = this.#generation;
    this.#pending = null;
    this.#decoding = picture;
    const started = performance.now();
    const bytes =
      picture.frame.data instanceof Uint8Array
        ? picture.frame.data
        : new Uint8Array(picture.frame.data);
    void Promise.resolve()
      .then(() =>
        createImageBitmap(new Blob([bytes], { type: `image/${picture.frame.header.encoding}` })),
      )
      .then(
        (bitmap) => {
          this.#diagnose("decode", picture, performance.now() - started);
          if (
            this.#disposed ||
            generation !== this.#generation ||
            (picture.frame.header.geometryRevision !== undefined &&
              picture.frame.header.geometryRevision !== this.#revision) ||
            (picture.frame.header.capture?.revision ?? -1) !== this.#captureRevision ||
            bitmap.width !== picture.frame.header.rasterWidth ||
            bitmap.height !== picture.frame.header.rasterHeight
          ) {
            bitmap.close();
            this.#settle(picture);
            if (this.#decoding === picture) this.#decoding = null;
            this.#decode();
            return;
          }
          this.#ready = { picture, bitmap };
          // Finish this same-geometry picture even if newer bytes arrived, avoiding starvation.
          this.#scheduled = requestAnimationFrame(() => {
            this.#scheduled = null;
            this.#ready = null;
            if (
              this.#disposed ||
              generation !== this.#generation ||
              (picture.frame.header.geometryRevision ?? 0) !== this.#revision ||
              (picture.frame.header.capture?.revision ?? -1) !== this.#captureRevision ||
              picture.frame.header.frameId < this.#lastDrawnFrameId
            ) {
              bitmap.close();
              this.#settle(picture);
            } else {
              this.#lastDrawnFrameId = Math.max(
                this.#lastDrawnFrameId,
                picture.frame.header.frameId,
              );
              const previous = this.#current;
              const current = { picture, bitmap };
              this.#current = current;
              for (const target of this.#targets)
                if (target.active && !this.#disposed) this.#draw(target, current);
              this.#settle(picture);
              previous?.bitmap.close();
            }
            if (this.#decoding === picture) this.#decoding = null;
            this.#decode();
          });
        },
        () => {
          this.#diagnose("failure", picture, performance.now() - started);
          this.#settle(picture);
          if (this.#decoding === picture) this.#decoding = null;
          this.#decode();
        },
      );
  }

  #draw(target: CanvasTarget, current: { picture: Picture; bitmap: ImageBitmap }): void {
    const { canvas, context } = target;
    const { frame } = current.picture;
    const previous = drawn.get(canvas);
    if (previous && pictureKey(previous) === current.picture.key) return;
    const started = performance.now();
    try {
      if (canvas.width !== current.bitmap.width) canvas.width = current.bitmap.width;
      if (canvas.height !== current.bitmap.height) canvas.height = current.bitmap.height;
      context.drawImage(current.bitmap, 0, 0);
      layoutBrowserCanvas(canvas, frame, target.allowUpscale, target.demand);
      drawn.set(canvas, frame);
      target.presented(frame);
      canvas.dispatchEvent(new Event(browserPicturePresentedEvent, { bubbles: true }));
      this.#diagnose("draw", current.picture, performance.now() - started);
    } catch {
      drawn.delete(canvas);
      this.#diagnose("failure", current.picture, performance.now() - started);
    }
  }
  #settle(picture: Picture): void {
    for (const settle of picture.receipts.values()) settle();
    picture.receipts.clear();
  }
  #diagnose(stage: PresentationDiagnostic["stage"], picture: Picture, durationMs: number): void {
    if (this.diagnostics.length === 256) this.diagnostics.shift();
    this.diagnostics.push({
      stage,
      frameId: picture.frame.header.frameId,
      bytes: picture.frame.data.byteLength,
      durationMs,
    });
    performance.measure(`browser.picture.${stage}`, {
      start: performance.now() - durationMs,
      end: performance.now(),
      detail: {
        frameId: picture.frame.header.frameId,
        geometryRevision: picture.frame.header.geometryRevision,
        bytes: picture.frame.data.byteLength,
        creditAgeMs: performance.now() - picture.received,
      },
    });
    // User Timing is a bounded diagnostic buffer, not a history of page activity.
    performance.clearMeasures(`browser.picture.${stage}`);
  }
  #invalidate(): void {
    this.#generation++;
    if (this.#ready) {
      if (this.#scheduled !== null) cancelAnimationFrame(this.#scheduled);
      this.#scheduled = null;
      this.#ready.bitmap.close();
      this.#settle(this.#ready.picture);
      this.#ready = null;
      this.#decoding = null;
    }
    if (this.#decoding) this.#settle(this.#decoding);
    this.#decoding = null;
    this.#current?.bitmap.close();
    this.#current = null;
    if (this.#pending) this.#settle(this.#pending);
    this.#pending = null;
    this.#revision = -1;
    this.#captureRevision = -1;
    this.#latestId = -1;
    this.#lastDrawnFrameId = -1;
    this.#resetVideoDecoder();
  }
  dispose(): void {
    this.#disposed = true;
    this.#videoUnsub?.();
    this.#videoUnsub = null;
    this.#videoOwner = null;
    this.#invalidate();
    // A scheduled callback owns its bitmap and closes it even after disposal.
  }
}

/** Calls back whenever this display's device pixel ratio changes, such as moving to another screen. */
function observeDevicePixelRatio(changed: () => void): () => void {
  let query: MediaQueryList | null = null;
  const listen = () => {
    query?.removeEventListener("change", onChange);
    query = matchMedia(`(resolution: ${devicePixelRatio}dppx)`);
    query.addEventListener("change", onChange);
  };
  const onChange = () => {
    listen();
    changed();
  };
  listen();
  return () => query?.removeEventListener("change", onChange);
}

function layoutBrowserCanvas(
  canvas: HTMLCanvasElement,
  frame: BrowserFrameView | null,
  allowUpscale = false,
  demand: BrowserRasterDemand | null = null,
): void {
  const stage = canvas.parentElement;
  if (!stage) return;
  if (!frame) {
    delete stage.dataset.croppedRight;
    delete stage.dataset.croppedBottom;
    for (const key of ["left", "top", "width", "height", "aspect"])
      stage.style.removeProperty(`--browser-frame-${key}`);
    stage.style.removeProperty("--browser-region-radius");
    return;
  }
  const { header } = frame;
  const region = header.capture ?? { width: header.rasterWidth, height: header.rasterHeight };
  stage.style.setProperty("--browser-frame-aspect", `${region.width} / ${region.height}`);
  stage.dataset.croppedRight = String(region.width < header.viewportWidth && !!header.capture);
  stage.dataset.croppedBottom = String(region.height < header.viewportHeight && !!header.capture);
  const box = { left: 0, top: 0, width: stage.clientWidth, height: stage.clientHeight };
  const rect = browserFrameContentRect(
    box,
    header.rasterWidth,
    header.rasterHeight,
    header.capture,
    "top",
    allowUpscale,
  );
  if (!rect) return;
  for (const [key, value] of Object.entries(rect))
    stage.style.setProperty(`--browser-frame-${key}`, `${value}px`);
  stage.style.setProperty(
    "--browser-region-radius",
    browserFrameCornerRadii(box, rect)
      .map((radius) => `${radius}px`)
      .join(" "),
  );
  // The page is laid out in CSS pixels; ask for enough raster to fill what is shown.
  demand?.update(
    browserRasterDensity(
      rect.width,
      header.capture?.width ?? header.viewportWidth,
      devicePixelRatio,
    ),
  );
}

function pictureKey(frame: BrowserFrameView): string {
  const h = frame.header;
  return JSON.stringify([
    h.surfaceId,
    h.geometryRevision,
    h.capture,
    h.frameId,
    h.encoding,
    h.rasterWidth,
    h.rasterHeight,
  ]);
}
