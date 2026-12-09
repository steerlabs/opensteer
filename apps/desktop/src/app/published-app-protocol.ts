import {
  appFrameContentSecurityPolicy,
  appFrameHeaders,
  appFrameScheme,
} from "@opensteer/shared/appFrame";
import type { DesktopHostTransport } from "../connections/host-transport.js";
import { desktopAppOrigin, type DesktopProtocolRegistrar } from "./app-protocol.js";

const pluginPagePrefix = "/v1/plugin-pages/";

export function isPublishedAppUrl(value: string): boolean {
  try {
    return appPath(new URL(value)) !== null;
  } catch {
    return false;
  }
}

function appPath(url: URL): string | null {
  if (
    url.protocol !== `${appFrameScheme}:` ||
    url.hostname !== "view" ||
    url.port ||
    url.username ||
    url.password
  )
    return null;
  if (!/^\/v1\/plugin-pages\/[^/]{1,200}\/(light|dark)\/[A-Za-z0-9_-]{43}\//u.test(url.pathname))
    return null;
  for (const part of url.pathname.split("/")) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(part);
    } catch {
      return null;
    }
    if (decoded === "." || decoded === ".." || /[\\/\0\r\n]/u.test(decoded)) return null;
  }
  return `${url.pathname}${url.search}`;
}

export function createPublishedAppProtocolHandler(
  transport: Pick<DesktopHostTransport, "streamApp">,
  /** The Home's own UI origin the window may show now, which may frame the Home's apps too. */
  homeUiOrigin: () => string | null = () => null,
) {
  return async (request: Request): Promise<Response> => {
    let path: string | null = null;
    try {
      path = appPath(new URL(request.url));
    } catch {
      /* Invalid URL. */
    }
    if (path === null)
      return new Response("Not Found", { status: 404, headers: appFrameHeaders() });
    try {
      const headers: Record<string, string> = {};
      for (const name of [
        "accept",
        "content-type",
        "content-length",
        "last-event-id",
        "range",
        "if-none-match",
        "if-modified-since",
        "access-control-request-method",
        "access-control-request-headers",
      ]) {
        const value = request.headers.get(name);
        if (value) headers[name] = value;
      }
      const result = await transport.streamApp({
        method: request.method,
        headers,
        path,
        signal: request.signal,
        ...(request.body ? { body: request.body } : {}),
      });
      const responseHeaders = new Headers(result.headers);
      for (const [name, value] of Object.entries(appFrameHeaders()))
        if (name !== "content-type") responseHeaders.set(name, value);
      // Here the Mac app frames it, and only the Mac app may (M3): its window UI's origins, no other.
      const ancestors = [desktopAppOrigin, homeUiOrigin()].filter(Boolean).join(" ");
      responseHeaders.set(
        "content-security-policy",
        `${appFrameContentSecurityPolicy}; frame-ancestors ${ancestors}`,
      );
      responseHeaders.delete("x-frame-options");
      const location = responseHeaders.get("location");
      if (location && location.startsWith(pluginPagePrefix))
        responseHeaders.set("location", `${appFrameScheme}://view${location}`);
      return new Response(
        [204, 205, 304].includes(result.status) || request.method === "HEAD" ? null : result.body,
        { status: result.status, headers: responseHeaders },
      );
    } catch {
      return new Response("App unavailable", { status: 503, headers: appFrameHeaders() });
    }
  };
}

export function installPublishedAppProtocol(
  protocol: DesktopProtocolRegistrar,
  transport: Pick<DesktopHostTransport, "streamApp">,
  homeUiOrigin?: () => string | null,
): () => void {
  protocol.handle(appFrameScheme, createPublishedAppProtocolHandler(transport, homeUiOrigin));
  return () => protocol.unhandle(appFrameScheme);
}
