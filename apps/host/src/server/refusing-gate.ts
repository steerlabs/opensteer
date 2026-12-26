import { STATUS_CODES, type IncomingMessage, type Server } from "node:http";
import type { Duplex } from "node:stream";
import type { FastifyReply, FastifyRequest } from "fastify";

/** Why a Host answers nothing: it moved (`installSupersededGate`), or waits for its company. */
export interface GateRefusal {
  readonly code: string;
  readonly message: string;
  readonly reason?: string | undefined;
  readonly retryable: false;
}

/** An app's RPC reads its own envelope; everything else the Host's plain error. */
export const refuseRequest = (request: FastifyRequest, reply: FastifyReply, error: GateRefusal) =>
  reply
    .code(409)
    .header("cache-control", "no-store")
    .send(request.url.startsWith("/v1/rpc/") ? { error, ok: false } : { error });

/**
 * The same for WebSockets, as the outermost `upgrade` listener: the media viewer, phone and display
 * streams, shell streams and app sockets take their upgrades on the Node server, beside Fastify's
 * `onRequest` hook, so the hook alone would let them through. `refusal` answers null for one that
 * goes on to the listeners there were.
 */
export function installUpgradeGate(
  server: Server,
  refusal: (request: IncomingMessage, socket: Duplex) => GateRefusal | null,
): void {
  const inherited = server.listeners("upgrade") as ((...args: unknown[]) => void)[];
  server.removeAllListeners("upgrade");
  server.on("upgrade", (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    const error = refusal(request, socket);
    if (!error) {
      for (const listener of inherited) listener.call(server, request, socket, head);
      return;
    }
    socket.on("error", () => undefined);
    const body = JSON.stringify({ error });
    if (!socket.writable) return void socket.destroy();
    socket.end(
      `HTTP/1.1 409 ${STATUS_CODES[409]}\r\nCache-Control: no-store\r\nConnection: close\r\n` +
        `Content-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
    );
  });
}
