import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DeploymentId } from "@opensteer/core";
import {
  createDesktopAppProtocolHandler,
  desktopAppEntryUrl,
  desktopHomeUiOrigin,
  registerDesktopAppScheme,
} from "./app-protocol.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { force: true, recursive: true })),
  );
});

describe("Desktop app protocol", () => {
  it("registers a standard secure fetchable scheme without CSP bypass or CORS", () => {
    const registerSchemesAsPrivileged = vi.fn();
    registerDesktopAppScheme({
      handle: vi.fn(),
      registerSchemesAsPrivileged,
      unhandle: vi.fn(),
    });
    expect(registerSchemesAsPrivileged).toHaveBeenCalledWith([
      {
        scheme: "opensteer-app",
        privileges: {
          secure: true,
          standard: true,
          bypassCSP: false,
          corsEnabled: true,
          supportFetchAPI: true,
        },
      },
      {
        privileges: expect.objectContaining({
          bypassCSP: false,
          corsEnabled: false,
          secure: true,
          standard: true,
          supportFetchAPI: true,
        }),
        scheme: "app",
      },
      {
        scheme: "opensteer-internal",
        privileges: {
          bypassCSP: false,
          corsEnabled: false,
          secure: true,
          standard: true,
          supportFetchAPI: false,
        },
      },
    ]);
  });

  it("serves bounded bundled assets and SPA routes with a CSP that reaches only its own origin", async () => {
    const root = await temporaryDirectory("opensteer-app-protocol-");
    await mkdir(path.join(root, "assets"));
    await writeFile(path.join(root, "index.html"), "<!doctype html><div id=root></div>");
    await writeFile(path.join(root, "assets", "app.js"), "export {};");
    const handle = createDesktopAppProtocolHandler(root);

    const document = await handle(new Request(`${desktopAppEntryUrl}workspaces/one`));
    expect(document.status).toBe(200);
    expect(await document.text()).toContain("id=root");
    expect(document.headers.get("content-security-policy")).toContain("connect-src 'self'");
    expect(document.headers.get("content-security-policy")).toContain(
      "frame-src 'self' opensteer-app://view",
    );
    expect(document.headers.get("content-security-policy")).toContain("object-src 'none'");
    expect(document.headers.get("content-security-policy")).toContain("media-src 'self'");
    expect(document.headers.get("permissions-policy")).toContain("microphone=(self)");
    expect(document.headers.get("permissions-policy")).toContain("camera=()");
    expect(document.headers.get("cross-origin-opener-policy")).toBe("same-origin");

    const script = await handle(new Request(`${desktopAppEntryUrl}assets/app.js`));
    expect(script.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect(await script.text()).toBe("export {};");
  });

  it("reports only slow requests with their asset pathname", async () => {
    const root = await temporaryDirectory("opensteer-app-slow-");
    await writeFile(path.join(root, "index.html"), "ready");
    const onSlowRequest = vi.fn();
    const handle = createDesktopAppProtocolHandler(root, onSlowRequest);
    const now = vi.spyOn(performance, "now");
    try {
      for (const elapsedMs of [999, 1_000]) {
        now.mockReturnValueOnce(0).mockReturnValueOnce(elapsedMs);
        const result = await handle(new Request(`${desktopAppEntryUrl}?private=value`));
        expect(result.status).toBe(200);
      }
      expect(onSlowRequest).toHaveBeenCalledExactlyOnceWith({ path: "/", elapsedMs: 1_000 });
    } finally {
      now.mockRestore();
    }
  });

  it("rejects other authorities, writes, malformed escapes, and symlinked assets", async () => {
    const root = await temporaryDirectory("opensteer-app-policy-");
    const outside = await temporaryDirectory("opensteer-app-outside-");
    await writeFile(path.join(root, "index.html"), "safe");
    await writeFile(path.join(outside, "secret.js"), "secret");
    if (process.platform !== "win32") {
      await symlink(path.join(outside, "secret.js"), path.join(root, "secret.js"), "file");
    }
    const handle = createDesktopAppProtocolHandler(root);

    await expect(handle(new Request("app://attacker/"))).resolves.toMatchObject({ status: 404 });
    await expect(
      handle(new Request(desktopAppEntryUrl, { method: "POST" })),
    ).resolves.toMatchObject({ status: 405 });
    await expect(handle(new Request("app://opensteer/%00.js"))).resolves.toMatchObject({
      status: 404,
    });
    if (process.platform !== "win32") {
      await expect(handle(new Request("app://opensteer/secret.js"))).resolves.toMatchObject({
        status: 404,
      });
    }
  });
});

async function temporaryDirectory(prefix: string): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

it("dispatches media before static lookup and excludes its capability from slow-request diagnostics", async () => {
  const root = await temporaryDirectory("opensteer-media-protocol-");
  await writeFile(path.join(root, "index.html"), "SPA");
  const slow = vi.fn();
  const media = vi.fn(async () => new Response("forwarded"));
  const clock = vi.spyOn(performance, "now").mockReturnValueOnce(0).mockReturnValue(2000);
  try {
    const handle = createDesktopAppProtocolHandler(root, slow, { media });
    const request = Object.assign(
      new Request("app://opensteer/media/dep_test/capability/image.png"),
      { initiatorOrigin: "app://opensteer" },
    );
    expect(await (await handle(request)).text()).toBe("forwarded");
    expect(media).toHaveBeenCalledWith(request);
    expect(slow).not.toHaveBeenCalled();
  } finally {
    clock.mockRestore();
  }
});

describe("a Home's own UI origin", () => {
  const homeId = "dep_00000000-0000-4000-8000-00000000000a" as DeploymentId;
  const otherId = "dep_00000000-0000-4000-8000-00000000000b" as DeploymentId;
  const home = desktopHomeUiOrigin(homeId);
  const initiated = (url: string, initiatorOrigin: string) =>
    Object.assign(new Request(url), { initiatorOrigin });

  it("serves the Home's build with the stock CSP, SPA fallback and the same Host routes", async () => {
    const root = await temporaryDirectory("opensteer-home-ui-stock-");
    await writeFile(path.join(root, "index.html"), "stock");
    const blobs = await temporaryDirectory("opensteer-home-ui-blobs-");
    await writeFile(path.join(blobs, "index"), "<!doctype html><div id=home></div>");
    await writeFile(path.join(blobs, "app"), "export const home = 1;");
    const files: Record<string, { filePath: string; contentType: string; sizeBytes: number }> = {
      "index.html": {
        filePath: path.join(blobs, "index"),
        contentType: "text/html; charset=utf-8",
        sizeBytes: 34,
      },
      "assets/app.js": {
        filePath: path.join(blobs, "app"),
        contentType: "text/javascript; charset=utf-8",
        sizeBytes: 22,
      },
      "assets/huge.js": {
        filePath: path.join(blobs, "app"),
        contentType: "text/javascript; charset=utf-8",
        sizeBytes: 25 * 1_024 * 1_024,
      },
    };
    const host = vi.fn(async () => new Response("host"));
    const media = vi.fn(async () => new Response("media"));
    const homeUi = vi.fn((deploymentId: DeploymentId) =>
      deploymentId === homeId ? { file: (name: string) => files[name] ?? null } : null,
    );
    const onHomeUiBooted = vi.fn();
    const handle = createDesktopAppProtocolHandler(root, undefined, {
      host,
      media,
      homeUi,
      onHomeUiBooted,
    });
    const stock = await handle(new Request(desktopAppEntryUrl));

    const document = await handle(new Request(`${home}/workspaces/one`));
    expect(document.status).toBe(200);
    expect(await document.text()).toContain("id=home");
    expect(document.headers.get("content-security-policy")).toBe(
      stock.headers.get("content-security-policy"),
    );
    expect(document.headers.get("permissions-policy")).toContain("usb=()");
    expect(document.headers.get("permissions-policy")).toContain("microphone=(self)");
    expect(stock.headers.get("permissions-policy")).toContain("usb=(self)");
    const script = await handle(new Request(`${home}/assets/app.js`));
    expect(script.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect(await script.text()).toBe("export const home = 1;");
    expect((await handle(new Request(`${home}/assets/missing.js`))).status).toBe(404);
    expect((await handle(new Request(`${home}/assets/huge.js`))).status).toBe(404);
    expect((await handle(new Request(`${home}/../index.html`))).status).toBe(200);
    expect((await handle(new Request(`${home}/`, { method: "POST" }))).status).toBe(405);
    expect((await handle(new Request("app://home-ui/"))).status).toBe(404);

    expect(
      await (await handle(initiated(`${home}/media/${homeId}/token/a.png`, home))).text(),
    ).toBe("media");
    expect(onHomeUiBooted).not.toHaveBeenCalled();
    expect(await (await handle(initiated(`${home}/host/${homeId}/v1/rpc/x`, home))).text()).toBe(
      "host",
    );
    expect(onHomeUiBooted).toHaveBeenCalledExactlyOnceWith(home);
    // Aborted or keepalive (unload beacon) /host/ requests do not count as a freshly booted document.
    onHomeUiBooted.mockClear();
    const aborted = new AbortController();
    aborted.abort();
    await handle(
      Object.assign(new Request(`${home}/host/${homeId}/v1/rpc/x`, { signal: aborted.signal }), {
        initiatorOrigin: home,
      }),
    );
    await handle(
      Object.assign(new Request(`${home}/host/${homeId}/v1/rpc/x`, { keepalive: true }), {
        initiatorOrigin: home,
      }),
    );
    expect(onHomeUiBooted).not.toHaveBeenCalled();
    expect(
      await (
        await handle(initiated(`${home}/host/error/00000000-0000-4000-8000-000000000001`, home))
      ).text(),
    ).toBe("host");
    expect(host).toHaveBeenCalledTimes(4);
    expect(media).toHaveBeenCalledOnce();
  });

  it("reaches only its own Home, only while it is served, and never through the stock routes", async () => {
    const root = await temporaryDirectory("opensteer-home-ui-routes-");
    const host = vi.fn(async () => new Response("host"));
    const media = vi.fn(async () => new Response("media"));
    let served: DeploymentId | null = homeId;
    const handle = createDesktopAppProtocolHandler(root, undefined, {
      host,
      media,
      homeUi: (deploymentId) => (deploymentId === served ? { file: () => null } : null),
    });
    const pluginOrigin = "http://aaaaaaaaaaaaaaaaaaaaaaaaaa.localhost:4321";
    const refused = [
      initiated(`${home}/host/${otherId}/v1/rpc/x`, home),
      initiated(`${home}/media/${otherId}/token/a.png`, home),
      initiated(`${home}/host`, home),
      initiated(`app://opensteer/host/${homeId}/v1/rpc/x`, home),
      initiated(`app://opensteer/media/${homeId}/token/a.png`, home),
      initiated(
        `${desktopHomeUiOrigin(otherId)}/host/${otherId}/v1/rpc/x`,
        desktopHomeUiOrigin(otherId),
      ),
      // Stock origin may not use Home UI routes, and plugins / opaque frames / missing initiators reach neither.
      initiated(`${home}/host/${homeId}/v1/rpc/x`, "app://opensteer"),
      initiated(`${home}/media/${homeId}/token/a.png`, "app://opensteer"),
      initiated(`app://opensteer/media/${otherId}/token/a.png`, pluginOrigin),
      initiated(`app://opensteer/media/${otherId}/token/a.png`, "opensteer-app://view"),
      initiated(`app://opensteer/media/${otherId}/token/a.png`, "null"),
      initiated(`app://opensteer/host/${otherId}/v1/rpc/x`, pluginOrigin),
      initiated(`${home}/media/${homeId}/token/a.png`, pluginOrigin),
      initiated(`${home}/host/${homeId}/v1/rpc/x`, pluginOrigin),
      new Request(`app://opensteer/media/${otherId}/token/a.png`),
      new Request(`${home}/media/${homeId}/token/a.png`),
      new Request(`${home}/host/${homeId}/v1/rpc/x`),
    ];
    for (const request of refused) expect((await handle(request)).status, request.url).toBe(403);
    served = null;
    expect((await handle(initiated(`${home}/host/${homeId}/v1/rpc/x`, home))).status).toBe(403);
    expect((await handle(initiated(`${home}/media/${homeId}/token/a.png`, home))).status).toBe(403);
    expect(host).not.toHaveBeenCalled();
    expect(media).not.toHaveBeenCalled();
    // Opensteer's own UI keeps its routes.
    expect(
      await (
        await handle(initiated(`app://opensteer/host/${homeId}/v1/rpc/x`, "app://opensteer"))
      ).text(),
    ).toBe("host");
    expect(
      await (
        await handle(initiated(`app://opensteer/media/${otherId}/token/a.png`, "app://opensteer"))
      ).text(),
    ).toBe("media");
  });

  it("sends a page to Opensteer's own UI while no Home build is served, never a blank window", async () => {
    const root = await temporaryDirectory("opensteer-home-ui-none-");
    await writeFile(path.join(root, "index.html"), "stock");
    for (const routes of [{}, { homeUi: () => null }]) {
      const handle = createDesktopAppProtocolHandler(root, undefined, routes);
      const result = await handle(new Request(`${home}/settings/account?tab=1`));
      expect(result.status).toBe(307);
      expect(result.headers.get("location")).toBe("app://opensteer/settings/account?tab=1");
    }
  });
});
