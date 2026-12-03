import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createDesktopAppProtocolHandler,
  desktopAppEntryUrl,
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
      "frame-src opensteer-app://view",
    );
    expect(document.headers.get("content-security-policy")).toContain("object-src 'none'");
    expect(document.headers.get("content-security-policy")).toContain("media-src 'none'");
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
    const request = new Request("app://opensteer/media/dep_test/capability/image.png");
    expect(await (await handle(request)).text()).toBe("forwarded");
    expect(media).toHaveBeenCalledWith(request);
    expect(slow).not.toHaveBeenCalled();
  } finally {
    clock.mockRestore();
  }
});
