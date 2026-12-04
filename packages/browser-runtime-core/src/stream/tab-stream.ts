/**
 * Unified, single-reconciler TabStream for the dedicated binary media plane.
 *
 * Replaces dual competing state machines with one small, level-triggered loop:
 * `idle -> starting -> live -> idle`, plus `failed(reason, retryAt)`.
 *
 * - Never awaits a preload RPC inside a transition.
 * - Separates `#sessionGen` (strictly monotonic upper-16-bit wire epoch base on
 *   each capture session/restart) from `#configSeq` (strictly monotonic config
 *   ordering for `updateConfig`), eliminating epoch collisions with worker
 *   dimension bumps and sequence resets across restarts.
 * - Single recovery path on error or stall: close current capture and restart
 *   with a strictly higher `#sessionGen` after bounded backoff.
 * - Supports both:
 *   1. Native Electron `PageMediaPort` (direct Worker -> MessagePort -> Runner
 *      MediaUplink; runtime never touches frame bytes).
 *   2. Headless Playwright CDP JPEG driver (ack-driven pre-encode credit with
 *      1 s fallback timeout, KEYREQ flush, and dynamic resolution updates).
 */

import {
  MEDIA_MAX_DIMENSION,
  MediaCodec,
  MediaFrameFlags,
  MediaRecordType,
  decodeMediaRecord,
  encodeControlRecord,
  encodeFrameRecord,
} from "@opensteer/media";
import type { BrowserSurfaceId } from "@opensteer/protocol/browser";
import type {
  BrowserPage,
  CdpSession,
  PageMediaConfig,
  PageMediaSession,
} from "../browser/backend.js";
import type { SurfaceBinding } from "../browser/surface-ledger.js";
import { readImageDimensions } from "./frame.js";

export type TabStreamState = "idle" | "starting" | "live" | "failed";

export interface TabStreamBudget {
  readonly maxLongSide: number;
  readonly maxBitrateBps: number;
  readonly maxFps: number;
}

export interface TabStreamSink {
  /** Emits a raw binary record onto the media uplink (used by CDP JPEG driver & state notices). */
  sendRecord(record: Uint8Array): void;
  /** Registers a callback to receive Host `ACK` / `KEYREQ` / `RATE` records for `stream`. */
  registerControl?(stream: number, onControl: (record: Uint8Array) => void): () => void;
}

export interface TabStreamOptions {
  readonly stream: number;
  readonly surfaceId: BrowserSurfaceId;
  readonly readBinding: () => SurfaceBinding | null;
  readonly readViewport: () => { readonly width: number; readonly height: number } | null;
  readonly subscribeLedger: (listener: () => void) => () => void;
  readonly sink?: TabStreamSink;
  readonly onPageScale?: (scale: number) => void;
  readonly onClosed?: () => void;
  readonly minGeneration?: number;
  readonly now?: () => number;
  readonly retryBaseMs?: number;
  readonly retryMaxMs?: number;
}

const defaultRetryBaseMs = 250;
const defaultRetryMaxMs = 5_000;
const cdpAckTimeoutMs = 1_000;

export function readPageMediaConfig(
  binding: SurfaceBinding,
  viewport: { readonly width: number; readonly height: number } | null,
): PageMediaConfig {
  const capture = binding.page.capture?.read();
  const viewportWidth = Math.max(1, viewport?.width ?? capture?.width ?? 1280);
  const viewportHeight = Math.max(1, viewport?.height ?? capture?.height ?? 800);
  const deviceScaleFactor = Math.max(0.5, capture?.rasterScale ?? 1);
  return {
    viewportWidth,
    viewportHeight,
    deviceScaleFactor,
    geometryRevision: binding.surface.geometryRevision ?? 0,
    ...(capture !== undefined && capture !== null
      ? {
          captureRevision: capture.revision,
          crop: {
            x: 0,
            y: 0,
            width: Math.max(1, capture.width),
            height: Math.max(1, capture.height),
          },
        }
      : {}),
  };
}

function sameMediaConfig(a: PageMediaConfig | null, b: PageMediaConfig): boolean {
  if (!a) return false;
  return (
    a.viewportWidth === b.viewportWidth &&
    a.viewportHeight === b.viewportHeight &&
    a.deviceScaleFactor === b.deviceScaleFactor &&
    a.geometryRevision === b.geometryRevision &&
    a.captureRevision === b.captureRevision &&
    a.crop?.x === b.crop?.x &&
    a.crop?.y === b.crop?.y &&
    a.crop?.width === b.crop?.width &&
    a.crop?.height === b.crop?.height
  );
}

export class TabStream {
  readonly stream: number;
  readonly surfaceId: BrowserSurfaceId;

  readonly #readBinding: () => SurfaceBinding | null;
  readonly #readViewport: () => { readonly width: number; readonly height: number } | null;
  readonly #subscribeLedger: (listener: () => void) => () => void;
  readonly #sink: TabStreamSink | undefined;
  readonly #onPageScale: ((scale: number) => void) | undefined;
  readonly #onClosed: (() => void) | undefined;
  readonly #retryBaseMs: number;
  readonly #retryMaxMs: number;

  #state: TabStreamState = "idle";
  /** Monotonic session generation (passed as `epoch` on `start`, occupies upper 16 bits on wire). */
  #sessionGen = 0;
  /** Monotonic config sequence (passed as `epoch` on `updateConfig`, decoupled from wire epoch). */
  #configSeq = 0;
  #pageScale = 1;
  #budget: TabStreamBudget = { maxLongSide: 2560, maxBitrateBps: 2_500_000, maxFps: 60 };
  #closed = false;
  #reconciling = false;
  #reconcileQueued = false;
  #attempts = 0;
  #retryTimer: ReturnType<typeof setTimeout> | null = null;
  #unsubLedger: (() => void) | null = null;
  #unsubCapture: (() => void) | null = null;
  #unsubControl: (() => void) | null = null;

  #boundPage: BrowserPage | null = null;
  #lastConfig: PageMediaConfig | null = null;
  #nativeSession: PageMediaSession | null = null;
  #cdpDriver: CdpJpegMediaDriver | null = null;

  constructor(options: TabStreamOptions) {
    this.stream = options.stream;
    this.surfaceId = options.surfaceId;
    this.#readBinding = options.readBinding;
    this.#readViewport = options.readViewport;
    this.#subscribeLedger = options.subscribeLedger;
    this.#sink = options.sink;
    this.#onPageScale = options.onPageScale;
    this.#onClosed = options.onClosed;
    this.#sessionGen =
      options.minGeneration !== undefined
        ? Math.max(0, Math.min(0xfffe, options.minGeneration - 1))
        : 0;
    this.#retryBaseMs = options.retryBaseMs ?? defaultRetryBaseMs;
    this.#retryMaxMs = options.retryMaxMs ?? defaultRetryMaxMs;
  }

  get state(): TabStreamState {
    return this.#state;
  }

  get closed(): boolean {
    return this.#closed;
  }

  get sessionGeneration(): number {
    return this.#sessionGen;
  }

  /** Monotonic session generation + config sequence count (diagnostic). */
  get epoch(): number {
    return this.#sessionGen + this.#configSeq;
  }

  start(budget: TabStreamBudget): void {
    if (this.#closed) return;
    this.#budget = budget;
    if (!this.#unsubLedger) {
      this.#unsubLedger = this.#subscribeLedger(() => this.reconcile());
    }
    this.reconcile();
  }

  updateBudget(budget: Partial<TabStreamBudget>): void {
    this.#budget = {
      maxLongSide: budget.maxLongSide ?? this.#budget.maxLongSide,
      maxBitrateBps: budget.maxBitrateBps ?? this.#budget.maxBitrateBps,
      maxFps: budget.maxFps ?? this.#budget.maxFps,
    };
    this.#cdpDriver?.updateBudget(this.#budget);
  }

  /**
   * Resolves normalized image-local pointer coordinates against the live surface
   * geometry and capture revision — zero dependence on legacy `ScreencastController`.
   */
  resolvePoint(
    surfaceId: BrowserSurfaceId,
    x: number,
    y: number,
    viewportWidth: number,
    viewportHeight: number,
    captureRevision?: number,
    geometryRevision?: number,
  ): { readonly x: number; readonly y: number } | null {
    if (this.#closed || surfaceId !== this.surfaceId) return null;
    const binding = this.#readBinding();
    const geometry = this.#readViewport();
    if (!binding || !geometry) return null;
    if (geometry.width !== viewportWidth || geometry.height !== viewportHeight) {
      return null;
    }
    if (geometryRevision !== undefined && geometryRevision !== binding.surface.geometryRevision) {
      return null;
    }
    const port = binding.page.capture;
    const capture = port?.read();
    if (port) {
      if (!capture) return null;
      if (captureRevision !== undefined && captureRevision !== capture.revision) {
        return null;
      }
      if (
        captureRevision === undefined &&
        (capture.width !== geometry.width || capture.height !== geometry.height)
      ) {
        return null;
      }
    }
    const rawScale = binding.page.media?.readPageScale?.() ?? this.#pageScale;
    const pageScale = Number.isFinite(rawScale) && rawScale > 0 ? rawScale : 1;
    return {
      x: (x * (capture?.width ?? geometry.width)) / pageScale,
      y: (y * (capture?.height ?? geometry.height)) / pageScale,
    };
  }

  /** Level-triggered reconciliation: compares desired capture against active driver. */
  reconcile(): void {
    if (this.#closed) return;
    if (this.#reconciling) {
      this.#reconcileQueued = true;
      return;
    }
    this.#reconciling = true;
    void this.#reconcileLoop().finally(() => {
      this.#reconciling = false;
      if (this.#reconcileQueued && !this.#closed) {
        this.#reconcileQueued = false;
        this.reconcile();
      }
    });
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#onClosed?.();
    if (this.#retryTimer) {
      clearTimeout(this.#retryTimer);
      this.#retryTimer = null;
    }
    this.#unsubLedger?.();
    this.#unsubLedger = null;
    this.#unsubCapture?.();
    this.#unsubCapture = null;
    this.#unsubControl?.();
    this.#unsubControl = null;
    await this.#stopActiveDriver();
    this.#state = "idle";
  }

  async #reconcileLoop(): Promise<void> {
    const binding = this.#readBinding();
    if (!binding || this.#closed) {
      await this.#stopActiveDriver();
      this.#boundPage = null;
      this.#state = "idle";
      return;
    }

    // Rebind capture observer if the underlying BrowserPage object changed (e.g. wake/reopen).
    if (this.#boundPage !== binding.page) {
      await this.#stopActiveDriver();
      this.#unsubCapture?.();
      this.#unsubCapture = binding.page.capture?.subscribe(() => this.reconcile()) ?? null;
      this.#boundPage = binding.page;
      this.#lastConfig = null;
      this.#state = "idle";
    }

    const capturePort = binding.page.capture;
    const captureSettled = !capturePort || capturePort.read() !== null;
    const config = readPageMediaConfig(binding, this.#readViewport());

    // If active driver is running, push synchronous geometry update without restarting capture!
    // During a transient navigation/layout fence (`capturePort.read() === null`), hold the last
    // CONFIG instead of stripping `crop`/`captureRevision`; once `#reconcile()` publishes the
    // settled capture, the capture listener fires `reconcile()` and emits one clean update.
    if (this.#nativeSession) {
      if (captureSettled && !sameMediaConfig(this.#lastConfig, config)) {
        this.#configSeq += 1;
        this.#lastConfig = config;
        this.#nativeSession.updateConfig(this.#configSeq, config);
      }
      return;
    }
    if (this.#cdpDriver) {
      if (captureSettled && !sameMediaConfig(this.#lastConfig, config)) {
        this.#configSeq += 1;
        this.#lastConfig = config;
        this.#cdpDriver.updateConfig(this.#configSeq, config);
      }
      return;
    }

    // Waiting for scheduled backoff retry.
    if (this.#retryTimer !== null) return;

    // Start capture cleanly with a strictly increasing session generation.
    this.#state = "starting";
    this.#sessionGen += 1;
    const startGen = this.#sessionGen;
    this.#lastConfig = config;

    try {
      if (binding.page.media) {
        let endedEarlyReason: string | null = null;
        let resolvedSession: PageMediaSession | null = null;
        const handleSessionEnded = (reason: string) => {
          if (this.#closed) return;
          if (reason === "uplink-closed" || reason === "unknown-stream") {
            void this.close();
            return;
          }
          this.#scheduleRetry(reason);
        };
        const session = await binding.page.media.start({
          stream: this.stream,
          epoch: startGen,
          maxLongSide: this.#budget.maxLongSide,
          maxBitrateBps: this.#budget.maxBitrateBps,
          maxFps: this.#budget.maxFps,
          config,
          onEnded: (reason) => {
            if (this.#closed) return;
            if (resolvedSession === null) {
              endedEarlyReason ??= reason;
              return;
            }
            if (this.#nativeSession !== resolvedSession) return;
            this.#nativeSession = null;
            void resolvedSession.close().catch(() => undefined);
            handleSessionEnded(reason);
          },
        });
        resolvedSession = session;
        if (this.#closed || this.#boundPage !== binding.page) {
          await session.close().catch(() => undefined);
          return;
        }
        if (endedEarlyReason !== null) {
          await session.close().catch(() => undefined);
          handleSessionEnded(endedEarlyReason);
          return;
        }
        this.#nativeSession = session;
        this.#attempts = 0;
        this.#state = "live";
        // Re-check in case geometry shifted while `start()` was resolving,
        // skipping transient navigation/layout fences where capture is null.
        const latest = this.#readBinding();
        if (
          latest &&
          latest.page === binding.page &&
          (!latest.page.capture || latest.page.capture.read() !== null)
        ) {
          const freshConfig = readPageMediaConfig(latest, this.#readViewport());
          if (!sameMediaConfig(this.#lastConfig, freshConfig)) {
            this.#configSeq += 1;
            this.#lastConfig = freshConfig;
            session.updateConfig(this.#configSeq, freshConfig);
          }
        }
        return;
      }

      // Headless Linux Playwright CDP JPEG producer on the exact same 40-byte wire!
      if (!this.#sink) {
        this.#state = "failed";
        return;
      }
      let cdpEndedEarlyReason: string | null = null;
      let cdpInstalled = false;
      let controlUnsub: (() => void) | null = null;
      const disposeCdpDriver = (target: CdpJpegMediaDriver, unsub: (() => void) | null) => {
        if (this.#unsubControl === unsub) {
          this.#unsubControl = null;
        }
        unsub?.();
        return target.close().catch(() => undefined);
      };
      const driver = new CdpJpegMediaDriver({
        stream: this.stream,
        sessionGen: startGen,
        config,
        budget: this.#budget,
        cdp: binding.cdp,
        sink: this.#sink,
        onPageScale: (scale) => {
          this.#pageScale = scale;
          this.#onPageScale?.(scale);
        },
        onEnded: (reason) => {
          if (this.#closed) return;
          if (!cdpInstalled) {
            cdpEndedEarlyReason ??= reason;
            return;
          }
          if (this.#cdpDriver !== driver) return;
          this.#cdpDriver = null;
          void disposeCdpDriver(driver, controlUnsub);
          if (reason === "uplink-closed" || reason === "unknown-stream") {
            void this.close();
            return;
          }
          this.#scheduleRetry(reason);
        },
      });
      this.#unsubControl?.();
      controlUnsub =
        this.#sink.registerControl?.(this.stream, (raw) => driver.onHostControl(raw)) ?? null;
      this.#unsubControl = controlUnsub;
      try {
        await driver.start();
      } catch (startError) {
        await disposeCdpDriver(driver, controlUnsub);
        throw startError;
      }
      if (this.#closed || this.#boundPage !== binding.page) {
        await disposeCdpDriver(driver, controlUnsub);
        return;
      }
      if (cdpEndedEarlyReason !== null) {
        await disposeCdpDriver(driver, controlUnsub);
        if (cdpEndedEarlyReason === "uplink-closed" || cdpEndedEarlyReason === "unknown-stream") {
          void this.close();
          return;
        }
        this.#scheduleRetry(cdpEndedEarlyReason);
        return;
      }
      cdpInstalled = true;
      this.#cdpDriver = driver;
      this.#attempts = 0;
      this.#state = "live";
    } catch (error) {
      if (this.#closed) return;
      this.#scheduleRetry(error instanceof Error ? error.message : String(error));
    }
  }

  async #stopActiveDriver(): Promise<void> {
    const native = this.#nativeSession;
    this.#nativeSession = null;
    if (native) await native.close().catch(() => undefined);
    const cdp = this.#cdpDriver;
    this.#cdpDriver = null;
    if (cdp) {
      this.#unsubControl?.();
      this.#unsubControl = null;
      await cdp.close().catch(() => undefined);
    }
  }

  #scheduleRetry(_reason: string): void {
    if (this.#closed || this.#retryTimer !== null) return;
    this.#state = "failed";
    const delay = Math.min(this.#retryMaxMs, this.#retryBaseMs * 2 ** Math.min(this.#attempts, 5));
    this.#attempts += 1;
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = null;
      if (!this.#closed) this.reconcile();
    }, delay);
    this.#retryTimer.unref?.();
  }
}

/**
 * Thin Linux Playwright CDP JPEG producer emitting 40-byte `media-wire` records.
 * Uses Host `ACK`s (with a 1 s fallback timeout) to gate `Page.screencastFrameAck`
 * so a lost ACK or transient pipe drop can never stall the screencast.
 */
class CdpJpegMediaDriver {
  readonly #stream: number;
  readonly #sessionGen: number;
  readonly #cdp: CdpSession;
  readonly #sink: TabStreamSink;
  readonly #onPageScale: ((scale: number) => void) | undefined;
  readonly #onEnded: (reason: string) => void;

  #localEpoch = 1;
  #hostConfigSeq = 0;
  #config: PageMediaConfig;
  #budget: TabStreamBudget;
  #sequence = 0;
  #closed = false;
  #configSentEpoch = 0;
  #lastMaxWidth = 0;
  #lastMaxHeight = 0;
  #lastCaptureWidth = 0;
  #lastCaptureHeight = 0;
  #pendingAckSessionId: number | null = null;
  #pendingFrameSequence: number | null = null;
  #ackTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
  #releaseRender: (() => void) | null = null;
  readonly #onFrame: (params: unknown) => void;

  constructor(options: {
    readonly stream: number;
    readonly sessionGen: number;
    readonly config: PageMediaConfig;
    readonly budget: TabStreamBudget;
    readonly cdp: CdpSession;
    readonly sink: TabStreamSink;
    readonly onPageScale?: (scale: number) => void;
    readonly onEnded: (reason: string) => void;
  }) {
    this.#stream = options.stream;
    this.#sessionGen = Math.max(1, options.sessionGen) & 0xffff;
    this.#config = options.config;
    this.#budget = options.budget;
    this.#cdp = options.cdp;
    this.#sink = options.sink;
    this.#onPageScale = options.onPageScale;
    this.#onEnded = options.onEnded;
    this.#onFrame = (params) => this.#handleScreencastFrame(params);
  }

  get #wireEpoch(): number {
    return (((this.#sessionGen & 0xffff) << 16) | (this.#localEpoch & 0xffff)) >>> 0;
  }

  #desiredScreencastBounds(): { readonly maxWidth: number; readonly maxHeight: number } {
    return {
      maxWidth: Math.max(
        1,
        Math.min(
          this.#budget.maxLongSide,
          Math.round(this.#config.viewportWidth * this.#config.deviceScaleFactor),
        ),
      ),
      maxHeight: Math.max(
        1,
        Math.min(
          this.#budget.maxLongSide,
          Math.round(this.#config.viewportHeight * this.#config.deviceScaleFactor),
        ),
      ),
    };
  }

  async start(): Promise<void> {
    this.#releaseRender = this.#cdp.retainRendering?.() ?? null;
    this.#cdp.on("Page.screencastFrame", this.#onFrame);
    this.#sink.sendRecord(
      encodeControlRecord({
        type: MediaRecordType.OPEN,
        stream: this.#stream,
        body: { codec: MediaCodec.JPEG },
      }),
    );
    await this.#startScreencast();
  }

  async #startScreencast(): Promise<void> {
    const { maxWidth, maxHeight } = this.#desiredScreencastBounds();
    this.#lastMaxWidth = maxWidth;
    this.#lastMaxHeight = maxHeight;
    await this.#cdp.send("Page.startScreencast", {
      format: "jpeg",
      quality: 80,
      maxWidth,
      maxHeight,
    });
  }

  #restartScreencastIfSizeChanged(): void {
    if (this.#closed) return;
    const { maxWidth, maxHeight } = this.#desiredScreencastBounds();
    if (maxWidth === this.#lastMaxWidth && maxHeight === this.#lastMaxHeight) return;
    this.#lastMaxWidth = maxWidth;
    this.#lastMaxHeight = maxHeight;
    void this.#cdp
      .send("Page.startScreencast", {
        format: "jpeg",
        quality: 80,
        maxWidth,
        maxHeight,
      })
      .catch(() => {
        if (!this.#closed) this.#onEnded("cdp-restart-failed");
      });
  }

  updateConfig(configSeq: number, config: PageMediaConfig): void {
    if (this.#closed || configSeq <= this.#hostConfigSeq) return;
    this.#hostConfigSeq = configSeq;
    this.#config = config;
    if (this.#localEpoch < 0xffff) {
      this.#localEpoch += 1;
      this.#sequence = 0;
    }
    this.#restartScreencastIfSizeChanged();
    this.#flushPendingCdpAck();
  }

  updateBudget(budget: TabStreamBudget): void {
    this.#budget = budget;
    this.#restartScreencastIfSizeChanged();
  }

  onHostControl(raw: Uint8Array): void {
    if (this.#closed) return;
    try {
      const rec = decodeMediaRecord(raw);
      if (rec.type === MediaRecordType.ACK) {
        if (
          this.#pendingAckSessionId !== null &&
          this.#pendingFrameSequence !== null &&
          (rec.epoch > this.#wireEpoch ||
            (rec.epoch === this.#wireEpoch && rec.sequence >= this.#pendingFrameSequence))
        ) {
          this.#flushPendingCdpAck();
        }
      } else if (rec.type === MediaRecordType.KEYREQ) {
        if (rec.epoch === 0) {
          this.#configSentEpoch = 0;
          this.#sink.sendRecord(
            encodeControlRecord({
              type: MediaRecordType.OPEN,
              stream: this.#stream,
              body: { codec: MediaCodec.JPEG },
            }),
          );
        }
        this.#flushPendingCdpAck();
      } else if (rec.type === MediaRecordType.RATE) {
        this.#budget = {
          maxLongSide: rec.maxLongSide || this.#budget.maxLongSide,
          maxBitrateBps: rec.maxBitrateBps || this.#budget.maxBitrateBps,
          maxFps: rec.maxFps || this.#budget.maxFps,
        };
        this.#restartScreencastIfSizeChanged();
      } else if (rec.type === MediaRecordType.CLOSE) {
        this.#onEnded(rec.body.reason ?? "unknown-stream");
      }
    } catch {
      // Ignore unrecognized control frames.
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#clearAckTimer();
    this.#cdp.off("Page.screencastFrame", this.#onFrame);
    const release = this.#releaseRender;
    this.#releaseRender = null;
    const stop = this.#cdp.send("Page.stopScreencast").catch(() => undefined);
    release?.();
    await stop;
  }

  #clearAckTimer(): void {
    if (this.#ackTimeoutTimer !== null) {
      clearTimeout(this.#ackTimeoutTimer);
      this.#ackTimeoutTimer = null;
    }
  }

  #flushPendingCdpAck(): void {
    this.#clearAckTimer();
    const sid = this.#pendingAckSessionId;
    if (sid === null) return;
    this.#pendingAckSessionId = null;
    this.#pendingFrameSequence = null;
    void this.#cdp.send("Page.screencastFrameAck", { sessionId: sid }).catch(() => {
      if (!this.#closed) this.#onEnded("cdp-ack-failed");
    });
  }

  #handleScreencastFrame(rawParams: unknown): void {
    if (this.#closed || typeof rawParams !== "object" || rawParams === null) return;
    const p = rawParams as {
      data?: unknown;
      sessionId?: unknown;
      metadata?: { deviceWidth?: unknown; deviceHeight?: unknown; pageScaleFactor?: unknown };
    };
    if (typeof p.data !== "string" || typeof p.sessionId !== "number") return;
    if (
      typeof p.metadata?.pageScaleFactor === "number" &&
      Number.isFinite(p.metadata.pageScaleFactor) &&
      p.metadata.pageScaleFactor > 0
    ) {
      this.#onPageScale?.(p.metadata.pageScaleFactor);
    }
    const buffer = Buffer.from(p.data, "base64");
    const payload = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    if (payload.byteLength === 0) {
      void this.#cdp
        .send("Page.screencastFrameAck", { sessionId: p.sessionId })
        .catch(() => undefined);
      return;
    }

    // Use the actual encoded JPEG SOF raster dimensions (after `maxWidth`/`maxHeight`
    // downscaling) so native decoders never reject a downscaled frame for size mismatch.
    const encodedSize = readImageDimensions(buffer, "jpeg");
    const width = Math.min(
      MEDIA_MAX_DIMENSION,
      Math.max(
        1,
        Math.round(
          encodedSize?.width ??
            (typeof p.metadata?.deviceWidth === "number" && p.metadata.deviceWidth > 0
              ? p.metadata.deviceWidth
              : this.#config.viewportWidth),
        ),
      ),
    );
    const height = Math.min(
      MEDIA_MAX_DIMENSION,
      Math.max(
        1,
        Math.round(
          encodedSize?.height ??
            (typeof p.metadata?.deviceHeight === "number" && p.metadata.deviceHeight > 0
              ? p.metadata.deviceHeight
              : this.#config.viewportHeight),
        ),
      ),
    );

    if (
      this.#lastCaptureWidth !== 0 &&
      (this.#lastCaptureWidth !== width || this.#lastCaptureHeight !== height) &&
      this.#localEpoch < 0xffff
    ) {
      this.#localEpoch += 1;
      this.#sequence = 0;
    }
    this.#lastCaptureWidth = width;
    this.#lastCaptureHeight = height;

    const epoch = this.#wireEpoch;
    if (this.#configSentEpoch !== epoch) {
      this.#configSentEpoch = epoch;
      this.#sink.sendRecord(
        encodeControlRecord({
          type: MediaRecordType.CONFIG,
          stream: this.#stream,
          body: {
            epoch,
            codec: MediaCodec.JPEG,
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

    const seq = ++this.#sequence;
    this.#pendingAckSessionId = p.sessionId;
    this.#pendingFrameSequence = seq;
    this.#clearAckTimer();
    this.#ackTimeoutTimer = setTimeout(() => {
      this.#ackTimeoutTimer = null;
      if (!this.#closed) this.#flushPendingCdpAck();
    }, cdpAckTimeoutMs);
    this.#ackTimeoutTimer.unref?.();

    this.#sink.sendRecord(
      encodeFrameRecord(
        {
          flags: MediaFrameFlags.KEY,
          codec: MediaCodec.JPEG,
          stream: this.#stream,
          epoch,
          sequence: seq,
          keySequence: seq,
          ptsMicros: Math.round(performance.now() * 1_000),
          width,
          height,
        },
        payload,
      ),
    );
  }
}
