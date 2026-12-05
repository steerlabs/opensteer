import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import Fastify, { type FastifyInstance } from "fastify";
import { createId, OpensteerError, type AuthSessionId, type UserId } from "@opensteer/core";
import { afterEach, describe, expect, it } from "vitest";
import { installHostHttpBoundary } from "../server/host-http-boundary.js";
import {
  answerExpoUpdatesRequest,
  issueMobileUiUpdatesKey,
  mobileUiUpdatesKeyHeader,
  prepareMobileUiBuild,
  readExpoUpdatesRequest,
  readMobileUiUpdatesKey,
  type ActiveMobileUiBuild,
  type ExpoUpdatesResponse,
  type MobileUiBuildFile,
  type MobileUiBuildSource,
} from "./expo-updates.js";
import { registerMobileUiUpdateRoutes } from "./expo-updates-routes.js";

const buildId = "uib_5b0d8a46-2f1e-4c3a-9d7b-0e6f4a2c1b39";
const updateId = "5b0d8a46-2f1e-4c3a-9d7b-0e6f4a2c1b39";
const embeddedId = "0f8e2b1c-6a4d-4e3f-8b2a-9c1d7e5f3a20";
const iosRuntime = "9b295ffb7c5cd36e5ff411359ddabe806dbbbd7b";
const androidRuntime = "fc554adac345c0c080ecee71c67c8d4fe822ef11";
const signingKey = Buffer.from("a stable key the Home derives from its credential key");

/** What `expo export --platform ios --platform android` writes, plus the app config. */
function exportFolder(): Map<string, Buffer> {
  const files = new Map<string, Buffer>([
    ["_expo/static/js/ios/index-1a2b.hbc", Buffer.from("ios bundle")],
    ["_expo/static/js/android/index-3c4d.hbc", Buffer.from("android bundle")],
    ["assets/2d743919d3b5a055bfd99f0ce0f1469f", Buffer.from("a font")],
    ["assets/778ffc9fe8773a878e9c30a6304784de", Buffer.from("a picture")],
    ["expoConfig.json", Buffer.from(JSON.stringify({ name: "Opensteer", scheme: "x", extra: {} }))],
  ]);
  files.set(
    "metadata.json",
    Buffer.from(
      JSON.stringify({
        version: 0,
        bundler: "metro",
        fileMetadata: {
          ios: {
            bundle: "_expo/static/js/ios/index-1a2b.hbc",
            assets: [
              { path: "assets/2d743919d3b5a055bfd99f0ce0f1469f", ext: "ttf" },
              { path: "assets/778ffc9fe8773a878e9c30a6304784de", ext: "png" },
            ],
          },
          android: {
            bundle: "_expo/static/js/android/index-3c4d.hbc",
            assets: [{ path: "assets/778ffc9fe8773a878e9c30a6304784de", ext: "png" }],
          },
        },
      }),
    ),
  );
  return files;
}

function storedBuild(
  folder = exportFolder(),
  runtimeVersions: ActiveMobileUiBuild["runtimeVersions"] = {
    ios: iosRuntime,
    android: androidRuntime,
  },
): {
  build: ActiveMobileUiBuild;
  source: MobileUiBuildSource;
  bytes: Map<string, Buffer>;
  seen: string[];
} {
  const bytes = new Map<string, Buffer>();
  const files = new Map<string, MobileUiBuildFile>(
    [...folder].map(([path, body]) => {
      const sha256 = createHash("sha256").update(body).digest("hex");
      bytes.set(sha256, body);
      return [path, { path, sha256, contentType: "application/octet-stream" }];
    }),
  );
  const build = { buildId, createdAt: "2026-12-01T10:00:00.000Z", runtimeVersions, files };
  const seen: string[] = [];
  return {
    build,
    bytes,
    seen,
    source: {
      active: async () => build,
      open: (file) => Readable.from([bytes.get(file.sha256) as Buffer]),
      sawRuntime: (platform, runtimeVersion) => seen.push(`${platform} ${runtimeVersion}`),
    },
  };
}

const read =
  (bytes: Map<string, Buffer>) =>
  async (file: MobileUiBuildFile): Promise<Buffer> =>
    bytes.get(file.sha256) as Buffer;

/** The headers expo-updates 58 sends for a manifest request (`FileDownloader.swift`). */
function clientHeaders(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    accept: "multipart/mixed,application/expo+json,application/json",
    "expo-platform": "ios",
    "expo-protocol-version": "1",
    "expo-api-version": "1",
    "expo-updates-environment": "BARE",
    "eas-client-id": "8a2d4c6e-1f3b-4a5d-9e7c-2b4d6f8a0c1e",
    "expo-json-error": "true",
    "expo-runtime-version": iosRuntime,
    "expo-embedded-update-id": embeddedId,
    "expo-current-update-id": embeddedId,
    ...overrides,
  };
}

interface Part {
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

/** A strict multipart/mixed reader: the protocol's framing, nothing more lenient. */
function parts(response: ExpoUpdatesResponse | { headers: Record<string, unknown>; body: Buffer }) {
  const type = String(response.headers["content-type"]);
  const boundary = /^multipart\/mixed; boundary=(.+)$/u.exec(type)?.[1];
  if (!boundary) throw new Error(`not multipart/mixed: ${type}`);
  const text = response.body.toString("utf8");
  expect(text.endsWith(`--${boundary}--\r\n`)).toBe(true);
  const sections = text.split(`--${boundary}`);
  expect(sections[0]).toBe("");
  return sections.slice(1, -1).map((section): Part => {
    expect(section.startsWith("\r\n")).toBe(true);
    const [head, ...rest] = section.slice(2).split("\r\n\r\n");
    const body = rest.join("\r\n\r\n");
    expect(body.endsWith("\r\n")).toBe(true);
    const headers = Object.fromEntries(
      (head ?? "").split("\r\n").map((line) => {
        const at = line.indexOf(":");
        return [line.slice(0, at).toLowerCase(), line.slice(at + 1).trim()];
      }),
    );
    return { headers, body: JSON.parse(body.slice(0, -2)) as unknown };
  });
}

function onlyPart(response: Parameters<typeof parts>[0], name: "manifest" | "directive") {
  const all = parts(response);
  expect(all).toHaveLength(1);
  expect(all[0]?.headers["content-disposition"]).toBe(`form-data; name="${name}"`);
  expect(all[0]?.headers["content-type"]).toBe("application/json; charset=utf-8");
  return all[0]?.body as Record<string, unknown>;
}

function expectProtocolHeaders(headers: Record<string, unknown>) {
  expect(headers["expo-protocol-version"]).toBe("1");
  expect(headers["expo-sfv-version"]).toBe("0");
  expect(headers["cache-control"]).toBe("private, max-age=0");
}

describe("the Expo Updates answer for the active mobile build", () => {
  it("reads the request expo-updates sends", () => {
    expect(readExpoUpdatesRequest(clientHeaders())).toEqual({
      platform: "ios",
      runtimeVersion: iosRuntime,
      currentUpdateId: embeddedId,
      embeddedUpdateId: embeddedId,
    });
    expect(readExpoUpdatesRequest(clientHeaders({ "expo-protocol-version": "0" }))).toMatchObject({
      status: 406,
    });
    expect(readExpoUpdatesRequest(clientHeaders({ accept: "application/json" }))).toMatchObject({
      status: 406,
    });
    expect(readExpoUpdatesRequest(clientHeaders({ "expo-platform": "web" }))).toMatchObject({
      status: 400,
    });
    expect(readExpoUpdatesRequest(clientHeaders({ "expo-runtime-version": "" }))).toMatchObject({
      status: 400,
    });
  });

  it("serves the manifest of a build made for this platform and runtime version", async () => {
    const { build, bytes } = storedBuild();
    const prepared = await prepareMobileUiBuild(build, read(bytes));
    const request = readExpoUpdatesRequest(clientHeaders());
    if ("status" in request) throw new Error("refused");
    const response = answerExpoUpdatesRequest(request, prepared);
    expect(response.status).toBe(200);
    expectProtocolHeaders(response.headers);
    expect(response.headers["expo-manifest-filters"]).toBe(`opensteer-ui-build="${updateId}"`);
    const manifest = onlyPart(response, "manifest");
    const sha = (path: string) =>
      createHash("sha256")
        .update(exportFolder().get(path) as Buffer)
        .digest();
    const files = `/v1/ui/mobile/expo/files/${buildId}`;
    expect(manifest).toEqual({
      id: updateId,
      createdAt: "2026-12-01T10:00:00.000Z",
      runtimeVersion: iosRuntime,
      launchAsset: {
        hash: sha("_expo/static/js/ios/index-1a2b.hbc").toString("base64url"),
        key: sha("_expo/static/js/ios/index-1a2b.hbc").toString("hex"),
        contentType: "application/javascript",
        url: `${files}/_expo/static/js/ios/index-1a2b.hbc`,
      },
      assets: [
        {
          hash: sha("assets/2d743919d3b5a055bfd99f0ce0f1469f").toString("base64url"),
          key: "2d743919d3b5a055bfd99f0ce0f1469f",
          contentType: "font/ttf",
          fileExtension: ".ttf",
          url: `${files}/assets/2d743919d3b5a055bfd99f0ce0f1469f`,
        },
        {
          hash: sha("assets/778ffc9fe8773a878e9c30a6304784de").toString("base64url"),
          key: "778ffc9fe8773a878e9c30a6304784de",
          contentType: "image/png",
          fileExtension: ".png",
          url: `${files}/assets/778ffc9fe8773a878e9c30a6304784de`,
        },
      ],
      metadata: { "opensteer-ui-build": updateId },
      extra: { expoClient: { name: "Opensteer", scheme: "x", extra: {} } },
    });
    // Base64URL (RFC 4648 §5) of 32 bytes: 43 characters, no padding.
    expect(String((manifest["launchAsset"] as Record<string, string>)["hash"])).toMatch(
      /^[A-Za-z0-9_-]{43}$/u,
    );
  });

  it("serves Android its own bundle and runtime version", async () => {
    const { build, bytes } = storedBuild();
    const request = readExpoUpdatesRequest(
      clientHeaders({ "expo-platform": "android", "expo-runtime-version": androidRuntime }),
    );
    if ("status" in request) throw new Error("refused");
    const manifest = onlyPart(
      answerExpoUpdatesRequest(request, await prepareMobileUiBuild(build, read(bytes))),
      "manifest",
    );
    expect(manifest["runtimeVersion"]).toBe(androidRuntime);
    expect((manifest["launchAsset"] as Record<string, string>)["url"]).toBe(
      `/v1/ui/mobile/expo/files/${buildId}/_expo/static/js/android/index-3c4d.hbc`,
    );
    expect(manifest["assets"]).toHaveLength(1);
  });

  it("tells a phone already running the build that nothing is new", async () => {
    const { build, bytes } = storedBuild();
    const request = readExpoUpdatesRequest(clientHeaders({ "expo-current-update-id": updateId }));
    if ("status" in request) throw new Error("refused");
    const response = answerExpoUpdatesRequest(
      request,
      await prepareMobileUiBuild(build, read(bytes)),
    );
    expectProtocolHeaders(response.headers);
    expect(response.headers["expo-manifest-filters"]).toBe(`opensteer-ui-build="${updateId}"`);
    expect(onlyPart(response, "directive")).toEqual({ type: "noUpdateAvailable" });
  });

  it("rolls a phone running a build back to the embedded stock UI when stock is active", () => {
    const request = readExpoUpdatesRequest(clientHeaders({ "expo-current-update-id": updateId }));
    if ("status" in request) throw new Error("refused");
    const response = answerExpoUpdatesRequest(
      request,
      null,
      () => new Date("2026-12-05T08:00:00.000Z"),
    );
    expectProtocolHeaders(response.headers);
    // No build passes this filter: the phone launches none of the builds it holds again.
    expect(response.headers["expo-manifest-filters"]).toBe('opensteer-ui-build="standard"');
    expect(onlyPart(response, "directive")).toEqual({
      type: "rollBackToEmbedded",
      parameters: { commitTime: "2026-12-05T08:00:00.000Z" },
    });
  });

  it("has nothing for a phone already on the embedded UI when stock is active", () => {
    const request = readExpoUpdatesRequest(clientHeaders());
    if ("status" in request) throw new Error("refused");
    const response = answerExpoUpdatesRequest(request, null);
    expect(onlyPart(response, "directive")).toEqual({ type: "noUpdateAvailable" });
    expect(response.headers["expo-manifest-filters"]).toBe('opensteer-ui-build="standard"');
  });

  it("serves stock to a binary the active build was not made for", async () => {
    const { build, bytes } = storedBuild(exportFolder(), { ios: iosRuntime });
    const prepared = await prepareMobileUiBuild(build, read(bytes));
    for (const headers of [
      clientHeaders({
        "expo-runtime-version": "another-binary",
        "expo-current-update-id": updateId,
      }),
      clientHeaders({ "expo-platform": "android", "expo-current-update-id": updateId }),
    ]) {
      const request = readExpoUpdatesRequest(headers);
      if ("status" in request) throw new Error("refused");
      const response = answerExpoUpdatesRequest(request, prepared);
      expect(onlyPart(response, "directive")["type"]).toBe("rollBackToEmbedded");
      expect(response.headers["expo-manifest-filters"]).toBe('opensteer-ui-build="standard"');
    }
  });

  it("serves no platform from an export it cannot read whole", async () => {
    const withoutConfig = exportFolder();
    withoutConfig.delete("expoConfig.json");
    const missingAsset = exportFolder();
    missingAsset.delete("assets/2d743919d3b5a055bfd99f0ce0f1469f");
    const badMetadata = exportFolder();
    badMetadata.set("metadata.json", Buffer.from("{"));
    for (const folder of [withoutConfig, badMetadata]) {
      const { build, bytes } = storedBuild(folder);
      expect((await prepareMobileUiBuild(build, read(bytes))).manifests).toEqual({});
    }
    const { build, bytes } = storedBuild(missingAsset);
    // Android never named the missing file, so only iOS loses its manifest.
    expect(Object.keys((await prepareMobileUiBuild(build, read(bytes))).manifests)).toEqual([
      "android",
    ]);
  });
});

describe("the mobile UI update key", () => {
  const session = {
    id: createId("authSession") as AuthSessionId,
    userId: createId("user") as UserId,
  };

  it("names its session and is the same every time it is issued", () => {
    const key = issueMobileUiUpdatesKey(signingKey, session);
    expect(issueMobileUiUpdatesKey(signingKey, session)).toBe(key);
    expect(readMobileUiUpdatesKey(signingKey, key)).toEqual({
      sessionId: session.id,
      userId: session.userId,
    });
  });

  it("is refused when anything about it is changed", () => {
    const key = issueMobileUiUpdatesKey(signingKey, session);
    const [payload, mac] = key.split(".") as [string, string];
    const other = Buffer.from(JSON.stringify({ s: session.id, u: createId("user") })).toString(
      "base64url",
    );
    expect(readMobileUiUpdatesKey(Buffer.from("another key"), key)).toBeNull();
    expect(readMobileUiUpdatesKey(signingKey, `${other}.${mac}`)).toBeNull();
    expect(readMobileUiUpdatesKey(signingKey, `${payload}.${mac}.x`)).toBeNull();
    expect(readMobileUiUpdatesKey(signingKey, payload)).toBeNull();
    expect(readMobileUiUpdatesKey(signingKey, undefined)).toBeNull();
  });
});

describe("the mobile UI update routes", () => {
  const apps: FastifyInstance[] = [];
  afterEach(async () => {
    await Promise.all(apps.splice(0).map((app) => app.close()));
  });

  const owner = createId("user") as UserId;
  const sessionId = createId("authSession") as AuthSessionId;

  async function serve(options: { source: MobileUiBuildSource; live?: () => boolean }) {
    const app = Fastify();
    installHostHttpBoundary(app);
    registerMobileUiUpdateRoutes(app, {
      authenticator: {
        authenticateSession: async (headers) => {
          if (headers.authorization !== "PersonalRemote owner-session")
            throw new OpensteerError({ code: "unauthorized", message: "Sign in" });
          return { id: sessionId, user: { id: owner } } as never;
        },
      },
      sessions: {
        isSessionCurrent: async (id, userId) =>
          id === sessionId && userId === owner && (options.live?.() ?? true),
      },
      requireOwner: async (userId) => {
        if (userId !== owner)
          throw new OpensteerError({
            code: "forbidden",
            message: "The personal owner is required.",
          });
      },
      signingKey,
      builds: options.source,
    });
    apps.push(app);
    await app.ready();
    return app;
  }

  /** The phone's credential request: its session, and its platform and runtime version. */
  async function credential(
    app: FastifyInstance,
    phone: Record<string, string> = { "expo-platform": "ios", "expo-runtime-version": iosRuntime },
  ): Promise<{ requestHeaders: Record<string, string>; buildId: string | null }> {
    const response = await app.inject({
      method: "GET",
      url: "/v1/ui/mobile/expo/credential",
      headers: { authorization: "PersonalRemote owner-session", ...phone },
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    const body = response.json<{
      requestHeaders: Record<string, string>;
      buildId: string | null;
    }>();
    expect(Object.keys(body.requestHeaders)).toEqual([mobileUiUpdatesKeyHeader]);
    return body;
  }
  const updateHeaders = async (app: FastifyInstance) => (await credential(app)).requestHeaders;

  it("issues update headers only to the owner session, and the same ones each time", async () => {
    const app = await serve({ source: storedBuild().source });
    expect(
      (await app.inject({ method: "GET", url: "/v1/ui/mobile/expo/credential" })).statusCode,
    ).toBe(401);
    // A phone that does not say which binary it runs is not answered.
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/v1/ui/mobile/expo/credential",
          headers: { authorization: "PersonalRemote owner-session" },
        })
      ).statusCode,
    ).toBe(400);
    expect(await updateHeaders(app)).toEqual(await updateHeaders(app));
  });

  it("tells the phone which build it should run, and learns the runtime it runs", async () => {
    const { source, seen } = storedBuild(exportFolder(), { ios: iosRuntime });
    const app = await serve({ source });
    expect((await credential(app)).buildId).toBe(buildId);
    expect(
      (await credential(app, { "expo-platform": "ios", "expo-runtime-version": "another" }))
        .buildId,
    ).toBeNull();
    expect(
      (
        await credential(app, {
          "expo-platform": "android",
          "expo-runtime-version": androidRuntime,
        })
      ).buildId,
    ).toBeNull();
    expect(seen).toEqual([`ios ${iosRuntime}`, "ios another", `android ${androidRuntime}`]);

    const stock = await serve({
      source: { active: async () => null, open: () => Readable.from([]), sawRuntime: () => {} },
    });
    expect((await credential(stock)).buildId).toBeNull();
  });

  it("answers expo-updates with the key and serves the active build's files", async () => {
    const { source, bytes } = storedBuild();
    const app = await serve({ source });
    const key = await updateHeaders(app);
    const response = await app.inject({
      method: "GET",
      url: "/v1/ui/mobile/expo",
      headers: { ...clientHeaders(), ...key },
    });
    expect(response.statusCode).toBe(200);
    expectProtocolHeaders(response.headers);
    const manifest = onlyPart({ headers: response.headers, body: response.rawPayload }, "manifest");
    const launch = manifest["launchAsset"] as Record<string, string>;
    const file = await app.inject({ method: "GET", url: launch["url"] as string, headers: key });
    expect(file.statusCode).toBe(200);
    expect(file.headers["content-type"]).toBe("application/octet-stream");
    expect(file.rawPayload.equals(Buffer.from("ios bundle"))).toBe(true);
    expect(createHash("sha256").update(file.rawPayload).digest("base64url")).toBe(launch["hash"]);
    expect(bytes.size).toBeGreaterThan(0);

    expect(
      (
        await app.inject({
          method: "GET",
          url: `/v1/ui/mobile/expo/files/uib_00000000-0000-4000-8000-000000000000/metadata.json`,
          headers: key,
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/v1/ui/mobile/expo/files/${buildId}/not-in-the-build`,
          headers: key,
        })
      ).statusCode,
    ).toBe(404);
  });

  it("tells a phone whose key names no live owner session the standard interface, and serves it nothing", async () => {
    let live = true;
    const { source, seen } = storedBuild();
    const app = await serve({ source, live: () => live });
    const key = await updateHeaders(app);
    seen.length = 0;
    const forged = { [mobileUiUpdatesKeyHeader]: `${key[mobileUiUpdatesKeyHeader]}x` };
    const running = clientHeaders({ "expo-current-update-id": updateId });
    const standard = async (headers: Record<string, string>) => {
      const response = await app.inject({ method: "GET", url: "/v1/ui/mobile/expo", headers });
      expect(response.statusCode).toBe(200);
      // Exactly what a Home with no build answers: nothing about this Home's builds.
      expect(response.headers["expo-manifest-filters"]).toBe('opensteer-ui-build="standard"');
      expect(
        onlyPart({ headers: response.headers, body: response.rawPayload }, "directive")["type"],
      ).toBe("rollBackToEmbedded");
    };
    await standard(running);
    await standard({ ...running, ...forged });
    live = false;
    await standard({ ...running, ...key });
    // Signed out, removed or disconnected: its runtime is no longer the owner's phone's.
    expect(seen).toEqual([]);
    const file = await app.inject({
      method: "GET",
      url: `/v1/ui/mobile/expo/files/${buildId}/metadata.json`,
      headers: key,
    });
    expect(file.statusCode).toBe(401);
  });

  it("learns the runtime of every owner's phone that checks in", async () => {
    const { source, seen } = storedBuild();
    const app = await serve({ source });
    const key = await updateHeaders(app);
    seen.length = 0;
    await app.inject({
      method: "GET",
      url: "/v1/ui/mobile/expo",
      headers: { ...clientHeaders({ "expo-platform": "android" }), ...key },
    });
    expect(seen).toEqual([`android ${iosRuntime}`]);
  });

  it("tells every phone to run the stock UI when no build is active", async () => {
    const app = await serve({
      source: { active: async () => null, open: () => Readable.from([]), sawRuntime: () => {} },
    });
    const response = await app.inject({
      method: "GET",
      url: "/v1/ui/mobile/expo",
      headers: {
        ...clientHeaders({ "expo-current-update-id": updateId }),
        ...(await updateHeaders(app)),
      },
    });
    expect(response.statusCode).toBe(200);
    expect(
      onlyPart({ headers: response.headers, body: response.rawPayload }, "directive")["type"],
    ).toBe("rollBackToEmbedded");
  });
});
