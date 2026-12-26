import { appOriginHeader } from "@opensteer/shared/appFrame";

const connectHostname =
  /^connect-[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\./u;
const appHostname =
  /^[a-z2-7]{26}-([0-9a-f]{8})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{12})\.(.+)$/u;

/**
 * Cloudflare Worker for `*.<Connect domain>`. A tunnel's ingress is one hostname, so every app
 * origin is forwarded to its Deployment's Connect hostname, and the Host authorizes it there.
 */
export default {
  fetch(request: Request): Response | Promise<Response> {
    const url = new URL(request.url);
    // A working Connect address bypasses this Worker. Between the old route going away and
    // the new one taking over, its requests land here. Never forward or cache them as app traffic.
    if (connectHostname.test(url.hostname))
      return new Response("Opensteer is temporarily unavailable. Try again shortly.", {
        status: 503,
        headers: { "Retry-After": "5", "Cache-Control": "no-store" },
      });
    const match = appHostname.exec(url.hostname);
    if (!match) return new Response("App not found", { status: 404 });
    const [, first, second, third, fourth, fifth, domain] = match;
    const headers = new Headers(request.headers);
    headers.set(appOriginHeader, url.origin);
    url.hostname = `connect-${first}-${second}-${third}-${fourth}-${fifth}.${domain}`;
    // This URL is also the Host's own, so nothing an app returns may enter the cache under it.
    return fetch(new Request(url, request), { cache: "no-store", headers, redirect: "manual" });
  },
};
