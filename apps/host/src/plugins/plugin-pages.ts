import { randomBytes } from "node:crypto";
import { Readable } from "node:stream";
import type { UserId } from "@opensteer/core";
import { OpensteerError, appMaxBytes } from "@opensteer/core";
import { appFrameHeaders, prepareAppHtml } from "@opensteer/shared/appFrame";
import { readBoundedResponse } from "@opensteer/shared/boundedJson";
import type { AppService } from "../apps/app-service.js";
import {
  appCorsHeaders,
  appOriginRequestHeaders,
  appOriginResponseHeaders,
  appProxyHeaders,
  appRequestPath,
} from "../apps/app-proxy.js";
import type { PluginService } from "./plugin-service.js";
import type { PluginRegistryStore } from "@opensteer/database";

const unavailable = () =>
  new OpensteerError({ code: "not_found", message: "Plugin page is unavailable" });
const owner = { caller: "personal", mode: "automatic" } as const;
type PageResponseInput = Parameters<AppService["response"]>[0];

/**
 * Every plugin's page, whatever part serves it: the one page target behind the gateway and the
 * capability path, with the same owner viewing boundary and response isolation.
 */
export class PluginPages {
  readonly #views = new Map<string, { plugin: string; user: UserId }>();
  readonly #tokens = new Map<string, string>();
  readonly options: ConstructorParameters<typeof PluginPages>[0];
  constructor(options: {
    service: PluginService;
    assertOwner: (user: UserId) => Promise<void>;
    registry: Pick<PluginRegistryStore, "pageActivation" | "engineVersion" | "backend">;
    /** A page the app runtime serves: its pages and its server. */
    apps?: Pick<AppService, "ownerPageResponse">;
    staticPages?: {
      readonly find: PluginRegistryStore["staticPage"];
      readonly respond: AppService["staticPageResponse"];
    };
    serverPages?: {
      readonly find: PluginRegistryStore["serverPage"];
      readonly respond: AppService["componentPageResponse"];
    };
  }) {
    this.options = options;
  }
  forget(plugin: string) {
    for (const [token, view] of this.#views)
      if (view.plugin === plugin) {
        this.#views.delete(token);
        this.#tokens.delete(`${view.user}:${plugin}`);
      }
  }
  async authorize(user: UserId, plugin: string) {
    await this.options.assertOwner(user);
    // The one page check, for issuing a view and serving it alike: Off, and whether the active
    // version has a page. What follows only picks the part that serves it.
    const activation = await this.options.registry.pageActivation(user, plugin);
    if (!activation) throw unavailable();
    const { version } = activation;
    const backend = await this.options.registry.backend(user, plugin);
    if (backend?.kind === "app") {
      if (!this.options.apps) throw unavailable();
      return { app: backend.legacyId, version };
    }
    const pages = await this.options.staticPages?.find(user, plugin, version);
    if (pages) return { pages, version };
    const server = await this.options.serverPages?.find(user, plugin, version);
    if (server) return { server, version };
    const deployment = await this.options.registry.engineVersion(user, plugin, version);
    if (!deployment) throw unavailable();
    return { version, deployment };
  }
  async view(user: UserId, plugin: string, theme: "light" | "dark") {
    await this.authorize(user, plugin);
    const pair = `${user}:${plugin}`;
    const token = this.#tokens.get(pair) ?? randomBytes(32).toString("base64url");
    this.#tokens.set(pair, token);
    this.#views.set(token, { plugin, user });
    return { path: `/v1/plugin-pages/${plugin}/${theme}/${token}/` };
  }
  async authorizeView(plugin: string, token: string) {
    const view = this.#views.get(token);
    if (!view || view.plugin !== plugin) throw unavailable();
    await this.authorize(view.user, plugin);
    return view;
  }
  async response(input: PageResponseInput) {
    const user = input.originMode
      ? input.userId
      : (await this.authorizeView(input.appId, input.token ?? "")).user;
    if (!user) throw unavailable();
    const source = await this.authorize(user, input.appId);
    if (source.app)
      return this.options.apps!.ownerPageResponse({ ...input, appId: source.app }, user);
    const token =
      source.version === undefined ? undefined : input.mintBridgeToken?.(source.version);
    if (source.pages) return this.options.staticPages!.respond(input, source.pages, token);
    if (source.server)
      return this.options.serverPages!.respond(
        { ...input, ...(token ? { mintBridgeToken: () => token } : {}) },
        user,
        source.server.runtimePluginId,
        source.server.runtimeVersion,
      );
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
    const raw = await this.options.service.page(
      {
        plugin: input.appId,
        ...(source.deployment ? { version: source.deployment } : {}),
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
      if (raw.stream) this.options.service.discardStream(raw.stream);
      return { status: raw.status, headers: outgoing, body: Readable.from([]) };
    }
    const stream = raw.stream
      ? Readable.from(this.options.service.readStream(raw.stream, input.signal))
      : Readable.from([Buffer.from(raw.body, "base64")]);
    if (/^text\/html(?:;|$)/iu.test(raw.headers["content-type"] ?? "") && input.method !== "HEAD") {
      let html = Buffer.from(
        await readBoundedResponse(
          new Response(Readable.toWeb(stream) as ReadableStream<Uint8Array>),
          { maximumBytes: appMaxBytes, signal: input.signal },
        ),
      ).toString("utf8");
      if (input.prefix) html = capabilityDocument(html, input.prefix);
      html = prepareAppHtml(html, input.theme, !!input.originMode, {
        bridgeAvailable: Boolean(token),
        ...(token ? { bridgeToken: token } : {}),
      });
      outgoing["content-length"] = String(Buffer.byteLength(html));
      return { status: raw.status, headers: outgoing, body: Readable.from([html]) };
    }
    return {
      status: raw.status,
      headers: outgoing,
      body: stream,
    };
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
