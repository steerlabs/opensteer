import { createHash } from "node:crypto";
import { open, readFile, rename, rm, writeFile, type FileHandle } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";

/** Where the new archive's bytes come from, in the order they appear in it. */
export interface UpdatePart {
  /** `old`: offsets into the previous archive. `server`: offsets into the new one. */
  readonly from: "old" | "server";
  readonly start: number;
  /** Exclusive. */
  readonly end: number;
}

export interface UpdateRangeReply {
  readonly status: number;
  header(name: string): string | undefined;
  /** The address that answered, after redirects. */
  readonly url: string;
  readonly body: AsyncIterable<Uint8Array>;
}

/** One network connection the transfer spreads its requests over. */
export interface UpdateConnection {
  open(request: {
    readonly url: string;
    readonly start: number;
    /** Exclusive. */
    readonly end: number;
    readonly headers?: Readonly<Record<string, number | string | readonly string[] | undefined>>;
    readonly signal: AbortSignal;
  }): Promise<UpdateRangeReply>;
  /** Drops sockets that went silent, so the next request opens a new one. */
  reset(): void;
}

export interface UpdateTransferProgress {
  readonly total: number;
  readonly delta: number;
  readonly transferred: number;
  readonly percent: number;
  readonly bytesPerSecond: number;
}

export interface UpdateTransferOptions {
  readonly url: string;
  /** Every byte of the new archive but its `tail`; one `server` part downloads all of it. */
  readonly parts: readonly UpdatePart[];
  readonly size: number;
  /** Base64, as the update feed publishes it. */
  readonly sha512: string;
  /** The previous archive, which `old` parts read. */
  readonly oldFile?: string;
  readonly newFile: string;
  /** Bytes already in hand that end the archive, such as an embedded block map. */
  readonly tail?: Uint8Array;
  /** Keeps what has arrived here, so a transfer that stops continues where it was. */
  readonly partialFile: string;
  readonly connections: readonly UpdateConnection[];
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: UpdateTransferProgress) => void;
  readonly tuning?: Partial<UpdateTransferTuning>;
}

export interface UpdateTransferTuning {
  /** Requests in flight over all connections. */
  readonly concurrency: number;
  /** Small enough that no connection is left finishing a long request alone. */
  readonly maxRequestBytes: number;
  /** A connection that delivers nothing for this long is replaced. */
  readonly silentMs: number;
  /** Failures in a row, with no byte arriving anywhere, before the transfer stops. */
  readonly maxFailures: number;
  readonly retryBaseMs: number;
  readonly retryMaxMs: number;
}

export const updateTransferTuning: UpdateTransferTuning = {
  concurrency: 18,
  maxRequestBytes: 2 * 1024 * 1024,
  silentMs: 30_000,
  maxFailures: 14,
  retryBaseMs: 250,
  retryMaxMs: 15_000,
};

/** A server that answers a range request with the whole file, or no file: retrying cannot help. */
export class UpdateServerRefusedError extends Error {
  readonly statusCode: number;
  constructor(statusCode: number) {
    super(`The update server refused a range request (HTTP ${statusCode}).`);
    this.name = "UpdateServerRefusedError";
    this.statusCode = statusCode;
  }
}

/** The assembled archive is not the one the feed names. */
export class UpdateChecksumError extends Error {
  readonly code = "ERR_CHECKSUM_MISMATCH";
  constructor() {
    super("sha512 checksum mismatch");
    this.name = "UpdateChecksumError";
  }
}

/** No byte arrived over many tries. What did arrive is kept, so a later attempt continues. */
export class UpdateConnectionLostError extends Error {
  /** What this attempt received, and what it and earlier ones left in the partial file. */
  readonly receivedBytes: number;
  readonly heldBytes: number;
  constructor(cause: unknown, bytes = { received: 0, held: 0 }) {
    // The cause names the network failure the log records, such as `net::ERR_NETWORK_CHANGED`.
    super(cause instanceof Error ? cause.message : "The update server could not be reached.", {
      cause,
    });
    this.name = "UpdateConnectionLostError";
    this.receivedBytes = bytes.received;
    this.heldBytes = bytes.held;
  }
}

interface Range {
  readonly start: number;
  readonly end: number;
}

interface Copy extends Range {
  /** Where the bytes go in the new archive. */
  readonly target: number;
}

/** Splits the archive into local copies and the ranges to fetch, in archive order. */
export function planUpdateTransfer(parts: readonly UpdatePart[]): {
  readonly copies: readonly Copy[];
  readonly fetches: readonly Range[];
  readonly end: number;
} {
  const copies: Copy[] = [];
  const fetches: Range[] = [];
  let target = 0;
  for (const { from, start, end } of parts) {
    if (from === "old") copies.push({ start, end, target });
    else if (start === target) fetches.push({ start, end });
    else throw new Error("Update parts are out of order.");
    target += end - start;
  }
  return { copies, fetches, end: target };
}

/** What is left of `wanted` once `held` is taken out; both sorted and without overlaps. */
export function subtractRanges(wanted: readonly Range[], held: readonly Range[]): Range[] {
  const left: Range[] = [];
  for (const range of wanted) {
    let start = range.start;
    for (const have of held) {
      if (have.end <= start) continue;
      if (have.start >= range.end) break;
      if (have.start > start) left.push({ start, end: have.start });
      start = have.end;
      if (start >= range.end) break;
    }
    if (start < range.end) left.push({ start, end: range.end });
  }
  return left;
}

/** Sorted, disjoint ranges that grow as bytes arrive. */
class RangeSet {
  readonly #ranges: { start: number; end: number }[] = [];

  constructor(ranges: Iterable<Range> = []) {
    for (const range of ranges) this.add(range.start, range.end);
  }

  add(start: number, end: number): void {
    if (end <= start) return;
    let index = 0;
    let high = this.#ranges.length;
    while (index < high) {
      const middle = (index + high) >>> 1;
      if (this.#ranges[middle]!.end < start) index = middle + 1;
      else high = middle;
    }
    let merged = 0;
    let from = start;
    let to = end;
    for (let next = index; this.#ranges[next] && this.#ranges[next]!.start <= to; next += 1) {
      from = Math.min(from, this.#ranges[next]!.start);
      to = Math.max(to, this.#ranges[next]!.end);
      merged += 1;
    }
    this.#ranges.splice(index, merged, { start: from, end: to });
  }

  list(): readonly Range[] {
    return this.#ranges;
  }
}

const PartialSchema = z.object({
  sha512: z.string(),
  size: z.number().int().positive(),
  ranges: z.array(
    z.tuple([z.number().int().nonnegative(), z.number().int().nonnegative()]).readonly(),
  ),
});

const partialJournal = (partialFile: string) => `${partialFile}.json`;

export async function discardPartialUpdate(partialFile: string): Promise<void> {
  // The journal first: without it the archive beside it is never trusted.
  await rm(partialJournal(partialFile), { force: true });
  await rm(partialFile, { force: true });
}

async function openPartial(
  options: Pick<UpdateTransferOptions, "partialFile" | "sha512" | "size">,
): Promise<{ readonly file: FileHandle; readonly held: RangeSet }> {
  try {
    const journal = PartialSchema.parse(
      JSON.parse(await readFile(partialJournal(options.partialFile), "utf8")),
    );
    if (journal.sha512 === options.sha512 && journal.size === options.size) {
      const file = await open(options.partialFile, "r+");
      if ((await file.stat()).size === options.size)
        return {
          file,
          held: new RangeSet(
            journal.ranges
              .filter(([start, end]) => start < end && end <= options.size)
              .map(([start, end]) => ({ start, end })),
          ),
        };
      await file.close();
    }
  } catch {
    // No earlier transfer, or one that cannot be read: start over.
  }
  await discardPartialUpdate(options.partialFile);
  const file = await open(options.partialFile, "w+", 0o600);
  try {
    await file.truncate(options.size);
  } catch (error) {
    await file.close();
    throw error;
  }
  return { file, held: new RangeSet() };
}

const copyBufferBytes = 4 * 1024 * 1024;

async function copyFromOld(
  oldFile: string,
  copies: readonly Copy[],
  file: FileHandle,
  signal: AbortSignal,
): Promise<void> {
  const old = await open(oldFile, "r");
  try {
    const buffer = Buffer.allocUnsafe(copyBufferBytes);
    for (const copy of copies) {
      let done = 0;
      const length = copy.end - copy.start;
      while (done < length) {
        signal.throwIfAborted();
        const { bytesRead } = await old.read(
          buffer,
          0,
          Math.min(buffer.length, length - done),
          copy.start + done,
        );
        if (bytesRead === 0)
          throw new Error("The previous update archive is shorter than its map.");
        await writeAll(file, buffer.subarray(0, bytesRead), copy.target + done);
        done += bytesRead;
      }
    }
  } finally {
    await old.close();
  }
}

async function writeAll(file: FileHandle, bytes: Uint8Array, position: number): Promise<void> {
  let written = 0;
  while (written < bytes.byteLength) {
    const result = await file.write(bytes, written, bytes.byteLength - written, position + written);
    written += result.bytesWritten;
  }
}

/** Antivirus and indexers on Windows hold a file for a moment after it closes. */
async function renameWhenFree(from: string, to: string, retryMs: number): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await rename(from, to);
    } catch (error) {
      const { code = "" } = error as NodeJS.ErrnoException;
      if (attempt === 60 || !["EACCES", "EBUSY", "EPERM"].includes(code)) throw error;
      await delay(retryMs);
    }
  }
}

async function sha512Of(file: FileHandle, size: number, signal: AbortSignal): Promise<string> {
  const hash = createHash("sha512");
  const buffer = Buffer.allocUnsafe(copyBufferBytes);
  for (let position = 0; position < size;) {
    signal.throwIfAborted();
    const { bytesRead } = await file.read(buffer, 0, buffer.length, position);
    if (bytesRead === 0) break;
    hash.update(buffer.subarray(0, bytesRead));
    position += bytesRead;
  }
  return hash.digest("base64");
}

/**
 * Builds the new archive from the previous one and the server's changed ranges, then checks it
 * against the feed's SHA-512.
 *
 * Requests run side by side, so a slow round trip delays one range and not every range after it.
 * A request that drops continues from its last byte, on any connection, and what arrived stays in
 * `partialFile` for the next attempt when the transfer stops altogether.
 */
export async function transferUpdate(options: UpdateTransferOptions): Promise<UpdateTransferred> {
  const plan = planUpdateTransfer(options.parts);
  if (plan.end + (options.tail?.byteLength ?? 0) !== options.size)
    throw new Error("The update's parts do not add up to its size.");
  if (plan.copies.length > 0 && !options.oldFile)
    throw new Error("The previous update archive is missing.");
  const first = await attemptTransfer(options, plan);
  if (first.verified) return first;
  // Ranges kept from an earlier run can be damaged by a crash; without them there is no doubt.
  if (first.resumedBytes > 0) {
    const fresh = await attemptTransfer(options, plan);
    if (fresh.verified) return fresh;
  }
  throw new UpdateChecksumError();
}

export interface UpdateTransferred {
  readonly receivedBytes: number;
  /** Fetched by an earlier attempt that stopped. */
  readonly resumedBytes: number;
}

async function attemptTransfer(
  options: UpdateTransferOptions,
  plan: ReturnType<typeof planUpdateTransfer>,
): Promise<UpdateTransferred & { readonly verified: boolean }> {
  const stop = new AbortController();
  const cancel = () => stop.abort(options.signal?.reason);
  if (options.signal?.aborted) cancel();
  options.signal?.addEventListener("abort", cancel, { once: true });
  const tuning = { ...updateTransferTuning, ...options.tuning };
  const { retryBaseMs } = tuning;
  try {
    stop.signal.throwIfAborted();
    const { file, held } = await openPartial(options);
    let verified: boolean;
    let fetcher: RangeFetcher;
    try {
      fetcher = new RangeFetcher({ ...options, tuning, file, held, stop }, plan.fetches);
      const work = [
        fetcher.run(),
        plan.copies.length > 0
          ? copyFromOld(options.oldFile!, plan.copies, file, stop.signal)
          : Promise.resolve(),
      ];
      try {
        await Promise.all(work);
      } catch (error) {
        // Whichever failed first stops the other, and nothing writes to the file after this.
        stop.abort(error);
        await Promise.allSettled(work);
        await fetcher.saveJournal().catch(() => undefined);
        throw error;
      }
      if (options.tail) await writeAll(file, options.tail, plan.end);
      verified = (await sha512Of(file, options.size, stop.signal)) === options.sha512;
    } finally {
      await file.close();
    }
    if (verified) {
      await renameWhenFree(options.partialFile, options.newFile, retryBaseMs);
      // Without the archive it describes, a journal left behind is never trusted.
      await rm(partialJournal(options.partialFile), { force: true }).catch(() => undefined);
    } else {
      // Nothing says which bytes are wrong, so none of them can seed another attempt.
      await discardPartialUpdate(options.partialFile);
    }
    return { verified, receivedBytes: fetcher.received, resumedBytes: fetcher.resumed };
  } catch (error) {
    // A lost network leaves bytes worth keeping. A local failure does not: on a full disk, what is
    // kept here is the space everything else on the computer now lacks.
    const resumable =
      options.signal?.aborted ||
      error instanceof UpdateConnectionLostError ||
      error instanceof UpdateServerRefusedError;
    if (!resumable) await discardPartialUpdate(options.partialFile).catch(() => undefined);
    throw error;
  } finally {
    options.signal?.removeEventListener("abort", cancel);
  }
}

/** One request's worth of bytes; a retry starts from `position`. */
interface Segment {
  position: number;
  readonly end: number;
}

interface ConnectionState {
  readonly connection: UpdateConnection;
  readonly requests: Set<AbortController>;
  lastByteAt: number;
}

const journalIntervalMs = 1_000;
const progressIntervalMs = 250;
const maxRetryAfterMs = 60_000;

/** A failed request, and how long the server asked to be left alone. */
class RetryableError extends Error {
  readonly retryAfterMs: number;
  constructor(message: string, retryAfterMs = 0) {
    super(message);
    this.name = "RetryableError";
    this.retryAfterMs = retryAfterMs;
  }
}

interface RangeFetcherOptions extends UpdateTransferOptions {
  readonly tuning: UpdateTransferTuning;
  readonly file: FileHandle;
  readonly held: RangeSet;
  readonly stop: AbortController;
}

class RangeFetcher {
  readonly #options: RangeFetcherOptions;
  readonly #queue: Segment[] = [];
  readonly #connections: readonly ConnectionState[];
  readonly #total: number;
  /** The signed address the server redirected to; it can expire, so `url` stays the authority. */
  #resolvedUrl: string | null = null;
  #transferred: number;
  readonly resumed: number;
  /** Bytes this attempt received, which is what its speed is measured over. */
  #received = 0;
  #reported = 0;
  #reportedAt = 0;
  #startedAt = 0;
  #journaledAt = 0;
  #journaling: Promise<void> = Promise.resolve();

  constructor(options: RangeFetcherOptions, fetches: readonly Range[]) {
    this.#options = options;
    this.#connections = options.connections.map((connection) => ({
      connection,
      requests: new Set(),
      lastByteAt: 0,
    }));
    this.#total = fetches.reduce((sum, range) => sum + range.end - range.start, 0);
    const missing = subtractRanges(fetches, options.held.list());
    this.#transferred =
      this.#total - missing.reduce((sum, range) => sum + range.end - range.start, 0);
    this.resumed = this.#transferred;
    this.#reported = this.#transferred;
    for (const range of missing)
      for (let start = range.start; start < range.end; start += options.tuning.maxRequestBytes)
        this.#queue.push({
          position: start,
          end: Math.min(range.end, start + options.tuning.maxRequestBytes),
        });
    // Largest first, so the last requests to finish are short ones.
    this.#queue.sort((a, b) => b.end - b.position - (a.end - a.position));
  }

  get received(): number {
    return this.#received;
  }

  async run(): Promise<void> {
    if (this.#queue.length === 0) return;
    this.#startedAt = Date.now();
    this.#report(true);
    const watchdog = setInterval(
      () => this.#replaceSilentConnections(),
      Math.max(50, this.#options.tuning.silentMs / 6),
    );
    watchdog.unref?.();
    try {
      // The first reply says where the archive lives; the rest skip that redirect.
      let answered!: () => void;
      const located = new Promise<void>((resolve) => {
        answered = resolve;
      });
      const first = this.#work(0, answered).finally(answered);
      const rest = located.then(() =>
        Promise.all(
          Array.from({ length: this.#options.tuning.concurrency - 1 }, (_, index) =>
            this.#work(index + 1),
          ),
        ),
      );
      await Promise.all([first, rest]);
      this.#report(true);
    } finally {
      clearInterval(watchdog);
      await this.#journaling;
    }
  }

  async #work(index: number, onAnswer?: () => void): Promise<void> {
    let failures = 0;
    let receivedAtFailure = -1;
    // A worker that fails moves to the next connection, so one bad path cannot hold a range.
    let lane = index;
    for (;;) {
      this.#options.stop.signal.throwIfAborted();
      const segment = this.#queue.shift();
      if (!segment) return;
      try {
        await this.#fetch(this.#connections[lane % this.#connections.length]!, segment, onAnswer);
      } catch (error) {
        // Also a failed write, which stopped the transfer: another request cannot fix the disk.
        this.#options.stop.signal.throwIfAborted();
        if (error instanceof UpdateServerRefusedError) {
          this.#options.stop.abort(error);
          throw error;
        }
        if (segment.position < segment.end) this.#queue.unshift(segment);
        failures = this.#received === receivedAtFailure ? failures + 1 : 1;
        receivedAtFailure = this.#received;
        if (failures >= this.#options.tuning.maxFailures) {
          const lost = new UpdateConnectionLostError(error, {
            received: this.#received,
            held: this.#transferred,
          });
          this.#options.stop.abort(lost);
          throw lost;
        }
        lane += 1;
        await this.#pause(failures, error instanceof RetryableError ? error.retryAfterMs : 0);
      }
    }
  }

  async #fetch(lane: ConnectionState, segment: Segment, onAnswer?: () => void): Promise<void> {
    const request = new AbortController();
    const stopRequest = () => request.abort(this.#options.stop.signal.reason);
    this.#options.stop.signal.addEventListener("abort", stopRequest, { once: true });
    if (lane.requests.size === 0) lane.lastByteAt = Date.now();
    lane.requests.add(request);
    const requestedUrl = this.#resolvedUrl ?? this.#options.url;
    const { position: start, end } = segment;
    try {
      const reply = await lane.connection.open({
        url: requestedUrl,
        start,
        end,
        signal: request.signal,
      });
      lane.lastByteAt = Date.now();
      this.#accept(reply, requestedUrl, start);
      onAnswer?.();
      for await (const chunk of reply.body) {
        request.signal.throwIfAborted();
        lane.lastByteAt = Date.now();
        const wanted = Math.min(chunk.byteLength, segment.end - segment.position);
        if (wanted > 0) {
          const position = segment.position;
          try {
            await writeAll(this.#options.file, chunk.subarray(0, wanted), position);
          } catch (error) {
            this.#options.stop.abort(error);
            throw error;
          }
          segment.position += wanted;
          this.#options.held.add(position, position + wanted);
          this.#received += wanted;
          this.#transferred += wanted;
          this.#report(false);
          this.#journalSoon();
        }
        if (segment.position >= segment.end) return;
      }
      if (segment.position < segment.end)
        throw new RetryableError("The update server ended a range early.");
    } finally {
      this.#options.stop.signal.removeEventListener("abort", stopRequest);
      lane.requests.delete(request);
      request.abort();
    }
  }

  #accept(reply: UpdateRangeReply, requestedUrl: string, start: number): void {
    const { status } = reply;
    if (status === 206) {
      const range = /^bytes (\d+)-\d+\/(\d+|\*)$/u.exec(reply.header("content-range") ?? "");
      if (
        !range ||
        Number(range[1]) !== start ||
        (range[2] !== "*" && Number(range[2]) !== this.#options.size)
      )
        throw new UpdateServerRefusedError(status);
      this.#resolvedUrl = reply.url;
      return;
    }
    if (status === 408 || status === 425 || status === 429 || status >= 500) {
      if (status === 501) throw new UpdateServerRefusedError(status);
      throw new RetryableError(
        `The update server is busy (HTTP ${status}).`,
        retryAfterMs(reply.header("retry-after")),
      );
    }
    // A signed address that expired: ask the release for a new one.
    if (status >= 400 && requestedUrl !== this.#options.url) {
      if (this.#resolvedUrl === requestedUrl) this.#resolvedUrl = null;
      throw new RetryableError(`The update's address expired (HTTP ${status}).`);
    }
    throw new UpdateServerRefusedError(status);
  }

  #replaceSilentConnections(): void {
    const now = Date.now();
    for (const lane of this.#connections) {
      // Judged per connection: one request may rightly wait while its neighbors fill the link.
      if (lane.requests.size === 0 || now - lane.lastByteAt < this.#options.tuning.silentMs)
        continue;
      lane.lastByteAt = now;
      const silent = new RetryableError("The update server stopped responding.");
      for (const request of lane.requests) request.abort(silent);
      lane.connection.reset();
    }
  }

  async #pause(failures: number, serverMs: number): Promise<void> {
    const { retryBaseMs, retryMaxMs } = this.#options.tuning;
    const backoff = Math.min(retryMaxMs, retryBaseMs * 2 ** (failures - 1));
    // Jitter keeps the workers of a dropped connection from all returning at once.
    const delay = Math.max(serverMs, backoff * (0.5 + Math.random() / 2));
    const { signal } = this.#options.stop;
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, delay);
      signal.addEventListener("abort", done, { once: true });
    });
  }

  #report(force: boolean): void {
    const now = Date.now();
    if (!this.#options.onProgress || (!force && now - this.#reportedAt < progressIntervalMs))
      return;
    this.#reportedAt = now;
    const delta = this.#transferred - this.#reported;
    this.#reported = this.#transferred;
    this.#options.onProgress({
      total: this.#total,
      delta,
      transferred: this.#transferred,
      percent: (this.#transferred / this.#total) * 100,
      bytesPerSecond: Math.round(this.#received / Math.max(0.001, (now - this.#startedAt) / 1000)),
    });
  }

  #journalSoon(): void {
    const now = Date.now();
    if (now - this.#journaledAt < journalIntervalMs) return;
    this.#journaledAt = now;
    void this.saveJournal().catch(() => undefined);
  }

  /** Records only ranges already written; the checksum still judges the finished archive. */
  saveJournal(): Promise<void> {
    const { partialFile, sha512, size, held } = this.#options;
    const write = async () => {
      const journal = partialJournal(partialFile);
      const next = `${journal}.next`;
      const ranges = held.list().map(({ start, end }) => [start, end] as const);
      await writeFile(next, JSON.stringify({ sha512, size, ranges }), { mode: 0o600 });
      await rename(next, journal);
    };
    const saved = this.#journaling.then(write);
    this.#journaling = saved.catch(() => undefined);
    return saved;
  }
}

function retryAfterMs(value: string | undefined): number {
  if (!value) return 0;
  const seconds = Number(value);
  const delay = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(delay) ? Math.min(maxRetryAfterMs, Math.max(0, delay)) : 0;
}
