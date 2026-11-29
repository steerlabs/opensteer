import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { request as httpRequest, type IncomingMessage, type IncomingHttpHeaders } from "node:http";
import { type Duplex } from "node:stream";
import type { FastifyInstance } from "fastify";
import {
  AppIdSchema,
  AuthSessionIdSchema,
  OpensteerError,
  UserIdSchema,
  type AuthenticatedSession,
  type UserId,
} from "@opensteer/core";
import type { AppVisitorAdmission } from "@opensteer/database";
import type { IdentityService } from "@opensteer/identity";
import {
  appIdFromAppHost,
  appIdFromHostname,
  appOriginHeader,
  appOriginKey,
  appOriginShareParameter,
  appOriginTicketParameter,
  isAppOriginUrl,
  isUnderAppHostSuffix,
  prepareAppHtml,
  type AppTheme,
} from "@opensteer/shared/appFrame";
import { z } from "zod";
import {
  appGatewayCookieName,
  appOriginHeaders,
  appOriginLoopbackHeaders,
  appOriginRequestHeaders,
  appOriginResponseHeaders,
  appRequestPath,
  type AppOriginMode,
} from "./app-proxy.js";
import type { AppService } from "./app-service.js";
import { appShareLinks, type AppShareLinks } from "./app-share.js";

const cookieLifetime = 30 * 24 * 60 * 60 * 1_000;
const loopbackParents = ["localhost", "127.0.0.1"];
const identitySchema = z.union([
  // The owner, on their Home session.
  z.strictObject({
    appId: AppIdSchema,
    kind: z.enum(["app", "plugin"]),
    origin: z.string(),
    userId: UserIdSchema,
    sessionId: AuthSessionIdSchema,
    theme: z.enum(["light", "dark"]),
    expiry: z.number().int(),
  }),
  // A visitor: one entry of the app's access list, as of the revision it was let in under. Never
  // a user of the Home: no session, and nothing but this app's own address.
  z.strictObject({
    appId: AppIdSchema,
    kind: z.literal("visitor"),
    origin: z.string(),
    accessId: z.uuid(),
    revision: z.number().int().min(0),
    expiry: z.number().int(),
  }),
]);
type AppIdentity = z.infer<typeof identitySchema>;
type UpgradeListener = (request: IncomingMessage, socket: Duplex, head: Buffer) => void;

/** Said when a Host has no address apart from its own to open an app on. */
export const appAddressUnavailableReason = "app-address-unavailable";

/**
 * Whether a request is the app gateway's, to serve or refuse, before any of the Home's own routes
 * see it: on a Home with an app host suffix, that is everything addressed under the suffix. The
 * Connect edge's header counts only on a Mac Home, the one place a Connect route reaches; on a
 * networked Home any process on the machine could send it, so it is ignored there.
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

interface AppGatewayOptions {
  apps: Pick<AppService, "get" | "response" | "connect" | "onRevoked">;
  /** The one decision for anyone other than the owner (`admitAppVisitor`); none lets no one in. */
  visitors?: {
    admitVisitor(
      appId: string,
      accessId: string,
      revision?: number,
    ): Promise<AppVisitorAdmission | null>;
  };
  identity: Pick<IdentityService, "isSessionCurrent">;
  plugins?: Pick<import("../plugins/plugin-pages.js").PluginPages, "authorize" | "response">;
  signingKey: Uint8Array;
  canonicalOrigin: string;
  /** A real origin holds one person's logins and storage, so shared Deployments have none. */
  realOrigins: boolean;
  /**
   * A networked Home's app host suffix: its apps are at `https://<appkey>.<suffix>`, decided by
   * the request's Host alone, never by the Connect edge's header.
   */
  appHostSuffix?: string;
}

export class AppGateway {
  readonly #tickets = new Map<string, { identity: AppIdentity; expiry: number }>();
  readonly #sockets = new Map<Duplex, number>();
  readonly #admitted = new Map<
    string,
    Set<{ controller: AbortController; socket: Duplex; visitor: boolean }>
  >();
  readonly #options: AppGatewayOptions;
  /** Share links exist only where other people can reach the apps: under an app host suffix. */
  readonly #shares: AppShareLinks | undefined;
  constructor(options: AppGatewayOptions) {
    this.#options = options;
    this.#shares =
      options.appHostSuffix === undefined
        ? undefined
        : appShareLinks(options.signingKey, options.appHostSuffix);
    // Deleting an app ends its live responses and upgrades at once, not at the next recheck; a
    // grant or revoke of its access list ends its visitors' the same way.
    options.apps.onRevoked((appId, who?: "visitors") => {
      const admitted = this.#admitted.get(appId);
      for (const entry of [...(admitted ?? [])]) {
        if (who === "visitors" && !entry.visitor) continue;
        entry.controller.abort();
        entry.socket.destroy();
      }
      if (who !== "visitors") this.#admitted.delete(appId);
    });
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
      message: "Apps can’t open on this Home yet: it has no separate address for them.",
      reason: appAddressUnavailableReason,
    });
  }

  entryUrl(
    appId: string,
    session: AuthenticatedSession,
    theme: AppTheme,
    headers: Readonly<Record<string, string | readonly string[] | undefined>>,
    kind: "app" | "plugin" = "app",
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
      origin = `https://${appOriginKey(appId)}.${suffix}`;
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
        kind,
        origin,
        userId: session.user.id,
        sessionId: session.id,
        theme,
        expiry: now + cookieLifetime,
      },
      expiry: now + 60_000,
    });
    return `${origin}/?${appOriginTicketParameter}=${ticket}`;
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
        if (!this.#isolated(request.raw, mode.origin, false))
          throw new Error("App request refused");
        const { identity, userId, cookie, path, entry } = await this.#admit(request.raw, mode);
        if (entry && this.#options.appHostSuffix !== undefined && request.method === "GET") {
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
            ...(cookie ? { "set-cookie": cookie } : {}),
          });
          request.raw.resume();
          reply.raw.end();
          return;
        }
        this.#recheck(identity, controller, request.raw.socket);
        const target = identity.kind === "plugin" ? this.#options.plugins : this.#options.apps;
        if (!target) throw new Error("App target is unavailable");
        const result = await target.response({
          appId: identity.appId,
          userId,
          originMode: mode,
          // A visitor has no theme of the person's: the page's light one.
          theme: identity.kind === "visitor" ? "light" : identity.theme,
          prefix: "",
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
        if (cookie) {
          headers["set-cookie"] = [cookie, ...[result.headers["set-cookie"] ?? []].flat()];
        }
        if (entry) headers["cache-control"] = "private, no-store";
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
            : prepareAppHtml(refusal, "light", true);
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
      const { identity, userId, cookie, path, entry } = await this.#admit(request, mode);
      this.#recheck(identity, controller, socket);
      // Only the owner's app has sockets: a plugin page has none, and a visitor opens only pages.
      if (identity.kind !== "app") throw new Error("Only an owner's app uses app tunnels");
      const { stream, port } = await this.#options.apps.connect(
        identity.appId,
        userId,
        controller.signal,
      );
      if (controller.signal.aborted) {
        stream.destroy();
        return;
      }
      const headers = appOriginRequestHeaders(request.headers);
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
        outgoing.connection = upgrade ? "Upgrade" : "close";
        if (upgrade) outgoing.upgrade = response.headers.upgrade ?? "websocket";
        if (cookie) {
          outgoing["set-cookie"] = [cookie, ...[outgoing["set-cookie"] ?? []].flat()];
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
      const appId = appIdFromAppHost(headers.host ?? "", suffix);
      if (appId === null) throw new NoAppAddress("No app has this address");
      return {
        appId,
        origin: `https://${appOriginKey(appId)}.${suffix}`,
        parents: [new URL(this.#options.canonicalOrigin).origin, "app://opensteer"],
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
    const parents = ["app://opensteer"];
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
  #safeAuthority(headers: IncomingHttpHeaders): AppOriginMode {
    try {
      return this.#authority(headers);
    } catch {
      return { origin: "", parents: ["app://opensteer"] };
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
  async #admit(request: IncomingMessage, mode: AppOriginMode & { appId: string }) {
    const url = new URL(request.url ?? "/", mode.origin);
    const ticket = url.searchParams.get(appOriginTicketParameter);
    const share = this.#shares ? url.searchParams.get(appOriginShareParameter) : null;
    // On a networked Home a ticket or a share link is an entry, and an entry is a GET (that spends
    // a ticket): any other request naming one neither spends it nor goes on with the cookie as if
    // it were an entry. An entry names one way in.
    const entryOnly =
      this.#options.appHostSuffix !== undefined && (ticket !== null || share !== null);
    if (entryOnly && request.method !== "GET") throw new Error("An entry is a GET");
    if (ticket !== null && share !== null) throw new Error("An entry names one way in");
    const entry = ticket ? this.#tickets.get(ticket) : undefined;
    if (ticket) this.#tickets.delete(ticket);
    let identity: AppIdentity | undefined =
      entry &&
      entry.expiry > Date.now() &&
      entry.identity.appId === mode.appId &&
      entry.identity.origin === mode.origin
        ? entry.identity
        : share
          ? await this.#visit(mode, share)
          : undefined;
    const fromEntry = identity !== undefined;
    if (entryOnly && !fromEntry) throw new Error("App entry is not current");
    if (!identity) {
      const cookie = (request.headers.cookie ?? "")
        .split(/; ?/u)
        .find((pair) => pair.startsWith(`${appGatewayCookieName}=`));
      identity = this.#verify(cookie?.slice(appGatewayCookieName.length + 1));
    }
    if (!identity || identity.appId !== mode.appId || identity.origin !== mode.origin)
      throw new Error("App identity required");
    const userId = await this.#authorize(identity);
    // Preserve the app's path and query bytes except for the private entry parameters.
    const raw = request.url ?? "/";
    const query = raw.indexOf("?");
    const path =
      query < 0
        ? raw
        : raw.slice(0, query) +
          (() => {
            const fields = raw
              .slice(query + 1)
              .split("&")
              .filter((part) => {
                try {
                  const name = decodeURIComponent(part.split("=")[0]!.replaceAll("+", " "));
                  return name !== appOriginTicketParameter && name !== appOriginShareParameter;
                } catch {
                  return true;
                }
              });
            return fields.length ? `?${fields.join("&")}` : "";
          })();
    return {
      identity,
      userId,
      path,
      entry: ticket !== null || share !== null,
      cookie: fromEntry
        ? `${appGatewayCookieName}=${this.#sign(identity)}; HttpOnly; Secure; SameSite=None; Partitioned; Path=/; Max-Age=${cookieLifetime / 1_000}`
        : undefined,
    };
  }
  /**
   * A share link's entry: its mac is this Home's for this app, and the one decision lets its
   * entry in now (recording the use). The visitor's cookie names the entry and the revision.
   */
  async #visit(
    mode: AppOriginMode & { appId: string },
    value: string,
  ): Promise<AppIdentity | undefined> {
    const accessId = this.#shares?.accessId(mode.appId, value);
    if (!accessId || !this.#options.visitors) return undefined;
    const admitted = await this.#options.visitors.admitVisitor(mode.appId, accessId);
    if (!admitted) return undefined;
    return {
      appId: mode.appId,
      kind: "visitor",
      origin: mode.origin,
      accessId,
      revision: admitted.revision,
      expiry: Date.now() + cookieLifetime,
    };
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
  /** Who the app is served as, decided again on every request: the owner, or the visitor's. */
  async #authorize(identity: AppIdentity): Promise<UserId> {
    if (identity.expiry <= Date.now()) throw new Error("App session ended");
    if (identity.kind === "visitor") {
      const admitted = await this.#options.visitors?.admitVisitor(
        identity.appId,
        identity.accessId,
        identity.revision,
      );
      if (!admitted) throw new Error("App visit ended");
      return admitted.ownerId;
    }
    if (!(await this.#options.identity.isSessionCurrent(identity.sessionId, identity.userId)))
      throw new Error("App session ended");
    if (identity.kind === "plugin") {
      if (!this.#options.plugins) throw new Error("Plugin pages unavailable");
      await this.#options.plugins.authorize(identity.userId, identity.appId);
    } else await this.#options.apps.get(identity.userId, identity.appId);
    return identity.userId;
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
    const entry = { controller, socket, visitor: identity.kind === "visitor" };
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
        void this.#authorize(identity).then(schedule, () => {
          controller.abort();
          socket.destroy();
        });
      }, 30_000);
      timer.unref();
    };
    controller.signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
    schedule();
  }
}
