import type {
  PageVideoBudget,
  PageVideoCallbacks,
  PageVideoPort,
  PageVideoSession,
} from "@opensteer/browser-runtime-core";
import {
  BrowserWindow,
  ipcMain,
  session as electronSession,
  type IpcMainEvent,
  type Session,
  type WebContents,
  type WebFrameMain,
} from "electron";
import { internalEncoderScheme } from "../app/app-protocol.js";

const commandChannel = "opensteer:video-encoder:command";
const eventChannel = "opensteer:video-encoder:event";
const encoderPartition = "opensteer-browser-video-encoder";
const encoderOrigin = `${internalEncoderScheme}://video-encoder`;
const encoderPageUrl = `${encoderOrigin}/index.html`;
const encoderScriptUrl = `${encoderOrigin}/encoder.js`;
const encoderReadyTimeoutMs = 10_000;
const encoderStartTimeoutMs = 8_000;
const encoderIdleReleaseMs = 30_000;
const restartBudgetRefillMs = 30_000;

export interface H264CodecChoice {
  readonly width: number;
  readonly height: number;
  readonly candidates: readonly string[];
}

/**
 * Computes even-cropped H.264 dimensions (capped to Level 5.1 pixel area while
 * preserving aspect ratio) and ordered RFC 6381 codec candidates (High profile
 * first, Constrained Baseline fallback) sized for both frame macroblock count
 * and macroblocks-per-second rate per H.264 Annex A Table A-1.
 */
export function selectH264CodecChoice(
  rawWidth: number,
  rawHeight: number,
  fps: number,
): H264CodecChoice | null {
  if (!Number.isFinite(rawWidth) || !Number.isFinite(rawHeight) || rawWidth < 2 || rawHeight < 2) {
    return null;
  }
  let width = Math.floor(rawWidth) & ~1;
  let height = Math.floor(rawHeight) & ~1;
  // Cap to H.264 Level 5.1 maximum frame area (3840x2160 = 8,294,400 px).
  const maxWidth = 3_840;
  const maxHeight = 2_160;
  if (width > maxWidth || height > maxHeight) {
    const scale = Math.min(maxWidth / width, maxHeight / height);
    width = Math.max(2, Math.floor(width * scale) & ~1);
    height = Math.max(2, Math.floor(height * scale) & ~1);
  }
  const mbs = Math.ceil(width / 16) * Math.ceil(height / 16);
  const mbps = mbs * Math.max(1, Math.min(60, Math.round(fps || 30)));
  // Level table: [hexLevelIdc, maxFrameSizeMBs, maxMBsPerSecond]
  const levels: readonly (readonly [string, number, number])[] = [
    ["28", 8_192, 245_760], // Level 4.0
    ["2a", 8_704, 522_240], // Level 4.2
    ["32", 22_080, 589_824], // Level 5.0
    ["33", 36_864, 983_040], // Level 5.1
    ["34", 36_864, 2_073_600], // Level 5.2
  ];
  const matched =
    levels.find(([, maxFs, maxMbps]) => mbs <= maxFs && mbps <= maxMbps) ??
    levels[levels.length - 1]!;
  const levelHex = matched[0];
  return {
    width,
    height,
    candidates: [`avc1.6400${levelHex}`, `avc1.42e0${levelHex}`],
  };
}

const encoderHtml = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Opensteer Video Encoder</title></head>
<body><script src="${encoderScriptUrl}"></script></body>
</html>`;

/**
 * Self-contained renderer script running inside the isolated
 * `opensteer-internal://video-encoder/` origin. Captures an approved target
 * `WebFrameMain` via `getDisplayMedia({ resizeMode: "none" })`, encodes
 * hardware H.264 Annex-B via WebCodecs `VideoEncoder`, retains a cloned
 * `VideoFrame` for instant on-demand IDRs on static pages, and emits crisp
 * JPEG settle/periodic stills via `OffscreenCanvas`.
 */
const encoderScript = `"use strict";
(() => {
  const bridge = window.__opensteerVideoEncoder;
  if (!bridge) return;

  const SETTLE_IDLE_MS = 1500;
  const PERIODIC_STILL_MS = 8000;
  const MAX_ENCODE_QUEUE = 2;

  // Single source of truth shared directly with main-process & unit tests.
  const selectCodecChoice = ${selectH264CodecChoice.toString()};

  async function pickEncoderConfig(width, height, bitrate, framerate) {
    const choice = selectCodecChoice(width, height, framerate);
    if (!choice) return null;
    for (const accel of ["prefer-hardware", "no-preference"]) {
      for (const codec of choice.candidates) {
        const cfg = {
          codec,
          width: choice.width,
          height: choice.height,
          bitrate,
          framerate,
          avc: { format: "annexb" },
          hardwareAcceleration: accel,
          latencyMode: "realtime",
        };
        try {
          const support = await VideoEncoder.isConfigSupported(cfg);
          if (support && support.supported) return cfg;
        } catch {}
      }
    }
    return null;
  }

  const sessions = new Map();
  // Monotonic PTS across all sessions/restarts so persistent decoders never see PTS regress to 0.
  let lastGlobalPtsUs = 0;

  function safeCloseFrame(frame) {
    if (!frame) return;
    try { frame.close(); } catch {}
  }

  function closeSession(sessionId, notifyEnded) {
    const s = sessions.get(sessionId);
    if (!s) return;
    sessions.delete(sessionId);
    s.closed = true;
    s.metaQueue.length = 0;
    if (s.settleTimer) clearTimeout(s.settleTimer);
    if (s.periodicTimer) clearInterval(s.periodicTimer);
    if (s.keyframeTimer) clearTimeout(s.keyframeTimer);
    s.settleTimer = null;
    s.periodicTimer = null;
    s.keyframeTimer = null;
    safeCloseFrame(s.retained);
    s.retained = null;
    s.stillCanvas = null;
    s.stillCtx = null;
    s.scaleCanvas = null;
    s.scaleCtx = null;
    try { s.reader?.cancel().catch(() => {}); } catch {}
    try {
      if (s.track) {
        s.track.onended = null;
        s.track.stop();
      }
    } catch {}
    try {
      if (s.encoder && s.encoder.state !== "closed") s.encoder.close();
    } catch {}
    if (notifyEnded) {
      bridge.sendEvent({ type: "track-ended", sessionId });
    }
  }

  function nextPts() {
    const raw = Math.max(1, Math.round(performance.now() * 1000));
    lastGlobalPtsUs = Math.max(lastGlobalPtsUs + 1, raw);
    return lastGlobalPtsUs;
  }

  async function emitStill(s) {
    if (s.closed || s.stillInFlight || !s.retained) return;
    s.stillInFlight = true;
    const capturedSeq = s.encodedSeq;
    let clone = null;
    try {
      clone = s.retained.clone();
      const rawW = clone.displayWidth;
      const rawH = clone.displayHeight;
      const targetW = Math.max(2, (s.configuredWidth || rawW) & ~1);
      const targetH = Math.max(2, (s.configuredHeight || rawH) & ~1);
      if (!s.stillCanvas || s.stillCanvas.width !== targetW || s.stillCanvas.height !== targetH) {
        s.stillCanvas = new OffscreenCanvas(targetW, targetH);
        s.stillCtx = s.stillCanvas.getContext("2d");
      }
      if (!s.stillCtx) return;
      // Reserve cropping strictly for 1 px odd-dimension alignment; downscale full source otherwise.
      const oddTrimOnly =
        rawW >= targetW && rawH >= targetH && rawW - targetW <= 1 && rawH - targetH <= 1;
      const srcW = oddTrimOnly ? targetW : rawW;
      const srcH = oddTrimOnly ? targetH : rawH;
      s.stillCtx.drawImage(clone, 0, 0, srcW, srcH, 0, 0, targetW, targetH);
      const blob = await s.stillCanvas.convertToBlob({ type: "image/jpeg", quality: 0.78 });
      if (s.closed || s.encodedSeq !== capturedSeq) return;
      const bytes = new Uint8Array(await blob.arrayBuffer());
      if (s.closed || s.encodedSeq !== capturedSeq || bytes.byteLength < 2) return;
      s.lastStillAt = performance.now();
      bridge.sendEvent({
        type: "still",
        sessionId: s.id,
        data: bytes,
        rasterWidth: targetW,
        rasterHeight: targetH,
      });
    } catch {
      // Non-fatal: still generation is best-effort.
    } finally {
      safeCloseFrame(clone);
      s.stillInFlight = false;
    }
  }

  function scheduleSettleStill(s) {
    if (s.settleTimer) clearTimeout(s.settleTimer);
    s.settleTimer = setTimeout(() => {
      s.settleTimer = null;
      void emitStill(s);
    }, SETTLE_IDLE_MS);
  }

  function encodeVideoFrame(s, sourceFrame, forceKey) {
    if (s.closed || !s.encoder || s.encoder.state !== "configured") return false;
    const targetW = s.configuredWidth;
    const targetH = s.configuredHeight;
    if (!targetW || !targetH) return false;
    let frameToEncode = null;
    try {
      const pts = nextPts();
      const srcW = sourceFrame.displayWidth;
      const srcH = sourceFrame.displayHeight;
      if (srcW === targetW && srcH === targetH) {
        frameToEncode = new VideoFrame(sourceFrame, { timestamp: pts });
      } else if (
        srcW >= targetW &&
        srcH >= targetH &&
        srcW - targetW <= 1 &&
        srcH - targetH <= 1
      ) {
        // Reserve visibleRect cropping strictly for 1 px odd-dimension H.264 alignment.
        frameToEncode = new VideoFrame(sourceFrame, {
          timestamp: pts,
          visibleRect: { x: 0, y: 0, width: targetW, height: targetH },
        });
      } else {
        // Scale full source frame to targetW x targetH so >4K captures keep all page edges.
        if (!s.scaleCanvas || s.scaleCanvas.width !== targetW || s.scaleCanvas.height !== targetH) {
          s.scaleCanvas = new OffscreenCanvas(targetW, targetH);
          s.scaleCtx = s.scaleCanvas.getContext("2d");
        }
        if (!s.scaleCtx) return false;
        s.scaleCtx.drawImage(sourceFrame, 0, 0, srcW, srcH, 0, 0, targetW, targetH);
        frameToEncode = new VideoFrame(s.scaleCanvas, { timestamp: pts });
      }
      // Snapshot codec/generation/dimensions at encode time so chunks flushed across
      // a reconfigure always carry the exact parameters they were encoded with.
      s.metaQueue.push({
        pts,
        codec: s.configuredCodec,
        generation: s.generation,
        width: targetW,
        height: targetH,
      });
      s.encoder.encode(frameToEncode, { keyFrame: forceKey });
      s.encodedSeq += 1;
      s.lastEncodedAt = performance.now();
      return true;
    } catch {
      s.metaQueue.pop();
      failSession(s, "VideoEncoder.encode failed.");
      return false;
    } finally {
      safeCloseFrame(frameToEncode);
    }
  }

  function failSession(s, reason) {
    if (s.closed) return;
    closeSession(s.id, false);
    bridge.sendEvent({ type: "fatal", sessionId: s.id, reason });
  }

  function runEnsureConfigured(s, rawWidth, rawHeight, forceReconfigure) {
    const run = s.configTail.then(() =>
      ensureConfiguredImpl(s, rawWidth, rawHeight, forceReconfigure),
    );
    s.configTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async function ensureConfiguredImpl(s, rawWidth, rawHeight, forceReconfigure) {
    if (s.closed) return false;
    const choice = selectCodecChoice(rawWidth, rawHeight, s.budget.maxFps);
    if (!choice) return false;
    const sizeChanged =
      choice.width !== s.configuredWidth || choice.height !== s.configuredHeight;
    const codecStillValid =
      s.configuredCodec && choice.candidates.includes(s.configuredCodec);

    if (!sizeChanged && codecStillValid && !forceReconfigure && s.encoder && s.encoder.state === "configured") {
      return true;
    }

    if (!sizeChanged && codecStillValid && s.encoder && s.encoder.state === "configured") {
      // Bitrate/fps-only update within same level: zero generation bump, zero forced IDR.
      try {
        s.encoder.configure({
          codec: s.configuredCodec,
          width: s.configuredWidth,
          height: s.configuredHeight,
          bitrate: s.budget.maxBitrateBps,
          framerate: s.budget.maxFps,
          avc: { format: "annexb" },
          hardwareAcceleration: s.configuredAccel || "prefer-hardware",
          latencyMode: "realtime",
        });
        return true;
      } catch {
        // Fall through to full reconfigure.
      }
    }

    const cfg = await pickEncoderConfig(
      rawWidth,
      rawHeight,
      s.budget.maxBitrateBps,
      s.budget.maxFps,
    );
    if (s.closed) return false;
    if (!cfg) {
      failSession(s, "No supported H.264 VideoEncoder configuration.");
      return false;
    }

    if (!s.encoder || s.encoder.state === "closed") {
      s.encoder = new VideoEncoder({
        output: (chunk) => {
          if (s.closed) return;
          const ts = Math.max(0, Math.round(chunk.timestamp));
          let meta = null;
          while (s.metaQueue.length > 0) {
            const head = s.metaQueue[0];
            if (head.pts === ts) {
              meta = s.metaQueue.shift();
              break;
            }
            if (head.pts > ts) break;
            s.metaQueue.shift();
          }
          const bytes = new Uint8Array(chunk.byteLength);
          chunk.copyTo(bytes);
          bridge.sendEvent({
            type: "chunk",
            sessionId: s.id,
            codec: meta ? meta.codec : s.configuredCodec,
            key: chunk.type === "key",
            generation: meta ? meta.generation : s.generation,
            pts: ts,
            rasterWidth: meta ? meta.width : s.configuredWidth,
            rasterHeight: meta ? meta.height : s.configuredHeight,
            data: bytes,
          });
        },
        error: () => {
          failSession(s, "VideoEncoder error.");
        },
      });
    }

    try {
      s.generation += 1;
      s.configuredCodec = cfg.codec;
      s.configuredWidth = cfg.width;
      s.configuredHeight = cfg.height;
      s.configuredAccel = cfg.hardwareAcceleration;
      s.forceKeyFrame = true;
      s.encoder.configure(cfg);
      return true;
    } catch {
      failSession(s, "VideoEncoder.configure failed.");
      return false;
    }
  }

  async function startSession(cmd) {
    const { sessionId, budget } = cmd;
    if (typeof VideoEncoder === "undefined" || typeof MediaStreamTrackProcessor === "undefined") {
      bridge.sendEvent({
        type: "started",
        sessionId,
        ok: false,
        error: "WebCodecs VideoEncoder or MediaStreamTrackProcessor is unavailable.",
      });
      return;
    }

    const s = {
      id: sessionId,
      budget: { ...budget },
      closed: false,
      track: null,
      reader: null,
      encoder: null,
      generation: 0,
      configuredCodec: null,
      configuredWidth: 0,
      configuredHeight: 0,
      configuredAccel: null,
      forceKeyFrame: true,
      retained: null,
      configTail: Promise.resolve(),
      metaQueue: [],
      encodedSeq: 0,
      lastEncodedAt: 0,
      lastStillAt: 0,
      firstStillSent: false,
      stillInFlight: false,
      stillCanvas: null,
      stillCtx: null,
      scaleCanvas: null,
      scaleCtx: null,
      settleTimer: null,
      periodicTimer: null,
      keyframeTimer: null,
    };
    sessions.set(sessionId, s);

    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({
        audio: false,
        video: {
          width: { max: budget.maxWidth },
          height: { max: budget.maxHeight },
          frameRate: { max: budget.maxFps },
          resizeMode: "none",
        },
      });
      if (s.closed) {
        for (const t of stream.getTracks()) t.stop();
        bridge.sendEvent({ type: "started", sessionId, ok: false, error: "Session closed during start." });
        return;
      }
      const track = stream.getVideoTracks()[0];
      if (!track) {
        closeSession(sessionId, false);
        bridge.sendEvent({ type: "started", sessionId, ok: false, error: "No display video track returned." });
        return;
      }
      s.track = track;
      track.onended = () => {
        if (!s.closed) closeSession(sessionId, true);
      };
      const processor = new MediaStreamTrackProcessor({ track });
      s.reader = processor.readable.getReader();
      s.periodicTimer = setInterval(() => {
        if (s.closed || !s.retained) return;
        const now = performance.now();
        if (s.lastEncodedAt > s.lastStillAt && now - s.lastStillAt >= PERIODIC_STILL_MS) {
          void emitStill(s);
        }
      }, PERIODIC_STILL_MS);
      bridge.sendEvent({ type: "started", sessionId, ok: true });
      void readLoop(s);
    } catch {
      closeSession(sessionId, false);
      bridge.sendEvent({
        type: "started",
        sessionId,
        ok: false,
        error: "Video capture start failed.",
      });
    }
  }

  async function readLoop(s) {
    try {
      while (!s.closed) {
        const { value: frame, done } = await s.reader.read();
        if (done || !frame) {
          if (!s.closed) closeSession(s.id, true);
          return;
        }
        try {
          if (s.closed) return;
          const ok = await runEnsureConfigured(s, frame.displayWidth, frame.displayHeight, false);
          if (!ok || s.closed) continue;

          // Always refresh retained frame clone for on-demand IDR & settle stills.
          const cloned = frame.clone();
          safeCloseFrame(s.retained);
          s.retained = cloned;

          if (s.encoder && s.encoder.encodeQueueSize > MAX_ENCODE_QUEUE) {
            continue;
          }
          const key = s.forceKeyFrame;
          if (encodeVideoFrame(s, frame, key)) {
            s.forceKeyFrame = false;
            if (s.keyframeTimer) {
              clearTimeout(s.keyframeTimer);
              s.keyframeTimer = null;
            }
          }
          if (!s.firstStillSent) {
            s.firstStillSent = true;
            void emitStill(s);
          }
          scheduleSettleStill(s);
        } finally {
          safeCloseFrame(frame);
        }
      }
    } catch {
      if (!s.closed) {
        failSession(s, "Video capture read failed.");
      }
    }
  }

  async function updateSession(cmd) {
    const s = sessions.get(cmd.sessionId);
    if (!s || s.closed) return;
    const prev = s.budget;
    s.budget = { ...cmd.budget };
    const constraintsChanged =
      prev.maxWidth !== s.budget.maxWidth ||
      prev.maxHeight !== s.budget.maxHeight ||
      prev.maxFps !== s.budget.maxFps;
    if (constraintsChanged && s.track) {
      try {
        await s.track.applyConstraints({
          width: { max: s.budget.maxWidth },
          height: { max: s.budget.maxHeight },
          frameRate: { max: s.budget.maxFps },
          resizeMode: "none",
        });
      } catch {}
    }
    if (
      !s.closed &&
      s.configuredWidth > 0 &&
      s.configuredHeight > 0 &&
      (prev.maxBitrateBps !== s.budget.maxBitrateBps || prev.maxFps !== s.budget.maxFps)
    ) {
      await runEnsureConfigured(s, s.configuredWidth, s.configuredHeight, true);
    }
  }

  function requestKeyframe(cmd) {
    const s = sessions.get(cmd.sessionId);
    if (!s || s.closed) return;
    s.forceKeyFrame = true;
    if (s.keyframeTimer) return;
    // If the page is static (no fresh frame within 16 ms), re-encode the retained frame as IDR.
    s.keyframeTimer = setTimeout(() => {
      s.keyframeTimer = null;
      if (s.closed || !s.forceKeyFrame || !s.retained) return;
      if (!s.encoder || s.encoder.state !== "configured" || s.encoder.encodeQueueSize > MAX_ENCODE_QUEUE) {
        return;
      }
      if (encodeVideoFrame(s, s.retained, true)) {
        s.forceKeyFrame = false;
      }
    }, 16);
  }

  bridge.onCommand((cmd) => {
    if (!cmd || typeof cmd !== "object") return;
    switch (cmd.type) {
      case "start":
        void startSession(cmd);
        break;
      case "update":
        void updateSession(cmd);
        break;
      case "keyframe":
        requestKeyframe(cmd);
        break;
      case "stop":
        closeSession(cmd.sessionId, false);
        break;
    }
  });

  bridge.sendEvent({ type: "ready" });
})();
`;

interface ActiveEncoderSession {
  readonly id: number;
  readonly targetWebContents: WebContents;
  readonly readPageScale: () => number;
  readonly callbacks: PageVideoCallbacks;
  readonly onCleanup: () => void;
  budget: PageVideoBudget;
  restarts: number;
  lastRestartAt: number;
  closed: boolean;
}

interface PendingStart {
  readonly resolve: () => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

/**
 * Main-process coordinator for hardware-accelerated H.264 browser tab capture.
 *
 * Lazily spawns a single hidden `BrowserWindow` in an isolated in-memory
 * session (`opensteer-browser-video-encoder`) with zero network access and
 * permission restricted exclusively to `display-capture` for its own
 * `webContents`, approving only the serialized single pending `WebFrameMain`
 * via `setDisplayMediaRequestHandler`. Releases the window after 30 s idle.
 */
export class ElectronVideoEncoderHost {
  readonly #preloadPath: string;
  #window: BrowserWindow | null = null;
  #session: Session | null = null;
  #readyPromise: Promise<BrowserWindow> | null = null;
  #readyResolvers: PromiseWithResolvers<void> | null = null;
  #idleTimer: ReturnType<typeof setTimeout> | null = null;
  #ipcBound = false;
  #closed = false;
  #nextSessionId = 1;
  #startTail = Promise.resolve();
  #pendingDisplay: { readonly session: ActiveEncoderSession; readonly frame: WebFrameMain } | null =
    null;
  readonly #sessions = new Map<number, ActiveEncoderSession>();
  readonly #pendingStarts = new Map<number, PendingStart>();

  constructor(preloadPath: string) {
    this.#preloadPath = preloadPath;
  }

  /** Creates a `PageVideoPort` bound to a specific Electron browser page. */
  createPort(options: {
    readonly webContents: WebContents;
    readonly readPageScale: () => number;
    readonly onActiveChanged?: (delta: 1 | -1) => void;
  }): PageVideoPort {
    return {
      start: async (budget, callbacks): Promise<PageVideoSession> => {
        if (this.#closed || options.webContents.isDestroyed()) {
          throw new Error("The browser page is unavailable for video capture.");
        }
        const sessionId = this.#nextSessionId++;
        let activeCounted = false;
        const markActive = () => {
          if (activeCounted) return;
          activeCounted = true;
          options.onActiveChanged?.(1);
        };
        const unmarkActive = () => {
          if (!activeCounted) return;
          activeCounted = false;
          options.onActiveChanged?.(-1);
        };
        const onDestroyed = () => {
          this.#retireSession(active, true);
        };
        const onCleanup = () => {
          options.webContents.off("destroyed", onDestroyed);
          unmarkActive();
        };
        const active: ActiveEncoderSession = {
          id: sessionId,
          targetWebContents: options.webContents,
          readPageScale: options.readPageScale,
          callbacks,
          onCleanup,
          budget,
          restarts: 0,
          lastRestartAt: 0,
          closed: false,
        };
        if (this.#idleTimer) {
          clearTimeout(this.#idleTimer);
          this.#idleTimer = null;
        }
        options.webContents.once("destroyed", onDestroyed);
        this.#sessions.set(sessionId, active);
        markActive();
        try {
          await this.#startCapture(active);
        } catch (error) {
          this.#retireSession(active, false);
          throw error;
        }
        return {
          update: async (nextBudget) => {
            if (active.closed || this.#closed) return;
            active.budget = nextBudget;
            this.#sendCommand({ type: "update", sessionId, budget: nextBudget });
          },
          requestKeyframe: () => {
            if (active.closed || this.#closed) return;
            this.#sendCommand({ type: "keyframe", sessionId });
          },
          close: async () => {
            this.#retireSession(active, true);
          },
        };
      },
    };
  }

  #retireSession(active: ActiveEncoderSession, sendStop: boolean): void {
    if (active.closed) return;
    active.closed = true;
    this.#sessions.delete(active.id);
    active.onCleanup();
    if (sendStop) this.#sendCommand({ type: "stop", sessionId: active.id });
    this.#scheduleIdleRelease();
  }

  #scheduleIdleRelease(): void {
    if (this.#closed || this.#sessions.size > 0 || !this.#window) return;
    if (this.#idleTimer) clearTimeout(this.#idleTimer);
    this.#idleTimer = setTimeout(() => {
      this.#idleTimer = null;
      if (this.#closed || this.#sessions.size > 0) return;
      const win = this.#window;
      this.#window = null;
      this.#readyPromise = null;
      this.#readyResolvers = null;
      if (win && !win.isDestroyed()) win.destroy();
    }, encoderIdleReleaseMs);
    this.#idleTimer.unref();
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#idleTimer) {
      clearTimeout(this.#idleTimer);
      this.#idleTimer = null;
    }
    for (const active of Array.from(this.#sessions.values())) {
      this.#retireSession(active, false);
    }
    for (const pending of this.#pendingStarts.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("Video encoder host closed."));
    }
    this.#pendingStarts.clear();
    this.#pendingDisplay = null;
    if (this.#ipcBound) {
      ipcMain.off(eventChannel, this.#onRendererEvent);
      this.#ipcBound = false;
    }
    const win = this.#window;
    this.#window = null;
    this.#readyPromise = null;
    this.#readyResolvers = null;
    if (win && !win.isDestroyed()) {
      win.destroy();
    }
  }

  #startCapture(active: ActiveEncoderSession): Promise<void> {
    const run = this.#startTail.then(async () => {
      if (active.closed || this.#closed || active.targetWebContents.isDestroyed()) {
        throw new Error("Video capture target closed before start.");
      }
      const win = await this.#ensureWindow();
      if (active.closed || this.#closed || active.targetWebContents.isDestroyed()) {
        throw new Error("Video capture target closed before start.");
      }
      const targetFrame = active.targetWebContents.mainFrame;
      if (!targetFrame || targetFrame.isDestroyed()) {
        throw new Error("Video capture target frame is unavailable.");
      }
      // `#startTail` serializes all starts one at a time, so a single pending slot
      // cleared in `finally` guarantees no cross-tab display-media drift is ever possible.
      const slot = { session: active, frame: targetFrame };
      this.#pendingDisplay = slot;
      try {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => {
            this.#pendingStarts.delete(active.id);
            this.#sendCommand({ type: "stop", sessionId: active.id });
            reject(new Error("Timed out starting hardware video capture."));
          }, encoderStartTimeoutMs);
          timer.unref();
          this.#pendingStarts.set(active.id, { resolve, reject, timer });
          win.webContents.send(commandChannel, {
            type: "start",
            sessionId: active.id,
            budget: active.budget,
          });
        });
      } finally {
        if (this.#pendingDisplay === slot) {
          this.#pendingDisplay = null;
        }
      }
    });
    this.#startTail = run.catch(() => undefined);
    return run;
  }

  #sendCommand(command: Record<string, unknown>): void {
    const win = this.#window;
    if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return;
    win.webContents.send(commandChannel, command);
  }

  #ensureWindow(): Promise<BrowserWindow> {
    if (this.#window && !this.#window.isDestroyed() && this.#readyPromise) {
      return this.#readyPromise;
    }
    if (!this.#ipcBound) {
      ipcMain.on(eventChannel, this.#onRendererEvent);
      this.#ipcBound = true;
    }
    const encSession = this.#ensureSession();
    const ready = Promise.withResolvers<void>();
    this.#readyResolvers = ready;

    const win = new BrowserWindow({
      show: false,
      width: 1,
      height: 1,
      skipTaskbar: true,
      focusable: false,
      webPreferences: {
        session: encSession,
        preload: this.#preloadPath,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        backgroundThrottling: false,
      },
    });
    this.#window = win;

    const onGone = () => {
      if (this.#window === win) {
        this.#window = null;
        this.#readyPromise = null;
      }
      for (const pending of this.#pendingStarts.values()) {
        clearTimeout(pending.timer);
        pending.reject(new Error("Video encoder process exited."));
      }
      this.#pendingStarts.clear();
      this.#pendingDisplay = null;
      const activeList = Array.from(this.#sessions.values());
      for (const active of activeList) {
        if (active.closed) continue;
        this.#retireSession(active, false);
        active.callbacks.onFatal("Video encoder renderer exited unexpectedly.");
      }
      if (!win.isDestroyed()) win.destroy();
    };
    win.webContents.once("render-process-gone", onGone);
    win.once("closed", () => {
      if (this.#window === win) {
        this.#window = null;
        this.#readyPromise = null;
      }
    });

    const promise = (async (): Promise<BrowserWindow> => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error("Timed out initializing video encoder window.")),
          encoderReadyTimeoutMs,
        );
        timer.unref();
      });
      // Prevent unhandled rejection if loadURL rejects before Promise.race attaches.
      timeout.catch(() => undefined);
      try {
        await Promise.race([win.loadURL(encoderPageUrl).then(() => ready.promise), timeout]);
      } finally {
        if (timer !== null) clearTimeout(timer);
      }
      if (this.#closed || win.isDestroyed()) {
        throw new Error("Video encoder window closed during startup.");
      }
      return win;
    })();
    this.#readyPromise = promise;
    promise.catch(() => {
      if (this.#window === win) {
        this.#window = null;
        this.#readyPromise = null;
      }
      if (!win.isDestroyed()) win.destroy();
    });
    return promise;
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
              "default-src 'none'; script-src 'self'; connect-src 'none'; img-src 'none'; style-src 'none'",
          },
        });
      }
      if (request.url === encoderScriptUrl) {
        return new Response(encoderScript, {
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
      const allowed = details.url === encoderPageUrl || details.url === encoderScriptUrl;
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
      const slot = this.#pendingDisplay;
      this.#pendingDisplay = null;
      if (!slot || slot.session.closed || slot.frame.isDestroyed() || this.#closed) {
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
    const sessionId = typeof payload.sessionId === "number" ? payload.sessionId : -1;
    if (type === "started") {
      const pending = this.#pendingStarts.get(sessionId);
      if (!pending) return;
      this.#pendingStarts.delete(sessionId);
      clearTimeout(pending.timer);
      if (payload.ok === true) pending.resolve();
      else
        pending.reject(
          new Error(
            typeof payload.error === "string" ? payload.error : "Video capture failed to start.",
          ),
        );
      return;
    }
    const active = this.#sessions.get(sessionId);
    if (!active || active.closed) return;

    if (type === "chunk") {
      const data = toBuffer(payload.data);
      const codec = typeof payload.codec === "string" ? payload.codec : "";
      const key = payload.key === true;
      const generation = typeof payload.generation === "number" ? payload.generation : 0;
      const pts = typeof payload.pts === "number" ? payload.pts : 0;
      const rasterWidth = typeof payload.rasterWidth === "number" ? payload.rasterWidth : 0;
      const rasterHeight = typeof payload.rasterHeight === "number" ? payload.rasterHeight : 0;
      if (!data || !codec || generation <= 0 || rasterWidth <= 0 || rasterHeight <= 0) return;
      if (
        active.restarts > 0 &&
        performance.now() - active.lastRestartAt >= restartBudgetRefillMs
      ) {
        active.restarts = 0;
      }
      active.callbacks.onChunk({
        codec,
        data,
        key,
        generation,
        pts,
        rasterWidth,
        rasterHeight,
        pageScale: active.readPageScale(),
      });
      return;
    }
    if (type === "still") {
      const data = toBuffer(payload.data);
      const rasterWidth = typeof payload.rasterWidth === "number" ? payload.rasterWidth : 0;
      const rasterHeight = typeof payload.rasterHeight === "number" ? payload.rasterHeight : 0;
      if (!data || rasterWidth <= 0 || rasterHeight <= 0) return;
      active.callbacks.onStill({
        data,
        rasterWidth,
        rasterHeight,
        pageScale: active.readPageScale(),
      });
      return;
    }
    if (type === "track-ended") {
      if (active.targetWebContents.isDestroyed()) return;
      if (
        active.restarts > 0 &&
        performance.now() - active.lastRestartAt >= restartBudgetRefillMs
      ) {
        active.restarts = 0;
      }
      if (active.restarts < 1) {
        active.restarts += 1;
        active.lastRestartAt = performance.now();
        void this.#startCapture(active).catch(() => {
          if (active.closed) return;
          this.#retireSession(active, false);
          active.callbacks.onFatal("Video capture restart failed.");
        });
        return;
      }
      this.#retireSession(active, false);
      active.callbacks.onFatal("Display capture track ended.");
      return;
    }
    if (type === "fatal") {
      this.#retireSession(active, false);
      active.callbacks.onFatal(
        typeof payload.reason === "string" ? payload.reason : "Hardware video encoder failed.",
      );
    }
  };
}

function toBuffer(value: unknown): Buffer | null {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }
  return null;
}
