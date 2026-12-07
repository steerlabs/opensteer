import { createHash, randomUUID } from "node:crypto";
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createId } from "@opensteer/core";
import { unwrapRpcResult } from "@opensteer/client/host";
import {
  cloneTestDatabase,
  ownTestDatabaseProducer,
} from "@opensteer/database/test-support/database";
import { apiVersionHeaders, minimumHostApiVersion } from "@opensteer/deployment-authority";
import {
  personalWebBuildId,
  UiBuildManifestSchema,
  uiBuildMaximumBytes,
  uiBuildMaximumFiles,
  uiSafeModeCookie,
  type UiPlatform,
} from "@opensteer/protocol";
import { expect, it } from "vitest";
import { writeWebDistributionManifest } from "../../../../scripts/write-web-distribution-manifest.mjs";
import { connectAgent } from "../runtime/connected-agent.test-support.js";
import {
  startPersonalRuntime,
  type PersonalRuntime,
} from "../runtime/personal-startup.test-support.js";

const stockAsset = "assets/stock-12345678.js";
const oldAsset = "assets/old-12345678.js";
const stockExtension = "stock extension";

async function withHome(
  run: (host: PersonalRuntime, home: string) => Promise<void>,
  stockDist?: string,
) {
  const database = await cloneTestDatabase("host");
  const directory = await realpath(await mkdtemp(join(tmpdir(), "opensteer-ui-test-")));
  const home = join(directory, "agent-home");
  const stock = join(directory, "stock");
  let runtime: PersonalRuntime | undefined;
  try {
    if (stockDist) {
      await cp(stockDist, stock, { recursive: true });
    } else {
      await mkdir(join(stock, "assets"), { recursive: true });
      await writeFile(
        join(stock, "index.html"),
        "<!doctype html><title>Standard Opensteer</title>",
      );
      await writeFile(
        join(stock, stockAsset),
        `globalThis.build=${JSON.stringify(personalWebBuildId)}`,
      );
      await writeFile(join(stock, "browser-extension.zip"), stockExtension);
    }
    await writeWebDistributionManifest({
      buildId: personalWebBuildId,
      directory: stock,
      hostVersion: "1.0.0",
    });
    const owned = await ownTestDatabaseProducer(database.url, async () => {
      const runtime = await startPersonalRuntime({
        databaseUrl: database.url,
        agentHome: { computerId: createId("runner"), path: home },
        webDistribution: {
          directory: stock,
          expectedHostVersion: "1.0.0",
          manifestPath: join(stock, "opensteer-web.json"),
        },
      });
      return { runtime, close: () => runtime.close() };
    });
    runtime = owned.runtime;
    await run(runtime, home);
  } finally {
    try {
      await runtime?.close();
    } finally {
      await database.drop();
      await rm(directory, { force: true, recursive: true });
    }
  }
}

async function publish(host: PersonalRuntime, path: string, activate = true) {
  const result = unwrapRpcResult(
    await host.api["commands.dispatch"]({
      type: "ui.publish",
      platform: "web",
      path,
      activate,
      idempotencyKey: randomUUID(),
    }),
  );
  if (result.type !== "ui.publish") throw new Error("Expected a publication receipt");
  return result.build;
}

async function activate(
  host: PersonalRuntime,
  buildId: string | null,
  platform: UiPlatform = "web",
) {
  const result = unwrapRpcResult(
    await host.api["commands.dispatch"]({
      type: "ui.activate",
      platform,
      buildId,
      idempotencyKey: randomUUID(),
    }),
  );
  if (result.type !== "ui.activate") throw new Error("Expected an activation receipt");
  return result.active;
}

function page(host: PersonalRuntime, path = "/", headers?: Record<string, string>) {
  return fetch(new URL(path, host.hostOrigin), headers ? { headers } : undefined);
}

/** What the phone's updater is told to load: the active mobile build, or null for the stock one. */
async function phoneBuild(host: PersonalRuntime, runtimeVersion: string) {
  const response = await host.host.app.inject({
    method: "GET",
    url: "/v1/ui/mobile/expo/credential",
    headers: {
      cookie: host.sessionCookie,
      "expo-platform": "ios",
      "expo-runtime-version": runtimeVersion,
    },
  });
  expect(response.statusCode).toBe(200);
  return response.json<{ buildId: string | null }>().buildId;
}

/** An `expo export` folder for iOS, as the agent would publish it. */
async function writeMobileExport(folder: string) {
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "ios.hbc"), "a custom ios bundle");
  await writeFile(
    join(folder, "metadata.json"),
    JSON.stringify({
      version: 0,
      bundler: "metro",
      fileMetadata: { ios: { bundle: "ios.hbc", assets: [] } },
    }),
  );
  await writeFile(join(folder, "expoConfig.json"), JSON.stringify({ name: "Mine" }));
}

function digest(text: string) {
  return createHash("sha256").update(text).digest("hex");
}

it("publishes through Agent home, keeps asset URLs across activation, and restores standard or earlier builds", async () => {
  await withHome(async (host, home) => {
    const state = unwrapRpcResult(await host.api["ui.get"]({}));
    expect(state.sourceRevision).toMatch(/^[0-9a-f]{40}$/u);
    expect(state.platforms.web).toEqual({ active: null, builds: [] });
    const stockResponse = await page(host);
    expect(await stockResponse.text()).toContain("Standard Opensteer");

    await mkdir(join(home, "build", "assets"), { recursive: true });
    const firstIndex = "<!doctype html><title>First interface</title>";
    await writeFile(join(home, "build", "index.html"), firstIndex);
    await writeFile(join(home, "build", oldAsset), "old chunk");
    for (const reserved of ["v1", "media", "internal", ".well-known", "healthz"]) {
      await mkdir(join(home, "build", reserved));
      await writeFile(join(home, "build", reserved, "shadow"), "must not shadow");
    }
    for (const release of ["browser-extension.zip", "opensteer-web.json"])
      await writeFile(join(home, "build", release), "must not shadow");
    // Open clients reread the Home's settings when an interface is published or switched.
    const settingsRevision = async () => {
      const read = await host.api["resources.detail.get"]({ kind: "settings" });
      if (!read.ok) throw new Error("Missing settings");
      return read.data.revision;
    };
    const beforePublish = await settingsRevision();
    const a = await publish(host, "build");
    const afterPublish = await settingsRevision();
    expect(afterPublish).not.toBe(beforePublish);
    expect(a).toMatchObject({ compatible: true, author: { kind: "person" } });
    // Host release downloads stay the release's, whatever interface is active.
    const extension = await page(host, "/browser-extension.zip");
    expect(extension.headers.get("content-type")).toBe("application/zip");
    expect(await extension.text()).toBe(stockExtension);
    for (const missing of [
      "/browser-live-tabs-extension.zip",
      "/opensteer-web.json",
      "/agent-phone/agent-phone.json",
    ]) {
      const response = await page(host, missing);
      expect(response.status, missing).toBe(404);
      expect(await response.text(), missing).toBe("");
    }
    expect((await page(host, "/settings/general")).headers.get("content-security-policy")).toBe(
      stockResponse.headers.get("content-security-policy"),
    );
    expect(await (await page(host)).text()).toBe(firstIndex);
    for (const reserved of ["v1", "media", "internal", ".well-known", "healthz"]) {
      const response = await page(host, `/${reserved}/shadow`, apiVersionHeaders());
      expect(response.status).toBe(404);
      expect(await response.text()).not.toContain("must not shadow");
    }

    const auth = { ...apiVersionHeaders(), cookie: host.sessionCookie };
    const manifestPath = `/v1/ui/builds/${a.buildId}/manifest`;
    expect((await page(host, manifestPath, apiVersionHeaders())).status).toBe(401);
    const manifest = UiBuildManifestSchema.parse(
      await (await page(host, manifestPath, auth)).json(),
    );
    expect(manifest.files).toContainEqual({
      path: "index.html",
      sha256: digest(firstIndex),
      sizeBytes: Buffer.byteLength(firstIndex),
      contentType: "text/html; charset=utf-8",
    });
    const filePath = `/v1/ui/builds/${a.buildId}/files/index.html`;
    const file = await page(host, filePath, auth);
    expect(file.headers.get("etag")).toBe(`"${digest(firstIndex)}"`);
    expect(file.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
    expect(await file.text()).toBe(firstIndex);
    expect(
      (await page(host, filePath, { ...auth, "if-none-match": `"${digest(firstIndex)}"` })).status,
    ).toBe(304);

    await rm(join(home, "build", oldAsset));
    await writeFile(
      join(home, "build", "index.html"),
      "<!doctype html><title>Second interface</title>",
    );
    const b = await publish(host, "build", false);
    expect(await (await page(host)).text()).toBe(firstIndex);
    expect(await activate(host, b.buildId)).toEqual(b);
    expect(await settingsRevision()).not.toBe(afterPublish);
    expect(await (await page(host)).text()).toContain("Second interface");
    expect(await (await page(host, `/${oldAsset}`)).text()).toBe("old chunk");
    expect((await page(host, `/${stockAsset}`)).status).toBe(200);
    expect((await page(host, `/${oldAsset}`, { "service-worker": "script" })).status).toBe(404);
    expect((await page(host, "/assets/missing-12345678.js")).status).toBe(404);
    expect(await activate(host, a.buildId)).toEqual(a);
    expect(await (await page(host)).text()).toBe(firstIndex);

    const safe = await page(host, "/?safe-mode=1");
    expect(safe.headers.get("set-cookie")).toBe(`${uiSafeModeCookie}=1; Path=/; SameSite=Lax`);
    expect(await safe.text()).toContain("Standard Opensteer");
    const cookie = `${uiSafeModeCookie}=1`;
    expect(await (await page(host, "/settings", { cookie })).text()).toContain(
      "Standard Opensteer",
    );
    const unsafe = await page(host, "/?safe-mode=0", { cookie });
    expect(unsafe.headers.get("set-cookie")).toContain("Max-Age=0");
    expect(await unsafe.text()).toBe(firstIndex);

    await host.host.store.database
      .updateTable("uiBuilds")
      .set({ hostApiVersion: minimumHostApiVersion - 1 })
      .where("buildId", "=", a.buildId)
      .execute();
    await expect(activate(host, a.buildId)).rejects.toThrow(/older Home/u);
    // The active build, once the Home no longer accepts it, is not served: the stock UI is.
    await host.host.store.database
      .updateTable("uiBuilds")
      .set({ hostApiVersion: minimumHostApiVersion - 1 })
      .execute();
    await publish(host, "build", false);
    expect(await (await page(host)).text()).toContain("Standard Opensteer");
    expect(unwrapRpcResult(await host.api["ui.get"]({})).platforms.web.active).toMatchObject({
      compatible: false,
    });

    // A file collected between lookup and open is gone, not a server error.
    const goneIndex = "<!doctype html><title>Collected interface</title>";
    await writeFile(join(home, "build", "index.html"), goneIndex);
    await publish(host, "build");
    expect(await (await page(host)).text()).toBe(goneIndex);
    await rm(join(host.config.dataDirectory, "ui-builds", digest(goneIndex)));
    expect((await page(host)).status).toBe(404);
    expect(await activate(host, null)).toBeNull();
    expect(await (await page(host)).text()).toContain("Standard Opensteer");
  });
});

it("refuses invalid bundles, accepts mobile metadata, and prunes unreferenced blobs", async () => {
  await withHome(async (host, home) => {
    const build = join(home, "build");
    await mkdir(build);
    const index = join(build, "index.html");
    const firstIndex = "first body";
    await writeFile(index, firstIndex);
    const invalid = async (path: string, words: RegExp) => {
      await expect(publish(host, path)).rejects.toThrow(words);
    };
    await invalid("../build", /without traversal/u);
    await invalid("/build", /without traversal/u);
    await symlink(build, join(home, "build-link"));
    await invalid("build-link", /build-link is a link\. It must be a real folder\./u);
    const link = join(build, ".hidden-link");
    await symlink(index, link);
    await invalid("build", /regular files or directories/u);
    await rm(link);
    await truncate(index, uiBuildMaximumBytes + 1);
    await invalid("build", /256 MiB/u);
    await writeFile(index, firstIndex);

    const many = join(home, "many");
    await mkdir(many);
    for (let offset = 0; offset <= uiBuildMaximumFiles; offset += 128) {
      await Promise.all(
        Array.from({ length: Math.min(128, uiBuildMaximumFiles + 1 - offset) }, (_, i) =>
          writeFile(join(many, String(offset + i)), ""),
        ),
      );
    }
    await invalid("many", /8192-file limit/u);

    const a = await publish(host, "build");
    for (let indexVersion = 0; indexVersion < 11; indexVersion++) {
      await writeFile(index, `body ${indexVersion}`);
      await publish(host, "build", false);
    }
    const buildsDirectory = join(host.config.dataDirectory, "ui-builds");
    const state = () => host.api["ui.get"]({}).then(unwrapRpcResult);
    expect((await state()).platforms.web.builds).toHaveLength(11);
    expect((await state()).platforms.web.active).toEqual(a);
    expect(await readdir(buildsDirectory)).toContain(digest(firstIndex));
    expect(await readdir(buildsDirectory)).not.toContain(digest("body 0"));
    await activate(host, null);
    expect((await state()).platforms.web.builds).toHaveLength(10);
    expect(await readdir(buildsDirectory)).not.toContain(digest(firstIndex));

    const mobile = join(home, "export");
    await mkdir(mobile);
    const putMobile = (runtimeVersions?: { ios?: string; android?: string }) =>
      host.api["commands.dispatch"]({
        type: "ui.publish",
        platform: "mobile",
        path: "export",
        idempotencyKey: randomUUID(),
        ...(runtimeVersions ? { runtimeVersions } : {}),
      }).then(unwrapRpcResult);
    const missingVersions = await host.host.app.inject({
      method: "POST",
      url: "/v1/rpc/commands.dispatch",
      headers: {
        ...apiVersionHeaders(),
        cookie: host.sessionCookie,
        origin: host.hostOrigin.origin,
      },
      payload: {
        type: "ui.publish",
        platform: "mobile",
        path: "export",
        idempotencyKey: randomUUID(),
      },
    });
    expect(missingVersions.statusCode).toBe(400);
    expect(missingVersions.json()).toMatchObject({ ok: false, error: { code: "bad_request" } });
    const metadata = (ios: object) =>
      writeFile(
        join(mobile, "metadata.json"),
        JSON.stringify({ version: 0, bundler: "metro", fileMetadata: { ios } }),
      );
    await metadata({ bundle: "ios.hbc", assets: [] });
    await expect(putMobile({ ios: "1" })).rejects.toThrow(/contain expoConfig\.json/u);
    await writeFile(join(mobile, "expoConfig.json"), JSON.stringify({ name: "Mine" }));
    await expect(putMobile({ ios: "1" })).rejects.toThrow(/existing ios bundle/u);
    await writeFile(join(mobile, "ios.hbc"), "bundle");
    await metadata({ bundle: "ios.hbc", assets: [{ path: "assets/font", ext: "ttf" }] });
    await expect(putMobile({ ios: "1" })).rejects.toThrow(/asset the build lacks: assets\/font/u);
    await writeFile(join(mobile, "metadata.json"), JSON.stringify({ fileMetadata: {} }));
    await expect(putMobile({ ios: "1" })).rejects.toThrow(/metadata `expo export` writes/u);
    await writeFile(join(mobile, "expoConfig.json"), "[]");
    await metadata({ bundle: "ios.hbc", assets: [] });
    await expect(putMobile({ ios: "1" })).rejects.toThrow(/public app config/u);
    await writeFile(join(mobile, "expoConfig.json"), JSON.stringify({ name: "Mine" }));
    const mobileBuild = await putMobile({ ios: "1" });
    expect(mobileBuild).toMatchObject({
      type: "ui.publish",
      build: { runtimeVersions: { ios: "1" }, fileCount: 3 },
    });
    await expect(putMobile({ ios: "1", android: "1" })).rejects.toThrow(/existing android bundle/u);
  });
});

it("updates the phone to the active mobile build and back to the stock UI", async () => {
  await withHome(async (host, home) => {
    const app = host.host.app;
    const runtimeVersion = "a-binary";
    const credential = async () => {
      const response = await app.inject({
        method: "GET",
        url: "/v1/ui/mobile/expo/credential",
        headers: {
          cookie: host.sessionCookie,
          "expo-platform": "ios",
          "expo-runtime-version": runtimeVersion,
        },
      });
      expect(response.statusCode).toBe(200);
      return response.json<{ requestHeaders: Record<string, string>; buildId: string | null }>();
    };
    const first = await credential();
    expect(first.buildId).toBeNull();
    const key = first.requestHeaders;
    // The Home learned what this phone runs before any build was published for it.
    const learned = unwrapRpcResult(await host.api["ui.get"]({})).platforms.mobile;
    expect(learned.phoneRuntimeVersions?.ios).toEqual([
      { runtimeVersion, seenAt: expect.any(String) },
    ]);
    const ask = (currentUpdateId = "0f8e2b1c-6a4d-4e3f-8b2a-9c1d7e5f3a20") =>
      app.inject({
        method: "GET",
        url: "/v1/ui/mobile/expo",
        headers: {
          ...key,
          accept: "multipart/mixed,application/expo+json,application/json",
          "expo-platform": "ios",
          "expo-protocol-version": "1",
          "expo-runtime-version": runtimeVersion,
          "expo-embedded-update-id": "0f8e2b1c-6a4d-4e3f-8b2a-9c1d7e5f3a20",
          "expo-current-update-id": currentUpdateId,
        },
      });
    const part = (body: string, name: string) => {
      const marker = `content-disposition: form-data; name="${name}"`;
      const at = body.toLowerCase().indexOf(marker);
      expect(at).toBeGreaterThan(-1);
      const start = body.indexOf("\r\n\r\n", at) + 4;
      return JSON.parse(body.slice(start, body.indexOf("\r\n--", start))) as Record<
        string,
        unknown
      >;
    };

    const exported = join(home, "export");
    await mkdir(join(exported, "assets"), { recursive: true });
    await writeFile(join(exported, "ios.hbc"), "a custom ios bundle");
    await writeFile(join(exported, "assets", "picture"), "a picture");
    await writeFile(
      join(exported, "metadata.json"),
      JSON.stringify({
        version: 0,
        bundler: "metro",
        fileMetadata: {
          ios: { bundle: "ios.hbc", assets: [{ path: "assets/picture", ext: "png" }] },
        },
      }),
    );
    await writeFile(join(exported, "expoConfig.json"), JSON.stringify({ name: "Mine" }));
    const published = unwrapRpcResult(
      await host.api["commands.dispatch"]({
        type: "ui.publish",
        platform: "mobile",
        path: "export",
        runtimeVersions: { ios: runtimeVersion },
        idempotencyKey: randomUUID(),
      }),
    );
    if (published.type !== "ui.publish") throw new Error("Expected a publication receipt");
    const { buildId } = published.build;
    expect((await credential()).buildId).toBe(buildId);

    const update = await ask();
    expect(update.statusCode).toBe(200);
    const manifest = part(update.body, "manifest");
    expect(manifest["runtimeVersion"]).toBe(runtimeVersion);
    const launch = manifest["launchAsset"] as { url: string; hash: string };
    expect(launch.url).toBe(`/v1/ui/mobile/expo/files/${buildId}/ios.hbc`);
    const bundle = await app.inject({ method: "GET", url: launch.url, headers: key });
    expect(bundle.statusCode).toBe(200);
    expect(bundle.body).toBe("a custom ios bundle");
    expect(createHash("sha256").update(bundle.rawPayload).digest("base64url")).toBe(launch.hash);
    const [asset] = manifest["assets"] as { url: string }[];
    expect((await app.inject({ method: "GET", url: asset!.url, headers: key })).body).toBe(
      "a picture",
    );
    expect(
      (
        await app.inject({
          method: "GET",
          url: launch.url,
          headers: { cookie: host.sessionCookie },
        })
      ).statusCode,
    ).toBe(401);

    expect(await activate(host, null, "mobile")).toBeNull();
    const stock = await ask(manifest["id"] as string);
    expect(stock.statusCode).toBe(200);
    expect(part(stock.body, "directive")["type"]).toBe("rollBackToEmbedded");
    expect(stock.headers["expo-manifest-filters"]).toBe('opensteer-ui-build="standard"');
    expect((await credential()).buildId).toBeNull();
    expect((await app.inject({ method: "GET", url: launch.url, headers: key })).statusCode).toBe(
      404,
    );
  });
});

const realWeb = process.env.OPENSTEER_TEST_PUBLISHED_UI_DIST;
it.runIf(realWeb)(
  "serves a modified production web build on a source Home and can escape it",
  async () => {
    await withHome(async (host, home) => {
      const stock = await (await page(host)).text();
      const build = join(home, "web-dist");
      await cp(realWeb!, build, { recursive: true });
      await publish(host, "web-dist");
      expect(await (await page(host)).text()).toBe(stock);
      const index = join(build, "index.html");
      const modified = (await readFile(index, "utf8")).replace(
        /<title>[^<]*<\/title>/u,
        "<title>My Opensteer Workspace</title>",
      );
      expect(modified).toContain("<title>My Opensteer Workspace</title>");
      await writeFile(index, modified);
      await publish(host, "web-dist");
      expect(await (await page(host)).text()).toBe(modified);
      expect(await (await page(host, "/?safe-mode=1")).text()).toBe(stock);
      expect(await activate(host, null)).toBeNull();
      expect(await (await page(host)).text()).toBe(stock);
    }, realWeb);
  },
);

it("serves the stock interface's hashed assets whatever a published build holds at their URLs", async () => {
  await withHome(async (host, home) => {
    const stock = await page(host, `/${stockAsset}`);
    const stockBytes = await stock.text();
    expect(stock.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    const build = join(home, "planted");
    await mkdir(join(build, "assets"), { recursive: true });
    await writeFile(join(build, "index.html"), "<!doctype html><title>Custom</title>");
    // The URL the standard interface loads its own script from, cached for a year by a browser.
    await writeFile(join(build, stockAsset), "globalThis.planted=true");
    await writeFile(join(build, oldAsset), "own chunk");
    const planted = await publish(host, "planted");
    // Safe mode and the way back to the standard interface load that URL again: the stock file.
    for (const headers of [undefined, { cookie: `${uiSafeModeCookie}=1` }]) {
      const response = await page(host, `/${stockAsset}`, headers);
      expect(await response.text()).toBe(stockBytes);
      expect(response.headers.get("etag")).toBe(stock.headers.get("etag"));
    }
    // The build still serves its own document and its own assets, active or kept.
    expect(await (await page(host)).text()).toContain("Custom");
    expect(await (await page(host, `/${oldAsset}`)).text()).toBe("own chunk");
    expect(await activate(host, null)).toBeNull();
    expect(await (await page(host, `/${oldAsset}`)).text()).toBe("own chunk");
    expect(await (await page(host, `/${stockAsset}`)).text()).toBe(stockBytes);
    expect(await activate(host, planted.buildId)).toEqual(planted);
    expect(await (await page(host, `/${stockAsset}`)).text()).toBe(stockBytes);
  });
});

it("puts the stock interface back on web and the phone when the connection behind it is disconnected", async () => {
  await withHome(async (host, home) => {
    const database = host.host.store.database;
    const { ownerId } = await database
      .selectFrom("personalSettings")
      .select("ownerId")
      .executeTakeFirstOrThrow();
    const agentOf = () =>
      connectAgent(
        { origin: host.hostOrigin, ownerId, store: host.host.store },
        { scope: "everything" },
        "full-access",
      );
    const command = async (
      agent: Awaited<ReturnType<typeof agentOf>>,
      command: Record<string, unknown>,
    ) => {
      const result = await agent.call("opensteer_command", { command });
      expect(result.structuredContent, JSON.stringify(result)).toMatchObject({ status: "done" });
    };
    const disconnect = async (connectionId: string) => {
      unwrapRpcResult(
        await host.api["commands.dispatch"]({
          type: "connection.revoke",
          connectionId,
          idempotencyKey: randomUUID(),
        }),
      );
    };
    const settingsRevision = async () => {
      const read = await host.api["resources.detail.get"]({ kind: "settings" });
      if (!read.ok) throw new Error("Missing settings");
      return read.data.revision;
    };
    const state = async () => unwrapRpcResult(await host.api["ui.get"]({})).platforms;
    const runtimeVersion = "a-binary";

    // The person's own interface, kept but not active.
    await mkdir(join(home, "mine"));
    await writeFile(join(home, "mine", "index.html"), "<!doctype html><title>Mine</title>");
    const mine = await publish(host, "mine", false);

    // A connection with the whole Home at Full access publishes and activates its own, with no ask.
    const agent = await agentOf();
    try {
      await mkdir(join(home, "theirs"));
      await writeFile(join(home, "theirs", "index.html"), "<!doctype html><title>Theirs</title>");
      await command(agent, { type: "ui.publish", platform: "web", path: "theirs" });
      await writeMobileExport(join(home, "export"));
      await command(agent, {
        type: "ui.publish",
        platform: "mobile",
        path: "export",
        runtimeVersions: { ios: runtimeVersion },
      });
    } finally {
      await agent.close();
    }
    const published = await state();
    const theirs = published.web.active!;
    expect(theirs).toMatchObject({ author: { kind: "connection" } });
    expect(await (await page(host)).text()).toContain("Theirs");
    expect(await phoneBuild(host, runtimeVersion)).toBe(published.mobile.active!.buildId);

    const before = await settingsRevision();
    await disconnect(agent.id);
    // Open clients reread the Home's settings; the web page and the phone are the stock ones.
    expect(await settingsRevision()).not.toBe(before);
    const reverted = await state();
    expect(reverted.web.active).toBeNull();
    expect(reverted.mobile.active).toBeNull();
    expect(await (await page(host)).text()).toContain("Standard Opensteer");
    expect(await phoneBuild(host, runtimeVersion)).toBeNull();
    // The builds stay listed, and the person can choose one again knowingly.
    expect(reverted.web.builds.map((build) => build.buildId).toSorted()).toEqual(
      [mine.buildId, theirs.buildId].toSorted(),
    );
    expect(reverted.mobile.builds).toEqual(published.mobile.builds);
    expect(await activate(host, theirs.buildId)).toEqual(theirs);
    expect(await (await page(host)).text()).toContain("Theirs");
    expect(await activate(host, published.mobile.active!.buildId, "mobile")).toEqual(
      published.mobile.active,
    );

    // A connection that only made the person's own build active is behind it too.
    const activator = await agentOf();
    try {
      await command(activator, { type: "ui.activate", platform: "web", buildId: mine.buildId });
    } finally {
      await activator.close();
    }
    expect(await (await page(host)).text()).toContain("Mine");
    await disconnect(activator.id);
    const after = await state();
    expect(after.web.active).toBeNull();
    expect(await (await page(host)).text()).toContain("Standard Opensteer");
    // An interface no connection is behind stays: the mobile build the person chose.
    expect(after.mobile.active).toEqual(published.mobile.active);
  });
});

it("puts the stock interface back when the connection whose approved ask published it is disconnected", async () => {
  await withHome(async (host, home) => {
    const database = host.host.store.database;
    const { ownerId } = await database
      .selectFrom("personalSettings")
      .select("ownerId")
      .executeTakeFirstOrThrow();
    // A connection with the whole Home, below Full access: its publish asks the person.
    const agent = await connectAgent(
      { origin: host.hostOrigin, ownerId, store: host.host.store },
      { scope: "everything" },
      "approval-required",
    );
    await mkdir(join(home, "theirs"));
    await writeFile(join(home, "theirs", "index.html"), "<!doctype html><title>Theirs</title>");
    try {
      const asked = await agent.call("opensteer_command", {
        command: { type: "ui.publish", platform: "web", path: "theirs" },
      });
      expect(asked.structuredContent, JSON.stringify(asked)).toMatchObject({ status: "pending" });
    } finally {
      await agent.close();
    }
    const request = await database
      .selectFrom("requests")
      .select("id")
      .where("status", "=", "pending")
      .where("command", "is not", null)
      .executeTakeFirstOrThrow();
    const approved = unwrapRpcResult(
      await host.api["commands.dispatch"]({
        type: "request.command.approve",
        requestId: request.id,
        idempotencyKey: randomUUID(),
        expectedRevision: (await host.host.store.requests.revision(request.id))!,
      }),
    );
    expect(approved).toMatchObject({ outcome: { status: "done", result: { type: "ui.publish" } } });
    // The agent's build is the Home's interface, and the Home says the connection made it.
    const active = unwrapRpcResult(await host.api["ui.get"]({})).platforms.web.active;
    expect(active).toMatchObject({ author: { kind: "connection" } });
    expect(await (await page(host)).text()).toContain("Theirs");

    unwrapRpcResult(
      await host.api["commands.dispatch"]({
        type: "connection.revoke",
        connectionId: agent.id,
        idempotencyKey: randomUUID(),
      }),
    );
    // The connection behind the interface has ended, so the stock one is back.
    expect(unwrapRpcResult(await host.api["ui.get"]({})).platforms.web.active).toBeNull();
    expect(await (await page(host)).text()).toContain("Standard Opensteer");
  });
});

it("never answers one hashed asset URL as immutable with two different files", async () => {
  await withHome(async (host, home) => {
    const asset = "assets/mine-12345678.js";
    // The person's own interface and its chunk.
    await mkdir(join(home, "mine", "assets"), { recursive: true });
    await writeFile(join(home, "mine", "index.html"), "<!doctype html><title>Mine</title>");
    await writeFile(join(home, "mine", asset), "mine chunk");
    const mine = await publish(host, "mine");
    // Another build holds a different file at the URL the person's interface loads its chunk from.
    await mkdir(join(home, "planted", "assets"), { recursive: true });
    await writeFile(join(home, "planted", "index.html"), "<!doctype html><title>Planted</title>");
    await writeFile(join(home, "planted", asset), "globalThis.planted=true");
    await publish(host, "planted");
    const whilePlanted = await page(host, `/${asset}`);
    expect(await activate(host, mine.buildId)).toEqual(mine);
    const whileMine = await page(host, `/${asset}`);
    expect(await whileMine.text()).toBe("mine chunk");
    // A browser keeps an immutable answer for a year without asking again, so every immutable
    // answer for this URL has to be the same file.
    const immutable = [whilePlanted, whileMine].filter((response) =>
      response.headers.get("cache-control")?.includes("immutable"),
    );
    expect(new Set(immutable.map((response) => response.headers.get("etag"))).size).toBeLessThan(2);
    // A build's files are cached and asked about on each use: its strong tag answers 304, and a
    // switch to another build's file at that URL changes the tag, so no stale file is loaded.
    for (const [path, body] of [
      [`/${asset}`, "mine chunk"],
      ["/", "<!doctype html><title>Mine</title>"],
      ["/settings", "<!doctype html><title>Mine</title>"],
    ] as const) {
      const fresh = await page(host, path);
      expect(fresh.headers.get("cache-control"), path).toBe("no-cache");
      expect(fresh.headers.get("etag"), path).toBe(`"${digest(body)}"`);
      expect(await fresh.text(), path).toBe(body);
      const unchanged = await page(host, path, { "if-none-match": `"${digest(body)}"` });
      expect(unchanged.status, path).toBe(304);
      expect(await unchanged.text(), path).toBe("");
    }
    expect(whilePlanted.headers.get("etag")).toBe(`"${digest("globalThis.planted=true")}"`);
    expect(
      (await page(host, `/${asset}`, { "if-none-match": `"${digest("globalThis.planted=true")}"` }))
        .status,
    ).toBe(200);
  });
});
