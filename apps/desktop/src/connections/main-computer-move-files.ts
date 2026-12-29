import { createWriteStream } from "node:fs";
import { lstat, mkdir, readdir, rm, truncate } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import {
  readPrivateFileText,
  replacePrivateFileAtomically,
} from "@opensteer/shared/atomicPrivateFile";
import { nodeErrorCode } from "@opensteer/shared/nodeError";
import {
  setPrivateDirectoryMode,
  setPrivateFileMode,
  syncDirectory,
} from "@opensteer/shared/privateFiles";
import { MoveRecordSchema, type MoveFilesPort, type MoveRecord } from "./main-computer-move.js";

const recordName = "main-computer-move.v2.json";
const attemptsName = "main-computer-moves";
/** In an ended attempt's folder: the record it had. */
const leftName = "left.json";
/**
 * How long a download may go without a byte before it is given up and tried again: the old main
 * computer may sleep or leave the network mid-download, and nothing else ends a connection to it.
 */
const stallMilliseconds = 60_000;

/**
 * The move's record and each attempt's folder, beside this app's other private records: the
 * folder is mode 0700 and every file in it 0600. The archive streams straight to disk from the old
 * main computer's own Host; a partial one is continued with a range request when it answers one,
 * and started over otherwise.
 */
export class NativeMoveFiles implements MoveFilesPort {
  readonly #root: string;
  readonly #fetch: typeof globalThis.fetch;
  readonly #stallMilliseconds: number;

  constructor(options: {
    readonly dataDirectory: string;
    readonly fetch?: typeof globalThis.fetch;
    readonly stallMilliseconds?: number;
  }) {
    this.#root = path.resolve(options.dataDirectory);
    this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.#stallMilliseconds = options.stallMilliseconds ?? stallMilliseconds;
  }

  async readRecord(): Promise<MoveRecord | null> {
    const text = await readPrivateFileText(path.join(this.#root, recordName), 16 * 1_024, {
      exposed: () => new Error("The record of Opensteer moving to this Mac is not private."),
      invalid: () => new Error("The record of Opensteer moving to this Mac can't be read."),
    });
    return text === undefined ? null : MoveRecordSchema.parse(JSON.parse(text));
  }

  async writeRecord(record: MoveRecord | null): Promise<void> {
    const file = path.join(this.#root, recordName);
    if (record === null) {
      await rm(file, { force: true });
      await syncDirectory(this.#root);
      return;
    }
    await replacePrivateFileAtomically(file, JSON.stringify(MoveRecordSchema.parse(record)));
  }

  path(transferId: string, name: "archive" | "arrived" | "data-key" | "completion-token"): string {
    return path.join(this.#attempt(transferId), name);
  }

  async writeSecret(
    transferId: string,
    name: "data-key" | "completion-token",
    text: string,
  ): Promise<void> {
    await this.#ensureAttempt(transferId);
    await replacePrivateFileAtomically(this.path(transferId, name), `${text}\n`);
  }

  async download(
    transferId: string,
    source: { readonly url: string; readonly downloadToken: string },
    sizeBytes: number,
    signal: AbortSignal,
  ): Promise<void> {
    await this.#ensureAttempt(transferId);
    const file = this.path(transferId, "archive");
    let have = await sizeOf(file);
    if (have === sizeBytes) return;
    if (have > sizeBytes) {
      await truncate(file, 0);
      have = 0;
    }
    const stalled = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arrived = () => {
      clearTimeout(timer);
      timer = setTimeout(
        () => stalled.abort(new Error("The download stopped arriving.")),
        this.#stallMilliseconds,
      );
      timer.unref?.();
    };
    const either = AbortSignal.any([signal, stalled.signal]);
    try {
      arrived();
      const response = await this.#fetch(source.url, {
        headers: {
          accept: "application/octet-stream",
          "accept-encoding": "identity",
          authorization: `Bearer ${source.downloadToken}`,
          ...(have > 0 ? { range: `bytes=${have}-` } : {}),
        },
        redirect: "error",
        signal: either,
      });
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        throw new Error(`Downloading Opensteer failed (HTTP ${response.status}).`);
      }
      // A part that starts anywhere but where the file ends fits nowhere in it; a 200 is the
      // whole archive, written from its start.
      const partial = response.status === 206;
      if (partial && response.headers.get("content-range")?.startsWith(`bytes ${have}-`) !== true) {
        await response.body.cancel();
        throw new Error("The download didn't continue where it stopped.");
      }
      const resumed = partial && have > 0;
      if (!resumed) have = 0;
      const output = createWriteStream(file, { flags: resumed ? "a" : "w", mode: 0o600 });
      let written = have;
      const counted = Readable.fromWeb(response.body as WebReadableStream<Uint8Array>).map(
        (chunk: Uint8Array) => {
          arrived();
          written += chunk.byteLength;
          if (written > sizeBytes)
            throw new Error("The download is larger than Opensteer's archive.");
          return chunk;
        },
      );
      await pipeline(counted, output, { signal: either });
      await setPrivateFileMode(file);
      if (written !== sizeBytes)
        throw new Error("The download ended before all of Opensteer arrived.");
    } finally {
      clearTimeout(timer);
    }
  }

  async removeDownload(transferId: string): Promise<void> {
    for (const name of ["archive", "data-key", "completion-token"] as const)
      await rm(this.path(transferId, name), { force: true });
  }

  async removeAttempt(transferId: string): Promise<void> {
    await rm(this.#attempt(transferId), { force: true, recursive: true });
    await syncDirectory(path.join(this.#root, attemptsName)).catch(() => undefined);
  }

  async leave(record: MoveRecord): Promise<void> {
    await this.#ensureAttempt(record.transferId);
    await replacePrivateFileAtomically(
      path.join(this.#attempt(record.transferId), leftName),
      JSON.stringify(MoveRecordSchema.parse(record)),
    );
  }

  async left(): Promise<readonly MoveRecord[]> {
    const attempts = path.join(this.#root, attemptsName);
    const entries = await readdir(attempts, { withFileTypes: true }).catch((error: unknown) => {
      if (nodeErrorCode(error) === "ENOENT") return [];
      throw error;
    });
    const left: MoveRecord[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      try {
        // A folder without a note is a move under way, or of an app that wrote none.
        const note = path.join(attempts, entry.name, leftName);
        const text = await readPrivateFileText(note, 16 * 1_024, {
          exposed: () => new Error("The note of an ended move is not private."),
          invalid: () => new Error("The note of an ended move can't be read."),
        });
        const record = text === undefined ? null : MoveRecordSchema.parse(JSON.parse(text));
        if (record?.transferId === entry.name) left.push(record);
      } catch {
        // Nobody can say whose that one is; the others are looked at all the same.
      }
    }
    return left;
  }

  async takeUp(transferId: string): Promise<void> {
    await rm(path.join(this.#attempt(transferId), leftName), { force: true });
  }

  #attempt(transferId: string): string {
    if (!/^[A-Za-z0-9_-]{1,128}$/u.test(transferId))
      throw new Error("That move can't be kept on this Mac.");
    return path.join(this.#root, attemptsName, transferId);
  }

  async #ensureAttempt(transferId: string): Promise<void> {
    const directory = this.#attempt(transferId);
    await mkdir(directory, { mode: 0o700, recursive: true });
    await setPrivateDirectoryMode(path.dirname(directory));
    await setPrivateDirectoryMode(directory);
  }
}

async function sizeOf(file: string): Promise<number> {
  try {
    const metadata = await lstat(file);
    if (!metadata.isFile()) throw new Error("The download's file was replaced.");
    return metadata.size;
  } catch (error) {
    if (nodeErrorCode(error) === "ENOENT") return 0;
    throw error;
  }
}
