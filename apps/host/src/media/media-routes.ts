/**
 * Host WebSocket routes for the dedicated binary media plane:
 * - `GET /v1/media` — authenticated Viewer multiplexed binary media link
 *   (enforces hard session expiration + periodic 5 s session & viewer re-authorization)
 * - `GET /internal/v1/media` — signed single-use Runner media uplink
 */

import type { FastifyInstance } from "fastify";
import type { IncomingMessage } from "node:http";
import { STATUS_CODES } from "node:http";
import type { Duplex } from "node:stream";
import { OpensteerError } from "@opensteer/core";
import { MEDIA_MAX_MESSAGE_BYTES } from "@opensteer/media";
import { WebSocketServer, type WebSocket } from "ws";
import { normalizeHostError } from "../server/http-errors.js";
import { hostInternalRoutePaths } from "../server/internal-routes.js";
import { canonicalRequestPathname } from "../server/runner-ingress.js";
import { scheduleWebSocketExpiration } from "../server/websocket-liveness.js";
import { mediaCloseCodes, type MediaHub } from "./media-hub.js";

type UpgradeListener = (request: IncomingMessage, socket: Duplex, head: Buffer) => void;
const authRecheckIntervalMs = 5_000;
const viewerMaxPayloadBytes = 64 * 1_024;

export interface MediaRoutesAuthenticator {
  authenticateSession(
    headers: IncomingMessage["headers"],
    options?: { readonly mutation?: boolean },
  ): Promise<{
    readonly id: string;
    readonly user: { readonly id: import("@opensteer/core").UserId };
    readonly expiresAt?: string;
    readonly absoluteExpiresAt?: string;
  }>;
}

export function registerMediaRoutes(
  app: FastifyInstance,
  options: {
    readonly hub: MediaHub;
    readonly authenticator: MediaRoutesAuthenticator;
  },
): void {
  const viewerSockets = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    maxPayload: viewerMaxPayloadBytes,
  });
  const uplinkSockets = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    maxPayload: MEDIA_MAX_MESSAGE_BYTES,
  });

  const inherited = app.server.listeners("upgrade") as UpgradeListener[];
  app.server.removeAllListeners("upgrade");
  app.server.on("upgrade", (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    const pathname = canonicalRequestPathname(request.url);
    if (pathname === undefined) {
      socket.destroy();
      return;
    }

    const isViewer = pathname === "/v1/media";
    const isUplink = pathname === hostInternalRoutePaths.mediaUplink;
    if (request.method !== "GET" || (!isViewer && !isUplink)) {
      for (const listener of inherited) listener.call(app.server, request, socket, head);
      return;
    }

    socket.on("error", () => undefined);
    const refuse = (error: unknown) => {
      const failure = normalizeHostError(error);
      const bytes = Buffer.from(JSON.stringify({ error: failure.error }));
      if (!socket.destroyed && socket.writable) {
        socket.end(
          `HTTP/1.1 ${failure.status} ${STATUS_CODES[failure.status]}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: ${bytes.byteLength}\r\n\r\n${bytes.toString()}`,
        );
      }
    };

    if (isViewer) {
      void (async () => {
        const session = await options.authenticator.authenticateSession(request.headers, {
          mutation: true,
        });
        if (socket.destroyed || !socket.writable) return;
        viewerSockets.handleUpgrade(request, socket, head, (client: WebSocket) => {
          client.on("error", () => undefined);
          options.hub.attachViewerSocket(client, {
            userId: session.user.id,
            authSessionId: session.id,
          });

          // Enforce login expiration & periodic revocation/ownership re-checks while connected.
          const expiresAtMs = session.expiresAt ? Date.parse(session.expiresAt) : Number.NaN;
          const absoluteExpiresAtMs = session.absoluteExpiresAt
            ? Date.parse(session.absoluteExpiresAt)
            : Number.NaN;
          const deadlineMs =
            Number.isFinite(expiresAtMs) && Number.isFinite(absoluteExpiresAtMs)
              ? Math.min(expiresAtMs, absoluteExpiresAtMs)
              : Number.isFinite(expiresAtMs)
                ? expiresAtMs
                : Number.isFinite(absoluteExpiresAtMs)
                  ? absoluteExpiresAtMs
                  : null;
          const cancelExpiry =
            deadlineMs !== null
              ? scheduleWebSocketExpiration(deadlineMs, () => {
                  if (
                    client.readyState === client.OPEN ||
                    client.readyState === client.CONNECTING
                  ) {
                    client.close(mediaCloseCodes.loginEnded, "Media login expired");
                  }
                })
              : () => undefined;

          let checking = false;
          const recheck = setInterval(() => {
            if (checking || client.readyState !== client.OPEN) return;
            checking = true;
            void (async () => {
              const current = await options.authenticator.authenticateSession(request.headers, {
                mutation: true,
              });
              if (current.id !== session.id || current.user.id !== session.user.id) {
                throw new OpensteerError({ code: "unauthorized", message: "Login ended" });
              }
              await options.hub.reauthorizeViewer(client);
            })()
              .catch((error: unknown) => {
                const code =
                  error instanceof OpensteerError && error.code === "unauthorized"
                    ? mediaCloseCodes.loginEnded
                    : error instanceof OpensteerError && error.code === "forbidden"
                      ? mediaCloseCodes.accessEnded
                      : mediaCloseCodes.tryAgain;
                if (client.readyState === client.OPEN || client.readyState === client.CONNECTING) {
                  client.close(code, "Media authorization ended");
                }
              })
              .finally(() => {
                checking = false;
              });
          }, authRecheckIntervalMs);
          recheck.unref();

          const cleanup = () => {
            cancelExpiry();
            clearInterval(recheck);
          };
          client.once("close", cleanup);
          client.once("error", cleanup);
        });
      })().catch(refuse);
      return;
    }

    // Runner media uplink: claim single-use ticket atomically before upgrade.
    let claims: ReturnType<MediaHub["claimUplinkTicket"]> | undefined;
    let upgraded = false;
    const failed = () => {
      if (claims && !upgraded) options.hub.failUplinkTicket(claims);
    };
    try {
      const match = /^Bearer ([^\s]+)$/i.exec(request.headers.authorization ?? "");
      if (!match?.[1]) {
        throw new OpensteerError({
          code: "unauthorized",
          message: "A media uplink ticket is required.",
        });
      }
      claims = options.hub.claimUplinkTicket(match[1]);
      socket.once("close", failed);
      socket.once("error", failed);
      uplinkSockets.handleUpgrade(request, socket, head, (data: WebSocket) => {
        upgraded = true;
        socket.removeListener("close", failed);
        socket.removeListener("error", failed);
        data.on("error", () => undefined);
        options.hub.attachUplinkSocket(claims!, data);
      });
      failed();
    } catch (error) {
      failed();
      refuse(error);
    }
  });

  app.addHook("preClose", async () => {
    options.hub.close();
    for (const client of [...viewerSockets.clients, ...uplinkSockets.clients]) {
      client.close(mediaCloseCodes.hostShutdown, "Host stopping");
    }
  });
}
