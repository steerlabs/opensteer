import { createHash } from "node:crypto";
import { once } from "node:events";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, rename, rm, statfs } from "node:fs/promises";
import { dirname, join } from "node:path";
import { PassThrough, type Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip, createGzip } from "node:zlib";
import {
  applyDatabaseLook,
  DatabaseChangedShapeError,
  DatabaseLooks,
  isLookGivingWay,
} from "@opensteer/database/looks";
import {
  dumpDatabase,
  openArchive,
  postgresConnection,
  RoomLeft,
  type RoomLeftOptions,
  sealArchive,
  type ArchiveManifest,
} from "@opensteer/deployment-archive";

/** The move's archive, whose key opens a look too. */
interface LookArchive {
  readonly archiveId: string;
  readonly deploymentId: string;
  /** Base64. */
  readonly dataKey: string;
}

/** A look's own file: 0 is a dump of the whole database, each one after it what changed since. */
const lookFile = (folder: string, look: number) => join(folder, String(look));
/** What its seal says it is: none can take another's place. */
const lookId = ({ archiveId }: LookArchive, look: number) => `${archiveId}/database/${look}`;

/** Exactly these files and no others: what an archive says of the looks that came before it. */
export type DatabaseLooksSent = NonNullable<ArchiveManifest["database"]["looks"]>;
const noLook = "0".repeat(64);
const firstLooks = 3;
const following = (chain: string, digest: string) =>
  createHash("sha256").update(chain, "hex").update(digest, "hex").digest("hex");

/** The same bytes, and their digest once all went through. */
function digesting() {
  const hash = createHash("sha256");
  return {
    async *through(source: AsyncIterable<Buffer>): AsyncGenerator<Buffer> {
      for await (const bytes of source) {
        hash.update(bytes);
        yield bytes;
      }
    },
    digest: () => hash.digest("hex"),
  };
}

export interface DatabaseAheadOptions {
  /** A private folder of this database's looks alone; what travels is in its folder `looks`. */
  readonly folder: string;
  readonly archive: LookArchive;
  readonly databaseUrl: string;
  readonly binDirectory: string;
  readonly onError: (error: unknown) => void;
  /** The bytes free on the disk of a folder. */
  readonly freeBytes?: (folder: string) => Promise<number>;
}

async function freeOnDisk(folder: string): Promise<number> {
  const { bavail, bsize } = await statfs(folder);
  return bavail * bsize;
}

/**
 * This Home's database on its way to another computer while everybody works: a folder of files that
 * travels as one more tree of the move's copy `host`. In the pause only the last look is left.
 *
 * Each file is sealed with the archive's own key, not the copy's: the computer it goes to can open
 * none of them before the Account hands it the archive, and never if the move is given up.
 *
 * It only ever saves time. Whatever goes wrong here gives it up, and the move's archive carries the
 * database as it does to a computer that doesn't take it this way. So does a restart of this Home
 * once everything rests: a copy begins only while everybody works.
 */
export class DatabaseAhead {
  readonly #options: DatabaseAheadOptions;
  #looks: DatabaseLooks | undefined;
  #sent: DatabaseLooksSent = { last: 0, chain: noLook };
  /** The seal the last look was taken under; nothing has changed since then. */
  #under: string | null = null;
  #givenUp = false;
  /** How often the first look gave way: each time the whole database was saved for nothing. */
  #gaveWay = 0;
  #serial: Promise<unknown> = Promise.resolve();
  readonly #closing = new AbortController();

  constructor(options: DatabaseAheadOptions) {
    this.#options = options;
  }

  /** Adds what changed since the last look; under a seal once. */
  look(seal: string | null): Promise<void> {
    const run = this.#serial.then(() => this.#look(seal));
    this.#serial = run;
    return run;
  }

  /** Every look up to the last one under this seal; null where the archive has to carry the database. */
  async sent(seal: string): Promise<DatabaseLooksSent | null> {
    await this.look(seal);
    return this.#under === seal ? this.#sent : null;
  }

  /** The tree that travels. */
  static tree(folder: string): string {
    return join(folder, "looks");
  }

  /** Whether its first look is there, or none will be. */
  get begun(): boolean {
    return this.#givenUp || this.#sent.chain !== noLook;
  }

  /** Ends it for this move: the archive carries the database. */
  giveUp(error: unknown): Promise<void> {
    const run = this.#serial.then(() => this.#giveUp(error));
    this.#serial = run;
    return run;
  }

  async close(): Promise<void> {
    this.#closing.abort(new Error("The move's copies were closed"));
    // Ends what the database is asked at this moment.
    await this.#end();
    await this.#serial;
  }

  async #look(seal: string | null): Promise<void> {
    if (this.#givenUp || (seal !== null && this.#under === seal)) return;
    // This Home restarted once everything rested. What was sent before stays: an archive may name it.
    if (seal !== null && !this.#looks) return;
    this.#under = null;
    try {
      try {
        await (this.#looks ? this.#next(this.#looks, seal) : this.#first());
      } catch (error) {
        if (!(error instanceof DatabaseChangedShapeError) || seal !== null) throw error;
        await this.#end();
        await this.#first();
      }
      this.#under = seal;
    } catch (error) {
      if (seal === null && isLookGivingWay(error)) {
        // The next look finds the same.
        if (this.begun) return;
        await this.#end();
        // Nobody rests before the first one is there, so it doesn't try for ever.
        if ((this.#gaveWay += 1) < firstLooks) return;
      }
      await this.#giveUp(error);
    }
  }

  async #giveUp(error: unknown): Promise<void> {
    if (this.#givenUp) return;
    this.#givenUp = true;
    this.#under = null;
    await this.#end();
    // The next start begins anew and clears it then.
    if (this.#closing.signal.aborted) return;
    await rm(this.#options.folder, { recursive: true, force: true }).catch(() => undefined);
    this.#options.onError(error);
  }

  async #first(): Promise<void> {
    const { binDirectory, databaseUrl, folder } = this.#options;
    const closing = this.#closing.signal;
    closing.throwIfAborted();
    // What an earlier start left is of a connection that is gone.
    await rm(folder, { recursive: true, force: true });
    await mkdir(DatabaseAhead.tree(folder), { recursive: true, mode: 0o700 });
    this.#sent = { last: 0, chain: noLook };
    closing.throwIfAborted();
    const looks = (this.#looks = await DatabaseLooks.open(databaseUrl));
    closing.throwIfAborted();
    // Packed it lies here up to three times while it travels, and this Home needs this disk too.
    const needed = 3 * (await looks.databaseBytes());
    if ((await (this.#options.freeBytes ?? freeOnDisk)(folder)) < needed)
      throw new Error("This disk has too little room to send the database ahead");
    await this.#seal(0, async (out) => {
      await looks.first((snapshot) =>
        dumpDatabase({
          binDirectory,
          connection: postgresConnection(databaseUrl),
          output: out,
          snapshot,
          signal: closing,
        }),
      );
      return true;
    });
  }

  async #next(looks: DatabaseLooks, seal: string | null): Promise<void> {
    this.#closing.signal.throwIfAborted();
    await this.#seal(this.#sent.last + 1, async (out) => {
      const { changed, gone } = await looks.next(async (line) => {
        if (out.destroyed) throw new Error("What a look found can't be written");
        if (!out.write(`${line}\n`)) await once(out, "drain", { signal: this.#closing.signal });
      }, seal !== null);
      return seal !== null || changed + gone > 0;
    });
  }

  /** Seals what is written as this look's file; nothing of it ever lies open. None if not wanted. */
  async #seal(look: number, write: (out: Writable) => Promise<boolean>): Promise<void> {
    const { archive, folder } = this.#options;
    const file = join(folder, "sealing");
    const digest = digesting();
    const out = new PassThrough();
    const sealed = pipeline(
      out,
      // A dump is packed already.
      createGzip({ level: look === 0 ? 0 : 1 }),
      sealArchive(Buffer.from(archive.dataKey, "base64"), {
        archiveId: lookId(archive, look),
        deploymentId: archive.deploymentId,
      }),
      digest.through,
      createWriteStream(file, { mode: 0o600 }),
      { signal: this.#closing.signal },
    );
    sealed.catch(() => undefined);
    let wanted: boolean;
    try {
      wanted = await write(out);
      out.end();
      await sealed;
    } catch (error) {
      out.destroy();
      await sealed.catch(() => undefined);
      await rm(file, { force: true }).catch(() => undefined);
      throw error;
    }
    if (!wanted) return rm(file);
    await rename(file, lookFile(DatabaseAhead.tree(folder), look));
    this.#sent = { last: look, chain: following(this.#sent.chain, digest.digest()) };
  }

  async #end(): Promise<void> {
    const looks = this.#looks;
    this.#looks = undefined;
    await looks?.close();
  }
}

/** The longest line of a look; the source ends one at a few megabytes. */
const longestLine = 64 * 1024 * 1024;

/**
 * Reads a database that came this way into an empty one: its dump, and every look after it at once.
 * `restore` takes the dump in, and says what columns the source's tables have, in their order.
 */
export async function restoreDatabaseAhead(
  from: {
    readonly folder: string;
    readonly sent: DatabaseLooksSent;
    readonly archive: LookArchive;
  },
  dump: string,
  /** A folder on the disk the database is on: the dump may lie on another. */
  disk: string,
  restore: () => Promise<{ readonly tables: ReadonlyMap<string, readonly string[]> }>,
  databaseUrl: string,
  /** For tests: what a disk has left. */
  free?: RoomLeftOptions["free"],
): Promise<void> {
  const { archive, folder, sent } = from;
  let chain = noLook;
  // One for each disk: what one of them takes says nothing of the other.
  const [room, dumpRoom] = [0, 1].map(
    () => new RoomLeft({ everyBytes: 1024 * 1024, ...(free ? { free } : {}) }),
  ) as [RoomLeft, RoomLeft];
  const opened = async function* (look: number) {
    const sealed = digesting();
    for await (const bytes of openLook(archive, lookFile(folder, look), look, sealed.through)) {
      if (look === 0) await dumpRoom.take(bytes.byteLength, dirname(dump));
      yield bytes;
    }
    chain = following(chain, sealed.digest());
  };
  await pipeline(opened(0), createWriteStream(dump, { flags: "wx", mode: 0o600 }));
  const { tables } = await restore();
  const lines = async function* () {
    for (let look = 1; look <= sent.last; look += 1)
      for await (const line of linesOf(opened(look))) {
        // It is written to the table, to its indexes and to the server's log.
        await room.take(3 * line.length, disk);
        yield line;
      }
    // Before anything of them counts.
    if (chain !== sent.chain)
      throw new Error("The looks at the database here are not those this archive ends");
  };
  await applyDatabaseLook(databaseUrl, lines(), tables);
}

/** What was sealed, a piece at a time; it ends only once the seal has proved its end. */
async function* openLook(
  archive: LookArchive,
  file: string,
  look: number,
  through: (source: AsyncIterable<Buffer>) => AsyncGenerator<Buffer>,
): AsyncGenerator<Buffer> {
  const gunzip = createGunzip();
  const flowing = pipeline(
    createReadStream(file),
    through,
    openArchive(Buffer.from(archive.dataKey, "base64"), {
      onHeader: ({ archiveId, deploymentId }) => {
        if (archiveId !== lookId(archive, look) || deploymentId !== archive.deploymentId)
          throw new Error("This is another look at the database, or another move's");
      },
    }),
    gunzip,
  );
  flowing.catch(() => undefined);
  for await (const bytes of gunzip) yield bytes as Buffer;
  await flowing;
}

/** Only `\n` ends a line: `readline` also ends one at characters that a message may hold. */
async function* linesOf(source: AsyncIterable<Buffer>): AsyncGenerator<string> {
  let begun: Buffer[] = [];
  let length = 0;
  for await (const bytes of source) {
    let from = 0;
    for (let end: number; (end = bytes.indexOf(10, from)) !== -1; from = end + 1) {
      yield Buffer.concat([...begun, bytes.subarray(from, end)]).toString("utf8");
      begun = [];
      length = 0;
    }
    if (from === bytes.byteLength) continue;
    begun.push(bytes.subarray(from));
    length += bytes.byteLength - from;
    if (length > longestLine) throw new Error("A line of a look at the database is too long");
  }
  if (begun.length > 0) throw new Error("A look at the database was cut off");
}
