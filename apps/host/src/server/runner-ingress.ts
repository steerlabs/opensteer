import type { FastifyInstance } from "fastify";
import { STATUS_CODES, type IncomingHttpHeaders, type IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { connectionCredentialPrefix } from "../mcp/connections/index.js";
import { hostInternalRoutePaths } from "./internal-routes.js";

const browserSourceRoutes: ReadonlySet<string> = new Set([
  hostInternalRoutePaths.browserSourcePair,
  hostInternalRoutePaths.browserSourcePairChallenge,
  hostInternalRoutePaths.browserSourceConnect,
]);

const connectedAgentBearerPrefix = `Bearer ${connectionCredentialPrefix}`;

const refusedOriginMessage = "Browser Origin header is not allowed on internal Runner routes.";

export type RunnerIngressOriginDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly status: 403; readonly message: string };

type UpgradeListener = (request: IncomingMessage, socket: Duplex, head: Buffer) => void;

function extractPathname(rawUrl: string | undefined): string {
  const url = rawUrl ?? "";
  const queryIndex = url.indexOf("?");
  return queryIndex === -1 ? url : url.slice(0, queryIndex);
}

function isRunnerIngressPath(pathname: string): boolean {
  return (
    pathname.startsWith("/internal/v1/") ||
    pathname === "/v1/runner/attachments" ||
    pathname.startsWith("/v1/runner/attachments/") ||
    pathname.startsWith("/v1/runner/file-transfers/")
  );
}

function isChromeExtensionOrigin(origin: string | readonly string[]): boolean {
  return (
    typeof origin === "string" && origin.startsWith("chrome-extension://") && !/[\s,]/u.test(origin)
  );
}

function hasConnectedAgentBearer(headers: IncomingHttpHeaders): boolean {
  return (
    typeof headers.authorization === "string" &&
    headers.authorization.startsWith(connectedAgentBearerPrefix)
  );
}

/**
 * Origin-only ingress rule for Runner / internal routes.
 *
 * Runners and native phone clients dial the Host over any transport (loopback,
 * tunnel, Tailscale, LAN) without sending a browser `Origin` header, so `Host`
 * is never checked here. Any request carrying an `Origin` header is refused
 * with 403 unless it matches one of the two explicit carve-outs:
 *  1. Browser-source extension routes with a `chrome-extension://` Origin
 *     (exact extension ID validation remains in `setBrowserSourceExtensionCors`).
 *  2. Connected agents using the legacy `/internal/v1/mcp` route with a
 *     `Bearer ost_mcp_...` credential (handled by `OpensteerMcpService` +
 *     `connectionRequestOrigin`).
 */
export function checkRunnerIngressOrigin(
  pathname: string,
  _method: string,
  headers: IncomingHttpHeaders,
): RunnerIngressOriginDecision {
  if (!isRunnerIngressPath(pathname)) return { allowed: true };
  const origin = headers.origin;
  if (origin === undefined) return { allowed: true };
  if (browserSourceRoutes.has(pathname) && isChromeExtensionOrigin(origin)) {
    return { allowed: true };
  }
  if (pathname === hostInternalRoutePaths.mcp && hasConnectedAgentBearer(headers)) {
    return { allowed: true };
  }
  return {
    allowed: false,
    status: 403,
    message: refusedOriginMessage,
  };
}

/** Enforces the Origin-only ingress rule on Fastify HTTP and `@fastify/websocket` routes. */
export function installRunnerIngressRule(app: FastifyInstance): void {
  app.addHook("onRequest", async (request, reply) => {
    const pathname = extractPathname(request.url);
    const decision = checkRunnerIngressOrigin(pathname, request.method, request.headers);
    if (decision.allowed) return;
    return reply
      .code(decision.status)
      .header("cache-control", "no-store")
      .send({ error: { code: "forbidden", message: decision.message } });
  });
}

/**
 * Wraps raw `http.Server` `upgrade` listeners so custom WebSocket upgrade routes
 * that bypass Fastify's `onRequest` hook (`/internal/v1/media`, `/internal/v1/shell/*`,
 * `/internal/v1/computer-use/display`) enforce the same Origin-only ingress rule.
 */
export function installRunnerIngressUpgradeGuard(app: FastifyInstance): void {
  const server = app.server;
  const inherited = server.listeners("upgrade") as UpgradeListener[];
  server.removeAllListeners("upgrade");
  server.on("upgrade", (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    const pathname = extractPathname(request.url);
    const decision = checkRunnerIngressOrigin(pathname, request.method ?? "GET", request.headers);
    if (!decision.allowed) {
      socket.on("error", () => undefined);
      const body = Buffer.from(
        JSON.stringify({ error: { code: "forbidden", message: decision.message } }),
      );
      if (!socket.destroyed && socket.writable) {
        socket.end(
          `HTTP/1.1 ${decision.status} ${STATUS_CODES[decision.status]}\r\n` +
            `Cache-Control: no-store\r\n` +
            `Connection: close\r\n` +
            `Content-Type: application/json\r\n` +
            `Content-Length: ${body.byteLength}\r\n\r\n` +
            body.toString("utf8"),
        );
      } else {
        socket.destroy();
      }
      return;
    }
    for (const listener of inherited) listener.call(server, request, socket, head);
  });
}
