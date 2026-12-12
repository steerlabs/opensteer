/**
 * HTTP to the plugin host on loopback. workerd ends a request's own signal only when the
 * connection under it is reset; an orderly close goes unnoticed until the plugin answers. So a
 * request the Home abandons resets its connection, which is how a caller's cancellation, a
 * deadline or a stopping Home reaches the plugin still working on it.
 */
import { request, type Agent } from "node:http";
import { Readable } from "node:stream";

export type HostBody = string | Uint8Array | ReadableStream<Uint8Array>;

export interface HostHttpRequest {
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: HostBody;
}

const nullBodyStatuses = new Set([204, 205, 304]);

export function hostFetch(
  agent: Agent,
  url: string,
  init: HostHttpRequest,
  signal: AbortSignal,
): Promise<Response> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const target = new URL(url);
    const sized = typeof init.body === "string" || init.body instanceof Uint8Array;
    const outgoing = request({
      agent,
      host: target.hostname,
      port: target.port,
      path: `${target.pathname}${target.search}`,
      method: init.method,
      headers: {
        ...init.headers,
        ...(sized ? { "content-length": String(Buffer.byteLength(init.body as string)) } : {}),
      },
    });
    // Once the answer is read whole, its connection may already carry another request.
    let finished = false;
    const abort = () => {
      if (finished) return;
      if (outgoing.socket && !outgoing.socket.destroyed) outgoing.socket.resetAndDestroy();
      outgoing.destroy(signal.reason instanceof Error ? signal.reason : undefined);
    };
    signal.addEventListener("abort", abort, { once: true });
    const done = () => {
      finished = true;
      signal.removeEventListener("abort", abort);
    };
    outgoing.once("error", (error) => {
      done();
      reject(error);
    });
    outgoing.once("response", (incoming) => {
      incoming.once("end", done);
      incoming.once("close", done);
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
    const body = init.body;
    if (body === undefined) outgoing.end();
    else if (typeof body === "string" || body instanceof Uint8Array) outgoing.end(body);
    else
      Readable.fromWeb(body as import("node:stream/web").ReadableStream<Uint8Array>).pipe(outgoing);
  });
}
