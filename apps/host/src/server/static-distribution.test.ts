import { withBrowserCookies } from "@opensteer/shared/browserCookies";
import { homeCookiePolicy } from "./browser-cookies.js";
import type { UiBuildService } from "../ui/ui-build-service.js";
import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdtemp, open, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { truncateSync, type ReadStream } from "node:fs";
import { get } from "node:http";
import { connect } from "node:net";
import { text as readText } from "node:stream/consumers";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  HostStaticDistribution,
  registerStaticDistribution,
  sendUiBuildFile,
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
    expect(asset.headers["etag"]).toMatch(/^W\/"[a-f0-9]{64}"$/u);
    expect(asset.headers["content-length"]).toBe(String(Buffer.byteLength(asset.body)));
    expect(asset.headers["content-security-policy"]).toContain("default-src 'self'");
    expect(asset.headers["content-security-policy"]).toContain("worker-src 'self' blob:");
    expect(asset.headers["permissions-policy"]).toContain("microphone=(self)");
    expect(asset.headers["permissions-policy"]).toContain("camera=()");
    expect(asset.headers["permissions-policy"]).toContain("unload=(self)");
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
      'Permissions-Policy "camera=(), microphone=(self), geolocation=(), payment=(), unload=(self)"',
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
    readonly brotli?: boolean;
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
    brotli: options.brotli ?? false,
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
  const files = {
    "index.html": "<!doctype html>" + "<p>page</p>".repeat(200),
    "start.js": text,
    [script]: text,
    [style]: text,
    [picture]: text,
  };
  const gzip = { "accept-encoding": "gzip, deflate, br" };

  afterEach(() => vi.restoreAllMocks());

  async function stockApp(
    options: {
      readonly files?: Readonly<Record<string, string>>;
      readonly ui?: UiBuildService;
      readonly cookie?: string;
      readonly brotli?: boolean;
    } = {},
  ) {
    const fixture = await distributionFixture({
      files: { ...files, ...options.files },
      brotli: options.brotli ?? false,
    });
    const app = Fastify();
    if (options.cookie)
      app.addHook("onRequest", async (_request, reply) => {
        void reply.header("set-cookie", options.cookie);
      });
    registerStaticDistribution(
      app,
      await HostStaticDistribution.load(fixture.config),
      options.ui && {
        service: options.ui,
        secureCookies: false,
        auth: { authenticateSession: vi.fn(async () => ({}) as never) },
      },
    );
    return app;
  }

  /** Calls `opened` with each file's stream as the Host starts to send it, after its last check. */
  async function whenSending(opened: (stream: ReadStream) => void) {
    const handle = await open(import.meta.filename);
    const prototype = Object.getPrototypeOf(handle) as typeof handle;
    await handle.close();
    const createReadStream = prototype.createReadStream;
    return vi.spyOn(prototype, "createReadStream").mockImplementation(function (
      this: typeof handle,
      ...options
    ) {
      const stream = createReadStream.apply(this, options);
      opened(stream);
      return stream;
    });
  }

  /** What a client gets over a real connection, and whether it knows that it got everything. */
  async function download(
    app: FastifyInstance,
    onData?: (stop: () => void) => void,
    file = script,
  ) {
    const { port } = new URL(await app.listen({ host: "127.0.0.1", port: 0 }));
    return new Promise<{ complete: boolean; status?: number; encoding?: string; bytes: number }>(
      (resolve) => {
        let bytes = 0;
        const request = get(
          { port, path: `/${file}`, headers: { "accept-encoding": "gzip" }, agent: false },
          (answer) => {
            answer.on("data", (chunk: Buffer) => {
              bytes += chunk.length;
              onData?.(() => request.destroy());
            });
            answer.on("error", () => undefined);
            answer.on("close", () =>
              resolve({
                complete: answer.complete,
                status: answer.statusCode!,
                encoding: answer.headers["content-encoding"]!,
                bytes,
              }),
            );
          },
        );
        request.on("error", () => resolve({ complete: false, bytes }));
      },
    );
  }

  it("serves the built Brotli copy by negotiation under the original asset URL", async () => {
    const app = await stockApp({ brotli: true });
    for (const file of [script, style]) {
      const url = `/${file}`;
      const answer = await app.inject({ url, headers: gzip });
      expect(answer.headers["content-encoding"]).toBe("br");
      expect(answer.headers["content-length"]).toBe(String(answer.rawPayload.length));
      expect(brotliDecompressSync(answer.rawPayload).toString()).toBe(text);
      expect(answer.headers.vary).toBe("Accept-Encoding");
      const head = await app.inject({ method: "HEAD", url, headers: gzip });
      expect(head.headers["content-length"]).toBe(answer.headers["content-length"]);
      expect(head.headers["content-encoding"]).toBe("br");
      const again = await app.inject({
        url,
        headers: { "accept-encoding": "br", "if-none-match": answer.headers.etag! },
      });
      expect(again.statusCode).toBe(304);
      for (const encoding of ["br;q=0, gzip", "gzip, br;q=0.5", "x-br, gzip"]) {
        const fallback = await app.inject({ url, headers: { "accept-encoding": encoding } });
        expect(fallback.headers["content-encoding"]).toBe("gzip");
        expect(fallback.headers.etag).toBe(answer.headers.etag);
      }
      const plain = await app.inject({ url, headers: { "accept-encoding": "br;q=0" } });
      expect(plain.body).toBe(text);
      expect((await app.inject({ url: url + ".br" })).statusCode).toBe(404);
    }
    await app.close();
  });

  it("sends hashed scripts and styles compressed to a browser that accepts gzip", async () => {
    const app = await stockApp();
    for (const file of [script, style])
      for (const accepted of [
        "gzip",
        "br, GZIP;q=0.5",
        "deflate , gzip ; q=1.000",
        "gzip;q=0.001",
      ]) {
        const answer = await app.inject({
          url: `/${file}`,
          headers: { "accept-encoding": accepted },
        });
        expect(answer.statusCode).toBe(200);
        expect(answer.headers["content-encoding"], accepted).toBe("gzip");
        expect(answer.headers["content-length"]).toBeUndefined();
        expect(answer.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
        expect(answer.headers.vary).toBe("Accept-Encoding");
        expect(answer.rawPayload.byteLength).toBeLessThan(text.length);
        expect(gunzipSync(answer.rawPayload).toString()).toBe(text);
      }
    await app.close();
  });

  it.each([
    undefined,
    "",
    "br",
    "x-gzip",
    "*",
    "gzip;q=0, *",
    "gzip; q=0.000",
    "gzip;q=none",
    "gzip;q=1.1",
    "gzip;q=0.5.5",
  ])("sends them as they are, but varied, to a browser that accepts %s", async (accepted) => {
    const app = await stockApp();
    const answer = await app.inject({
      url: `/${script}`,
      headers: accepted === undefined ? {} : { "accept-encoding": accepted },
    });
    expect(answer.headers["content-encoding"]).toBeUndefined();
    expect(answer.headers["content-length"]).toBe(String(text.length));
    expect(answer.headers.vary).toBe("Accept-Encoding");
    expect(answer.body).toBe(text);
    await app.close();
  });

  it("compresses files whose first bytes look like compressed data", async () => {
    const odd = {
      [script]: "(r=>r)(1);" + text,
      [style]: "hbox{display:block}" + "div{height:0}".repeat(200),
    };
    const app = await stockApp({ files: odd });
    for (const [file, body] of Object.entries(odd)) {
      const answer = await app.inject({ url: `/${file}`, headers: gzip });
      expect(gunzipSync(answer.rawPayload).toString()).toBe(body);
    }
    await app.close();
  });

  it("answers HEAD like GET without reading the file", async () => {
    const app = await stockApp();
    const sending = await whenSending(() => undefined);
    for (const url of [`/${script}`, `/${picture}`])
      for (const headers of [gzip, {}]) {
        const answer = await app.inject({ url, headers });
        sending.mockClear();
        const head = await app.inject({ method: "HEAD", url, headers });
        expect(sending).not.toHaveBeenCalled();
        expect(head.statusCode).toBe(200);
        expect(head.rawPayload.byteLength).toBe(0);
        const { date: _get, connection: _open, ...expected } = answer.headers;
        // Only `inject` answers a body without a length in chunks.
        delete expected["transfer-encoding"];
        expect(head.headers).toMatchObject(expected);
        expect(head.headers["content-length"]).toBe(expected["content-length"]);
      }
    await app.close();
  });

  it("knows a copy again in every encoding, by either form of its ETag", async () => {
    const app = await stockApp();
    const plain = String((await app.inject({ url: `/${script}` })).headers.etag);
    expect(plain).toMatch(/^W\//u);
    for (const accepted of ["identity", "gzip"])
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

  it("breaks the answer when the file is cut short after its last check", async () => {
    const body = `/*${randomBytes(1_500_000).toString("hex")}*/`;
    const app = await stockApp({ files: { [script]: body } });
    const sending = await whenSending(() =>
      truncateSync(path.join(directories.at(-1)!, script), 2_000_000),
    );
    const answer = await download(app);
    expect(sending).toHaveBeenCalledTimes(1);
    expect(answer).toMatchObject({ complete: false, encoding: "gzip" });
    await app.close();
  });

  it.each([script, picture])(
    "answers 500 without the file's headers when %s cannot be read, and goes on with the connection",
    async (file) => {
      const app = await stockApp();
      let first = true;
      await whenSending((stream) => {
        if (first) stream.destroy(new Error("EIO"));
        first = false;
      });
      const { port } = new URL(await app.listen({ host: "127.0.0.1", port: 0 }));
      const socket = connect(Number(port), "127.0.0.1");
      const request = (url: string, last = "") =>
        `GET ${url} HTTP/1.1\r\nHost: home\r\nAccept-Encoding: gzip\r\n${last}\r\n`;
      socket.write(request(`/${file}`));
      // Asked for together, the second file could be the first one opened.
      socket.once("data", () => socket.write(request("/start.js", "Connection: close\r\n")));
      const [failed, next] = (await readText(socket)).split(/(?=HTTP\/1\.1 )/u);
      expect(failed).toMatch(/^HTTP\/1\.1 500 /u);
      expect(failed).toMatch(/^cache-control: no-store\r$/mu);
      expect(failed).not.toMatch(/^(?:etag|content-encoding):/mu);
      expect(next).toMatch(/^HTTP\/1\.1 200 /u);
      await app.close();
    },
  );

  it.each([gzip, {}])(
    "answers 500 without the file's headers when it cannot be opened",
    async (headers) => {
      const app = await stockApp();
      await whenSending(() => {
        throw new Error("EMFILE");
      });
      const answer = await app.inject({ url: `/${script}`, headers });
      expect(answer.statusCode).toBe(500);
      expect(answer.headers["cache-control"]).toBe("no-store");
      expect(answer.headers.etag).toBeUndefined();
      expect(answer.headers["content-encoding"]).toBeUndefined();
      await app.close();
    },
  );

  it("lets a browser keep no answer about a file that changed or is gone", async () => {
    const app = await stockApp();
    const file = path.join(directories.at(-1)!, script);
    for (const [change, status] of [
      [() => writeFile(file, "changed"), 500],
      [() => rm(file), 404],
    ] as const) {
      await change();
      for (const headers of [gzip, {}]) {
        const answer = await app.inject({ url: `/${script}`, headers });
        expect(answer.statusCode).toBe(status);
        expect(answer.headers["cache-control"]).toBe("no-store");
        expect(answer.headers["content-encoding"]).toBeUndefined();
      }
    }
    await app.close();
  });

  it("breaks the answer when a later read fails", async () => {
    const body = `/*${randomBytes(1_500_000).toString("hex")}*/`;
    const app = await stockApp({ files: { [script]: body } });
    await whenSending((stream) => {
      stream.on("data", () => {
        if (stream.bytesRead > 2_000_000) stream.destroy(new Error("EIO"));
      });
    });
    const answer = await download(app);
    expect(answer).toMatchObject({ complete: false, encoding: "gzip", status: 200 });
    expect(answer.bytes).toBeGreaterThan(0);
    await app.close();
  });

  it("closes the file when the client leaves", async () => {
    const body = `/*${randomBytes(6_000_000).toString("hex")}*/`;
    const app = await stockApp({ files: { [script]: body } });
    let closed: Promise<number> | undefined;
    await whenSending((stream) => {
      closed = new Promise((resolve) => stream.on("close", () => resolve(stream.bytesRead)));
    });
    const answer = await download(app, (stop) => stop());
    expect(answer).toMatchObject({ complete: false, encoding: "gzip" });
    expect(await closed).toBeLessThan(body.length);
    await app.close();
  });

  it("compresses no page, picture, unhashed file or answer that sets a cookie", async () => {
    const app = await stockApp();
    // The same app does compress what it should.
    const own = await app.inject({ url: `/${script}`, headers: gzip });
    expect(own.headers["content-encoding"]).toBe("gzip");
    for (const url of ["/", "/settings", "/start.js", `/${picture}`]) {
      const answer = await app.inject({ url, headers: gzip });
      expect(answer.statusCode, url).toBe(200);
      expect(answer.headers["content-encoding"], url).toBeUndefined();
      expect(answer.headers.etag, url).toMatch(/^"/u);
    }
    await app.close();

    const cookie = await stockApp({ cookie: "a=b" });
    const answer = await cookie.inject({ url: `/${script}`, headers: gzip });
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
      path: own,
      sha256: "blob",
      contentType: "text/javascript; charset=utf-8",
      sizeBytes: text.length,
    };
    const ui = {
      web: async () => ({ active: { key: "build.1", files: new Map([[own, file]]) }, kept: [] }),
      blobPath: (name: string) => path.join(directory, name),
    } as unknown as UiBuildService;
    const app = await stockApp({ ui });
    // As the route for a build's files does, for its owner.
    app.get("/private", (request, reply) =>
      sendUiBuildFile(ui, request, reply, file, "immutable", true),
    );
    for (const url of [`/${own}`, "/private"]) {
      const answer = await app.inject({ url, headers: gzip });
      expect(answer.headers["content-encoding"], url).toBeUndefined();
      expect(answer.headers.etag, url).toBe('"blob"');
      expect(answer.body, url).toBe(text);
    }
    for (const cookie of ["", "opensteer-ui-safe-mode=1"]) {
      const answer = await app.inject({ url: `/${script}`, headers: { ...gzip, cookie } });
      expect(answer.headers["content-encoding"]).toBe("gzip");
      expect(gunzipSync(answer.rawPayload).toString()).toBe(text);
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
