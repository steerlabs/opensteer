import {
  BrowserWindow,
  MessageChannelMain,
  session as electronSession,
  type IpcMainEvent,
  type MessagePortMain,
  type Session,
  type WebContents,
  type WebFrameMain,
} from "electron";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { PageMediaSession, PageMediaStartRequest } from "@opensteer/browser-runtime-core";
import { internalEncoderScheme } from "../../app/app-protocol.js";
import { auxiliaryWindowOptions } from "../../app/auxiliary-window.js";

export const encoderPartition = "opensteer-media-encoder";
const encoderPageUrl = `${internalEncoderScheme}://media-encoder/index.html`;
const encoderPageScriptUrl = `${internalEncoderScheme}://media-encoder/page.js`;
const encoderWorkerScriptUrl = `${internalEncoderScheme}://media-encoder/worker.js`;
const messageChannel = "opensteer-media-encoder:message";
const eventChannel = "opensteer-media-encoder:event";

const encoderHtml = `<!doctype html>
<html>
<head><meta charset="utf-8"></head>
<body><script src="${encoderPageScriptUrl}"></script></body>
</html>`;

const initialRespawnDelayMs = 250;
const maxRespawnDelayMs = 30_000;
const defaultStillPumpIntervalMs = 250;
const stillPumpJpegQuality = 80;
const swapRetryDelaysMs = [150, 500, 1_500, 3_000] as const;
let nextCaptureId = 0;

export interface MediaPortAttachSink {
  attachMediaStreamPort(stream: number, port: MessagePortMain): boolean;
}

export interface TabCaptureLockState {
  isLocked(): boolean;
  subscribe(listener: (locked: boolean) => void): () => void;
}

export type TabCaptureDiagnostic =
  | {
      readonly event: "media.capture.boot-failed";
      readonly reason: string;
      readonly respawns: number;
    }
  | {
      readonly event: "media.capture.renderer-lost";
      readonly reason: string;
      readonly respawns: number;
    }
  | {
      readonly event: "media.capture.start-failed";
      readonly owner: string;
      readonly stream: number;
      readonly reason: string;
    }
  | {
      readonly event: "media.capture.capture-ended";
      readonly owner: string;
      readonly stream: number;
      readonly reason: string;
    }
  | {
      readonly event: "media.capture.constraints-failed";
      readonly owner: string;
      readonly stream: number;
      readonly reason: string;
    }
  | {
      readonly event: "media.capture.encoder-recovered";
      readonly owner: string;
      readonly stream: number;
      readonly reason: string;
      readonly stalledMs: number;
      readonly softwarePinned: boolean;
      readonly recoveriesInWindow: number;
      readonly width: number;
      readonly height: number;
    }
  | {
      /** Encoder recreations or keyframe requests came in a burst; the totals are the session's. */
      readonly event: "media.capture.stream-churn";
      readonly owner: string;
      readonly stream: number;
      readonly recreationsInWindow: number;
      readonly keyRequestsInWindow: number;
      readonly initialEncoders: number;
      readonly dimensionChanges: number;
      readonly recoveries: number;
      readonly keyRequests: number;
      readonly idrs: number;
      readonly blankIdrs: number;
      readonly width: number;
      readonly height: number;
    }
  | {
      readonly event: "media.capture.still-mode-entered";
      readonly owner: string;
      readonly stream: number;
      readonly reason: string;
    }
  | {
      readonly event: "media.capture.track-restored";
      readonly owner: string;
      readonly stream: number;
    };

export interface TabCaptureHealth {
  readonly state: "idle" | "booting" | "ready" | "degraded" | "closed";
  readonly lastLoss?: string;
  readonly respawns: number;
}

export interface TabCaptureLease {
  startCapture(
    webContents: WebContents,
    releaseRender: () => void,
    request: PageMediaStartRequest,
  ): Promise<PageMediaSession>;
  release(): void;
}

export interface TabCaptureLeaseOptions {
  readonly owner: string;
  readonly portSink: MediaPortAttachSink;
  readonly onDiagnostic?: (diagnostic: TabCaptureDiagnostic) => void;
}

export interface TabCaptureServiceOptions {
  readonly distDir: string;
  readonly preloadPath: string;
  readonly lockState?: TabCaptureLockState;
  readonly onDiagnostic?: (diagnostic: TabCaptureDiagnostic) => void;
  readonly idleDestroyMs?: number;
  readonly readyTimeoutMs?: number;
  readonly acquireTimeoutMs?: number;
  readonly unresponsiveGraceMs?: number;
  readonly respawnStableMs?: number;
  readonly stillPumpIntervalMs?: number;
}

interface LeaseState {
  readonly options: TabCaptureLeaseOptions;
  readonly captures: Map<number, number>;
}

interface Capture {
  readonly id: number;
  readonly lease: LeaseState;
  readonly webContents: WebContents;
  readonly releaseRender: () => void;
  readonly request: PageMediaStartRequest;
  readonly result: PromiseWithResolvers<PageMediaSession>;
  renderer: EncoderRenderer | null;
  workerPort: MessagePortMain | null;
  started: boolean;
  closed: boolean;
  sourceMode: "track" | "still";
  stillTimer: NodeJS.Timeout | null;
  stillInFlight: boolean;
  stillConfigSeq: number;
  lastStillHash: string | null;
  stillForceNext: boolean;
  stillBackoffStep: number;
  swapTimer: NodeJS.Timeout | null;
  swapQueued: boolean;
  swapAttempts: number;
}

interface ActiveAcquire {
  readonly kind: "start" | "swap";
  readonly capture: Capture;
  readonly frame: WebFrameMain;
  readonly complete: () => void;
  granted: boolean;
}

interface EncoderRenderer {
  readonly window: BrowserWindow;
  readonly ready: PromiseWithResolvers<void>;
  readonly live: Map<number, Capture>;
  readonly dispose: () => void;
  readySettled: boolean;
  acquireTail: Promise<void>;
  activeAcquire: ActiveAcquire | null;
  unresponsiveTimer: NodeJS.Timeout | null;
  stableTimer: NodeJS.Timeout | null;
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// Consumer callbacks must not interrupt teardown or prevent another lease from being notified.
function notify(callback: (() => void) | undefined): void {
  try {
    callback?.();
  } catch (error) {
    console.error("Media capture callback failed", error);
  }
}

export class TabCaptureService {
  readonly #options: TabCaptureServiceOptions;
  readonly #leases = new Set<LeaseState>();
  readonly #captures = new Map<number, Capture>();
  #unsubscribeLock: (() => void) | null = null;
  #session: Session | null = null;
  #renderer: EncoderRenderer | null = null;
  #scripts: { page: Buffer; worker: Buffer } | null = null;
  #idleTimer: NodeJS.Timeout | null = null;
  #respawn: { timer: NodeJS.Timeout; ready: PromiseWithResolvers<void> } | null = null;
  #respawnDelayMs = initialRespawnDelayMs;
  #respawns = 0;
  #lastLoss: string | undefined;
  #state: TabCaptureHealth["state"] = "idle";

  constructor(options: TabCaptureServiceOptions) {
    this.#options = options;
    if (options.lockState) {
      this.#unsubscribeLock = options.lockState.subscribe((locked) => this.#onLockChanged(locked));
    }
  }

  start(): Promise<void> {
    if (this.#state === "closed") {
      return Promise.reject(new Error("Tab capture service is closed."));
    }
    if (this.#renderer) return this.#renderer.ready.promise;
    if (this.#respawn) return this.#respawn.ready.promise;
    try {
      return this.#bootRenderer().ready.promise;
    } catch (error) {
      const reason = reasonOf(error);
      this.#recordLoss(reason);
      this.#diagnostic({ event: "media.capture.boot-failed", reason, respawns: this.#respawns });
      return Promise.reject(error);
    }
  }

  lease(options: TabCaptureLeaseOptions): TabCaptureLease {
    if (this.#state === "closed") throw new Error("Tab capture service is closed.");
    const lease: LeaseState = { options, captures: new Map() };
    this.#leases.add(lease);
    return {
      startCapture: (webContents, releaseRender, request) =>
        this.#startCapture(lease, webContents, releaseRender, request),
      release: () => this.#releaseLease(lease),
    };
  }

  health(): TabCaptureHealth {
    return {
      state: this.#state,
      ...(this.#lastLoss !== undefined ? { lastLoss: this.#lastLoss } : {}),
      respawns: this.#respawns,
    };
  }

  async close(): Promise<void> {
    if (this.#state === "closed") return;
    this.#state = "closed";
    this.#unsubscribeLock?.();
    this.#unsubscribeLock = null;
    this.#clearIdleTimer();
    this.#cancelRespawn("Tab capture service is closed.");
    if (this.#renderer) this.#discardRenderer(this.#renderer, "Tab capture service is closed.");
    for (const lease of this.#leases) this.#releaseLease(lease);
    this.#clearSession();
  }

  #startCapture(
    lease: LeaseState,
    webContents: WebContents,
    releaseRender: () => void,
    request: PageMediaStartRequest,
  ): Promise<PageMediaSession> {
    if (!this.#leases.has(lease)) {
      notify(releaseRender);
      return Promise.reject(new Error("Tab capture lease is released."));
    }
    const capture: Capture = {
      id: ++nextCaptureId,
      lease,
      webContents,
      releaseRender,
      request,
      result: Promise.withResolvers<PageMediaSession>(),
      renderer: null,
      workerPort: null,
      started: false,
      closed: false,
      sourceMode: "track",
      stillTimer: null,
      stillInFlight: false,
      stillConfigSeq: 0,
      lastStillHash: null,
      stillForceNext: false,
      stillBackoffStep: 0,
      swapTimer: null,
      swapQueued: false,
      swapAttempts: 0,
    };
    const previousId = lease.captures.get(request.stream);
    const previous = previousId === undefined ? undefined : this.#captures.get(previousId);
    lease.captures.set(request.stream, capture.id);
    this.#captures.set(capture.id, capture);
    this.#clearIdleTimer();
    if (previous) this.#endCapture(previous, "Capture was replaced.");
    if (capture.closed) return capture.result.promise;

    const run = async () => {
      if (webContents.isDestroyed()) throw new Error("Target page is closed.");
      await this.start();
      if (capture.closed) return;
      const renderer = this.#renderer;
      if (!renderer || this.#state !== "ready") {
        throw new Error(this.#lastLoss ?? "Media encoder window closed during startup.");
      }
      capture.renderer = renderer;
      renderer.live.set(capture.id, capture);
      renderer.acquireTail = renderer.acquireTail
        .then(() => this.#acquire(renderer, capture))
        .catch((error: unknown) => this.#endCapture(capture, reasonOf(error), true));
    };
    void run().catch((error: unknown) => this.#endCapture(capture, reasonOf(error), true));
    return capture.result.promise;
  }

  async #acquire(renderer: EncoderRenderer, capture: Capture): Promise<void> {
    if (capture.closed || this.#renderer !== renderer) return;
    const { request, webContents } = capture;
    const frame = webContents.isDestroyed() ? null : webContents.mainFrame;
    if (!frame || frame.isDestroyed()) throw new Error("Main frame unavailable for capture.");

    const { port1: workerPort, port2: runnerPort } = new MessageChannelMain();
    capture.workerPort = workerPort;
    let attached = false;
    try {
      attached = capture.lease.options.portSink.attachMediaStreamPort(request.stream, runnerPort);
    } finally {
      if (!attached) runnerPort.close();
    }
    if (!attached) throw new Error("Runner media uplink is not available.");
    if (capture.closed || this.#renderer !== renderer) return;

    const locked = this.#isLocked();
    const mediaSourceId = locked ? undefined : this.#mediaSourceIdFor(webContents, renderer);

    const settled = Promise.withResolvers<void>();
    const timeout = setTimeout(
      () => this.#handleLoss(renderer, "acquire-timeout"),
      this.#options.acquireTimeoutMs ?? 10_000,
    );
    timeout.unref();
    const acquire: ActiveAcquire = {
      kind: "start",
      capture,
      frame,
      granted: false,
      complete: () => {
        clearTimeout(timeout);
        renderer.activeAcquire = null;
        settled.resolve();
      },
    };
    renderer.activeAcquire = acquire;
    try {
      renderer.window.webContents.postMessage(
        messageChannel,
        {
          type: "start",
          captureId: capture.id,
          stream: request.stream,
          epoch: request.epoch,
          maxLongSide: request.maxLongSide,
          maxBitrateBps: request.maxBitrateBps,
          maxFps: request.maxFps,
          config: request.config,
          ...(locked ? { trackless: true } : mediaSourceId !== undefined ? { mediaSourceId } : {}),
        },
        [workerPort],
      );
      capture.workerPort = null; // The renderer owns the port after transfer.
    } catch (error) {
      this.#handleLoss(renderer, `encoder-message-failed:${reasonOf(error)}`);
    }
    await settled.promise;
  }

  #isLocked(): boolean {
    return this.#options.lockState?.isLocked() ?? false;
  }

  #mediaSourceIdFor(webContents: WebContents, renderer: EncoderRenderer): string | undefined {
    const getMediaSourceId = (
      webContents as WebContents & {
        getMediaSourceId?: (requestWebContents: WebContents) => string;
      }
    ).getMediaSourceId;
    if (typeof getMediaSourceId !== "function") return undefined;
    try {
      const id = getMediaSourceId.call(webContents, renderer.window.webContents);
      return typeof id === "string" && id.length > 0 ? id : undefined;
    } catch {
      return undefined;
    }
  }

  #onLockChanged(locked: boolean): void {
    if (locked || this.#state === "closed") return;
    for (const capture of this.#captures.values()) {
      if (capture.closed || !capture.started || capture.sourceMode !== "still") continue;
      capture.swapAttempts = 0;
      this.#scheduleSwap(capture, 0);
    }
  }

  #enterStillMode(capture: Capture, reason: string): void {
    if (capture.closed) return;
    capture.sourceMode = "still";
    capture.lastStillHash = null;
    capture.stillForceNext = true;
    capture.stillBackoffStep = 0;
    this.#diagnostic(
      {
        event: "media.capture.still-mode-entered",
        owner: capture.lease.options.owner,
        stream: capture.request.stream,
        reason,
      },
      capture.lease,
    );
    this.#startStillPump(capture);
    if (!this.#isLocked()) {
      this.#scheduleSwap(capture);
    }
  }

  #startStillPump(capture: Capture): void {
    if (capture.closed || capture.sourceMode !== "still") return;
    this.#stopStillPump(capture);
    void this.#pumpStillOnce(capture);
  }

  #scheduleNextStill(capture: Capture): void {
    if (capture.closed || capture.sourceMode !== "still" || capture.stillTimer) return;
    const baseMs = this.#options.stillPumpIntervalMs ?? defaultStillPumpIntervalMs;
    const multiplier = Math.min(4, 1 << Math.min(2, capture.stillBackoffStep));
    capture.stillTimer = setTimeout(() => {
      capture.stillTimer = null;
      void this.#pumpStillOnce(capture);
    }, baseMs * multiplier);
    capture.stillTimer.unref();
  }

  #stopStillPump(capture: Capture): void {
    if (capture.stillTimer) {
      clearTimeout(capture.stillTimer);
      capture.stillTimer = null;
    }
  }

  async #pumpStillOnce(capture: Capture): Promise<void> {
    if (capture.closed || capture.sourceMode !== "still" || capture.stillInFlight) return;
    if (capture.webContents.isDestroyed()) return;
    const capturePage = (
      capture.webContents as WebContents & {
        capturePage?: (
          rect?: Electron.Rectangle,
          opts?: { stayHidden?: boolean; stayAwake?: boolean },
        ) => Promise<Electron.NativeImage>;
      }
    ).capturePage;
    if (typeof capturePage !== "function") return;
    capture.stillInFlight = true;
    const seq = capture.stillConfigSeq;
    const forced = capture.stillForceNext;
    let shouldRepump = false;
    try {
      const image = await capturePage.call(capture.webContents, undefined, { stayHidden: true });
      if (capture.closed || capture.sourceMode !== "still") return;
      if (capture.stillConfigSeq !== seq) {
        // A config/geometry update landed while capturePage was in flight; discard and re-pump.
        shouldRepump = true;
        return;
      }
      if (!image || image.isEmpty()) {
        if (!capture.webContents.isDestroyed()) capture.webContents.invalidate();
        capture.stillBackoffStep = Math.min(2, capture.stillBackoffStep + 1);
        return;
      }
      const bitmapFn = (image as Electron.NativeImage & { toBitmap?: () => Buffer }).toBitmap;
      let hash: string;
      let jpeg: Buffer | null = null;
      if (typeof bitmapFn === "function") {
        // Hash raw bitmap before paying JPEG compression CPU on static locked pages.
        hash = createHash("sha1").update(bitmapFn.call(image)).digest("base64");
      } else {
        jpeg = image.toJPEG(stillPumpJpegQuality);
        if (jpeg.byteLength === 0) return;
        hash = createHash("sha1").update(jpeg).digest("base64");
      }
      if (!forced && capture.lastStillHash === hash) {
        capture.stillBackoffStep = Math.min(2, capture.stillBackoffStep + 1);
        return;
      }
      jpeg ??= image.toJPEG(stillPumpJpegQuality);
      if (capture.closed || capture.sourceMode !== "still" || jpeg.byteLength === 0) return;
      const forceKey = capture.lastStillHash === null || forced;
      capture.lastStillHash = hash;
      capture.stillForceNext = false;
      capture.stillBackoffStep = 0;
      this.#send(capture, { type: "still", jpeg: new Uint8Array(jpeg), forceKey });
    } catch {
      capture.stillBackoffStep = Math.min(2, capture.stillBackoffStep + 1);
    } finally {
      capture.stillInFlight = false;
      if (!capture.closed && capture.sourceMode === "still") {
        if (shouldRepump) void this.#pumpStillOnce(capture);
        else this.#scheduleNextStill(capture);
      }
    }
  }

  #clearSwapTimer(capture: Capture): void {
    if (capture.swapTimer) {
      clearTimeout(capture.swapTimer);
      capture.swapTimer = null;
    }
  }

  #scheduleSwap(capture: Capture, explicitDelayMs?: number): void {
    if (
      capture.closed ||
      !capture.started ||
      capture.sourceMode !== "still" ||
      this.#isLocked() ||
      capture.swapQueued
    ) {
      return;
    }
    this.#clearSwapTimer(capture);
    const delayMs =
      explicitDelayMs ??
      swapRetryDelaysMs[Math.min(capture.swapAttempts, swapRetryDelaysMs.length - 1)]!;
    const enqueue = () => {
      capture.swapTimer = null;
      const renderer = capture.renderer;
      if (
        capture.closed ||
        !capture.started ||
        capture.sourceMode !== "still" ||
        this.#isLocked() ||
        !renderer ||
        this.#renderer !== renderer ||
        capture.swapQueued
      ) {
        return;
      }
      capture.swapQueued = true;
      renderer.acquireTail = renderer.acquireTail
        .then(() => this.#swapSource(renderer, capture))
        .catch(() => undefined)
        .finally(() => {
          capture.swapQueued = false;
        });
    };
    if (delayMs <= 0) {
      enqueue();
    } else {
      capture.swapTimer = setTimeout(enqueue, delayMs);
      capture.swapTimer.unref();
    }
  }

  async #swapSource(renderer: EncoderRenderer, capture: Capture): Promise<void> {
    if (
      capture.closed ||
      !capture.started ||
      capture.sourceMode !== "still" ||
      this.#renderer !== renderer ||
      this.#isLocked()
    ) {
      return;
    }
    const { webContents, request } = capture;
    const frame = webContents.isDestroyed() ? null : webContents.mainFrame;
    if (!frame || frame.isDestroyed()) return;

    const mediaSourceId = this.#mediaSourceIdFor(webContents, renderer);
    const settled = Promise.withResolvers<void>();
    const timeout = setTimeout(
      () => this.#handleLoss(renderer, "acquire-timeout"),
      this.#options.acquireTimeoutMs ?? 10_000,
    );
    timeout.unref();
    const acquire: ActiveAcquire = {
      kind: "swap",
      capture,
      frame,
      granted: false,
      complete: () => {
        clearTimeout(timeout);
        renderer.activeAcquire = null;
        settled.resolve();
      },
    };
    renderer.activeAcquire = acquire;
    try {
      renderer.window.webContents.postMessage(messageChannel, {
        type: "swap-source",
        captureId: capture.id,
        ...(mediaSourceId !== undefined ? { mediaSourceId } : {}),
        maxFps: request.maxFps,
        maxLongSide: request.maxLongSide,
      });
    } catch (error) {
      this.#handleLoss(renderer, `encoder-message-failed:${reasonOf(error)}`);
    }
    await settled.promise;
  }

  #send(capture: Capture, message: Record<string, unknown>): void {
    const renderer = capture.renderer;
    if (!renderer || this.#renderer !== renderer) return;
    try {
      renderer.window.webContents.postMessage(messageChannel, {
        ...message,
        captureId: capture.id,
      });
    } catch (error) {
      this.#handleLoss(renderer, `encoder-message-failed:${reasonOf(error)}`);
    }
  }

  #endCapture(capture: Capture, reason: string, unexpected = false): void {
    if (capture.closed) return;
    capture.closed = true;
    this.#stopStillPump(capture);
    this.#clearSwapTimer(capture);
    const { id, lease, renderer, request } = capture;
    this.#captures.delete(id);
    if (lease.captures.get(request.stream) === id) lease.captures.delete(request.stream);
    renderer?.live.delete(id);
    capture.workerPort?.close();
    capture.workerPort = null;
    if (!capture.started) capture.result.reject(new Error(reason));
    if (capture.started || renderer?.activeAcquire?.capture === capture) {
      this.#send(capture, { type: "stop" });
    }
    notify(capture.releaseRender);
    if (!this.#hasActiveCaptures()) {
      this.#scheduleIdleDestroy();
    }

    if (!unexpected) return;
    this.#diagnostic(
      {
        event: capture.started ? "media.capture.capture-ended" : "media.capture.start-failed",
        owner: lease.options.owner,
        stream: request.stream,
        reason,
      },
      lease,
    );
    if (capture.started) notify(() => request.onEnded(reason));
  }

  #releaseLease(lease: LeaseState): void {
    if (!this.#leases.delete(lease)) return;
    for (const id of lease.captures.values()) {
      const capture = this.#captures.get(id);
      if (capture) this.#endCapture(capture, "Tab capture lease is released.");
    }
    if (this.#leases.size === 0) {
      this.#cancelRespawn("Tab capture lease is released.");
    }
    if (!this.#hasActiveCaptures()) {
      this.#scheduleIdleDestroy();
    }
  }

  #bootRenderer(): EncoderRenderer {
    const encoderSession = this.#ensureSession();
    const window = new BrowserWindow({
      ...auxiliaryWindowOptions,
      width: 16,
      height: 16,
      frame: false,
      focusable: false,
      webPreferences: {
        session: encoderSession,
        preload: this.#options.preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false,
      },
    });
    const webContents = window.webContents;
    const ipc = webContents.ipc;
    const renderer: EncoderRenderer = {
      window,
      ready: Promise.withResolvers<void>(),
      readySettled: false,
      live: new Map(),
      acquireTail: Promise.resolve(),
      activeAcquire: null,
      unresponsiveTimer: null,
      stableTimer: null,
      dispose: () => {
        clearTimeout(timeout);
        if (renderer.stableTimer) clearTimeout(renderer.stableTimer);
        renderer.stableTimer = null;
        onResponsive();
        ipc.off(eventChannel, onEvent);
        webContents.off("render-process-gone", onGone);
        webContents.off("did-fail-load", onFailedLoad);
        window.off("closed", onClosed);
        window.off("unresponsive", onUnresponsive);
        window.off("responsive", onResponsive);
        if (!window.isDestroyed()) window.destroy();
      },
    };

    const onEvent = (event: IpcMainEvent, raw: unknown) => {
      if (event.sender !== webContents || this.#renderer !== renderer) return;
      if (!raw || typeof raw !== "object") return;
      const payload = raw as Record<string, unknown>;
      if (payload.type === "ready" && !renderer.readySettled) {
        clearTimeout(timeout);
        renderer.readySettled = true;
        this.#state = "ready";
        renderer.stableTimer = setTimeout(() => {
          renderer.stableTimer = null;
          if (this.#renderer === renderer && this.#state === "ready") {
            this.#respawnDelayMs = initialRespawnDelayMs;
          }
        }, this.#options.respawnStableMs ?? 10_000);
        renderer.stableTimer.unref();
        renderer.ready.resolve();
        this.#scheduleIdleDestroy();
      } else {
        this.#onCaptureEvent(renderer, payload);
      }
    };
    const onGone = () => this.#handleLoss(renderer, "encoder-renderer-crashed");
    const onClosed = () => this.#handleLoss(renderer, "encoder-window-closed");
    const onFailedLoad = (
      _event: Electron.Event,
      code: number,
      description: string,
      _url: string,
      isMainFrame: boolean,
    ) => {
      if (isMainFrame)
        this.#handleLoss(renderer, `encoder-load-failed:${code}:${description}`, true);
    };
    const onUnresponsive = () => {
      if (this.#renderer !== renderer || renderer.unresponsiveTimer) return;
      renderer.unresponsiveTimer = setTimeout(
        () => this.#handleLoss(renderer, "encoder-unresponsive"),
        this.#options.unresponsiveGraceMs ?? 5_000,
      );
      renderer.unresponsiveTimer.unref();
    };
    const onResponsive = () => {
      if (renderer.unresponsiveTimer) clearTimeout(renderer.unresponsiveTimer);
      renderer.unresponsiveTimer = null;
    };
    const timeout = setTimeout(
      () => this.#handleLoss(renderer, "encoder-ready-timeout", true),
      this.#options.readyTimeoutMs ?? 10_000,
    );
    timeout.unref();

    this.#renderer = renderer;
    this.#state = "booting";
    ipc.on(eventChannel, onEvent);
    webContents.on("render-process-gone", onGone);
    webContents.on("did-fail-load", onFailedLoad);
    window.on("closed", onClosed);
    window.on("unresponsive", onUnresponsive);
    window.on("responsive", onResponsive);

    void this.#loadRenderer(renderer).catch((error: unknown) => {
      this.#handleLoss(renderer, reasonOf(error), true);
    });
    return renderer;
  }

  async #loadRenderer(renderer: EncoderRenderer): Promise<void> {
    if (!this.#scripts) {
      const [page, worker] = await Promise.all([
        readFile(path.join(this.#options.distDir, "browser-media-encoder-page.js")),
        readFile(path.join(this.#options.distDir, "browser-media-encoder-worker.js")),
      ]);
      if (this.#renderer !== renderer) return;
      this.#scripts = { page, worker };
    }
    await renderer.window.loadURL(encoderPageUrl);
  }

  #onCaptureEvent(renderer: EncoderRenderer, payload: Record<string, unknown>): void {
    if (typeof payload.captureId !== "number") return;
    const { type } = payload;
    const acquire = renderer.activeAcquire;
    if (
      acquire?.capture.id === payload.captureId &&
      acquire.kind === "start" &&
      (type === "started" || type === "start-failed")
    ) {
      acquire.complete();
      const { capture } = acquire;
      if (capture.closed) return;
      if (type === "started" && !capture.webContents.isDestroyed()) {
        capture.started = true;
        capture.sourceMode = payload.sourceMode === "still" ? "still" : "track";
        capture.result.resolve({
          updateConfig: (epoch, config) => {
            if (!capture.closed) {
              capture.stillConfigSeq += 1;
              this.#send(capture, { type: "update-config", epoch, config });
              if (capture.sourceMode === "still") {
                capture.stillForceNext = true;
                capture.stillBackoffStep = 0;
                this.#stopStillPump(capture);
                void this.#pumpStillOnce(capture);
              }
            }
          },
          nudge: () => {
            if (!capture.closed && !capture.webContents.isDestroyed()) {
              capture.webContents.invalidate();
              if (capture.sourceMode === "still") {
                capture.stillForceNext = true;
                capture.stillBackoffStep = 0;
                this.#stopStillPump(capture);
                void this.#pumpStillOnce(capture);
              }
            }
          },
          pushStill: (jpeg) => {
            if (!capture.closed) this.#send(capture, { type: "still", jpeg });
          },
          close: async () => this.#endCapture(capture, "Capture was stopped."),
        });
        if (capture.sourceMode === "still") {
          this.#enterStillMode(
            capture,
            typeof payload.reason === "string" ? payload.reason : "screen-locked",
          );
        }
      } else {
        if (type === "started") this.#send(capture, { type: "stop" });
        const fallback = type === "started" ? "Target page is closed." : "capture-start-failed";
        this.#endCapture(
          capture,
          typeof payload.reason === "string" ? payload.reason : fallback,
          true,
        );
      }
      return;
    }

    if (
      acquire?.capture.id === payload.captureId &&
      acquire.kind === "swap" &&
      (type === "source-ready" || type === "source-swap-failed")
    ) {
      const { capture } = acquire;
      capture.swapQueued = false;
      acquire.complete();
      if (capture.closed) return;
      if (type === "source-ready") {
        capture.sourceMode = "track";
        capture.swapAttempts = 0;
        capture.lastStillHash = null;
        capture.stillForceNext = false;
        capture.stillBackoffStep = 0;
        this.#stopStillPump(capture);
        this.#clearSwapTimer(capture);
        this.#diagnostic(
          {
            event: "media.capture.track-restored",
            owner: capture.lease.options.owner,
            stream: capture.request.stream,
          },
          capture.lease,
        );
      } else if (capture.sourceMode === "still" && !this.#isLocked()) {
        const delayMs =
          swapRetryDelaysMs[Math.min(capture.swapAttempts, swapRetryDelaysMs.length - 1)]!;
        capture.swapAttempts += 1;
        this.#scheduleSwap(capture, delayMs);
      }
      return;
    }

    const capture = renderer.live.get(payload.captureId);
    if (!capture) return;
    const reason = typeof payload.reason === "string" ? payload.reason : undefined;
    if (type === "fatal" && capture.started) {
      this.#endCapture(capture, reason ?? "encoder-fatal", true);
    } else if (type === "source-lost" && capture.started) {
      this.#enterStillMode(capture, reason ?? "track-ended");
    } else if (type === "picture" && capture.started) {
      if (payload.owed !== true) {
        if (renderer.stableTimer) clearTimeout(renderer.stableTimer);
        renderer.stableTimer = null;
        this.#respawnDelayMs = initialRespawnDelayMs;
      }
      notify(() => capture.request.onPicture(payload.owed === true));
    } else if (type === "diagnostic" && payload.kind === "constraints-failed") {
      this.#diagnostic(
        {
          event: "media.capture.constraints-failed",
          owner: capture.lease.options.owner,
          stream: capture.request.stream,
          reason: reason ?? "constraints-failed",
        },
        capture.lease,
      );
    } else if (type === "diagnostic" && payload.kind === "encoder-recovered") {
      this.#diagnostic(
        {
          event: "media.capture.encoder-recovered",
          owner: capture.lease.options.owner,
          stream: capture.request.stream,
          reason: reason ?? "encoder-queue-stalled",
          stalledMs: typeof payload.stalledMs === "number" ? payload.stalledMs : 0,
          softwarePinned: payload.softwarePinned === true,
          recoveriesInWindow:
            typeof payload.recoveriesInWindow === "number" ? payload.recoveriesInWindow : 1,
          width: typeof payload.width === "number" ? payload.width : 0,
          height: typeof payload.height === "number" ? payload.height : 0,
        },
        capture.lease,
      );
    } else if (type === "diagnostic" && payload.kind === "stream-churn") {
      const count = (value: unknown) => (typeof value === "number" ? value : 0);
      this.#diagnostic(
        {
          event: "media.capture.stream-churn",
          owner: capture.lease.options.owner,
          stream: capture.request.stream,
          recreationsInWindow: count(payload.recreationsInWindow),
          keyRequestsInWindow: count(payload.keyRequestsInWindow),
          initialEncoders: count(payload.initialEncoders),
          dimensionChanges: count(payload.dimensionChanges),
          recoveries: count(payload.recoveries),
          keyRequests: count(payload.keyRequests),
          idrs: count(payload.idrs),
          blankIdrs: count(payload.blankIdrs),
          width: count(payload.width),
          height: count(payload.height),
        },
        capture.lease,
      );
    }
  }

  #handleLoss(renderer: EncoderRenderer, reason: string, initializationFailure = false): void {
    if (this.#renderer !== renderer) return;
    const wasBooting = !renderer.readySettled;
    this.#recordLoss(reason);
    this.#discardRenderer(renderer, reason);
    for (const capture of renderer.live.values()) {
      this.#endCapture(capture, reason, this.#leases.has(capture.lease));
    }

    if (wasBooting) {
      this.#diagnostic({ event: "media.capture.boot-failed", reason, respawns: this.#respawns });
    }
    if (!wasBooting || !initializationFailure) {
      this.#diagnostic({ event: "media.capture.renderer-lost", reason, respawns: this.#respawns });
    }
  }

  #discardRenderer(renderer: EncoderRenderer, reason: string): void {
    this.#renderer = null;
    this.#clearIdleTimer();
    if (!renderer.readySettled) {
      renderer.readySettled = true;
      renderer.ready.reject(new Error(reason));
    }
    renderer.activeAcquire?.complete();
    renderer.dispose();
  }

  #hasActiveCaptures(): boolean {
    return this.#captures.size > 0;
  }

  #recordLoss(reason: string): void {
    this.#state = "degraded";
    this.#lastLoss = reason;
    if (!this.#hasActiveCaptures() || this.#respawn) return;

    const ready = Promise.withResolvers<void>();
    // The service reports boot failures even when nobody awaits an automatic respawn.
    void ready.promise.catch(() => undefined);
    const timer = setTimeout(() => {
      this.#respawn = null;
      this.#respawns++;
      this.#respawnDelayMs = Math.min(this.#respawnDelayMs * 2, maxRespawnDelayMs);
      void this.start().then(ready.resolve, ready.reject);
    }, this.#respawnDelayMs);
    timer.unref();
    this.#respawn = { timer, ready };
  }

  #cancelRespawn(reason: string): void {
    if (!this.#respawn) return;
    clearTimeout(this.#respawn.timer);
    this.#respawn.ready.reject(new Error(reason));
    this.#respawn = null;
    this.#respawnDelayMs = initialRespawnDelayMs;
  }

  #scheduleIdleDestroy(): void {
    const renderer = this.#renderer;
    if (!renderer || this.#hasActiveCaptures() || this.#idleTimer || this.#state === "closed") {
      return;
    }
    this.#idleTimer = setTimeout(() => {
      this.#idleTimer = null;
      if (this.#renderer !== renderer || this.#hasActiveCaptures()) return;
      this.#state = "idle";
      this.#discardRenderer(renderer, "Media encoder is idle.");
    }, this.#options.idleDestroyMs ?? 300_000);
    this.#idleTimer.unref();
  }

  #clearIdleTimer(): void {
    if (this.#idleTimer) clearTimeout(this.#idleTimer);
    this.#idleTimer = null;
  }

  #ensureSession(): Session {
    if (this.#session) return this.#session;
    const encoderSession = electronSession.fromPartition(encoderPartition, { cache: false });
    encoderSession.protocol.handle(internalEncoderScheme, (request) => {
      if (request.url === encoderPageUrl) {
        return new Response(encoderHtml, {
          headers: {
            "content-type": "text/html; charset=utf-8",
            "content-security-policy":
              "default-src 'none'; script-src 'self'; worker-src 'self'; connect-src 'none'; img-src 'none'; style-src 'none'",
          },
        });
      }
      const script =
        request.url === encoderPageScriptUrl
          ? this.#scripts?.page
          : request.url === encoderWorkerScriptUrl
            ? this.#scripts?.worker
            : undefined;
      if (script) {
        return new Response(new Uint8Array(script), {
          headers: {
            "content-type": "application/javascript; charset=utf-8",
            "content-security-policy": "default-src 'none'",
          },
        });
      }
      return new Response("Not Found", { status: 404 });
    });
    this.#session = encoderSession;
    try {
      encoderSession.webRequest.onBeforeRequest((details, callback) => {
        callback({
          cancel: ![encoderPageUrl, encoderPageScriptUrl, encoderWorkerScriptUrl].includes(
            details.url,
          ),
        });
      });
      encoderSession.setPermissionCheckHandler((webContents, permission, _origin, details) => {
        return (
          this.#renderer?.window.webContents === webContents &&
          this.#renderer.activeAcquire !== null &&
          permission === "media" &&
          details.isMainFrame &&
          (details.mediaType === "video" || details.mediaType === undefined)
        );
      });
      encoderSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
        if (this.#renderer?.window.webContents !== webContents) {
          callback(false);
          return;
        }
        const acquire = this.#renderer.activeAcquire;
        if (permission === "display-capture") {
          callback(acquire !== null && !acquire.capture.closed && details.isMainFrame);
          return;
        }
        if (permission === "media") {
          const mediaTypes = "mediaTypes" in details ? details.mediaTypes : undefined;
          const videoOnly =
            Array.isArray(mediaTypes) && mediaTypes.length === 1 && mediaTypes[0] === "video";
          callback(acquire !== null && !acquire.capture.closed && details.isMainFrame && videoOnly);
          return;
        }
        callback(false);
      });
      encoderSession.setDisplayMediaRequestHandler((request, callback) => {
        const renderer = this.#renderer;
        const acquire = renderer?.activeAcquire;
        if (
          !renderer ||
          !acquire ||
          acquire.capture.closed ||
          acquire.granted ||
          acquire.frame.isDestroyed() ||
          request.frame !== renderer.window.webContents.mainFrame
        ) {
          callback(null);
          return;
        }
        acquire.granted = true;
        callback({ video: acquire.frame });
      });
    } catch (error) {
      this.#clearSession();
      throw error;
    }
    return encoderSession;
  }

  #clearSession(): void {
    const encoderSession = this.#session;
    if (!encoderSession) return;
    encoderSession.protocol.unhandle(internalEncoderScheme);
    encoderSession.webRequest.onBeforeRequest(null);
    encoderSession.setPermissionCheckHandler(null);
    encoderSession.setPermissionRequestHandler(null);
    encoderSession.setDisplayMediaRequestHandler(null);
    this.#session = null;
  }

  #diagnostic(diagnostic: TabCaptureDiagnostic, lease?: LeaseState): void {
    notify(() => lease?.options.onDiagnostic?.(diagnostic));
    notify(() => this.#options.onDiagnostic?.(diagnostic));
  }
}
