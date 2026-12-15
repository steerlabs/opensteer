import { hostedAppShareQueryParam, type HostedAppId } from "@opensteer/control-plane-protocol";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import type { Duplex } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { HostedAppsEvent, HostedAppsEventBus } from "../database/connection.js";
import type { EdgeAdmissionResult, HostedAppsStore } from "../database/store.js";
import { hostedAppEdgeAuthHeader as edgeAuthHeader } from "../runtime/fly-runtime.js";
import type { ObjectStorage } from "../storage/object-storage.js";

const shareCookieSecureName = "__Host-opensteer-app-share";
const shareCookiePlainName = "opensteer-app-share";
const rateLimitWindowMs = 60_000;
const generalRateLimitMax = 240;
const redeemRateLimitMax = 30;
const maxTrackedRateBuckets = 20_000;
const admissionCacheTtlMs = 10_000;
const upstreamHandshakeMs = 90_000;
const maxAdmissionCacheEntries = 10_000;
const visitFlushIntervalMs = 5 * 60 * 1_000;
const maxTimerMs = 2_147_483_647;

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

interface CachedAdmission {
  readonly admission: EdgeAdmissionResult;
  readonly expiresAtMs: number;
}

type EdgeStore = Pick<HostedAppsStore, "resolveEdgeAdmission" | "recordVisitsBatch">;

export interface HostedAppsEdgeGatewayOptions {
  readonly store: EdgeStore;
  readonly storage: Pick<ObjectStorage, "open">;
  readonly hostedAppsDomain: string;
  readonly eventBus?: HostedAppsEventBus;
  readonly secureCookies?: boolean;
  readonly admissionCacheTtlMs?: number;
  readonly visitFlushIntervalMs?: number;
  readonly nowMs?: () => number;
}

/**
 * Stateless, read-only public Edge Gateway for `*.opensteerapp.com`.
 *
 * Architectural guarantees:
 * - Zero DB queries on hot visitor traffic (in-memory TTL cache per `(appKey, accessId, mac)`).
 * - Cross-replica revocation & WebSocket termination via Postgres `LISTEN/NOTIFY`.
 * - Zero per-request DB writes (coalesced `last_visited_at` batch flush every 5 minutes).
 * - Serves `static` apps from R2 and reverse-proxies
 *   `server` apps over Fly's free private Flycast network (`X-Opensteer-Edge-Auth`).
 * - NEVER mutates cloud infrastructure or triggers builds from visitor traffic.
 */
export class HostedAppsEdgeGateway {
  readonly #store: EdgeStore;
  readonly #storage: Pick<ObjectStorage, "open">;
  readonly #domain: string;
  readonly #domainSuffix: string;
  readonly #secureCookies: boolean;
  readonly #admissionCacheTtlMs: number;
  readonly #visitFlushIntervalMs: number;
  readonly #nowMs: () => number;

  readonly #generalBuckets = new Map<string, RateBucket>();
  readonly #redeemBuckets = new Map<string, RateBucket>();
  readonly #admissionCache = new Map<string, CachedAdmission>();
  readonly #activeConnections = new Map<HostedAppId, Map<string, Set<() => void>>>();
  readonly #pendingAdmissions = new Map<string, Set<() => void>>();
  readonly #pendingVisits = new Map<
    string,
    { readonly hostedAppId: HostedAppId; readonly accessId: string; at: Date }
  >();
  #releaseGeneration = 0;
  #listening = true;
  #unsubscribe: (() => void) | null = null;
  #visitFlushTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: HostedAppsEdgeGatewayOptions) {
    this.#store = options.store;
    this.#storage = options.storage;
    this.#domain = options.hostedAppsDomain.toLowerCase();
    this.#domainSuffix = `.${this.#domain}`;
    this.#secureCookies = options.secureCookies ?? true;
    this.#admissionCacheTtlMs = options.admissionCacheTtlMs ?? admissionCacheTtlMs;
    this.#visitFlushIntervalMs = options.visitFlushIntervalMs ?? visitFlushIntervalMs;
    this.#nowMs = options.nowMs ?? (() => Date.now());

    if (options.eventBus) {
      this.#unsubscribe = options.eventBus.subscribe((event) => this.#onEvent(event));
    }
    this.#visitFlushTimer = setInterval(() => {
      void this.flushVisits().catch(() => undefined);
    }, this.#visitFlushIntervalMs);
    this.#visitFlushTimer.unref();
  }

  async flushVisits(): Promise<void> {
    if (this.#pendingVisits.size === 0) return;
    const batch = [...this.#pendingVisits.values()];
    this.#pendingVisits.clear();
    await this.#store.recordVisitsBatch(batch);
  }

  close(): void {
    if (this.#unsubscribe) {
      this.#unsubscribe();
      this.#unsubscribe = null;
    }
    if (this.#visitFlushTimer) {
      clearInterval(this.#visitFlushTimer);
      this.#visitFlushTimer = null;
    }
    void this.flushVisits().catch(() => undefined);
    this.#admissionCache.clear();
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

  appKeyFromHost(hostHeader: string | undefined): string | null {
    if (!hostHeader) return null;
    const hostname = stripPort(hostHeader).toLowerCase();
    if (!hostname.endsWith(this.#domainSuffix)) return null;
    const label = hostname.slice(0, hostname.length - this.#domainSuffix.length);
    if (!/^[a-z0-9]{16,48}$/u.test(label)) return null;
    return label;
  }

  ownsHost(hostHeader: string | undefined): boolean {
    if (!hostHeader) return false;
    const hostname = stripPort(hostHeader).toLowerCase();
    return hostname === this.#domain || hostname.endsWith(this.#domainSuffix);
  }

  disconnectAccess(hostedAppId: HostedAppId, accessId?: string): void {
    this.#evictCacheForApp(hostedAppId, accessId);
    if (accessId) {
      const pending = this.#pendingAdmissions.get(accessId);
      if (pending) {
        this.#pendingAdmissions.delete(accessId);
        for (const abort of pending) abort();
      }
    } else {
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
      const admitted = await this.#admit(appKey, parsedToken.accessId, parsedToken.mac, "link");
      if (!admitted) {
        sendOpaqueForbidden(res);
        return;
      }
      this.#recordVisit(admitted.hostedAppId, admitted.accessId);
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

    const admitted = await this.#admit(appKey, parsedCookie.accessId, parsedCookie.mac, "cookie");
    if (!admitted) {
      sendOpaqueForbidden(res);
      return;
    }

    if (admitted.kind === "starting") {
      sendStatusHtml(res, 503, "Starting…", "Starting…", { refreshSeconds: 5 });
      return;
    }
    if (admitted.kind === "sleeping") {
      sendStatusHtml(
        res,
        503,
        "Sleeping",
        "This shared app is asleep. Ask its owner to republish it in Opensteer.",
      );
      return;
    }
    if (admitted.kind === "unavailable") {
      sendStatusHtml(
        res,
        503,
        "Unavailable right now",
        "This shared app is unavailable right now.",
      );
      return;
    }

    this.#recordVisit(admitted.hostedAppId, admitted.accessId);

    if (admitted.kind === "admitted-static") {
      await this.#serveStatic(req, res, parsedUrl.pathname, admitted);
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
    if (!allowsUpgradeOrigin(req.headers, this.#secureCookies)) {
      writeSocketHttpError(socket, 403, "Forbidden");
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
    const admitted = await this.#admit(appKey, parsedCookie.accessId, parsedCookie.mac, "cookie");
    if (!admitted) {
      writeSocketHttpError(socket, 403, "Forbidden");
      return;
    }
    if (admitted.kind !== "admitted-server") {
      writeSocketHttpError(socket, 503, "Service Unavailable");
      return;
    }
    this.#recordVisit(admitted.hostedAppId, admitted.accessId);
    this.#proxyWebSocket(req, socket, head, admitted, cookieName);
  }

  async #admit(
    appKey: string,
    accessId: string,
    mac: string,
    purpose: "link" | "cookie",
  ): Promise<EdgeAdmissionResult | null> {
    if (!this.#listening) return null;
    const cacheKey = `${purpose}:${appKey}:${accessId}:${mac}`;
    const now = this.#nowMs();
    const cached = this.#admissionCache.get(cacheKey);
    if (cached && cached.expiresAtMs > now) {
      if (cached.admission.expiresAt && cached.admission.expiresAt.getTime() <= now) {
        this.#admissionCache.delete(cacheKey);
        return null;
      }
      return cached.admission;
    }

    const generation = this.#releaseGeneration;
    let revokedDuringAdmit = false;
    const unregister = this.#trackPendingAdmission(accessId, () => {
      revokedDuringAdmit = true;
    });
    let resolved: EdgeAdmissionResult | null;
    try {
      resolved = await this.#store.resolveEdgeAdmission(appKey, accessId, mac, purpose);
    } finally {
      unregister();
    }
    if (!resolved || revokedDuringAdmit || !this.#listening) return null;

    // Cache only stable admitted/sleeping states (not transient `starting`).
    if (
      resolved.kind === "admitted-static" ||
      resolved.kind === "admitted-server" ||
      resolved.kind === "sleeping"
    ) {
      if (this.#admissionCache.size >= maxAdmissionCacheEntries) {
        const oldest = this.#admissionCache.keys().next().value;
        if (oldest) this.#admissionCache.delete(oldest);
      }
      const ttl = Math.min(
        this.#admissionCacheTtlMs,
        resolved.expiresAt
          ? Math.max(0, resolved.expiresAt.getTime() - now)
          : this.#admissionCacheTtlMs,
      );
      if (ttl > 0 && generation === this.#releaseGeneration) {
        this.#admissionCache.set(cacheKey, {
          admission: resolved,
          expiresAtMs: now + ttl,
        });
      }
    }
    return resolved;
  }

  async #serveStatic(
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string,
    admitted: Extract<EdgeAdmissionResult, { readonly kind: "admitted-static" }>,
  ): Promise<void> {
    const method = (req.method ?? "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      sendRefusal(res, 405, "Method not allowed");
      return;
    }
    const cleanRel = sanitizeStaticRequestPath(pathname);
    if (cleanRel === null) {
      sendRefusal(res, 400, "Bad request");
      return;
    }

    const abort = new AbortController();
    const abortRequest = () => {
      abort.abort();
      res.destroy();
    };
    const unregister = this.#trackConnection(admitted, abortRequest);
    res.once("close", abortRequest);
    try {
      const candidates = cleanRel === "" ? ["index.html"] : [cleanRel, `${cleanRel}/index.html`];
      const lastSegment = cleanRel.slice(cleanRel.lastIndexOf("/") + 1);
      if (cleanRel && !lastSegment.includes(".") && req.headers.accept?.includes("text/html")) {
        candidates.push("index.html");
      }
      for (const candidate of candidates) {
        const object = await this.#storage.open(
          `${admitted.staticPrefix}${candidate}`,
          method,
          abort.signal,
        );
        if (!object) continue;
        if (abort.signal.aborted) {
          await object.body?.cancel();
          return;
        }
        const contentLength = object.headers.get("content-length");
        res.writeHead(200, {
          "content-type": object.headers.get("content-type") ?? "application/octet-stream",
          ...(contentLength ? { "content-length": contentLength } : {}),
          "cache-control": "private, no-store",
          "x-content-type-options": "nosniff",
          "referrer-policy": "same-origin",
        });
        if (object.body) await pipeline(object.body, res, { signal: abort.signal });
        else res.end();
        return;
      }
      sendRefusal(res, 404, "Not found");
    } catch (error) {
      if (!abort.signal.aborted) throw error;
      res.destroy();
    } finally {
      res.off("close", abortRequest);
      unregister();
    }
  }

  async #proxyHttp(
    req: IncomingMessage,
    res: ServerResponse,
    admitted: Extract<EdgeAdmissionResult, { readonly kind: "admitted-server" }>,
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
      admitted.machineId,
      shareCookieName,
    );

    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(handshake);
        unregister();
        resolve();
      };

      const upstreamReq = transport.request(
        {
          protocol: upstreamBase.protocol,
          hostname: upstreamBase.hostname.replace(/^\[|\]$/gu, ""),
          port: upstreamBase.port || (isHttps ? 443 : 80),
          method: req.method ?? "GET",
          path: requestPath,
          headers,
        },
        (upstreamRes) => {
          clearTimeout(handshake);
          const responseHeaders: Record<string, string | string[]> = {};
          for (const [key, value] of Object.entries(upstreamRes.headers)) {
            if (value === undefined) continue;
            const lower = key.toLowerCase();
            if (hopByHopHeaders.has(lower) || lower.startsWith("fly-")) continue;
            if (lower === "set-cookie") {
              const filtered = filterSafeSetCookies(value);
              if (filtered.length > 0) responseHeaders[key] = filtered;
              continue;
            }
            responseHeaders[key] = value;
          }
          responseHeaders["cache-control"] = "private, no-store";
          responseHeaders["x-content-type-options"] ??= "nosniff";
          responseHeaders["referrer-policy"] ??= "same-origin";

          res.writeHead(upstreamRes.statusCode ?? 502, responseHeaders);
          upstreamRes.pipe(res);
          upstreamRes.once("error", () => {
            if (!res.writableEnded) res.destroy();
            done();
          });
        },
      );

      // Bound cold starts while leaving established streams alone.
      const handshake = setTimeout(
        () => upstreamReq.destroy(new Error("App did not answer")),
        upstreamHandshakeMs,
      );
      const abortAll = () => {
        upstreamReq.destroy();
        res.destroy();
        done();
      };
      const unregister = this.#trackConnection(admitted, abortAll);

      upstreamReq.once("error", () => {
        if (!res.headersSent) {
          sendRefusal(res, 502, "App unavailable");
        } else if (!res.writableEnded) {
          res.destroy();
        }
        done();
      });

      res.once("close", () => {
        if (!settled) {
          upstreamReq.destroy();
          done();
        }
      });
      res.once("finish", done);

      req.pipe(upstreamReq);
    });
  }

  #proxyWebSocket(
    req: IncomingMessage,
    clientSocket: Duplex,
    head: Buffer,
    admitted: Extract<EdgeAdmissionResult, { readonly kind: "admitted-server" }>,
    shareCookieName: string,
  ): void {
    const upstreamBase = new URL(admitted.upstreamUrl);
    const isHttps = upstreamBase.protocol === "https:";
    const port = Number(upstreamBase.port || (isHttps ? 443 : 80));
    const hostname = upstreamBase.hostname.replace(/^\[|\]$/gu, "");

    const upstreamSocket: Duplex = isHttps
      ? tls.connect({ host: hostname, port, servername: hostname })
      : net.connect({ host: hostname, port });

    const handshake = setTimeout(() => upstreamSocket.destroy(), upstreamHandshakeMs);
    upstreamSocket.once("data", () => clearTimeout(handshake));
    let closed = false;
    const closeBoth = () => {
      if (closed) return;
      closed = true;
      clearTimeout(handshake);
      unregister();
      if (!clientSocket.destroyed) clientSocket.destroy();
      if (!upstreamSocket.destroyed) upstreamSocket.destroy();
    };
    const unregister = this.#trackConnection(admitted, closeBoth);

    upstreamSocket.once("connect", () => {
      const headers = buildUpstreamHeaders(
        req.headers,
        upstreamBase.host,
        admitted.edgeSecret,
        admitted.machineId,
        shareCookieName,
        true,
      );
      const lines = [`${req.method ?? "GET"} ${req.url ?? "/"} HTTP/1.1`];
      for (const [key, value] of Object.entries(headers)) {
        if (Array.isArray(value)) {
          for (const item of value) lines.push(`${key}: ${item}`);
        } else if (value !== undefined) {
          lines.push(`${key}: ${value}`);
        }
      }
      lines.push("", "");
      upstreamSocket.write(lines.join("\r\n"));
      if (head.byteLength > 0) upstreamSocket.write(head);
      clientSocket.pipe(upstreamSocket);
      upstreamSocket.pipe(clientSocket);
    });

    upstreamSocket.once("error", closeBoth);
    upstreamSocket.once("close", closeBoth);
    clientSocket.once("error", closeBoth);
    clientSocket.once("close", closeBoth);
  }

  #onEvent(event: HostedAppsEvent): void {
    if (event.type === "listener.lost") {
      this.#listening = false;
      this.#admissionCache.clear();
      for (const appId of this.#activeConnections.keys()) this.disconnectAccess(appId);
      for (const aborters of this.#pendingAdmissions.values()) {
        for (const abort of aborters) abort();
      }
      return;
    }
    if (event.type === "listener.ready") {
      this.#listening = true;
      return;
    }
    if (event.type === "access.revoked") {
      this.disconnectAccess(event.hostedAppId, event.accessId);
      return;
    }
    if (event.type === "app.deleting") {
      this.disconnectAccess(event.hostedAppId);
      return;
    }
    if (event.type === "app.updated") {
      this.#releaseGeneration++;
      this.#evictCacheForApp(event.hostedAppId);
    }
  }

  #evictCacheForApp(hostedAppId: HostedAppId, accessId?: string): void {
    for (const [key, entry] of this.#admissionCache) {
      if (entry.admission.hostedAppId !== hostedAppId) continue;
      if (accessId && entry.admission.accessId !== accessId) continue;
      this.#admissionCache.delete(key);
    }
  }

  #recordVisit(hostedAppId: HostedAppId, accessId: string): void {
    const key = `${hostedAppId}:${accessId}`;
    const at = new Date(this.#nowMs());
    const existing = this.#pendingVisits.get(key);
    if (existing) {
      existing.at = at;
    } else {
      this.#pendingVisits.set(key, { hostedAppId, accessId, at });
    }
  }

  #cookieName(): string {
    return this.#secureCookies ? shareCookieSecureName : shareCookiePlainName;
  }

  #formatShareCookie(admitted: EdgeAdmissionResult): string {
    const parts = [
      `${this.#cookieName()}=${admitted.cookieValue}`,
      "Path=/",
      "HttpOnly",
      "SameSite=Lax",
    ];
    if (this.#secureCookies) parts.push("Secure");
    if (admitted.expiresAt) {
      const maxAge = Math.max(
        0,
        Math.floor((admitted.expiresAt.getTime() - this.#nowMs()) / 1_000),
      );
      parts.push(`Max-Age=${maxAge}`);
    }
    return parts.join("; ");
  }

  #allowRequest(buckets: Map<string, RateBucket>, key: string, max: number): boolean {
    const now = this.#nowMs();
    const existing = buckets.get(key);
    if (!existing || existing.resetAt <= now) {
      if (buckets.size >= maxTrackedRateBuckets) {
        const oldest = buckets.keys().next().value;
        if (oldest) buckets.delete(oldest);
      }
      buckets.set(key, { count: 1, resetAt: now + rateLimitWindowMs });
      return true;
    }
    if (existing.count >= max) return false;
    existing.count += 1;
    return true;
  }

  #trackConnection(
    admission: Pick<EdgeAdmissionResult, "hostedAppId" | "accessId" | "expiresAt">,
    close: () => void,
  ): () => void {
    const { hostedAppId, accessId, expiresAt } = admission;
    let byAccess = this.#activeConnections.get(hostedAppId);
    if (!byAccess) {
      byAccess = new Map();
      this.#activeConnections.set(hostedAppId, byAccess);
    }
    let set = byAccess.get(accessId);
    if (!set) {
      set = new Set();
      byAccess.set(accessId, set);
    }
    set.add(close);
    let expiryTimer: ReturnType<typeof setTimeout> | undefined;
    if (expiresAt) {
      const deadline = expiresAt.getTime();
      const schedule = () => {
        const remaining = deadline - this.#nowMs();
        expiryTimer = setTimeout(
          remaining > maxTimerMs ? schedule : close,
          Math.max(0, Math.min(remaining, maxTimerMs)),
        );
        expiryTimer.unref();
      };
      schedule();
    }
    return () => {
      if (expiryTimer) clearTimeout(expiryTimer);
      const m = this.#activeConnections.get(hostedAppId);
      const s = m?.get(accessId);
      if (!s) return;
      s.delete(close);
      if (s.size === 0) m!.delete(accessId);
      if (m!.size === 0) this.#activeConnections.delete(hostedAppId);
    };
  }

  #trackPendingAdmission(accessId: string, abort: () => void): () => void {
    let set = this.#pendingAdmissions.get(accessId);
    if (!set) {
      set = new Set();
      this.#pendingAdmissions.set(accessId, set);
    }
    set.add(abort);
    return () => {
      const s = this.#pendingAdmissions.get(accessId);
      if (!s) return;
      s.delete(abort);
      if (s.size === 0) this.#pendingAdmissions.delete(accessId);
    };
  }
}

function sanitizeStaticRequestPath(pathname: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  const trimmed = decoded.replace(/^\/+/u, "").replace(/\/+$/u, "");
  if (trimmed === "") return "";
  const segments = trimmed.split("/");
  if (
    segments.some(
      (segment) =>
        !segment ||
        segment === "." ||
        segment === ".." ||
        segment.includes("\\") ||
        segment.includes("\0"),
    )
  ) {
    return null;
  }
  return segments.join("/");
}

function filterSafeSetCookies(value: string | string[]): string[] {
  const cookies = Array.isArray(value) ? value : [value];
  return cookies.filter((cookie) => {
    const name = cookie.split("=", 1)[0]?.trim().toLowerCase();
    return (
      name !== shareCookieSecureName.toLowerCase() &&
      name !== shareCookiePlainName &&
      !/;\s*domain\s*=/iu.test(cookie)
    );
  });
}

function buildUpstreamHeaders(
  incoming: IncomingMessage["headers"],
  upstreamHost: string,
  edgeSecret: string,
  machineId: string,
  shareCookieName: string,
  keepUpgrade = false,
): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [key, value] of Object.entries(incoming)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (!keepUpgrade && hopByHopHeaders.has(lower)) continue;
    if (
      lower === "host" ||
      lower === "forwarded" ||
      lower.startsWith("x-opensteer-") ||
      lower.startsWith("x-forwarded-") ||
      lower.startsWith("fly-")
    )
      continue;
    if (lower === "cookie") {
      const raw = Array.isArray(value) ? value.join("; ") : value;
      const stripped = stripCookie(raw, shareCookieName);
      if (stripped) out.cookie = stripped;
      continue;
    }
    out[key] = value;
  }
  out.host = upstreamHost;
  out[edgeAuthHeader] = edgeSecret;
  out["fly-force-instance-id"] = machineId;
  return out;
}

// Only serialized HTTP(S) origins are valid here. URL.origin alone would
// discard credentials, paths, queries and fragments from malformed headers.
const serializedAppOrigin = /^https?:\/\/[a-z0-9.-]+(?::[0-9]{1,5})?$/iu;

function allowsUpgradeOrigin(headers: IncomingMessage["headers"], secure: boolean): boolean {
  const site = headers["sec-fetch-site"];
  if (site !== undefined && site !== "same-origin") return false;
  const { origin, host } = headers;
  // Non-browser clients may send neither browser header.
  if (origin === undefined) return true;
  const expected = `${secure ? "https" : "http"}://${host}`;
  if (!serializedAppOrigin.test(origin) || !serializedAppOrigin.test(expected)) return false;
  const parsed = URL.parse(origin);
  return parsed !== null && parsed.origin === URL.parse(expected)?.origin;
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

function requestClientIp(req: IncomingMessage): string {
  const flyClientIp = req.headers["fly-client-ip"];
  if (typeof flyClientIp === "string" && net.isIP(flyClientIp.trim()) !== 0) {
    return flyClientIp.trim();
  }
  const peer = req.socket.remoteAddress;
  return peer && net.isIP(peer) !== 0 ? peer : "unknown";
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
    if (trimmed.slice(0, eq) === name) return trimmed.slice(eq + 1);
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

function sendStatusHtml(
  res: ServerResponse,
  status: number,
  title: string,
  message: string,
  options?: { readonly refreshSeconds?: number },
): void {
  const refreshTag = options?.refreshSeconds
    ? `<meta http-equiv="refresh" content="${options.refreshSeconds}">`
    : "";
  const body = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${refreshTag}<title>${title}</title><style>html{color-scheme:light dark}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;font:500 16px/1.5 system-ui,sans-serif;text-align:center}p{max-width:440px}</style></head><body><p>${message}</p></body></html>\n`;
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "content-length": Buffer.byteLength(body, "utf8"),
    ...(options?.refreshSeconds ? { "retry-after": String(options.refreshSeconds) } : {}),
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
