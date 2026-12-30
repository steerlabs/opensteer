import { DeploymentIdSchema, type DeploymentId } from "@opensteer/core";
import type { HostTransport } from "@opensteer/client/connections";
import { streamBoundedResponse } from "@opensteer/shared/responseStream";
import { admittedDesktopUi, desktopUrlOrigin } from "./app-protocol.js";

const headersAllowed = [
  "content-type",
  "content-range",
  "accept-ranges",
  "content-disposition",
  "referrer-policy",
  "content-length",
  "cache-control",
  "etag",
  "x-content-type-options",
  "content-security-policy",
  "x-dns-prefetch-control",
];
export function forwardMedia(
  request: Request,
  transportFor: (id: DeploymentId) => Promise<Pick<HostTransport, "exchange">>,
  admitsHomeUi: (origin: string) => boolean = () => false,
): Promise<Response> {
  const initiator = "initiatorOrigin" in request ? request.initiatorOrigin : undefined;
  const caller = admittedDesktopUi(initiator, admitsHomeUi);
  if (!caller || caller.origin !== desktopUrlOrigin(request.url))
    return Promise.resolve(new Response(null, { status: 403 }));
  let resolve!: (r: Response) => void;
  const ready = new Promise<Response>((yes) => {
    resolve = yes;
  });
  void (async () => {
    const url = new URL(request.url);
    const match = /^\/media\/([^/]+)\/([A-Za-z0-9_.-]+)\/([^/]+)$/u.exec(url.pathname);
    if (!match || request.method !== "GET" || url.search) {
      resolve(new Response(null, { status: 404 }));
      return;
    }
    const id = DeploymentIdSchema.parse(match[1]);
    if (caller.kind === "home" && caller.deploymentId !== id) {
      resolve(new Response(null, { status: 403 }));
      return;
    }
    const transport = await transportFor(id);
    await transport.exchange(
      {
        method: "GET",
        path: `/media/${match[2]}/${match[3]}`,
        headers: request.headers.has("range")
          ? { additional: { range: request.headers.get("range")! } }
          : {},
        credentials: "omit",
        expectedDeploymentId: id,
        signal: request.signal,
      },
      async (response, progress) => {
        const headers = new Headers();
        for (const name of headersAllowed) {
          const value = response.headers.get(name);
          if (value !== null) headers.set(name, value);
        }
        headers.set("cross-origin-resource-policy", "same-origin");
        if (!response.body) {
          resolve(new Response(null, { status: response.status, headers }));
          return;
        }
        const { body, done } = streamBoundedResponse(response, {
          ...progress,
          maximumBytes: /^(?:video|audio)\//u.test(headers.get("content-type") ?? "")
            ? 2 * 1024 * 1024 * 1024
            : 64 * 1024 * 1024,
        });
        resolve(new Response(body, { status: response.status, headers }));
        await done;
      },
    );
  })().catch(() => resolve(new Response(null, { status: 404 })));
  return ready;
}
