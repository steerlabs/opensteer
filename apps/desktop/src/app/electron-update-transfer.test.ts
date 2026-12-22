import { createHash, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { deflateRawSync, gzipSync } from "node:zlib";
import { AppImageUpdater, NsisUpdater, type AppUpdater } from "electron-updater";
import { ElectronHttpExecutor } from "electron-updater/out/electronHttpExecutor.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const profile = vi.hoisted(() => ({ path: "" }));
vi.mock("electron", () => ({ app: { getPath: () => profile.path }, net: {}, session: {} }));

import { installUpdateTransfer } from "./electron-update-transfer.js";
import type { UpdateConnection } from "./update-transfer.js";

const { CancellationToken } = createRequire(
  createRequire(import.meta.url).resolve("electron-updater"),
)("builder-util-runtime") as {
  CancellationToken: new () => { readonly cancelled: boolean; cancel(): void };
};

let directory: string;
let cache: string;
beforeEach(async () => {
  profile.path = "/profiles/main";
  directory = await mkdtemp(path.join(tmpdir(), "opensteer-update-cache-"));
  cache = path.join(directory, "opensteer-updater");
  await mkdir(cache);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});

const sha512 = (bytes: Uint8Array) => createHash("sha512").update(bytes).digest("base64");
const failure = (message: string, code?: string) => Object.assign(new Error(message), { code });
const offline = failure("net::ERR_INTERNET_DISCONNECTED");

/** Two releases sharing all but their middle block, with the block maps electron-builder writes. */
function releases() {
  const [head, before, after, end] = [40_000, 30_000, 35_000, 20_000].map((size) =>
    randomBytes(size),
  ) as [Buffer, Buffer, Buffer, Buffer];
  const blockMap = (blocks: readonly Buffer[]) => ({
    version: "2",
    files: [
      {
        name: "file",
        offset: 0,
        checksums: blocks.map((block) => createHash("sha256").update(block).digest("base64")),
        sizes: blocks.map((block) => block.length),
      },
    ],
  });
  return {
    old: Buffer.concat([head, before, end]),
    archive: Buffer.concat([head, after, end]),
    oldMap: blockMap([head, before, end]),
    newMap: blockMap([head, after, end]),
    changed: after.length,
  };
}

/** A network that delivers 10,000 bytes of the archive, and then nothing. */
function dying(archive: Buffer): ReleaseHost["fault"] {
  let alive = true;
  return ({ range }) => {
    if (!range) return undefined;
    if (!alive) return offline;
    alive = false;
    return archive.subarray(range[0], range[0] + 10_000);
  };
}

interface Asked {
  /** electron-updater's own request, or one of this transfer's connections. */
  readonly via: "library" | "transfer";
  readonly file: string;
  readonly range?: readonly [start: number, end: number];
}

/** A release host in memory; `fault` replaces one reply by a status, a body or a lost network. */
class ReleaseHost {
  readonly asked: Asked[] = [];
  fault: (request: Asked) => number | Buffer | Error | undefined = () => undefined;

  readonly files: Readonly<Record<string, Buffer | undefined>>;
  constructor(files: Readonly<Record<string, Buffer | undefined>>) {
    this.files = files;
  }

  /** What was asked for the archive, or for a map, this way. */
  count(via: Asked["via"], extension: string): number {
    return this.asked.filter((request) => request.via === via && request.file.endsWith(extension))
      .length;
  }

  answer(request: Asked): { status: number; body: Buffer; headers: Record<string, string> } {
    this.asked.push(request);
    const file = this.files[request.file];
    const fault = this.fault(request) ?? (file ? undefined : 404);
    if (fault instanceof Error) throw fault;
    if (typeof fault === "number") return { status: fault, body: Buffer.alloc(0), headers: {} };
    if (!request.range) return { status: 200, body: fault ?? file!, headers: {} };
    const [start, end] = request.range;
    return {
      status: 206,
      body: fault ?? file!.subarray(start, end),
      headers: { "content-range": `bytes ${start}-${end - 1}/${file!.length}` },
    };
  }
}

/** electron-updater's executor, down to the socket. */
class LibraryExecutor extends ElectronHttpExecutor {
  readonly #host: ReleaseHost;
  constructor(host: ReleaseHost) {
    super();
    this.#host = host;
  }
  override createRequest(options: { path?: string }, callback: (response: never) => void): never {
    const request = new EventEmitter();
    return Object.assign(request, {
      abort: () => undefined,
      end: () => {
        const { pathname } = new URL(options.path!, "https://github.test");
        try {
          const { status, body, headers } = this.#host.answer({
            via: "library",
            file: path.basename(pathname),
          });
          callback(
            Object.assign(Readable.from([body]), {
              statusCode: status,
              statusMessage: "Fixture",
              headers,
            }) as never,
          );
        } catch (error) {
          request.emit("error", error);
        }
      },
    }) as never;
  }
}

const versions = { old: "1.0.0", new: "2.0.0" };

/** The feed and files of a release, as electron-builder publishes them. */
function published(
  extension: "exe" | "AppImage",
  archive: Buffer,
  options: {
    readonly newMap?: object | undefined;
    readonly oldMap?: object | undefined;
    readonly size?: number | null;
    readonly blockMapSize?: number;
  } = {},
) {
  const name = (version: string) => `Opensteer-${version}.${extension}`;
  const { size = archive.length, newMap, oldMap, blockMapSize } = options;
  const feed = Buffer.from(
    JSON.stringify({
      version: versions.new,
      files: [
        {
          url: name(versions.new),
          sha512: sha512(archive),
          ...(size === null ? {} : { size }),
          ...(blockMapSize ? { blockMapSize } : {}),
        },
      ],
      releaseDate: "2026-01-01T00:00:00.000Z",
    }),
  );
  const map = (value?: object) => value && gzipSync(JSON.stringify(value));
  return new ReleaseHost({
    "latest.yml": feed,
    "latest-mac.yml": feed,
    "latest-linux.yml": feed,
    "latest-linux-arm64.yml": feed,
    [name(versions.new)]: archive,
    [`${name(versions.new)}.blockmap`]: map(newMap),
    [`${name(versions.old)}.blockmap`]: map(oldMap),
  });
}

/** Starts the app, with electron-updater's real updater for its platform, on this cache. */
async function launch(
  host: ReleaseHost,
  Updater: new (options: null, app: never) => AppUpdater = NsisUpdater,
) {
  const appUpdateConfigPath = path.join(directory, "app-update.yml");
  await writeFile(
    appUpdateConfigPath,
    "provider: generic\nurl: https://github.test/v2/\nupdaterCacheDirName: opensteer-updater\n",
  );
  const updater = new Updater(null, {
    version: versions.old,
    name: "opensteer",
    isPackaged: true,
    appUpdateConfigPath,
    userDataPath: path.join(directory, "user"),
    baseCachePath: directory,
    whenReady: () => Promise.resolve(),
    onQuit: () => undefined,
  } as never);
  Object.assign(updater, { httpExecutor: new LibraryExecutor(host) });
  updater.logger = null;
  updater.autoDownload = false;
  updater.autoInstallOnAppQuit = false;
  updater.requestHeaders = { "x-fixture": "1" };
  updater.on("error", () => undefined);
  const progress = vi.fn();
  updater.on("download-progress", progress);
  const log = vi.fn();
  const connections = vi.fn((): readonly UpdateConnection[] => [
    {
      async open({ url, range }) {
        const { status, body, headers } = host.answer({
          via: "transfer",
          file: path.basename(new URL(url).pathname),
          ...(range ? { range: [range.start, range.end] as const } : {}),
        });
        return {
          status,
          header: (name) => headers[name],
          url,
          body: Readable.from([body]) as AsyncIterable<Uint8Array>,
        };
      },
      reset: () => undefined,
    },
  ]);
  installUpdateTransfer(updater, {
    log,
    connections,
    tuning: { retryBaseMs: 0, progressBytes: 500 },
  });
  let token = new CancellationToken();
  return {
    log,
    cancel: () => token.cancel(),
    progress,
    connections,
    /** Checks, downloads as the app does, and reads what would be installed. */
    async update({ sameToken = false } = {}): Promise<Buffer> {
      if (!sameToken) token = new CancellationToken();
      await updater.checkForUpdates();
      const [file] = await updater.downloadUpdate(token as never);
      return readFile(file!);
    },
  };
}

/** Leaves the previous release where its own update left it. */
const keepOld = (old: Buffer) => writeFile(path.join(cache, "installer.exe"), old);
const partials = async () =>
  (await readdir(cache)).filter((name) => name.startsWith(".opensteer-partial"));

it("fetches only what changed", async () => {
  const release = releases();
  await keepOld(release.old);
  const host = published("exe", release.archive, release);
  const app = await launch(host);
  expect(await app.update()).toEqual(release.archive);
  expect(host.asked.filter(({ via }) => via === "transfer")).toEqual([
    { via: "transfer", file: "Opensteer-2.0.0.exe.blockmap" },
    { via: "transfer", file: "Opensteer-1.0.0.exe.blockmap" },
    { via: "transfer", file: "Opensteer-2.0.0.exe", range: [40_000, 75_000] },
  ]);
  // Its own requests are the feed's alone: a version that goes around this transfer fails here.
  expect(host.count("library", ".yml")).toBe(host.count("library", ""));
  expect(app.connections).toHaveBeenLastCalledWith(expect.objectContaining({ "x-fixture": "1" }));
  expect(app.progress).toHaveBeenLastCalledWith(expect.objectContaining({ percent: 100 }));
  expect(app.log).toHaveBeenCalledExactlyOnceWith(
    "desktop.update.transferred",
    expect.objectContaining({ kind: "changes", receivedBytes: release.changed, resumedBytes: 0 }),
  );
  expect(await partials()).toEqual([]);
});

it.each([
  ["there is no previous archive", undefined, {}],
  ["the previous archive is not what its map says", randomBytes(90_000), {}],
  ["the release has no map", undefined, { newMap: undefined }],
])("fetches the whole archive the same way when %s", async (_name, old, maps) => {
  const release = releases();
  if (old) await keepOld(old);
  const host = published("exe", release.archive, { ...release, ...maps });
  const app = await launch(host);
  expect(await app.update()).toEqual(release.archive);
  expect(host.count("library", ".exe")).toBe(0);
  expect(app.log).toHaveBeenLastCalledWith(
    "desktop.update.transferred",
    expect.objectContaining({ kind: "full", receivedBytes: release.archive.length }),
  );
});

it.each([
  ["answers a range with the whole file", () => 200],
  // Its headers are right and its bytes are not, on every attempt.
  [
    "answers a range with other bytes",
    ([start, end]: readonly number[]) => randomBytes(end! - start!),
  ],
  ["is busy whenever a range is asked for", () => 502],
])("leaves a network that %s to electron-updater's own download", async (_name, fault) => {
  const release = releases();
  const host = published("exe", release.archive, { ...release, newMap: undefined });
  host.fault = ({ range }) => range && fault(range);
  const app = await launch(host);
  expect(await app.update()).toEqual(release.archive);
  expect(host.count("library", ".exe")).toBe(1);
  expect(await partials()).toEqual([]);
});

it("recovers when a proxy corrupts what changed, and then the whole archive", async () => {
  const release = releases();
  await keepOld(release.old);
  const host = published("exe", release.archive, release);
  host.fault = ({ range }) => range && randomBytes(range[1] - range[0]);
  const app = await launch(host);
  expect(await app.update()).toEqual(release.archive);
  expect(host.count("library", ".exe")).toBe(1);
});

it("leaves a file the feed gives no size for to electron-updater's own download", async () => {
  const release = releases();
  const host = published("exe", release.archive, { ...release, size: null });
  expect(await (await launch(host)).update()).toEqual(release.archive);
  expect(host.count("library", ".exe")).toBe(1);
});

it("never answers a lost network with the whole archive, and continues the small one", async () => {
  const release = releases();
  await keepOld(release.old);
  const host = published("exe", release.archive, release);
  host.fault = dying(release.archive);
  const first = await launch(host);
  await expect(first.update()).rejects.toThrow(offline.message);
  // One attempt that gets nothing, after one that did, does not make ranges look blocked.
  await expect(first.update()).rejects.toThrow(offline.message);
  expect(host.count("library", ".exe")).toBe(0);

  host.fault = () => undefined;
  host.asked.length = 0;
  // Also after a restart.
  const app = await launch(host);
  expect(await app.update()).toEqual(release.archive);
  expect(host.asked.find(({ range }) => range)?.range).toEqual([50_000, 75_000]);
  expect(app.log).toHaveBeenCalledExactlyOnceWith(
    "desktop.update.transferred",
    expect.objectContaining({ kind: "changes", receivedBytes: 25_000, resumedBytes: 10_000 }),
  );
});

it("insists on the map of what changed, and never answers its loss with the whole archive", async () => {
  const release = releases();
  await keepOld(release.old);
  const host = published("exe", release.archive, release);
  let losses = 2;
  host.fault = ({ file }) =>
    file.endsWith(".blockmap") && losses-- > 0 ? failure("net::ERR_CONNECTION_RESET") : undefined;
  const app = await launch(host);
  expect(await app.update()).toEqual(release.archive);
  expect(app.log).toHaveBeenLastCalledWith(
    "desktop.update.transferred",
    expect.objectContaining({ kind: "changes" }),
  );

  await rm(path.join(cache, "pending"), { recursive: true });
  await keepOld(release.old);
  host.asked.length = 0;
  host.fault = ({ file }) => (file.endsWith(".blockmap") ? 503 : undefined);
  await expect((await launch(host)).update()).rejects.toThrow("HTTP 503");
  expect(host.count("transfer", ".blockmap")).toBe(6);
  expect(host.count("transfer", ".exe") + host.count("library", ".exe")).toBe(0);
});

it("goes the plain way when a proxy lets next to nothing of a range through", async () => {
  const release = releases();
  await keepOld(release.old);
  const host = published("exe", release.archive, release);
  host.fault = ({ range }) => range && release.archive.subarray(range[0], range[0] + 1);
  const app = await launch(host);
  await expect(app.update()).rejects.toThrow("ended a range early");
  expect(await app.update()).toEqual(release.archive);
  expect(host.count("library", ".exe")).toBe(1);
});

it("answers each lost attempt once, even when its token is used again", async () => {
  const release = releases();
  const host = published("exe", release.archive, { ...release, newMap: undefined });
  host.fault = dying(release.archive);
  const app = await launch(host);
  await expect(app.update()).rejects.toThrow(offline.message);
  host.fault = () => undefined;
  expect(await app.update({ sameToken: true })).toEqual(release.archive);
});

it("goes the plain way when a network keeps refusing what a small update needs", async () => {
  const release = releases();
  await keepOld(release.old);
  const host = published("exe", release.archive, release);
  host.fault = ({ range }) => range && failure("net::ERR_CONNECTION_RESET");
  const app = await launch(host);
  await expect(app.update()).rejects.toThrow("net::ERR_CONNECTION_RESET");
  expect(host.count("library", ".exe")).toBe(0);
  expect(await partials()).toHaveLength(2);

  // The next attempt gets nothing either: only then is the whole archive worth its bytes.
  expect(await app.update()).toEqual(release.archive);
  expect(host.count("library", ".exe")).toBe(1);
  expect(app.log).toHaveBeenLastCalledWith(
    "desktop.update.transferred",
    expect.objectContaining({ kind: "plain" }),
  );
  expect(await partials()).toEqual([]);
});

it("gives the plain download the space an unfinished one takes", async () => {
  const release = releases();
  const host = published("exe", release.archive, { ...release, newMap: undefined });
  host.fault = dying(release.archive);
  await expect((await launch(host)).update()).rejects.toThrow(offline.message);
  expect(await partials()).toHaveLength(2);

  // On another network, whose proxy knows no ranges, the disk holds one archive and not two.
  const [partial] = await partials();
  host.fault = ({ via, range, file }) => {
    if (range) return 200;
    const full =
      via === "library" && file.endsWith(".exe") && existsSync(path.join(cache, partial!));
    return full ? failure("ENOSPC: no space left on device", "ENOSPC") : undefined;
  };
  expect(await (await launch(host)).update()).toEqual(release.archive);
  expect(host.count("library", ".exe")).toBe(2);
});

it("does not download twice to a disk with nothing to give back", async () => {
  const release = releases();
  const host = published("exe", release.archive, { ...release, size: null });
  host.fault = ({ via, file }) =>
    via === "library" && file.endsWith(".exe")
      ? failure("ENOSPC: no space left on device", "ENOSPC")
      : undefined;
  await expect((await launch(host)).update()).rejects.toMatchObject({ code: "ENOSPC" });
  expect(host.count("library", ".exe")).toBe(1);
});

it("never shares an unfinished download between profiles, which can run at once", async () => {
  const release = releases();
  const host = published("exe", release.archive, { ...release, newMap: undefined });
  host.fault = dying(release.archive);
  await expect((await launch(host)).update()).rejects.toThrow(offline.message);
  const kept = await partials();
  expect(kept).toHaveLength(2);

  host.fault = () => undefined;
  profile.path = "/profiles/other";
  const other = await launch(host);
  expect(await other.update()).toEqual(release.archive);
  expect(other.log).toHaveBeenLastCalledWith(
    "desktop.update.transferred",
    expect.objectContaining({ resumedBytes: 0 }),
  );
  expect(await partials()).toEqual(kept);
});

it("updates an AppImage, whose map is inside it, through a failed read of the map", async () => {
  const release = releases();
  const embedded = (archive: Buffer, map: object) => {
    const compressed = deflateRawSync(JSON.stringify(map));
    const size = Buffer.alloc(4);
    size.writeUInt32BE(compressed.length);
    return Buffer.concat([archive, compressed, size]);
  };
  const oldFile = path.join(directory, "old.AppImage");
  await writeFile(oldFile, embedded(release.old, release.oldMap));
  vi.stubEnv("APPIMAGE", oldFile);
  const archive = embedded(release.archive, release.newMap);
  const mapAt = release.archive.length;
  const host = published("AppImage", archive, { blockMapSize: archive.length - mapAt - 4 });
  let mapReads = 0;
  host.fault = ({ range }) =>
    range?.[0] === mapAt && ++mapReads === 1 ? failure("net::ERR_NETWORK_CHANGED") : undefined;
  const app = await launch(host, AppImageUpdater as never);
  expect(await app.update()).toEqual(archive);
  expect(host.asked.flatMap(({ range }) => (range ? [range] : []))).toEqual([
    [mapAt, archive.length],
    [mapAt, archive.length],
    [40_000, 75_000],
  ]);
  expect(host.count("library", ".AppImage")).toBe(0);
});

it.each([
  ["what changed", true],
  ["the whole archive", false],
])("cancels %s with electron-updater's own cancellation error", async (_name, small) => {
  const release = releases();
  await keepOld(release.old);
  const host = published(
    "exe",
    release.archive,
    small ? release : { size: release.archive.length },
  );
  const app = await launch(host);
  host.fault = ({ range }) => {
    if (range) app.cancel();
    return undefined;
  };
  await expect(app.update()).rejects.toMatchObject({ message: "cancelled" });
  expect(host.count("library", ".exe")).toBe(0);
});
