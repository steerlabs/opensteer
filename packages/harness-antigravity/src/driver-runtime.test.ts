import { createHash } from "node:crypto";
import { chmod, mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AntigravityHarnessDriver, antigravityLaunchRuntime } from "./driver.js";
import { antigravityTarget, type AntigravityTarget } from "./release.js";
import { antigravityUpdateIntervalMs, type PreparedAntigravityRuntime } from "./runtime.js";

const temporaryDirectories: string[] = [];
const manifestHost = "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app";
const hostTarget = antigravityTarget();
const archiveFiles: Partial<Record<AntigravityTarget, string>> = {
  darwin_amd64: "darwin-x64/cli_mac_x64.tar.gz",
  darwin_arm64: "darwin-arm/cli_mac_arm64.tar.gz",
  linux_amd64: "linux-x64/cli_linux_x64.tar.gz",
  linux_amd64_musl: "linux-x64-musl/cli_linux_x64_musl.tar.gz",
  linux_arm64: "linux-arm/cli_linux_arm64.tar.gz",
  linux_arm64_musl: "linux-arm-musl/cli_linux_arm64_musl.tar.gz",
};

afterEach(async () => {
  vi.useRealTimers();
  for (const directory of temporaryDirectories.splice(0)) {
    await unlockTree(directory);
    await rm(directory, { force: true, recursive: true });
  }
});

async function unlockTree(directory: string): Promise<void> {
  await chmod(directory, 0o700).catch(() => undefined);
  for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
    if (entry.isDirectory()) await unlockTree(join(directory, entry.name));
  }
}

function tarGz(name: string, content: string): Buffer {
  const data = Buffer.from(content, "utf8");
  const header = Buffer.alloc(512, 0);
  header.write(name, 0, name.length, "utf8");
  header.write("0000755\0", 100, 8, "ascii");
  header.write("0000000\0", 108, 8, "ascii");
  header.write("0000000\0", 116, 8, "ascii");
  header.write(`${data.byteLength.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
  header.write("00000000000\0", 136, 12, "ascii");
  header.fill(0x20, 148, 156);
  header[156] = "0".charCodeAt(0);
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  let checksum = 0;
  for (let index = 0; index < 512; index += 1) checksum += header[index]!;
  header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
  const padding = Buffer.alloc((512 - (data.byteLength % 512)) % 512, 0);
  return gzipSync(Buffer.concat([header, data, padding, Buffer.alloc(1024, 0)]));
}

/** A stand-in for Google's CLI that answers only ACP `initialize`, recording how it ran. */
function fakeAntigravity(input: {
  readonly authMethods: readonly string[];
  readonly protocolVersion?: 1 | 2;
  readonly version: string;
}): string {
  const response = {
    agentCapabilities: { auth: { logout: {} }, sessionCapabilities: { resume: {} } },
    agentInfo: { name: "Antigravity ACP Server", version: input.version },
    authMethods: input.authMethods.map((id) => ({ id, name: id })),
  };
  // ACP 2 renames the fields; resume and logout are part of every agent.
  const v2Response = {
    authMethods: input.authMethods.map((methodId) => ({ methodId, name: methodId, type: "agent" })),
    capabilities: {},
    info: response.agentInfo,
  };
  return `#!/usr/bin/env node
const fs = require("node:fs");
if (process.env.OPENSTEER_TEST_CAPTURE) {
  fs.appendFileSync(process.env.OPENSTEER_TEST_CAPTURE, JSON.stringify({
    args: process.argv.slice(2),
    autoUpdate: process.env.AGY_CLI_DISABLE_AUTO_UPDATE,
    cwd: process.cwd(),
    geminiApiKey: process.env.GEMINI_API_KEY ?? null,
    geminiHome: process.env.GEMINI_HOME,
    home: process.env.HOME,
  }) + "\\n");
}
const v1 = ${JSON.stringify(response)};
const v2 = ${JSON.stringify(v2Response)};
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  if (request.method !== "initialize") return;
  const requested = request.params.protocolVersion;
  const negotiated = ${input.protocolVersion ?? "requested"};
  const result = requested === 2 ? { ...v2, protocolVersion: 2 } : { ...v1, protocolVersion: negotiated };
  process.stdout.write(JSON.stringify({ id: request.id, jsonrpc: "2.0", result }) + "\\n");
});
`;
}

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "opensteer-antigravity-driver-runtime-"));
  temporaryDirectories.push(root);
  const files = new Map<string, Buffer>();
  let manifest: unknown;
  const request = vi.fn(async (input: string | URL | Request) => {
    const url = String(input);
    if (url === `${manifestHost}/manifests/${hostTarget}.json`) {
      return new Response(JSON.stringify(manifest));
    }
    const body = files.get(url);
    return body ? new Response(new Uint8Array(body)) : new Response("missing", { status: 404 });
  });
  const publish = (version: string, script: string, build: string) => {
    const body = tarGz("antigravity", script);
    const url = `https://storage.googleapis.com/antigravity-public/antigravity-cli/${version}-${build}/${archiveFiles[hostTarget!]}`;
    files.set(url, body);
    manifest = { sha512: createHash("sha512").update(body).digest("hex"), url, version };
  };
  const capture = join(root, "capture.jsonl");
  const cache = join(root, "cache");
  const profile = join(root, "account-profile");
  const context = {
    config: {},
    environment: {
      GEMINI_API_KEY: "ambient-secret",
      OPENSTEER_TEST_CAPTURE: capture,
      PATH: [dirname(process.execPath), process.env.PATH ?? ""].join(delimiter),
    },
    providerState: {
      continuationKey: "account",
      kind: "isolated" as const,
      privateStateRoot: join(root, "account-state"),
      providerHomeDirectory: profile,
      store: { directory: profile, id: "account" },
    },
    signal: AbortSignal.timeout(20_000),
    sourceId: "google",
    workingDirectory: root,
  };
  const driver = new AntigravityHarnessDriver({
    fetch: request,
    nodeExecutable: process.execPath,
    runtimeCacheDirectory: cache,
  });
  const runs = async () =>
    (await readFile(capture, "utf8").catch(() => ""))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  return { cache, context, driver, profile, publish, request, runs };
}

describe.skipIf(process.platform === "win32" || !hostTarget)(
  "Antigravity managed runtime in the driver",
  () => {
    it("downloads, handshakes from a scratch profile, activates, and refreshes daily", async () => {
      const { cache, context, driver, profile, publish, request, runs } = await setup();
      publish(
        "1.5.31",
        fakeAntigravity({ authMethods: ["gemini-api-key", "oauth-personal"], version: "1.5.31" }),
        "1",
      );
      const day = Math.floor(Date.now() / antigravityUpdateIntervalMs);
      expect(driver.preparationKey()).toBe(`antigravity:${hostTarget}:${day}`);
      await expect(driver.tryPrepareFast()).resolves.toBe(false);

      await driver.prepare(context);

      await expect(driver.tryPrepareFast()).resolves.toBe(true);
      expect(driver.sources.map((source) => source.sourceId)).toEqual([
        "google",
        "google-gemini-api-key",
      ]);
      const restarted = new AntigravityHarnessDriver({
        fetch: request,
        nodeExecutable: process.execPath,
        runtimeCacheDirectory: cache,
      });
      await restarted.restoreSources();
      expect(restarted.sources).toEqual(driver.sources);
      expect(restarted.downloadedVersion).toBe("1.5.31");
      const [handshake, ...others] = await runs();
      expect(others).toEqual([]);
      expect(handshake).toMatchObject({
        args: ["acp", "--gemini-dir", expect.any(String), "--app-data-dir", "antigravity-acp"],
        autoUpdate: "true",
        geminiApiKey: null,
      });
      // The handshake ran from the install's scratch directory: never the person's
      // home, nor the account's profile.
      for (const key of ["cwd", "geminiHome", "home"] as const) {
        expect(String(handshake![key])).toContain(join(cache, "antigravity", hostTarget!));
        expect(String(handshake![key])).not.toContain(homedir() === "/" ? "\0" : `${homedir()}/.`);
      }
      await expect(stat(profile)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readdir(join(cache, "antigravity", hostTarget!, "releases"))).toHaveLength(1);

      // A source whose method this release does not offer is unavailable; others remain.
      const enterprise = {
        ...context,
        config: { gcpLocation: "us-central1", gcpProject: "project" },
        sourceId: "google-gemini-enterprise",
      };
      await expect(driver.inspect(enterprise)).resolves.toEqual({
        detail: "Antigravity 1.5.31 does not offer Gemini Enterprise sign-in on this computer",
        status: "unavailable",
      });
      await expect(driver.authenticate(enterprise, { methodId: "oauth-business" })).rejects.toThrow(
        "does not offer Gemini Enterprise sign-in",
      );

      // The next day the working release keeps serving while the update runs.
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(Date.now() + antigravityUpdateIntervalMs);
      expect(driver.preparationKey()).toBe(`antigravity:${hostTarget}:${day + 1}`);
      await expect(driver.tryPrepareFast()).resolves.toBe("refresh");
      publish(
        "1.5.32",
        fakeAntigravity({ authMethods: ["oauth-business", "oauth-personal"], version: "1.5.32" }),
        "2",
      );
      await driver.prepare(context);
      await expect(driver.tryPrepareFast()).resolves.toBe(true);
      expect(driver.downloadedVersion).toBe("1.5.32");
      expect(driver.sources.map((source) => source.sourceId)).toEqual([
        "google",
        "google-gemini-enterprise",
      ]);
      expect(await readdir(join(cache, "antigravity", hostTarget!, "releases"))).toHaveLength(2);
      await expect(
        driver.authenticate(
          { ...context, sourceId: "google-gemini-api-key" },
          { methodId: "gemini-api-key" },
        ),
      ).rejects.toThrow("Antigravity 1.5.32 does not offer Gemini API key sign-in");
      expect(request).toHaveBeenCalledTimes(4);
    });

    it("falls back to ACP protocol 2 when the release negotiates it", async () => {
      const { context, driver, publish, runs } = await setup();
      publish(
        "1.5.31",
        fakeAntigravity({ authMethods: ["oauth-personal"], protocolVersion: 2, version: "1.5.31" }),
        "1",
      );
      await driver.prepare(context);
      expect(await runs()).toHaveLength(2);
      const adapter = await driver.create({
        config: {},
        instanceId: "harnessInstance_test" as never,
        sourceId: "google",
      });
      try {
        expect(adapter.capabilities.steering).toBe(false);
      } finally {
        await adapter.close();
      }
    });

    it.each([
      [
        "another version",
        { authMethods: ["oauth-personal"], version: "1.5.30" },
        "did not identify",
      ],
      [
        "no supported sign-in",
        { authMethods: ["device-code"], version: "1.5.31" },
        "offers no sign-in",
      ],
    ])("publishes nothing when the release reports %s", async (_label, fake, message) => {
      const { cache, context, driver, publish, runs } = await setup();
      publish("1.5.31", fakeAntigravity(fake), "1");
      const failure = await driver.prepare(context).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(Error);
      expect(String((failure as Error).cause)).toContain(message);
      expect(await runs()).toHaveLength(1);
      expect(await readdir(join(cache, "antigravity", hostTarget!, "releases"))).toEqual([]);
      await expect(driver.tryPrepareFast()).resolves.toBe(false);
    });

    it("asks the registry to repair an install whose executable disappeared", async () => {
      const { cache, context, driver, publish } = await setup();
      publish(
        "1.5.31",
        fakeAntigravity({ authMethods: ["oauth-personal"], version: "1.5.31" }),
        "1",
      );
      await driver.prepare(context);
      const releases = join(cache, "antigravity", hostTarget!, "releases");
      const [release] = await readdir(releases);
      await chmod(join(releases, release!), 0o700);
      await rm(join(releases, release!, "antigravity"));

      await expect(driver.inspect(context)).resolves.toEqual({
        detail: "The Antigravity runtime needs repair",
        retryPreparation: true,
        status: "unavailable",
      });
      await expect(driver.tryPrepareFast()).resolves.toBe(false);
    });
  },
);

describe("Antigravity adapter release selection", () => {
  const release = (version: string, protocolVersion: 1 | 2): PreparedAntigravityRuntime => ({
    directory: `/cache/${version}`,
    executable: `/cache/${version}/antigravity`,
    protocolVersion,
    version,
  });

  it("starts new processes on the newest release that speaks the adapter's protocol", () => {
    const original = release("1.5.31", 1);
    expect(antigravityLaunchRuntime(original, release("1.5.32", 1)).version).toBe("1.5.32");
    expect(antigravityLaunchRuntime(original, release("1.5.32", 2))).toBe(original);
    expect(antigravityLaunchRuntime(original, undefined)).toBe(original);
  });
});
