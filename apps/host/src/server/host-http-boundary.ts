import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { FastifyInstance } from "fastify";
import { isLoadedAhead } from "@opensteer/shared/loadedAhead";
import { rejectDuplicateCredentialHeaders } from "../identity/request-credential-headers.js";
import { normalizeHostError } from "./http-errors.js";

function closeRefusedUpgradeSocket(socket: Duplex): void {
  if (socket.destroyed) return;
  socket.on("error", () => undefined);
  if (socket.writableFinished) {
    socket.destroy();
    return;
  }
  socket.once("finish", () => socket.destroy());
  socket.end();
}

/**
 * The request boundary every Host shares, whatever its kind.
 *
 * Install it before registering any plugin: a plugin context that loads first
 * keeps Fastify's default error handler, which echoes exception messages.
 */
export function installHostHttpBoundary(app: FastifyInstance): void {
  // Node detaches a TCP socket from its HTTP parser on `upgrade`. When a hook or route
  // refuses an upgrade through Fastify, the socket cannot carry a second HTTP request:
  // mark the refusal `Connection: close` and end the socket so proxies do not pool it.
  const upgradeSockets = new WeakMap<IncomingMessage, Duplex>();
  app.server.on("upgrade", (request: IncomingMessage, socket: Duplex) => {
    upgradeSockets.set(request, socket);
  });

  // A page of the Home loads when it is opened, never ahead of that.
  app.addHook("onRequest", async (request, reply) => {
    if (isLoadedAhead(request.headers))
      return reply.code(503).header("cache-control", "no-store").send();
  });
  app.addHook("onRequest", async (request) => {
    if (!request.url.startsWith("/v1/rpc/")) await rejectDuplicateCredentialHeaders(request);
  });
  // No response of the Home renders inside a frame, its API, its errors and its pages alike (D2):
  // independent of every browser's gate, an agent's page cannot hold the Home in a frame. A
  // response that names who may frame it (an app the Home frames itself) keeps that policy.
  app.addHook("onSend", async (request, reply, payload) => {
    if (upgradeSockets.has(request.raw)) {
      void reply.header("connection", "close");
      reply.raw.shouldKeepAlive = false;
    }
    const declared = reply.getHeader("content-security-policy");
    const policy = Array.isArray(declared)
      ? declared.join(", ")
      : declared === undefined
        ? ""
        : String(declared);
    if (/frame-ancestors/iu.test(policy)) return payload;
    // Opened as a page, an answer meant for a program is a page of no origin, and no place to act
    // as the person from.
    const data = !policy && /^application\/json/iu.test(String(reply.getHeader("content-type")));
    void reply.header(
      "content-security-policy",
      [
        ...(policy ? [policy] : data ? ["sandbox; default-src 'none'"] : []),
        "frame-ancestors 'none'",
      ].join("; "),
    );
    if (!reply.hasHeader("x-frame-options")) void reply.header("x-frame-options", "DENY");
    return payload;
  });
  app.addHook("onResponse", async (request) => {
    const socket = upgradeSockets.get(request.raw);
    if (!socket) return;
    upgradeSockets.delete(request.raw);
    closeRefusedUpgradeSocket(socket);
  });
  app.setErrorHandler((error, request, reply) => {
    const normalized = normalizeHostError(error);
    if (normalized.status >= 500 && !request.url.startsWith("/media/"))
      request.log.error({ err: error }, "request failed");
    void reply.status(normalized.status).send({ error: normalized.error });
  });
}
