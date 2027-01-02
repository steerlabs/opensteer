import {
  retireSafeModeCookie,
  secureBrowserRequest,
  writeCookies,
  type BrowserSurface,
} from "@opensteer/shared/browserCookies";
import { phoneUpdateRelease, type AgentPhoneUpdateRelease } from "../agent-phone/update-release.js";
import { createHash } from "node:crypto";
import { lstat, open, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { pipeline, Readable } from "node:stream";
import { createGzip } from "node:zlib";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  uiBuildMaximumBytes,
  uiBuildMaximumFiles,
  uiSafeModeCookie,
  uiFailedCookie,
  uiSafeModeCookieName,
  type UiBuildFile,
} from "@opensteer/protocol";
import type { UiBuildService } from "../ui/ui-build-service.js";
import { opensteerChromeExtensionId } from "@opensteer/protocol/browser-sources";

const maximumStaticFileBytes = 64 * 1_024 * 1_024;

const agentPhoneReleasePaths = new Set([
  "agent-phone/opensteer-agent-phone.apk",
  "agent-phone/agent-phone.json",
  "agent-phone/agent-phone-release.json",
]);
/**
 * Downloads that belong to the Host release, not to its interface: always the stock file (or not
 * found), never a published interface's file or its index.html.
 */
const hostReleasePaths: ReadonlySet<string> = new Set([
  ...agentPhoneReleasePaths,
  "browser-extension.zip",
  "browser-live-tabs-extension.zip",
  "opensteer-web.json",
]);

interface VerifiedStaticAsset {
  readonly brotli?: VerifiedStaticAsset;
  readonly contentType: string;
  readonly etag: string;
  /**
   * `immutable`: bytes the Host controls under a name that never changes them (a stock hashed
   * asset, a build's file by its build id). `revalidate`: a published build's file at a page
   * path, whose name a build chooses: cached, but asked about on each use. `none`: never stored.
   */
  readonly cache: "immutable" | "revalidate" | "none";
  readonly mtimeMs?: number;
  readonly realPath: string;
  readonly size: number;
}

const StaticPathSchema = z
  .string()
  .min(1)
  .max(512)
  .refine((value) => !path.posix.isAbsolute(value) && !value.includes("\\"))
  .refine((value) =>
    value.split("/").every((segment) => segment !== "" && segment !== "." && segment !== ".."),
  );

export const HostStaticDistributionManifestSchema = z.strictObject({
  buildId: z.string().trim().min(1).max(120),
  files: z
    .array(
      z.strictObject({
        path: StaticPathSchema,
        sha256: z.string().regex(/^[a-f0-9]{64}$/u),
      }),
    )
    .min(1)
    .max(uiBuildMaximumFiles),
  hostVersion: z.string().trim().min(1).max(120),
  schemaVersion: z.literal(1),
});

interface HostStaticDistributionConfig {
  readonly directory: string;
  readonly expectedHostVersion: string;
  readonly expectedBuildId: string;
  readonly manifestPath: string;
}

export class HostStaticDistributionVersionMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HostStaticDistributionVersionMismatchError";
  }
}

export class HostStaticDistribution {
  readonly #files: ReadonlyMap<string, VerifiedStaticAsset>;

  readonly agentPhoneRelease: AgentPhoneUpdateRelease | null;

  private constructor(
    files: ReadonlyMap<string, VerifiedStaticAsset>,
    agentPhoneRelease: AgentPhoneUpdateRelease | null,
  ) {
    this.#files = files;
    this.agentPhoneRelease = agentPhoneRelease;
  }

  static async load(config: HostStaticDistributionConfig): Promise<HostStaticDistribution> {
    const directory = path.resolve(config.directory);
    const manifestPath = path.resolve(config.manifestPath);
    const [directoryMetadata, manifestMetadata] = await Promise.all([
      lstat(directory),
      lstat(manifestPath),
    ]);
    if (
      directoryMetadata.isSymbolicLink() ||
      !directoryMetadata.isDirectory() ||
      manifestMetadata.isSymbolicLink() ||
      !manifestMetadata.isFile()
    ) {
      throw new Error("Host Web distribution must use real files inside a real directory");
    }
    const [realDirectory, realManifest] = await Promise.all([
      realpath(directory),
      realpath(manifestPath),
    ]);
    if (!realManifest.startsWith(`${realDirectory}${path.sep}`)) {
      throw new Error("Host Web distribution manifest escapes its directory");
    }
    const manifestBytes = await readFile(manifestPath);
    if (manifestBytes.byteLength < 1 || manifestBytes.byteLength > 512 * 1_024) {
      throw new Error("Host Web distribution manifest has an invalid size");
    }
    let decoded: unknown;
    try {
      decoded = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(manifestBytes));
    } catch (error) {
      throw new Error("Host Web distribution manifest is invalid", { cause: error });
    }
    const manifest = HostStaticDistributionManifestSchema.parse(decoded);
    if (
      manifest.hostVersion !== config.expectedHostVersion ||
      manifest.buildId !== config.expectedBuildId
    ) {
      throw new HostStaticDistributionVersionMismatchError(
        `Web distribution ${manifest.buildId}/${manifest.hostVersion} does not match Host ${config.expectedBuildId}/${config.expectedHostVersion}`,
      );
    }
    const declared = new Set<string>();
    for (const file of manifest.files) {
      if (reservedApiPath(file.path)) throw new Error("Host Web distribution uses a reserved path");
      if (declared.has(file.path)) throw new Error("Host Web distribution repeats a file");
      declared.add(file.path);
    }
    // Keep only verified disk paths and metadata in memory so the Host does not pin the entire
    // web bundle (including source maps) on its V8 heap.
    // Phase 1: stat/realpath every file and enforce the aggregate 256 MiB bundle cap BEFORE
    // reading any file contents into memory.
    const inspected = await mapBounded(manifest.files, 16, async (file) => {
      const candidate = path.resolve(directory, ...file.path.split("/"));
      const metadata = await lstat(candidate);
      if (metadata.isSymbolicLink() || !metadata.isFile()) {
        throw new Error(`Host Web distribution file ${file.path} is not a regular file`);
      }
      const realCandidate = await realpath(candidate);
      if (!realCandidate.startsWith(`${realDirectory}${path.sep}`)) {
        throw new Error(`Host Web distribution file ${file.path} escapes its directory`);
      }
      if (metadata.size < 1 || metadata.size > maximumStaticFileBytes) {
        throw new Error(`Host Web distribution file ${file.path} has an invalid size`);
      }
      return {
        file,
        mtimeMs: Math.trunc(metadata.mtimeMs),
        realPath: realCandidate,
        size: metadata.size,
      };
    });
    let totalDeclaredBytes = 0;
    for (const entry of inspected) {
      totalDeclaredBytes += entry.size;
      if (totalDeclaredBytes > uiBuildMaximumBytes) {
        throw new Error("Host Web distribution is too large");
      }
    }
    // Phase 2: read & SHA-256 verify with bounded concurrency (8) so memory stays bounded
    // while packaged Host boot still scales with SSD throughput.
    const buildIdMarker = Buffer.from(manifest.buildId, "utf8");
    const verified = await mapBounded(inspected, 8, async (entry) => {
      const bytes = await readFile(entry.realPath);
      if (bytes.byteLength !== entry.size) {
        throw new Error(`Host Web distribution file ${entry.file.path} failed verification`);
      }
      if (createHash("sha256").update(bytes).digest("hex") !== entry.file.sha256) {
        throw new Error(`Host Web distribution file ${entry.file.path} failed verification`);
      }
      return {
        agentPhoneBytes: agentPhoneReleasePaths.has(entry.file.path) ? bytes : undefined,
        asset: {
          contentType: staticContentType(entry.file.path),
          etag: `"${entry.file.sha256}"`,
          cache: hashedAsset(entry.file.path) ? ("immutable" as const) : ("none" as const),
          mtimeMs: entry.mtimeMs,
          realPath: entry.realPath,
          size: bytes.byteLength,
        },
        embedsBuildId: entry.file.path.endsWith(".js") && bytes.includes(buildIdMarker),
        path: entry.file.path,
        size: entry.size,
      };
    });
    const files = new Map<string, VerifiedStaticAsset>();
    const agentPhoneFiles = new Map<string, Buffer>();
    let embedsBuildId = false;
    let totalBytes = 0;
    for (const entry of verified) {
      totalBytes += entry.size;
      if (totalBytes > uiBuildMaximumBytes) {
        throw new Error("Host Web distribution is too large");
      }
      if (entry.embedsBuildId) embedsBuildId = true;
      if (entry.agentPhoneBytes) agentPhoneFiles.set(entry.path, entry.agentPhoneBytes);
      files.set(entry.path, entry.asset);
    }
    for (const [name, brotli] of files) {
      if (!name.endsWith(".br")) continue;
      const original = name.slice(0, -3);
      const asset = files.get(original);
      if (asset?.cache !== "immutable") continue;
      files.set(original, { ...asset, brotli });
      files.delete(name);
    }
    if (!files.has("index.html")) {
      throw new Error("Host Web distribution does not declare index.html");
    }
    if (!embedsBuildId) {
      throw new HostStaticDistributionVersionMismatchError(
        "Host Web distribution does not embed its declared build identity",
      );
    }
    return new HostStaticDistribution(
      files,
      phoneUpdateRelease(agentPhoneFiles, config.expectedHostVersion),
    );
  }

  register(app: FastifyInstance): void {
    registerStaticDistribution(app, this);
  }

  file(filePath: string) {
    return this.#files.get(filePath);
  }
}

// An external script runs before the build even when its own JavaScript fails to parse.
export const startScript = `(() => {
  const key = document.currentScript.dataset.interface;
  document.documentElement.dataset.customInterface = key;
  if (history.state?.nativeOAuthQuery) {
    location.replace("/?" + history.state.nativeOAuthQuery);
    return;
  }
  // Measured from the last script's arrival: a slow connection is not a build that fails.
  addEventListener("load", () => setTimeout(() => {
    if (document.getElementById("root")?.firstElementChild) return;
    document.cookie = "${uiFailedCookie}=" + key + "; Path=/; SameSite=Lax; Max-Age=31536000";
    location.reload();
  }, 15000));
})();`;

export function registerStaticDistribution(
  app: FastifyInstance,
  stock: HostStaticDistribution,
  published?: {
    readonly service: UiBuildService;
    readonly auth: Pick<import("../identity/auth.js").HostAuthenticator, "authenticateSession">;
    /** The Host's public origin is HTTPS, wherever TLS ends (a proxy in front included). */
    readonly secureCookies: boolean;
  },
  portal?: string,
): void {
  const ui = published?.service;
  const hint = portal
    ? `<meta name="opensteer-home-portal" content="${encodeURIComponent(portal)}">`
    : "";
  const withPortal = (html: string) => html.replace(/<head(\s[^>]*)?>/iu, (head) => head + hint);
  app.get("/*", { config: { browser: "shell" } }, async (request, reply) => {
    applyStaticSecurityHeaders(reply, portal);
    const rawUrl = request.raw.url ?? request.url;
    const requested = boundedStaticPath(rawUrl);
    if (requested === null || reservedApiPath(requested)) return reply.code(404).send();

    if (isServiceWorkerScript(request)) return reply.code(404).send();
    const stockFile = stock.file(requested);
    if (hostReleasePaths.has(requested))
      return stockFile ? sendStaticFile(request, reply, stockFile) : reply.code(404).send();
    // A stock hashed asset is cached for a year and loaded again by safe mode and the way back
    // to the standard interface, so it is always the stock file, whatever a build holds there.
    const hashed = hashedAsset(requested);
    if (hashed && stockFile) return sendStaticFile(request, reply, stockFile);

    if (requested === "opensteer-start.js")
      return reply.header("cache-control", "no-store").type("text/javascript").send(startScript);
    const safeMode =
      published &&
      staticSafeMode(request, reply, published.secureCookies || secureBrowserRequest(request));
    const asset =
      !requested.toLowerCase().endsWith(".html") &&
      (hashed || requested.startsWith("assets/") || !!path.extname(requested));
    const system =
      /^(recover|mcp-authorization|plugin-authorization|auth|sign-in|settings\/external-agents\/waiting)(\/|$)/iu.test(
        requested,
      ) ||
      (requested === "index.html" &&
        new URL(rawUrl, "http://home").searchParams.has("response_type"));
    const session =
      !asset &&
      !system &&
      !safeMode &&
      published &&
      (await published.auth.authenticateSession(request.headers).catch(() => null));
    const web =
      ui && (asset || session)
        ? await ui.web().catch((error: unknown) => {
            request.log.warn({ err: error }, "Could not read the active interface build");
            return null;
          })
        : null;
    const active = web?.active;
    if (asset) {
      const file =
        active?.files.get(requested) ??
        (hashed ? web?.kept.find((b) => b.files.has(requested))?.files.get(requested) : undefined);
      if (file && ui) return sendUiBuildFile(ui, request, reply, file, "revalidate");
      if (stockFile) return sendStaticFile(request, reply, stockFile);
      if (hashed || requested.startsWith("assets/")) return reply.code(404).send();
    }
    const failed = request.headers.cookie
      ?.split(/; */u)
      .includes(uiFailedCookie + "=" + active?.key);
    if (active && ui && !failed && !asset) {
      const file = active.files.get(requested) ?? active.files.get("index.html");
      if (file) {
        const html = await readFile(ui.blobPath(file.sha256), "utf8").catch(() => null);
        if (html !== null) {
          const script =
            '<script data-interface="' + active.key + '" src="/opensteer-start.js"></script>';
          return reply
            .header("cache-control", "no-store")
            .type("text/html")
            .send(
              withPortal(html).replace(/^(?:\s*<!doctype[^>]*>)?/iu, (doctype) => doctype + script),
            );
        }
      }
    }
    const index = stock.file("index.html");
    if (index && portal && !system)
      return reply
        .header("cache-control", "no-store")
        .type("text/html")
        .send(withPortal(await readFile(index.realPath, "utf8")));
    return index ? sendStaticFile(request, reply, index) : reply.code(404).send();
  });
}

const safeModeChanges = new WeakMap<FastifyRequest, { value: "1" | "0"; migrate: boolean }>();

/** Inspect just the old display preference before the secure cookie gate removes it.
 * The old name can only select the standard interface, never authenticate a request. */
export function shellRecovery(
  request: FastifyRequest,
  origin: URL,
): NonNullable<BrowserSurface["shell"]> {
  const query = request.url.indexOf("?");
  const choice =
    query < 0 ? null : new URLSearchParams(request.url.slice(query + 1)).get("safe-mode");
  const old =
    origin.protocol === "https:" &&
    request.headers.cookie?.split(/; */u).includes(uiSafeModeCookie + "=1");
  return (reply, document) => {
    if (!document) {
      if (choice === "0" || choice === "1") void reply.code(403).send();
      return;
    }
    // An older browser following the button supplies a same-origin Referer
    // instead of Fetch Metadata. This is only a display preference.
    const site = request.headers["sec-fetch-site"];
    const fromHere =
      site === "same-origin" ||
      site === "none" ||
      (!site && request.headers.referer?.startsWith(origin.origin + "/"));
    if (choice === "0" && !fromHere) {
      applyStaticSecurityHeaders(reply);
      void reply
        .header("cache-control", "no-store")
        .type("text/html")
        .send(
          '<!doctype html><title>Safe mode</title><p>For your protection, a link from another site cannot turn on a custom interface.</p><form action="/" method="get"><button name="safe-mode" value="0">Leave safe mode</button></form>',
        );
      return;
    }
    if (choice === "0" || choice === "1" || old)
      safeModeChanges.set(request, { value: choice === "0" ? "0" : "1", migrate: !!old });
  };
}

/**
 * Safe mode is a session cookie, not HttpOnly: the standard interface reads it to say that it is
 * shown because of safe mode and how to leave it. It carries no authority.
 */
function staticSafeMode(
  request: FastifyRequest,
  reply: FastifyReply,
  secureCookies: boolean,
): boolean {
  const name = uiSafeModeCookieName(secureCookies);
  const change = safeModeChanges.get(request);
  if (change) {
    const { value, migrate } = change;
    const secure = secureCookies ? "; Secure" : "";
    const field = `${name}=${value}; Path=/; SameSite=Lax${secure}${value === "0" ? "; Max-Age=0" : ""}`;
    writeCookies(reply, migrate ? [field, retireSafeModeCookie] : field);
    return value === "1";
  }
  return request.headers.cookie?.split(/; */u).includes(`${name}=1`) ?? false;
}

function hashedAsset(filePath: string): boolean {
  return filePath.startsWith("assets/") && /-[A-Za-z0-9_-]{8,}\.[A-Za-z0-9]+$/u.test(filePath);
}

export function isServiceWorkerScript(request: FastifyRequest): boolean {
  // A published interface must be replaceable even after its scripts have run.
  return (
    request.headers["service-worker"] === "script" ||
    request.headers["sec-fetch-dest"] === "serviceworker"
  );
}

export function sendUiBuildFile(
  ui: UiBuildService,
  request: FastifyRequest,
  reply: FastifyReply,
  file: UiBuildFile,
  cache: VerifiedStaticAsset["cache"],
  ownerOnly = false,
) {
  return sendStaticFile(
    request,
    reply,
    {
      realPath: ui.blobPath(file.sha256),
      contentType: file.contentType,
      etag: `"${file.sha256}"`,
      cache,
      size: file.sizeBytes,
    },
    ownerOnly,
  );
}

const staticContentTypes = new Map([
  [".css", "text/css; charset=utf-8"],
  [".html", "text/html; charset=utf-8"],
  [".ico", "image/x-icon"],
  [".avif", "image/avif"],
  [".jpeg", "image/jpeg"],
  [".jpg", "image/jpeg"],
  [".gif", "image/gif"],
  [".webp", "image/webp"],
  [".wasm", "application/wasm"],
  [".mjs", "text/javascript; charset=utf-8"],
  [".woff", "font/woff"],
  [".ttf", "font/ttf"],
  [".mp4", "video/mp4"],
  [".mp3", "audio/mpeg"],
  [".webmanifest", "application/manifest+json"],
  [".js", "text/javascript; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".map", "application/json; charset=utf-8"],
  [".png", "image/png"],
  [".svg", "image/svg+xml"],
  [".woff2", "font/woff2"],
  [".zip", "application/zip"],
]);

export function staticContentType(filePath: string): string {
  return staticContentTypes.get(path.extname(filePath).toLowerCase()) ?? "application/octet-stream";
}

function matchesIfNoneMatch(header: string | string[] | undefined, etag: string): boolean {
  if (!header) return false;
  const raw = Array.isArray(header) ? header.join(",") : header;
  return raw
    .split(",")
    .map((candidate) => candidate.trim())
    .some((candidate) => candidate === "*" || candidate === etag || candidate === `W/${etag}`);
}

/** An error page is not the file: a browser would keep it for a year, or fail to unpack it. */
function dropFileHeaders(reply: FastifyReply): void {
  if (reply.raw.headersSent) return;
  void reply
    .header("cache-control", "no-store")
    .removeHeader("etag")
    .removeHeader("content-encoding");
}

/** Only encodings named explicitly, with a valid HTTP weight. Prefer Brotli on a tie. */
function acceptedEncoding(header: string, built: boolean) {
  let br = 0;
  let gzip = 0;
  for (const field of header.split(",")) {
    const match = /^(br|gzip)(?:\s*;\s*q=(1(?:\.0{0,3})?|0(?:\.\d{0,3})?))?$/iu.exec(field.trim());
    if (!match) continue;
    const weight = Number(match[2] ?? 1);
    if (match[1]!.toLowerCase() === "br") br = weight;
    else gzip = weight;
  }
  return built && br > 0 && br >= gzip ? "br" : gzip > 0 ? "gzip" : undefined;
}

async function sendStaticFile(
  request: FastifyRequest,
  reply: FastifyReply,
  file: VerifiedStaticAsset,
  ownerOnly = false,
) {
  const cache = reply.hasHeader("set-cookie") ? "none" : file.cache;
  // The stock interface's own scripts and styles: a browser fetches each once per release.
  const compressible =
    cache === "immutable" && !ownerOnly && /^text\/(?:css|javascript);/u.test(file.contentType);
  if (compressible) void reply.header("vary", "Accept-Encoding");
  const kept =
    cache === "immutable"
      ? `${ownerOnly ? "private" : "public"}, max-age=31536000, immutable`
      : cache === "revalidate"
        ? "no-cache"
        : "no-store";
  void reply
    // Until the file is known to be there and whole: a browser would keep an error for a year too.
    .header("cache-control", "no-store")
    // Weak: one tag for the same file in every encoding.
    .header("etag", compressible ? `W/${file.etag}` : file.etag);
  if (matchesIfNoneMatch(request.headers["if-none-match"], file.etag)) {
    return reply.header("cache-control", kept).code(304).send();
  }
  const encoding = compressible
    ? acceptedEncoding(request.headers["accept-encoding"] ?? "", !!file.brotli)
    : undefined;
  const representation = encoding === "br" ? file.brotli! : file;
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(representation.realPath, "r");
  } catch (error) {
    // A published file collected between lookup and open is simply gone.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return reply.code(404).send();
    throw error;
  }
  try {
    const current = await handle.stat();
    if (
      !current.isFile() ||
      current.size !== representation.size ||
      (representation.mtimeMs !== undefined &&
        Math.trunc(current.mtimeMs) !== representation.mtimeMs)
    ) {
      await handle.close();
      return reply.code(500).send();
    }
    void reply.type(file.contentType).header("cache-control", kept);
    if (encoding) void reply.header("content-encoding", encoding);
    if (encoding !== "gzip") void reply.header("content-length", String(representation.size));
    if (request.method === "HEAD") {
      await handle.close();
      return reply.send(Readable.from([]));
    }
    const stream = handle.createReadStream();
    const whole = async function* (chunks: AsyncIterable<Buffer>) {
      yield* chunks;
      // Without a length, only a broken answer tells the browser that the file was cut short.
      if (stream.bytesRead !== representation.size)
        throw new Error("A Web file changed while it was sent");
    };
    const body =
      encoding === "gzip" ? pipeline(stream, whole, createGzip(), () => undefined) : stream;
    body.once("error", () => dropFileHeaders(reply));
    return reply.send(body);
  } catch (error) {
    dropFileHeaders(reply);
    await handle.close().catch(() => undefined);
    throw error;
  }
}

/**
 * The page learns whether the Opensteer extension is installed by loading one
 * image the extension exposes; only that extension's origin is allowed. The
 * media viewer runs in a same-origin module worker and the HEIC photo decoder
 * runs in a blob worker, so `'self'` and `blob:` workers are allowed; neither
 * needs eval nor WebAssembly.
 */
const staticContentSecurityPolicy = (portal?: string) =>
  `default-src 'self'; connect-src 'self' ws: wss:${portal ? " " + new URL(portal).origin : ""}; img-src 'self' data: blob: https: chrome-extension://${opensteerChromeExtensionId}; style-src 'self'; script-src 'self'; worker-src 'self' blob:; frame-src 'self' https: http://*.localhost:*; object-src 'none'; base-uri 'none'; frame-ancestors 'none'`;

/**
 * Another site learns only this page's origin, never its path. `no-referrer` would also strip the
 * Origin of the page's own cross-site form posts (`Origin: null`), and the Opensteer website
 * refuses a sign-out it can't tell came from this Opensteer's address.
 */
export const staticReferrerPolicy = "strict-origin-when-cross-origin";

export function applyStaticSecurityHeaders(reply: FastifyReply, portal?: string): void {
  void reply
    .header("strict-transport-security", "max-age=31536000; includeSubDomains")
    .header("content-security-policy", staticContentSecurityPolicy(portal))
    // `unload`: the page listens for it (`apps/web/src/main.tsx`), and so is asked for again each time.
    .header(
      "permissions-policy",
      "camera=(), microphone=(self), geolocation=(), payment=(), unload=(self)",
    )
    .header("referrer-policy", staticReferrerPolicy)
    .header("x-content-type-options", "nosniff")
    .header("x-frame-options", "DENY");
}

export function boundedStaticPath(rawUrl: string): string | null {
  const rawPath = rawUrl.split("?", 1)[0] ?? "";
  if (rawPath.length > 2_048 || rawPath.includes("\\") || /%2f|%5c/iu.test(rawPath)) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return null;
  }
  const segments = decoded.split("/").filter(Boolean);
  if (segments.some((segment) => segment === "." || segment === ".." || segment.includes("\0"))) {
    return null;
  }
  return segments.length === 0 ? "index.html" : segments.join("/");
}

function reservedApiPath(filePath: string): boolean {
  const first = filePath.split("/", 1)[0];
  return (
    first === "media" ||
    first === "v1" ||
    first === "internal" ||
    first === ".well-known" ||
    first === "healthz"
  );
}

async function mapBounded<T, R>(
  items: readonly T[],
  concurrency: number,
  mapper: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = Array.from<R>({ length: items.length });
  let nextIndex = 0;
  let failure: unknown;
  let failed = false;
  const worker = async (): Promise<void> => {
    while (!failed) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= items.length) return;
      try {
        results[index] = await mapper(items[index]!);
      } catch (error) {
        if (!failed) {
          failed = true;
          failure = error;
        }
        return;
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(Math.max(1, concurrency), items.length) }, () => worker()),
  );
  if (failed) throw failure;
  return results;
}
