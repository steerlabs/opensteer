import { once } from "node:events";
import { rm, stat } from "node:fs/promises";
import { connect, createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { readDump, textOf, type DumpPart, type ReadProgress } from "@opensteer/deployment-archive";
import { z } from "zod";

/**
 * Who reads an archive's dump with `pg_restore`: on a Cloud Computer a container of its own, which has
 * the dump and nothing else; elsewhere this program. What comes back is text, and is checked.
 */
export type ReadDump = (
  part: DumpPart,
  entries: readonly string[],
  output: Writable,
  signal?: AbortSignal,
  progress?: ReadProgress,
) => Promise<void>;

export const readDumpHere =
  (binDirectory: string, dump: string): ReadDump =>
  (part, entries, output, signal, progress) =>
    readDump({
      binDirectory,
      dump,
      part,
      entries,
      output,
      ...(signal ? { signal } : {}),
      ...(progress ? { progress } : {}),
    });

/** The dump's file and the door, in the folder that the Home and the reader both see. */
export const readingDump = "database.dump";
const doorName = "door";
const reachMs = 60_000;
/**
 * So long the reader may give no sign while it is listened to. It searches a large dump for a table
 * without a word, for minutes on a slow disk, and says that it goes on reading (`goesOn`).
 */
const silenceMs = 2 * 60_000;
const signEveryMs = 10_000;
/** All questions together: half an hour, and a minute more for every 100 MB of the dump. */
export const wholeMsFor = (dumpBytes: number) => 60_000 * (30 + dumpBytes / 100_000_000);
/** The reader waits here for its next question. */
const mostWaiting = 2;

export interface DumpDoorLimits {
  readonly silenceMs?: number;
  readonly wholeMs?: number;
}
/** An answer is frames of a length and so many bytes; after one of none its end, as JSON. */
const largestFrame = 1024 * 1024;
/** In place of a length: nothing yet, but it goes on reading. */
const goesOn = 0xffffffff;
const largestEnd = 16 * 1024;
const largestQuestion = 64 * 1024 * 1024;
const EndSchema = z.strictObject({ failed: z.string().max(4_096).nullable() });
const QuestionSchema = z.strictObject({
  part: z.enum(["list", "definitions", "rows"]),
  entries: z.array(z.string()),
});

/** The Home's side. The reader comes to it, so the reader's folder needs nothing writable. */
export class DumpDoor {
  readonly #server: Server;
  readonly #waiting = new Set<Socket>();
  readonly #silenceMs: number;
  readonly #wholeMs: number | undefined;
  readonly #folder: string;
  /** When the last answer has to be there; set by the first question. */
  #until: number | undefined;
  #came: (() => void) | undefined;

  private constructor(server: Server, folder: string, limits: DumpDoorLimits) {
    this.#server = server;
    this.#folder = folder;
    this.#silenceMs = limits.silenceMs ?? silenceMs;
    this.#wholeMs = limits.wholeMs;
    server.maxConnections = 2 * mostWaiting;
    server.on("connection", (socket) => {
      socket.on("error", () => undefined);
      if (this.#waiting.size >= mostWaiting) return void socket.destroy();
      this.#waiting.add(socket);
      socket.once("close", () => this.#waiting.delete(socket));
      this.#came?.();
    });
  }

  static async open(folder: string, limits: DumpDoorLimits = {}): Promise<DumpDoor> {
    const path = join(folder, doorName);
    await rm(path, { force: true });
    const server = createServer();
    const door = new DumpDoor(server, folder, limits);
    server.listen(path);
    await once(server, "listening");
    server.on("error", () => undefined);
    return door;
  }

  async close(): Promise<void> {
    for (const socket of this.#waiting) socket.destroy();
    this.#server.close();
  }

  readonly read: ReadDump = async (part, entries, output, signal) => {
    this.#until ??=
      Date.now() +
      (this.#wholeMs ?? wholeMsFor((await stat(join(this.#folder, readingDump))).size));
    const socket = await this.#next();
    // Whoever listens may take its time; this one counts all the same.
    const whole = new AbortController();
    const timer = setTimeout(
      () => whole.abort(new DumpReaderSlowError()),
      Math.max(0, this.#until - Date.now()),
    );
    try {
      socket.write(`${JSON.stringify({ part, entries })}\n`);
      await pipeline(answerOf(socket, this.#silenceMs), output, {
        signal: signal ? AbortSignal.any([signal, whole.signal]) : whole.signal,
      });
    } catch (error) {
      // A stream that was ended says only that it was.
      whole.signal.throwIfAborted();
      throw error;
    } finally {
      clearTimeout(timer);
      // Whatever it still reads for this question, nobody wants.
      socket.destroy();
    }
  };

  async #next(): Promise<Socket> {
    const until = Date.now() + reachMs;
    for (;;) {
      const [socket] = this.#waiting;
      if (socket) {
        this.#waiting.delete(socket);
        if (!socket.destroyed) return socket;
        continue;
      }
      const left = until - Date.now();
      if (left <= 0) throw new Error("Nobody came to read the archive's database");
      const came = new Promise<void>((resolve) => (this.#came = resolve));
      await Promise.race([came, delay(Math.min(left, 1_000))]);
    }
  }
}

/** Whoever reads the archive's database takes too long. The adoption ends, and can be tried again. */
export class DumpReaderSlowError extends Error {
  constructor() {
    super("Reading the archive's database took too long, so nothing of it was taken in");
    this.name = "DumpReaderSlowError";
  }
}

/** What comes, as long as something does: only the time that it is waited for counts. */
async function* unlessSilent(socket: Socket, ms: number): AsyncGenerator<Buffer> {
  const pieces = socket[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
  for (;;) {
    let timer: NodeJS.Timeout | undefined;
    const silent = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new DumpReaderSlowError()), ms);
    });
    const next = await Promise.race([pieces.next(), silent]).finally(() => clearTimeout(timer));
    if (next.done) return;
    yield next.value;
  }
}

async function* answerOf(socket: Socket, silence: number): AsyncGenerator<Buffer> {
  let pending: Buffer = Buffer.alloc(0);
  let left = 0;
  let ending = false;
  for await (const bytes of unlessSilent(socket, silence)) {
    pending = pending.byteLength === 0 ? bytes : Buffer.concat([pending, bytes]);
    while (!ending) {
      if (left === 0) {
        if (pending.byteLength < 4) break;
        left = pending.readUInt32BE(0);
        pending = pending.subarray(4);
        if (left === goesOn) {
          left = 0;
          continue;
        }
        if (left > largestFrame) throw new Error("The archive's database was read wrongly");
        ending = left === 0;
        continue;
      }
      if (pending.byteLength === 0) break;
      const piece = pending.subarray(0, left);
      pending = pending.subarray(piece.byteLength);
      left -= piece.byteLength;
      yield piece;
    }
    if (ending && pending.byteLength > largestEnd) break;
  }
  const end = ending ? EndSchema.safeParse(json(pending)) : undefined;
  if (!end?.success) throw new Error("Whoever read the archive's database went away");
  if (end.data.failed !== null) throw new Error(end.data.failed);
}

function json(bytes: Buffer): unknown {
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    return undefined;
  }
}

/** The reader's side: answers one question after another until it is ended. */
export async function serveDump(
  binDirectory: string,
  folder: string,
  signal?: AbortSignal,
  everyMs = signEveryMs,
): Promise<void> {
  const read = readDumpHere(binDirectory, join(folder, readingDump));
  while (!signal?.aborted) {
    const socket = connect(join(folder, doorName));
    socket.on("error", () => undefined);
    const stop = () => socket.destroy();
    signal?.addEventListener("abort", stop, { once: true });
    try {
      await answer(socket, read, everyMs);
    } catch {
      // No door yet, or nobody wants the rest.
      await delay(100);
    } finally {
      signal?.removeEventListener("abort", stop);
      socket.destroy();
    }
  }
}

async function answer(socket: Socket, read: ReadDump, everyMs: number): Promise<void> {
  const gone = new AbortController();
  socket.once("close", () => gone.abort(new Error("Nobody listens")));
  await once(socket, "connect", { signal: gone.signal });
  const { entries, part } = await question(socket, gone.signal);
  // Said on, it drains; gone, it never does.
  const send = async (bytes: Buffer) => {
    if (!socket.write(bytes)) await once(socket, "drain", { signal: gone.signal });
  };
  const frames = new Writable({
    write(chunk: Buffer, _encoding, done) {
      const whole = async () => {
        for (let at = 0; at < chunk.byteLength; at += largestFrame) {
          const piece = chunk.subarray(at, at + largestFrame);
          const length = Buffer.alloc(4);
          length.writeUInt32BE(piece.byteLength);
          await send(Buffer.concat([length, piece]));
        }
      };
      whole().then(() => done(), done);
    },
  });
  const sign = Buffer.alloc(4);
  sign.writeUInt32BE(goesOn);
  const progress = {
    everyMs,
    // Between two frames; what waits to be listened to is sign enough.
    read: () => void (socket.writableNeedDrain || socket.writableEnded || socket.write(sign)),
  };
  const failed = await read(part, entries, frames, gone.signal, progress).then(
    () => null,
    (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 1_024),
  );
  socket.end(Buffer.concat([Buffer.alloc(4), Buffer.from(JSON.stringify({ failed }))]));
  await once(socket, "close", { signal: gone.signal }).catch(() => undefined);
}

async function question(socket: Socket, signal: AbortSignal) {
  const pieces: Buffer[] = [];
  let bytes = 0;
  for await (const piece of socket.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    pieces.push(piece);
    bytes += piece.byteLength;
    if (piece.at(-1) === 10) break;
    if (bytes > largestQuestion) throw new Error("The question is too long");
  }
  signal.throwIfAborted();
  // Nothing more is said to it, but only one that is read hears that the other side is gone.
  socket.resume();
  return QuestionSchema.parse(json(Buffer.concat(pieces)));
}

/** One part of a dump as text, for what is small in every Home. */
export const dumpText = (read: ReadDump, part: DumpPart, entries: readonly string[]) =>
  textOf((output) => read(part, entries, output));
