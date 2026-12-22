import { createHash, randomBytes } from "node:crypto";
import { access, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  UpdateChecksumError,
  UpdateConnectionLostError,
  UpdateServerRefusedError,
  planUpdateTransfer,
  subtractRanges,
  transferUpdate,
  type UpdateConnection,
  type UpdatePart,
  type UpdateTransferOptions,
} from "./update-transfer.js";

const renaming = vi.hoisted(() => ({ archive: vi.fn<() => Promise<void>>() }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...original,
    rename: async (from: string, to: string) => {
      if (!to.endsWith(".json")) await renaming.archive();
      return original.rename(from, to);
    },
  };
});

const kib = 1024;
const release = "https://github.test/releases/download/v2/Opensteer.zip";
const asset = "https://assets.test/signed?token=1";
type OpenRequest = Parameters<UpdateConnection["open"]>[0];
type Reply = Awaited<ReturnType<UpdateConnection["open"]>>;

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "opensteer-update-transfer-"));
});
afterEach(async () => {
  vi.useRealTimers();
  renaming.archive.mockReset();
  await rm(directory, { recursive: true, force: true });
});

const sha512 = (bytes: Uint8Array) => createHash("sha512").update(bytes).digest("base64");

/** The bytes of a reply, in chunks no larger than a network read. */
async function* chunks(bytes: Buffer, size = 16 * kib): AsyncGenerator<Uint8Array> {
  for (let start = 0; start < bytes.length; start += size)
    yield bytes.subarray(start, start + size);
}

function served(archive: Buffer, request: OpenRequest, body?: AsyncIterable<Uint8Array>): Reply {
  return {
    status: 206,
    header: (name) =>
      name === "content-range"
        ? `bytes ${request.start}-${request.end - 1}/${archive.length}`
        : undefined,
    url: asset,
    body: body ?? chunks(archive.subarray(request.start, request.end)),
  };
}

function refused(status: number, headers: Record<string, string> = {}): Reply {
  return { status, header: (name) => headers[name], url: asset, body: chunks(Buffer.from("no")) };
}

function connection(open: (request: OpenRequest) => Promise<Reply> | Reply) {
  const requests: OpenRequest[] = [];
  return {
    requests,
    reset: vi.fn(),
    open: async (request: OpenRequest) => {
      requests.push(request);
      return open(request);
    },
  };
}

/** Three changed pieces between two that moved, as a real update interleaves them. */
function fixture() {
  const kept = [randomBytes(200 * kib), randomBytes(90 * kib)] as const;
  const changed = [randomBytes(64 * kib), randomBytes(300 * kib), randomBytes(10 * kib)] as const;
  const old = Buffer.concat([kept[1], randomBytes(33 * kib), kept[0]]);
  const archive = Buffer.concat([changed[0], kept[0], changed[1], kept[1], changed[2]]);
  let offset = 0;
  const server = (bytes: Buffer): UpdatePart => {
    const start = offset;
    offset += bytes.length;
    return { from: "server", start, end: offset };
  };
  const copy = (start: number, bytes: Buffer): UpdatePart => {
    offset += bytes.length;
    return { from: "old", start, end: start + bytes.length };
  };
  const parts = [
    server(changed[0]),
    copy(123 * kib, kept[0]),
    server(changed[1]),
    copy(0, kept[1]),
    server(changed[2]),
  ];
  return { old, archive, parts, changedBytes: 374 * kib };
}

async function setup(input: { archive: Buffer; old?: Buffer; parts?: readonly UpdatePart[] }) {
  const oldFile = path.join(directory, "update.zip");
  if (input.old) await writeFile(oldFile, input.old);
  const newFile = path.join(directory, "new.zip");
  const partialFile = path.join(directory, "partial");
  const options = {
    url: release,
    parts: input.parts ?? [{ from: "server", start: 0, end: input.archive.length }],
    size: input.archive.length,
    sha512: sha512(input.archive),
    ...(input.old ? { oldFile } : {}),
    newFile,
    partialFile,
    tuning: { retryBaseMs: 1, retryMaxMs: 1 },
  } satisfies Omit<UpdateTransferOptions, "connections">;
  return { options, newFile, partialFile };
}

const exists = (file: string) =>
  access(file).then(
    () => true,
    () => false,
  );

describe("transferUpdate", () => {
  it("builds the new archive, fetching only what changed", async () => {
    const { old, archive, parts, changedBytes } = fixture();
    const { options, newFile, partialFile } = await setup({ old, archive, parts });
    const server = connection((request) => served(archive, request));
    const progress = vi.fn();

    const result = await transferUpdate({
      ...options,
      connections: [server],
      onProgress: progress,
    });

    expect(await readFile(newFile)).toEqual(archive);
    expect(result).toMatchObject({ receivedBytes: changedBytes, resumedBytes: 0 });
    expect(server.requests.reduce((sum, { start, end }) => sum + end - start, 0)).toBe(
      changedBytes,
    );
    expect(progress.mock.lastCall?.[0]).toMatchObject({
      total: changedBytes,
      transferred: changedBytes,
      percent: 100,
    });
    expect(await exists(partialFile)).toBe(false);
    expect(await exists(`${partialFile}.json`)).toBe(false);
  });

  it("ends the archive with the block map it was handed", async () => {
    const body = randomBytes(50 * kib);
    const tail = randomBytes(3 * kib);
    const archive = Buffer.concat([body, tail]);
    const { options, newFile } = await setup({
      archive,
      parts: [{ from: "server", start: 0, end: body.length }],
    });
    const server = connection((request) => served(archive, request));
    await transferUpdate({ ...options, tail, connections: [server] });
    expect(await readFile(newFile)).toEqual(archive);
  });

  it("finds the asset once, then fetches side by side over every connection", async () => {
    const archive = randomBytes(512 * kib);
    const { options, newFile } = await setup({ archive });
    const waiting: (() => void)[] = [];
    let open = 0;
    let first = true;
    // After the first reply, no request is answered until all six workers are waiting for one.
    const answer = async (request: OpenRequest) => {
      if (first) {
        first = false;
        expect(request.url).toBe(release);
        return served(archive, request);
      }
      expect(request.url).toBe(asset);
      open += 1;
      if (open < 6) await new Promise<void>((resolve) => waiting.push(resolve));
      else for (const resume of waiting) resume();
      return served(archive, request);
    };
    const connections = [connection(answer), connection(answer), connection(answer)];
    await transferUpdate({
      ...options,
      connections,
      tuning: { ...options.tuning, concurrency: 6, maxRequestBytes: 32 * kib },
    });
    expect(await readFile(newFile)).toEqual(archive);
    for (const { requests } of connections) expect(requests.length).toBeGreaterThan(1);
  });

  it("continues a dropped request from its last byte on another connection", async () => {
    const archive = randomBytes(256 * kib);
    const { options, newFile } = await setup({ archive });
    const flaky = connection((request) =>
      served(
        archive,
        request,
        (async function* () {
          yield archive.subarray(request.start, request.start + 100 * kib);
          throw new Error("net::ERR_NETWORK_CHANGED");
        })(),
      ),
    );
    const steady = connection((request) => served(archive, request));
    const result = await transferUpdate({
      ...options,
      connections: [flaky, steady],
      tuning: { ...options.tuning, concurrency: 1 },
    });
    expect(await readFile(newFile)).toEqual(archive);
    expect(steady.requests.map(({ start, end }) => [start, end])).toEqual([[100 * kib, 256 * kib]]);
    expect(result.receivedBytes).toBe(archive.length);
  });

  it("retries a reply that ends early and one from a busy server", async () => {
    const archive = randomBytes(64 * kib);
    const { options, newFile } = await setup({ archive });
    const replies = [
      () => refused(503, { "retry-after": "0" }),
      (request: OpenRequest) =>
        served(archive, request, chunks(archive.subarray(request.start, 20 * kib))),
      (request: OpenRequest) => served(archive, request),
    ];
    const server = connection((request) => replies.shift()!(request));
    await transferUpdate({ ...options, connections: [server] });
    expect(await readFile(newFile)).toEqual(archive);
    expect(server.requests.map(({ start }) => start)).toEqual([0, 0, 20 * kib]);
  });

  it("asks the release again once its signed asset address expires", async () => {
    const archive = randomBytes(96 * kib);
    const { options, newFile } = await setup({ archive });
    let expired = false;
    const server = connection((request) => {
      if (request.url === asset && !expired) {
        expired = true;
        return refused(403);
      }
      return served(archive, request);
    });
    await transferUpdate({
      ...options,
      connections: [server],
      tuning: { ...options.tuning, concurrency: 1, maxRequestBytes: 32 * kib },
    });
    expect(await readFile(newFile)).toEqual(archive);
    expect(server.requests.map(({ url }) => url)).toEqual([release, asset, release, asset]);
  });

  it("replaces a connection that goes silent", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    const archive = randomBytes(64 * kib);
    const { options, newFile } = await setup({ archive });
    const silent = connection(
      ({ signal }) =>
        new Promise<Reply>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason as Error), { once: true });
          void vi.advanceTimersByTimeAsync(31_000);
        }),
    );
    const steady = connection((request) => served(archive, request));
    await transferUpdate({ ...options, connections: [silent, steady] });
    expect(await readFile(newFile)).toEqual(archive);
    expect(silent.reset).toHaveBeenCalledOnce();
    expect(steady.reset).not.toHaveBeenCalled();
  });

  it("keeps what arrived when the network is gone, and fetches only the rest next time", async () => {
    const { old, archive, parts, changedBytes } = fixture();
    const { options, newFile, partialFile } = await setup({ old, archive, parts });
    let budget = 128 * kib;
    const dying = connection((request) => {
      if (budget <= 0) throw new Error("net::ERR_INTERNET_DISCONNECTED");
      budget -= 32 * kib;
      return served(archive, request);
    });
    const tuning = { ...options.tuning, concurrency: 1, maxRequestBytes: 32 * kib, maxFailures: 3 };
    const failure = await transferUpdate({ ...options, connections: [dying], tuning }).catch(
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(UpdateConnectionLostError);
    expect((failure as Error).message).toBe("net::ERR_INTERNET_DISCONNECTED");
    expect(await exists(newFile)).toBe(false);
    expect(await exists(partialFile)).toBe(true);

    const server = connection((request) => served(archive, request));
    const progress = vi.fn();
    const result = await transferUpdate({
      ...options,
      connections: [server],
      tuning,
      onProgress: progress,
    });
    expect(await readFile(newFile)).toEqual(archive);
    expect(result.resumedBytes).toBe(128 * kib);
    expect(result.receivedBytes).toBe(changedBytes - 128 * kib);
    expect(progress.mock.calls[0]?.[0]).toMatchObject({ transferred: 128 * kib });
  });

  it("starts over when what an earlier attempt kept is damaged", async () => {
    const archive = randomBytes(128 * kib);
    const { options, newFile, partialFile } = await setup({ archive });
    await writeFile(partialFile, Buffer.alloc(archive.length));
    await writeFile(
      `${partialFile}.json`,
      JSON.stringify({ sha512: options.sha512, size: options.size, ranges: [[0, 64 * kib]] }),
    );
    const server = connection((request) => served(archive, request));
    const result = await transferUpdate({ ...options, connections: [server] });
    expect(await readFile(newFile)).toEqual(archive);
    expect(result).toMatchObject({ receivedBytes: archive.length, resumedBytes: 0 });
  });

  it.each([
    ["another update", { sha512: "other", size: 128 * kib, ranges: [[0, 64 * kib]] }],
    ["an unreadable journal", { ranges: "?" }],
  ])("ignores what is kept of %s", async (_name, journal) => {
    const archive = randomBytes(128 * kib);
    const { options, newFile, partialFile } = await setup({ archive });
    await writeFile(partialFile, Buffer.alloc(archive.length));
    await writeFile(`${partialFile}.json`, JSON.stringify(journal));
    const server = connection((request) => served(archive, request));
    const result = await transferUpdate({ ...options, connections: [server] });
    expect(await readFile(newFile)).toEqual(archive);
    expect(result.resumedBytes).toBe(0);
  });

  it("refuses an archive the feed does not name, and keeps none of it", async () => {
    const archive = randomBytes(64 * kib);
    const { options, newFile, partialFile } = await setup({ archive });
    const other = randomBytes(64 * kib);
    const server = connection((request) => served(other, request));
    await expect(transferUpdate({ ...options, connections: [server] })).rejects.toBeInstanceOf(
      UpdateChecksumError,
    );
    expect(await exists(newFile)).toBe(false);
    expect(await exists(partialFile)).toBe(false);
  });

  it.each([
    ["the whole file", 200],
    ["no such release", 404],
    ["ranges are not implemented", 501],
  ])("does not retry a server that answers: %s", async (_name, status) => {
    const archive = randomBytes(64 * kib);
    const { options } = await setup({ archive });
    const server = connection(() => refused(status));
    await expect(transferUpdate({ ...options, connections: [server] })).rejects.toBeInstanceOf(
      UpdateServerRefusedError,
    );
    expect(server.requests).toHaveLength(1);
  });

  it("refuses a reply for other bytes than it asked for", async () => {
    const archive = randomBytes(64 * kib);
    const { options } = await setup({ archive });
    const server = connection((request) => ({
      ...served(archive, request),
      header: () => "bytes 0-9/10",
    }));
    await expect(transferUpdate({ ...options, connections: [server] })).rejects.toBeInstanceOf(
      UpdateServerRefusedError,
    );
  });

  it("stops at once when cancelled, and keeps what arrived", async () => {
    const archive = randomBytes(128 * kib);
    const { options, newFile, partialFile } = await setup({ archive });
    const stop = new AbortController();
    const server = connection((request) =>
      served(
        archive,
        request,
        (async function* () {
          yield archive.subarray(0, 64 * kib);
          stop.abort(new Error("cancelled"));
          yield archive.subarray(64 * kib);
        })(),
      ),
    );
    await expect(
      transferUpdate({ ...options, connections: [server], signal: stop.signal }),
    ).rejects.toThrow("cancelled");
    expect(server.requests).toHaveLength(1);
    expect(await exists(newFile)).toBe(false);
    expect(JSON.parse(await readFile(`${partialFile}.json`, "utf8"))).toMatchObject({
      ranges: [[0, 64 * kib]],
    });
  });

  it("reports a local failure without asking the network again, and keeps nothing", async () => {
    const { archive, parts } = fixture();
    const { options } = await setup({ archive, parts });
    const server = connection((request) => served(archive, request));
    await expect(
      transferUpdate({
        ...options,
        oldFile: path.join(directory, "gone.zip"),
        connections: [server],
      }),
    ).rejects.toMatchObject({ code: "ENOENT" });
    // A full disk fails the same way, and what stayed here would keep it full.
    expect(await readdir(directory)).not.toContain(path.basename(options.partialFile));
  });

  it("waits for antivirus to let go of the finished archive", async () => {
    const { old, archive, parts } = fixture();
    const { options, newFile } = await setup({ old, archive, parts });
    const server = connection((request) => served(archive, request));
    const busy = () => Promise.reject(Object.assign(new Error("busy"), { code: "EBUSY" }));
    renaming.archive.mockImplementationOnce(busy).mockImplementationOnce(busy);
    await transferUpdate({ ...options, connections: [server] });
    expect(renaming.archive).toHaveBeenCalledTimes(3);
    expect(await readFile(newFile)).toEqual(archive);
  });
});

describe("planning", () => {
  it("places each copy where the new archive needs it", () => {
    expect(
      planUpdateTransfer([
        { from: "old", start: 50, end: 60 },
        { from: "server", start: 10, end: 30 },
        { from: "old", start: 0, end: 5 },
      ]),
    ).toEqual({
      copies: [
        { start: 50, end: 60, target: 0 },
        { start: 0, end: 5, target: 30 },
      ],
      fetches: [{ start: 10, end: 30 }],
      end: 35,
    });
    expect(() => planUpdateTransfer([{ from: "server", start: 1, end: 2 }])).toThrow(
      "out of order",
    );
  });

  it("takes held ranges out of wanted ones", () => {
    const wanted = [
      { start: 0, end: 10 },
      { start: 20, end: 30 },
    ];
    expect(subtractRanges(wanted, [])).toEqual(wanted);
    expect(subtractRanges(wanted, [{ start: 0, end: 30 }])).toEqual([]);
    expect(
      subtractRanges(wanted, [
        { start: 2, end: 4 },
        { start: 8, end: 22 },
        { start: 29, end: 40 },
      ]),
    ).toEqual([
      { start: 0, end: 2 },
      { start: 4, end: 8 },
      { start: 22, end: 29 },
    ]);
  });
});
