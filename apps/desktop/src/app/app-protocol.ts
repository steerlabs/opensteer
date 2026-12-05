import { appFrameScheme } from "@opensteer/shared/appFrame";
import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import type { Protocol } from "electron";

export const desktopAppScheme = "app";
export const desktopAppOrigin = "app://opensteer";
export const desktopAppEntryUrl = `${desktopAppOrigin}/`;
/** The attached Home's own build of the UI, served from this app's cache of it. */
export const desktopHomeUiOrigin = "app://home-ui";
export const desktopHomeUiEntryUrl = `${desktopHomeUiOrigin}/`;
export const internalEncoderScheme = "opensteer-internal";

const maximumAssetBytes = 24 * 1_024 * 1_024;
const contentSecurityPolicy = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data: blob:",
  "font-src 'self'",
  // Host traffic reaches main's /host/ route; the renderer opens no network origin itself.
  "connect-src 'self'",
  "media-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  `frame-src ${appFrameScheme}://view http://*.localhost:* https:`,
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
  /** The Home UI build the window is served now, or null when it shows Opensteer's own. */
  readonly homeUi?: () => DesktopHomeUiFiles | null;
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
    if (
      url.protocol !== `${desktopAppScheme}:` ||
      (url.hostname !== "opensteer" && url.hostname !== "home-ui") ||
      url.port ||
      url.username ||
      url.password
    ) {
      return response(404, "Not Found");
    }
    // Both UIs reach the attached Home through the same routes.
    if (url.pathname === "/media" || url.pathname.startsWith("/media/"))
      return routes.media ? routes.media(request) : response(404, "Not Found");
    if (url.pathname === "/host" || url.pathname.startsWith("/host/"))
      return routes.host ? routes.host(request) : response(404, "Not Found");
    if (request.method !== "GET" && request.method !== "HEAD")
      return response(405, "Method Not Allowed");
    const requested = safeAssetPath(url.pathname);
    if (requested === null) return response(404, "Not Found");
    if (url.hostname === "home-ui") {
      const files = routes.homeUi?.() ?? null;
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
