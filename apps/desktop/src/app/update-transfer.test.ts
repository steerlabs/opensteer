import { createHash, randomBytes } from "node:crypto";
import { access, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  UpdateChecksumError,
  UpdateConnectionLostError,
  UpdateServerRefusedError,
  fetchUpdateMap,
  planUpdateTransfer,
  subtractRanges,
  transferUpdate,
  type UpdateConnection,
  type UpdatePart,
  type UpdateTransferOptions,
} from "./update-transfer.js";

const renaming = vi.hoisted(() => ({ archive: vi.fn<() => Promise<void>>() }));
const reading = vi.hoisted(() => ({ done: vi.fn<() => void>() }));
const writing = vi.hoisted(() => ({
  archive: vi.fn<(position: number) => Promise<void>>(),
  underWay: 0,
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...original,
    rename: async (from: string, to: string) => {
      if (!to.endsWith(".json")) await renaming.archive();
      return original.rename(from, to);
    },
    open: async (...parameters: Parameters<typeof original.open>) => {
      const file = await original.open(...parameters);
      const read = file.read.bind(file) as (...input: unknown[]) => Promise<never>;
      const write = file.write.bind(file) as (...input: unknown[]) => Promise<never>;
      return Object.assign(file, {
        write: async (...input: unknown[]) => {
          writing.underWay += 1;
          try {
            await writing.archive(input[3] as number);
            return await write(...input);
          } finally {
            writing.underWay -= 1;
          }
        },
        read: async (...input: unknown[]) => {
          const result = await read(...input);
          reading.done();
          return result;
        },
      });
    },
  };
});

const kib = 1024;
const release = "https://github.test/releases/download/v2/Opensteer.zip";
const asset = "https://assets.test/signed?token=1";
interface OpenRequest {
  readonly url: string;
  readonly start: number;
  readonly end: number;
  readonly signal: AbortSignal;
}
type Reply = Awaited<ReturnType<UpdateConnection["open"]>>;

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "opensteer-update-transfer-"));
});
afterEach(async () => {
  vi.useRealTimers();
  renaming.archive.mockReset();
  reading.done.mockReset();
  writing.archive.mockReset();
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
    open: async ({ url, range, signal }) => {
      const request = { url, start: range?.start ?? 0, end: range?.end ?? Infinity, signal };
      requests.push(request);
      return open(request);
    },
  } satisfies UpdateConnection & Record<string, unknown>;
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

  it("leaves a server alone for as long as it asks, with every worker", async () => {
    const archive = randomBytes(256 * kib);
    const { options, newFile } = await setup({ archive });
    let askedToWaitAt = 0;
    const during: number[] = [];
    const server = connection((request) => {
      if (request.start > 0 && askedToWaitAt === 0) {
        askedToWaitAt = Date.now();
        return refused(429, { "retry-after": "0.4" });
      }
      if (askedToWaitAt > 0 && Date.now() - askedToWaitAt < 350) during.push(request.start);
      return served(archive, request);
    });
    await transferUpdate({
      ...options,
      connections: [server],
      tuning: { ...options.tuning, concurrency: 2, maxRequestBytes: 32 * kib },
    });
    expect(await readFile(newFile)).toEqual(archive);
    // The other worker's request may already have been on its way.
    expect(during.length).toBeLessThanOrEqual(1);
  });

  it("rests as asked before it gives up, for whatever is tried instead", async () => {
    const archive = randomBytes(64 * kib);
    const { options } = await setup({ archive });
    const asked: number[] = [];
    const server = connection(() => {
      asked.push(Date.now());
      return refused(429, { "retry-after": "0.2" });
    });
    await expect(
      transferUpdate({
        ...options,
        connections: [server],
        tuning: { ...options.tuning, maxFailures: 2 },
      }),
    ).rejects.toMatchObject({ name: "UpdateConnectionLostError", progressed: false });
    expect(asked).toHaveLength(2);
    expect(Date.now() - asked[1]!).toBeGreaterThanOrEqual(190);
  });

  it("gives up on replies that each bring next to nothing", async () => {
    const archive = randomBytes(256 * kib);
    const { options } = await setup({ archive });
    const server = connection((request) =>
      served(archive, request, chunks(archive.subarray(request.start, request.start + 1))),
    );
    await expect(
      transferUpdate({
        ...options,
        connections: [server],
        tuning: { ...options.tuning, maxRequestBytes: 32 * kib },
      }),
    ).rejects.toMatchObject({ name: "UpdateConnectionLostError", progressed: false });
    expect(server.requests.length).toBeLessThan(18 * 14);
  });

  // What got nowhere is tried another way, from the start; what progressed is kept and resumed.
  it.each([
    { size: 35_000, received: 17_499, progressed: false },
    { size: 35_000, received: 17_500, progressed: true },
    { size: 4096 * kib, received: 896 * kib - 1, progressed: false },
    { size: 4096 * kib, received: 896 * kib, progressed: true },
  ])("got $received of $size bytes: progressed is $progressed", async (attempt) => {
    const archive = randomBytes(attempt.size);
    const { options } = await setup({ archive });
    let first = true;
    // The other workers fail once the first has all it gets, not while it is still reading.
    const delivered = Promise.withResolvers<void>();
    const server = connection(async (request) => {
      if (!first) {
        await delivered.promise;
        throw new Error("net::ERR_INTERNET_DISCONNECTED");
      }
      first = false;
      const body = async function* () {
        yield* chunks(archive.subarray(0, attempt.received));
        delivered.resolve();
      };
      return served(archive, request, body());
    });
    await expect(transferUpdate({ ...options, connections: [server] })).rejects.toMatchObject({
      name: "UpdateConnectionLostError",
      progressed: attempt.progressed,
    });
  });

  it("keeps what one worker was still writing when another failed", async () => {
    const archive = randomBytes(64 * kib);
    const { options, partialFile } = await setup({ archive });
    const server = connection(async (request) => {
      if (request.start === 0) return served(archive, request);
      await vi.waitFor(() => expect(writing.archive).toHaveBeenCalled());
      return refused(200);
    });
    writing.archive.mockImplementation(() =>
      vi.waitFor(() => expect(server.requests[0]!.signal.aborted).toBe(true)),
    );
    await expect(
      transferUpdate({
        ...options,
        connections: [server],
        tuning: { ...options.tuning, concurrency: 2, maxRequestBytes: 32 * kib },
      }),
    ).rejects.toBeInstanceOf(UpdateServerRefusedError);
    expect(JSON.parse(await readFile(`${partialFile}.json`, "utf8"))).toMatchObject({
      ranges: [[0, 16 * kib]],
    });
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

  /**
   * Runs a transfer on a clock of its own, half a second at a time. It stands still while the disk
   * works: that takes the machine's own time, and must not pass for a server that went silent.
   */
  async function onFastClock<T>(start: () => Promise<T>, tick = () => undefined as void) {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    let running = true;
    const result = start().finally(() => {
      running = false;
    });
    result.catch(() => undefined);
    while (running) {
      await new Promise((resolve) => setTimeout(resolve, 1));
      if (writing.underWay > 0) continue;
      await vi.advanceTimersByTimeAsync(500);
      tick();
    }
    return result;
  }

  it("replaces a connection that goes silent", async () => {
    const archive = randomBytes(64 * kib);
    const { options, newFile } = await setup({ archive });
    const silent = connection(
      ({ signal }) =>
        new Promise<Reply>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason as Error), { once: true });
        }),
    );
    const steady = connection((request) => served(archive, request));
    await onFastClock(() => transferUpdate({ ...options, connections: [silent, steady] }));
    expect(await readFile(newFile)).toEqual(archive);
    expect(silent.reset).toHaveBeenCalledOnce();
    expect(steady.reset).not.toHaveBeenCalled();
  });

  it("waits longer each time for a link that is only slow, whichever connection it is on", async () => {
    const archive = randomBytes(64 * kib);
    const { options, newFile } = await setup({ archive });
    const waits: number[] = [];
    // Its first byte takes 25 seconds, every time.
    let answer = () => undefined as void;
    const slow = connection(
      (request) =>
        new Promise<Reply>((resolve, reject) => {
          const openedAt = Date.now();
          request.signal.addEventListener("abort", () => {
            waits.push(Math.round((Date.now() - openedAt) / 5_000) * 5);
            reject(request.signal.reason as Error);
          });
          answer = () => {
            if (Date.now() - openedAt >= 25_000) resolve(served(archive, request));
          };
        }),
    );
    const connections = Array.from({ length: 6 }, () => slow);
    await onFastClock(
      () => transferUpdate({ ...options, connections }),
      () => answer(),
    );
    expect(await readFile(newFile)).toEqual(archive);
    expect(slow.reset).toHaveBeenCalledTimes(3);
    expect(waits.slice(0, 3)).toEqual([5, 10, 20]);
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

  it("publishes nothing once cancelled, even with the checksum already read", async () => {
    const archive = randomBytes(64 * kib);
    const { options, newFile, partialFile } = await setup({ archive });
    const server = connection((request) => served(archive, request));
    const stop = new AbortController();
    reading.done.mockImplementation(() => stop.abort(new Error("cancelled")));
    await expect(
      transferUpdate({ ...options, connections: [server], signal: stop.signal }),
    ).rejects.toThrow("cancelled");
    expect(renaming.archive).not.toHaveBeenCalled();
    expect(await exists(newFile)).toBe(false);
    expect(await exists(partialFile)).toBe(true);
  });

  it("can be cancelled while antivirus holds the finished archive", async () => {
    const archive = randomBytes(64 * kib);
    const { options, newFile, partialFile } = await setup({ archive });
    const server = connection((request) => served(archive, request));
    const stop = new AbortController();
    renaming.archive.mockImplementation(() => {
      stop.abort(new Error("cancelled"));
      return Promise.reject(Object.assign(new Error("busy"), { code: "EBUSY" }));
    });
    await expect(
      transferUpdate({ ...options, connections: [server], signal: stop.signal }),
    ).rejects.toThrow("cancelled");
    expect(renaming.archive).toHaveBeenCalledOnce();
    expect(await exists(newFile)).toBe(false);
    expect(await exists(partialFile)).toBe(true);
  });
});

describe("fetchUpdateMap", () => {
  const map = randomBytes(40 * kib);
  const whole = (): Reply => ({ ...refused(200), body: chunks(map) });
  const tuning = { retryBaseMs: 0 };
  const { signal } = new AbortController();

  it("asks again on another connection, for a whole file or part of one", async () => {
    const flaky = connection(() => {
      throw new Error("net::ERR_CONNECTION_RESET");
    });
    const steady = connection(whole);
    const connections = [flaky, steady];
    expect(await fetchUpdateMap({ url: release, connections, signal, tuning })).toEqual(map);

    const replies = [
      (request: OpenRequest) => served(map, request, chunks(map.subarray(10, 15))),
      (request: OpenRequest) => served(map, request),
    ];
    const server = connection((request) => replies.shift()!(request));
    expect(
      await fetchUpdateMap({
        url: release,
        range: { start: 10, end: 20 },
        connections: [server],
        signal,
        tuning,
      }),
    ).toEqual(map.subarray(10, 20));
    expect(server.requests).toHaveLength(2);
  });

  it("does not ask again for one the release does not have", async () => {
    const server = connection(() => refused(404));
    await expect(
      fetchUpdateMap({ url: release, connections: [server], signal, tuning }),
    ).rejects.toBeInstanceOf(UpdateServerRefusedError);
    expect(server.requests).toHaveLength(1);
  });

  it("keeps a reply that is no map out of memory", async () => {
    let sent = 0;
    const endless = async function* () {
      for (;;) {
        sent += 1024 * kib;
        yield new Uint8Array(1024 * kib);
      }
    };
    const whole = connection(() => ({ ...refused(200), body: endless() }));
    await expect(
      fetchUpdateMap({ url: release, connections: [whole], signal, tuning }),
    ).rejects.toBeInstanceOf(UpdateServerRefusedError);
    expect(sent).toBe(65 * 1024 * kib);

    sent = 0;
    const range = { start: 0, end: 10 };
    const ranged = connection((request) => served(map, request, endless()));
    await expect(
      fetchUpdateMap({ url: release, range, connections: [ranged], signal, tuning }),
    ).rejects.toBeInstanceOf(UpdateServerRefusedError);
    expect(sent).toBe(1024 * kib);
  });

  it("gives up as a lost connection, which an attempt later may find again", async () => {
    const server = connection(() => refused(503));
    await expect(
      fetchUpdateMap({ url: release, connections: [server], signal, tuning }),
    ).rejects.toBeInstanceOf(UpdateConnectionLostError);
    expect(server.requests).toHaveLength(6);
  });

  it("ends a request that goes silent before it opens another", async () => {
    const silent = connection(
      (request) =>
        new Promise<Reply>((_resolve, reject) => {
          request.signal.addEventListener("abort", () => reject(request.signal.reason as Error));
        }),
    );
    const steady = connection((request) => {
      expect(silent.requests[0]!.signal.aborted).toBe(true);
      expect(request.signal.aborted).toBe(false);
      return whole();
    });
    expect(
      await fetchUpdateMap({
        url: release,
        connections: [silent, steady],
        signal,
        tuning: { ...tuning, silentMs: 20 },
      }),
    ).toEqual(map);
    expect(silent.reset).toHaveBeenCalledOnce();
  });

  it("gives the headers and the first bytes of a slow reply the same patience each", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const later = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const slow = connection(async () => {
      await later(4_000);
      const body = async function* () {
        await later(4_000);
        yield map;
      };
      return { ...refused(200), body: body() };
    });
    const fetched = fetchUpdateMap({ url: release, connections: [slow], signal });
    await vi.advanceTimersByTimeAsync(8_000);
    expect(await fetched).toEqual(map);
    expect(slow.reset).not.toHaveBeenCalled();
  });

  it("stops waiting to ask again when cancelled", async () => {
    const stop = new AbortController();
    const server = connection(() => {
      setTimeout(() => stop.abort(new Error("cancelled")), 5);
      return refused(503, { "retry-after": "60" });
    });
    await expect(
      fetchUpdateMap({ url: release, connections: [server], signal: stop.signal, tuning }),
    ).rejects.toThrow("cancelled");
    expect(server.requests).toHaveLength(1);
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
