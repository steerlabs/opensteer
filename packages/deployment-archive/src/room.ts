import { statfs } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

const MiB = 1024 * 1024;

/** What a disk has left: bytes, and files and folders where it counts them. */
export interface DiskRoom {
  readonly bytes: number;
  readonly entries: number;
}

/** What stays free for the computer itself, whatever is unpacked onto its disk. */
const kept: DiskRoom = { bytes: 256 * MiB, entries: 10_000 };
/** What a file or folder takes on a disk beside what is in it, an empty one too. */
const entryBytes = 4_096;
const watchEveryMs = 100;

export class DiskTooFullError extends Error {
  readonly code = "ENOSPC";
  constructor() {
    super("This computer's disk has too little room for the Opensteer that is moving here");
    this.name = "DiskTooFullError";
  }
}

export interface RoomLeftOptions {
  /** How much may be written between two looks at the disk: less where more comes of each byte. */
  readonly everyBytes?: number;
  /** For tests: what the disk of a folder has left. */
  readonly free?: (folder: string) => Promise<DiskRoom>;
}

/**
 * How large packed data is shows only as it is unpacked. So whoever writes says before each piece what
 * it takes, and the disk is looked at now and then: the writing ends before the disk is full.
 */
export class RoomLeft {
  #asked = 0;
  readonly #everyBytes: number;
  readonly #free: (folder: string) => Promise<DiskRoom>;

  constructor({ everyBytes = 4 * MiB, free = freeOnDisk }: RoomLeftOptions = {}) {
    this.#everyBytes = everyBytes;
    this.#free = free;
  }

  /** `bytes` more are about to be written to the disk `folder` is on. */
  async take(bytes: number, folder: string): Promise<void> {
    this.#asked += bytes;
    if (this.#asked < this.#everyBytes) return;
    const asked = this.#asked;
    this.#asked = 0;
    if (!(await this.#has(asked, folder))) throw new DiskTooFullError();
  }

  /** One more file, folder or link is about to be made there. */
  takeEntry(folder: string): Promise<void> {
    return this.take(entryBytes, folder);
  }

  /** Watches the disk while others write to it: `work` is told to end before the disk is full. */
  async during<Result>(
    folder: string,
    work: (signal: AbortSignal) => Promise<Result>,
  ): Promise<Result> {
    const full = new AbortController();
    const over = new AbortController();
    const watch = async () => {
      for (;;) {
        await delay(watchEveryMs, undefined, { signal: over.signal });
        if (await this.#has(0, folder)) continue;
        full.abort(new DiskTooFullError());
        return;
      }
    };
    // Ended by the work's end; a disk that can't be looked at is no reason to end the work.
    const watching = watch().catch(() => undefined);
    try {
      return await work(full.signal);
    } finally {
      over.abort();
      await watching;
    }
  }

  async #has(bytes: number, folder: string): Promise<boolean> {
    const left = await this.#free(folder);
    return left.bytes >= kept.bytes + bytes && left.entries >= kept.entries;
  }
}

async function freeOnDisk(folder: string): Promise<DiskRoom> {
  const { bavail, bsize, ffree, files } = await statfs(folder);
  // Some file systems have no fixed number of files, and say 0.
  return { bytes: bavail * bsize, entries: files > 0 ? ffree : Number.POSITIVE_INFINITY };
}
