import { constants, createReadStream, type BigIntStats } from "node:fs";
import {
  link,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  truncate,
  writeFile,
} from "node:fs/promises";
import { extname, join, parse } from "node:path";
import { noFollowFlag } from "@opensteer/shared/privateFiles";

/** An upload nobody goes on with is kept this long, and so is the answer to a finished one. */
const keptMs = 24 * 60 * 60_000;
const publishing = ".publishing";

/** A name alone cannot distinguish a replacement carrying an older modification time. */
function receipt(name: string, file: BigIntStats): string {
  return [name, file.dev, file.ino, file.mtimeNs].join("\0");
}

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
    const path = join(this.#directory, uploadId);
    const marker = path + ".done";
    const done = await this.#stillThere(marker, sizeBytes, folder);
    if (done !== null) return { received: sizeBytes, name: done };
    const partial = path + ".part";
    const file = await lstat(partial).catch(() => null);
    let received = file?.isFile() ? file.size : null;
    if (received === null) {
      await mkdir(this.#directory, { recursive: true, mode: 0o700 });
      await this.#forgetOld(uploadId);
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
    const destination = await folder();
    // Leave the resumable name before linking. A public edit changes the same bytes, even
    // if the person then deletes the visible name and leaves just one link again.
    const source = path + publishing;
    await rename(partial, source);
    const placed = await place(source, partial, destination, name, sizeBytes);
    await rm(source, { force: true });
    await writeFile(marker, receipt(placed.name, placed.file), { mode: 0o600 });
    return { received, name: placed.name };
  }

  /** The name a finished upload got, while its file is where it was put, as it was put there. */
  async #stillThere(marker: string, sizeBytes: number, folder: () => Promise<string>) {
    const saved = await readFile(marker, "utf8").catch(ifMissing);
    if (saved === null) return null;
    // A filename cannot contain NUL. Receipts from older Runners hold only the name.
    const separator = saved.indexOf("\0");
    if (separator > 0) {
      const name = saved.slice(0, separator);
      const file = await lstat(join(await folder(), name), { bigint: true }).catch(ifMissing);
      if (file?.isFile() && file.size === BigInt(sizeBytes) && saved === receipt(name, file))
        return name;
    }
    await rm(marker, { force: true });
    return null;
  }

  async #forgetOld(starting: string): Promise<void> {
    for (const name of await readdir(this.#directory)) {
      const path = join(this.#directory, name);
      const file = await stat(path).catch(() => null);
      // Older Runners linked the bare upload ID itself. Neither source is safe to resume.
      const abandoned = name === starting || name === starting + publishing;
      // A resumed upload can still have yesterday's timestamp while its next piece travels.
      const id = parse(name).name;
      if (abandoned || (file && Date.now() - file.mtimeMs > keptMs && !this.#turns.has(id)))
        await rm(path, { force: true });
    }
  }
}

/** Adds the piece whole or not at all, so what is there is always a true beginning of the file. */
async function append(path: string, at: number, bytes: Uint8Array): Promise<void> {
  const file = await open(
    path,
    constants.O_WRONLY | (at === 0 ? constants.O_CREAT : 0) | constants.O_APPEND | noFollowFlag(),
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

/** Leave room for the number without cutting through a character or losing the extension. */
function numberedName(name: string, count: number): string {
  const suffix = ` ${count}`;
  const extension = extname(name);
  const room = 255 - Buffer.byteLength(suffix);
  const keep = Buffer.byteLength(extension) < room ? extension : "";
  const stem = Array.from(name.slice(0, name.length - keep.length));
  while (Buffer.byteLength(stem.join("") + keep) > room) stem.pop();
  return stem.join("") + suffix + keep;
}

/** Puts the whole file into the folder as `name`, or `name 2` where one of that name is. */
async function place(
  source: string,
  partial: string,
  folder: string,
  name: string,
  sizeBytes: number,
) {
  const original = await lstat(source, { bigint: true });
  if (original.size !== BigInt(sizeBytes)) throw new RangeError("The upload is incomplete.");
  for (let count = 1; ; count++) {
    const chosen = count === 1 ? name : numberedName(name, count);
    const target = join(folder, chosen);
    try {
      await link(source, target);
      return { name: chosen, file: original };
    } catch (error) {
      const code = codeOf(error);
      if (code === "EEXIST") continue;
      // Only a definite refusal leaves the source private. A lost reply can mean the
      // link already exists, or even that it was edited and removed in the meantime.
      if (!code || !linkRefusals.has(code)) {
        if (await sameFile(target, original)) return { name: chosen, file: original };
        throw error;
      }
    }
    // Another disk, or one without hard links. Read the copy's identity through the handle
    // that wrote it, even if somebody replaces the name while the copy is finishing.
    const copy = await open(target, "wx").catch(async (error: unknown) => {
      if (codeOf(error) === "EEXIST") return null;
      await rename(source, partial);
      throw error;
    });
    if (!copy) continue;
    try {
      await copy.writeFile(createReadStream(source)).catch(async (error: unknown) => {
        // Only undo our own short write. The last byte may have made it, or
        // someone may already have replaced the file.
        const file = await copy.stat({ bigint: true });
        if (file.size >= original.size || !(await sameFile(target, file)))
          throw new Error("Could not confirm whether the file was placed.", { cause: error });
        await rm(target);
        await rename(source, partial);
        throw error;
      });
      return { name: chosen, file: await copy.stat({ bigint: true }) };
    } finally {
      await copy.close();
    }
  }
}

async function sameFile(path: string, file: BigIntStats) {
  const current = await lstat(path, { bigint: true }).catch(ifMissing);
  return (
    current?.dev === file.dev &&
    current.ino === file.ino &&
    current.size === file.size &&
    current.mtimeNs === file.mtimeNs
  );
}

function ifMissing(error: unknown) {
  if (codeOf(error) === "ENOENT") return null;
  throw error;
}

const linkRefusals = new Set([
  "EXDEV",
  "EMLINK",
  "EPERM",
  "EACCES",
  "ENOTSUP",
  "EOPNOTSUPP",
  "ENOSYS",
  "ENOENT",
  "ENOTDIR",
  "EROFS",
  "ENOSPC",
  "EDQUOT",
]);

function codeOf(error: unknown): string | undefined {
  return error instanceof Error && "code" in error ? String(error.code) : undefined;
}

export function diskFull(error: unknown): boolean {
  return ["ENOSPC", "EDQUOT"].includes(codeOf(error) ?? "");
}
