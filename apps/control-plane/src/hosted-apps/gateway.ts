import { hostedAppShareQueryParam, type HostedAppId } from "@opensteer/control-plane-protocol";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import type { Duplex } from "node:stream";
import { hostedAppEdgeAuthHeader as edgeAuthHeader } from "./fly-runtime.js";
import type { HostedAppAdmittedRequest, HostedAppsStore } from "./store.js";

const shareCookieSecureName = "__Host-opensteer-app-share";
const shareCookiePlainName = "opensteer-app-share";
const rateLimitWindowMs = 60_000;
const generalRateLimitMax = 240;
const redeemRateLimitMax = 30;
const maxTrackedRateBuckets = 20_000;
const defaultLivenessRecheckIntervalMs = 5_000;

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
  /** Interval for batched DB liveness rechecks on open streams/WebSockets across replicas (default 5s). */
  readonly livenessRecheckIntervalMs?: number;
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
 * - Race-free revocation and batched cross-replica liveness rechecks so active
 *   HTTP streams and WebSockets terminate on revoke or removal.
 * - A valid link to an app with nothing live gets a page that says so (and reloads itself while
 *   the first deploy runs); only invalid links get the opaque refusal.
 */
export class HostedAppsGateway {
  readonly #store: HostedAppsStore;
  readonly #domain: string;
  readonly #domainSuffix: string;
  readonly #secureCookies: boolean;
  readonly #nowMs: () => number;
  readonly #livenessRecheckIntervalMs: number;
  readonly #generalBuckets = new Map<string, RateBucket>();
  readonly #redeemBuckets = new Map<string, RateBucket>();
  readonly #activeConnections = new Map<HostedAppId, Map<string, Set<() => void>>>();
  readonly #pendingAdmissions = new Map<string, Set<() => void>>();
  #livenessTimer: NodeJS.Timeout | undefined;
  #livenessPass: Promise<void> | undefined;

  constructor(options: HostedAppsGatewayOptions) {
    this.#store = options.store;
    this.#domain = options.hostedAppsDomain.toLowerCase();
    this.#domainSuffix = `.${this.#domain}`;
    this.#secureCookies = options.secureCookies ?? true;
    this.#nowMs = options.nowMs ?? (() => Date.now());
    this.#livenessRecheckIntervalMs =
      options.livenessRecheckIntervalMs ?? defaultLivenessRecheckIntervalMs;
  }

  close(): void {
    if (this.#livenessTimer) {
      clearInterval(this.#livenessTimer);
      this.#livenessTimer = undefined;
    }
    for (const byAccess of this.#activeConnections.values()) {
      for (const closers of byAccess.values()) {
        for (const close of closers) close();
      }
    }
    this.#activeConnections.clear();
    for (const aborters of this.#pendingAdmissions.values()) {
      for (const abort of aborters) abort();
    }
    this.#pendingAdmissions.clear();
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

  /** True for the hosted-apps apex or any subdomain so Account/Portal routes never answer on it. */
  ownsHost(hostHeader: string | undefined): boolean {
    if (!hostHeader) return false;
    const hostname = stripPort(hostHeader).toLowerCase();
    return hostname === this.#domain || hostname.endsWith(this.#domainSuffix);
  }

  matchesHost(hostHeader: string | undefined): boolean {
    return this.appKeyFromHost(hostHeader) !== null;
  }

  /** Immediately aborts every open or in-flight admission/stream/WebSocket for an app (or one access entry). */
  disconnectAccess(hostedAppId: HostedAppId, accessId?: string): void {
    if (accessId) {
      const pending = this.#pendingAdmissions.get(accessId);
      if (pending) {
        this.#pendingAdmissions.delete(accessId);
        for (const abort of pending) abort();
      }
    } else {
      // Whole-app stop/remove: abort all pending admissions so no in-flight admission can slip through.
      const allPending = [...this.#pendingAdmissions.values()];
      this.#pendingAdmissions.clear();
      for (const aborters of allPending) {
        for (const abort of aborters) abort();
      }
    }
    const byAccess = this.#activeConnections.get(hostedAppId);
    if (!byAccess) return;
    if (accessId) {
      const closers = byAccess.get(accessId);
      if (!closers) return;
      byAccess.delete(accessId);
      if (byAccess.size === 0) this.#activeConnections.delete(hostedAppId);
      this.#syncLivenessTimer();
      for (const close of closers) close();
      return;
    }
    this.#activeConnections.delete(hostedAppId);
    this.#syncLivenessTimer();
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

    const clientIp = requestClientIp(req);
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
      // Track in-flight admission BEFORE awaiting the DB so a concurrent revoke cannot slip past.
      let revokedDuringAdmit = false;
      const unregisterPending = this.#trackPendingAdmission(parsedToken.accessId, () => {
        revokedDuringAdmit = true;
      });
      let admitted: Awaited<ReturnType<HostedAppsStore["admitLink"]>>;
      try {
        admitted = await this.#store.admitLink(appKey, parsedToken.accessId, parsedToken.mac);
      } finally {
        unregisterPending();
      }
      if (!admitted || revokedDuringAdmit) {
        sendOpaqueForbidden(res);
        return;
      }
      // Issue the HttpOnly cookie and strip `?opensteer-share=...` even while the app is starting
      // or unavailable so the share token never lingers in the address bar and auto-refresh stays
      // on the general cookie rate limit rather than the stricter link-redemption bucket.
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

    // Track in-flight admission BEFORE awaiting the DB so a concurrent revoke cannot slip past.
    let revokedDuringAdmit = false;
    const unregisterPending = this.#trackPendingAdmission(parsedCookie.accessId, () => {
      revokedDuringAdmit = true;
    });
    let admitted: Awaited<ReturnType<HostedAppsStore["admitCookie"]>>;
    try {
      admitted = await this.#store.admitCookie(appKey, parsedCookie.accessId, parsedCookie.mac);
    } finally {
      unregisterPending();
    }
    if (!admitted || revokedDuringAdmit) {
      sendOpaqueForbidden(res);
      return;
    }
    if (admitted.kind === "unavailable") {
      sendUnavailable(res, admitted.starting);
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
    const clientIp = requestClientIp(req);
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

    let revokedDuringAdmit = false;
    const unregisterPending = this.#trackPendingAdmission(parsedCookie.accessId, () => {
      revokedDuringAdmit = true;
    });
    let admitted: Awaited<ReturnType<HostedAppsStore["admitCookie"]>>;
    try {
      admitted = await this.#store.admitCookie(appKey, parsedCookie.accessId, parsedCookie.mac);
    } finally {
      unregisterPending();
    }
    if (!admitted || revokedDuringAdmit) {
      writeSocketHttpError(socket, 403, "Forbidden");
      return;
    }
    if (admitted.kind === "unavailable") {
      writeSocketHttpError(socket, 503, "Service Unavailable");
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

  #trackPendingAdmission(accessId: string, abort: () => void): () => void {
    let aborters = this.#pendingAdmissions.get(accessId);
    if (!aborters) {
      aborters = new Set();
      this.#pendingAdmissions.set(accessId, aborters);
    }
    aborters.add(abort);
    return () => {
      aborters?.delete(abort);
      if (aborters && aborters.size === 0) {
        this.#pendingAdmissions.delete(accessId);
      }
    };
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
    this.#syncLivenessTimer();
    return () => {
      closers?.delete(close);
      if (closers && closers.size === 0) {
        byAccess?.delete(accessId);
        if (byAccess && byAccess.size === 0) {
          this.#activeConnections.delete(hostedAppId);
        }
      }
      this.#syncLivenessTimer();
    };
  }

  #syncLivenessTimer(): void {
    if (this.#activeConnections.size === 0) {
      if (this.#livenessTimer) {
        clearInterval(this.#livenessTimer);
        this.#livenessTimer = undefined;
      }
      return;
    }
    if (this.#livenessTimer || this.#livenessRecheckIntervalMs <= 0) return;
    this.#livenessTimer = setInterval(() => {
      this.#runLivenessCheck();
    }, this.#livenessRecheckIntervalMs);
    this.#livenessTimer.unref();
  }

  #runLivenessCheck(): void {
    if (this.#livenessPass || this.#activeConnections.size === 0) return;
    const pairs: Array<{ readonly hostedAppId: HostedAppId; readonly accessId: string }> = [];
    for (const [hostedAppId, byAccess] of this.#activeConnections) {
      for (const accessId of byAccess.keys()) {
        pairs.push({ hostedAppId, accessId });
      }
    }
    if (pairs.length === 0) return;
    this.#livenessPass = this.#store
      .findInactiveConnections(pairs)
      .then((inactive) => {
        for (const pair of pairs) {
          if (inactive.has(`${pair.hostedAppId}:${pair.accessId}`)) {
            this.disconnectAccess(pair.hostedAppId, pair.accessId);
          }
        }
      })
      .catch(() => undefined)
      .finally(() => {
        this.#livenessPass = undefined;
      });
  }

  #cookieName(): string {
    return this.#secureCookies ? shareCookieSecureName : shareCookiePlainName;
  }

  #formatShareCookie(
    admitted: Pick<HostedAppAdmittedRequest, "cookieValue" | "expiresAt">,
  ): string {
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

function isTrustedIngressProxyIp(address: string): boolean {
  const normalized = address.startsWith("::ffff:") ? address.slice("::ffff:".length) : address;
  if (normalized === "::1" || normalized === "127.0.0.1" || normalized.startsWith("127.")) {
    return true;
  }
  if (normalized.startsWith("10.") || normalized.startsWith("192.168.")) return true;
  if (normalized.startsWith("172.")) {
    const second = Number(normalized.split(".")[1]);
    return Number.isInteger(second) && second >= 16 && second <= 31;
  }
  if (normalized.startsWith("35.191.")) return true;
  if (normalized.startsWith("130.211.")) {
    const third = Number(normalized.split(".")[2]);
    return Number.isInteger(third) && third >= 0 && third <= 3;
  }
  const lower = normalized.toLowerCase();
  return lower.startsWith("fc") || lower.startsWith("fd") || lower.startsWith("fe80:");
}

function requestClientIp(req: IncomingMessage): string {
  const peerRaw = req.socket.remoteAddress;
  const peerIp = peerRaw && net.isIP(peerRaw) !== 0 ? peerRaw : undefined;
  if (peerIp && isTrustedIngressProxyIp(peerIp)) {
    const forwarded = req.headers["x-forwarded-for"];
    const raw = Array.isArray(forwarded) ? forwarded.join(",") : forwarded;
    if (typeof raw === "string") {
      const hops = raw
        .split(",")
        .map((entry) => entry.trim())
        .filter((entry) => net.isIP(entry) !== 0);
      for (let index = hops.length - 1; index >= 0; index -= 1) {
        if (!isTrustedIngressProxyIp(hops[index]!)) return hops[index]!;
      }
      if (hops.length > 0) return hops[hops.length - 1]!;
    }
  }
  return peerIp ?? "unknown";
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

/**
 * A valid link while nothing is live: "Starting…" reloads itself until the first deploy answers;
 * otherwise the app is unavailable until its owner deploys it again.
 */
function sendUnavailable(res: ServerResponse, starting: boolean): void {
  const title = starting ? "Starting…" : "Unavailable right now";
  const body = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${
    starting ? '<meta http-equiv="refresh" content="5">' : ""
  }<title>${title}</title><style>html{color-scheme:light dark}body{margin:0;min-height:100vh;display:grid;place-items:center;font:500 18px/1.4 system-ui,sans-serif}</style></head><body><p>${title}</p></body></html>\n`;
  res.writeHead(503, {
    "content-type": "text/html; charset=utf-8",
    "content-length": Buffer.byteLength(body, "utf8"),
    "retry-after": starting ? "5" : "60",
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
  });
  res.end(body);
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
