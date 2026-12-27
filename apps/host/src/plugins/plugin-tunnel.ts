import { apiRead, cookieHeaders } from "@opensteer/shared/browserCookies";
import { randomBytes, randomUUID } from "node:crypto";
import { createWebSocketStream, type WebSocket } from "ws";
import { appServerPreparedStartTimeoutMs, pluginServersPhoneReason } from "@opensteer/protocol";
import type {
  AppRuntimeSpec,
  HostAppRequest,
  HostAppsSync,
  RunnerAppResult,
  RunnerAppsSyncResult,
  RunnerConnectionId,
} from "@opensteer/protocol";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { Readable, Transform, type Duplex } from "node:stream";
import { pipeline } from "node:stream/promises";
import { appMaxBytes, refused, type AppId, type RunnerId, type ThreadId } from "@opensteer/core";
import {
  appFrameHeaders,
  prepareAppHtml,
  previewScriptOffset,
  appIdFromAppHost,
  appOriginKey,
  type AppTheme,
} from "@opensteer/shared/appFrame";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Kysely } from "kysely";
import type { DatabaseSchema } from "@opensteer/database";

export class PluginTunnelError extends Error {
  readonly logTail: string;
  /** The Runner refused to treat another program's listener as this app. */
  readonly portInUse: boolean;
  readonly reason: RunnerAppResult["reason"];
  constructor(message: string, logTail = "", reason?: RunnerAppResult["reason"]) {
    super(message);
    this.logTail = logTail;
    this.portInUse = reason === "port_in_use";
    this.reason = reason;
  }
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** One computer's current admitted Runner connection. */
export interface PluginRunnerConnection {
  readonly connectionId: RunnerConnectionId;
  readonly bootId?: string;
  /** Aborts when this connection ends. */
  readonly signal: AbortSignal;
  /** A phone never runs plugin servers. */
  readonly phone?: true;
  /** It has no Agent home to run one from, as a phone or a messaging service. */
  readonly withoutApps?: true;
  /**
   * Kept for 0.1.808: why a Runner that does not advertise `plugin-servers-v1` runs no plugin
   * server, said to the person. It is sent no plugin server's start and no cleanup on a stop,
   * which its strict frames refuse by ending its connection.
   */
  readonly withoutPluginServers?: string;
  readonly taskPreview?: true;
}

/**
 * What the Runner registry provides for apps. Every request is fenced to the exact
 * connection named and fails once that connection is replaced.
 */
export interface PluginRunners {
  appConnection(computerId: RunnerId): PluginRunnerConnection | undefined;
  requestApp(
    computerId: RunnerId,
    connectionId: RunnerConnectionId,
    request: DistributiveOmit<HostAppRequest, "fence">,
    signal: AbortSignal,
  ): Promise<RunnerAppResult>;
  syncApps(
    computerId: RunnerId,
    connectionId: RunnerConnectionId,
    request: Omit<HostAppsSync, "fence">,
    signal: AbortSignal,
  ): Promise<RunnerAppsSyncResult>;
}

interface Ticket {
  readonly accept: (socket: WebSocket) => void;
  readonly valid: () => boolean;
}

export class PluginTunnel {
  readonly #runners: PluginRunners;
  readonly #packageSource: (spec: AppRuntimeSpec) => AppRuntimeSpec["packageSource"];
  readonly #tickets = new Map<string, Ticket>();
  readonly #streams = new Map<string, Set<Duplex>>();
  readonly #counts = new Map<string, number>();
  constructor(
    runners: PluginRunners,
    packageSource: (spec: AppRuntimeSpec) => AppRuntimeSpec["packageSource"] = () => undefined,
  ) {
    this.#runners = runners;
    this.#packageSource = packageSource;
  }

  connection(computerId: RunnerId): PluginRunnerConnection | undefined {
    return this.#runners.appConnection(computerId);
  }

  async start(
    connection: PluginRunnerConnection,
    spec: AppRuntimeSpec,
    signal: AbortSignal,
  ): Promise<number> {
    if (connection.phone) throw new PluginTunnelError(pluginServersPhoneReason);
    // Kept for 0.1.808.
    if (connection.withoutPluginServers)
      throw new PluginTunnelError(connection.withoutPluginServers);
    const result = check(
      await this.#runners.requestApp(
        spec.targetRunnerId ?? spec.folder.computerId,
        connection.connectionId,
        { type: "host.app.start", requestId: randomUUID(), spec: this.#withPackageSource(spec) },
        AbortSignal.any([signal, connection.signal]),
      ),
    );
    if (result.port !== spec.port) throw new Error("App server answered on another port");
    return spec.port;
  }

  async stop(
    computerId: RunnerId,
    connection: PluginRunnerConnection,
    appId: AppId,
    generation: number,
    cleanup?: { readonly removePrepared?: true; readonly removeData?: true },
  ): Promise<void> {
    // Kept for 0.1.808: such a Runner is told only to stop. It prepared nothing, since it was
    // never sent a start; data it kept stays until it updates, as `pluginDataRemoval` does.
    const released = connection.withoutPluginServers;
    check(
      await this.#runners.requestApp(
        computerId,
        connection.connectionId,
        {
          type: "host.app.stop",
          requestId: randomUUID(),
          appId,
          generation,
          ...(released ? {} : cleanup),
        },
        AbortSignal.any([AbortSignal.timeout(30_000), connection.signal]),
      ),
    );
    if (released && cleanup?.removeData)
      throw new PluginTunnelError(
        "Update this computer to remove this plugin's data.",
        "",
        "data_removal_failed",
      );
  }

  async sync(
    computerId: RunnerId,
    connection: PluginRunnerConnection,
    apps: HostAppsSync["apps"],
  ): Promise<RunnerAppsSyncResult> {
    return this.#runners.syncApps(
      computerId,
      connection.connectionId,
      {
        type: "host.apps.sync",
        requestId: randomUUID(),
        // Kept for 0.1.808: no spec such a Runner could refuse. An empty list stops what it runs,
        // as this tree's list of stopped servers does; it is never sent a start to run instead.
        apps:
          connection.phone || connection.withoutPluginServers
            ? []
            : apps.map((app) =>
                app.desiredState === "running"
                  ? { ...app, spec: this.#withPackageSource(app.spec) }
                  : app,
              ),
      },
      AbortSignal.any([
        AbortSignal.timeout(
          apps.some(({ spec, desiredState }) => desiredState === "running" && spec.prepare)
            ? appServerPreparedStartTimeoutMs + 10_000
            : 60_000,
        ),
        connection.signal,
      ]),
    );
  }

  #withPackageSource(spec: AppRuntimeSpec): AppRuntimeSpec {
    const packageSource = this.#packageSource(spec);
    return packageSource ? { ...spec, packageSource } : spec;
  }

  /** Ends every open tunnel to this app; Stop and Delete withdraw them at once. */
  close(appId: AppId): void {
    for (const stream of this.#streams.get(appId) ?? []) stream.destroy();
    this.#streams.delete(appId);
  }

  accept(ticket: string, socket: WebSocket): void {
    const pending = this.#tickets.get(ticket);
    this.#tickets.delete(ticket);
    if (!pending || !pending.valid()) {
      socket.close(1008, "App tunnel unavailable");
      return;
    }
    pending.accept(socket);
  }

  /** Opens one exchange to the exact running spec; a connect never starts a server. */
  async connect(
    spec:
      | AppRuntimeSpec
      | {
          readonly preview: true;
          readonly threadId: ThreadId;
          readonly appId: AppId;
          readonly targetRunnerId: RunnerId;
          readonly port: number;
        },
    signal: AbortSignal,
    expectedConnection?: RunnerConnectionId,
  ): Promise<{ stream: Duplex; port: number }> {
    const count = this.#counts.get(spec.appId) ?? 0;
    if (count >= 64) throw new PluginTunnelError("Too many requests to this app");
    const computerId =
      "preview" in spec ? spec.targetRunnerId : (spec.targetRunnerId ?? spec.folder.computerId);
    const connection = this.#runners.appConnection(computerId);
    if (!connection || (expectedConnection && connection.connectionId !== expectedConnection))
      throw new PluginTunnelError("The app's computer is not connected");
    if (connection.phone) throw new PluginTunnelError(pluginServersPhoneReason);
    // Kept for 0.1.808: its strict frames refuse this tree's spec, and it was sent no start.
    if (connection.withoutPluginServers)
      throw new PluginTunnelError(connection.withoutPluginServers);
    if ("preview" in spec && (!connection.taskPreview || connection.withoutApps))
      throw new PluginTunnelError(
        "Update Opensteer on the task’s computer to preview a dev server.",
      );
    this.#counts.set(spec.appId, count + 1);
    const release = () => {
      const n = this.#counts.get(spec.appId) ?? 1;
      if (n <= 1) this.#counts.delete(spec.appId);
      else this.#counts.set(spec.appId, n - 1);
    };
    let retained = false;
    const ticket = randomBytes(32).toString("base64url");
    let stream: Duplex | undefined;
    const lifetime = AbortSignal.any([signal, connection.signal]);
    const setup = AbortSignal.any([lifetime, AbortSignal.timeout(30_000)]);
    const abort = () => stream?.destroy(new Error("App request canceled"));
    lifetime.addEventListener("abort", abort, { once: true });
    try {
      setup.throwIfAborted();
      let accept!: (socket: WebSocket) => void;
      const accepted = new Promise<Duplex>((resolve) => {
        accept = (socket) => {
          stream = createWebSocketStream(socket, { highWaterMark: 16 * 1_024 });
          stream.on("error", () => undefined);
          resolve(stream);
        };
      });
      this.#tickets.set(ticket, {
        accept,
        valid: () =>
          !setup.aborted &&
          this.#runners.appConnection(computerId)?.connectionId === connection.connectionId,
      });
      const result = check(
        await this.#runners.requestApp(
          computerId,
          connection.connectionId,
          "preview" in spec
            ? {
                type: "host.app.preview",
                threadId: spec.threadId,
                requestId: randomUUID(),
                appId: spec.appId,
                generation: 1,
                port: spec.port,
                ticket,
              }
            : { type: "host.app.connect", requestId: randomUUID(), spec, ticket },
          setup,
        ),
      );
      const socket = await withTimeout(accepted, 30_000, {
        signal: setup,
        timeoutError: () => new PluginTunnelError("App tunnel did not connect"),
      });
      setup.throwIfAborted();
      if (result.port !== spec.port || socket.destroyed)
        throw new PluginTunnelError("App tunnel was closed before it became ready");
      const streams = this.#streams.get(spec.appId) ?? new Set<Duplex>();
      streams.add(socket);
      this.#streams.set(spec.appId, streams);
      retained = true;
      socket.once("close", () => {
        lifetime.removeEventListener("abort", abort);
        release();
        streams.delete(socket);
        if (!streams.size && this.#streams.get(spec.appId) === streams)
          this.#streams.delete(spec.appId);
      });
      return { stream: socket, port: spec.port };
    } catch (error) {
      stream?.destroy();
      throw error;
    } finally {
      this.#tickets.delete(ticket);
      if (!retained) {
        lifetime.removeEventListener("abort", abort);
        release();
      }
    }
  }
}

function check(result: RunnerAppResult): RunnerAppResult {
  if (!result.ok && result.reason === "termination_unknown")
    throw new Error(result.error ?? "The computer did not confirm the server process ended");
  if (!result.ok)
    throw new PluginTunnelError(result.error ?? "App server failed", result.logTail, result.reason);
  return result;
}

export const appGatewayCookieName = "__Host-opensteer-app";
export interface AppOriginMode {
  readonly origin: string;
  readonly parents: readonly string[];
}
export function appOriginHeaders(mode: AppOriginMode): Record<string, string> {
  const headers = appFrameHeaders();
  delete headers["content-type"];
  delete headers["cache-control"];
  headers["content-security-policy"] = `frame-ancestors ${mode.parents.join(" ")}`;
  // `no-referrer` makes a page's own form posts send `Origin: null`, which CSRF checks refuse.
  headers["referrer-policy"] = "same-origin";
  return headers;
}
/** Cloudflare obeys these over `Cache-Control`, and it keys its cache on the Connect URL. */
const appEdgeCacheHeaders = [
  "cache-tag",
  "cdn-cache-control",
  "cloudflare-cdn-cache-control",
  "surrogate-control",
  "surrogate-key",
];
/** The Connect edge would otherwise cache static files and serve them with no authorization. */
function appOriginCacheControl(value: string | undefined): string {
  const directives = (value ?? "no-cache")
    .split(",")
    .map((directive) => directive.trim())
    .filter((directive) => directive && !/^(?:public|private|s-maxage=.*)$/iu.test(directive));
  return ["private", ...directives].join(", ");
}

// Self-contained so the page and the gateway use exactly the same translation.
function appCookies(reserved: string) {
  return {
    read(value: string | undefined): string | undefined {
      const cookies = (value ?? "")
        .split(/; ?/u)
        .filter((cookie) => {
          const separator = cookie.indexOf("=");
          const name = separator < 0 ? cookie : cookie.slice(0, separator);
          return separator > 7 && name.startsWith("__Host-") && name !== reserved;
        })
        .map((cookie) => cookie.slice(7));
      return cookies.length ? cookies.join("; ") : undefined;
    },
    write(value: string): string | undefined {
      const [pair = "", ...attributes] = value.split(";");
      const separator = pair.indexOf("=");
      const name = pair.slice(0, separator);
      if (
        separator <= 0 ||
        !/^[^=;\s]+$/u.test(name) ||
        name === reserved.slice(7) ||
        name === reserved
      )
        return undefined;
      const kept = attributes.filter((attribute) =>
        /^\s*(?:HttpOnly\s*$|(?:Expires|Max-Age)=)/iu.test(attribute),
      );
      return `__Host-${pair}; Path=/; Secure; SameSite=None; Partitioned${kept.map((attribute) => `;${attribute}`).join("")}`;
    },
  };
}
export const { read: appOriginCookies, write: appOriginSetCookie } =
  appCookies(appGatewayCookieName);

// Only the reserved name goes into the document. The native accessor still enforces
// HttpOnly. The gateway filters every request even if the page replaces this adapter.
const previewCookies = Buffer.from(`<script>(()=>{
  const native=Object.getOwnPropertyDescriptor(Document.prototype,"cookie");
  const {read,write}=(${appCookies.toString()})(${JSON.stringify(appGatewayCookieName)});
  Object.defineProperty(document,"cookie",{
    configurable:true,
    get(){return read(native.get.call(document))??""},
    set(value){
      const cookie=write(String(value).trim());
      if(cookie)native.set.call(document,cookie);
    }
  });
  document.currentScript.remove();
})();</script>`);

// Only inspect a bounded prefix. A streaming dev server need not finish the page
// before its scripts run. Keep the original bytes, including split UTF-8 sequences.
async function* previewDocument(response: Readable) {
  const limit = 8192;
  let prefix: Buffer | undefined = Buffer.alloc(0);
  for await (const chunk of response) {
    if (!prefix) {
      yield chunk;
      continue;
    }
    prefix = Buffer.concat([prefix, chunk]);
    const offset = previewScriptOffset(prefix.subarray(0, limit).toString("latin1"));
    if (offset >= 0) {
      yield prefix.subarray(0, offset);
      yield previewCookies;
      yield prefix.subarray(offset);
    } else if (prefix.length >= limit) yield prefix;
    else continue;
    prefix = undefined;
  }
  if (prefix) yield prefix;
}

export function appOriginRequestHeaders(
  headers: IncomingHttpHeaders,
  preview = false,
): Record<string, string | string[]> {
  const forwarded = appProxyHeaders(headers);
  if (headers.authorization !== undefined) forwarded.authorization = headers.authorization;
  const cookie = appOriginCookies(headers.cookie);
  if (cookie) forwarded.cookie = cookie;
  if (preview) {
    for (const name of Object.keys(forwarded))
      if (name.startsWith("cf-") || name.startsWith("x-opensteer-") || name === "true-client-ip")
        delete forwarded[name];
  }
  delete forwarded["x-opensteer-app-origin"];
  delete forwarded["x-opensteer-app-token"];
  return forwarded;
}

/**
 * An app sees itself where it listens. Dev servers and frameworks refuse unknown Host values, and
 * CSRF checks compare Origin with Host, so both describe loopback. The gateway has already
 * refused other origins, so rewriting a same-origin request hides nothing from the app.
 */
export function appOriginLoopbackHeaders(
  headers: Record<string, string | string[]>,
  mode: AppOriginMode,
  port: number,
): void {
  const loopback = `http://127.0.0.1:${port}`;
  headers.host = `127.0.0.1:${port}`;
  if (headers.origin === mode.origin) headers.origin = loopback;
  const referer = headers.referer;
  if (typeof referer === "string" && (referer + "/").startsWith(`${mode.origin}/`))
    headers.referer = loopback + referer.slice(mode.origin.length);
}

export function appOriginResponseHeaders(
  headers: IncomingHttpHeaders,
  mode: AppOriginMode,
): Record<string, string | string[]> {
  const outgoing: Record<string, string | string[]> = {
    ...appProxyHeaders(headers),
    ...appOriginHeaders(mode),
  };
  for (const name of ["clear-site-data", "x-frame-options", ...appEdgeCacheHeaders])
    delete outgoing[name];
  const cookies = (headers["set-cookie"] ?? []).flatMap((value) => {
    const rewritten = appOriginSetCookie(value);
    return rewritten ? [rewritten] : [];
  });
  if (cookies.length) Object.assign(outgoing, cookieHeaders(cookies, "isolated-app"));
  outgoing["cache-control"] = /^text\/html(?:;|$)/iu.test(headers["content-type"] ?? "")
    ? "private, no-store"
    : appOriginCacheControl(headers["cache-control"]);
  return outgoing;
}

export const appRequestBodyMaxBytes = 32 * 1_024 * 1_024;
export interface AppHttpResponse {
  readonly status: number;
  readonly headers: Record<string, string | string[]>;
  readonly body: Readable;
}
export const appCorsHeaders = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, HEAD, OPTIONS, POST, PUT, PATCH, DELETE",
  "access-control-expose-headers": "content-type, location",
};
const hopHeaders = [
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "cookie",
  "authorization",
  "set-cookie",
  "host",
  "forwarded",
  "via",
  "x-real-ip",
];
export function appProxyHeaders(headers: IncomingHttpHeaders): Record<string, string | string[]> {
  const entries = Object.entries(headers);
  const denied = new Set(hopHeaders);
  for (const [name, value] of entries) {
    if (name.toLowerCase() !== "connection") continue;
    for (const nominated of (Array.isArray(value) ? value.join(",") : (value ?? "")).split(","))
      denied.add(nominated.trim().toLowerCase());
  }
  const forwarded: [string, string | string[]][] = [];
  for (const [name, value] of entries) {
    const normalized = name.toLowerCase();
    if (!denied.has(normalized) && !normalized.startsWith("x-forwarded-") && value !== undefined)
      forwarded.push([normalized, value]);
  }
  return Object.fromEntries(forwarded);
}
export function appRequestPath(value: string): string {
  if (!value.startsWith("/") || value.startsWith("//") || /[\\\0\r\n#]/u.test(value))
    throw refused("bad_request", "Use an app-relative HTTP path");
  const url = new URL(value, "http://app.invalid");
  if (url.origin !== "http://app.invalid" || url.pathname !== value.split("?")[0])
    throw refused("bad_request", "Use a normalized app-relative HTTP path");
  return value;
}
export class PreviewRedirectRefused extends Error {}

/** Always emit an absolute path on the isolated origin. Never hand a browser a
 * second authority, including one introduced by normalizing a relative path. */
function previewLocation(location: string, origin: string | undefined, path: string, port: number) {
  if (!origin) return null;
  try {
    const url = new URL(location, new URL(path, origin));
    if (url.username || url.password || url.pathname.startsWith("//")) return null;
    const local =
      url.protocol === "http:" &&
      Number(url.port) === port &&
      ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
    if (!local && (url.origin !== origin || !["http:", "https:"].includes(url.protocol)))
      return null;
    return url.pathname + url.search + url.hash;
  } catch {
    return null;
  }
}
export async function requestAppHttp(input: {
  readonly preview?: true;
  readonly connect: (signal: AbortSignal) => Promise<{ stream: Duplex; port: number }>;
  readonly method: string;
  readonly path: string;
  readonly prefix: string;
  readonly theme?: AppTheme;
  readonly originMode?: AppOriginMode;
  readonly bridgeToken?: string;
  readonly headers: IncomingHttpHeaders;
  readonly body?: Readable;
  readonly signal: AbortSignal;
}): Promise<AppHttpResponse> {
  appRequestPath(input.path);
  const headers = input.originMode
    ? appOriginRequestHeaders(input.headers, input.preview)
    : appProxyHeaders(input.headers);
  const length = headers["content-length"];
  if (
    length !== undefined &&
    (!/^\d+$/u.test(String(length)) || Number(length) > appRequestBodyMaxBytes)
  )
    throw bodyTooLarge();
  const { stream, port } = await input.connect(input.signal);
  delete headers["accept-encoding"];
  headers["accept-encoding"] = "identity";
  if (!input.originMode) headers["x-forwarded-prefix"] = input.prefix;
  if (input.originMode) appOriginLoopbackHeaders(headers, input.originMode, port);
  else headers.host = `127.0.0.1:${port}`;
  headers.connection = "close";
  const response = await new Promise<import("node:http").IncomingMessage>((resolve, reject) => {
    const upstream = httpRequest(
      {
        host: "127.0.0.1",
        port,
        method: input.method,
        path: input.path,
        headers,
        createConnection: () => stream,
        signal: input.signal,
      },
      resolve,
    );
    upstream.once("error", reject);
    if (input.body) {
      let size = 0;
      const cap = new Transform({
        transform(chunk: Buffer, _encoding, done) {
          size += chunk.length;
          if (size > appRequestBodyMaxBytes) {
            done(bodyTooLarge());
            return;
          }
          // HTTP may hand a single buffered agent body to the socket; every WS frame stays bounded.
          for (let offset = 0; offset < chunk.length; offset += 16 * 1_024)
            this.push(chunk.subarray(offset, offset + 16 * 1_024));
          done();
        },
      });
      void pipeline(input.body, cap, upstream).catch((error) => {
        upstream.destroy(error);
        reject(error);
      });
    } else upstream.end();
  });
  response.on("error", () => undefined);
  const outgoing: Record<string, string | string[]> = input.originMode
    ? appOriginResponseHeaders(response.headers, input.originMode)
    : {
        ...appProxyHeaders(response.headers),
        ...(input.theme ? { ...appFrameHeaders(), ...appCorsHeaders } : {}),
      };
  delete outgoing["x-frame-options"];
  outgoing["content-type"] = response.headers["content-type"] ?? "application/octet-stream";
  const location = response.headers.location;
  if (input.preview) {
    delete outgoing.refresh;
    if (location !== undefined) {
      const next = previewLocation(location, input.originMode?.origin, input.path, port);
      if (!next) {
        response.destroy();
        throw new PreviewRedirectRefused();
      }
      outgoing.location = next;
    }
  } else if (location) {
    if (location.startsWith("/") && !location.startsWith("//"))
      outgoing.location = input.prefix + location;
    else {
      try {
        const url = input.originMode
          ? new URL(location, input.originMode.origin)
          : new URL(location);
        if (
          ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) &&
          (input.originMode || Number(url.port || 80) === port)
        )
          outgoing.location = input.prefix + url.pathname + url.search + url.hash;
      } catch {
        /* Relative redirects already resolve inside the frame. */
      }
    }
  }
  if (
    input.preview &&
    input.originMode &&
    input.headers["sec-fetch-mode"] === "navigate" &&
    response.statusCode === 200 &&
    input.method !== "HEAD" &&
    (response.headers["content-encoding"] ?? "identity") === "identity" &&
    !response.headers["content-disposition"] &&
    /^text\/html(?:;\s*charset="?utf-8"?)?$/iu.test(outgoing["content-type"])
  ) {
    delete outgoing["content-length"];
    return {
      status: 200,
      headers: outgoing,
      body: Readable.from(previewDocument(response), { objectMode: false }),
    };
  }
  if (
    !input.preview &&
    input.theme &&
    /^text\/html(?:;|$)/iu.test(String(outgoing["content-type"])) &&
    input.method !== "HEAD" &&
    ![204, 304].includes(response.statusCode ?? 200)
  ) {
    const chunks: Buffer[] = [];
    let size = 0;
    try {
      for await (const chunk of response) {
        const bytes = Buffer.from(chunk);
        size += bytes.length;
        if (size > appMaxBytes) throw refused("conflict", "App HTML exceeds the 5 MiB limit");
        chunks.push(bytes);
      }
    } catch (error) {
      response.destroy();
      stream.destroy();
      throw error;
    }
    const html = Buffer.from(
      prepareAppHtml(Buffer.concat(chunks).toString("utf8"), input.theme, !!input.originMode, {
        bridgeAvailable: !!input.originMode,
        ...(input.bridgeToken ? { bridgeToken: input.bridgeToken } : {}),
      }),
    );
    outgoing["content-length"] = String(html.length);
    delete outgoing["content-encoding"];
    return { status: response.statusCode ?? 502, headers: outgoing, body: Readable.from([html]) };
  }
  return { status: response.statusCode ?? 502, headers: outgoing, body: response };
}
function bodyTooLarge(): Error & { statusCode: number } {
  return Object.assign(new Error("App request exceeds the 32 MiB limit"), { statusCode: 413 });
}

/**
 * The question the Home's own proxy asks before it obtains a certificate for an app's address:
 * `?domain=<host>` is answered 204 when that exact host names a published app or an active plugin
 * page of this Home, and 404 for anything else. It is the proxy's alone: asked over the loopback
 * listener by name, never through a proxy. A certificate can outlive the app, so the gateway still
 * decides each request on its own. The proxy takes any 2xx as yes, so every other outcome, a
 * failed read among them, is not one.
 */
export const appCertificatePath = "/internal/app-certificate";

/**
 * How long the Home's eligible set answers before it is read again. The suffix is public, so a
 * flood of well-shaped names can come from anyone: it costs at most one read a second, keeps no
 * state per name, and never stands between a real app and its yes. A just-published app is seen
 * at the next ask (asks are rare: at once, or under a flood within the second).
 */
const eligibleFor = 1_000;

export function registerAppCertificateRoute(
  app: FastifyInstance,
  options: {
    /** A Home without an app host suffix has no app address to certify. */
    readonly suffix?: string;
    /** The ids this Home certifies now: `appCertificateNames`. */
    readonly eligible: () => Promise<ReadonlySet<string>>;
  },
): void {
  let held: { readonly ids: ReadonlySet<string>; readonly at: number } | undefined;
  let reading: Promise<ReadonlySet<string>> | undefined;
  // Asks that arrive together share one read; a failed read keeps nothing.
  const current = (): Promise<ReadonlySet<string>> => {
    if (held && Date.now() - held.at < eligibleFor) return Promise.resolve(held.ids);
    reading ??= options
      .eligible()
      .then(
        (ids) => {
          held = { ids, at: Date.now() };
          return ids;
        },
        (error: unknown) => {
          held = undefined;
          throw error;
        },
      )
      .finally(() => {
        reading = undefined;
      });
    return reading;
  };
  app.get(appCertificatePath, apiRead(), async (request, reply) => {
    void reply.header("cache-control", "no-store");
    const domain = (request.query as { readonly domain?: unknown }).domain;
    const suffix = options.suffix;
    const appId =
      suffix !== undefined && fromLoopbackListener(request) && typeof domain === "string"
        ? appIdFromAppHost(domain, suffix)
        : null;
    // Exactly as the gateway hands the name out: lower case, no port, no trailing dot.
    if (appId === null || domain !== `${appOriginKey(appId)}.${suffix}`)
      return reply.code(404).send();
    let ids: ReadonlySet<string>;
    try {
      ids = await current();
    } catch (error) {
      request.log.warn({ err: error }, "App certificate question was not answered");
      return reply.code(503).send();
    }
    return reply.code(ids.has(appId) ? 204 : 404).send();
  });
}

/**
 * Straight from this machine to the loopback listener, by that listener's own name: the peer is
 * loopback, the Host is exactly `127.0.0.1:<port>`, and no proxy forwarded it. A request that came
 * through the public site carries forwarding headers and the Home's name; neither passes.
 */
function fromLoopbackListener(request: FastifyRequest): boolean {
  const socket = request.raw.socket;
  const peer = socket.remoteAddress;
  if (peer !== "127.0.0.1" && peer !== "::ffff:127.0.0.1") return false;
  if (request.headers.host !== `127.0.0.1:${socket.localPort}`) return false;
  return !Object.keys(request.headers).some(
    (name) =>
      name === "forwarded" ||
      name === "via" ||
      name === "x-real-ip" ||
      name.startsWith("x-forwarded-"),
  );
}

/**
 * The ids this Home certifies: its published apps that are not being deleted, and, when the plugin
 * engine has ever kept state, its active plugins whose package recorded for that version has a
 * page. A handful of ids, read at most once a second; the engine itself stays asleep.
 */
export function appCertificateNames(
  database: Kysely<DatabaseSchema>,
  pluginPage: (plugin: string, activeVersion: string) => Promise<boolean>,
  previewIds?: () => Iterable<string>,
): () => Promise<ReadonlySet<string>> {
  return async () => {
    const versions = await database
      .selectFrom("plugins as plugin")
      .innerJoin("pluginVersions as version", (join) =>
        join
          .onRef("version.pluginId", "=", "plugin.id")
          .onRef("version.version", "=", "plugin.activeVersion"),
      )
      .select(["plugin.id", "version.pageSource", "version.sandbox"])
      .where("plugin.deleting", "=", false)
      .where("version.prunedAt", "is", null)
      .execute();
    const ids = new Set<string>(previewIds?.());
    for (const { id, pageSource, sandbox } of versions)
      if (pageSource || (sandbox?.hasPage === null && (await pluginPage(id, sandbox.deploymentId))))
        ids.add(id);
    return ids;
  };
}
