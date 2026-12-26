import { connectTaskPreview } from "./task-preview.js";
import { once } from "node:events";
import { connect, type Socket } from "node:net";
import { pipeline } from "node:stream";
import { createWebSocketStream } from "ws";
import type { HostTransport } from "@opensteer/runner-client";
import { appTunnelMaxFrameBytes, hostInternalRoutePaths } from "@opensteer/protocol";

/** One HTTP exchange; HTTP framing, rather than upload EOF, ends the response. */
export async function openAppTunnel(
  hostTransport: HostTransport,
  ticket: string,
  port: number,
  signal: AbortSignal,
  setupSignal: AbortSignal,
  kind: "app" | "preview" = "app",
): Promise<{ readonly done: Promise<void> }> {
  signal.throwIfAborted();
  const path = `${hostInternalRoutePaths.appTunnel}?ticket=${encodeURIComponent(ticket)}`;
  const ws = hostTransport.webSocket(path, {
    maxPayload: appTunnelMaxFrameBytes,
    handshakeTimeout: 30_000,
  });
  // Ending a CONNECTING socket emits an error asynchronously, after the wait for "open" has
  // stopped listening: unheard, it would end the Runner. Keep an owner for that event; the wait
  // for "open" and the pipeline still see every transport failure.
  ws.on("error", () => undefined);
  let plugin: Socket | undefined;
  // Ending the WebSocket only half-closes the plugin's socket. `connect` could take the signal, but
  // Node leaves its listener there, which would hold every finished tunnel until the Home's
  // connection ends.
  const abort = () => {
    ws.terminate();
    plugin?.destroy();
  };
  signal.addEventListener("abort", abort, { once: true });
  try {
    await once(ws, "open", { signal: AbortSignal.any([signal, setupSignal]) });
    const setup = AbortSignal.any([signal, setupSignal]);
    const tcp =
      kind === "preview"
        ? await connectTaskPreview(port, Number(hostTransport.origin.port), setup)
        : connect({ host: "127.0.0.1", port });
    plugin = tcp;
    const connected = kind === "preview" ? undefined : once(tcp, "connect", { signal: setup });
    const stream = createWebSocketStream(ws, { highWaterMark: 16 * 1_024 });
    const done = new Promise<void>((resolve) => {
      pipeline(stream, tcp, stream, () => {
        signal.removeEventListener("abort", abort);
        ws.terminate();
        resolve();
      });
    });
    try {
      await connected;
    } catch (error) {
      stream.destroy();
      await done;
      throw error;
    }
    return { done };
  } catch (error) {
    signal.removeEventListener("abort", abort);
    ws.terminate();
    throw error;
  }
}
