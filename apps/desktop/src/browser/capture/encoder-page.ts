/**
 * Minimal main-thread coordinator inside the warm hidden Electron encoder window.
 *
 * Acquires Chromium's GPU tab capture (`getDisplayMedia`), attaches a
 * `MediaStreamTrackProcessor`, and immediately transfers both the
 * `ReadableStream<VideoFrame>` and the handle-bound `MessagePort` into a
 * dedicated Web Worker per stream. Zero video frames ever execute on this thread.
 */

interface MediaStreamTrackProcessorLike {
  readonly readable: ReadableStream<VideoFrame>;
}

declare const MediaStreamTrackProcessor: {
  new (init: { readonly track: MediaStreamTrack }): MediaStreamTrackProcessorLike;
};

interface EncoderBridge {
  onCommand(listener: (command: CommandPayload) => void): void;
  sendEvent(event: Record<string, unknown>): void;
}

interface StartPayload {
  readonly attemptId: number;
  readonly stream: number;
  readonly epoch: number;
  readonly maxLongSide: number;
  readonly maxBitrateBps: number;
  readonly maxFps: number;
  readonly config: Record<string, unknown>;
}

type CommandPayload =
  | {
      readonly type: "update-config";
      readonly stream: number;
      readonly epoch: number;
      readonly config: Record<string, unknown>;
    }
  | { readonly type: "still"; readonly stream: number; readonly jpeg: Uint8Array }
  | { readonly type: "stop"; readonly stream: number; readonly attemptId?: number };

interface ActiveSession {
  readonly attemptId: number;
  readonly stream: number;
  readonly mediaStream: MediaStream;
  readonly track: MediaStreamTrack;
  readonly worker: Worker;
  stopped: boolean;
}

const bridge = (window as unknown as { opensteerMediaEncoder: EncoderBridge })
  .opensteerMediaEncoder;
const workerUrl = new URL("./worker.js", window.location.href);
const sessions = new Map<number, ActiveSession>();
/** Tracks the active start attempt per stream so a `stop` during `getDisplayMedia` cancels cleanly. */
const activeAttemptByStream = new Map<number, number>();
/** Highest `attemptId` already stopped per stream so a `stop` over IPC can never be overtaken by an older `start` over `window.postMessage`. */
const stoppedThroughAttemptByStream = new Map<number, number>();
const maxStoppedThroughEntries = 64;

function recordStoppedAttempt(stream: number, maxAttemptId: number): void {
  const prev = stoppedThroughAttemptByStream.get(stream) ?? 0;
  if (maxAttemptId <= prev) return;
  // Re-insert so Map iteration order tracks most-recently-stopped streams for bounded FIFO pruning.
  stoppedThroughAttemptByStream.delete(stream);
  stoppedThroughAttemptByStream.set(stream, maxAttemptId);
  while (stoppedThroughAttemptByStream.size > maxStoppedThroughEntries) {
    const oldest = stoppedThroughAttemptByStream.keys().next().value;
    if (oldest === undefined) break;
    stoppedThroughAttemptByStream.delete(oldest);
  }
}

function stopMediaTracks(mediaStream: MediaStream | null): void {
  if (!mediaStream) return;
  for (const t of mediaStream.getTracks()) {
    try {
      t.stop();
    } catch {
      // Ignore.
    }
  }
}

function stopSession(stream: number, maxAttemptId?: number): void {
  if (maxAttemptId !== undefined) {
    recordStoppedAttempt(stream, maxAttemptId);
    const activeAttempt = activeAttemptByStream.get(stream);
    if (activeAttempt !== undefined && activeAttempt <= maxAttemptId) {
      activeAttemptByStream.delete(stream);
    }
  } else {
    activeAttemptByStream.delete(stream);
  }
  const session = sessions.get(stream);
  if (!session || session.stopped) return;
  if (maxAttemptId !== undefined && session.attemptId > maxAttemptId) return;
  session.stopped = true;
  sessions.delete(stream);
  try {
    session.worker.postMessage({ type: "stop" });
  } catch {
    // Ignore.
  }
  setTimeout(() => {
    try {
      session.worker.terminate();
    } catch {
      // Ignore.
    }
  }, 500);
  try {
    session.track.stop();
  } catch {
    // Ignore.
  }
  stopMediaTracks(session.mediaStream);
}

/**
 * Capture full native WebContents dimensions without an artificial pixel ceiling so 5K/6K Retina
 * windows never fail or get cropped; `encoder-worker.ts` scales cleanly down to the viewer's
 * `maxLongSide`. Capture never makes more frames than the stream may send.
 */
function captureConstraints(maxFps: number): MediaTrackConstraints {
  return {
    frameRate: { max: maxFps > 0 ? maxFps : 60 },
    resizeMode: "none",
  } as MediaTrackConstraints;
}

function handleStart(payload: StartPayload, uplinkPort: MessagePort): void {
  const { stream, attemptId } = payload;
  if (attemptId <= (stoppedThroughAttemptByStream.get(stream) ?? 0)) {
    try {
      uplinkPort.close();
    } catch {
      // Ignore.
    }
    bridge.sendEvent({
      type: "start-failed",
      attemptId,
      stream,
      reason: "capture-cancelled-before-start",
    });
    return;
  }
  stopSession(stream, attemptId - 1);
  activeAttemptByStream.set(stream, attemptId);

  void (async () => {
    let mediaStream: MediaStream | null = null;
    try {
      mediaStream = await navigator.mediaDevices.getDisplayMedia({
        audio: false,
        video: captureConstraints(payload.maxFps),
      });

      // If `stop` or a newer `start` arrived while `getDisplayMedia` was pending, cancel cleanly.
      if (activeAttemptByStream.get(stream) !== attemptId) {
        stopMediaTracks(mediaStream);
        try {
          uplinkPort.close();
        } catch {
          // Ignore.
        }
        bridge.sendEvent({
          type: "start-failed",
          attemptId,
          stream,
          reason: "capture-cancelled-during-acquire",
        });
        return;
      }

      const track = mediaStream.getVideoTracks()[0];
      if (!track) throw new Error("getDisplayMedia returned no video track");
      const processor = new MediaStreamTrackProcessor({ track });
      const worker = new Worker(workerUrl);
      const session: ActiveSession = {
        attemptId,
        stream,
        mediaStream,
        track,
        worker,
        stopped: false,
      };
      sessions.set(stream, session);

      track.addEventListener("ended", () => {
        if (session.stopped) return;
        stopSession(stream, attemptId);
        bridge.sendEvent({ type: "fatal", attemptId, stream, reason: "track-ended" });
      });

      worker.onmessage = (event) => {
        if (session.stopped) return;
        const msg = event.data as {
          type?: unknown;
          reason?: unknown;
          owed?: unknown;
          maxFps?: unknown;
        };
        if (msg?.type === "picture") {
          bridge.sendEvent({ type: "picture", attemptId, stream, owed: msg.owed === true });
        } else if (msg?.type === "capture-rate" && typeof msg.maxFps === "number") {
          // Constraints replace the track's whole set, so they are given whole.
          track.applyConstraints(captureConstraints(msg.maxFps)).catch(() => undefined);
        } else if (msg?.type === "fatal") {
          stopSession(stream, attemptId);
          bridge.sendEvent({
            type: "fatal",
            attemptId,
            stream,
            reason: typeof msg.reason === "string" ? msg.reason : "worker-fatal",
          });
        }
      };
      worker.onerror = (err) => {
        if (session.stopped) return;
        stopSession(stream, attemptId);
        bridge.sendEvent({
          type: "fatal",
          attemptId,
          stream,
          reason: err.message || "worker-error",
        });
      };

      worker.postMessage(
        {
          type: "start",
          stream: payload.stream,
          epoch: payload.epoch,
          maxLongSide: payload.maxLongSide,
          maxBitrateBps: payload.maxBitrateBps,
          maxFps: payload.maxFps,
          config: payload.config,
          readable: processor.readable,
          uplinkPort,
        },
        [processor.readable as unknown as Transferable, uplinkPort],
      );
      bridge.sendEvent({ type: "started", attemptId, stream });
    } catch (error) {
      stopMediaTracks(mediaStream);
      try {
        uplinkPort.close();
      } catch {
        // Ignore.
      }
      bridge.sendEvent({
        type: "start-failed",
        attemptId,
        stream,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  })();
}

window.addEventListener("message", (event) => {
  if (event.source !== window || event.origin !== window.location.origin) return;
  const data = event.data as { type?: unknown; payload?: unknown } | null;
  if (!data || data.type !== "opensteer-media-encoder:start") return;
  const uplinkPort = event.ports[0];
  if (!uplinkPort || !data.payload || typeof data.payload !== "object") return;
  handleStart(data.payload as StartPayload, uplinkPort);
});

bridge.onCommand((command) => {
  if (!command || typeof command !== "object") return;
  if (command.type === "update-config") {
    const session = sessions.get(command.stream);
    if (session && !session.stopped) {
      session.worker.postMessage({
        type: "update-config",
        epoch: command.epoch,
        config: command.config,
      });
    }
  } else if (command.type === "still") {
    const session = sessions.get(command.stream);
    if (session && !session.stopped) {
      session.worker.postMessage({ type: "still", jpeg: command.jpeg });
    }
  } else if (command.type === "stop") {
    stopSession(command.stream, command.attemptId);
  }
});

bridge.sendEvent({ type: "ready" });
