/**
 * Main-process host for the warm hidden Electron media encoder window.
 *
 * Eliminates every structural flaw of the old `ElectronVideoEncoderHost`:
 * - Stays warm for the app lifetime (no 30s idle teardown/cold-start penalty);
 *   auto-respawns on `render-process-gone`.
 * - Strictly serializes `getDisplayMedia()` acquisition so one tab can NEVER
 *   steal another tab's `WebFrameMain` slot.
 * - Brokers a direct `MessageChannelMain` between each stream's Encoder Worker
 *   and the `MediaPortAttachSink` (direct to Runner `utilityProcess` on Team
 *   deployments, or to the token-authenticated loopback `/v1/media` bridge into
 *   the contained Node Runner on Personal deployments).
 * - Unconditionally invalidates target `WebContents` on start + 120 ms fallback
 *   nudge so static resting tabs reliably produce frame 1.
 */

import {
  BrowserWindow,
  MessageChannelMain,
  ipcMain,
  session as electronSession,
  type IpcMainEvent,
  type MessagePortMain,
  type Session,
  type WebContents,
  type WebFrameMain,
} from "electron";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type {
  PageMediaConfig,
  PageMediaSession,
  PageMediaStartRequest,
} from "@opensteer/browser-runtime-core";
import { internalEncoderScheme } from "../../app/app-protocol.js";

const encoderPartition = "opensteer-media-encoder";
const encoderPageUrl = `${internalEncoderScheme}://media-encoder/index.html`;
const encoderPageScriptUrl = `${internalEncoderScheme}://media-encoder/page.js`;
const encoderWorkerScriptUrl = `${internalEncoderScheme}://media-encoder/worker.js`;

const startChannel = "opensteer-media-encoder:start";
const commandChannel = "opensteer-media-encoder:command";
const eventChannel = "opensteer-media-encoder:event";

const encoderReadyTimeoutMs = 10_000;
const acquireTimeoutMs = 5_000;
const staticNudgeDelayMs = 120;

const encoderHtml = `<!doctype html>
<html>
<head><meta charset="utf-8"></head>
<body><script src="${encoderPageScriptUrl}"></script></body>
</html>`;

export interface MediaPortAttachSink {
  attachMediaStreamPort(stream: number, port: MessagePortMain): boolean;
}

interface PendingAcquire {
  readonly attemptId: number;
  readonly stream: number;
  readonly frame: WebFrameMain;
  readonly resolve: () => void;
  readonly reject: (error: Error) => void;
  settled: boolean;
}

interface LiveCaptureSession {
  readonly attemptId: number;
  readonly stream: number;
  readonly webContents: WebContents;
  readonly onEnded: (reason: string) => void;
  readonly releaseRender: () => void;
  nudgeTimer: ReturnType<typeof setTimeout> | null;
  closed: boolean;
}

export class TabCaptureHost {
  readonly #distDir: string;
  readonly #preloadPath: string;
  readonly #portSink: MediaPortAttachSink;

  #session: Session | null = null;
  #window: BrowserWindow | null = null;
  #readyPromise: Promise<BrowserWindow> | null = null;
  #readyResolvers: PromiseWithResolvers<void> | null = null;
  #pageScriptBytes: Buffer | null = null;
  #workerScriptBytes: Buffer | null = null;
  #acquireTail: Promise<void> = Promise.resolve();
  #activeAcquire: PendingAcquire | null = null;
  #nextAttemptId = 0;
  readonly #live = new Map<number, LiveCaptureSession>();
  #closed = false;

  constructor(options: {
    readonly distDir: string;
    readonly preloadPath: string;
    readonly portSink: MediaPortAttachSink;
  }) {
    this.#distDir = options.distDir;
    this.#preloadPath = options.preloadPath;
    this.#portSink = options.portSink;
    ipcMain.on(eventChannel, this.#onRendererEvent);
  }

  /** Pre-warms the hidden encoder renderer so first tab capture has zero window boot latency. */
  warm(): void {
    if (this.#closed) return;
    void this.#ensureWindow().catch(() => undefined);
  }

  async startCapture(
    webContents: WebContents,
    releaseRender: () => void,
    request: PageMediaStartRequest,
  ): Promise<PageMediaSession> {
    let renderReleased = false;
    const releaseOnce = () => {
      if (renderReleased) return;
      renderReleased = true;
      releaseRender();
    };

    try {
      if (this.#closed || webContents.isDestroyed()) {
        throw new Error("Target page is closed.");
      }

      const win = await this.#ensureWindow();
      if (this.#closed || webContents.isDestroyed() || win.isDestroyed()) {
        throw new Error("Capture target or encoder window closed.");
      }

      // Stop any previous capture bound to this stream handle.
      this.#stopLive(request.stream, false);

      const { port1: workerPort, port2: runnerPort } = new MessageChannelMain();
      let attached = false;
      try {
        attached = this.#portSink.attachMediaStreamPort(request.stream, runnerPort);
      } catch (error) {
        workerPort.close();
        runnerPort.close();
        throw error;
      }
      if (!attached) {
        workerPort.close();
        runnerPort.close();
        throw new Error("Runner media uplink is not available.");
      }

      const attemptId = ++this.#nextAttemptId;
      const live: LiveCaptureSession = {
        attemptId,
        stream: request.stream,
        webContents,
        onEnded: request.onEnded,
        releaseRender: releaseOnce,
        nudgeTimer: null,
        closed: false,
      };
      this.#live.set(request.stream, live);

      try {
        await this.#acquireSerialized(win, webContents, request, workerPort, attemptId);
      } catch (error) {
        workerPort.close();
        this.#stopLive(request.stream, false, "stopped", attemptId);
        // Unconditionally tell renderer to cancel/stop through `attemptId` even if `live` was already removed.
        if (this.#window && !this.#window.isDestroyed()) {
          this.#window.webContents.send(commandChannel, {
            type: "stop",
            stream: request.stream,
            attemptId,
          });
        }
        throw error;
      }

      if (live.closed || webContents.isDestroyed()) {
        this.#stopLive(request.stream, false, "stopped", attemptId);
        // If `stop` ran during `getDisplayMedia`, ensure the renderer definitely tears down through `attemptId`.
        if (this.#window && !this.#window.isDestroyed()) {
          this.#window.webContents.send(commandChannel, {
            type: "stop",
            stream: request.stream,
            attemptId,
          });
        }
        throw new Error("Capture closed during startup.");
      }

      // Unconditionally invalidate so already-painted static resting tabs emit frame 1 immediately!
      try {
        webContents.invalidate();
      } catch {
        // Ignore if destroyed concurrently.
      }
      live.nudgeTimer = setTimeout(() => {
        live.nudgeTimer = null;
        if (!live.closed && !webContents.isDestroyed()) {
          try {
            webContents.invalidate();
          } catch {
            // Ignore.
          }
        }
      }, staticNudgeDelayMs);
      live.nudgeTimer.unref();

      return {
        updateConfig: (epoch: number, config: PageMediaConfig) => {
          if (live.closed || !this.#window || this.#window.isDestroyed()) return;
          this.#window.webContents.send(commandChannel, {
            type: "update-config",
            stream: request.stream,
            epoch,
            config,
          });
          // Nudge Chromium's compositor so resized pages deliver a post-resize frame immediately.
          if (!webContents.isDestroyed()) {
            try {
              webContents.invalidate();
            } catch {
              // Ignore.
            }
          }
        },
        close: async () => {
          this.#stopLive(request.stream, false, "stopped", attemptId);
        },
      };
    } catch (error) {
      releaseOnce();
      throw error;
    }
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    ipcMain.removeListener(eventChannel, this.#onRendererEvent);
    for (const stream of Array.from(this.#live.keys())) {
      this.#stopLive(stream, false);
    }
    if (this.#activeAcquire && !this.#activeAcquire.settled) {
      this.#activeAcquire.settled = true;
      this.#activeAcquire.reject(new Error("TabCaptureHost closed."));
      this.#activeAcquire = null;
    }
    if (this.#window && !this.#window.isDestroyed()) {
      this.#window.destroy();
    }
    this.#window = null;
    this.#readyPromise = null;
  }

  #acquireSerialized(
    win: BrowserWindow,
    webContents: WebContents,
    request: PageMediaStartRequest,
    workerPort: MessagePortMain,
    attemptId: number,
  ): Promise<void> {
    const run = async (): Promise<void> => {
      if (this.#closed || win.isDestroyed() || webContents.isDestroyed()) {
        throw new Error("Capture unavailable.");
      }
      const frame = webContents.mainFrame;
      if (!frame || frame.isDestroyed()) {
        throw new Error("Main frame unavailable for capture.");
      }

      const deferred = Promise.withResolvers<void>();
      const pending: PendingAcquire = {
        attemptId,
        stream: request.stream,
        frame,
        resolve: deferred.resolve,
        reject: deferred.reject,
        settled: false,
      };
      this.#activeAcquire = pending;

      const timer = setTimeout(() => {
        if (!pending.settled) {
          pending.settled = true;
          if (this.#activeAcquire === pending) this.#activeAcquire = null;
          pending.reject(new Error("Timed out acquiring tab capture."));
        }
      }, acquireTimeoutMs);
      timer.unref();

      try {
        win.webContents.postMessage(
          startChannel,
          {
            attemptId,
            stream: request.stream,
            epoch: request.epoch,
            maxLongSide: request.maxLongSide,
            maxBitrateBps: request.maxBitrateBps,
            maxFps: request.maxFps,
            config: request.config,
          },
          [workerPort],
        );
        await deferred.promise;
      } finally {
        clearTimeout(timer);
        if (this.#activeAcquire === pending) this.#activeAcquire = null;
      }
    };

    const next = this.#acquireTail.then(run, run);
    this.#acquireTail = next.catch(() => undefined);
    return next;
  }

  #stopLive(
    stream: number,
    notifyEnded: boolean,
    reason = "stopped",
    expectedAttemptId?: number,
  ): void {
    const live = this.#live.get(stream);
    if (!live || live.closed) return;
    if (expectedAttemptId !== undefined && live.attemptId !== expectedAttemptId) return;
    live.closed = true;
    this.#live.delete(stream);
    if (live.nudgeTimer !== null) {
      clearTimeout(live.nudgeTimer);
      live.nudgeTimer = null;
    }
    if (this.#window && !this.#window.isDestroyed()) {
      this.#window.webContents.send(commandChannel, {
        type: "stop",
        stream,
        attemptId: live.attemptId,
      });
    }
    live.releaseRender();
    if (notifyEnded) {
      live.onEnded(reason);
    }
  }

  #ensureWindow(): Promise<BrowserWindow> {
    if (this.#closed) return Promise.reject(new Error("TabCaptureHost is closed."));
    if (this.#readyPromise && (!this.#window || !this.#window.isDestroyed())) {
      return this.#readyPromise;
    }

    const promise = (async (): Promise<BrowserWindow> => {
      await this.#loadScripts();
      if (this.#closed) throw new Error("TabCaptureHost is closed.");
      const encSession = this.#ensureSession();
      const ready = Promise.withResolvers<void>();
      this.#readyResolvers = ready;

      const win = new BrowserWindow({
        show: false,
        width: 16,
        height: 16,
        frame: false,
        transparent: false,
        focusable: false,
        skipTaskbar: true,
        webPreferences: {
          session: encSession,
          preload: this.#preloadPath,
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
          backgroundThrottling: false,
        },
      });
      this.#window = win;

      const handleLoss = (reason: string) => {
        if (this.#window === win) {
          this.#window = null;
          this.#readyPromise = null;
        }
        if (this.#activeAcquire && !this.#activeAcquire.settled) {
          this.#activeAcquire.settled = true;
          this.#activeAcquire.reject(new Error(reason));
          this.#activeAcquire = null;
        }
        for (const stream of Array.from(this.#live.keys())) {
          this.#stopLive(stream, true, reason);
        }
        if (!win.isDestroyed()) win.destroy();
      };

      win.webContents.on("render-process-gone", () => handleLoss("encoder-renderer-crashed"));
      win.webContents.on("did-fail-load", (_event, code, desc) =>
        handleLoss(`encoder-load-failed:${code}:${desc}`),
      );
      win.on("closed", () => handleLoss("encoder-window-closed"));

      let timer: ReturnType<typeof setTimeout> | null = null;
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error("Timed out initializing media encoder window.")),
          encoderReadyTimeoutMs,
        );
        timer.unref();
      });
      timeout.catch(() => undefined);
      try {
        await Promise.race([win.loadURL(encoderPageUrl).then(() => ready.promise), timeout]);
      } catch (error) {
        handleLoss("encoder-init-failed");
        throw error;
      } finally {
        if (timer !== null) clearTimeout(timer);
      }
      if (this.#closed || win.isDestroyed()) {
        handleLoss("encoder-window-closed");
        throw new Error("Media encoder window closed during startup.");
      }
      return win;
    })();

    this.#readyPromise = promise;
    promise.catch(() => {
      if (this.#readyPromise === promise) this.#readyPromise = null;
    });
    return promise;
  }

  async #loadScripts(): Promise<void> {
    if (this.#pageScriptBytes && this.#workerScriptBytes) return;
    const [pageBytes, workerBytes] = await Promise.all([
      readFile(path.join(this.#distDir, "browser-media-encoder-page.js")),
      readFile(path.join(this.#distDir, "browser-media-encoder-worker.js")),
    ]);
    this.#pageScriptBytes = pageBytes;
    this.#workerScriptBytes = workerBytes;
  }

  #ensureSession(): Session {
    if (this.#session) return this.#session;
    const encSession = electronSession.fromPartition(encoderPartition, { cache: false });
    encSession.protocol.handle(internalEncoderScheme, (request) => {
      if (request.url === encoderPageUrl) {
        return new Response(encoderHtml, {
          status: 200,
          headers: {
            "content-type": "text/html; charset=utf-8",
            "content-security-policy":
              "default-src 'none'; script-src 'self'; worker-src 'self'; connect-src 'none'; img-src 'none'; style-src 'none'",
          },
        });
      }
      if (request.url === encoderPageScriptUrl && this.#pageScriptBytes) {
        return new Response(new Uint8Array(this.#pageScriptBytes), {
          status: 200,
          headers: {
            "content-type": "application/javascript; charset=utf-8",
            "content-security-policy": "default-src 'none'",
          },
        });
      }
      if (request.url === encoderWorkerScriptUrl && this.#workerScriptBytes) {
        return new Response(new Uint8Array(this.#workerScriptBytes), {
          status: 200,
          headers: {
            "content-type": "application/javascript; charset=utf-8",
            "content-security-policy": "default-src 'none'",
          },
        });
      }
      return new Response("Not Found", { status: 404 });
    });
    encSession.webRequest.onBeforeRequest((details, callback) => {
      const allowed =
        details.url === encoderPageUrl ||
        details.url === encoderPageScriptUrl ||
        details.url === encoderWorkerScriptUrl;
      callback({ cancel: !allowed });
    });
    encSession.setPermissionCheckHandler(() => false);
    encSession.setPermissionRequestHandler((wc, permission, callback) => {
      const allowed =
        !this.#closed &&
        this.#window !== null &&
        !this.#window.isDestroyed() &&
        wc === this.#window.webContents &&
        permission === "display-capture";
      callback(allowed);
    });
    encSession.setDisplayMediaRequestHandler((_request, callback) => {
      const slot = this.#activeAcquire;
      if (!slot || slot.settled || slot.frame.isDestroyed() || this.#closed) {
        callback(null as unknown as Electron.Streams);
        return;
      }
      callback({ video: slot.frame });
    });
    this.#session = encSession;
    return encSession;
  }

  readonly #onRendererEvent = (event: IpcMainEvent, raw: unknown): void => {
    if (!this.#window || this.#window.isDestroyed() || event.sender !== this.#window.webContents) {
      return;
    }
    if (!raw || typeof raw !== "object") return;
    const payload = raw as Record<string, unknown>;
    const type = payload.type;
    if (type === "ready") {
      this.#readyResolvers?.resolve();
      this.#readyResolvers = null;
      return;
    }
    const stream = typeof payload.stream === "number" ? payload.stream : -1;
    const attemptId = typeof payload.attemptId === "number" ? payload.attemptId : -1;
    if (type === "started") {
      if (
        this.#activeAcquire &&
        this.#activeAcquire.stream === stream &&
        this.#activeAcquire.attemptId === attemptId &&
        !this.#activeAcquire.settled
      ) {
        this.#activeAcquire.settled = true;
        this.#activeAcquire.resolve();
      }
      return;
    }
    if (type === "start-failed") {
      const reason = typeof payload.reason === "string" ? payload.reason : "capture-start-failed";
      if (
        this.#activeAcquire &&
        this.#activeAcquire.stream === stream &&
        this.#activeAcquire.attemptId === attemptId &&
        !this.#activeAcquire.settled
      ) {
        this.#activeAcquire.settled = true;
        this.#activeAcquire.reject(new Error(reason));
      }
      return;
    }
    if (type === "first-frame") {
      const live = this.#live.get(stream);
      if (live && (attemptId === -1 || live.attemptId === attemptId) && live.nudgeTimer !== null) {
        clearTimeout(live.nudgeTimer);
        live.nudgeTimer = null;
      }
      return;
    }
    if (type === "fatal") {
      const reason = typeof payload.reason === "string" ? payload.reason : "encoder-fatal";
      this.#stopLive(stream, true, reason, attemptId === -1 ? undefined : attemptId);
    }
  };
}
