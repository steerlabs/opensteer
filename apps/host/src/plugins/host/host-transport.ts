/**
 * HTTP to the plugin host on loopback. workerd ends a request's own signal only when the
 * connection under it is reset. An orderly close goes unnoticed until the plugin answers.
 */
import { once } from "node:events";
import { request, type IncomingMessage } from "node:http";
import { createConnection } from "node:net";
import { Readable } from "node:stream";

export type HostBody = string | Uint8Array | ReadableStream<Uint8Array>;

export interface HostHttpRequest {
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: HostBody;
}

/** Only failures before handing the connection to HTTP prove no request was sent. */
export class HostConnectionError extends Error {}

const nullBodyStatuses = new Set([204, 205, 304]);

export async function hostFetch(
  url: string,
  init: HostHttpRequest,
  signal: AbortSignal,
  lost?: AbortSignal,
): Promise<Response> {
  // HTTP queues writes even on a connecting socket, so bytesWritten can include bytes
  // that never left the Home. Connect a fresh socket before submitting anything to HTTP.
  const target = new URL(url);
  const connecting = lost ? AbortSignal.any([signal, lost]) : signal;
  if (connecting.aborted)
    throw new HostConnectionError("The plugin host connection was cancelled", {
      cause: connecting.reason,
    });
  const socket = createConnection({ host: target.hostname, port: Number(target.port) });
  try {
    await once(socket, "connect", { signal: connecting });
    connecting.throwIfAborted();
  } catch (cause) {
    socket.destroy();
    throw new HostConnectionError("The plugin host was not listening", { cause });
  }

  // The process exit notification can overtake its last response in the kernel's
  // receive buffer. Once sent, let HTTP read to completion or detect truncation.
  return new Promise<Response>((resolve, reject) => {
    const body = init.body;
    const sized = typeof body === "string" || body instanceof Uint8Array;
    const outgoing = request(target, {
      createConnection: () => socket,
      method: init.method,
      headers: {
        ...init.headers,
        ...(sized ? { "content-length": String(Buffer.byteLength(body)) } : {}),
      },
    });
    let response: IncomingMessage | undefined;
    const abort = () => {
      if (!response?.complete && !socket.destroyed) socket.resetAndDestroy();
    };
    signal.addEventListener("abort", abort, { once: true });
    outgoing.once("close", () => signal.removeEventListener("abort", abort));
    outgoing.once("error", reject);
    outgoing.once("response", (incoming) => {
      response = incoming;
      const headers = new Headers();
      for (const [name, value] of Object.entries(incoming.headers))
        for (const item of Array.isArray(value) ? value : value === undefined ? [] : [value])
          headers.append(name, item);
      const status = incoming.statusCode ?? 502;
      const empty = init.method === "HEAD" || nullBodyStatuses.has(status);
      if (empty) incoming.resume();
      resolve(
        new Response(empty ? null : (Readable.toWeb(incoming) as ReadableStream<Uint8Array>), {
          status,
          statusText: incoming.statusMessage ?? "",
          headers,
        }),
      );
    });
    if (body === undefined) outgoing.end();
    else if (sized) outgoing.end(body);
    else {
      const upload = Readable.fromWeb(body as import("node:stream/web").ReadableStream<Uint8Array>);
      upload.once("error", abort);
      outgoing.once("close", () => upload.destroy());
      outgoing.flushHeaders();
      upload.pipe(outgoing);
    }
  }).catch((error: unknown) => {
    socket.destroy();
    throw error;
  });
}
