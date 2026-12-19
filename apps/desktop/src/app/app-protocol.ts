import { appFrameScheme } from "@opensteer/shared/appFrame";
import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import type { Protocol } from "electron";
import type { DeploymentId } from "@opensteer/core";
import { desktopHomeUiDeploymentId } from "@opensteer/protocol/desktop";

export const desktopAppScheme = "app";
export const desktopAppOrigin = "app://opensteer";
export const desktopAppEntryUrl = `${desktopAppOrigin}/`;
/** A Home's own build of the UI, served from this app's cache of it at an origin of its own. */
export { desktopHomeUiDeploymentId, desktopHomeUiOrigin } from "@opensteer/protocol/desktop";
export const internalEncoderScheme = "opensteer-internal";

export type DesktopUiAuthority =
  | { readonly kind: "stock"; readonly origin: typeof desktopAppOrigin }
  | { readonly kind: "home"; readonly origin: string; readonly deploymentId: DeploymentId };

/**
 * The origin part (`scheme://host`, no port or userinfo) of a URL or bare origin string;
 * null for malformed strings or URLs with a port or credentials. Node reads `app:` as a
 * non-special scheme whose `.origin` is `"null"`.
 */
export function desktopUrlOrigin(value: unknown): string | null {
  if (typeof value !== "string" || !value) return null;
  try {
    const parsed = new URL(value);
    if (parsed.port || parsed.username || parsed.password) return null;
    return `${parsed.protocol}//${parsed.hostname}`;
  } catch {
    return null;
  }
}

/**
 * Resolves the desktop UI authority of `urlOrOrigin`:
 * - Opensteer's own UI (`app://opensteer`), always admitted;
 * - a Home's own UI (`app://home-ui-<Home>`), admitted only while `admitsHomeUi(origin)` holds
 *   (and, when `forHome` is given, only for that Home);
 * - null for anything else (unadmitted Home UI, plugins, opaque `"null"`, web origins).
 */
export function admittedDesktopUi(
  urlOrOrigin: unknown,
  admitsHomeUi: ((origin: string) => boolean) | undefined,
  forHome?: DeploymentId,
): DesktopUiAuthority | null {
  const origin = desktopUrlOrigin(urlOrOrigin);
  if (origin === null) return null;
  if (origin === desktopAppOrigin) return { kind: "stock", origin: desktopAppOrigin };
  const deploymentId = desktopHomeUiDeploymentId(origin);
  if (deploymentId === null) return null;
  if (forHome !== undefined && deploymentId !== forHome) return null;
  if (!admitsHomeUi?.(origin)) return null;
  return { kind: "home", origin, deploymentId };
}

const maximumAssetBytes = 24 * 1_024 * 1_024;
const contentSecurityPolicy = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data: blob: https:",
  "font-src 'self'",
  // Host traffic reaches main's /host/ route; the renderer opens no network origin itself.
  "connect-src 'self'",
  "media-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  `frame-src 'self' ${appFrameScheme}://view http://*.localhost:* https:`,
  // The HEIC photo decoder and media viewer decoder run in workers loaded from self/blob;
  // neither requires eval or WebAssembly.
  "worker-src 'self' blob:",
  "frame-ancestors 'none'",
].join("; ");

export interface DesktopProtocolRegistrar {
  handle(scheme: string, handler: (request: Request) => Response | Promise<Response>): void;
  registerSchemesAsPrivileged(
    schemes: Parameters<Protocol["registerSchemesAsPrivileged"]>[0],
  ): void;
  unhandle(scheme: string): void;
}

export function registerDesktopAppScheme(protocol: DesktopProtocolRegistrar): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: appFrameScheme,
      privileges: {
        secure: true,
        standard: true,
        bypassCSP: false,
        corsEnabled: true,
        supportFetchAPI: true,
      },
    },
    {
      privileges: {
        bypassCSP: false,
        codeCache: true,
        corsEnabled: false,
        secure: true,
        standard: true,
        supportFetchAPI: true,
      },
      scheme: desktopAppScheme,
    },
    {
      scheme: internalEncoderScheme,
      privileges: {
        bypassCSP: false,
        corsEnabled: false,
        secure: true,
        standard: true,
        supportFetchAPI: false,
      },
    },
  ]);
}

type SlowDesktopAppRequest = (request: {
  readonly path: string;
  readonly elapsedMs: number;
}) => void;

/** Requests main answers by forwarding them to a Host rather than from the bundle. */
export interface DesktopAppRoutes {
  readonly host?: (request: Request) => Promise<Response>;
  readonly media?: (request: Request) => Promise<Response>;
  /**
   * The build of `deploymentId`'s own UI served now, or null when that Home's UI is not
   * the one the window may show: its pages then open in Opensteer's own UI, and what
   * is still running of them reaches no Host.
   */
  readonly homeUi?: (deploymentId: DeploymentId) => DesktopHomeUiFiles | null;
  /** Called on the first admitted `/host/` request from a Home's own UI origin. */
  readonly onHomeUiBooted?: (origin: string) => void;
}

/** One cached Home UI build's files, by their path in the build. */
export interface DesktopHomeUiFiles {
  file(
    path: string,
  ): { readonly filePath: string; readonly contentType: string; readonly sizeBytes: number } | null;
}

export function installDesktopAppProtocol(
  protocol: DesktopProtocolRegistrar,
  webRoot: string,
  onSlowRequest?: SlowDesktopAppRequest,
  routes: DesktopAppRoutes = {},
): () => void {
  const handler = createDesktopAppProtocolHandler(webRoot, onSlowRequest, routes);
  protocol.handle(desktopAppScheme, handler);
  return () => protocol.unhandle(desktopAppScheme);
}

export function createDesktopAppProtocolHandler(
  webRoot: string,
  onSlowRequest?: SlowDesktopAppRequest,
  routes: DesktopAppRoutes = {},
): (request: Request) => Promise<Response> {
  const root = path.resolve(webRoot);
  const verifiedRoot = realDirectory(root);
  return async (request) => {
    const started = performance.now();
    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      return response(400, "Bad Request");
    }
    const home = desktopHomeUiDeploymentId(`${url.protocol}//${url.hostname}`);
    if (
      url.protocol !== `${desktopAppScheme}:` ||
      (url.hostname !== "opensteer" && home === null) ||
      url.port ||
      url.username ||
      url.password
    ) {
      return response(404, "Not Found");
    }
    const files = home === null ? null : (routes.homeUi?.(home) ?? null);
    const hostOrMedia =
      url.pathname === "/media" ||
      url.pathname.startsWith("/media/") ||
      url.pathname === "/host" ||
      url.pathname.startsWith("/host/");
    if (hostOrMedia) {
      // Strict initiator allowlist: stock routes admit only the stock origin; a Home's own
      // UI routes admit only that Home's origin while it is the admitted UI, and only for its Home.
      const initiator = "initiatorOrigin" in request ? request.initiatorOrigin : undefined;
      const caller = admittedDesktopUi(
        initiator,
        (origin) => {
          const id = desktopHomeUiDeploymentId(origin);
          return id !== null && (routes.homeUi?.(id) ?? null) !== null;
        },
        home ?? undefined,
      );
      const allowed =
        home === null
          ? caller?.kind === "stock"
          : caller?.kind === "home" && routeNamesHome(url.pathname, home);
      if (!allowed) return response(403, "Forbidden");
      if (url.pathname === "/media" || url.pathname.startsWith("/media/"))
        return routes.media ? routes.media(request) : response(404, "Not Found");
      if (caller?.kind === "home" && !request.signal.aborted && !request.keepalive)
        routes.onHomeUiBooted?.(caller.origin);
      return routes.host ? routes.host(request) : response(404, "Not Found");
    }
    if (request.method !== "GET" && request.method !== "HEAD")
      return response(405, "Method Not Allowed");
    const requested = safeAssetPath(url.pathname);
    if (requested === null) return response(404, "Not Found");
    if (home !== null) {
      // No build to serve: the page opens in Opensteer's own UI, never blank.
      if (!files)
        return new Response(null, {
          headers: {
            ...securityHeaders("text/plain; charset=utf-8"),
            location: `${desktopAppOrigin}${url.pathname}${url.search}`,
          },
          status: 307,
        });
      const file =
        files.file(requested) ?? (path.extname(requested) ? null : files.file("index.html"));
      if (!file || file.sizeBytes > maximumAssetBytes) return response(404, "Not Found");
      try {
        const body = request.method === "HEAD" ? null : await readFile(file.filePath);
        return new Response(body, {
          headers: securityHeaders(file.contentType, true),
          status: 200,
        });
      } catch {
        return response(404, "Not Found");
      }
    }
    try {
      const candidate = path.join(root, requested);
      const realRoot = await verifiedRoot;
      let asset = await regularAsset(candidate, root, realRoot);
      if (!asset && !path.extname(requested))
        asset = await regularAsset(path.join(root, "index.html"), root, realRoot);
      if (!asset) return response(404, "Not Found");
      const body = request.method === "HEAD" ? null : await readFile(asset.filePath);
      return new Response(body, {
        headers: securityHeaders(asset.contentType),
        status: 200,
      });
    } finally {
      const elapsedMs = performance.now() - started;
      if (elapsedMs >= 1_000) onSlowRequest?.({ path: url.pathname, elapsedMs });
    }
  };
}

async function regularAsset(
  filePath: string,
  root: string,
  realRoot: string,
): Promise<{ readonly contentType: string; readonly filePath: string } | null> {
  const resolved = path.resolve(filePath);
  const relative = path.relative(root, resolved);
  if (relative.startsWith("..") || path.isAbsolute(relative)) return null;
  try {
    const metadata = await lstat(resolved);
    const canonical = await realpath(resolved);
    const expectedCanonical = path.join(realRoot, relative);
    if (
      canonical !== expectedCanonical ||
      metadata.isSymbolicLink() ||
      !metadata.isFile() ||
      metadata.size > maximumAssetBytes
    )
      return null;
  } catch {
    return null;
  }
  return { contentType: contentTypeFor(resolved), filePath: resolved };
}

async function realDirectory(directory: string): Promise<string> {
  const metadata = await lstat(directory);
  if (metadata.isSymbolicLink() || !metadata.isDirectory()) {
    throw new Error("Bundled Desktop web content must be a real directory.");
  }
  return realpath(directory);
}

function safeAssetPath(pathname: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (decoded.includes("\0") || decoded.includes("\\")) return null;
  const segments = decoded.split("/").filter(Boolean);
  if (segments.some((segment) => segment === "." || segment === "..")) return null;
  return segments.join("/") || "index.html";
}

/** `/host/<Home>/…` and `/media/<Home>/…` name `home`; `/host/error/<request>` is the page's own. */
function routeNamesHome(pathname: string, home: DeploymentId): boolean {
  const [, route, named] = pathname.split("/");
  return named === home || (route === "host" && named === "error");
}

function response(status: number, body: string): Response {
  return new Response(body, { headers: securityHeaders("text/plain; charset=utf-8"), status });
}

/** The Home's own UI gets the same headers, without USB: phone setup is Opensteer's own UI's. */
function securityHeaders(contentType: string, homeUi = false): HeadersInit {
  return {
    "cache-control": "no-store",
    "content-security-policy": contentSecurityPolicy,
    "cross-origin-opener-policy": "same-origin",
    "cross-origin-resource-policy": "same-origin",
    // Voice and phone setup are restricted to the app’s own origin.
    "permissions-policy": `camera=(), microphone=(self), geolocation=(), display-capture=(), usb=${homeUi ? "()" : "(self)"}, serial=(), hid=(), bluetooth=(), payment=(), publickey-credentials-create=(), publickey-credentials-get=()`,
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "content-type": contentType,
  };
}

function contentTypeFor(filePath: string): string {
  return knownContentType(filePath) ?? "application/octet-stream";
}

/** The content type this app serves a file of this name as; null for one it has no rule for. */
export function knownContentType(filePath: string): string | null {
  switch (path.extname(filePath).toLowerCase()) {
    case ".css":
      return "text/css; charset=utf-8";
    case ".html":
      return "text/html; charset=utf-8";
    case ".js":
    case ".mjs":
      return "text/javascript; charset=utf-8";
    case ".json":
      return "application/json; charset=utf-8";
    case ".png":
      return "image/png";
    case ".svg":
      return "image/svg+xml";
    case ".woff2":
      return "font/woff2";
    default:
      return null;
  }
}
