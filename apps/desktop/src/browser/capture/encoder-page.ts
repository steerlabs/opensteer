/**
 * Acquires GPU tab capture and transfers its VideoFrame stream and uplink port
 * into a dedicated encoder worker. The page only coordinates capture.
 */
interface MediaStreamTrackProcessorLike {
  readonly readable: ReadableStream<VideoFrame>;
}

declare const MediaStreamTrackProcessor: {
  new (init: { readonly track: MediaStreamTrack }): MediaStreamTrackProcessorLike;
};

interface EncoderBridge {
  sendEvent(event: Record<string, unknown>): void;
}

interface StartPayload {
  readonly type: "start";
  readonly captureId: number;
  readonly stream: number;
  readonly epoch: number;
  readonly maxLongSide: number;
  readonly maxBitrateBps: number;
  readonly maxFps: number;
  readonly config: Record<string, unknown>;
}

type MessagePayload =
  | StartPayload
  | {
      readonly type: "update-config";
      readonly captureId: number;
      readonly epoch: number;
      readonly config: Record<string, unknown>;
    }
  | { readonly type: "still"; readonly captureId: number; readonly jpeg: Uint8Array }
  | { readonly type: "stop"; readonly captureId: number };

interface ActiveSession {
  readonly stream: number;
  readonly mediaStream: MediaStream;
  readonly worker: Worker;
  started: boolean;
}

const bridge = (window as unknown as { opensteerMediaEncoder: EncoderBridge })
  .opensteerMediaEncoder;
const workerUrl = new URL("./worker.js", window.location.href);
const sessions = new Map<number, ActiveSession>();
const pendingStarts = new Map<number, MessagePort>();

function stopMediaTracks(mediaStream: MediaStream | undefined): void {
  for (const track of mediaStream?.getTracks() ?? []) track.stop();
}

function stopSession(captureId: number, reason?: string): void {
  const session = sessions.get(captureId);
  if (!session) return;

  sessions.delete(captureId);
  const { mediaStream, stream, worker, started } = session;
  // Give the worker time to send its final thumbnail before terminating it.
  try {
    worker.postMessage({ type: "stop", captureId });
    setTimeout(() => worker.terminate(), 500);
  } catch {
    worker.terminate();
  }
  stopMediaTracks(mediaStream);

  if (!started) {
    bridge.sendEvent({
      type: "start-failed",
      captureId,
      stream,
      reason: reason ?? "capture-cancelled-during-start",
    });
  } else if (reason !== undefined) {
    bridge.sendEvent({ type: "fatal", captureId, stream, reason });
  }
}

/** Capture at native dimensions and let the worker scale to the viewer's limit. */
function captureConstraints(maxFps: number): MediaTrackConstraints {
  return {
    frameRate: { max: maxFps > 0 ? maxFps : 60 },
    resizeMode: "none",
  } as MediaTrackConstraints;
}

async function handleStart(payload: StartPayload, uplinkPort: MessagePort): Promise<void> {
  const { stream, captureId } = payload;
  if (pendingStarts.has(captureId) || sessions.has(captureId)) {
    uplinkPort.close();
    return;
  }
  pendingStarts.set(captureId, uplinkPort);

  let mediaStream: MediaStream | undefined;
  try {
    mediaStream = await navigator.mediaDevices.getDisplayMedia({
      audio: false,
      video: captureConstraints(payload.maxFps),
    });

    // Only acknowledge cancellation once getDisplayMedia has settled. Main can
    // grant the next request once this capture can no longer ask for a frame.
    if (pendingStarts.get(captureId) !== uplinkPort) {
      throw new Error("capture-cancelled-during-acquire");
    }
    pendingStarts.delete(captureId);

    const track = mediaStream.getVideoTracks()[0];
    if (!track) throw new Error("getDisplayMedia returned no video track");
    const processor = new MediaStreamTrackProcessor({ track });
    const worker = new Worker(workerUrl);
    const session: ActiveSession = { stream, mediaStream, worker, started: false };
    sessions.set(captureId, session);

    track.addEventListener("ended", () => stopSession(captureId, "track-ended"));
    worker.onerror = (error) => stopSession(captureId, error.message || "worker-error");
    worker.onmessageerror = () => stopSession(captureId, "worker-message-error");

    worker.onmessage = (event) => {
      const msg = event.data as {
        type?: unknown;
        captureId?: unknown;
        reason?: unknown;
        owed?: unknown;
        maxFps?: unknown;
      } | null;
      if (sessions.get(captureId) !== session || msg?.captureId !== captureId) return;
      if (msg.type === "started" && !session.started) {
        session.started = true;
        bridge.sendEvent({ type: "started", captureId, stream });
      } else if (msg.type === "picture" && session.started) {
        bridge.sendEvent({ type: "picture", captureId, stream, owed: msg.owed === true });
      } else if (msg.type === "capture-rate" && typeof msg.maxFps === "number") {
        // Constraints replace the track's whole set, so they are given whole.
        void track.applyConstraints(captureConstraints(msg.maxFps)).catch((error: unknown) => {
          if (sessions.get(captureId) !== session) return;
          bridge.sendEvent({
            type: "diagnostic",
            kind: "constraints-failed",
            captureId,
            stream,
            reason: error instanceof Error ? error.message : String(error),
          });
        });
      } else if (msg.type === "fatal") {
        stopSession(captureId, typeof msg.reason === "string" ? msg.reason : "worker-fatal");
      }
    };

    worker.postMessage({ ...payload, readable: processor.readable, uplinkPort }, [
      processor.readable as unknown as Transferable,
      uplinkPort,
    ]);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    pendingStarts.delete(captureId);
    uplinkPort.close();
    if (sessions.has(captureId)) {
      stopSession(captureId, reason);
    } else {
      stopMediaTracks(mediaStream);
      bridge.sendEvent({ type: "start-failed", captureId, stream, reason });
    }
  }
}

window.addEventListener("message", (event) => {
  if (event.source !== window || event.origin !== window.location.origin) return;
  const data = event.data as { type?: unknown; payload?: MessagePayload } | null;
  if (data?.type !== "opensteer-media-encoder:message") return;
  const message = data.payload;
  if (!message || typeof message !== "object") return;

  const { captureId } = message;
  if (message.type === "start") {
    const uplinkPort = event.ports[0];
    if (uplinkPort) void handleStart(message, uplinkPort);
  } else if (message.type === "stop") {
    const pendingPort = pendingStarts.get(captureId);
    pendingStarts.delete(captureId);
    pendingPort?.close();
    stopSession(captureId);
  } else if (message.type === "update-config" || message.type === "still") {
    const session = sessions.get(captureId);
    if (!session?.started) return;
    try {
      session.worker.postMessage(message);
    } catch (error) {
      stopSession(captureId, error instanceof Error ? error.message : String(error));
    }
  }
});

bridge.sendEvent({ type: "ready" });
