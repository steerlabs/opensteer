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
 * - The one place that decides how to get a picture that is owed (`pictureLadder`).
 * - Supports both:
 *   1. Native Electron `PageMediaPort` (direct Worker -> MessagePort -> Runner
 *      MediaUplink; runtime never touches frame bytes).
 *   2. Headless Playwright CDP JPEG driver (ack-driven pre-encode credit with
 *      1 s fallback timeout, KEYREQ flush, and dynamic resolution updates).
 */

import {
  MEDIA_FRAME_HEADER_BYTES,
  MEDIA_MAX_DIMENSION,
  MEDIA_MAX_FRAME_PAYLOAD_BYTES,
  MediaCodec,
  MediaCredit,
  MediaFrameFlags,
  MediaRecordType,
  decodeMediaRecord,
  defaultMediaCreditLimits,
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

export type TabStreamDiagnostic =
  | {
      readonly event: "browser.stream.retry-scheduled";
      readonly stream: number;
      readonly surfaceId: BrowserSurfaceId;
      readonly attempt: number;
      readonly delayMs: number;
      readonly reason: string;
    }
  | {
      readonly event: "browser.stream.recovered";
      readonly stream: number;
      readonly surfaceId: BrowserSurfaceId;
      readonly afterAttempts: number;
    };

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
  /**
   * Whether a JavaScript dialog is open on the page. Chromium holds the page's geometry under
   * one, so no picture can be made to order: the escalation waits for the answer, which viewers
   * give on the control socket, and starts again once the dialog closes.
   */
  readonly dialogOpen?: () => boolean;
  readonly sink?: TabStreamSink;
  readonly onDiagnostic?: (diagnostic: TabStreamDiagnostic) => void;
  readonly onPageScale?: (scale: number) => void;
  readonly onClosed?: () => void;
  readonly minGeneration?: number;
  readonly now?: () => number;
  readonly retryBaseMs?: number;
  readonly retryMaxMs?: number;
}

const defaultRetryBaseMs = 250;
const defaultRetryMaxMs = 5_000;
/** One 60 Hz frame: the geometry notifications of one resize land within it. */
const configCoalesceMs = 16;
const cdpAckTimeoutMs = 1_000;
const cdpSettleMs = 350;
const cdpSettleIntervalMs = 2_000;
const cdpSharpQuality = 88;
const cdpDenseQuality = 80;
const cdpMinSettleBitrateBps = 600_000;
const cdpQualityTiers = [
  { bitrateBps: 4_000_000, quality: cdpSharpQuality },
  { bitrateBps: 1_500_000, quality: cdpDenseQuality },
  { bitrateBps: cdpMinSettleBitrateBps, quality: 68 },
] as const;

interface StillBounds {
  readonly width: number;
  readonly height: number;
  readonly maxBytes: number;
}

type CaptureStill = (signal: AbortSignal, bounds: StillBounds) => Promise<Buffer | null>;

/**
 * What a stream does while a picture is owed, by milliseconds since it became owed.
 * Safety net only: launcher geometry convergence handles the common case.
 */
const pictureLadder: readonly (readonly [atMs: number, step: "nudge" | "still" | "give-up"])[] = [
  [0, "nudge"],
  [150, "nudge"],
  [400, "still"],
  [1_000, "still"],
  [2_000, "still"],
  [3_000, "give-up"],
];

export function readPageMediaConfig(
  binding: SurfaceBinding,
  viewport: { readonly width: number; readonly height: number } | null,
): PageMediaConfig {
  const capture = binding.page.capture?.read();
  const viewportWidth = Math.max(1, viewport?.width ?? capture?.width ?? 1280);
  const viewportHeight = Math.max(1, viewport?.height ?? capture?.height ?? 800);
  const rasterScale =
    binding.page.media || binding.page.capture ? capture?.rasterScale : binding.cdp.rasterScale;
  const deviceScaleFactor = Math.max(0.5, rasterScale ?? 1);
  return {
    viewportWidth,
    viewportHeight,
    deviceScaleFactor,
    geometryRevision: binding.surface.geometryRevision ?? 0,
    ...(capture !== undefined && capture !== null
      ? {
          captureRevision: capture.revision,
          ...(capture.width !== viewportWidth || capture.height !== viewportHeight
            ? {
                crop: {
                  x: 0,
                  y: 0,
                  width: Math.max(1, capture.width),
                  height: Math.max(1, capture.height),
                },
              }
            : {}),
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
  readonly #dialogOpen: () => boolean;
  readonly #subscribeLedger: (listener: () => void) => () => void;
  readonly #sink: TabStreamSink | undefined;
  readonly #onDiagnostic: ((diagnostic: TabStreamDiagnostic) => void) | undefined;
  readonly #onPageScale: ((scale: number) => void) | undefined;
  readonly #onClosed: (() => void) | undefined;
  readonly #now: () => number;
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
  #lastFailureReason: string | null = null;
  #retryTimer: ReturnType<typeof setTimeout> | null = null;
  #unsubLedger: (() => void) | null = null;
  #unsubCapture: (() => void) | null = null;
  #unsubControl: (() => void) | null = null;

  #boundPage: BrowserPage | null = null;
  #lastConfig: PageMediaConfig | null = null;
  /** Runs for `configCoalesceMs` after a config update, and then sends what has changed since. */
  #configTimer: ReturnType<typeof setTimeout> | null = null;
  #nativeSession: PageMediaSession | null = null;
  #cdpDriver: CdpJpegMediaDriver | null = null;
  /** The producer's last report; a session starts owing its first picture. */
  #pictureOwed = false;
  /** Aborted once the owed picture arrives or the producer ends; null while none is owed. */
  #owed: AbortController | null = null;
  #ladderTimer: ReturnType<typeof setTimeout> | null = null;
  #stillInFlight = false;

  constructor(options: TabStreamOptions) {
    this.stream = options.stream;
    this.surfaceId = options.surfaceId;
    this.#readBinding = options.readBinding;
    this.#readViewport = options.readViewport;
    this.#dialogOpen = options.dialogOpen ?? (() => false);
    this.#subscribeLedger = options.subscribeLedger;
    this.#sink = options.sink;
    this.#onDiagnostic = options.onDiagnostic;
    this.#onPageScale = options.onPageScale;
    this.#onClosed = options.onClosed;
    this.#now = options.now ?? (() => performance.now());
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
      this.#unsubLedger = this.#subscribeLedger(() => {
        // A dialog that opened holds the escalation; one that closed starts it afresh.
        this.#syncPicture();
        this.reconcile();
      });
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

  #readPageScale(binding: SurfaceBinding): number {
    const scale = binding.page.media?.readPageScale?.() ?? this.#pageScale;
    return Number.isFinite(scale) && scale > 0 ? scale : 1;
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
    const producer = this.#nativeSession ?? this.#cdpDriver;
    if (producer) {
      if (captureSettled) this.#updateConfig(producer, config);
      return;
    }

    // Waiting for scheduled backoff retry.
    if (this.#retryTimer !== null) return;

    // Start capture cleanly with a strictly increasing session generation.
    this.#state = "starting";
    this.#sessionGen += 1;
    const startGen = this.#sessionGen;
    this.#lastConfig = config;

    this.#pictureOwed = true;
    const onPicture = (owed: boolean, alreadyNudged = false) => {
      if (this.#closed || this.#sessionGen !== startGen) return;
      this.#pictureOwed = owed;
      // Backoff grows until a session delivers, so one that never can is not restarted at full rate.
      let recoveredAfterAttempts = 0;
      if (!owed) {
        recoveredAfterAttempts = this.#attempts;
        this.#attempts = 0;
        this.#lastFailureReason = null;
      }
      this.#syncPicture(alreadyNudged);
      if (recoveredAfterAttempts > 0) {
        this.#emitDiagnostic({
          event: "browser.stream.recovered",
          stream: this.stream,
          surfaceId: this.surfaceId,
          afterAttempts: recoveredAfterAttempts,
        });
      }
    };

    try {
      if (binding.page.media) {
        let endedEarlyReason: string | null = null;
        let resolvedSession: PageMediaSession | null = null;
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
            if (this.#nativeSession === resolvedSession) this.#endProducer(reason);
          },
          onPicture,
        });
        resolvedSession = session;
        if (this.#closed || this.#boundPage !== binding.page) {
          await session.close().catch(() => undefined);
          return;
        }
        if (endedEarlyReason !== null) {
          await session.close().catch(() => undefined);
          this.#failed(endedEarlyReason);
          return;
        }
        this.#nativeSession = session;
        this.#state = "live";
        this.#syncPicture();
        // Re-check in case geometry shifted while `start()` was resolving,
        // skipping transient navigation/layout fences where capture is null.
        const latest = this.#readBinding();
        if (
          latest &&
          latest.page === binding.page &&
          (!latest.page.capture || latest.page.capture.read() !== null)
        ) {
          this.#updateConfig(session, readPageMediaConfig(latest, this.#readViewport()));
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
        captureStill: (signal, bounds) => this.#captureStill(signal, cdpSharpQuality, bounds),
        onHostRate: (budget) => {
          this.#budget = budget;
        },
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
          if (this.#cdpDriver === driver) this.#endProducer(reason);
        },
        onPicture,
        now: this.#now,
      });
      this.#unsubControl?.();
      const controlUnsub =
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
        this.#failed(cdpEndedEarlyReason);
        return;
      }
      cdpInstalled = true;
      this.#cdpDriver = driver;
      this.#state = "live";
      this.#syncPicture(true);
    } catch (error) {
      if (this.#closed) return;
      this.#scheduleRetry(error instanceof Error ? error.message : String(error));
    }
  }

  /**
   * Sends changed geometry at once, and then at most once per frame: each update costs viewers
   * an epoch and a keyframe. The timer reconciles again, so it reads the geometry as it is by
   * then and sends nothing if that came back to what the producer holds.
   */
  #updateConfig(producer: PageMediaSession, config: PageMediaConfig): void {
    if (this.#configTimer !== null || sameMediaConfig(this.#lastConfig, config)) return;
    this.#configSeq += 1;
    this.#lastConfig = config;
    this.#configTimer = setTimeout(() => {
      this.#configTimer = null;
      this.reconcile();
    }, configCoalesceMs);
    this.#configTimer.unref?.();
    producer.updateConfig(this.#configSeq, config);
  }

  async #stopActiveDriver(): Promise<void> {
    if (this.#configTimer !== null) clearTimeout(this.#configTimer);
    this.#configTimer = null;
    const native = this.#nativeSession;
    const cdp = this.#cdpDriver;
    this.#nativeSession = null;
    this.#cdpDriver = null;
    this.#syncPicture();
    if (native) await native.close().catch(() => undefined);
    if (cdp) {
      this.#unsubControl?.();
      this.#unsubControl = null;
      await cdp.close().catch(() => undefined);
    }
  }

  #endProducer(reason: string): void {
    void this.#stopActiveDriver();
    this.#failed(reason);
  }

  #failed(reason: string): void {
    if (reason === "uplink-closed" || reason === "unknown-stream") void this.close();
    else this.#scheduleRetry(reason);
  }

  /**
   * Escalates while the active producer owes a picture, and stops once it does not. It holds
   * while a dialog is open on the page, and starts from the beginning once the dialog closes: a
   * page under a dialog is not a page that has no picture.
   */
  #syncPicture(alreadyNudged = false): void {
    const owed =
      this.#pictureOwed && (this.#nativeSession ?? this.#cdpDriver) !== null && !this.#dialogOpen();
    if (owed === (this.#owed !== null)) return;
    if (this.#ladderTimer !== null) clearTimeout(this.#ladderTimer);
    this.#ladderTimer = null;
    this.#owed?.abort();
    this.#owed = owed ? new AbortController() : null;
    if (this.#owed) this.#escalate(this.#owed, 0, alreadyNudged);
  }

  #escalate(owed: AbortController, step: number, alreadyNudged = false): void {
    const producer = this.#nativeSession ?? this.#cdpDriver;
    if (this.#owed !== owed || !producer) return;
    if (this.#dialogOpen()) {
      this.#syncPicture();
      return;
    }
    const [at, action] = pictureLadder[step]!;
    if (action === "give-up") {
      this.#endProducer("no-picture");
      return;
    }
    // Input maps onto a picture through the page's capture geometry: a page without one yet is
    // asked again to settle it, never given a still nobody could point at.
    if (action === "nudge" || this.#boundPage?.capture?.read() === null) {
      // Starting a CDP cast already requests the first picture. Keep every later retry.
      if (!alreadyNudged) producer.nudge();
    } else void this.#pushStill(producer, owed.signal);
    const next = pictureLadder[step + 1]![0];
    this.#ladderTimer = setTimeout(() => this.#escalate(owed, step + 1), next - at);
    this.#ladderTimer.unref?.();
  }

  async #pushStill(producer: PageMediaSession, owed: AbortSignal): Promise<void> {
    const configSeq = this.#configSeq;
    const jpeg = await this.#captureStill(owed, 80, this.#cdpDriver?.stillBounds);
    if (
      jpeg &&
      !owed.aborted &&
      this.#configSeq === configSeq &&
      (this.#nativeSession ?? this.#cdpDriver) === producer
    )
      producer.pushStill(jpeg);
  }

  async #captureStill(
    signal: AbortSignal,
    quality: number,
    bounds?: StillBounds,
  ): Promise<Buffer | null> {
    const binding = this.#readBinding();
    const layout = this.#readViewport();
    if (this.#stillInFlight || this.#dialogOpen() || !binding || !layout) return null;
    // The producer stamps a still with the config it holds, so the still must show the page at
    // exactly that config: taken while it is current, and pushed only if nothing moved meanwhile.
    const configSeq = this.#configSeq;
    if (!this.#showsProducerConfig(binding)) return null;
    this.#stillInFlight = true;
    try {
      const pageScale = this.#readPageScale(binding);
      const width = Math.max(1, Math.round(layout.width / pageScale));
      const height = Math.max(1, Math.round(layout.height / pageScale));
      const { data } = await binding.page.captureViewport(
        {
          format: "jpeg",
          quality,
          layout,
          pageScale,
          ...(bounds ? { maxImageBytes: bounds.maxBytes } : {}),
          ...(bounds && (bounds.width !== width || bounds.height !== height)
            ? {
                clip: {
                  x: 0,
                  y: 0,
                  width,
                  height,
                  scale: Math.min(bounds.width / width, bounds.height / height),
                },
              }
            : {}),
        },
        signal,
      );
      const now = this.#readBinding();
      if (
        !signal.aborted &&
        !this.#dialogOpen() &&
        this.#configSeq === configSeq &&
        now?.page === binding.page &&
        this.#showsProducerConfig(now)
      )
        return Buffer.from(data, "base64");
    } catch {
      // The next step takes another.
    } finally {
      this.#stillInFlight = false;
    }
    return null;
  }

  /** The page is laid out and captured as the config the producer last took says. */
  #showsProducerConfig(binding: SurfaceBinding): boolean {
    if (binding.page.capture && binding.page.capture.read() === null) return false;
    return sameMediaConfig(this.#lastConfig, readPageMediaConfig(binding, this.#readViewport()));
  }

  #emitDiagnostic(diagnostic: TabStreamDiagnostic): void {
    if (!this.#onDiagnostic) return;
    try {
      this.#onDiagnostic(diagnostic);
    } catch {
      // Diagnostic observers must never break stream reconciliation.
    }
  }

  #scheduleRetry(reason: string): void {
    if (this.#closed || this.#retryTimer !== null) return;
    this.#state = "failed";
    const delay = Math.min(this.#retryMaxMs, this.#retryBaseMs * 2 ** Math.min(this.#attempts, 5));
    const attempt = this.#attempts + 1;
    this.#attempts = attempt;
    const reasonChanged = this.#lastFailureReason !== reason;
    this.#lastFailureReason = reason;
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = null;
      if (!this.#closed) this.reconcile();
    }, delay);
    this.#retryTimer.unref?.();
    if (attempt === 1 || (attempt & (attempt - 1)) === 0 || reasonChanged) {
      this.#emitDiagnostic({
        event: "browser.stream.retry-scheduled",
        stream: this.stream,
        surfaceId: this.surfaceId,
        attempt,
        delayMs: delay,
        reason,
      });
    }
  }
}

interface JpegPicture {
  readonly payload: Uint8Array;
  readonly width: number;
  readonly height: number;
}

/**
 * Chromium encodes each cast frame on its thread pool, so a frame can arrive after one painted
 * later than it. Those reorders are milliseconds apart. The frame's `timestamp` is wall-clock
 * seconds, so a frame stamped a whole second before the newest means that clock moved back,
 * and the frame is taken as current.
 */
const castReorderWindowSeconds = 1;

function sameRaster(a: PageMediaConfig, b: PageMediaConfig): boolean {
  return (
    Math.round((a.crop?.width ?? a.viewportWidth) * a.deviceScaleFactor) ===
      Math.round((b.crop?.width ?? b.viewportWidth) * b.deviceScaleFactor) &&
    Math.round((a.crop?.height ?? a.viewportHeight) * a.deviceScaleFactor) ===
      Math.round((b.crop?.height ?? b.viewportHeight) * b.deviceScaleFactor)
  );
}

interface ScreencastSettings {
  readonly quality: number;
  readonly maxWidth: number;
  readonly maxHeight: number;
}

/**
 * Thin Linux Playwright CDP JPEG producer emitting 40-byte `media-wire` records.
 * Uses Host `ACK`s (with a 1 s fallback timeout) to gate `Page.screencastFrameAck`
 * so a lost ACK or transient pipe drop can never stall the screencast. Keeps the
 * last JPEG it sent, so a keyframe request is answered at once on a static page.
 */
class CdpJpegMediaDriver implements PageMediaSession {
  readonly #stream: number;
  readonly #sessionGen: number;
  readonly #cdp: CdpSession;
  readonly #sink: TabStreamSink;
  readonly #captureStill: CaptureStill;
  readonly #onHostRate: (budget: TabStreamBudget) => void;
  readonly #onPageScale: ((scale: number) => void) | undefined;
  readonly #onEnded: (reason: string) => void;
  readonly #onPicture: (owed: boolean, alreadyNudged?: boolean) => void;
  readonly #now: () => number;
  readonly #credit = new MediaCredit();

  #localEpoch = 1;
  #hostConfigSeq = 0;
  #config: PageMediaConfig;
  #budget: TabStreamBudget;
  #sequence = 0;
  #closed = false;
  #configSentEpoch = 0;
  #castSettings: ScreencastSettings | null = null;
  #lastCaptureWidth = 0;
  #lastCaptureHeight = 0;
  #pendingAckSessionIds: number[] = [];
  #ackTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
  #settleTimer: ReturnType<typeof setTimeout> | null = null;
  #settleWanted: JpegPicture | null = null;
  #settleCapture: AbortController | null = null;
  #settledAtMs = -Infinity;
  #releaseRender: (() => void) | null = null;
  /** The last picture sent; it shows the page as it is now unless one is `#owed`. */
  #last: JpegPicture | null = null;
  /** When Chromium painted the newest cast frame sent, in its metadata's seconds. */
  #newestPaint: number | null = null;
  #owed = true;
  readonly #onFrame: (params: unknown) => void;

  constructor(options: {
    readonly stream: number;
    readonly sessionGen: number;
    readonly config: PageMediaConfig;
    readonly budget: TabStreamBudget;
    readonly cdp: CdpSession;
    readonly sink: TabStreamSink;
    readonly captureStill: CaptureStill;
    readonly onHostRate: (budget: TabStreamBudget) => void;
    readonly onPageScale?: (scale: number) => void;
    readonly onEnded: (reason: string) => void;
    readonly onPicture: (owed: boolean, alreadyNudged?: boolean) => void;
    readonly now: () => number;
  }) {
    this.#stream = options.stream;
    this.#sessionGen = Math.max(1, options.sessionGen) & 0xffff;
    this.#config = options.config;
    this.#budget = options.budget;
    this.#cdp = options.cdp;
    this.#sink = options.sink;
    this.#captureStill = options.captureStill;
    this.#onHostRate = options.onHostRate;
    this.#onPageScale = options.onPageScale;
    this.#onEnded = options.onEnded;
    this.#onPicture = options.onPicture;
    this.#now = options.now;
    this.#onFrame = (params) => this.#handleScreencastFrame(params);
  }

  get #wireEpoch(): number {
    return (((this.#sessionGen & 0xffff) << 16) | (this.#localEpoch & 0xffff)) >>> 0;
  }

  /** The fallback picture must fit the same decoder budget as a cast frame. */
  get stillBounds(): StillBounds {
    const { maxWidth, maxHeight } = this.#castSettings ?? this.#desiredScreencastSettings();
    return { width: maxWidth, height: maxHeight, maxBytes: MEDIA_MAX_FRAME_PAYLOAD_BYTES };
  }

  #desiredScreencastSettings(): ScreencastSettings {
    const bitrate = this.#budget.maxBitrateBps;
    const currentQuality = this.#castSettings?.quality;
    const tier = cdpQualityTiers.find(({ bitrateBps, quality }) => {
      if (currentQuality === undefined) return bitrate >= bitrateBps;
      // A cast keeps its tier until the bitrate crosses the other side of the band.
      return bitrate >= bitrateBps * (currentQuality >= quality ? 0.85 : 1.15);
    });
    // On the two lowest bandwidth tiers save the extra mobile pixels. Reuse
    // the quality hysteresis so a fluctuating link cannot keep restarting the cast.
    const scale = (tier?.quality ?? 0) >= cdpDenseQuality ? this.#config.deviceScaleFactor : 1;
    return {
      quality: tier?.quality ?? 55,
      maxWidth: Math.max(
        1,
        Math.min(
          this.#budget.maxLongSide,
          Math.round((this.#config.crop?.width ?? this.#config.viewportWidth) * scale),
        ),
      ),
      maxHeight: Math.max(
        1,
        Math.min(
          this.#budget.maxLongSide,
          Math.round((this.#config.crop?.height ?? this.#config.viewportHeight) * scale),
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

  async #startScreencast(settings = this.#desiredScreencastSettings()): Promise<void> {
    this.#castSettings = settings;
    await this.#cdp.send("Page.startScreencast", {
      format: "jpeg",
      ...settings,
    });
  }

  #restartScreencastIfChanged(): boolean {
    if (this.#closed) return false;
    const next = this.#desiredScreencastSettings();
    const current = this.#castSettings;
    if (
      next.quality === current?.quality &&
      next.maxWidth === current.maxWidth &&
      next.maxHeight === current.maxHeight
    )
      return false;
    this.#clearSettle();
    this.#flushPendingCdpAck();
    this.#startScreencast(next).catch(() => {
      if (!this.#closed) this.#onEnded("cdp-restart-failed");
    });
    return true;
  }

  updateConfig(configSeq: number, config: PageMediaConfig): void {
    if (this.#closed || configSeq <= this.#hostConfigSeq) return;
    this.#clearSettle();
    this.#hostConfigSeq = configSeq;
    // A new geometry revision (a navigation, a scale change) outdates the kept picture even at the
    // same size: re-sending it would show the previous document as the current one.
    const outdated =
      !sameRaster(this.#config, config) ||
      this.#config.geometryRevision !== config.geometryRevision;
    this.#config = config;
    if (this.#localEpoch < 0xffff) {
      this.#localEpoch += 1;
      this.#sequence = 0;
    }
    const restarted = this.#restartScreencastIfChanged();
    this.#flushPendingCdpAck();
    if (outdated) this.#owe(restarted);
    this.#keyframe();
  }

  updateBudget(budget: TabStreamBudget): void {
    this.#budget = budget;
    if (budget.maxBitrateBps < cdpMinSettleBitrateBps) this.#clearSettle();
    this.#restartScreencastIfChanged();
    if (this.#pendingAckSessionIds.length > 0 && this.#canPipeline(this.#now())) {
      this.#releaseOnePendingCdpAck();
    }
  }

  /** CDP has no paint request; starting the cast again makes Chromium send the surface it has. */
  nudge(): void {
    if (!this.#closed) this.#startScreencast().catch(() => undefined);
  }

  pushStill(jpeg: Uint8Array): void {
    if (this.#closed) return;
    this.#clearSettle();
    this.#send(this.#keep(Buffer.from(jpeg.buffer, jpeg.byteOffset, jpeg.byteLength)));
  }

  onHostControl(raw: Uint8Array): void {
    if (this.#closed) return;
    try {
      const rec = decodeMediaRecord(raw);
      if (rec.type === MediaRecordType.ACK) {
        const now = this.#now();
        this.#credit.ack(rec.epoch, rec.sequence, now);
        while (this.#pendingAckSessionIds.length > 0 && this.#canPipeline(now)) {
          this.#releaseOnePendingCdpAck();
        }
        this.#maybeArmDeferredSettle();
      } else if (rec.type === MediaRecordType.KEYREQ) {
        if (rec.epoch === 0) {
          this.#credit.reset();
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
        this.#keyframe();
      } else if (rec.type === MediaRecordType.RATE) {
        this.updateBudget({
          maxLongSide: rec.maxLongSide || this.#budget.maxLongSide,
          maxBitrateBps: rec.maxBitrateBps || this.#budget.maxBitrateBps,
          maxFps: rec.maxFps || this.#budget.maxFps,
        });
        this.#onHostRate(this.#budget);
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
    this.#clearSettle();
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

  #canPipeline(now: number): boolean {
    // At warm cadence, leave the cast backpressured until its one-second
    // acknowledgement timer or a live budget/key request releases it.
    if (this.#budget.maxFps === 1 || !this.#credit.canEncode(now)) return false;
    // Cap unacknowledged JPEG bytes to ~500 ms of the link bitrate (128 KiB..1 MiB)
    // so WAN uplinks pipeline frames across RTT without queueing multi-second bursts.
    const byteBudget = Math.min(
      defaultMediaCreditLimits.maxInFlightBytes,
      Math.max(128 * 1_024, Math.floor((this.#budget.maxBitrateBps / 8) * 0.5)),
    );
    return this.#credit.inFlightBytes < byteBudget;
  }

  #sendCdpAck(sessionId: number): void {
    void this.#cdp.send("Page.screencastFrameAck", { sessionId }).catch(() => {
      if (!this.#closed) this.#onEnded("cdp-ack-failed");
    });
  }

  #maybeArmDeferredSettle(): void {
    if (
      this.#settleWanted &&
      this.#pendingAckSessionIds.length === 0 &&
      this.#credit.inFlightFrames === 0
    ) {
      this.#armSettle(this.#settleWanted, 0);
      this.#settleWanted = null;
    }
  }

  #releaseOnePendingCdpAck(): void {
    const sid = this.#pendingAckSessionIds.shift();
    if (sid === undefined) return;
    if (this.#pendingAckSessionIds.length === 0) this.#clearAckTimer();
    this.#sendCdpAck(sid);
    this.#maybeArmDeferredSettle();
  }

  #flushPendingCdpAck(): void {
    this.#clearAckTimer();
    if (this.#pendingAckSessionIds.length === 0) return;
    const ids = this.#pendingAckSessionIds.splice(0);
    for (const sid of ids) this.#sendCdpAck(sid);
    this.#maybeArmDeferredSettle();
  }

  /** Sends the kept picture again as a keyframe, or reports one owed when it has none current. */
  #keyframe(): void {
    if (this.#owed || !this.#last) this.#owe();
    else this.#send(this.#last);
  }

  #owe(alreadyNudged = false): void {
    if (this.#owed) return;
    this.#owed = true;
    this.#onPicture(true, alreadyNudged);
  }

  #handleScreencastFrame(rawParams: unknown): void {
    if (this.#closed || typeof rawParams !== "object" || rawParams === null) return;
    const p = rawParams as {
      data?: unknown;
      sessionId?: unknown;
      metadata?: {
        deviceWidth?: unknown;
        deviceHeight?: unknown;
        pageScaleFactor?: unknown;
        timestamp?: unknown;
      };
    };
    if (typeof p.data !== "string" || typeof p.sessionId !== "number") return;
    const skip = (sessionId: number) =>
      void this.#cdp.send("Page.screencastFrameAck", { sessionId }).catch(() => undefined);
    const paintedAt =
      typeof p.metadata?.timestamp === "number" && Number.isFinite(p.metadata.timestamp)
        ? p.metadata.timestamp
        : null;
    if (paintedAt !== null && this.#newestPaint !== null) {
      const behind = this.#newestPaint - paintedAt;
      // An older paint delivered late: sending it would picture a page that has since painted as
      // it was, until it paints again, and a still page never does. Its acknowledgement still
      // frees the cast.
      if (behind > 0 && behind < castReorderWindowSeconds) return skip(p.sessionId);
    }
    if (
      typeof p.metadata?.pageScaleFactor === "number" &&
      Number.isFinite(p.metadata.pageScaleFactor) &&
      p.metadata.pageScaleFactor > 0
    ) {
      this.#onPageScale?.(p.metadata.pageScaleFactor);
    }
    const buffer = Buffer.from(p.data, "base64");
    if (buffer.byteLength === 0) return skip(p.sessionId);
    if (paintedAt !== null) this.#newestPaint = paintedAt;

    const picture = this.#keep(buffer, p.metadata);
    this.#send(picture);
    const now = this.#now();
    if (this.#pendingAckSessionIds.length === 0 && this.#canPipeline(now)) {
      this.#sendCdpAck(p.sessionId);
    } else {
      // Hold every unacked CDP session ID while credit is exhausted so Chromium's
      // multi-frame in-flight screencast window cannot bypass backpressure.
      this.#pendingAckSessionIds.push(p.sessionId);
      this.#clearAckTimer();
      this.#ackTimeoutTimer = setTimeout(() => {
        this.#ackTimeoutTimer = null;
        if (!this.#closed) this.#flushPendingCdpAck();
      }, cdpAckTimeoutMs);
      this.#ackTimeoutTimer.unref?.();
    }
    this.#clearSettle();
    if (
      (this.#castSettings?.quality ?? cdpSharpQuality) < cdpSharpQuality &&
      this.#budget.maxBitrateBps >= cdpMinSettleBitrateBps
    )
      this.#armSettle(picture, cdpSettleMs);
  }

  #armSettle(picture: JpegPicture, delayMs: number): void {
    this.#settleTimer = setTimeout(() => {
      this.#settleTimer = null;
      void this.#refineStill(picture);
    }, delayMs);
    this.#settleTimer.unref?.();
  }

  #clearSettle(): void {
    if (this.#settleTimer !== null) clearTimeout(this.#settleTimer);
    this.#settleTimer = null;
    this.#settleWanted = null;
    this.#settleCapture?.abort();
    this.#settleCapture = null;
  }

  async #refineStill(picture: JpegPicture): Promise<void> {
    const now = performance.now();
    if (this.#pendingAckSessionIds.length > 0 || this.#credit.inFlightFrames > 0) {
      this.#settleWanted = picture;
      return;
    }
    const remainingMs = this.#settledAtMs + cdpSettleIntervalMs - now;
    if (remainingMs > 0) {
      this.#armSettle(picture, Math.ceil(remainingMs));
      return;
    }
    const capture = new AbortController();
    this.#settleCapture = capture;
    const maxBytes = Math.min(
      MEDIA_MAX_FRAME_PAYLOAD_BYTES,
      Math.floor(this.#budget.maxBitrateBps / 8),
    );
    const jpeg = await this.#captureStill(capture.signal, {
      width: picture.width,
      height: picture.height,
      maxBytes,
    });
    if (capture.signal.aborted) return;
    this.#settleCapture = null;
    if (!jpeg || jpeg.byteLength > Math.min(maxBytes, Math.floor(this.#budget.maxBitrateBps / 8)))
      return;
    const raster = readImageDimensions(jpeg, "jpeg");
    if (raster?.width === picture.width && raster.height === picture.height) {
      this.#settledAtMs = performance.now();
      this.pushStill(jpeg);
    }
  }

  /**
   * Keeps a JPEG as the last picture, sized by its own SOF raster (after `maxWidth`/`maxHeight`
   * downscaling) so native decoders never reject a downscaled frame for size mismatch.
   */
  #keep(
    jpeg: Buffer,
    reported?: { readonly deviceWidth?: unknown; readonly deviceHeight?: unknown },
  ): JpegPicture {
    const encoded = readImageDimensions(jpeg, "jpeg");
    const side = (actual: number | undefined, device: unknown, viewport: number) =>
      Math.min(
        MEDIA_MAX_DIMENSION,
        Math.max(
          1,
          Math.round(actual ?? (typeof device === "number" && device > 0 ? device : viewport)),
        ),
      );
    this.#last = {
      payload: new Uint8Array(jpeg.buffer, jpeg.byteOffset, jpeg.byteLength),
      width: side(encoded?.width, reported?.deviceWidth, this.#config.viewportWidth),
      height: side(encoded?.height, reported?.deviceHeight, this.#config.viewportHeight),
    };
    return this.#last;
  }

  /** Sends a picture as a keyframe, preceded by CONFIG when its epoch has none yet. */
  #send({ payload, width, height }: JpegPicture): number {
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

    const sequence = ++this.#sequence;
    const record = encodeFrameRecord(
      {
        flags: MediaFrameFlags.KEY,
        codec: MediaCodec.JPEG,
        stream: this.#stream,
        epoch,
        sequence,
        keySequence: sequence,
        ptsMicros: Math.round(performance.now() * 1_000),
        width,
        height,
      },
      payload,
    );
    this.#credit.sent(epoch, sequence, MEDIA_FRAME_HEADER_BYTES + payload.byteLength, this.#now());
    this.#sink.sendRecord(record);
    if (this.#owed) {
      this.#owed = false;
      this.#onPicture(false);
    }
    return sequence;
  }
}
