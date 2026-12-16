import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  truncate,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { gzipSync } from "node:zlib";
import * as fileDigest from "@opensteer/shared/fileDigest";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AntigravityTarget } from "./release.js";
import {
  antigravityUpdateIntervalMs,
  prepareAntigravityRuntime,
  readActiveAntigravityRuntime,
  type AntigravityRuntimeCandidate,
} from "./runtime.js";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    createReadStream: vi.fn(actual.createReadStream),
    createWriteStream: vi.fn(actual.createWriteStream),
  };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, rm: vi.fn(actual.rm) };
});

const temporaryDirectories: string[] = [];
const manifestHost = "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app";
const posix = process.platform !== "win32";

function createTarGz(
  entries: readonly {
    readonly content: Buffer | string;
    readonly name: string;
    readonly typeFlag?: string;
  }[],
): Buffer {
  const chunks: Buffer[] = [];
  for (const entry of entries) {
    const data =
      typeof entry.content === "string" ? Buffer.from(entry.content, "utf8") : entry.content;
    chunks.push(tarHeader(entry.name, data.byteLength, entry.typeFlag ?? "0"));
    if (data.byteLength > 0) {
      chunks.push(data);
      const remainder = data.byteLength % 512;
      if (remainder > 0) chunks.push(Buffer.alloc(512 - remainder, 0));
    }
  }
  chunks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(chunks));
}

function tarHeader(name: string, size: number, typeFlag: string): Buffer {
  const header = Buffer.alloc(512, 0);
  header.write(name, 0, Math.min(100, Buffer.byteLength(name)), "utf8");
  header.write("0000755\0", 100, 8, "ascii");
  header.write("0000000\0", 108, 8, "ascii");
  header.write("0000000\0", 116, 8, "ascii");
  header.write(`${size.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
  header.write("00000000000\0", 136, 12, "ascii");
  header.fill(0x20, 148, 156);
  header[156] = typeFlag.charCodeAt(0);
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  let checksum = 0;
  for (let index = 0; index < 512; index += 1) checksum += header[index]!;
  header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
  return header;
}

const releaseFiles: Partial<Record<AntigravityTarget, string>> = {
  darwin_arm64: "darwin-arm/cli_mac_arm64.tar.gz",
  linux_amd64_musl: "linux-x64-musl/cli_linux_x64_musl.tar.gz",
  windows_amd64: "windows-x64/cli_windows_x64.exe",
  windows_arm64: "windows-arm/cli_windows_arm64.exe",
};

/** Google's channel for one target: a manifest and the files it names. */
function googleChannel(target: AntigravityTarget = "darwin_arm64") {
  const files = new Map<string, Buffer>();
  const state: {
    manifest: unknown;
    manifestStatus: number;
    offline: boolean;
    tamper: boolean;
  } = { manifest: undefined, manifestStatus: 200, offline: false, tamper: false };
  const request = vi.fn(async (input: string | URL | Request) => {
    const url = String(input);
    if (state.offline) throw new TypeError("fetch failed");
    if (url === `${manifestHost}/manifests/${target}.json`) {
      return new Response(JSON.stringify(state.manifest), { status: state.manifestStatus });
    }
    const body = files.get(url);
    if (!body) return new Response("missing", { status: 404 });
    const served = state.tamper ? Buffer.concat([body, Buffer.from("x")]) : body;
    return new Response(new Uint8Array(served));
  });
  return {
    publish(version: string, body: Buffer, build = "1234") {
      const url = `https://storage.googleapis.com/antigravity-public/antigravity-cli/${version}-${build}/${releaseFiles[target]}`;
      files.set(url, body);
      state.manifest = {
        sha512: createHash("sha512").update(body).digest("hex"),
        url,
        version,
      };
      return url;
    },
    downloads: () => request.mock.calls.filter(([url]) => !String(url).startsWith(manifestHost)),
    manifestReads: () => request.mock.calls.filter(([url]) => String(url).startsWith(manifestHost)),
    request,
    state,
  };
}

function executableArchive(text: string): Buffer {
  return createTarGz([{ content: text, name: "antigravity" }]);
}

async function cache(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "opensteer-antigravity-runtime-"));
  temporaryDirectories.push(directory);
  return directory;
}

function clock(start = Date.UTC(2026, 11, 15)) {
  const value = { now: start };
  return { advance: (ms: number) => (value.now += ms), now: () => value.now };
}

function validator(authMethods = ["gemini-api-key", "oauth-personal"]) {
  return vi.fn(async (candidate: AntigravityRuntimeCandidate, _signal: AbortSignal) => {
    expect((await readdir(candidate.scratchDirectory)).length).toBe(0);
    return { authMethods, protocolVersion: 1 as const };
  });
}

function releasesOf(cacheDirectory: string, target: AntigravityTarget = "darwin_arm64") {
  return join(cacheDirectory, "antigravity", target, "releases");
}

async function pointerOf(cacheDirectory: string, target: AntigravityTarget = "darwin_arm64") {
  return JSON.parse(
    await readFile(join(cacheDirectory, "antigravity", target, "current.json"), "utf8"),
  ) as {
    checkedAt: number;
    directory: string;
    retired: { at: number; directory: string }[];
  };
}

function extractedOutputs() {
  return vi
    .mocked(createWriteStream)
    .mock.results.flatMap((result) => (result.type === "return" ? [result.value] : []));
}

async function unlockTree(directory: string): Promise<void> {
  await chmod(directory, 0o700).catch(() => undefined);
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const child = join(directory, entry.name);
    if (entry.isDirectory()) await unlockTree(child);
    else await chmod(child, 0o600).catch(() => undefined);
  }
}

afterEach(async () => {
  await withTimeout(
    Promise.all(
      extractedOutputs().map(
        (output) =>
          new Promise<void>((resolve) => {
            if (output.closed) return resolve();
            output.once("close", resolve);
            output.destroy();
          }),
      ),
    ),
    1_000,
    { timeoutError: () => new Error("Extracted test outputs did not close") },
  );
  vi.mocked(createWriteStream).mockClear();
  vi.mocked(createReadStream).mockReset();
  await Promise.all(
    temporaryDirectories.splice(0).map(async (directory) => {
      await unlockTree(directory);
      await rm(directory, { force: true, recursive: true });
    }),
  );
});

describe("Antigravity managed runtime", () => {
  it("installs the release Google's channel names, verified, read-only and activated", async () => {
    const cacheDirectory = await cache();
    const channel = googleChannel();
    channel.publish("1.5.31", executableArchive("release-1.5.31"));
    const time = clock();
    const validate = validator();
    const options = {
      cacheDirectory,
      fetch: channel.request,
      now: time.now,
      signal: new AbortController().signal,
      target: "darwin_arm64" as const,
      validate,
    };

    await expect(readActiveAntigravityRuntime(options)).resolves.toBeUndefined();
    const runtime = await prepareAntigravityRuntime(options);

    expect(runtime).toEqual({
      authMethods: ["gemini-api-key", "oauth-personal"],
      directory: expect.stringMatching(/[/\\]releases[/\\]1\.5\.31-[a-f0-9]{8}$/u),
      executable: join(runtime.directory, "antigravity"),
      protocolVersion: 1,
      version: "1.5.31",
    });
    expect(validate).toHaveBeenCalledTimes(1);
    const [candidate] = validate.mock.calls[0]!;
    expect(candidate.version).toBe("1.5.31");
    expect(basename(candidate.executable)).toBe("antigravity");
    expect(await readFile(runtime.executable, "utf8")).toBe("release-1.5.31");
    expect((await readdir(runtime.directory)).sort()).toEqual([
      ".opensteer-antigravity-release.json",
      "antigravity",
    ]);
    if (posix) {
      expect((await stat(runtime.executable)).mode & 0o777).toBe(0o555);
      expect((await stat(runtime.directory)).mode & 0o777).toBe(0o500);
    }
    expect(await readdir(releasesOf(cacheDirectory))).toEqual([basename(runtime.directory)]);
    expect(await pointerOf(cacheDirectory)).toEqual({
      checkedAt: time.now(),
      directory: basename(runtime.directory),
      retired: [],
    });
    await expect(readActiveAntigravityRuntime(options)).resolves.toEqual({
      runtime,
      stale: false,
    });

    // Within the day nothing is read from Google again.
    await expect(prepareAntigravityRuntime(options)).resolves.toEqual(runtime);
    expect(channel.request).toHaveBeenCalledTimes(2);
  });

  it("rechecks the channel daily and keeps the same release after rereading its bytes", async () => {
    const cacheDirectory = await cache();
    const channel = googleChannel();
    channel.publish("1.5.31", executableArchive("release-1.5.31"));
    const time = clock();
    const validate = validator();
    const options = {
      cacheDirectory,
      fetch: channel.request,
      now: time.now,
      signal: new AbortController().signal,
      target: "darwin_arm64" as const,
      validate,
    };
    const first = await prepareAntigravityRuntime(options);

    time.advance(antigravityUpdateIntervalMs);
    await expect(readActiveAntigravityRuntime(options)).resolves.toMatchObject({ stale: true });
    await expect(prepareAntigravityRuntime(options)).resolves.toEqual(first);

    expect(channel.manifestReads()).toHaveLength(2);
    expect(channel.downloads()).toHaveLength(1);
    expect(validate).toHaveBeenCalledTimes(1);
    expect((await pointerOf(cacheDirectory)).checkedAt).toBe(time.now());
  });

  it("activates a newer release without removing the one running sessions use", async () => {
    const cacheDirectory = await cache();
    const channel = googleChannel();
    channel.publish("1.5.31", executableArchive("release-1.5.31"));
    const time = clock();
    const options = {
      cacheDirectory,
      fetch: channel.request,
      now: time.now,
      signal: new AbortController().signal,
      target: "darwin_arm64" as const,
      validate: validator(),
    };
    const first = await prepareAntigravityRuntime(options);

    channel.publish("1.5.32", executableArchive("release-1.5.32"), "5678");
    time.advance(antigravityUpdateIntervalMs + 1);
    const second = await prepareAntigravityRuntime(options);

    expect(second.version).toBe("1.5.32");
    expect(await readFile(second.executable, "utf8")).toBe("release-1.5.32");
    // The replaced release stays, read-only, for anything still running it.
    expect(await readFile(first.executable, "utf8")).toBe("release-1.5.31");
    expect(await pointerOf(cacheDirectory)).toEqual({
      checkedAt: time.now(),
      directory: basename(second.directory),
      retired: [{ at: time.now(), directory: basename(first.directory) }],
    });
    await expect(readActiveAntigravityRuntime(options)).resolves.toEqual({
      runtime: second,
      stale: false,
    });

    // A week later this process still protects the release it handed out.
    channel.publish("1.5.33", executableArchive("release-1.5.33"), "9999");
    time.advance(8 * antigravityUpdateIntervalMs);
    const third = await prepareAntigravityRuntime(options);
    expect(third.version).toBe("1.5.33");
    expect(await readFile(first.executable, "utf8")).toBe("release-1.5.31");
  });

  it.each([
    ["offline", (channel: ReturnType<typeof googleChannel>) => (channel.state.offline = true)],
    [
      "a failing manifest",
      (channel: ReturnType<typeof googleChannel>) => (channel.state.manifestStatus = 503),
    ],
    [
      "an invalid manifest",
      (channel: ReturnType<typeof googleChannel>) => (channel.state.manifest = { version: "x" }),
    ],
    [
      "a download that fails SHA-512",
      (channel: ReturnType<typeof googleChannel>) => (channel.state.tamper = true),
    ],
  ])("keeps the working release when a refresh is %s", async (_label, breakChannel) => {
    const cacheDirectory = await cache();
    const channel = googleChannel();
    channel.publish("1.5.31", executableArchive("release-1.5.31"));
    const time = clock();
    const options = {
      cacheDirectory,
      fetch: channel.request,
      now: time.now,
      signal: new AbortController().signal,
      target: "darwin_arm64" as const,
      validate: validator(),
    };
    const working = await prepareAntigravityRuntime(options);
    const before = await pointerOf(cacheDirectory);

    channel.publish("1.5.32", executableArchive("release-1.5.32"), "5678");
    breakChannel(channel);
    time.advance(antigravityUpdateIntervalMs);

    await expect(prepareAntigravityRuntime(options)).resolves.toEqual(working);
    // Still stale, so the next day's preparation asks again.
    expect(await pointerOf(cacheDirectory)).toEqual(before);
    expect(await readdir(releasesOf(cacheDirectory))).toEqual([basename(working.directory)]);
  });

  it("keeps the working release when a new one fails its handshake", async () => {
    const cacheDirectory = await cache();
    const channel = googleChannel();
    channel.publish("1.5.31", executableArchive("release-1.5.31"));
    const time = clock();
    const validate = validator();
    const options = {
      cacheDirectory,
      fetch: channel.request,
      now: time.now,
      signal: new AbortController().signal,
      target: "darwin_arm64" as const,
      validate,
    };
    const working = await prepareAntigravityRuntime(options);
    channel.publish("1.5.32", executableArchive("release-1.5.32"), "5678");
    time.advance(antigravityUpdateIntervalMs);
    validate.mockRejectedValueOnce(new Error("lacks session resume"));

    await expect(prepareAntigravityRuntime(options)).resolves.toEqual(working);
    expect(await readdir(releasesOf(cacheDirectory))).toEqual([basename(working.directory)]);
  });

  it("fails without publishing when there is no working release to keep", async () => {
    const cacheDirectory = await cache();
    const channel = googleChannel();
    channel.publish("1.5.31", executableArchive("release-1.5.31"));
    channel.state.tamper = true;
    await expect(
      prepareAntigravityRuntime({
        cacheDirectory,
        fetch: channel.request,
        signal: new AbortController().signal,
        target: "darwin_arm64",
        validate: validator(),
      }),
    ).rejects.toThrow("SHA-512");
    expect(await readdir(releasesOf(cacheDirectory))).toEqual([]);
    await expect(
      readFile(join(cacheDirectory, "antigravity", "darwin_arm64", "current.json")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects an aborted preparation even when a working release exists", async () => {
    const cacheDirectory = await cache();
    const channel = googleChannel();
    channel.publish("1.5.31", executableArchive("release-1.5.31"));
    const time = clock();
    const controller = new AbortController();
    const options = {
      cacheDirectory,
      fetch: channel.request,
      now: time.now,
      signal: controller.signal,
      target: "darwin_arm64" as const,
      validate: validator(),
    };
    await prepareAntigravityRuntime(options);
    time.advance(antigravityUpdateIntervalMs);
    channel.request.mockImplementationOnce(async () => {
      controller.abort(new Error("Registry closing"));
      throw new Error("aborted");
    });
    await expect(prepareAntigravityRuntime(options)).rejects.toThrow("Registry closing");
  });

  it("reinstalls an active release whose executable changed", async () => {
    const cacheDirectory = await cache();
    const channel = googleChannel();
    channel.publish("1.5.31", executableArchive("release-1.5.31"));
    const options = {
      cacheDirectory,
      fetch: channel.request,
      signal: new AbortController().signal,
      target: "darwin_arm64" as const,
      validate: validator(),
    };
    const damaged = await prepareAntigravityRuntime(options);
    await chmod(damaged.directory, 0o700);
    await chmod(damaged.executable, 0o700);
    await truncate(damaged.executable, 3);

    await expect(readActiveAntigravityRuntime(options)).resolves.toBeUndefined();
    const repaired = await prepareAntigravityRuntime(options);
    expect(repaired.directory).not.toBe(damaged.directory);
    expect(await readFile(repaired.executable, "utf8")).toBe("release-1.5.31");
    expect(channel.downloads()).toHaveLength(2);
  });

  it("uses the verified pre-upgrade CLI offline and keeps it running when a refresh succeeds", async () => {
    const cacheDirectory = await cache();
    const channel = googleChannel();
    channel.state.offline = true;
    const options = {
      cacheDirectory,
      fetch: channel.request,
      signal: new AbortController().signal,
      target: "darwin_arm64" as const,
      validate: validator(),
    };
    const archiveSha256 = "ba47202f712de4c4a78fd787d81ba206d73e11c97572fc69420f29a77efc8d95";
    const directory = join(cacheDirectory, "antigravity", archiveSha256);
    const executable = join(directory, "antigravity");
    const legacy = { directory, executable, version: "1.5.16", protocolVersion: 1 };
    await mkdir(directory, { recursive: true });
    await writeFile(executable, "legacy", { mode: 0o555 });
    await writeFile(
      join(directory, ".opensteer-antigravity-release.json"),
      JSON.stringify({
        version: legacy.version,
        protocolVersion: legacy.protocolVersion,
        archiveSha256,
      }),
    );

    // A valid marker cannot vouch for a replaced executable.
    await expect(readActiveAntigravityRuntime(options)).resolves.toBeUndefined();
    await expect(prepareAntigravityRuntime(options)).rejects.toThrow("fetch failed");
    const hash = vi
      .spyOn(fileDigest, "sha256File")
      .mockResolvedValue("b746bd68eb150f594e53af1e5577c8b101eaf33bd44ca10ac683af90e0630cf3");
    await expect(
      readActiveAntigravityRuntime({ ...options, target: "darwin_amd64" }),
    ).resolves.toBeUndefined();
    await expect(readActiveAntigravityRuntime(options)).resolves.toEqual({
      runtime: legacy,
      stale: true,
    });
    expect(hash).toHaveBeenCalledWith(executable);
    await expect(prepareAntigravityRuntime(options)).resolves.toEqual(legacy);
    channel.state.offline = false;
    channel.publish("1.5.31", executableArchive("new release"));
    channel.state.tamper = true;
    await expect(prepareAntigravityRuntime(options)).resolves.toEqual(legacy);
    expect(options.validate).not.toHaveBeenCalled();
    hash.mockRestore();

    channel.state.tamper = false;
    const current = await prepareAntigravityRuntime(options);
    expect(current.version).toBe("1.5.31");
    expect(await readActiveAntigravityRuntime(options)).toEqual({ runtime: current, stale: false });
    expect(await readFile(executable, "utf8")).toBe("legacy");
  });

  it("removes week-old retired releases nothing in this process launched, and legacy pins", async () => {
    const cacheDirectory = await cache();
    const channel = googleChannel();
    channel.publish("1.5.31", executableArchive("release-1.5.31"));
    const time = clock();
    const root = join(cacheDirectory, "antigravity", "darwin_arm64");
    const abandoned = join(root, "releases", "1.5.20-deadbeef");
    await mkdir(abandoned, { recursive: true });
    await writeFile(join(abandoned, "antigravity"), "old");
    await chmod(abandoned, 0o500);
    await writeFile(
      join(root, "current.json"),
      JSON.stringify({
        checkedAt: time.now(),
        directory: "1.5.20-deadbeef",
        retired: [],
      }),
    );
    const legacy = join(cacheDirectory, "antigravity", "a".repeat(64));
    await mkdir(legacy, { recursive: true });
    await writeFile(join(legacy, "antigravity"), "pinned");
    await chmod(legacy, 0o500);

    const options = {
      cacheDirectory,
      fetch: channel.request,
      now: time.now,
      signal: new AbortController().signal,
      target: "darwin_arm64" as const,
      validate: validator(),
    };
    // The pointer names an invalid release, so the first preparation installs.
    const installed = await prepareAntigravityRuntime(options);
    expect((await pointerOf(cacheDirectory)).retired).toEqual([
      { at: time.now(), directory: "1.5.20-deadbeef" },
    ]);
    await expect(readdir(legacy)).rejects.toMatchObject({ code: "ENOENT" });

    channel.publish("1.5.32", executableArchive("release-1.5.32"), "5678");
    time.advance(8 * antigravityUpdateIntervalMs);
    await prepareAntigravityRuntime(options);
    await expect(readdir(abandoned)).rejects.toMatchObject({ code: "ENOENT" });
    // The release this process handed out is protected for its lifetime.
    expect(await readFile(installed.executable, "utf8")).toBe("release-1.5.31");
  });

  it("serializes concurrent preparations into one download", async () => {
    const cacheDirectory = await cache();
    const channel = googleChannel();
    channel.publish("1.5.31", executableArchive("release-1.5.31"));
    const options = {
      cacheDirectory,
      fetch: channel.request,
      signal: new AbortController().signal,
      target: "darwin_arm64" as const,
      validate: validator(),
    };
    const [first, second] = await Promise.all([
      prepareAntigravityRuntime(options),
      prepareAntigravityRuntime(options),
    ]);
    expect(first).toEqual(second);
    expect(channel.downloads()).toHaveLength(1);
  });

  it.each(["windows_amd64", "windows_arm64"] as const)(
    "installs Google's raw %s agy.exe without an archive",
    async (target) => {
      const cacheDirectory = await cache();
      const channel = googleChannel(target);
      const executable = Buffer.from("MZ fake windows executable");
      channel.publish("1.5.31", executable);
      const runtime = await prepareAntigravityRuntime({
        cacheDirectory,
        fetch: channel.request,
        signal: new AbortController().signal,
        target,
        validate: validator(["oauth-personal"]),
      });
      expect(basename(runtime.executable)).toBe("agy.exe");
      expect(runtime.authMethods).toEqual(["oauth-personal"]);
      expect(await readFile(runtime.executable)).toEqual(executable);
      expect((await readdir(runtime.directory)).sort()).toEqual([
        ".opensteer-antigravity-release.json",
        "agy.exe",
      ]);
      expect(await readdir(releasesOf(cacheDirectory, target))).toEqual([
        basename(runtime.directory),
      ]);
    },
  );

  it("installs Google's musl build for a musl Linux target", async () => {
    const cacheDirectory = await cache();
    const channel = googleChannel("linux_amd64_musl");
    channel.publish("1.5.31", executableArchive("musl"));
    const runtime = await prepareAntigravityRuntime({
      cacheDirectory,
      fetch: channel.request,
      signal: new AbortController().signal,
      target: "linux_amd64_musl",
      validate: validator(),
    });
    expect(await readFile(runtime.executable, "utf8")).toBe("musl");
    expect(String(channel.downloads()[0]![0])).toContain(
      "/linux-x64-musl/cli_linux_x64_musl.tar.gz",
    );
  });
});

describe("Antigravity release archives", () => {
  async function prepareArchive(archive: Buffer, signal = new AbortController().signal) {
    const cacheDirectory = await cache();
    const channel = googleChannel();
    channel.publish("1.5.31", archive);
    const validate = validator();
    const preparation = prepareAntigravityRuntime({
      cacheDirectory,
      fetch: channel.request,
      signal,
      target: "darwin_arm64",
      validate,
    });
    return { cacheDirectory, preparation, validate };
  }

  it("refuses a member other than the one executable and publishes nothing", async () => {
    const { cacheDirectory, preparation } = await prepareArchive(
      createTarGz([
        { content: "executable", name: "antigravity" },
        { content: "outside", name: "../escape" },
      ]),
    );
    await expect(preparation).rejects.toThrow("unexpected members");
    expect(extractedOutputs().length).toBeGreaterThan(0);
    expect(extractedOutputs().every((output) => output.closed)).toBe(true);
    expect(await readdir(releasesOf(cacheDirectory))).toEqual([]);
  });

  it.each([
    [
      "a symlink",
      createTarGz([{ content: "", name: "antigravity", typeFlag: "2" }]),
      "unexpected members",
    ],
    [
      "a directory",
      createTarGz([{ content: "", name: "antigravity", typeFlag: "5" }]),
      "unexpected members",
    ],
    ["an empty executable", createTarGz([{ content: "", name: "antigravity" }]), "is invalid"],
    ["no executable", createTarGz([]), "does not contain antigravity"],
    [
      "two copies of the executable",
      createTarGz([
        { content: "one", name: "antigravity" },
        { content: "two", name: "antigravity" },
      ]),
      "unexpected members",
    ],
    [
      "a PAX path override",
      createTarGz([
        { content: "20 path=antigravity\n", name: "PaxHeader", typeFlag: "x" },
        { content: "executable", name: "antigravity" },
      ]),
      "unsupported PAX overrides",
    ],
  ])("refuses an archive with %s", async (_label, archive, message) => {
    const { cacheDirectory, preparation, validate } = await prepareArchive(archive);
    await expect(preparation).rejects.toThrow(message);
    expect(validate).not.toHaveBeenCalled();
    expect(await readdir(releasesOf(cacheDirectory))).toEqual([]);
  });

  it("refuses a tar stream without its two closing zero blocks", async () => {
    const body = Buffer.alloc(512, 0);
    body.write("executable", 0, 10, "utf8");
    const truncated = gzipSync(Buffer.concat([tarHeader("antigravity", 10, "0"), body]));
    const { preparation } = await prepareArchive(truncated);
    await expect(preparation).rejects.toThrow("ended unexpectedly");
  });

  it("accepts Go's PAX records that rename and resize nothing", async () => {
    const { preparation } = await prepareArchive(
      createTarGz([
        { content: "30 mtime=1700000000.123456789\n", name: "PaxHeader", typeFlag: "x" },
        { content: "./executable", name: "./antigravity" },
      ]),
    );
    const runtime = await preparation;
    expect(await readFile(runtime.executable, "utf8")).toBe("./executable");
  });

  it.each(["abort", "corrupt gzip"] as const)(
    "closes every output before removing staging after %s during extraction",
    async (failure) => {
      const member = Buffer.alloc(512 * 1024, 65);
      const archive = createTarGz([{ content: member, name: "antigravity" }]);
      const controller = new AbortController();
      const abortReason = new Error("Extraction cancelled");
      let abortedMidMember = false;
      if (failure === "abort") {
        const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
        vi.mocked(createReadStream).mockImplementationOnce((...args) => {
          const input = actual.createReadStream(...args);
          input.on("data", () => {
            if (!abortedMidMember) {
              abortedMidMember = true;
              controller.abort(abortReason);
            }
          });
          return input;
        });
      } else {
        // Corrupt the gzip payload well after the header so streaming gunzip fails.
        archive[archive.byteLength - 20] = (archive[archive.byteLength - 20]! + 1) & 0xff;
        archive[archive.byteLength - 19] = (archive[archive.byteLength - 19]! + 1) & 0xff;
      }
      let outputsClosedAtCleanup: boolean[] = [];
      const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
      vi.mocked(rm).mockImplementationOnce((...args) => {
        outputsClosedAtCleanup = extractedOutputs().map((output) => output.closed);
        return actual.rm(...args);
      });
      const { cacheDirectory, preparation, validate } = await prepareArchive(
        archive,
        controller.signal,
      );
      if (failure === "abort") {
        await expect(preparation).rejects.toThrow("Extraction cancelled");
        expect(abortedMidMember).toBe(true);
      } else {
        await expect(preparation).rejects.toThrow();
      }
      expect(outputsClosedAtCleanup.length).toBeGreaterThan(0);
      expect(outputsClosedAtCleanup.every(Boolean)).toBe(true);
      expect(extractedOutputs().every((output) => output.closed)).toBe(true);
      expect(validate).not.toHaveBeenCalled();
      expect(await readdir(releasesOf(cacheDirectory))).toEqual([]);
    },
  );
});
