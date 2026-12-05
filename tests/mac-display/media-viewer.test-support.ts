import { MediaLinkClient } from "../../packages/client/src/media/media-link-client.js";
import {
  isKeyFrame,
  type MediaFrameHeader,
  type MediaSubscribeTarget,
} from "../../packages/media/src/index.js";
import {
  StreamCanvasDecoder,
  type ViewerSurfaceSnapshot,
} from "../../apps/web/src/media/media-viewer.worker.js";

interface ViewerSink {
  painted(sequence: number, time: number): void;
  received(key: boolean, time: number): void;
  state(snapshot: ViewerSurfaceSnapshot): void;
  keyRequested(): void;
  closed(code: number, reason: string): void;
}

/** Runs the shared viewer in Chromium and timestamps the actual canvas draw. */
export function benchmarkMacViewer(url: string, target: MediaSubscribeTarget, sink: ViewerSink) {
  const link = new MediaLinkClient(
    (callbacks) => {
      const socket = new WebSocket(url);
      socket.binaryType = "arraybuffer";
      socket.onopen = () => callbacks.onOpen();
      socket.onmessage = (event: MessageEvent<ArrayBuffer>) =>
        callbacks.onMessage(new Uint8Array(event.data));
      socket.onclose = (event) => {
        sink.closed(event.code, event.reason);
        callbacks.onClose(event.code, event.reason);
      };
      return {
        get readyState() {
          return socket.readyState === WebSocket.OPEN
            ? "open"
            : socket.readyState === WebSocket.CONNECTING
              ? "connecting"
              : "closed";
        },
        send: (record) => socket.send(record.slice()),
        close: (code, reason) => socket.close(code, reason),
      };
    },
    { maxLongSide: 4096 },
  );

  const element = document.createElement("canvas");
  document.body.append(element);
  const canvas = element.transferControlToOffscreen();
  const context = canvas.getContext("2d", { alpha: false })!;
  let latestDecoded: MediaFrameHeader | undefined;
  const timestamp = () => performance.timeOrigin + performance.now();
  context.drawImage = new Proxy(context.drawImage, {
    apply(draw, receiver, args) {
      Reflect.apply(draw, receiver, args);
      if (latestDecoded && args[0] instanceof VideoFrame) {
        sink.painted(latestDecoded.sequence, timestamp());
        latestDecoded = undefined;
      }
    },
  });
  const decoder = new StreamCanvasDecoder(
    "benchmark",
    canvas,
    sink.state,
    (callbacks, viewLongSide) => {
      const handle = link.subscribe({
        target,
        mode: "watch",
        viewLongSide,
        callbacks: {
          ...callbacks,
          onFrame(header, payload) {
            sink.received(isKeyFrame(header), timestamp());
            callbacks.onFrame?.(header, payload);
          },
        },
      });
      return {
        ...handle,
        get stream() {
          return handle.stream;
        },
        decoded(header) {
          latestDecoded = header;
          handle.decoded(header);
        },
        requestKeyframe() {
          sink.keyRequested();
          handle.requestKeyframe();
        },
      };
    },
    1512,
  );
  return () => {
    decoder.dispose();
    link.dispose();
  };
}
