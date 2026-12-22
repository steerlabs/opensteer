import { createHash, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { deflateRawSync } from "node:zlib";
import type { AppUpdater } from "electron-updater";
import { FileWithEmbeddedBlockMapDifferentialDownloader } from "electron-updater/out/differentialDownloader/FileWithEmbeddedBlockMapDifferentialDownloader.js";
import { GenericDifferentialDownloader } from "electron-updater/out/differentialDownloader/GenericDifferentialDownloader.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("electron", () => ({ net: {}, session: {} }));

import { installUpdateTransfer } from "./electron-update-transfer.js";
import type { UpdateConnection } from "./update-transfer.js";

const { CancellationToken, HttpExecutor } = createRequire(
  createRequire(import.meta.url).resolve("electron-updater"),
)("builder-util-runtime") as {
  CancellationToken: new () => { readonly cancelled: boolean; cancel(): void };
  HttpExecutor: { readonly prototype: object };
};

const url = new URL("https://github.test/releases/download/v2/Opensteer.zip");
const sha512 = (bytes: Uint8Array) => createHash("sha512").update(bytes).digest("base64");
const quiet = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

let cache: string;
beforeEach(async () => {
  cache = await mkdtemp(path.join(tmpdir(), "opensteer-update-cache-"));
  await mkdir(path.join(cache, "pending"));
});
afterEach(() => rm(cache, { recursive: true, force: true }));

/** Two releases sharing all but their middle block, with the block maps electron-builder writes. */
function releases() {
  const [head, before, after, end] = [40_000, 30_000, 35_000, 20_000].map((size) =>
    randomBytes(size),
  ) as [Buffer, Buffer, Buffer, Buffer];
  const blockMap = (blocks: readonly Buffer[]) => ({
    version: "2" as const,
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

function harness(
  archive: Buffer,
  serve: (start: number, end: number) => Buffer | Error | number,
  feedFiles: readonly { sha512: string; size?: number }[] = [
    { sha512: sha512(archive), size: archive.length },
  ],
) {
  const requests: { start: number; end: number; headers: unknown }[] = [];
  const connection: UpdateConnection = {
    async open({ start, end, headers }) {
      requests.push({ start, end, headers });
      const answer = serve(start, end);
      if (answer instanceof Error) throw answer;
      return {
        status: typeof answer === "number" ? answer : 206,
        header: () => `bytes ${start}-${end - 1}/${archive.length}`,
        url: url.href,
        body: (async function* () {
          if (typeof answer !== "number") yield answer;
        })(),
      };
    },
    reset: () => undefined,
  };
  const libraryMap = vi.fn<(...parameters: unknown[]) => Promise<Buffer>>(async () =>
    Buffer.from("map"),
  );
  const libraryDownload = vi.fn(async (_url: URL, destination: string) => destination);
  const updater = {
    httpExecutor: { download: libraryDownload, downloadToBuffer: libraryMap },
    updateInfoAndProvider: { info: { files: feedFiles } },
  };
  const log = vi.fn();
  installUpdateTransfer(updater as unknown as AppUpdater, {
    log,
    connections: () => [connection],
    tuning: { retryBaseMs: 0 },
  });
  const newFile = path.join(cache, "pending", "temp-Opensteer.zip");
  const token = new CancellationToken();
  const onProgress = vi.fn();
  return {
    requests,
    libraryDownload,
    libraryMap,
    log,
    newFile,
    token,
    onProgress,
    /** As electron-updater's `differentialDownloadInstaller` runs it. */
    async changes({
      old,
      oldMap,
      newMap,
    }: Pick<ReturnType<typeof releases>, "old" | "oldMap" | "newMap">) {
      const oldFile = path.join(cache, "update.zip");
      await writeFile(oldFile, old);
      const downloader = new GenericDifferentialDownloader(
        { size: archive.length, sha512: sha512(archive) } as never,
        {} as never,
        {
          oldFile,
          newFile,
          newUrl: url,
          logger: quiet,
          requestHeaders: { "x-user-staging-id": "fixture" },
          cancellationToken: token as never,
          onProgress,
        },
      );
      await downloader.download(oldMap as never, newMap as never);
    },
    map: () =>
      (
        updater.httpExecutor.downloadToBuffer as unknown as (
          url: URL,
          options: object,
        ) => Promise<Buffer>
      )(new URL(`${url.href}.blockmap`), { cancellationToken: token }),
    full: () =>
      (
        updater.httpExecutor.download as unknown as (
          url: URL,
          destination: string,
          options: object,
        ) => Promise<string>
      )(url, newFile, { sha512: sha512(archive), cancellationToken: token, onProgress }),
  };
}

it("moves the bytes of electron-updater's own differential plan", async () => {
  const release = releases();
  const { archive } = release;
  const run = harness(archive, (start, end) => archive.subarray(start, end));
  await run.changes(release);
  expect(await readFile(run.newFile)).toEqual(archive);
  expect(run.requests).toEqual([
    { start: 40_000, end: 75_000, headers: { "x-user-staging-id": "fixture" } },
  ]);
  expect(run.onProgress).toHaveBeenLastCalledWith(expect.objectContaining({ percent: 100 }));
  expect(run.log).toHaveBeenCalledExactlyOnceWith(
    "desktop.update.transferred",
    expect.objectContaining({ kind: "changes", receivedBytes: release.changed, resumedBytes: 0 }),
  );
});

it("downloads a whole archive through the same transfer", async () => {
  const { archive } = releases();
  const run = harness(archive, (start, end) => archive.subarray(start, end));
  await expect(run.full()).resolves.toBe(run.newFile);
  expect(await readFile(run.newFile)).toEqual(archive);
  expect(run.libraryDownload).not.toHaveBeenCalled();
});

it("leaves a server without range requests to electron-updater's own download", async () => {
  const { archive } = releases();
  const run = harness(archive, () => 200);
  await expect(run.full()).resolves.toBe(run.newFile);
  expect(run.requests).toHaveLength(1);
  expect(run.libraryDownload).toHaveBeenCalledOnce();
});

it("leaves a file the feed gives no size for to electron-updater's own download", async () => {
  const { archive } = releases();
  const run = harness(archive, (start, end) => archive.subarray(start, end), [
    { sha512: sha512(archive) },
  ]);
  await expect(run.full()).resolves.toBe(run.newFile);
  expect(run.requests).toHaveLength(0);
  expect(run.libraryDownload).toHaveBeenCalledOnce();
});

it("never answers a lost network with the whole archive, and continues the small one", async () => {
  const release = releases();
  const { archive } = release;
  let online = false;
  const run = harness(archive, (start, end) =>
    online ? archive.subarray(start, end) : new Error("net::ERR_INTERNET_DISCONNECTED"),
  );
  await expect(run.changes(release)).rejects.toThrow("net::ERR_INTERNET_DISCONNECTED");
  const asked = run.requests.length;
  // What electron-updater does next, whatever the failure was.
  await expect(run.full()).rejects.toThrow("net::ERR_INTERNET_DISCONNECTED");
  expect(run.requests).toHaveLength(asked);
  expect(run.libraryDownload).not.toHaveBeenCalled();

  online = true;
  await run.changes(release);
  expect(await readFile(run.newFile)).toEqual(archive);
});

it("retries the map of what changed, and never answers its loss with the whole archive", async () => {
  const { archive } = releases();
  const run = harness(archive, (start, end) => archive.subarray(start, end));
  const reset = () => Promise.reject(new Error("net::ERR_CONNECTION_RESET"));
  run.libraryMap.mockImplementationOnce(reset).mockImplementationOnce(reset);
  await expect(run.map()).resolves.toEqual(Buffer.from("map"));

  run.libraryMap.mockImplementation(reset);
  await expect(run.map()).rejects.toThrow("net::ERR_CONNECTION_RESET");
  await expect(run.full()).rejects.toThrow("net::ERR_CONNECTION_RESET");
  expect(run.requests).toHaveLength(0);
});

it.each([
  { status: 404, tries: 1 },
  { status: 503, tries: 6 },
])("answers HTTP $status for a map as electron-updater words it", async ({ status, tries }) => {
  const { archive } = releases();
  const run = harness(archive, (start, end) => archive.subarray(start, end));
  // The library's own request handling, over a server that answers with this status.
  const library = Object.assign(Object.create(HttpExecutor.prototype) as object, {
    createRequest: (_options: object, answer: (response: object) => void) => ({
      on: () => undefined,
      end: () => answer({ statusCode: status, statusMessage: "Refused" }),
    }),
  }) as unknown as { downloadToBuffer(...parameters: unknown[]): Promise<Buffer> };
  run.libraryMap.mockImplementation((...parameters: unknown[]) =>
    library.downloadToBuffer(...parameters),
  );
  await expect(run.map()).rejects.toThrow(`status ${status}`);
  expect(run.libraryMap).toHaveBeenCalledTimes(tries);
  // A release without a map has only its whole archive; a busy server is worth another try.
  if (status === 404) await expect(run.full()).resolves.toBe(run.newFile);
  else await expect(run.full()).rejects.toThrow("status 503");
});

it("goes the plain way when a network keeps refusing what a small update needs", async () => {
  const release = releases();
  const run = harness(release.archive, () => new Error("net::ERR_CONNECTION_RESET"));
  const partial = path.join(cache, ".opensteer-partial");
  await expect(run.changes(release)).rejects.toThrow("net::ERR_CONNECTION_RESET");
  await expect(run.full()).rejects.toThrow("net::ERR_CONNECTION_RESET");
  await expect(access(partial)).resolves.toBeUndefined();

  // The next attempt gets nothing either: only then is the whole archive worth its bytes.
  await expect(run.changes(release)).rejects.toThrow("net::ERR_CONNECTION_RESET");
  await expect(run.full()).resolves.toBe(run.newFile);
  expect(run.libraryDownload).toHaveBeenCalledOnce();
  await expect(access(partial)).rejects.toThrow("ENOENT");
});

it("goes the plain way at once when there is nothing yet to continue", async () => {
  const { archive } = releases();
  const run = harness(archive, () => 502);
  await expect(run.full()).resolves.toBe(run.newFile);
  expect(run.libraryDownload).toHaveBeenCalledOnce();
});

it("updates an AppImage, whose map is inside it, through a failed read of the map", async () => {
  const release = releases();
  const embedded = (archive: Buffer, map: object) => {
    const compressed = deflateRawSync(JSON.stringify(map));
    const size = Buffer.alloc(4);
    size.writeUInt32BE(compressed.length);
    return Buffer.concat([archive, compressed, size]);
  };
  const oldFile = path.join(cache, "old.AppImage");
  await writeFile(oldFile, embedded(release.old, release.oldMap));
  const archive = embedded(release.archive, release.newMap);
  const run = harness(archive, (start, end) => archive.subarray(start, end));
  let mapReads = 0;
  const executor = {
    createRequest: (options: { headers: { range: string } }, answer: (reply: object) => void) => {
      const request = new EventEmitter();
      return Object.assign(request, {
        end: () => {
          mapReads += 1;
          if (mapReads === 1) return request.emit("error", new Error("net::ERR_NETWORK_CHANGED"));
          const [, start, last] = /^bytes=(\d+)-(\d+)$/u.exec(options.headers.range)!;
          const reply = Object.assign(new EventEmitter(), { statusCode: 206, headers: {} });
          answer(reply);
          reply.emit("data", archive.subarray(Number(start), Number(last) + 1));
          return reply.emit("end");
        },
      });
    },
    addErrorAndTimeoutHandlers: (request: EventEmitter, reject: (error: Error) => void) =>
      request.on("error", reject),
  };
  await new FileWithEmbeddedBlockMapDifferentialDownloader(
    {
      size: archive.length,
      sha512: sha512(archive),
      blockMapSize: archive.length - release.archive.length - 4,
    } as never,
    executor as never,
    {
      oldFile,
      newFile: run.newFile,
      newUrl: url,
      logger: quiet,
      requestHeaders: null,
      cancellationToken: run.token as never,
    },
  ).download();
  expect(mapReads).toBe(2);
  expect(run.requests).toEqual([{ start: 40_000, end: 75_000, headers: undefined }]);
  expect(await readFile(run.newFile)).toEqual(archive);
});

it("falls back to the whole archive when the previous one is not what its map says", async () => {
  const release = releases();
  const { archive } = release;
  const run = harness(archive, (start, end) => archive.subarray(start, end));
  await expect(
    run.changes({ ...release, old: randomBytes(release.old.length) }),
  ).rejects.toMatchObject({ code: "ERR_CHECKSUM_MISMATCH" });
  await run.full();
  expect(await readFile(run.newFile)).toEqual(archive);
});

it("cancels with electron-updater's own cancellation error", async () => {
  const release = releases();
  const { archive } = release;
  const run = harness(archive, (start, end) => {
    run.token.cancel();
    return archive.subarray(start, end);
  });
  await expect(run.changes(release)).rejects.toMatchObject({ message: "cancelled" });
  await expect(run.full()).rejects.toMatchObject({ message: "cancelled" });
  expect(run.libraryDownload).not.toHaveBeenCalled();
});
