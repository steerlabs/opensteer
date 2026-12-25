import { withBrowserCookies } from "@opensteer/shared/browserCookies";
import { homeCookiePolicy } from "./browser-cookies.js";
import type { UiBuildService } from "../ui/ui-build-service.js";
import { createHash } from "node:crypto";
import { chmod, mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  HostStaticDistribution,
  registerStaticDistribution,
  sendUiBuildFile,
  HostStaticDistributionManifestSchema,
  HostStaticDistributionVersionMismatchError,
} from "./static-distribution.js";
import { registerResponseCompression } from "./response-compression.js";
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
    await registerResponseCompression(app);
    distribution.register(app);

    const asset = await app.inject({ method: "GET", url: "/assets/app-12345678.js" });
    expect(asset.statusCode).toBe(200);
    expect(asset.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
    expect(asset.headers["etag"]).toMatch(/^W\/"[a-f0-9]{64}"$/u);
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

async function distributionFixture(
  options: {
    readonly embeddedBuildId?: string;
    readonly files?: Readonly<Record<string, string>>;
  } = {},
) {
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
    ...Object.entries(options.files ?? {}).map(
      ([relative, text]) => [relative, Buffer.from(text)] as const,
    ),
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

describe("compressed Web files", () => {
  const script = "assets/page-abcdefgh.js";
  const style = "assets/page-abcdefgh.css";
  const picture = "assets/page-abcdefgh.svg";
  const text = "globalThis.page = 1;\n".repeat(200);
  const page = "<!doctype html>" + "<p>page</p>".repeat(200);
  const files = {
    "index.html": page,
    "start.js": text,
    [script]: text,
    [style]: text,
    [picture]: text,
  };

  async function stockApp(ui?: UiBuildService, cookie?: string) {
    const fixture = await distributionFixture({ files });
    const app = Fastify();
    if (cookie)
      app.addHook("onRequest", async (_request, reply) => {
        void reply.header("set-cookie", cookie);
      });
    await registerResponseCompression(app);
    registerStaticDistribution(
      app,
      await HostStaticDistribution.load(fixture.config),
      ui && {
        service: ui,
        secureCookies: false,
        auth: { authenticateSession: vi.fn(async () => ({}) as never) },
      },
    );
    return app;
  }

  it.each([
    ["gzip, deflate", "gzip", gunzipSync],
    ["gzip, deflate, br, zstd", "br", brotliDecompressSync],
    ["br;q=0, gzip", "gzip", gunzipSync],
  ])(
    "sends hashed scripts and styles compressed to a browser that accepts %s",
    async (accepted, encoding, decode) => {
      const app = await stockApp();
      for (const file of [script, style]) {
        const headers = { "accept-encoding": accepted };
        const answer = await app.inject({ url: `/${file}`, headers });
        expect(answer.statusCode).toBe(200);
        expect(answer.headers["content-encoding"]).toBe(encoding);
        expect(answer.headers["content-length"]).toBeUndefined();
        expect(answer.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
        expect(answer.headers.vary).toBe("Accept-Encoding");
        expect(answer.rawPayload.byteLength).toBeLessThan(text.length);
        expect(decode(answer.rawPayload).toString()).toBe(text);

        const head = await app.inject({ method: "HEAD", url: `/${file}`, headers });
        expect(head.statusCode).toBe(200);
        expect(head.rawPayload.byteLength).toBe(0);
        for (const name of ["content-encoding", "content-length", "content-type", "etag", "vary"])
          expect(head.headers[name], name).toBe(answer.headers[name]);
      }
      await app.close();
    },
  );

  it.each([undefined, "identity", "gzip;q=0, br;q=0", "*;q=0"])(
    "sends them as they are, but varied, to a browser that accepts %s",
    async (accepted) => {
      const app = await stockApp();
      const answer = await app.inject({
        url: `/${script}`,
        headers: accepted ? { "accept-encoding": accepted } : {},
      });
      expect(answer.headers["content-encoding"]).toBeUndefined();
      expect(answer.headers["content-length"]).toBe(String(text.length));
      expect(answer.headers.vary).toBe("Accept-Encoding");
      expect(answer.body).toBe(text);
      await app.close();
    },
  );

  it("knows a copy again in every encoding, by either form of its ETag", async () => {
    const app = await stockApp();
    const plain = String((await app.inject({ url: `/${script}` })).headers.etag);
    expect(plain).toMatch(/^W\//u);
    for (const accepted of ["identity", "gzip", "br"])
      for (const known of [plain, plain.slice(2), `"other", ${plain}`]) {
        const answer = await app.inject({
          url: `/${script}`,
          headers: { "accept-encoding": accepted, "if-none-match": known },
        });
        expect(answer.statusCode).toBe(304);
        expect(answer.headers.etag).toBe(plain);
        expect(answer.headers.vary).toBe("Accept-Encoding");
        expect(answer.headers["content-encoding"]).toBeUndefined();
        expect(answer.body).toBe("");
      }
    await app.close();
  });

  it("compresses no page, picture, unhashed file or answer that sets a cookie", async () => {
    const headers = { "accept-encoding": "gzip, br" };
    const app = await stockApp();
    // The same app does compress what it should.
    expect((await app.inject({ url: `/${script}`, headers })).headers["content-encoding"]).toBe(
      "br",
    );
    for (const url of ["/", "/settings", "/start.js", `/${picture}`]) {
      const answer = await app.inject({ url, headers });
      expect(answer.statusCode, url).toBe(200);
      expect(answer.headers["content-encoding"], url).toBeUndefined();
      expect(answer.headers.etag, url).toMatch(/^"/u);
    }
    await app.close();

    const cookie = await stockApp(undefined, "a=b");
    const answer = await cookie.inject({ url: `/${script}`, headers });
    expect(answer.headers["content-encoding"]).toBeUndefined();
    expect(answer.headers["cache-control"]).toBe("no-store");
    expect(answer.body).toBe(text);
    await cookie.close();
  });

  it("sends a published interface's files as they are, and the stock files beside it compressed", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "opensteer-published-"));
    directories.push(directory);
    const own = "assets/own-abcdefgh.js";
    await writeFile(path.join(directory, "blob"), text);
    const file = {
      sha256: "blob",
      contentType: "text/javascript; charset=utf-8",
      sizeBytes: text.length,
    };
    const app = await stockApp({
      web: async () => ({ active: { key: "build.1", files: new Map([[own, file]]) }, kept: [] }),
      blobPath: (name: string) => path.join(directory, name),
    } as unknown as UiBuildService);
    // As the route for a build's files does, for its owner.
    app.get("/private", (request, reply) =>
      sendUiBuildFile(
        { blobPath: () => path.join(directory, "blob") } as unknown as UiBuildService,
        request,
        reply,
        { ...file, path: own },
        "immutable",
        true,
      ),
    );
    const headers = { "accept-encoding": "gzip, br" };
    for (const url of [`/${own}`, "/private"]) {
      const answer = await app.inject({ url, headers });
      expect(answer.headers["content-encoding"], url).toBeUndefined();
      expect(answer.headers.etag, url).toBe('"blob"');
      expect(answer.body, url).toBe(text);
    }
    for (const cookie of ["", "opensteer-ui-safe-mode=1"]) {
      const answer = await app.inject({ url: `/${script}`, headers: { ...headers, cookie } });
      expect(answer.headers["content-encoding"]).toBe("br");
      expect(brotliDecompressSync(answer.rawPayload).toString()).toBe(text);
    }
    await app.close();
  });
});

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
