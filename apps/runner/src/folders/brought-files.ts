import { constants } from "node:fs";
import {
  copyFile,
  link,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rm,
  stat,
  truncate,
  writeFile,
} from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { noFollowFlag } from "@opensteer/shared/privateFiles";

/** An upload nobody goes on with is kept this long, and so is the answer to a finished one. */
const keptMs = 24 * 60 * 60_000;
const finished = ".done";

export interface BroughtPiece {
  readonly uploadId: string;
  readonly name: string;
  readonly sizeBytes: number;
  readonly offset: number;
  /** The piece's bytes; null only asks how much is there. */
  readonly read: (() => Promise<Uint8Array>) | null;
  /** The folder the finished file goes to, made when it is needed. */
  readonly folder: () => Promise<string>;
}

/**
 * Files a person brings to this computer, of any size, a piece at a time. What has arrived waits in
 * the Runner's own folder, where its size says where to go on: after a break, or a piece whose
 * answer was lost, the app asks and continues. Only a whole file reaches the task's folder, under
 * its own name, and never over another file.
 */
export class BroughtFiles {
  readonly #directory: string;
  /** Pieces of one upload take turns: two at once would both append at the same place. */
  readonly #turns = new Map<string, Promise<unknown>>();

  constructor(directory: string) {
    this.#directory = directory;
  }

  put(piece: BroughtPiece): Promise<{ readonly received: number; readonly name: string | null }> {
    const turn = (this.#turns.get(piece.uploadId) ?? Promise.resolve())
      .catch(() => undefined)
      .then(() => this.#put(piece));
    this.#turns.set(piece.uploadId, turn);
    return turn.finally(() => {
      if (this.#turns.get(piece.uploadId) === turn) this.#turns.delete(piece.uploadId);
    });
  }

  async #put({ uploadId, name, sizeBytes, offset, read, folder }: BroughtPiece) {
    const partial = join(this.#directory, uploadId);
    const done = await this.#stillThere(partial + finished, sizeBytes, folder);
    if (done !== null) return { received: sizeBytes, name: done };
    let received = await sizeOf(partial);
    if (received === null) {
      await mkdir(this.#directory, { recursive: true, mode: 0o700 });
      await this.#forgetOld();
      received = 0;
    }
    if (received > sizeBytes) throw new RangeError("Another file is coming in under this upload.");
    if (read && offset === received && received < sizeBytes) {
      const bytes = await read();
      if (received + bytes.byteLength > sizeBytes)
        throw new RangeError("This piece goes past the end of the file.");
      await append(partial, received, bytes);
      received += bytes.byteLength;
    }
    if (received < sizeBytes) return { received, name: null };
    const placed = await place(partial, await folder(), name);
    await writeFile(partial + finished, placed, { mode: 0o600 });
    await rm(partial, { force: true });
    return { received, name: placed };
  }

  /** The name a finished upload got, while its file is where it was put, as it was put there. */
  async #stillThere(marker: string, sizeBytes: number, folder: () => Promise<string>) {
    const finishedAt = await stat(marker).catch(() => null);
    if (!finishedAt) return null;
    const name = await readFile(marker, "utf8");
    const file = await lstat(join(await folder(), name)).catch(() => null);
    if (file?.isFile() && file.size === sizeBytes && file.mtimeMs <= finishedAt.mtimeMs)
      return name;
    await rm(marker, { force: true });
    return null;
  }

  async #forgetOld(): Promise<void> {
    for (const name of await readdir(this.#directory)) {
      const path = join(this.#directory, name);
      const file = await stat(path).catch(() => null);
      if (file && Date.now() - file.mtimeMs > keptMs) await rm(path, { force: true });
    }
  }
}

async function sizeOf(path: string): Promise<number | null> {
  const file = await lstat(path).catch(() => null);
  return file?.isFile() ? file.size : null;
}

/** Adds the piece whole or not at all, so what is there is always a true beginning of the file. */
async function append(path: string, at: number, bytes: Uint8Array): Promise<void> {
  const file = await open(
    path,
    constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | noFollowFlag(),
    0o666,
  );
  try {
    await file.writeFile(bytes);
  } catch (error) {
    await truncate(path, at).catch(() => undefined);
    throw error;
  } finally {
    await file.close();
  }
}

/** Puts the whole file into the folder as `name`, or `name 2` where one of that name is. */
async function place(partial: string, folder: string, name: string): Promise<string> {
  const extension = extname(name);
  const stem = basename(name, extension);
  for (let count = 1; ; count++) {
    const chosen = count === 1 ? name : `${stem} ${count}${extension}`;
    const target = join(folder, chosen);
    try {
      await link(partial, target);
      return chosen;
    } catch (error) {
      if (codeOf(error) === "EEXIST") continue;
    }
    // Another disk, or one without hard links: a copy, removed again if it cannot be finished.
    try {
      await copyFile(partial, target, constants.COPYFILE_EXCL);
      return chosen;
    } catch (error) {
      if (codeOf(error) === "EEXIST") continue;
      await rm(target, { force: true });
      throw error;
    }
  }
}

function codeOf(error: unknown): string | undefined {
  return error instanceof Error && "code" in error ? String(error.code) : undefined;
}

export function diskFull(error: unknown): boolean {
  return ["ENOSPC", "EDQUOT"].includes(codeOf(error) ?? "");
}
