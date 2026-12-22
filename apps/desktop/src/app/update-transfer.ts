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

interface Range {
  readonly start: number;
  /** Exclusive. */
  readonly end: number;
}

export interface UpdateReply {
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
    /** Left out, the whole file. */
    readonly range?: Range | undefined;
    readonly signal: AbortSignal;
  }): Promise<UpdateReply>;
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
  readonly tuning?: Partial<UpdateTransferTuning> | undefined;
}

export interface UpdateTransferTuning {
  /** Requests in flight over all connections. */
  readonly concurrency: number;
  /** Small enough that no connection is left finishing a long request alone. */
  readonly maxRequestBytes: number;
  /**
   * A connection that delivers nothing for this long is replaced: after a burst of lost packets it
   * can stay quiet for many times what a new one takes. Each time, all of them get twice as long,
   * up to `maxSilentMs`, so a link that is only slow is left to finish.
   */
  readonly silentMs: number;
  readonly maxSilentMs: number;
  /** Failures in a row before the transfer stops. */
  readonly maxFailures: number;
  /** What must arrive after a failure, on any connection, for the next one not to be in a row. */
  readonly progressBytes: number;
  /** Tries at a map, over about 15 seconds: far cheaper than the whole archive it saves. */
  readonly mapAttempts: number;
  readonly retryBaseMs: number;
  readonly retryMaxMs: number;
}

export const updateTransferTuning: UpdateTransferTuning = {
  concurrency: 18,
  maxRequestBytes: 2 * 1024 * 1024,
  silentMs: 5_000,
  maxSilentMs: 30_000,
  maxFailures: 14,
  progressBytes: 64 * 1024,
  mapAttempts: 6,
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

/** Next to nothing arrived over many tries. What did is kept, so a later attempt continues. */
export class UpdateConnectionLostError extends Error {
  /** Whether this attempt moved more than a network that lets nothing through would. */
  readonly progressed: boolean;
  /** Whether it and earlier attempts left that much to continue from. */
  readonly resumable: boolean;
  constructor(cause: unknown, { progressed = false, resumable = false } = {}) {
    // The cause names the network failure the log records, such as `net::ERR_NETWORK_CHANGED`.
    super(cause instanceof Error ? cause.message : "The update server could not be reached.", {
      cause,
    });
    this.name = "UpdateConnectionLostError";
    this.progressed = progressed;
    this.resumable = resumable;
  }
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
async function renameWhenFree(
  from: string,
  to: string,
  retryMs: number,
  signal: AbortSignal,
): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    signal.throwIfAborted();
    try {
      return await rename(from, to);
    } catch (error) {
      const { code = "" } = error as NodeJS.ErrnoException;
      if (attempt === 60 || !["EACCES", "EBUSY", "EPERM"].includes(code)) throw error;
      await pause(retryMs, signal);
    }
  }
}

/** Waits, or throws the reason `signal` is aborted with. */
async function pause(ms: number, signal: AbortSignal): Promise<void> {
  await delay(ms, undefined, { signal }).catch(() => signal.throwIfAborted());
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
      await renameWhenFree(options.partialFile, options.newFile, tuning.retryBaseMs, stop.signal);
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
/** A hundred times the map of a 600 MB archive. */
const maxMapBytes = 64 * 1024 * 1024;

/** A failed request, and how long the server asked to be left alone. */
class RetryableError extends Error {
  readonly retryAfterMs: number;
  constructor(message: string, retryAfterMs = 0) {
    super(message);
    this.name = "RetryableError";
    this.retryAfterMs = retryAfterMs;
  }
}

/**
 * Why a reply is not the bytes asked for, if it is not. A busy server is worth asking again; one
 * that answers with the whole file, or no file, will not change its mind.
 */
function refusal(reply: UpdateReply, range?: Range, size?: number): Error | null {
  const { status } = reply;
  if (!range && status === 200) return null;
  if (range && status === 206) {
    const sent = /^bytes (\d+)-\d+\/(\d+|\*)$/u.exec(reply.header("content-range") ?? "");
    const sameFile = size === undefined || sent?.[2] === "*" || Number(sent?.[2]) === size;
    if (sent && Number(sent[1]) === range.start && sameFile) return null;
  }
  const busy = status === 408 || status === 425 || status === 429 || status >= 500;
  if (!busy || status === 501) return new UpdateServerRefusedError(status);
  return new RetryableError(
    `The update server is busy (HTTP ${status}).`,
    retryAfterMs(reply.header("retry-after")),
  );
}

interface MapRequest {
  readonly url: string;
  readonly range?: Range | undefined;
  readonly connections: readonly UpdateConnection[];
  readonly signal: AbortSignal;
  readonly tuning?: Partial<UpdateTransferTuning> | undefined;
}

/** Fetches the small map that says which ranges changed: a whole file, or a range of the archive. */
export async function fetchUpdateMap(options: MapRequest): Promise<Buffer> {
  const tuning = { ...updateTransferTuning, ...options.tuning };
  for (let attempt = 1; ; attempt += 1) {
    const connection = options.connections[(attempt - 1) % options.connections.length]!;
    const silentMs = Math.min(tuning.maxSilentMs, tuning.silentMs * 2 ** (attempt - 1));
    try {
      return await fetchMapOnce(options, connection, silentMs);
    } catch (error) {
      options.signal.throwIfAborted();
      if (error instanceof UpdateServerRefusedError) throw error;
      const last = attempt >= tuning.mapAttempts;
      const asked = error instanceof RetryableError ? error.retryAfterMs : 0;
      await pause(Math.max(asked, last ? 0 : tuning.retryBaseMs * 2 ** attempt), options.signal);
      if (last) throw new UpdateConnectionLostError(error);
    }
  }
}

async function fetchMapOnce(
  { url, range, signal }: MapRequest,
  connection: UpdateConnection,
  silentMs: number,
): Promise<Buffer> {
  signal.throwIfAborted();
  const request = new AbortController();
  const silence = setTimeout(() => {
    request.abort(new RetryableError("The update server stopped responding."));
    connection.reset();
  }, silentMs);
  try {
    const reply = await connection.open({
      url,
      range,
      signal: AbortSignal.any([signal, request.signal]),
    });
    const refused = refusal(reply, range);
    if (refused) throw refused;
    const chunks: Uint8Array[] = [];
    let left = range ? range.end - range.start : maxMapBytes;
    for await (const chunk of reply.body) {
      silence.refresh();
      left -= chunk.byteLength;
      // Not a map: a mirror can answer with the archive, which does not belong in memory.
      if (left < 0) throw new UpdateServerRefusedError(reply.status);
      chunks.push(chunk);
    }
    if (range && left > 0) throw new RetryableError("The update server ended a range early.");
    return Buffer.concat(chunks);
  } finally {
    clearTimeout(silence);
    request.abort();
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
  /** When the server, having said how long to leave it alone, may be asked again. */
  #restUntil = 0;
  /** How long a connection may stay silent. */
  #patienceMs: number;
  /** Bytes earlier attempts left, and those this one received, which its speed is measured over. */
  readonly resumed: number;
  #received = 0;
  #reported = 0;
  #reportedAt = 0;
  #startedAt = 0;
  #journaledAt = 0;
  #journaling: Promise<void> = Promise.resolve();

  constructor(options: RangeFetcherOptions, fetches: readonly Range[]) {
    this.#options = options;
    this.#patienceMs = options.tuning.silentMs;
    this.#connections = options.connections.map((connection) => ({
      connection,
      requests: new Set(),
      lastByteAt: 0,
    }));
    this.#total = fetches.reduce((sum, range) => sum + range.end - range.start, 0);
    const missing = subtractRanges(fetches, options.held.list());
    this.resumed = this.#total - missing.reduce((sum, range) => sum + range.end - range.start, 0);
    this.#reported = this.resumed;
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

  get #transferred(): number {
    return this.resumed + this.#received;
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
    const { maxFailures, progressBytes, retryBaseMs, retryMaxMs } = this.#options.tuning;
    let failures = 0;
    let receivedAtFailure = 0;
    let readyAt = 0;
    // A worker that fails moves to the next connection, so one bad path cannot hold a range.
    let lane = index;
    while (this.#queue.length > 0) {
      await this.#rest(readyAt);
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
        failures = this.#received - receivedAtFailure < progressBytes ? failures + 1 : 1;
        receivedAtFailure = this.#received;
        const now = Date.now();
        // The server asked all of them to wait, not the one that happened to hear it.
        if (error instanceof RetryableError)
          this.#restUntil = Math.max(this.#restUntil, now + error.retryAfterMs);
        if (failures >= maxFailures) {
          // And whatever is tried instead of this transfer.
          await this.#rest(0);
          const enough = maxFailures * progressBytes;
          const lost = new UpdateConnectionLostError(error, {
            progressed: this.#received >= enough,
            resumable: this.#transferred >= enough,
          });
          this.#options.stop.abort(lost);
          throw lost;
        }
        lane += 1;
        // Jitter keeps the workers of a dropped connection from all returning at once.
        const backoff = Math.min(retryMaxMs, retryBaseMs * 2 ** (failures - 1));
        readyAt = now + backoff * (0.5 + Math.random() / 2);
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
    try {
      const range = { start: segment.position, end: segment.end };
      const reply = await lane.connection.open({
        url: requestedUrl,
        range,
        signal: request.signal,
      });
      lane.lastByteAt = Date.now();
      this.#accept(reply, requestedUrl, range);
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

  #accept(reply: UpdateReply, requestedUrl: string, range: Range): void {
    const refused = refusal(reply, range, this.#options.size);
    if (!refused) {
      this.#resolvedUrl = reply.url;
      return;
    }
    // A signed address that expired: ask the release for a new one.
    if (
      refused instanceof UpdateServerRefusedError &&
      reply.status >= 400 &&
      requestedUrl !== this.#options.url
    ) {
      if (this.#resolvedUrl === requestedUrl) this.#resolvedUrl = null;
      throw new RetryableError(`The update's address expired (HTTP ${reply.status}).`);
    }
    throw refused;
  }

  #replaceSilentConnections(): void {
    const now = Date.now();
    const patienceMs = this.#patienceMs;
    for (const lane of this.#connections) {
      // Judged per connection: one request may rightly wait while its neighbors fill the link.
      if (lane.requests.size === 0 || now - lane.lastByteAt < patienceMs) continue;
      lane.lastByteAt = now;
      // Shared, as a worker moves on after each failure and would meet a fresh one's every time.
      this.#patienceMs = Math.min(this.#options.tuning.maxSilentMs, patienceMs * 2);
      const silent = new RetryableError("The update server stopped responding.");
      for (const request of lane.requests) request.abort(silent);
      lane.connection.reset();
    }
  }

  /** Until `readyAt`, and through any rest the server asks another worker for meanwhile. */
  async #rest(readyAt: number): Promise<void> {
    const { signal } = this.#options.stop;
    for (;;) {
      signal.throwIfAborted();
      const left = Math.max(readyAt, this.#restUntil) - Date.now();
      if (left <= 0) return;
      await pause(left, signal);
    }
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
