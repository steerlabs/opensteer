import { withBrowserCookies } from "@opensteer/shared/browserCookies";
import { homeCookiePolicy } from "./browser-cookies.js";
import type { UiBuildService } from "../ui/ui-build-service.js";
import { createHash } from "node:crypto";
import { chmod, mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  HostStaticDistribution,
  registerStaticDistribution,
  HostStaticDistributionManifestSchema,
  HostStaticDistributionVersionMismatchError,
} from "./static-distribution.js";
import { writeWebDistributionManifest } from "../../../../scripts/write-web-distribution-manifest.mjs";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true })));
});

describe("Host static Web distribution", () => {
  it("serves immutable assets, no-store HTML, security headers, and SPA routes", async () => {
    const fixture = await distributionFixture();
    const distribution = await HostStaticDistribution.load(fixture.config);
    const app = Fastify();
    distribution.register(app);

    const asset = await app.inject({ method: "GET", url: "/assets/app-12345678.js" });
    expect(asset.statusCode).toBe(200);
    expect(asset.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
    expect(asset.headers["etag"]).toMatch(/^"[a-f0-9]{64}"$/u);
    expect(asset.headers["content-length"]).toBe(String(Buffer.byteLength(asset.body)));
    expect(asset.headers["content-security-policy"]).toContain("default-src 'self'");
    expect(asset.headers["content-security-policy"]).toContain("worker-src 'self' blob:");
    expect(asset.headers["permissions-policy"]).toContain("microphone=(self)");
    expect(asset.headers["permissions-policy"]).toContain("camera=()");
    expect(asset.headers["referrer-policy"]).toBe("strict-origin-when-cross-origin");

    const notModified = await app.inject({
      method: "GET",
      url: "/assets/app-12345678.js",
      headers: { "if-none-match": String(asset.headers["etag"]) },
    });
    expect(notModified.statusCode).toBe(304);
    expect(notModified.body).toBe("");
    expect(notModified.headers["etag"]).toBe(asset.headers["etag"]);

    const index = await app.inject({ method: "GET", url: "/" });
    expect(index.statusCode).toBe(200);
    expect(index.headers["cache-control"]).toBe("no-store");
    expect(index.headers["content-type"]).toContain("text/html; charset=utf-8");

    const fallback = await app.inject({ method: "GET", url: "/settings/account" });
    expect(fallback.body).toContain("fixture app");
    for (const url of [
      "/c/tch_example",
      "/c/tch_example/m/tms_example",
      "/teams/join",
      "/settings/teams/example",
    ]) {
      expect((await app.inject({ method: "GET", url })).body).toContain("fixture app");
    }
    expect((await app.inject({ method: "GET", url: "/media/token/image.png" })).statusCode).toBe(
      404,
    );
    expect((await app.inject({ method: "GET", url: "/assets/missing.js" })).statusCode).toBe(404);
    // The proxy's certificate question takes any 2xx as yes: no page answers under `/internal`.
    for (const url of ["/internal/app-certificate?domain=x", "/internal/anything", "/internal"])
      expect((await app.inject({ method: "GET", url })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: "/..%2fsecret" })).statusCode).toBe(404);
    await app.close();
  });

  it("keeps the gateway microphone policy aligned", async () => {
    const gateway = await readFile(
      new URL("../../../../deploy/gateway/Caddyfile", import.meta.url),
      "utf8",
    );
    expect(gateway).toContain(
      'Permissions-Policy "camera=(), microphone=(self), geolocation=(), payment=()"',
    );
  });

  it("fails closed with a named error when the bundle version is stale", async () => {
    const fixture = await distributionFixture();
    await expect(
      HostStaticDistribution.load({ ...fixture.config, expectedHostVersion: "2.0.0" }),
    ).rejects.toBeInstanceOf(HostStaticDistributionVersionMismatchError);
    await expect(
      HostStaticDistribution.load({ ...fixture.config, expectedBuildId: "new-web-build" }),
    ).rejects.toBeInstanceOf(HostStaticDistributionVersionMismatchError);
  });

  it("rejects Web bytes changed after the shared manifest is written", async () => {
    const fixture = await distributionFixture();
    await writeFile(path.join(fixture.config.directory, "assets/app-12345678.js"), "tampered");
    await expect(HostStaticDistribution.load(fixture.config)).rejects.toThrow(
      /failed verification/u,
    );
  });

  it("fails closed when stale Web bytes are relabeled with the current build identity", async () => {
    const fixture = await distributionFixture();
    const assetPath = path.join(fixture.config.directory, "assets/app-12345678.js");
    const staleBytes = Buffer.from("globalThis.build='stale-web-build'");
    await writeFile(assetPath, staleBytes);
    const manifest = HostStaticDistributionManifestSchema.parse(
      JSON.parse(await readFile(fixture.config.manifestPath, "utf8")),
    );
    await chmod(fixture.config.manifestPath, 0o644);
    await writeFile(
      fixture.config.manifestPath,
      JSON.stringify({
        ...manifest,
        files: manifest.files.map((file) =>
          file.path === "assets/app-12345678.js"
            ? { ...file, sha256: createHash("sha256").update(staleBytes).digest("hex") }
            : file,
        ),
      }),
    );
    await expect(HostStaticDistribution.load(fixture.config)).rejects.toBeInstanceOf(
      HostStaticDistributionVersionMismatchError,
    );
  });

  it("refuses to package stale Web bytes under the current build identity", async () => {
    await expect(distributionFixture({ embeddedBuildId: "stale-web-build" })).rejects.toThrow(
      /does not embed its expected build identity/u,
    );
  });
});

async function distributionFixture(options: { readonly embeddedBuildId?: string } = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), "opensteer-static-"));
  directories.push(directory);
  await mkdir(path.join(directory, "assets"));
  const files = new Map([
    ["index.html", Buffer.from("<!doctype html><title>fixture app</title>")],
    [
      "assets/app-12345678.js",
      Buffer.from(
        `globalThis.fixture=true;globalThis.build=${JSON.stringify(options.embeddedBuildId ?? "fixture-web-build")}`,
      ),
    ],
  ]);
  for (const [relative, bytes] of files) await writeFile(path.join(directory, relative), bytes);
  const manifestPath = path.join(directory, "opensteer-web.json");
  await writeWebDistributionManifest({
    buildId: "fixture-web-build",
    directory,
    hostVersion: "1.0.0",
  });
  return {
    config: {
      directory,
      expectedBuildId: "fixture-web-build",
      expectedHostVersion: "1.0.0",
      manifestPath,
    },
  };
}

describe("recovery on a secure Home", () => {
  const origin = "https://home.example.test";
  const legacy = "opensteer-ui-safe-mode=1";
  const current = "__Host-" + legacy;
  const document = {
    "sec-fetch-mode": "navigate",
    "sec-fetch-dest": "document",
    accept: "text/html",
  };
  async function home() {
    const fixture = await distributionFixture();
    const stock = await HostStaticDistribution.load(fixture.config);
    const app = withBrowserCookies(
      Fastify(),
      homeCookiePolicy({
        discovery: { document: { canonicalOrigin: origin } },
        appRealOrigins: false,
      }),
    );
    const web = vi.fn(async () => null);
    registerStaticDistribution(app, stock, {
      service: { web } as unknown as UiBuildService,
      secureCookies: true,
      auth: { authenticateSession: vi.fn(async () => ({}) as never) },
    });
    return { app, web };
  }

  it("moves the old preference before choosing an interface and only once", async () => {
    const { app, web } = await home();
    try {
      const headers = { ...document, "sec-fetch-site": "none", cookie: legacy };
      const first = await app.inject({ url: "/tasks/1", headers });
      expect(first.statusCode).toBe(200);
      expect(first.body).toContain("fixture app");
      expect(web).not.toHaveBeenCalled();
      expect(first.headers["cache-control"]).toBe("no-store");
      expect(first.headers["set-cookie"]).toEqual(
        expect.arrayContaining([
          expect.stringContaining(current + "; Path=/; SameSite=Lax; Secure"),
          expect.stringMatching(/^opensteer-ui-safe-mode=;.*Max-Age=0/u),
        ]),
      );
      const again = await app.inject({ url: "/", headers: { ...headers, cookie: current } });
      expect(again.headers["set-cookie"]).toBeUndefined();
      expect(web).not.toHaveBeenCalled();
      const leave = await app.inject({ url: "/?safe-mode=0", headers });
      expect(leave.headers["set-cookie"]).toEqual(
        expect.arrayContaining([
          expect.stringMatching(/^__Host-opensteer-ui-safe-mode=0;.*Max-Age=0/u),
          expect.stringMatching(/^opensteer-ui-safe-mode=;.*Max-Age=0/u),
        ]),
      );
      expect(web).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });

  it("lets an old browser or a link open the standard interface but never silently restores a custom one", async () => {
    const { app, web } = await home();
    try {
      for (const headers of [
        { accept: "text/html,application/xhtml+xml", "sec-fetch-mode": "cors" },
        { accept: "text/html" },
        ...["same-site", "cross-site"].map((site) => ({ ...document, "sec-fetch-site": site })),
      ]) {
        const enter = await app.inject({ url: "/?safe-mode=1", headers });
        expect(enter.statusCode).toBe(200);
        expect(enter.headers["set-cookie"]).toEqual([current + "; Path=/; SameSite=Lax; Secure"]);
        const leave = await app.inject({
          url: "/?safe-mode=0",
          headers: { ...headers, cookie: current },
        });
        expect(leave.headers["set-cookie"]).toBeUndefined();
        expect(leave.headers["cache-control"]).toContain("no-store");
        expect(leave.headers["content-security-policy"]).toContain("frame-ancestors 'none'");
        expect(leave.body).toContain("Leave safe mode");
      }
      for (const dest of ["iframe", "image", "empty"])
        for (const value of ["0", "1"]) {
          const reply = await app.inject({
            url: "/?safe-mode=" + value,
            headers: {
              ...document,
              "sec-fetch-site": "cross-site",
              "sec-fetch-dest": dest,
              cookie: legacy,
            },
          });
          expect(reply.headers["set-cookie"]).toBeUndefined();
        }
      expect(web).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });
});

it("remembers only the failed selection when the page never mounts", async () => {
  const { startScript } = await import("./static-distribution.js");
  const { runInNewContext } = await import("node:vm");
  for (const mounted of [true, false]) {
    const reload = vi.fn();
    const document = {
      currentScript: { dataset: { interface: "build.1" } },
      documentElement: { dataset: {} },
      cookie: "",
      getElementById: () => ({ firstElementChild: mounted ? {} : null }),
    };
    runInNewContext(startScript, {
      addEventListener: (_type: "load", loaded: () => void) => loaded(),
      history: {},
      document,
      location: { reload },
      setTimeout: (check: () => void) => check(),
    });
    expect(reload).toHaveBeenCalledTimes(mounted ? 0 : 1);
    if (!mounted) expect(document.cookie).toContain("opensteer-ui-failed=build.1");
  }
});
