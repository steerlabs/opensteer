import type { DeploymentId } from "@opensteer/core";
import { expect, it, vi } from "vitest";
import type { HostTransport } from "@opensteer/client/connections";
import { desktopHomeUiOrigin } from "@opensteer/protocol/desktop";
import { forwardMedia } from "./media-protocol.js";

const id = "dep_11111111-1111-4111-8111-111111111111" as DeploymentId;
const otherId = "dep_22222222-2222-4222-8222-222222222222" as DeploymentId;
const url = `app://opensteer/media/${id}/payload.signature/image%20one.png`;
const initiated = (target: string, initiatorOrigin?: string, init?: RequestInit) =>
  Object.assign(
    new Request(target, init),
    initiatorOrigin === undefined ? {} : { initiatorOrigin },
  );

it("binds to the URL Deployment, allows only media response headers and retains the exchange through consumption", async () => {
  let settled = false;
  const response = await forwardMedia(initiated(url, "app://opensteer"), async (deploymentId) => {
    expect(deploymentId).toBe(id);
    return {
      exchange: async (request, read) => {
        expect(request).toMatchObject({
          expectedDeploymentId: id,
          path: "/media/payload.signature/image%20one.png",
          credentials: "omit",
        });
        const value = await read(
          new Response("image", {
            headers: {
              "content-type": "image/png",
              "content-length": "5",
              "cache-control": "private",
              etag: '"r"',
              "x-content-type-options": "nosniff",
              "content-security-policy": "sandbox",
              "x-dns-prefetch-control": "off",
              "set-cookie": "secret",
              location: "https://elsewhere",
            },
          }),
          { signal: request.signal!, onProgress: () => undefined },
        );
        settled = true;
        return value;
      },
    } satisfies Pick<HostTransport, "exchange">;
  });
  expect(settled).toBe(false);
  expect(response.headers.get("content-security-policy")).toBe("sandbox");
  expect(response.headers.get("x-dns-prefetch-control")).toBe("off");
  expect(response.headers.get("cross-origin-resource-policy")).toBe("same-origin");
  expect(response.headers.get("set-cookie")).toBeNull();
  expect(response.headers.get("location")).toBeNull();
  expect(await response.text()).toBe("image");
});
it("bounds bytes and propagates abort while waiting for an upstream body", async () => {
  const abort = new AbortController();
  let canceled = false;
  const response = await forwardMedia(
    initiated(url, "app://opensteer", { signal: abort.signal }),
    async () => ({
      exchange: async (request, read) =>
        read(
          new Response(
            new ReadableStream({
              cancel() {
                canceled = true;
              },
            }),
          ),
          { signal: request.signal!, onProgress: () => undefined },
        ),
    }),
  );
  const body = response.text();
  abort.abort(new Error("stopped"));
  await expect(body).rejects.toThrow("stopped");
  expect(canceled).toBe(true);
  const oversized = await forwardMedia(initiated(url, "app://opensteer"), async () => ({
    exchange: async (request, read) =>
      read(new Response("x", { headers: { "content-length": String(65 * 1024 * 1024) } }), {
        signal: request.signal!,
        onProgress: () => undefined,
      }),
  }));
  await expect(oversized.arrayBuffer()).rejects.toThrow();
});

it("forwards v2 resource claims unchanged without attaching a session credential", async () => {
  const payload = btoa(
    JSON.stringify({
      v: 2,
      sessionId: "session",
      userId: "owner",
      threadId: null,
      resource: { kind: "home", key: "a2V5", revision: "revision" },
      variant: "preview",
      exp: 123456,
    }),
  )
    .replaceAll("=", "")
    .replaceAll("+", "-")
    .replaceAll("/", "_");
  const token = `${payload}.signature`;
  const response = await forwardMedia(
    initiated(`app://opensteer/media/${id}/${token}/preview.webp`, "app://opensteer"),
    async () => ({
      exchange: async (request, read) => {
        expect(request.path).toBe(`/media/${token}/preview.webp`);
        expect(request.credentials).toBe("omit");
        expect(request.headers).toEqual({});
        expect(request.expectedDeploymentId).toBe(id);
        return read(
          new Response("preview", {
            headers: {
              "content-type": "image/webp",
              "content-security-policy": "default-src 'none'; sandbox",
            },
          }),
          { signal: request.signal!, onProgress: () => undefined },
        );
      },
    }),
  );
  expect(await response.text()).toBe("preview");
  expect(response.headers.get("content-security-policy")).toContain("sandbox");
  expect(response.headers.get("cross-origin-resource-policy")).toBe("same-origin");
});

it("refuses non-UI, opaque, cross-origin, cross-Home, and unadmitted Home UI initiators", async () => {
  const home = desktopHomeUiOrigin(id);
  const otherHome = desktopHomeUiOrigin(otherId);
  const transportFor = vi.fn(async (): Promise<Pick<HostTransport, "exchange">> => ({
    exchange: async (request, read) =>
      read(new Response("ok", { headers: { "content-type": "image/png" } }), {
        signal: request.signal ?? new AbortController().signal,
        onProgress: () => undefined,
      }),
  }));
  let admitted: string | null = home;
  const admits = (origin: string) => origin === admitted;

  // Admitted Home UI reading its own Home's media succeeds with CORP same-origin.
  const ok = await forwardMedia(
    initiated(`${home}/media/${id}/token/pic.png`, home),
    transportFor,
    admits,
  );
  expect(ok.status).toBe(200);
  expect(ok.headers.get("cross-origin-resource-policy")).toBe("same-origin");
  expect(await ok.text()).toBe("ok");
  expect(transportFor).toHaveBeenCalledOnce();

  transportFor.mockClear();
  const refused = [
    initiated(url),
    initiated(url, "null"),
    initiated(url, "http://aaaaaaaaaaaaaaaaaaaaaaaaaa.localhost:4321"),
    initiated(url, "opensteer-app://view"),
    initiated(url, home),
    initiated(`${home}/media/${id}/token/pic.png`, "app://opensteer"),
    initiated(
      `${home}/media/${id}/token/pic.png`,
      "http://aaaaaaaaaaaaaaaaaaaaaaaaaa.localhost:4321",
    ),
    initiated(`${home}/media/${otherId}/token/pic.png`, home),
    initiated(`${otherHome}/media/${otherId}/token/pic.png`, otherHome),
  ];
  for (const request of refused) {
    const res = await forwardMedia(request, transportFor, admits);
    expect(res.status, request.url).toBe(403);
  }
  admitted = null;
  expect(
    (await forwardMedia(initiated(`${home}/media/${id}/token/pic.png`, home), transportFor, admits))
      .status,
  ).toBe(403);
  expect(transportFor).not.toHaveBeenCalled();
});

it("preserves range requests and partial content for a connected deployment", async () => {
  const response = await forwardMedia(
    initiated(url, "app://opensteer", { headers: { Range: "bytes=5-8" } }),
    async () => ({
      exchange: async (request, read) => {
        expect(request.headers.additional).toEqual({ range: "bytes=5-8" });
        return read(
          new Response("part", {
            status: 206,
            headers: { "accept-ranges": "bytes", "content-range": "bytes 5-8/20" },
          }),
          { signal: request.signal!, onProgress: () => undefined },
        );
      },
    }),
  );
  expect(response.status).toBe(206);
  expect(response.headers.get("content-range")).toBe("bytes 5-8/20");
  expect(await response.text()).toBe("part");
});
