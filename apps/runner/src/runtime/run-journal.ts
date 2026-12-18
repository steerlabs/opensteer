import { isNodeError } from "@opensteer/shared/nodeError";
import { ensurePrivateDirectory } from "@opensteer/shared/privateFiles";
import { open, rm, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import type { PendingAgentEvent } from "@opensteer/protocol";

export const defaultMaxJournalMemoryBytes = 8 * 1_024 * 1_024;

/** The Runner's data directory lock excludes any other boot while this runs. */
export async function cleanupPriorRunJournals(stateDirectory: string): Promise<void> {
  await rm(join(stateDirectory, "run-journals"), { force: true, recursive: true });
}

export class RunJournalError extends Error {
  constructor(action: string, cause: unknown) {
    const detail = isNodeError(cause) && cause.code ? ` (${cause.code})` : "";
    super(`The Runner could not ${action} its Run event journal${detail}`, { cause });
  }
}

export interface RunJournalEntry {
  readonly event: PendingAgentEvent;
  readonly bytes: number;
}

interface Spill {
  readonly file: FileHandle;
  readonly path: string;
  end: number;
  head: LineReader;
  reader: LineReader;
  readOrdinal: number;
  lastRead?: RunJournalEntry;
}

/**
 * A contiguous suffix of a Run's events. The caller serializes disk operations.
 * Once spilled, two sequential cursors track the acknowledged prefix and the
 * next send. Reconnect can rewind the send cursor to the unacknowledged head.
 */
export class RunJournal {
  readonly #pathPrefix: string;
  readonly #directory: string;
  readonly #maxMemoryBytes: number;
  readonly #memory = new Map<number, RunJournalEntry>();
  readonly #obsoletePaths = new Set<string>();
  #cleanupRetry: ReturnType<typeof setTimeout> | undefined;
  #cleanupRetryDelayMs = 250;
  #generation = 0;
  #memoryBytes = 0;
  #spill: Spill | undefined;
  #lastRetryOrdinal: number | undefined;
  #lastMessagePhaseOrdinal: number | undefined;
  #firstOrdinal: number;
  #nextOrdinal: number;

  constructor(options: {
    readonly stateDirectory: string;
    readonly executionId: string;
    readonly firstOrdinal: number;
    readonly maxMemoryBytes?: number | undefined;
  }) {
    this.#directory = join(options.stateDirectory, "run-journals");
    this.#pathPrefix = join(this.#directory, options.executionId);
    this.#maxMemoryBytes = options.maxMemoryBytes ?? defaultMaxJournalMemoryBytes;
    this.#firstOrdinal = this.#nextOrdinal = options.firstOrdinal;
  }

  get firstOrdinal(): number {
    return this.#firstOrdinal;
  }

  get nextOrdinal(): number {
    return this.#nextOrdinal;
  }

  get empty(): boolean {
    return this.#firstOrdinal === this.#nextOrdinal;
  }

  /** All bytes still held in memory or occupying the spill file. */
  get retainedBytes(): number {
    return this.#memoryBytes + (this.#spill?.end ?? 0);
  }

  async append(event: PendingAgentEvent): Promise<void> {
    if (event.ordinal !== this.#nextOrdinal) throw new Error("Run event ordinal is out of order");
    const line = serialize(event);
    try {
      if (this.#spill) {
        this.#spill.end = await writeLine(this.#spill.file, this.#spill.end, line);
      } else if (this.#memoryBytes + line.length > this.#maxMemoryBytes) {
        await this.#startSpill(line);
      } else {
        this.#remember(event, line.length);
      }
    } catch (error) {
      throw new RunJournalError("write", error);
    }
    this.#nextOrdinal += 1;
    if (event.type === "run.retry") this.#lastRetryOrdinal = event.ordinal;
    if (
      event.type === "assistant.message.phase" ||
      (event.type === "assistant.message" && event.data.phase !== undefined)
    ) {
      this.#lastMessagePhaseOrdinal = event.ordinal;
    }
  }

  /** Keep one final wire-sized event when a disk write fails. */
  keepTerminal(event: PendingAgentEvent): void {
    if (event.ordinal !== this.#nextOrdinal) throw new Error("Run event ordinal is out of order");
    this.#remember(event, serialize(event).length);
    this.#nextOrdinal += 1;
  }

  async get(ordinal: number): Promise<PendingAgentEvent | undefined> {
    return (await this.getWithBytes(ordinal))?.event;
  }

  async getWithBytes(ordinal: number): Promise<RunJournalEntry | undefined> {
    if (ordinal < this.#firstOrdinal || ordinal >= this.#nextOrdinal) return;
    const memory = this.#memory.get(ordinal);
    if (memory) return memory;
    const spill = this.#spill;
    if (!spill) return;
    if (spill.lastRead?.event.ordinal === ordinal) return spill.lastRead;
    if (ordinal < spill.readOrdinal) this.#rewind(spill);
    try {
      while (spill.readOrdinal < ordinal) {
        await spill.reader.next(spill.end, false);
        spill.readOrdinal += 1;
      }
      const startOffset = spill.reader.offset;
      const line = await spill.reader.next(spill.end, true);
      const bytes = spill.reader.offset - startOffset;
      spill.readOrdinal += 1;
      spill.lastRead = { bytes, event: JSON.parse(line) as PendingAgentEvent };
      return spill.lastRead;
    } catch (error) {
      this.#rewind(spill);
      throw new RunJournalError("read", error);
    }
  }

  /** Reports a failed compaction separately from a failure to advance the ACK. */
  async acknowledge(throughOrdinal: number): Promise<RunJournalError | undefined> {
    const next = Math.min(throughOrdinal + 1, this.#nextOrdinal);
    if (next <= this.#firstOrdinal) return undefined;
    if (next === this.#nextOrdinal) {
      await this.dispose();
      return undefined;
    }
    const spill = this.#spill;
    while (this.#firstOrdinal < next) {
      const entry = this.#memory.get(this.#firstOrdinal);
      if (entry) {
        this.#memory.delete(this.#firstOrdinal);
        this.#memoryBytes -= entry.bytes;
      } else if (spill) {
        try {
          await spill.head.next(spill.end, false);
        } catch (error) {
          spill.head = new LineReader(spill.file, spill.head.offset);
          throw new RunJournalError("read the acknowledged prefix of", error);
        }
      }
      this.#firstOrdinal += 1;
    }
    if (spill && spill.readOrdinal < next) this.#rewind(spill);
    if (spill && spill.head.offset >= Math.max(this.#maxMemoryBytes, Math.floor(spill.end / 2))) {
      try {
        await this.#rewriteSpill(spill, {});
      } catch (error) {
        return new RunJournalError("compact", error);
      }
    }
    return undefined;
  }

  async stripRetries(): Promise<void> {
    if (this.#lastRetryOrdinal === undefined || this.#lastRetryOrdinal < this.#firstOrdinal) return;
    await this.#stripEvents({ stripRetries: true });
    this.#lastRetryOrdinal = undefined;
  }

  async stripMessagePhases(): Promise<void> {
    if (
      this.#lastMessagePhaseOrdinal === undefined ||
      this.#lastMessagePhaseOrdinal < this.#firstOrdinal
    ) {
      return;
    }
    await this.#stripEvents({ stripMessagePhases: true });
    this.#lastMessagePhaseOrdinal = undefined;
  }

  async #stripEvents(options: {
    readonly stripRetries?: boolean;
    readonly stripMessagePhases?: boolean;
  }): Promise<void> {
    if (this.#spill) {
      try {
        await this.#rewriteSpill(this.#spill, options);
      } catch (error) {
        throw new RunJournalError("rewrite", error);
      }
      return;
    }
    let next = this.#firstOrdinal;
    for (let ordinal = this.#firstOrdinal; ordinal < this.#nextOrdinal; ordinal += 1) {
      const entry = this.#memory.get(ordinal)!;
      this.#memory.delete(ordinal);
      this.#memoryBytes -= entry.bytes;
      const rewritten = rewriteStrippedEvent(entry.event, options);
      if (!rewritten) continue;
      const event = { ...rewritten, ordinal: next++ };
      this.#remember(event, serialize(event).length);
    }
    this.#nextOrdinal = next;
  }

  async dispose(): Promise<void> {
    this.#firstOrdinal = this.#nextOrdinal;
    this.#memory.clear();
    this.#memoryBytes = 0;
    this.#lastRetryOrdinal = undefined;
    this.#lastMessagePhaseOrdinal = undefined;
    const spill = this.#spill;
    this.#spill = undefined;
    if (spill) await this.#retireSpill(spill.file, spill.path);
    else await this.#removeObsoleteSpills();
  }

  #remember(event: PendingAgentEvent, bytes: number): void {
    this.#memory.set(event.ordinal, { bytes, event });
    this.#memoryBytes += bytes;
  }

  #rewind(spill: Spill): void {
    spill.reader = new LineReader(spill.file, spill.head.offset);
    spill.readOrdinal = this.#firstOrdinal;
    delete spill.lastRead;
  }

  async #startSpill(line: Buffer): Promise<void> {
    await ensurePrivateDirectory(this.#directory);
    const path = this.#nextSpillPath();
    const file = await open(path, "wx+", 0o600);
    try {
      let end = 0;
      for (const { event } of this.#memory.values()) {
        end = await writeLine(file, end, serialize(event));
      }
      end = await writeLine(file, end, line);
      this.#spill = createSpill(path, file, end, this.#firstOrdinal);
      this.#memory.clear();
      this.#memoryBytes = 0;
    } catch (error) {
      await this.#retireSpill(file, path).catch(() => undefined);
      throw error;
    }
  }

  async #rewriteSpill(
    previous: Spill,
    options: { readonly stripRetries?: boolean; readonly stripMessagePhases?: boolean },
  ): Promise<void> {
    // Switch files only once the complete retained suffix is written. A
    // failed rewrite leaves the original ordinals and events available.
    const path = this.#nextSpillPath();
    let rewritten: Spill | undefined;
    let end = 0;
    let next = this.#firstOrdinal;
    const stripping = options.stripRetries === true || options.stripMessagePhases === true;
    try {
      rewritten = createSpill(path, await open(path, "wx+", 0o600), 0, this.#firstOrdinal);
      if (!stripping) {
        end = await copyRange(previous.file, previous.head.offset, previous.end, rewritten.file);
        for (const { event } of this.#memory.values()) {
          end = await writeLine(rewritten.file, end, serialize(event));
        }
        next = this.#nextOrdinal;
      } else {
        for (let ordinal = this.#firstOrdinal; ordinal < this.#nextOrdinal; ordinal += 1) {
          const event = (await this.get(ordinal))!;
          const updated = rewriteStrippedEvent(event, options);
          if (!updated) continue;
          end = await writeLine(rewritten.file, end, serialize({ ...updated, ordinal: next }));
          next += 1;
        }
      }
    } catch (error) {
      if (rewritten) await this.#retireSpill(rewritten.file, path).catch(() => undefined);
      throw error;
    }
    rewritten.end = end;
    this.#spill = rewritten;
    this.#nextOrdinal = next;
    this.#memory.clear();
    this.#memoryBytes = 0;
    await this.#retireSpill(previous.file, previous.path);
    if (this.empty) await this.dispose();
  }

  #nextSpillPath(): string {
    return `${this.#pathPrefix}.${++this.#generation}.ndjson`;
  }

  async #retireSpill(file: FileHandle, path: string): Promise<void> {
    try {
      await file.close();
    } finally {
      this.#obsoletePaths.add(path);
      await this.#removeObsoleteSpills();
    }
  }

  async #removeObsoleteSpills(): Promise<void> {
    if (this.#cleanupRetry) {
      clearTimeout(this.#cleanupRetry);
      this.#cleanupRetry = undefined;
    }
    for (const path of this.#obsoletePaths) {
      try {
        await rm(path, { force: true });
        this.#obsoletePaths.delete(path);
      } catch {
        // Retry removal on the next compaction, disposal, or background retry.
      }
    }
    if (this.#obsoletePaths.size === 0) {
      this.#cleanupRetryDelayMs = 250;
      return;
    }
    const delayMs = this.#cleanupRetryDelayMs;
    this.#cleanupRetryDelayMs = Math.min(delayMs * 2, 30_000);
    this.#cleanupRetry = setTimeout(() => {
      this.#cleanupRetry = undefined;
      void this.#removeObsoleteSpills();
    }, delayMs);
    this.#cleanupRetry.unref?.();
  }
}

function createSpill(path: string, file: FileHandle, end: number, ordinal: number): Spill {
  return {
    path,
    file,
    end,
    head: new LineReader(file, 0),
    reader: new LineReader(file, 0),
    readOrdinal: ordinal,
  };
}

function serialize(event: PendingAgentEvent): Buffer {
  return Buffer.from(`${JSON.stringify(event)}\n`);
}

async function writeLine(file: FileHandle, offset: number, line: Buffer): Promise<number> {
  let written = 0;
  while (written < line.length) {
    const { bytesWritten } = await file.write(
      line,
      written,
      line.length - written,
      offset + written,
    );
    if (bytesWritten === 0) throw new Error("Run event journal write made no progress");
    written += bytesWritten;
  }
  return offset + written;
}

async function copyRange(
  source: FileHandle,
  from: number,
  to: number,
  target: FileHandle,
): Promise<number> {
  const buffer = Buffer.allocUnsafe(256 * 1_024);
  let readOffset = from;
  let writeOffset = 0;
  while (readOffset < to) {
    const { bytesRead } = await source.read(
      buffer,
      0,
      Math.min(buffer.length, to - readOffset),
      readOffset,
    );
    if (bytesRead === 0) throw new Error("The Run event journal ended before its recorded length");
    writeOffset = await writeLine(target, writeOffset, buffer.subarray(0, bytesRead));
    readOffset += bytesRead;
  }
  return writeOffset;
}

/** A read-ahead chunk plus, at most, one event crossing a chunk boundary. */
class LineReader {
  readonly #file: FileHandle;
  #buffer: Buffer | undefined;
  #position = 0;
  #length = 0;
  offset: number;

  constructor(file: FileHandle, offset: number) {
    this.#file = file;
    this.offset = offset;
  }

  async next(end: number, decode: boolean): Promise<string> {
    const buffer = (this.#buffer ??= Buffer.allocUnsafe(64 * 1_024));
    const chunks: Buffer[] = [];
    let size = 0;
    while (this.offset + size < end) {
      if (this.#position === this.#length) {
        const { bytesRead } = await this.#file.read(
          buffer,
          0,
          Math.min(buffer.length, end - this.offset - size),
          this.offset + size,
        );
        if (bytesRead === 0) break;
        this.#position = 0;
        this.#length = bytesRead;
      }
      const available = buffer.subarray(this.#position, this.#length);
      const newline = available.indexOf(0x0a);
      if (newline >= 0) {
        this.#position += newline + 1;
        this.offset += size + newline + 1;
        if (!decode) return "";
        const tail = available.subarray(0, newline);
        return (chunks.length === 0 ? tail : Buffer.concat([...chunks, tail])).toString("utf8");
      }
      if (decode) chunks.push(Buffer.from(available));
      size += available.length;
      this.#position = this.#length;
    }
    this.#position = this.#length = 0;
    throw new Error("The Run event journal has an incomplete record");
  }
}

function rewriteStrippedEvent(
  event: PendingAgentEvent,
  options: { readonly stripRetries?: boolean; readonly stripMessagePhases?: boolean },
): PendingAgentEvent | null {
  if (options.stripRetries && event.type === "run.retry") return null;
  if (options.stripMessagePhases) {
    if (event.type === "assistant.message.phase") return null;
    if (event.type === "assistant.message" && event.data.phase !== undefined) {
      const { phase: _phase, ...rest } = event.data;
      return { ...event, data: rest };
    }
  }
  return event;
}
