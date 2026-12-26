import { cookieHeaders } from "@opensteer/shared/browserCookies";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  request as httpRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { Readable, type Duplex } from "node:stream";
import type { FastifyInstance } from "fastify";
import {
  notAllowedByCompany,
  AppIdSchema,
  AuthSessionIdSchema,
  OpensteerError,
  UserIdSchema,
  appMaxBytes,
  type AuthenticatedSession,
  type AuthSessionId,
  type DeploymentId,
  type UserId,
} from "@opensteer/core";
import type { PluginStore, PluginVersion } from "@opensteer/database";
import { appTunnelMaxFrameBytes, PluginIdSchema } from "@opensteer/protocol";
import { desktopHomeUiOrigin, desktopHostRouteOrigin } from "@opensteer/protocol/desktop";
import type { IdentityService } from "@opensteer/identity";
import {
  appAddressUnavailableReason,
  appFrameAncestors,
  appFrameContentSecurityPolicy,
  appFrameHeaders,
  appIdFromAppHost,
  appIdFromHostname,
  appOriginHeader,
  appOriginKey,
  appOriginTicketParameter,
  isAppOriginUrl,
  isUnderAppHostSuffix,
  pluginNoPageReason,
  pluginOffReason,
  prepareAppHtml,
  type AppTheme,
} from "@opensteer/shared/appFrame";
import { readBoundedResponse } from "@opensteer/shared/boundedJson";
import {
  appBridgePathPrefix,
  appBridgeRequestHeader,
  appBridgeRpcMaxBytes,
  appBridgeTokenHeader,
  appSdkDts,
  appSdkStandaloneJs,
} from "@opensteer/shared/appSdk";
import { z } from "zod";
import { hostInternalRoutePaths } from "../server/internal-routes.js";
import { unversionedRoute } from "../server/unversioned-route.js";
import type { AppBridgeService } from "./plugin-bridge.js";
import type { PagesPart } from "./parts/pages-part.js";
import type { ServerPart } from "./parts/server-part.js";
import type { TaskPreviews } from "./task-previews.js";
import type { PluginCatalogue, PluginPage } from "./plugin-catalogue.js";
import type { PluginService } from "./plugin-service.js";
import type { UiBuildService } from "../ui/ui-build-service.js";
import {
  appCorsHeaders,
  appGatewayCookieName,
  appOriginHeaders,
  appOriginLoopbackHeaders,
  appOriginRequestHeaders,
  appOriginResponseHeaders,
  appProxyHeaders,
  appRequestPath,
  requestAppHttp,
  PluginTunnelError,
  PreviewRedirectRefused,
  type AppHttpResponse,
  type AppOriginMode,
  type PluginTunnel,
} from "./plugin-tunnel.js";

const cookieLifetime = 30 * 24 * 60 * 60 * 1_000;
const loopbackParents = ["localhost", "127.0.0.1"];
const identitySchema = z
  .strictObject({
    appId: AppIdSchema,
    origin: z.string(),
    userId: UserIdSchema,
    sessionId: AuthSessionIdSchema,
    theme: z.enum(["light", "dark"]),
    version: z.number().int().positive().optional(),
    generation: z.number().int().positive().optional(),
    expiry: z.number().int(),
  })
  // A signed page identity holds one activation of its plugin: a new version ends it.
  .refine(({ version, generation }) => version !== undefined && generation !== undefined);
type AppIdentity = z.infer<typeof identitySchema>;
const bridgeTokenSchema = z.strictObject({
  appId: AppIdSchema,
  userId: UserIdSchema,
  sessionId: AuthSessionIdSchema,
  origin: z.string(),
  theme: z.enum(["light", "dark"]),
  version: z.number().int().min(1),
  generation: z.number().int().positive(),
  expiry: z.number().int(),
});
type AppBridgeToken = z.infer<typeof bridgeTokenSchema>;
const bridgeTokenDomain = "opensteer:app-bridge-token\0";
/** Every request on this Home's app gateway is served strictly to the signed-in owner. */
type Admitted = { readonly userId: UserId; readonly page: PluginPage };
type UpgradeListener = (request: IncomingMessage, socket: Duplex, head: Buffer) => void;

export { appAddressUnavailableReason, pluginNoPageReason, pluginOffReason };

/**
 * Whether a request is the app gateway's, to serve or refuse, before any of the Home's own routes
 * see it: on a Home with an app host suffix, that is everything addressed under the suffix. The
 * Connect edge's header counts only on a Mac's Home and a Cloud Computer's, where a Connect route
 * reaches; on any other networked Home it is ignored.
 */
export function hasAppAuthority(
  headers: IncomingHttpHeaders,
  home: { readonly realOrigins: boolean; readonly appHostSuffix?: string | undefined },
): boolean {
  const suffix = home.appHostSuffix;
  return (
    (home.realOrigins && suffix === undefined && headers[appOriginHeader] !== undefined) ||
    /^[a-z2-7]{26}\.localhost(?::\d+)?$/iu.test(headers.host ?? "") ||
    (suffix !== undefined &&
      // Any element of a list, with any port and any number of trailing dots: the gateway answers.
      (headers.host ?? "")
        .split(",")
        .some((part) =>
          isUnderAppHostSuffix(part.trim().replace(/:\d*$/u, "").replace(/\.+$/u, ""), suffix),
        ))
  );
}

/** A name under the app host suffix that is no app's: answered 404, never by the Home. */
class NoAppAddress extends Error {}

function bridgeSubpath(rawPath: string): string | null {
  const pathname = rawPath.split("?", 1)[0] ?? "/";
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  const lower = decoded.toLowerCase();
  return lower === appBridgePathPrefix || lower.startsWith(`${appBridgePathPrefix}/`)
    ? pathname
    : null;
}

function bridgeErrorStatus(code: string): number {
  switch (code) {
    case "bad_request":
      return 400;
    case "unauthorized":
      return 401;
    case "forbidden":
      return 403;
    case "not_found":
      return 404;
    case "conflict":
      return 409;
    case "resource_exhausted":
      return 429;
    default:
      return 500;
  }
}

async function readBoundedJsonBody(request: IncomingMessage, maxBytes: number): Promise<unknown> {
  const declared = request.headers["content-length"];
  if (declared !== undefined) {
    if (!/^\d+$/u.test(String(declared)) || Number(declared) > maxBytes) {
      throw Object.assign(new Error("App API request body is too large."), { statusCode: 413 });
    }
  }
  const body = await new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const cleanup = () => {
      request.off("data", onData);
      request.off("end", onEnd);
      request.off("error", onError);
      request.off("aborted", onAborted);
    };
    const onData = (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        settled = true;
        cleanup();
        request.pause();
        reject(Object.assign(new Error("App API request body is too large."), { statusCode: 413 }));
        return;
      }
      chunks.push(buf);
    };
    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks));
    };
    const onError = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const onAborted = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error("Request aborted."));
    };
    request.on("data", onData);
    request.once("end", onEnd);
    request.once("error", onError);
    request.once("aborted", onAborted);
  });
  try {
    return JSON.parse(body.toString("utf8"));
  } catch {
    throw new OpensteerError({
      code: "bad_request",
      message: "App API request body must be valid JSON.",
    });
  }
}

/**
 * Where an entry goes once its ticket is spent: the path it named, if a browser reads it as an
 * address of this app (cleaned as every app path is, `appRequestPath`); else the app's root. A
 * browser reads `/\elsewhere` as `//elsewhere`, another host.
 */
function ownPath(path: string, origin: string): string {
  try {
    appRequestPath(path);
    return new URL(path, origin).origin === origin ? path : "/";
  } catch {
    return "/";
  }
}

interface PluginPageGatewayOptions {
  /** Every plugin's page, whatever part serves it. */
  pages: Pick<PluginPages, "page" | "respond" | "connect">;
  /** Same-origin owner API bridge (`/__opensteer/*`). Absent disables bridge endpoints. */
  bridge?: Pick<AppBridgeService, "info" | "rpc" | "openEvents">;
  /** The bridge a phone interface's screens have instead: plugin calls as the person, nothing more. */
  screensBridge?: Pick<AppBridgeService, "info" | "rpc" | "openEvents">;
  identity: Pick<IdentityService, "isSessionCurrent">;
  /** Whether a login of the person's other devices may open a page now. */
  devicesAllowed?: () => boolean;
  signingKey: Uint8Array;
  canonicalOrigin: string;
  /** This Home's own Deployment id, used to admit its custom desktop UI origin as a frame ancestor. */
  deploymentId: DeploymentId;
  /** A real origin holds one person's logins and storage, so shared Deployments have none. */
  realOrigins: boolean;
  /**
   * A networked Home's app host suffix: its apps are at `https://<appkey>.<suffix>`, decided by
   * the request's Host alone, never by the Connect edge's header.
   */
  appHostSuffix?: string;
}

/**
 * A plugin's page at its own origin: `https://<key>.<suffix>` on a networked Home, a Connect or
 * loopback name on a Mac. It admits the signed-in owner by a one-use ticket and then a signed
 * cookie bound to one activation of the plugin, isolates the page from the Home's origin, and
 * answers with whatever part serves the page (`PluginPages`).
 */
export class PluginPageGateway {
  readonly #tickets = new Map<string, { identity: AppIdentity; expiry: number }>();
  readonly #sockets = new Map<Duplex, number>();
  readonly #admitted = new Map<
    string,
    Set<{ controller: AbortController; socket: Duplex; sessionId: string; check: () => void }>
  >();
  readonly #options: PluginPageGatewayOptions;
  /** Desktop UI origins permitted to frame this Home's apps: stock desktop plus this Home's own UI. */
  readonly #desktopParents: readonly string[];
  constructor(options: PluginPageGatewayOptions) {
    this.#options = options;
    this.#desktopParents = [desktopHostRouteOrigin, desktopHomeUiOrigin(options.deploymentId)];
  }

  /** A removed plugin's live responses and upgrades end at once, not at the next recheck. */
  revoke(pluginId: string): void {
    for (const entry of this.#admitted.get(pluginId) ?? []) {
      entry.controller.abort();
      entry.socket.destroy();
    }
    this.#admitted.delete(pluginId);
  }

  /** A login ended, or may not be used now. What it has open is asked about at once. */
  recheck(sessionId: AuthSessionId): void {
    for (const entries of this.#admitted.values())
      for (const entry of entries) if (entry.sessionId === sessionId) entry.check();
  }

  /**
   * An app's own HTML never runs on the signed-in Host's origin. A Host with
   * no app address — a networked Home — refuses to open it at all, rather
   * than fall back to a frame on that origin.
   */
  requireAppAddress(): void {
    if (this.#options.realOrigins) return;
    throw new OpensteerError({
      code: "conflict",
      message: "Apps can’t open in this Opensteer yet: it has no separate address for them.",
      reason: appAddressUnavailableReason,
    });
  }

  /** An owner's one-use entry to the page at its own origin, at `path` in it (its root by default). */
  entryUrl(
    appId: string,
    session: AuthenticatedSession,
    theme: AppTheme,
    headers: Readonly<Record<string, string | readonly string[] | undefined>>,
    path = "/",
  ): string | undefined {
    if (!this.#options.realOrigins) return undefined;
    const canonical = new URL(this.#options.canonicalOrigin);
    const host = typeof headers.host === "string" ? headers.host : "";
    const suffix = this.#options.appHostSuffix;
    const connect =
      /^connect-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([a-z0-9.-]+)$/u.exec(
        host,
      );
    let origin: string;
    if (suffix !== undefined) {
      // Only on the Home's own canonical surface, the one address a networked Home has.
      // The Home's own name, with HTTPS's default port or without it.
      if (host.toLowerCase().replace(/:443$/u, "") !== canonical.host) return undefined;
      origin = this.#networkedOrigin(appId, suffix);
    } else if (connect)
      origin = `https://${appOriginKey(appId)}-${connect[1]!.replaceAll("-", "")}.${connect[2]}`;
    else if (
      canonical.protocol === "http:" &&
      loopbackParents.includes(canonical.hostname) &&
      loopbackParents.some((name) => host === name + (canonical.port && `:${canonical.port}`))
    ) {
      const agent = typeof headers["user-agent"] === "string" ? headers["user-agent"] : "";
      if (/Safari/iu.test(agent) && !/Chrome|Chromium|CriOS|Edg|OPR/iu.test(agent))
        return undefined;
      origin = `http://${appOriginKey(appId)}.localhost${canonical.port ? `:${canonical.port}` : ""}`;
    } else return undefined;
    const now = Date.now();
    for (const [ticket, value] of this.#tickets)
      if (value.expiry <= now) this.#tickets.delete(ticket);
    if (this.#tickets.size >= 4_096) this.#tickets.delete(this.#tickets.keys().next().value!);
    const ticket = randomBytes(32).toString("base64url");
    this.#tickets.set(ticket, {
      identity: {
        appId,
        origin,
        userId: session.user.id,
        sessionId: session.id,
        theme,
        expiry: now + cookieLifetime,
      },
      expiry: now + 60_000,
    });
    return `${origin}${path}${path.includes("?") ? "&" : "?"}${appOriginTicketParameter}=${ticket}`;
  }

  installHttp(app: FastifyInstance): void {
    app.addHook("onRequest", async (request, reply) => {
      if (!hasAppAuthority(request.headers, this.#options)) return;
      // Fastify still runs post-response hooks after a hijacked response finishes.
      reply.hijack();
      const controller = new AbortController();
      const cleanup = this.#track(request.raw.socket, controller);
      reply.raw.once("close", () => {
        cleanup();
        controller.abort();
      });
      try {
        const mode = this.#authority(request.headers);
        if (request.headers["service-worker"] !== undefined) {
          const body = "Service workers are not permitted in Opensteer apps.";
          reply.raw.writeHead(403, {
            ...appOriginHeaders(mode),
            "cache-control": "private, no-store",
            "content-type": "text/plain; charset=utf-8",
            "content-length": Buffer.byteLength(body),
            connection: "close",
          });
          request.raw.resume();
          reply.raw.end(request.method === "HEAD" ? undefined : body);
          return;
        }
        if (!this.#isolated(request.raw, mode.origin, false))
          throw new Error("App request refused");
        const { identity, admitted, cookie, path, entry } = await this.#admit(request.raw, mode);
        if (
          entry &&
          (this.#options.appHostSuffix !== undefined || admitted.page.previewSession) &&
          request.method === "GET"
        ) {
          // A networked Home's entry, an owner's ticket or a share link: it leaves the address
          // before the app's document, or any request of it, exists; the app loads with its cookie
          // alone. A ticket is spent here; a link is not. A frame whose browser withholds that
          // cookie fails at once, and its view offers to retry.
          reply.raw.writeHead(303, {
            ...appOriginHeaders(mode),
            location: ownPath(path, mode.origin),
            "cache-control": "private, no-store",
            "referrer-policy": "no-referrer",
            "content-length": "0",
            ...(cookie ? cookieHeaders(cookie) : {}),
          });
          request.raw.resume();
          reply.raw.end();
          return;
        }
        const bridgePath = bridgeSubpath(path);
        if (bridgePath !== null) {
          await this.#handleBridge({
            request: request.raw,
            reply: reply.raw,
            method: request.method,
            pathname: bridgePath,
            mode,
            identity,
            admitted,
            cookie,
            controller,
          });
          return;
        }
        this.#recheck(identity, controller, request.raw.socket);
        const result = await this.#respond(identity, admitted, {
          originMode: mode,
          path,
          method: request.method,
          headers: request.headers,
          body: request.raw,
          signal: controller.signal,
        });
        if (controller.signal.aborted) {
          result.body.destroy();
          return;
        }
        const headers = { ...result.headers, ...appOriginHeaders(mode) };
        if (admitted.page.previewSession)
          headers["permissions-policy"] += ", clipboard-read=(), clipboard-write=()";
        if (cookie) {
          Object.assign(
            headers,
            cookieHeaders([cookie, ...[result.headers["set-cookie"] ?? []].flat()], "isolated-app"),
          );
        }
        if (entry || admitted.page.previewSession) headers["cache-control"] = "private, no-store";
        reply.raw.writeHead(result.status, headers);
        result.body.on("error", () => reply.raw.destroy());
        result.body.pipe(reply.raw);
      } catch (error) {
        if (controller.signal.aborted) return;
        const mode = this.#safeAuthority(request.headers);
        const refusal =
          "<title>Opensteer app</title><body><p>Open this app from Opensteer.</p></body>";
        // On a networked Home the refusal never says it is ready: a view that loads it (an expired
        // ticket, a cookie its browser withheld) settles to its retry, not to this page.
        const html =
          this.#options.appHostSuffix !== undefined
            ? `<!doctype html><meta charset="utf-8">${refusal}`
            : prepareAppHtml(refusal, "light", true, { bridgeAvailable: false });
        reply.raw.writeHead(
          error && typeof error === "object" && "statusCode" in error && error.statusCode === 413
            ? 413
            : error instanceof NoAppAddress
              ? 404
              : 403,
          {
            ...appOriginHeaders(mode),
            "cache-control": "private, no-store",
            "content-type": "text/html; charset=utf-8",
            "content-length": Buffer.byteLength(html),
            connection: "close",
          },
        );
        request.raw.resume();
        reply.raw.end(request.method === "HEAD" ? undefined : html);
      }
    });
    app.addHook("preClose", async () => {
      for (const socket of this.#sockets.keys()) socket.destroy();
    });
  }

  installUpgrades(app: FastifyInstance): void {
    const server = app.server;
    const inherited = server.listeners("upgrade") as UpgradeListener[];
    server.removeAllListeners("upgrade");
    server.on("upgrade", (request: IncomingMessage, socket: Duplex, head: Buffer) => {
      if (!hasAppAuthority(request.headers, this.#options)) {
        for (const listener of inherited) listener.call(server, request, socket, head);
        return;
      }
      socket.on("error", () => undefined);
      const controller = new AbortController();
      this.#track(socket, controller);
      socket.pause();
      void this.#upgrade(request, socket, head, controller);
    });
  }

  async #upgrade(
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    controller: AbortController,
  ): Promise<void> {
    try {
      const mode = this.#authority(request.headers);
      if (!this.#isolated(request, mode.origin, true)) throw new Error("App upgrade refused");
      const { identity, admitted, cookie, path, entry } = await this.#admit(request, mode);
      if (bridgeSubpath(path) !== null) throw new Error("App bridge does not accept upgrades");
      // Only a page a server serves has sockets; static pages and a sandbox page have none.
      if (admitted.page.source !== "server") throw new Error("Only a server's page has sockets");
      this.#recheck(identity, controller, socket);
      const { stream, port } = await this.#options.pages.connect(
        admitted.userId,
        identity.appId,
        admitted.page,
        controller.signal,
      );
      if (controller.signal.aborted) {
        stream.destroy();
        return;
      }
      const headers = appOriginRequestHeaders(request.headers, !!admitted.page.previewSession);
      appOriginLoopbackHeaders(headers, mode, port);
      headers.connection = "Upgrade";
      headers.upgrade = request.headers.upgrade ?? "websocket";
      const upstream = httpRequest({
        host: "127.0.0.1",
        port,
        path,
        method: request.method,
        headers,
        createConnection: () => stream,
        signal: controller.signal,
      });
      upstream.on("error", () => socket.destroy());
      stream.on("error", () => socket.destroy());
      controller.signal.addEventListener(
        "abort",
        () => {
          upstream.destroy();
          stream.destroy();
        },
        { once: true },
      );
      const writeHeaders = (response: IncomingMessage, upgrade: boolean) => {
        const outgoing = appOriginResponseHeaders(response.headers, mode);
        if (admitted.page.previewSession) {
          delete outgoing.location;
          delete outgoing.refresh;
        }
        outgoing.connection = upgrade ? "Upgrade" : "close";
        if (upgrade) outgoing.upgrade = response.headers.upgrade ?? "websocket";
        if (cookie) {
          Object.assign(
            outgoing,
            cookieHeaders([cookie, ...[outgoing["set-cookie"] ?? []].flat()], "isolated-app"),
          );
        }
        if (entry) outgoing["cache-control"] = "private, no-store";
        const lines = Object.entries(outgoing).flatMap(([name, value]) =>
          (Array.isArray(value) ? value : [value]).map((item) => `${name}: ${item}`),
        );
        socket.write(
          `HTTP/1.1 ${response.statusCode ?? 502} ${response.statusMessage ?? ""}\r\n${lines.join("\r\n")}\r\n\r\n`,
        );
      };
      upstream.once("response", (response) => {
        writeHeaders(response, false);
        response.on("error", () => socket.destroy());
        response.pipe(socket);
      });
      upstream.once("upgrade", (response, tunnel, upstreamHead) => {
        writeHeaders(response, true);
        if (upstreamHead.length) socket.write(upstreamHead);
        if (head.length) tunnel.write(head);
        tunnel.on("error", () => socket.destroy());
        tunnel.once("close", () => socket.destroy());
        socket.once("close", () => tunnel.destroy());
        socket.pipe(tunnel).pipe(socket);
        socket.resume();
      });
      upstream.end();
    } catch {
      if (!socket.destroyed)
        socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    }
  }

  #authority(headers: IncomingHttpHeaders): AppOriginMode & { appId: string } {
    if (!this.#options.realOrigins) throw new Error("This Host has no app addresses");
    const suffix = this.#options.appHostSuffix;
    if (suffix !== undefined) {
      // The Host alone names the app; the Connect edge's header means nothing here.
      const appId = appIdFromAppHost(
        headers.host ?? "",
        suffix,
        new URL(this.#options.canonicalOrigin).port,
      );
      if (appId === null) throw new NoAppAddress("No app has this address");
      return {
        appId,
        origin: this.#networkedOrigin(appId, suffix),
        parents: [new URL(this.#options.canonicalOrigin).origin, ...this.#desktopParents],
      };
    }
    const forwarded = headers[appOriginHeader];
    const origin =
      forwarded === undefined
        ? `http://${(headers.host ?? "").toLowerCase()}`
        : typeof forwarded === "string"
          ? forwarded
          : "";
    if (!isAppOriginUrl(origin) || new URL(origin).origin !== origin)
      throw new Error("Invalid app authority");
    const url = new URL(origin);
    const appId = appIdFromHostname(url.hostname)!;
    const parents = [...this.#desktopParents];
    const connect = /^[a-z2-7]{26}-([0-9a-f]{32})\.(.+)$/u.exec(url.hostname);
    if (url.protocol === "https:" && connect) {
      const hex = connect[1]!;
      parents.push(
        `https://connect-${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}.${connect[2]}`,
      );
    } else if (url.protocol === "http:" && /^[a-z2-7]{26}\.localhost$/u.test(url.hostname)) {
      for (const host of loopbackParents)
        parents.push(`http://${host}${url.port ? `:${url.port}` : ""}`);
    } else throw new Error("Invalid app authority");
    return { appId, origin, parents };
  }
  /**
   * A networked Home's page origin: `https://<key>.<suffix>`, at the port the Home's own canonical
   * origin names (none for 443): whatever puts the Home at that port puts its pages there too.
   */
  #networkedOrigin(appId: string, suffix: string): string {
    const port = new URL(this.#options.canonicalOrigin).port;
    return `https://${appOriginKey(appId)}.${suffix}${port && `:${port}`}`;
  }
  #safeAuthority(headers: IncomingHttpHeaders): AppOriginMode {
    try {
      return this.#authority(headers);
    } catch {
      return { origin: "", parents: this.#desktopParents };
    }
  }
  #isolated(request: IncomingMessage, origin: string, upgrade: boolean): boolean {
    if (upgrade) return request.headers.origin === origin;
    const site = request.headers["sec-fetch-site"];
    if (site === undefined)
      return request.headers.origin === undefined || request.headers.origin === origin;
    return (
      site === "same-origin" ||
      site === "none" ||
      (["GET", "HEAD"].includes(request.method ?? "") &&
        request.headers["sec-fetch-mode"] === "navigate")
    );
  }
  /** Only real top-level or iframe document loads receive a version-bound bridge token, never JS fetch(). */
  #isBridgeDocumentLoad(method: string, headers: IncomingHttpHeaders): boolean {
    if (method !== "GET") return false;
    const mode = headers["sec-fetch-mode"];
    if (mode !== undefined && mode !== "navigate") return false;
    const dest = headers["sec-fetch-dest"];
    if (dest !== undefined && dest !== "document" && dest !== "iframe") return false;
    return true;
  }
  /** Stricter same-origin Fetch Metadata check for `/__opensteer/api/*`. */
  #isolatedBridge(request: IncomingMessage, origin: string): boolean {
    const site = request.headers["sec-fetch-site"];
    if (site !== undefined && site !== "same-origin") return false;
    const dest = request.headers["sec-fetch-dest"];
    if (dest !== undefined && dest !== "empty") return false;
    if (request.headers["sec-fetch-mode"] === "navigate") return false;
    if (request.headers.origin !== undefined && request.headers.origin !== origin) return false;
    if (
      site === undefined &&
      typeof request.headers.referer === "string" &&
      request.headers.referer !== origin &&
      !request.headers.referer.startsWith(`${origin}/`)
    ) {
      return false;
    }
    return true;
  }
  async #handleBridge(input: {
    readonly request: IncomingMessage;
    readonly reply: ServerResponse;
    readonly method: string;
    readonly pathname: string;
    readonly mode: AppOriginMode & { appId: string };
    readonly identity: AppIdentity;
    readonly admitted: Admitted;
    readonly cookie: string | undefined;
    readonly controller: AbortController;
  }): Promise<void> {
    const baseHeaders: Record<string, string | string[]> = {
      ...appOriginHeaders(input.mode),
      "cache-control": "private, no-store",
      ...(input.cookie ? cookieHeaders(input.cookie) : {}),
    };
    const sendJson = (status: number, body: unknown, extraHeaders?: Record<string, string>) => {
      const payload = JSON.stringify(body);
      input.reply.writeHead(status, {
        ...baseHeaders,
        ...extraHeaders,
        "content-type": "application/json; charset=utf-8",
        "content-length": Buffer.byteLength(payload),
      });
      if (extraHeaders?.connection !== "close") input.request.resume();
      input.reply.end(input.method === "HEAD" ? undefined : payload);
    };
    const sendText = (status: number, contentType: string, text: string) => {
      input.reply.writeHead(status, {
        ...baseHeaders,
        "content-type": contentType,
        "content-length": Buffer.byteLength(text),
      });
      input.request.resume();
      input.reply.end(input.method === "HEAD" ? undefined : text);
    };

    const bridge =
      input.admitted.page.source === "screens" ? this.#options.screensBridge : this.#options.bridge;
    if (!bridge || input.admitted.page.previewSession) {
      sendJson(404, { ok: false, error: { code: "not_found", message: "Not found" } });
      return;
    }
    const { pathname, method } = input;
    const ownerId = input.admitted.userId;
    const appId = input.identity.appId;

    if (pathname === `${appBridgePathPrefix}/sdk.js` && (method === "GET" || method === "HEAD")) {
      sendText(200, "application/javascript; charset=utf-8", appSdkStandaloneJs);
      return;
    }
    if (pathname === `${appBridgePathPrefix}/sdk.d.ts` && (method === "GET" || method === "HEAD")) {
      sendText(200, "text/plain; charset=utf-8", appSdkDts);
      return;
    }

    if (
      pathname !== `${appBridgePathPrefix}/api/info` &&
      pathname !== `${appBridgePathPrefix}/api/rpc` &&
      pathname !== `${appBridgePathPrefix}/api/events`
    ) {
      sendJson(404, { ok: false, error: { code: "not_found", message: "Not found" } });
      return;
    }

    if (!this.#isolatedBridge(input.request, input.mode.origin)) {
      sendJson(403, {
        ok: false,
        error: { code: "forbidden", message: "App API requests must be same-origin fetch calls." },
      });
      return;
    }

    try {
      if (pathname === `${appBridgePathPrefix}/api/info`) {
        if (method !== "GET" && method !== "HEAD") {
          sendJson(405, {
            ok: false,
            error: { code: "bad_request", message: "Method not allowed" },
          });
          return;
        }
        const rawHeader = input.request.headers[appBridgeTokenHeader];
        let calledVersion: number | undefined;
        let generation: number | undefined;
        if (rawHeader !== undefined) {
          const verified = this.#verifyBridgeToken(
            typeof rawHeader === "string" ? rawHeader : undefined,
            input.identity,
          );
          if (!verified) {
            sendJson(403, {
              ok: false,
              error: {
                code: "forbidden",
                reason: "app-version-token-required",
                message: "Reload this app to use the Opensteer API.",
              },
            });
            return;
          }
          calledVersion = verified.version;
          generation = verified.generation;
        }
        const info = await bridge.info(
          ownerId,
          appId,
          input.identity.theme,
          calledVersion,
          generation,
        );
        if (input.controller.signal.aborted) return;
        sendJson(200, info);
        return;
      }

      if (pathname === `${appBridgePathPrefix}/api/rpc`) {
        if (method !== "POST") {
          sendJson(405, {
            ok: false,
            error: { code: "bad_request", message: "App RPC calls must use POST." },
          });
          return;
        }
        if (input.request.headers[appBridgeRequestHeader] !== "1") {
          sendJson(403, {
            ok: false,
            error: { code: "forbidden", message: "Missing Opensteer app request header." },
          });
          return;
        }
        const rawToken = input.request.headers[appBridgeTokenHeader];
        const token = this.#verifyBridgeToken(
          typeof rawToken === "string" ? rawToken : undefined,
          input.identity,
        );
        if (!token) {
          sendJson(403, {
            ok: false,
            error: {
              code: "forbidden",
              reason: "app-version-token-required",
              message: "Reload this app to use the Opensteer API.",
            },
          });
          return;
        }
        const contentType = String(input.request.headers["content-type"] ?? "");
        if (!/^application\/json(?:\s*;|$)/iu.test(contentType.trim())) {
          sendJson(415, {
            ok: false,
            error: { code: "bad_request", message: "App RPC calls must send application/json." },
          });
          return;
        }
        const body = await readBoundedJsonBody(input.request, appBridgeRpcMaxBytes);
        if (input.controller.signal.aborted) return;
        const result = await bridge.rpc(ownerId, appId, body, {
          calledVersion: token.version,
          generation: token.generation,
          signal: input.controller.signal,
        });
        if (input.controller.signal.aborted) return;
        sendJson(200, { ok: true, result });
        return;
      }

      // GET /__opensteer/api/events (SSE)
      if (method !== "GET") {
        sendJson(405, {
          ok: false,
          error: { code: "bad_request", message: "Event stream must use GET." },
        });
        return;
      }
      const queryStart = (input.request.url ?? "").indexOf("?");
      const eventQuery = new URLSearchParams(
        queryStart >= 0 ? (input.request.url ?? "").slice(queryStart + 1) : "",
      );
      const eventToken = this.#verifyBridgeToken(
        eventQuery.get("token") ?? undefined,
        input.identity,
      );
      if (!eventToken) {
        sendJson(403, {
          ok: false,
          error: {
            code: "forbidden",
            reason: "app-version-token-required",
            message: "Reload this app to use the Opensteer API.",
          },
        });
        return;
      }
      this.#recheck(input.identity, input.controller, input.request.socket);
      let headersWritten = false;
      await bridge.openEvents({
        userId: ownerId,
        appId,
        sessionId: input.identity.sessionId,
        calledVersion: eventToken.version,
        generation: eventToken.generation,
        kinds: eventQuery.get("kinds") ?? "*",
        signal: input.controller.signal,
        write: (chunk) => {
          if (input.reply.writableEnded || input.controller.signal.aborted) return;
          if (!headersWritten) {
            headersWritten = true;
            input.reply.writeHead(200, {
              ...baseHeaders,
              "content-type": "text/event-stream; charset=utf-8",
              "cache-control": "private, no-cache, no-transform",
              connection: "keep-alive",
              "x-accel-buffering": "no",
            });
          }
          input.reply.write(chunk);
        },
        end: () => {
          if (headersWritten && !input.reply.writableEnded) input.reply.end();
        },
      });
    } catch (error) {
      if (input.controller.signal.aborted || input.reply.headersSent) return;
      if (error && typeof error === "object" && "statusCode" in error && error.statusCode === 413) {
        sendJson(
          413,
          {
            ok: false,
            error: { code: "bad_request", message: "App API request body exceeds 256 KiB limit." },
          },
          { connection: "close" },
        );
        return;
      }
      if (error instanceof OpensteerError) {
        sendJson(bridgeErrorStatus(error.code), {
          ok: false,
          error: {
            code: error.code,
            message: error.message,
            ...(error.reason ? { reason: error.reason } : {}),
            ...(error.next ? { next: error.next } : {}),
            retryable: error.retryable,
          },
        });
        return;
      }
      sendJson(500, {
        ok: false,
        error: { code: "internal", message: "App API request failed.", retryable: false },
      });
    }
  }
  async #admit(request: IncomingMessage, mode: AppOriginMode & { appId: string }) {
    const raw = request.url ?? "/";
    const query = raw.indexOf("?");
    const fields = query < 0 ? [] : raw.slice(query + 1).split("&");
    // An entry is a parameter spelled exactly, unencoded, in the raw query, once: any other
    // spelling is no entry (so whatever is redeemable is what the Home's proxy redacts).
    const named = (name: string) =>
      fields.filter((field) => field === name || field.startsWith(`${name}=`));
    const tickets = named(appOriginTicketParameter);
    const valueOf = (field: string | undefined) =>
      field === undefined ? null : field.slice(field.indexOf("=") + 1 || field.length);
    const ticket = valueOf(tickets[0]);
    // On a networked Home a ticket is an entry, and an entry is a GET (that spends the ticket):
    // any other request naming one neither spends it nor goes on with the cookie.
    const entryOnly = this.#options.appHostSuffix !== undefined && tickets.length > 0;
    if (entryOnly && request.method !== "GET") throw new Error("An entry is a GET");
    if (tickets.length > 1) throw new Error("An entry names one way in");
    const fromCookie = async () => {
      const cookie = (request.headers.cookie ?? "")
        .split(/; ?/u)
        .find((pair) => pair.startsWith(`${appGatewayCookieName}=`));
      const held = this.#verify(cookie?.slice(appGatewayCookieName.length + 1));
      if (!held || held.appId !== mode.appId || held.origin !== mode.origin) return undefined;
      const admitted = await this.#authorize(held).catch(() => undefined);
      return admitted ? { identity: held, admitted } : undefined;
    };
    let admittedNow: { identity: AppIdentity; admitted: Admitted } | undefined;
    let minted = false;
    if (ticket !== null) {
      const entry = this.#tickets.get(ticket);
      this.#tickets.delete(ticket);
      if (
        entry &&
        entry.expiry > Date.now() &&
        entry.identity.appId === mode.appId &&
        entry.identity.origin === mode.origin
      ) {
        const admitted = await this.#authorize(entry.identity);
        if (admitted.page.previewSession && (request.method !== "GET" || request.headers.upgrade))
          throw new Error("A preview must open as a document");
        admittedNow = {
          identity: {
            ...entry.identity,
            version: admitted.page.version,
            generation: admitted.page.generation,
          },
          admitted,
        };
        minted = true;
      } else if (entryOnly) throw new Error("App entry is not current");
    }
    if (!admittedNow) {
      admittedNow = await fromCookie();
      if (!admittedNow) throw new Error("App identity required");
    }
    const { identity, admitted } = admittedNow;
    // Preserve the app's path and query bytes except for the entry parameter as spelled.
    const kept = fields.filter((field) => !tickets.includes(field));
    const path = query < 0 ? raw : raw.slice(0, query) + (kept.length ? `?${kept.join("&")}` : "");
    return {
      identity,
      admitted,
      path,
      entry: tickets.length > 0,
      cookie: minted
        ? `${appGatewayCookieName}=${this.#sign(identity)}; HttpOnly; Secure; SameSite=None; Partitioned; Path=/; Max-Age=${cookieLifetime / 1_000}`
        : undefined,
    };
  }
  /** The answer for an admitted owner request: the plugin's page, from the part that serves it. */
  #respond(
    identity: AppIdentity,
    admitted: Admitted,
    input: {
      readonly originMode: AppOriginMode;
      readonly path: string;
      readonly method: string;
      readonly headers: IncomingHttpHeaders;
      readonly body: IncomingMessage;
      readonly signal: AbortSignal;
    },
  ): Promise<AppHttpResponse> {
    const bridge =
      admitted.page.source === "screens" ? this.#options.screensBridge : this.#options.bridge;
    const bridgeToken =
      bridge &&
      !admitted.page.previewSession &&
      this.#isBridgeDocumentLoad(input.method, input.headers)
        ? this.#signBridgeToken({
            appId: identity.appId,
            userId: admitted.userId,
            sessionId: identity.sessionId,
            origin: identity.origin,
            theme: identity.theme,
            version: admitted.page.version,
            generation: admitted.page.generation,
            expiry: identity.expiry,
          })
        : undefined;
    return this.#options.pages.respond(admitted.userId, admitted.page, {
      ...input,
      pluginId: identity.appId,
      theme: identity.theme,
      prefix: "",
      ...(bridgeToken ? { bridgeToken } : {}),
    });
  }
  #signBridgeToken(claims: AppBridgeToken): string {
    const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
    return `${payload}.${createHmac("sha256", this.#options.signingKey).update(bridgeTokenDomain).update(payload).digest("base64url")}`;
  }
  #verifyBridgeToken(
    raw: string | undefined,
    expected: Pick<AppBridgeToken, "appId" | "userId" | "sessionId" | "origin" | "theme">,
  ): AppBridgeToken | undefined {
    if (!raw || raw.length > 4_096) return undefined;
    const [payload, signature, extra] = raw.split(".");
    if (!payload || !signature || extra !== undefined) return undefined;
    const mac = createHmac("sha256", this.#options.signingKey)
      .update(bridgeTokenDomain)
      .update(payload)
      .digest();
    const provided = Buffer.from(signature, "base64url");
    if (provided.length !== mac.length || !timingSafeEqual(provided, mac)) return undefined;
    try {
      const parsed = bridgeTokenSchema.safeParse(
        JSON.parse(Buffer.from(payload, "base64url").toString()),
      );
      if (!parsed.success || parsed.data.expiry <= Date.now()) return undefined;
      if (
        parsed.data.appId !== expected.appId ||
        parsed.data.userId !== expected.userId ||
        parsed.data.sessionId !== expected.sessionId ||
        parsed.data.origin !== expected.origin ||
        parsed.data.theme !== expected.theme
      ) {
        return undefined;
      }
      return parsed.data;
    } catch {
      return undefined;
    }
  }
  #sign(identity: AppIdentity): string {
    const payload = Buffer.from(JSON.stringify(identity)).toString("base64url");
    return `${payload}.${createHmac("sha256", this.#options.signingKey).update(payload).digest("base64url")}`;
  }
  #verify(cookie: string | undefined): AppIdentity | undefined {
    if (!cookie || cookie.length > 4_096) return undefined;
    const [payload, signature, extra] = cookie.split(".");
    if (!payload || !signature || extra !== undefined) return undefined;
    const expected = createHmac("sha256", this.#options.signingKey).update(payload).digest();
    const provided = Buffer.from(signature, "base64url");
    if (provided.length !== expected.length || !timingSafeEqual(provided, expected))
      return undefined;
    try {
      const parsed = identitySchema.safeParse(
        JSON.parse(Buffer.from(payload, "base64url").toString()),
      );
      return parsed.success && parsed.data.expiry > Date.now() ? parsed.data : undefined;
    } catch {
      return undefined;
    }
  }
  /** Confirms the owner's session and the page's activation on every request: one statement. */
  async #authorize(identity: AppIdentity): Promise<Admitted> {
    if (identity.expiry <= Date.now()) throw new Error("App session ended");
    const local = this.#options.devicesAllowed?.() === false ? { remote: false } : undefined;
    if (
      !(await this.#options.identity.isSessionCurrent(identity.sessionId, identity.userId, local))
    )
      throw new Error("App session ended");
    const page = await this.#options.pages.page(identity.userId, identity.appId);
    if (
      !page ||
      (page.previewSession !== undefined && page.previewSession !== identity.sessionId) ||
      (identity.version !== undefined && page.version !== identity.version) ||
      (identity.generation !== undefined && page.generation !== identity.generation)
    )
      throw new Error("App page version ended");
    return { userId: identity.userId, page };
  }
  #track(socket: Duplex, controller: AbortController): () => void {
    this.#sockets.set(socket, (this.#sockets.get(socket) ?? 0) + 1);
    let active = true;
    const cleanup = () => {
      if (!active) return;
      active = false;
      const count = this.#sockets.get(socket) ?? 1;
      if (count <= 1) this.#sockets.delete(socket);
      else this.#sockets.set(socket, count - 1);
      socket.off("close", close);
    };
    const close = () => {
      cleanup();
      controller.abort();
    };
    socket.once("close", close);
    return cleanup;
  }
  #recheck(identity: AppIdentity, controller: AbortController, socket: Duplex): void {
    if (controller.signal.aborted) return;
    const admitted = this.#admitted.get(identity.appId) ?? new Set();
    const end = () => {
      controller.abort();
      socket.destroy();
    };
    const check = () => void this.#authorize(identity).catch(end);
    const entry = { controller, socket, sessionId: identity.sessionId, check };
    admitted.add(entry);
    this.#admitted.set(identity.appId, admitted);
    controller.signal.addEventListener(
      "abort",
      () => {
        admitted.delete(entry);
        if (!admitted.size && this.#admitted.get(identity.appId) === admitted)
          this.#admitted.delete(identity.appId);
      },
      { once: true },
    );
    let timer: ReturnType<typeof setTimeout>;
    const schedule = () => {
      if (controller.signal.aborted) return;
      timer = setTimeout(() => {
        void this.#authorize(identity).then(schedule, end);
      }, 30_000);
      timer.unref();
    };
    controller.signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
    schedule();
  }
}

const unavailable = (reason?: string) =>
  new OpensteerError({
    code: "not_found",
    message: "Plugin page is unavailable",
    ...(reason ? { reason } : {}),
  });
const owner = { caller: "personal", mode: "automatic" } as const;
const stateMessage = {
  stopped: "This app's server is stopped. Start it from Apps.",
  failed: "This app's server failed. Start it again from Apps.",
  offline: "This app's computer is offline. The app comes back when that computer reconnects.",
} as const;

export interface PluginPageRequest {
  readonly pluginId: string;
  readonly theme: AppTheme;
  /** The capability path the page is served under; empty at the page's own origin. */
  readonly prefix: string;
  readonly path: string;
  readonly method: string;
  readonly headers: IncomingHttpHeaders;
  readonly body?: Readable;
  readonly signal: AbortSignal;
  /** Set when the page is served at its own origin, where the bridge is available. */
  readonly originMode?: AppOriginMode;
  readonly bridgeToken?: string;
}

export interface PluginPagesOptions {
  readonly previews?: TaskPreviews;
  /** The one page check: Off, and whether the active version has a page. One statement. */
  readonly catalogue: Pick<PluginCatalogue, "page" | "pageView">;
  readonly plugins: Pick<PluginStore, "get">;
  readonly assertOwner: (user: UserId) => Promise<void>;
  readonly pages: Pick<PagesPart, "response" | "errorResponse">;
  readonly server: Pick<ServerPart, "connect">;
  readonly sandbox: Pick<PluginService, "page" | "readStream" | "discardStream">;
  /** The active phone interface's screens, served as a page of their own build's id. */
  readonly screens?: Pick<UiBuildService, "screens">;
}

/**
 * Each build's screens are a page id of their own, and each time the build is made active is a
 * generation: a session opened under an earlier activation ends, even when the build is active
 * again.
 */
const screensPage = (name: string, activation: number): PluginPage => ({
  name,
  version: 1,
  generation: activation,
  source: "screens",
  state: "running",
});

/**
 * Every plugin's page, whatever part serves it: stored static pages, a server on a computer, or
 * the sandbox's own `ui/`. It is the one page target behind the gateway and the capability path,
 * with the same owner viewing boundary and response isolation for all three.
 */
export class PluginPages {
  readonly #views = new Map<string, { plugin: string; user: UserId }>();
  readonly #tokens = new Map<string, string>();
  /** A version's parts, read once per activation rather than once per request. */
  readonly #versions = new Map<string, Promise<PluginVersion>>();
  readonly #options: PluginPagesOptions;
  constructor(options: PluginPagesOptions) {
    this.#options = options;
  }

  get previews() {
    return this.#options.previews;
  }

  forget(plugin: string) {
    for (const [token, view] of this.#views)
      if (view.plugin === plugin) {
        this.#views.delete(token);
        this.#tokens.delete(`${view.user}:${plugin}`);
      }
  }

  async page(user: UserId, plugin: string): Promise<PluginPage | null> {
    if (this.previews?.has(plugin)) return this.previews.page(user, plugin);
    const screens = await this.#options.screens?.screens(plugin);
    if (screens) {
      await this.#options.assertOwner(user);
      return screensPage("Phone interface", screens.activation);
    }
    return this.#options.catalogue.page(user, plugin);
  }

  /** The page's capability path, at `path` in the page (its root by default). */
  async view(user: UserId, plugin: string, theme: "light" | "dark", path = "/") {
    await this.#options.assertOwner(user);
    const screens = await this.#options.screens?.screens(plugin);
    let page: PluginPage;
    if (screens) {
      page = screensPage("Phone interface", screens.activation);
    } else {
      const resolved = await this.#options.catalogue.pageView(user, plugin);
      if (resolved.kind === "off" && resolved.refused !== null)
        throw notAllowedByCompany(resolved.refused);
      if (resolved.kind !== "page")
        throw unavailable(resolved.kind === "off" ? pluginOffReason : pluginNoPageReason);
      page = resolved.page;
    }
    const pair = `${user}:${plugin}`;
    const token = this.#tokens.get(pair) ?? randomBytes(32).toString("base64url");
    this.#tokens.set(pair, token);
    this.#views.set(token, { plugin, user });
    return { path: `${pageRoute}/${plugin}/${theme}/${token}${path}`, title: page.name };
  }

  /** Whose view a capability path's token is, while that owner may still see the page. */
  async authorizeView(plugin: string, token: string) {
    const view = this.#views.get(token);
    if (!view || view.plugin !== plugin) throw unavailable();
    await this.#options.assertOwner(view.user);
    const page = await this.page(view.user, plugin);
    if (!page) throw unavailable();
    return { user: view.user, page };
  }

  /** A tunnel to the exact running generation of the server that serves the page, never a start. */
  connect(user: UserId, plugin: string, page: PluginPage, signal: AbortSignal) {
    if (page.previewSession) {
      if (!this.previews) throw unavailable();
      return this.previews.connect(user, plugin, signal);
    }
    return this.#options.server.connect(user, plugin, page.version, signal);
  }

  async respond(user: UserId, page: PluginPage, input: PluginPageRequest) {
    if (page.source === "server") return this.#serverPage(user, page, input);
    if (page.source === "screens") {
      const screens = await this.#options.screens?.screens(input.pluginId);
      if (!screens || screens.activation !== page.generation) throw unavailable();
      return this.#options.pages.response(input, screens.stored, input.bridgeToken);
    }
    const version = await this.#version(user, input.pluginId, page);
    if (page.source === "pages") {
      if (!version.pages) throw unavailable();
      return this.#options.pages.response(input, version.pages, input.bridgeToken);
    }
    if (!version.sandbox) throw unavailable();
    return this.#sandboxPage(input, version.sandbox.deploymentId);
  }

  #version(user: UserId, plugin: string, page: PluginPage) {
    const key = JSON.stringify([user, plugin, page.version, page.generation]);
    let version = this.#versions.get(key);
    if (!version) {
      version = this.#options.plugins.get(user, plugin, page.version).then((record) => {
        if (!record?.version) throw unavailable();
        return record.version;
      });
      this.#versions.set(key, version);
      if (this.#versions.size > 200) this.#versions.delete(this.#versions.keys().next().value!);
      const claimed = version;
      void version.catch(() => {
        if (this.#versions.get(key) === claimed) this.#versions.delete(key);
      });
    }
    return version;
  }

  /** Viewing never starts a server: a stopped one answers with why. */
  async #serverPage(user: UserId, page: PluginPage, input: PluginPageRequest) {
    const { pages } = this.#options;
    const wantsHtml = input.headers.accept?.includes("text/html") ?? input.path === "/";
    if (page.state !== "running")
      return pages.errorResponse(
        503,
        stateMessage[page.state],
        input.theme,
        wantsHtml,
        input.originMode,
      );
    try {
      return await requestAppHttp({
        ...input,
        ...(page.previewSession ? { preview: true as const } : {}),
        connect: (signal) => this.connect(user, input.pluginId, page, signal),
      });
    } catch (error) {
      if (input.signal.aborted) throw error;
      if (error && typeof error === "object" && "statusCode" in error && error.statusCode === 413)
        return pages.errorResponse(
          413,
          "App request exceeds the 32 MiB limit",
          input.theme,
          false,
          input.originMode,
        );
      if (error instanceof OpensteerError && error.code === "not_found")
        return pages.errorResponse(
          404,
          "This app is no longer available.",
          input.theme,
          wantsHtml,
          input.originMode,
        );
      if (page.previewSession) {
        if (error instanceof PreviewRedirectRefused)
          return pages.errorResponse(
            403,
            "The dev server tried to open a page outside this preview. Use a path on the same server.",
            input.theme,
            wantsHtml,
            input.originMode,
          );
        if (!(error instanceof PluginTunnelError && error.reason === "preview_offline"))
          return pages.errorResponse(
            503,
            "This preview is unavailable. Check the task’s computer and port, then reload.",
            input.theme,
            wantsHtml,
            input.originMode,
          );
        const response = pages.errorResponse(
          503,
          "The dev server isn’t running in this task. Start it here with your usual command, such as pnpm dev, and keep it running in the task. Waiting for it to start…",
          input.theme,
          wantsHtml,
          input.originMode,
        );
        // Retry only a document read. Never replay a form submission or socket.
        return wantsHtml && input.method === "GET"
          ? { ...response, headers: { ...response.headers, refresh: "3" } }
          : response;
      }
      return pages.errorResponse(
        503,
        "This app's server did not answer. Try again, or restart it from Apps.",
        input.theme,
        wantsHtml,
        input.originMode,
      );
    }
  }

  /** The sandbox's own `ui/`, answered by the engine for the exact deployment that is active. */
  async #sandboxPage(input: PluginPageRequest, deployment: string): Promise<AppHttpResponse> {
    const { sandbox } = this.#options;
    appRequestPath(input.path);
    const headers = input.originMode
      ? appOriginRequestHeaders(input.headers)
      : appProxyHeaders(input.headers);
    delete headers["accept-encoding"];
    const requestBody =
      input.body && !["GET", "HEAD"].includes(input.method)
        ? await readBoundedResponse(
            new Response(Readable.toWeb(input.body) as ReadableStream<Uint8Array>),
            {
              maximumBytes: 1024 * 1024,
              signal: input.signal,
              sizeError: () =>
                Object.assign(new Error("Plugin page request exceeds 1 MiB"), { statusCode: 413 }),
            },
          )
        : new Uint8Array();
    const raw = await sandbox.page(
      {
        plugin: input.pluginId,
        version: deployment,
        request: {
          url: new URL(input.path, input.originMode?.origin ?? "http://plugin-page.internal").href,
          method: input.method,
          headers: Object.fromEntries(
            Object.entries(headers).map(([name, value]) => [
              name,
              Array.isArray(value) ? value.join(", ") : value,
            ]),
          ),
          body: Buffer.from(requestBody).toString("base64"),
        },
      },
      owner,
      input.signal,
    );
    const outgoing = input.originMode
      ? appOriginResponseHeaders(raw.headers, input.originMode)
      : {
          ...appProxyHeaders(raw.headers),
          ...appFrameHeaders(),
          ...appCorsHeaders,
          "content-type": raw.headers["content-type"] ?? "application/octet-stream",
        };
    if (input.method === "HEAD") {
      if (raw.stream) sandbox.discardStream(raw.stream);
      return { status: raw.status, headers: outgoing, body: Readable.from([]) };
    }
    const stream = raw.stream
      ? Readable.from(sandbox.readStream(raw.stream, input.signal))
      : Readable.from([Buffer.from(raw.body, "base64")]);
    if (!/^text\/html(?:;|$)/iu.test(raw.headers["content-type"] ?? ""))
      return { status: raw.status, headers: outgoing, body: stream };
    let html = Buffer.from(
      await readBoundedResponse(
        new Response(Readable.toWeb(stream) as ReadableStream<Uint8Array>),
        {
          maximumBytes: appMaxBytes,
          signal: input.signal,
        },
      ),
    ).toString("utf8");
    if (input.prefix) html = capabilityDocument(html, input.prefix);
    html = prepareAppHtml(html, input.theme, !!input.originMode, {
      bridgeAvailable: Boolean(input.bridgeToken),
      ...(input.bridgeToken ? { bridgeToken: input.bridgeToken } : {}),
    });
    outgoing["content-length"] = String(Buffer.byteLength(html));
    return { status: raw.status, headers: outgoing, body: Readable.from([html]) };
  }
}

function capabilityDocument(html: string, prefix: string) {
  // Packaged resource URLs are absolute; opaque frames must keep their HTTP inside this capability.
  const script = `<script>(()=>{const prefix=${JSON.stringify(prefix)}, root=location.origin;const path=x=>{const u=new URL(x,location.href);return u.origin===root&&!u.pathname.startsWith(prefix+'/')?root+prefix+u.pathname+u.search+u.hash:u.href;};const request=window.fetch;window.fetch=(x,init)=>request(typeof x==='string'||x instanceof URL?path(x):new Request(path(x.url),x),init);const events=window.EventSource;window.EventSource=class extends events{constructor(url,init){super(path(url),init)}};})();</script>`;
  return html
    .replace(
      /(<(?:script|link|img|source)\b[^>]*\b(?:src|href)=['"])(\/[^/'"])/giu,
      `$1${prefix}$2`,
    )
    .replace(/<head(?:\s[^>]*)?>/iu, (head) => head + script);
}

/** The one route every plugin page is served from; its token is the authority. */
const pageRoute = "/v1/plugin-pages";

/**
 * The Home's two page routes: the capability path a frame without its own origin loads a page
 * from, and the socket a computer opens to carry a server's page to the Home.
 */
export function registerPluginPageRoutes(
  app: FastifyInstance,
  tunnels: Pick<PluginTunnel, "accept">,
  pages?: Pick<PluginPages, "authorizeView" | "respond">,
  /** The Home's own origins its web app frames these from, besides the one serving them. */
  framingOrigins: () => readonly string[] = () => [],
): void {
  if (pages)
    void app.register(async (proxy) => {
      proxy.removeAllContentTypeParsers();
      proxy.addContentTypeParser("*", (_request, payload, done) => done(null, payload));
      proxy.all(
        `${pageRoute}/:appId/:theme/:token/*`,
        // An app's own frame loads these documents and resources; its token is the authority.
        {
          logLevel: "silent",
          bodyLimit: 32 * 1_024 * 1_024,
          config: { ...unversionedRoute, browser: "protocol" },
        },
        async (request, reply) => {
          for (const [name, value] of Object.entries({ ...appFrameHeaders(), ...appCorsHeaders }))
            reply.header(name, value);
          // Framed by the Home's own web app and nothing else (M3).
          const ancestors = appFrameAncestors(framingOrigins());
          reply.header("content-security-policy", `${appFrameContentSecurityPolicy}; ${ancestors}`);
          if (request.headers["service-worker"] !== undefined) {
            return reply
              .code(403)
              .type("text/plain")
              .send("Service workers are not permitted in Opensteer apps.");
          }
          const parsed = z
            .object({
              appId: PluginIdSchema,
              theme: z.enum(["light", "dark"]),
              token: z.string().regex(/^[A-Za-z0-9_-]{43}$/u),
              "*": z.string(),
            })
            .safeParse(request.params);
          if (!parsed.success) return reply.code(404).send("App not found");
          const { appId, theme, token } = parsed.data;
          const prefix = `${pageRoute}/${appId}/${theme}/${token}`;
          const host = request.headers.host;
          // Explicit HTTP sources also match HTTPS, including behind TLS-terminating ingress.
          if (host && /^[A-Za-z0-9.[\]:_-]+$/u.test(host))
            reply.header(
              "content-security-policy",
              `${appFrameContentSecurityPolicy.replace(
                "connect-src 'self'",
                `connect-src 'self' http://${host}`,
              )}; ${ancestors}`,
            );
          const controller = new AbortController();
          const abort = () => controller.abort(new Error("App viewer disconnected"));
          const close = () => {
            if (!reply.raw.writableFinished) abort();
          };
          request.raw.once("aborted", abort);
          reply.raw.once("close", close);
          reply.raw.once("finish", () => {
            request.raw.off("aborted", abort);
            reply.raw.off("close", close);
          });
          try {
            const view = await pages.authorizeView(appId, token);
            if (request.method === "OPTIONS" && request.headers["access-control-request-method"]) {
              reply.header(
                "access-control-allow-methods",
                request.headers["access-control-request-method"],
              );
              const requested = request.headers["access-control-request-headers"];
              if (typeof requested === "string")
                reply.header("access-control-allow-headers", requested);
              return reply.code(204).send();
            }
            const result = await pages.respond(view.user, view.page, {
              pluginId: appId,
              theme,
              prefix,
              path: request.raw.url!.slice(prefix.length) || "/",
              method: request.method,
              headers: request.headers,
              body: request.body instanceof Readable ? request.body : request.raw,
              signal: controller.signal,
            });
            for (const [name, value] of Object.entries(result.headers))
              if (name.toLowerCase() !== "content-security-policy") reply.header(name, value);
            return reply.code(result.status).send(result.body);
          } catch {
            if (controller.signal.aborted) return reply;
            return reply.code(404).type("text/plain").send("App not found");
          }
        },
      );
    });
  app.get(
    hostInternalRoutePaths.appTunnel,
    { config: { browser: "protocol" }, websocket: true, logLevel: "silent" },
    (socket, request) => {
      const ticket = z
        .object({ ticket: z.string().regex(/^[A-Za-z0-9_-]{43}$/u) })
        .safeParse(request.query);
      if (!ticket.success) {
        socket.close(1008, "App tunnel unavailable");
        return;
      }
      socket.on("message", (bytes) => {
        const size = Array.isArray(bytes)
          ? bytes.reduce((n, part) => n + part.length, 0)
          : bytes.byteLength;
        if (size > appTunnelMaxFrameBytes) socket.terminate();
      });
      tunnels.accept(ticket.data.ticket, socket);
    },
  );
}
