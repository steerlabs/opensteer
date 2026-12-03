import { hostedAppShareQueryParam, type HostedAppId } from "@opensteer/control-plane-protocol";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import type { Duplex } from "node:stream";
import type { HostedAppAdmittedRequest, HostedAppsStore } from "./store.js";

const edgeAuthHeader = "x-opensteer-edge-auth";
const shareCookieSecureName = "__Host-opensteer-app-share";
const shareCookiePlainName = "opensteer-app-share";
const rateLimitWindowMs = 60_000;
const generalRateLimitMax = 240;
const redeemRateLimitMax = 30;
const maxTrackedRateBuckets = 20_000;

const hopByHopHeaders = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

interface RateBucket {
  count: number;
  resetAt: number;
}

export interface HostedAppsGatewayOptions {
  readonly store: HostedAppsStore;
  readonly hostedAppsDomain: string;
  readonly secureCookies?: boolean;
  readonly nowMs?: () => number;
}

/**
 * Public wildcard-domain Edge Gateway for cloud-hosted server apps
 * (`https://<appKey>.<hostedAppsDomain>`).
 *
 * Enforces:
 * - Strict subdomain matching on a dedicated hosted-apps registrable domain
 *   (completely isolated from Account/Portal origins).
 * - Pre-DB per-IP sliding-window rate limiting on link redemption and traffic.
 * - `opensteer-share=<accessId>.<mac>` 303 redirect redemption into an HttpOnly
 *   per-origin cookie so share secrets never linger in URLs or Referer headers.
 * - `X-Opensteer-Edge-Auth` injection on every upstream HTTP & WebSocket hop.
 * - Immediate abort of active upstream HTTP streams and WebSockets when access
 *   is revoked or the hosted app is stopped/removed.
 */
export class HostedAppsGateway {
  readonly #store: HostedAppsStore;
  readonly #domainSuffix: string;
  readonly #secureCookies: boolean;
  readonly #nowMs: () => number;
  readonly #generalBuckets = new Map<string, RateBucket>();
  readonly #redeemBuckets = new Map<string, RateBucket>();
  readonly #activeConnections = new Map<HostedAppId, Map<string, Set<() => void>>>();

  constructor(options: HostedAppsGatewayOptions) {
    this.#store = options.store;
    this.#domainSuffix = `.${options.hostedAppsDomain.toLowerCase()}`;
    this.#secureCookies = options.secureCookies ?? true;
    this.#nowMs = options.nowMs ?? (() => Date.now());
  }

  /** Extracts `<appKey>` if the Host header targets `<appKey>.<hostedAppsDomain>`. */
  appKeyFromHost(hostHeader: string | undefined): string | null {
    if (!hostHeader) return null;
    const hostname = stripPort(hostHeader).toLowerCase();
    if (!hostname.endsWith(this.#domainSuffix)) return null;
    const label = hostname.slice(0, hostname.length - this.#domainSuffix.length);
    if (!/^[a-z0-9]{16,48}$/u.test(label)) return null;
    return label;
  }

  matchesHost(hostHeader: string | undefined): boolean {
    return this.appKeyFromHost(hostHeader) !== null;
  }

  /** Immediately aborts every open upstream HTTP stream or WebSocket for an app (or one access entry). */
  disconnectAccess(hostedAppId: HostedAppId, accessId?: string): void {
    const byAccess = this.#activeConnections.get(hostedAppId);
    if (!byAccess) return;
    if (accessId) {
      const closers = byAccess.get(accessId);
      if (!closers) return;
      byAccess.delete(accessId);
      if (byAccess.size === 0) this.#activeConnections.delete(hostedAppId);
      for (const close of closers) close();
      return;
    }
    this.#activeConnections.delete(hostedAppId);
    for (const closers of byAccess.values()) {
      for (const close of closers) close();
    }
  }

  async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const appKey = this.appKeyFromHost(req.headers.host);
    if (!appKey) {
      sendRefusal(res, 404, "Not found");
      return;
    }

    const clientIp = req.socket.remoteAddress ?? "unknown";
    if (!this.#allowRequest(this.#generalBuckets, `${clientIp}:${appKey}`, generalRateLimitMax)) {
      sendRefusal(res, 429, "Too many requests");
      return;
    }

    const rawUrl = req.url ?? "/";
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(rawUrl, `https://${req.headers.host ?? "app.invalid"}`);
    } catch {
      sendRefusal(res, 400, "Bad request");
      return;
    }

    const shareParam = parsedUrl.searchParams.get(hostedAppShareQueryParam);
    if (shareParam !== null) {
      if (!this.#allowRequest(this.#redeemBuckets, `${clientIp}:${appKey}`, redeemRateLimitMax)) {
        sendRefusal(res, 429, "Too many requests");
        return;
      }
      const parsedToken = parseAccessToken(shareParam);
      if (!parsedToken) {
        sendOpaqueForbidden(res);
        return;
      }
      const admitted = await this.#store.admitLink(appKey, parsedToken.accessId, parsedToken.mac);
      if (!admitted) {
        sendOpaqueForbidden(res);
        return;
      }
      parsedUrl.searchParams.delete(hostedAppShareQueryParam);
      const location = `${parsedUrl.pathname}${parsedUrl.search}`;
      res.writeHead(303, {
        location: location || "/",
        "set-cookie": this.#formatShareCookie(admitted),
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        "x-content-type-options": "nosniff",
      });
      res.end();
      return;
    }

    const cookieName = this.#cookieName();
    const cookieToken = readCookieValue(req.headers.cookie, cookieName);
    const parsedCookie = cookieToken ? parseAccessToken(cookieToken) : null;
    if (!parsedCookie) {
      sendOpaqueForbidden(res);
      return;
    }

    const admitted = await this.#store.admitCookie(appKey, parsedCookie.accessId, parsedCookie.mac);
    if (!admitted) {
      sendOpaqueForbidden(res);
      return;
    }

    await this.#proxyHttp(req, res, admitted, cookieName);
  }

  async handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    const appKey = this.appKeyFromHost(req.headers.host);
    if (!appKey) {
      writeSocketHttpError(socket, 404, "Not Found");
      return;
    }
    const clientIp = req.socket.remoteAddress ?? "unknown";
    if (!this.#allowRequest(this.#generalBuckets, `${clientIp}:${appKey}`, generalRateLimitMax)) {
      writeSocketHttpError(socket, 429, "Too Many Requests");
      return;
    }

    const cookieName = this.#cookieName();
    const cookieToken = readCookieValue(req.headers.cookie, cookieName);
    const parsedCookie = cookieToken ? parseAccessToken(cookieToken) : null;
    if (!parsedCookie) {
      writeSocketHttpError(socket, 403, "Forbidden");
      return;
    }

    const admitted = await this.#store.admitCookie(appKey, parsedCookie.accessId, parsedCookie.mac);
    if (!admitted) {
      writeSocketHttpError(socket, 403, "Forbidden");
      return;
    }

    this.#proxyWebSocket(req, socket, head, admitted, cookieName);
  }

  async #proxyHttp(
    req: IncomingMessage,
    res: ServerResponse,
    admitted: HostedAppAdmittedRequest,
    shareCookieName: string,
  ): Promise<void> {
    const upstreamBase = new URL(admitted.upstreamUrl);
    const requestPath = req.url ?? "/";
    const isHttps = upstreamBase.protocol === "https:";
    const transport = isHttps ? https : http;

    const headers = buildUpstreamHeaders(
      req.headers,
      upstreamBase.host,
      admitted.edgeSecret,
      shareCookieName,
    );

    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        unregister();
        resolve();
      };

      const upstreamReq = transport.request(
        {
          protocol: upstreamBase.protocol,
          hostname: upstreamBase.hostname,
          port: upstreamBase.port || (isHttps ? 443 : 80),
          method: req.method ?? "GET",
          path: requestPath,
          headers,
        },
        (upstreamRes) => {
          const responseHeaders: Record<string, string | string[]> = {};
          for (const [key, value] of Object.entries(upstreamRes.headers)) {
            if (value === undefined) continue;
            const lower = key.toLowerCase();
            if (hopByHopHeaders.has(lower)) continue;
            responseHeaders[key] = value;
          }
          responseHeaders["x-content-type-options"] ??= "nosniff";
          responseHeaders["referrer-policy"] ??= "same-origin";

          res.writeHead(upstreamRes.statusCode ?? 502, responseHeaders);
          upstreamRes.pipe(res);
          upstreamRes.once("end", done);
          upstreamRes.once("error", () => {
            if (!res.writableEnded) res.destroy();
            done();
          });
        },
      );

      const abortAll = () => {
        upstreamReq.destroy();
        if (!res.writableEnded) res.destroy();
        done();
      };
      const unregister = this.#trackConnection(admitted.hostedAppId, admitted.accessId, abortAll);

      upstreamReq.once("error", () => {
        if (!res.headersSent) {
          sendRefusal(res, 502, "App unavailable");
        } else if (!res.writableEnded) {
          res.destroy();
        }
        done();
      });

      res.once("close", () => {
        if (!res.writableEnded) upstreamReq.destroy();
        done();
      });

      req.pipe(upstreamReq);
    });
  }

  #proxyWebSocket(
    req: IncomingMessage,
    clientSocket: Duplex,
    head: Buffer,
    admitted: HostedAppAdmittedRequest,
    shareCookieName: string,
  ): void {
    const upstreamBase = new URL(admitted.upstreamUrl);
    const isHttps = upstreamBase.protocol === "https:";
    const port = Number(upstreamBase.port || (isHttps ? 443 : 80));

    const upstreamSocket = isHttps
      ? tls.connect({
          host: upstreamBase.hostname,
          port,
          servername: upstreamBase.hostname,
        })
      : net.connect({
          host: upstreamBase.hostname,
          port,
        });

    let closed = false;
    const closeBoth = () => {
      if (closed) return;
      closed = true;
      unregister();
      clientSocket.destroy();
      upstreamSocket.destroy();
    };
    const unregister = this.#trackConnection(admitted.hostedAppId, admitted.accessId, closeBoth);

    upstreamSocket.once("error", () => {
      if (!clientSocket.destroyed) {
        writeSocketHttpError(clientSocket, 502, "Bad Gateway");
      }
      closeBoth();
    });
    clientSocket.once("error", closeBoth);
    clientSocket.once("close", closeBoth);
    upstreamSocket.once("close", closeBoth);

    const onConnect = () => {
      const headers = buildUpstreamHeaders(
        req.headers,
        upstreamBase.host,
        admitted.edgeSecret,
        shareCookieName,
        true,
      );
      const lines = [`${req.method ?? "GET"} ${req.url ?? "/"} HTTP/1.1`];
      for (const [key, value] of Object.entries(headers)) {
        if (Array.isArray(value)) {
          for (const item of value) lines.push(`${key}: ${item}`);
        } else {
          lines.push(`${key}: ${value}`);
        }
      }
      lines.push("", "");
      upstreamSocket.write(lines.join("\r\n"));
      if (head.byteLength > 0) upstreamSocket.write(head);
      upstreamSocket.pipe(clientSocket);
      clientSocket.pipe(upstreamSocket);
    };

    if (isHttps) {
      upstreamSocket.once("secureConnect", onConnect);
    } else {
      upstreamSocket.once("connect", onConnect);
    }
  }

  #trackConnection(hostedAppId: HostedAppId, accessId: string, close: () => void): () => void {
    let byAccess = this.#activeConnections.get(hostedAppId);
    if (!byAccess) {
      byAccess = new Map();
      this.#activeConnections.set(hostedAppId, byAccess);
    }
    let closers = byAccess.get(accessId);
    if (!closers) {
      closers = new Set();
      byAccess.set(accessId, closers);
    }
    closers.add(close);
    return () => {
      closers?.delete(close);
      if (closers && closers.size === 0) {
        byAccess?.delete(accessId);
        if (byAccess && byAccess.size === 0) {
          this.#activeConnections.delete(hostedAppId);
        }
      }
    };
  }

  #cookieName(): string {
    return this.#secureCookies ? shareCookieSecureName : shareCookiePlainName;
  }

  #formatShareCookie(admitted: HostedAppAdmittedRequest): string {
    const parts = [
      `${this.#cookieName()}=${admitted.cookieValue}`,
      "Path=/",
      "HttpOnly",
      "SameSite=Lax",
    ];
    if (this.#secureCookies) parts.push("Secure");
    if (admitted.expiresAt) {
      const remainingSeconds = Math.max(
        1,
        Math.floor((admitted.expiresAt.getTime() - this.#nowMs()) / 1_000),
      );
      parts.push(`Max-Age=${remainingSeconds}`);
    }
    return parts.join("; ");
  }

  #allowRequest(buckets: Map<string, RateBucket>, key: string, maxRequests: number): boolean {
    const now = this.#nowMs();
    const existing = buckets.get(key);
    if (!existing || existing.resetAt <= now) {
      if (buckets.size >= maxTrackedRateBuckets) {
        for (const [bucketKey, bucket] of buckets) {
          if (bucket.resetAt <= now) buckets.delete(bucketKey);
        }
        if (buckets.size >= maxTrackedRateBuckets) {
          buckets.clear();
        }
      }
      buckets.set(key, { count: 1, resetAt: now + rateLimitWindowMs });
      return true;
    }
    existing.count += 1;
    return existing.count <= maxRequests;
  }
}

function buildUpstreamHeaders(
  incoming: IncomingMessage["headers"],
  upstreamHost: string,
  edgeSecret: string,
  shareCookieName: string,
  preserveUpgrade = false,
): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [key, value] of Object.entries(incoming)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (lower.startsWith("x-opensteer-")) continue;
    if (!preserveUpgrade && hopByHopHeaders.has(lower)) continue;
    if (lower === "host") continue;
    if (lower === "cookie") {
      const raw = Array.isArray(value) ? value.join("; ") : value;
      const filtered = stripCookie(raw, shareCookieName);
      if (filtered) out.cookie = filtered;
      continue;
    }
    out[lower] = value;
  }
  out.host = upstreamHost;
  out[edgeAuthHeader] = edgeSecret;
  return out;
}

function stripPort(hostHeader: string): string {
  const trimmed = hostHeader.trim();
  if (trimmed.startsWith("[")) {
    const end = trimmed.indexOf("]");
    return end >= 0 ? trimmed.slice(0, end + 1) : trimmed;
  }
  const colon = trimmed.indexOf(":");
  return colon >= 0 ? trimmed.slice(0, colon) : trimmed;
}

function parseAccessToken(raw: string): { readonly accessId: string; readonly mac: string } | null {
  const dot = raw.indexOf(".");
  if (dot <= 0 || dot >= raw.length - 1) return null;
  const accessId = raw.slice(0, dot);
  const mac = raw.slice(dot + 1);
  if (!/^[0-9a-f-]{36}$/iu.test(accessId)) return null;
  if (!/^[A-Za-z0-9_-]{32,128}$/u.test(mac)) return null;
  return { accessId, mac };
}

function readCookieValue(cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    if (trimmed.slice(0, eq) === name) {
      return trimmed.slice(eq + 1);
    }
  }
  return null;
}

function stripCookie(cookieHeader: string, nameToStrip: string): string {
  const kept: string[] = [];
  for (const part of cookieHeader.split(";")) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    if (trimmed.slice(0, eq) === nameToStrip) continue;
    kept.push(trimmed);
  }
  return kept.join("; ");
}

function sendOpaqueForbidden(res: ServerResponse): void {
  sendRefusal(res, 403, "This link isn't active.");
}

function sendRefusal(res: ServerResponse, status: number, message: string): void {
  const body = `${message}\n`;
  res.writeHead(status, {
    "content-type": "text/plain; charset=utf-8",
    "content-length": Buffer.byteLength(body, "utf8"),
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
  });
  res.end(body);
}

function writeSocketHttpError(socket: Duplex, status: number, reason: string): void {
  if (!socket.writable) {
    socket.destroy();
    return;
  }
  socket.end(
    `HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\nCache-Control: no-store\r\n\r\n`,
  );
}
