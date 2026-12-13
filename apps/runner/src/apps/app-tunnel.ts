import { once } from "node:events";
import { connect } from "node:net";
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
  const abort = () => ws.terminate();
  signal.addEventListener("abort", abort, { once: true });
  try {
    await once(ws, "open", { signal: AbortSignal.any([signal, setupSignal]) });
    const tcp = connect({ host: "127.0.0.1", port, signal });
    const connected = once(tcp, "connect", { signal: AbortSignal.any([signal, setupSignal]) });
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
