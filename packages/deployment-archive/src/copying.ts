import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream, constants as fsConstants } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip, createGzip } from "node:zlib";
import {
  noFollowFlag,
  setPrivateDirectoryMode,
  setPrivateHandleMode,
  syncDirectory,
} from "@opensteer/shared/privateFiles";
import {
  ArchiveFormatError,
  BlockReader,
  EntryCount,
  FolderModes,
  bufferEntry,
  linkedTree,
  padding,
  readEntry,
  treeEntries,
  treeSegments,
  writeAll,
  zeroBlock,
  type ArchiveDirectoryMode,
  type ArchiveTreeSource,
  type ArchiveWriteReport,
  type ChangedWhileReadError,
  type TarEntry,
  type TreeLook,
} from "./container.js";
import { appendLines, linesIn } from "./lines.js";
import { makeLink } from "./links.js";
import { type ArchiveTreeRoot, type CopiedTreeRoot } from "./manifest.js";
import { RoomLeft, type RoomLeftOptions } from "./room.js";
import { SealedArchiveError, openArchive, sealArchive } from "./sealing.js";

/**
 * Trees copied to another computer while they are in use, and afterwards only what changed.
 *
 * The source looks over the trees again and again. What the target does not have yet goes into
 * numbered parts: each an archive's own tar, gzip and seal, at most a little over `partBytes` or
 * one file, whole on the source's disk before it is served, and kept there until the target has it
 * whole on its own disk and asks for the one after it. So a dropped line costs nothing, and a
 * restart of either side at most a part. The look that begins once the source is sealed is the last
 * one, and its last part says so. A seal that is lifted again takes that back: the copy goes on, and
 * the next seal has its own end.
 *
 * A part opens only with the data key and only as itself: its sealed header names the copy, the
 * part's number and the chain of every part before it, so none can be altered, left out, repeated
 * or put in another's place. Both sides end with the same chain only when the target has applied
 * exactly the parts the source wrote.
 */
export interface CopyPosition {
  /** The last part the target holds whole; 0 before the first. */
  readonly part: number;
  /** The digest over that part and all before it. */
  readonly chain: string;
}

const start: CopyPosition = { part: 0, chain: "0".repeat(64) };

export interface CopyIdentity {
  readonly archiveId: string;
  readonly deploymentId: string;
  /** Which of the move's copies this is: they share a data key. */
  readonly name: string;
  readonly dataKey: Buffer;
}

/** The target is not where this copy left it: it starts over. */
export class CopyLostError extends Error {
  constructor() {
    super("The copy's target is not where this copy left it");
    this.name = "CopyLostError";
  }
}

/**
 * This disk has something else under a name that the copy brings: most Macs take `Notes.md` and
 * `notes.md`, or two ways to write é, for one name. Neither may take the other's place.
 */
export class SameNameError extends Error {
  /** Both paths inside their tree: the one that comes, and the one that is there. */
  readonly paths: readonly [string, string];
  constructor(comes: string, there: string) {
    super("Two names of this copy are one name on this computer's disk");
    this.name = "SameNameError";
    this.paths = [comes, there];
  }
}

/**
 * Alike for all names that some disk takes for one, and for a few more: it only says what to send
 * first. Whether two are one is for the target's own disk to say (`SameNameError`).
 */
export function nameKey(name: string): string {
  return name.normalize("NFD").toLowerCase().toUpperCase().normalize("NFC");
}

const defaultPartBytes = 64 * 1024 * 1024;
const removedEntry = "part/removed.json";
const endEntry = "part/end.json";
const maximumControlBytes = 64 * 1024 * 1024;

/** A copy's names go into the sealed header side by side: neither may hold what separates them. */
function checkIdentity(copy: CopyIdentity): void {
  if (copy.archiveId.includes("/") || copy.name.includes("/"))
    throw new TypeError("A copy's archive and name hold no slash");
}

function same(a: CopyPosition, b: CopyPosition): boolean {
  return a.part === b.part && a.chain === b.chain;
}

/** What the sealed header of the part after `previous` must say. */
function partId(copy: CopyIdentity, previous: CopyPosition): string {
  return `${copy.archiveId}/${copy.name}/${previous.part + 1}/${previous.chain}`;
}

function following(previous: CopyPosition, digest: string): CopyPosition {
  return {
    part: previous.part + 1,
    chain: createHash("sha256").update(previous.chain, "hex").update(digest, "hex").digest("hex"),
  };
}

function digesting(): { readonly through: Transform; digest(): string } {
  const hash = createHash("sha256");
  return {
    through: new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        hash.update(chunk);
        callback(null, chunk);
      },
    }),
    digest: () => hash.digest("hex"),
  };
}

async function readOptional(path: string): Promise<string | null> {
  return readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
}

async function writeDurable(path: string, text: string): Promise<void> {
  const next = `${path}.next`;
  await rm(next, { force: true });
  const handle = await open(next, "wx", 0o600);
  try {
    await handle.writeFile(text);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(next, path);
  await syncDirectory(dirname(path));
}

async function appendDurable(path: string, text: string): Promise<void> {
  const handle = await open(path, "a", 0o600);
  try {
    await handle.writeFile(text);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** One entry the target has, by its version, or no longer has (`null`). */
type SentLine = readonly [entry: string, print: string | null];

/** After the lines of a part: the target holds it. */
type HeldLine = CopyPosition & Pick<Part, "endsSeal">;

interface Part {
  readonly previous: CopyPosition;
  readonly position: CopyPosition;
  /** The seal this part ends the copy under; null for any other part. */
  readonly endsSeal: string | null;
  /** SHA-256 of the sealed part. */
  readonly digest: string;
  readonly sizeBytes: number;
  readonly files: number;
  readonly lines: readonly SentLine[];
  /** By how much it changes the bytes of the files the target has. */
  readonly bytes: number;
}

export type NextPart =
  | {
      readonly kind: "part";
      readonly file: string;
      readonly part: number;
      /** SHA-256 of `file`: the same part sealed again is another file. */
      readonly digest: string;
      readonly sizeBytes: number;
      readonly files: number;
      readonly final: boolean;
    }
  /** The target has everything as the last whole look found it. */
  | { readonly kind: "unchanged" }
  /** The target has everything as it was under this seal. */
  | { readonly kind: "complete" };

/** A look over the trees that is under way. */
interface Look {
  readonly seal: string | null;
  readonly startedAt: number;
  readonly entries: AsyncGenerator<Buffer>;
  /** The first bytes of an entry read beyond the end of the last part. */
  carried: Buffer | undefined;
  /** The last bytes given out ended an entry: a part may end here. */
  atEntryEnd: boolean;
  bytes: number;
  missed: ChangedWhileReadError | undefined;
  /** By folder, the names the target had when this look first asked. */
  hadIn?: ReadonlyMap<string, readonly string[]>;
}

export interface TreeCopySenderOptions extends CopyIdentity {
  /** A tree whose folder does not exist (yet) is left out when it says so. */
  readonly trees: readonly (ArchiveTreeSource & { readonly optional?: true })[];
  /** A private folder of this copy alone; another start with the same one goes on. */
  readonly stateDirectory: string;
  readonly partBytes?: number;
  /** Runs before each look over the trees, under the seal the look is taken under. */
  readonly beforeLook?: (seal: string | null) => Promise<void>;
  /** How long to leave the disk alone after a look that took so long, while nobody waits for it. */
  readonly restMs?: (lookMs: number) => number;
}

/**
 * A look costs the person's computer something: about a fifth of the time goes into looking. Never
 * longer than a minute, since the first look takes as long as everything takes to travel.
 */
export const restAfterLook = (lookMs: number) => Math.min(60_000, Math.max(5_000, 4 * lookMs));

interface CopyState {
  readonly seal: string | null;
  /** Only a background copy can take the full rest between scans. */
  readonly ahead?: true;
}

/** The source's side of a copy. */
export class TreeCopySender {
  readonly #options: TreeCopySenderOptions;
  readonly #partBytes: number;
  /** What the target has, or will once it has the parts already made. */
  #sent = new Map<string, string>();
  #held: CopyPosition = start;
  /** The seal the target has everything under. */
  #completed: string | null = null;
  #pending: Part | undefined;
  #ahead: Promise<Part | null> | undefined;
  #look: Look | undefined;
  #serial: Promise<unknown> = Promise.resolve();
  /** The last look that reached the end: how long it took and how much it sent. */
  lastLook: { readonly milliseconds: number; readonly bytes: number } | undefined;
  #looks = 0;
  #restUntil = { ahead: 0, waiting: 0 };
  #sentBytes = 0;
  #heldBytes = 0;
  #totalBytes: number | null = null;

  private constructor(options: TreeCopySenderOptions) {
    this.#options = options;
    this.#partBytes = options.partBytes ?? defaultPartBytes;
  }

  static async open(options: TreeCopySenderOptions): Promise<TreeCopySender> {
    checkIdentity(options);
    const copy = new TreeCopySender(options);
    await mkdir(copy.#spool, { recursive: true, mode: 0o700 });
    await setPrivateDirectoryMode(options.stateDirectory);
    await copy.#load();
    return copy;
  }

  /** The seal under which the target has everything, once it has said so. */
  get completed(): string | null {
    return this.#completed;
  }

  /**
   * Whether the target has everything the last whole look found, and that look sent little; or
   * enough looks have shown that a file always in use will not let them send less.
   */
  get caughtUp(): boolean {
    return (
      this.lastLook !== undefined &&
      (this.lastLook.bytes < this.#partBytes || this.#looks >= looksWithoutRest) &&
      this.#look === undefined &&
      this.#pending === undefined
    );
  }

  /** The looks that reached the end. */
  get looks(): number {
    return this.#looks;
  }

  /** The bytes of the files the target has, or will have once the parts already made arrive. */
  get sentBytes(): number {
    return this.#sentBytes;
  }

  /** The bytes of the files the target has said are whole on its disk. */
  get heldBytes(): number {
    return this.#heldBytes;
  }

  /** The bytes of all the files the copy brings, once a first look has counted them; more may come. */
  get totalBytes(): number | null {
    return this.#totalBytes === null ? null : Math.max(this.#totalBytes, this.#sentBytes);
  }

  /**
   * What the target at `position` needs next. Asking from a new position says that the part before
   * it is whole and on the target's disk. `seal` names the seal under which nothing here changes any
   * more; null while the trees are in use.
   */
  next(position: CopyPosition, state: CopyState): Promise<NextPart> {
    return this.#exclusive(() => this.#next(position, state));
  }

  /** Ends what is being read. The copy goes on from its folder when it is opened again. */
  async close(): Promise<void> {
    await this.#exclusive(async () => {
      await this.#ahead?.catch(() => undefined);
      await this.#endLook();
    });
  }

  get #log(): string {
    return join(this.#options.stateDirectory, "sent.jsonl");
  }
  get #spool(): string {
    return join(this.#options.stateDirectory, "spool");
  }
  #file(part: number): string {
    return join(this.#options.stateDirectory, `part-${part}`);
  }

  #exclusive<T>(work: () => Promise<T>): Promise<T> {
    const run = this.#serial.then(work, work);
    this.#serial = run.catch(() => undefined);
    return run;
  }

  async #next(position: CopyPosition, { seal, ahead: preparing }: CopyState): Promise<NextPart> {
    try {
      if (this.#pending && same(position, this.#pending.position)) await this.#hold(this.#pending);
      else if (!same(position, this.#held)) {
        if (position.part !== 0) throw new CopyLostError();
        await this.#startOver();
      }
      if (!this.#pending) {
        if (seal !== null && this.#completed === seal) return { kind: "complete" };
        const ahead = this.#ahead;
        this.#ahead = undefined;
        let part = await ahead;
        // Switch can arrive during a long rest. Use the current request, even on an open copy.
        const restUntil = preparing ? this.#restUntil.ahead : this.#restUntil.waiting;
        if (!part && (seal !== null || this.#look || Date.now() >= restUntil))
          part = await this.#make(this.#held, seal);
        if (!part) return { kind: "unchanged" };
        await writeDurable(`${this.#file(part.position.part)}.json`, JSON.stringify(part));
        this.#pending = part;
      }
      const part = this.#pending;
      // The next one of the same look is made while this one travels.
      if (this.#look && !this.#ahead) {
        this.#ahead = this.#make(part.position, seal);
        this.#ahead.catch(() => undefined);
      }
      return {
        kind: "part",
        file: this.#file(part.position.part),
        part: part.position.part,
        digest: part.digest,
        sizeBytes: part.sizeBytes,
        files: part.files,
        final: seal !== null && part.endsSeal === seal,
      };
    } catch (error) {
      if (error instanceof CopyLostError) throw error;
      // Entries of a part that was never whole count as not sent.
      await this.#ahead?.catch(() => undefined);
      this.#ahead = undefined;
      await this.#endLook();
      await this.#load();
      throw error;
    }
  }

  /** The target holds `part`: written down before the part goes. */
  async #hold(part: Part): Promise<void> {
    const lines = part.lines.map((line) => `${JSON.stringify(line)}\n`).join("");
    const held: HeldLine = { ...part.position, endsSeal: part.endsSeal };
    await appendDurable(this.#log, `${lines}${JSON.stringify(held)}\n`);
    this.#held = part.position;
    this.#heldBytes += part.bytes;
    this.#completed = part.endsSeal;
    this.#pending = undefined;
    await this.#drop(part.position.part);
  }

  async #drop(part: number): Promise<void> {
    await rm(this.#file(part), { force: true });
    await rm(`${this.#file(part)}.json`, { force: true });
  }

  async #startOver(): Promise<void> {
    await this.#ahead?.catch(() => undefined);
    this.#ahead = undefined;
    await this.#endLook();
    await rm(this.#options.stateDirectory, { recursive: true, force: true });
    await mkdir(this.#spool, { recursive: true, mode: 0o700 });
    await this.#load();
  }

  async #load(): Promise<void> {
    this.#sent = new Map();
    this.#held = start;
    this.#pending = undefined;
    this.#completed = null;
    this.#sentBytes = 0;
    // A line without its part's position after it was cut off while it was written.
    let lines: SentLine[] = [];
    let whole = 0;
    let read = 0;
    for (const text of ((await readOptional(this.#log)) ?? "").split(/(?<=\n)/u)) {
      read += Buffer.byteLength(text);
      if (!text.endsWith("\n")) break;
      const value = JSON.parse(text) as SentLine | HeldLine;
      if ("part" in value) {
        this.#remember(lines);
        lines = [];
        this.#held = { part: value.part, chain: value.chain };
        this.#completed = value.endsSeal;
        whole = read;
      } else lines.push(value);
    }
    this.#heldBytes = this.#sentBytes;
    if (whole < read) {
      const handle = await open(this.#log, "r+");
      try {
        await handle.truncate(whole);
        await handle.sync();
      } finally {
        await handle.close();
      }
    }
    const next = this.#held.part + 1;
    // A restart can leave parts the target has, or that were never whole.
    for (const name of await readdir(this.#options.stateDirectory))
      if (/^part-\d+/u.test(name) && name !== `part-${next}` && name !== `part-${next}.json`)
        await rm(join(this.#options.stateDirectory, name), { force: true });
    const pending = await readOptional(`${this.#file(next)}.json`);
    if (pending !== null) {
      const part = JSON.parse(pending) as Part;
      this.#remember(part.lines);
      // One made by an earlier release doesn't say its own.
      this.#pending = { ...part, bytes: this.#sentBytes - this.#heldBytes };
    }
  }

  #remember(lines: readonly SentLine[]): void {
    for (const [entry, print] of lines) {
      this.#sentBytes += printedBytes(print) - printedBytes(this.#sent.get(entry));
      if (print === null) this.#sent.delete(entry);
      else this.#sent.set(entry, print);
    }
  }

  async #endLook(): Promise<void> {
    const look = this.#look;
    this.#look = undefined;
    await look?.entries.return(undefined).catch(() => undefined);
  }

  /** The part after `previous`, whole on disk; null when a look found nothing to send. */
  async #make(previous: CopyPosition, seal: string | null): Promise<Part | null> {
    // What changed behind a look that began before this seal needs another, from the top.
    if (this.#look && this.#look.seal !== seal) await this.#endLook();
    const lines: SentLine[] = [];
    const filesBefore = this.#report.files;
    const bytesBefore = this.#sentBytes;
    let ended = false;
    let empty = true;
    let final = false;
    const look = (this.#look ??= this.#begin(seal));
    this.#lines = lines;
    const entries = async function* (this: TreeCopySender): AsyncGenerator<Buffer> {
      for (let bytes = 0; ;) {
        look.atEntryEnd = false;
        let chunk = look.carried;
        look.carried = undefined;
        if (!chunk) {
          const next = await look.entries.next();
          if (next.done) {
            ended = true;
            break;
          }
          chunk = next.value;
          if (look.atEntryEnd && bytes >= this.#partBytes) {
            look.carried = chunk;
            break;
          }
        }
        empty = false;
        bytes += chunk.byteLength;
        look.bytes += chunk.byteLength;
        yield chunk;
      }
      final = ended && look.seal !== null && look.missed === undefined;
      yield* bufferEntry(endEntry, Buffer.from(JSON.stringify({ final })), 0o600);
      yield zeroBlock;
      yield zeroBlock;
    }.call(this);
    const file = this.#file(previous.part + 1);
    const partial = `${file}.partial`;
    await rm(partial, { force: true });
    const sealing = digesting();
    const { archiveId, deploymentId, dataKey } = this.#options;
    await pipeline(
      entries,
      createGzip(),
      sealArchive(dataKey, {
        archiveId: partId({ ...this.#options, archiveId }, previous),
        deploymentId,
      }),
      sealing.through,
      createWriteStream(partial, { flags: "wx", mode: 0o600 }),
    );
    if (ended) {
      this.#look = undefined;
      const milliseconds = Date.now() - look.startedAt;
      this.lastLook = { milliseconds, bytes: look.bytes };
      this.#looks += 1;
      const rest = (this.#options.restMs ?? restAfterLook)(milliseconds);
      const now = Date.now();
      this.#restUntil = { ahead: now + rest, waiting: now + Math.min(rest, 5_000) };
      if (look.seal !== null && look.missed) {
        // Something still changes what should stand still: its name goes with the refusal.
        if ((this.#sealedLooks += 1) >= sealedLooks) throw look.missed;
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        if (empty) return this.#make(previous, seal);
      }
    }
    if (empty && !final) {
      await rm(partial, { force: true });
      return null;
    }
    const handle = await open(partial, fsConstants.O_RDONLY | noFollowFlag());
    let sizeBytes: number;
    try {
      await handle.sync();
      sizeBytes = (await handle.stat()).size;
    } finally {
      await handle.close();
    }
    await rename(partial, file);
    await syncDirectory(this.#options.stateDirectory);
    const digest = sealing.digest();
    const position = following(previous, digest);
    return {
      previous,
      position,
      endsSeal: final ? look.seal : null,
      digest,
      sizeBytes,
      files: this.#report.files - filesBefore,
      lines,
      bytes: this.#sentBytes - bytesBefore,
    };
  }

  #lines: SentLine[] = [];
  /** Of every look together. */
  readonly #report: ArchiveWriteReport = { skipped: [], left: [], files: 0, bytes: 0 };
  #sealedLooks = 0;

  #begin(seal: string | null): Look {
    const seen = new Set<string>();
    /** Folders and files another look has to go into. */
    const passedOver: string[] = [];
    /** What went ahead in this look: a change since then is for the next one. */
    const ahead = new Set<string>();
    const look: Omit<Look, "entries"> = {
      seal,
      startedAt: Date.now(),
      carried: undefined,
      atEntryEnd: false,
      bytes: 0,
      missed: undefined,
    };
    const watch: TreeLook = {
      listed: (folder, names) => this.#respelled(look, folder, names),
      has: (entry, print) => {
        seen.add(entry);
        return ahead.has(entry) || this.#sent.get(entry) === print;
      },
      before: (entry, print) => {
        const had = this.#sent.get(entry);
        if (had === undefined || had[0] === print[0]) return undefined;
        return Buffer.concat([...removal([entry])]);
      },
      given: (entry, print) => {
        look.atEntryEnd = true;
        this.#record(entry, print);
      },
      missed: (entry, error) => {
        look.missed = error;
        passedOver.push(`${entry}/`);
        seen.add(entry);
      },
    };
    return Object.assign(look, { entries: this.#entries(look, watch, ahead, seen, passedOver) });
  }

  #record(entry: string, print: string | null): void {
    this.#lines.push([entry, print]);
    this.#remember([[entry, print]]);
  }

  /**
   * What is gone and came back in another spelling goes before the new one: a target's disk may take
   * both for one name, and removed afterwards the new one would be gone.
   */
  *#respelled(
    look: Omit<Look, "entries">,
    folder: string,
    names: readonly string[],
  ): Generator<Buffer> {
    const came = names.filter((name) => !this.#sent.has(`${folder}/${name}`));
    if (came.length === 0) return;
    const had = (look.hadIn ??= byFolder(this.#sent.keys())).get(folder);
    if (!had) return;
    const [now, keys] = [new Set(names), new Set(came.map(nameKey))];
    const old = had.filter((name) => !now.has(name) && keys.has(nameKey(name)));
    if (old.length === 0) return;
    const gone = old.map((name) => `${folder}/${name}`);
    yield* this.#removed(
      look,
      new Set(
        [...this.#sent.keys()].filter((entry) =>
          gone.some((top) => entry === top || entry.startsWith(`${top}/`)),
        ),
      ),
    );
  }

  /** Says that these are gone, by their topmost names. */
  *#removed(look: Omit<Look, "entries">, gone: ReadonlySet<string>): Generator<Buffer> {
    if (gone.size === 0) return;
    yield* removal([...gone].filter((entry) => !gone.has(entry.slice(0, entry.lastIndexOf("/")))));
    look.atEntryEnd = true;
    for (const entry of gone) this.#record(entry, null);
  }

  async *#trees(watch: TreeLook): AsyncGenerator<Buffer> {
    for (const tree of this.#options.trees) {
      if (tree.optional && !(await lstat(tree.directory).catch(absent))) continue;
      yield* treeEntries(tree, this.#spool, this.#report, watch);
    }
  }

  /**
   * The first look counts what there is. The folders go ahead in it, and names that some disk takes
   * for one: a target that can't have both says so at once, not after hours of copying.
   */
  async *#goAhead(watch: TreeLook, ahead: Set<string>): AsyncGenerator<Buffer> {
    const alike = new Set<string>();
    let bytes = 0;
    yield* this.#trees({
      ...watch,
      *listed(folder, names) {
        yield* watch.listed(folder, names);
        const first = new Map<string, string>();
        for (const name of names) {
          const other = first.get(nameKey(name));
          if (other === undefined) first.set(nameKey(name), name);
          else alike.add(`${folder}/${other}`).add(`${folder}/${name}`);
        }
      },
      has: (entry, print) => {
        bytes += printedBytes(print);
        return (print[0] !== "d" && !alike.has(entry)) || watch.has(entry, print);
      },
      given: (entry, print) => {
        watch.given(entry, print);
        ahead.add(entry);
      },
    });
    this.#totalBytes = bytes;
  }

  async *#entries(
    look: Omit<Look, "entries">,
    watch: TreeLook,
    ahead: Set<string>,
    seen: Set<string>,
    passedOver: readonly string[],
  ): AsyncGenerator<Buffer> {
    await this.#options.beforeLook?.(look.seal);
    // Under a seal somebody waits: then one look over everything has to do.
    if (this.#totalBytes === null && look.seal === null) {
      yield* this.#goAhead(watch, ahead);
      // What went ahead may be gone by now, or have another name.
      seen.clear();
      delete look.hadIn;
    }
    yield* this.#trees(watch);
    // What is gone, by its topmost name; nothing below a name that was passed over.
    const gone = new Set<string>();
    for (const entry of this.#sent.keys())
      if (!seen.has(entry) && !passedOver.some((prefix) => entry.startsWith(prefix)))
        gone.add(entry);
    yield* this.#removed(look, gone);
  }
}

function byFolder(entries: Iterable<string>): Map<string, string[]> {
  const folders = new Map<string, string[]>();
  for (const entry of entries) {
    const end = entry.lastIndexOf("/");
    const names = folders.get(entry.slice(0, end));
    if (names) names.push(entry.slice(end + 1));
    else folders.set(entry.slice(0, end), [entry.slice(end + 1)]);
  }
  return folders;
}

/** The size of the file a print is of; 0 for anything else. */
function printedBytes(print: string | null | undefined): number {
  return print?.[0] === "f" ? Number(print.split(":", 2)[1]) : 0;
}

/** After so many looks another one is not worth waiting for. */
const looksWithoutRest = 4;
/** How many looks after the seal may find something still changing. */
const sealedLooks = 5;

/** So many names a target reads into memory at once. */
const removedAtOnce = 20_000;

function* removal(entries: readonly string[]): Generator<Buffer> {
  for (let at = 0; at < entries.length; at += removedAtOnce)
    yield* bufferEntry(
      removedEntry,
      Buffer.from(JSON.stringify(entries.slice(at, at + removedAtOnce))),
      0o600,
    );
}

export interface TreeCopyReceiverOptions extends CopyIdentity {
  /**
   * Where each tree arrives: a folder of this copy alone, in a folder that exists. Whatever is there
   * without this copy's state goes.
   */
  readonly directories: Readonly<Partial<Record<CopiedTreeRoot, string>>>;
  /** A private folder of this copy alone, on the same filesystem as the trees. */
  readonly stateDirectory: string;
  /** For tests: what the disk of a folder has left, and how often it is asked. */
  readonly room?: RoomLeftOptions;
  /** For tests: from what size on the folders' modes are put together. */
  readonly tidiedBytes?: number;
  /** For tests: so many bytes of names may be remembered. */
  readonly rememberedBytes?: number;
}

/** At most this much of small files waits in memory to be written. */
const writers = 32;
const inMemoryFileBytes = 1024 * 1024;

interface ReceiverState {
  /** The last part whose content is in the trees. */
  readonly applied: CopyPosition;
  /** The parts after it that wait whole on disk. */
  readonly held: readonly CopyPosition[];
  /** The last applied part ended a look at the sealed source. */
  readonly complete: boolean;
}

const stateFile = (stateDirectory: string) => join(stateDirectory, "position.json");
const modesFile = (stateDirectory: string) => join(stateDirectory, "modes.jsonl");

export interface ArrivedCopy {
  /** The folders' own modes, deepest first; the trees stay writable to their owner until then. */
  readonly directoryModes: readonly ArchiveDirectoryMode[];
}

/**
 * What a target needs to put a copy in its place once everything of the sealed source is there;
 * null before that. It takes no key: what is there was proved as it was applied.
 */
export async function arrivedCopy(
  target: Pick<TreeCopyReceiverOptions, "directories" | "stateDirectory">,
): Promise<ArrivedCopy | null> {
  const state = await readOptional(stateFile(target.stateDirectory));
  if (state === null) return null;
  const { complete, held } = JSON.parse(state) as ReceiverState;
  if (!complete || held.length > 0) return null;
  const modes = await readModes(target.stateDirectory);
  const known = new Set<string>();
  const directoryModes: ArchiveDirectoryMode[] = [];
  for (const mode of modes.list()) {
    const directory = target.directories[mode.root];
    // Only of what is a folder now, reached through folders: never of a link in one's place.
    if (directory && (await isInFolders(directory, [...mode.segments, "."], known)))
      directoryModes.push(mode);
  }
  return { directoryModes };
}

/**
 * The folders' modes that all parts so far brought, each folder's last one; refused where there are
 * more than this computer can remember at once.
 */
async function readModes(
  stateDirectory: string,
  rememberedBytes?: number,
  /** What a part has just brought. */
  added: readonly ArchiveDirectoryMode[] = [],
): Promise<FolderModes> {
  const modes = new FolderModes();
  const count = new EntryCount(undefined, rememberedBytes);
  const keep = ({ mode, root, segments }: ArchiveDirectoryMode) => {
    const key = FolderModes.key(root, segments);
    // Its name here, and where it is on this disk (`isInFolders`).
    if (!modes.has(key)) count.remember(key, key);
    modes.set(root, segments, mode);
  };
  for await (const { line } of linesIn(modesFile(stateDirectory))) {
    if (line === "") continue;
    let read: ArchiveDirectoryMode;
    try {
      read = JSON.parse(line) as ArchiveDirectoryMode;
    } catch {
      // Cut off with its part, which was applied and written down once more.
      continue;
    }
    keep(read);
  }
  for (const mode of added) keep(mode);
  return modes;
}

function* modeLines(modes: Iterable<ArchiveDirectoryMode>): Generator<string> {
  for (const mode of modes) yield JSON.stringify(mode);
}

/** A copy that goes on for days brings the same folders again: from here on they are put together. */
const tidiedBytes = 64 * 1024 * 1024;

interface PlacedPart {
  readonly final: boolean;
  readonly modes: FolderModes;
}

/** The target's side of a copy. */
export class TreeCopyReceiver {
  readonly #options: TreeCopyReceiverOptions;
  #state: ReceiverState = { applied: start, held: [], complete: false };
  #saving: Promise<void> = Promise.resolve();
  readonly #room: RoomLeft;
  /** The size of the folders' modes when each was last there once. */
  #tidied = 0;

  private constructor(options: TreeCopyReceiverOptions) {
    this.#options = options;
    this.#room = new RoomLeft(options.room);
  }

  static async open(options: TreeCopyReceiverOptions): Promise<TreeCopyReceiver> {
    checkIdentity(options);
    const copy = new TreeCopyReceiver(options);
    await mkdir(options.stateDirectory, { recursive: true, mode: 0o700 });
    await setPrivateDirectoryMode(options.stateDirectory);
    const state = await readOptional(copy.#stateFile);
    if (state === null) await copy.startOver();
    else copy.#state = JSON.parse(state) as ReceiverState;
    await rm(copy.#arriving, { recursive: true, force: true });
    await mkdir(copy.#arriving, { mode: 0o700 });
    return copy;
  }

  /** The last part that is whole on this disk, applied or not: what to ask on from. */
  get position(): CopyPosition {
    return this.#state.held.at(-1) ?? this.#state.applied;
  }

  /** How many parts wait to be applied. */
  get waiting(): number {
    return this.#state.held.length;
  }

  /** Whether everything of the sealed source is here. */
  get complete(): boolean {
    return this.#state.complete && this.#state.held.length === 0;
  }

  /** Where the next part is put while it arrives, by its digest: another sealing is another file. */
  arriving(digest: string): string {
    if (!/^[0-9a-f]{64}$/u.test(digest)) throw new TypeError("Not a part's digest");
    return `${this.#part(this.position.part + 1)}.${digest}`;
  }

  /** What has arrived of the next part, if a line broke in the middle of it. */
  async begun(): Promise<{ readonly digest: string; readonly bytes: number } | null> {
    const prefix = `part-${this.position.part + 1}.`;
    for (const name of await readdir(this.#options.stateDirectory))
      if (name.startsWith(prefix)) {
        const digest = name.slice(prefix.length);
        const { size } = await lstat(this.arriving(digest));
        return { digest, bytes: size };
      }
    return null;
  }

  /** Drops what has arrived of the next part. */
  async dropBegun(): Promise<void> {
    for (let begun = await this.begun(); begun; begun = await this.begun())
      await rm(this.arriving(begun.digest));
  }

  /** Forgets everything this copy brought. */
  async startOver(): Promise<void> {
    for (const directory of Object.values(this.#options.directories))
      await rm(directory, { recursive: true, force: true });
    await rm(this.#options.stateDirectory, { recursive: true, force: true });
    await mkdir(this.#arriving, { recursive: true, mode: 0o700 });
    await setPrivateDirectoryMode(this.#options.stateDirectory);
    await this.#change(() => ({ applied: start, held: [], complete: false }));
  }

  /**
   * Takes over the next part, which arrived whole: from now on this side answers for it. False, and
   * the part is gone, when it is not what the source said it sends. It is proved when it is applied.
   */
  async hold(digest: string): Promise<boolean> {
    const arrived = this.arriving(digest);
    const hash = createHash("sha256");
    const handle = await open(arrived, fsConstants.O_RDONLY | noFollowFlag());
    try {
      for await (const chunk of handle.createReadStream({ autoClose: false }))
        hash.update(chunk as Buffer);
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (hash.digest("hex") !== digest) {
      await rm(arrived);
      return false;
    }
    const position = following(this.position, digest);
    await rename(arrived, this.#part(position.part));
    await syncDirectory(this.#options.stateDirectory);
    await this.#change((state) => ({ ...state, held: [...state.held, position] }));
    return true;
  }

  get #stateFile(): string {
    return stateFile(this.#options.stateDirectory);
  }
  #part(part: number): string {
    return join(this.#options.stateDirectory, `part-${part}`);
  }
  /** One change at a time: a part may arrive while another is applied. */
  #change(next: (state: ReceiverState) => ReceiverState): Promise<void> {
    const saving = this.#saving.then(async () => {
      const state = next(this.#state);
      await writeDurable(this.#stateFile, JSON.stringify(state));
      this.#state = state;
    });
    this.#saving = saving.catch(() => undefined);
    return saving;
  }
  get #modes(): string {
    return modesFile(this.#options.stateDirectory);
  }
  get #arriving(): string {
    return join(this.#options.stateDirectory, "arriving");
  }

  /**
   * Applies the first part that waits, if any. Every byte used here was authenticated first, as part
   * of exactly that part; the copy moves on only once all of it is on disk. After a failure the same
   * part is applied again, over whatever the first attempt left.
   */
  async apply(): Promise<void> {
    const { applied, held } = this.#state;
    const position = held[0];
    if (!position) return;
    const { dataKey, deploymentId } = this.#options;
    const expected = partId(this.#options, applied);
    const file = this.#part(position.part);
    const gunzip = createGunzip();
    const stop = new AbortController();
    const flowing = pipeline(
      createReadStream(file),
      openArchive(dataKey, {
        onHeader: (header) => {
          if (header.archiveId !== expected || header.deploymentId !== deploymentId)
            throw new ArchiveFormatError("This is not the next part of this copy");
        },
      }),
      gunzip,
      { signal: stop.signal },
    );
    flowing.catch(() => undefined);
    let placed: PlacedPart;
    try {
      placed = await this.#place(new BlockReader(gunzip));
      await flowing;
      await this.#keepModes(placed.modes);
    } catch (error) {
      stop.abort();
      // What was wrong with the part says more than the reader it cut short.
      const cause = await flowing.then(
        () => error,
        (first: unknown) => (first instanceof Error && first.name !== "AbortError" ? first : error),
      );
      // Not a part of this copy: no later try could apply it, so it and what follows it go.
      if (cause instanceof SealedArchiveError || cause instanceof ArchiveFormatError) {
        await this.#change((state) => ({ ...state, held: [] }));
        for (const { part } of held) await rm(this.#part(part), { force: true });
      }
      throw cause;
    }
    await this.#change(({ held: waiting }) => ({
      applied: position,
      held: waiting.slice(1),
      complete: placed.final,
    }));
    await rm(file, { force: true });
  }

  async #keepModes(modes: FolderModes): Promise<void> {
    const added = modes.list();
    if (added.length === 0) return;
    const { stateDirectory } = this.#options;
    const take = (bytes: number) => this.#room.take(bytes, stateDirectory);
    const size = (await lstat(this.#modes).catch(absent))?.size ?? 0;
    if (size < Math.max(this.#options.tidiedBytes ?? tidiedBytes, 2 * this.#tidied))
      return appendLines(this.#modes, modeLines(added), take);
    // Over all parts together, before anything of this one is written down.
    const all = await readModes(stateDirectory, this.#options.rememberedBytes, added);
    const next = `${this.#modes}.next`;
    await rm(next, { force: true });
    await appendLines(next, modeLines(all.list()), take);
    await rename(next, this.#modes);
    await syncDirectory(stateDirectory);
    this.#tidied = (await lstat(this.#modes)).size;
  }

  async #place(reader: BlockReader): Promise<PlacedPart> {
    const folders = new Set<string>();
    const touched = new Set<string>();
    const links: {
      readonly path: string;
      readonly inTree: string;
      readonly target: string;
      readonly tree: string;
    }[] = [];
    const modes = new FolderModes();
    const count = new EntryCount(undefined, this.#options.rememberedBytes);
    const writing = new Set<Promise<void>>();
    let failed: unknown;
    const settle = async (most: number) => {
      while (writing.size > most) await Promise.race(writing);
      if (failed) throw failed as Error;
    };
    let final: boolean | undefined;
    try {
      for (;;) {
        const entry = await readEntry(reader);
        if (entry === null) break;
        if (final !== undefined) throw new ArchiveFormatError("The part continues past its end");
        count.entry();
        if (entry.path === removedEntry) {
          await settle(0);
          for (const name of await control(reader, entry, isNames)) await this.#remove(name);
          folders.clear();
          continue;
        }
        if (entry.path === endEntry) {
          ({ final } = await control(reader, entry, isEnd));
          continue;
        }
        const { root, directory, segments } = this.#locate(entry.path);
        const path = join(directory, ...segments);
        const inTree = segments.join("/");
        if (segments.length > 0) {
          if (!(await isInFolders(directory, segments, folders)))
            throw new ArchiveFormatError(`${entry.path} is not in a folder of this copy`);
          const folder = dirname(path);
          if (!touched.has(folder)) count.remember(folder, folder);
          touched.add(folder);
        }
        if (entry.type === "Directory") {
          await this.#room.takeEntry(this.#options.stateDirectory);
          await mkdir(path, { mode: 0o700 }).catch(async (error: NodeJS.ErrnoException) => {
            if (error.code !== "EEXIST") throw error;
            await this.#refuseAnother(path, inTree);
            if (!(await lstat(path)).isDirectory()) throw error;
          });
          folders.add(path);
          touched.add(path);
          if (!modes.has(FolderModes.key(root, segments))) count.remember(path, inTree);
          modes.set(root, segments, entry.mode & 0o777);
          continue;
        }
        if (segments.length === 0) throw new ArchiveFormatError("A tree root cannot be a file");
        if (entry.type === "SymbolicLink") {
          if (root !== linkedTree) throw new ArchiveFormatError(`${entry.path} is a link`);
          count.remember(path, inTree, entry.linkpath!);
          links.push({ path, inTree, target: entry.linkpath!, tree: directory });
          continue;
        }
        if (entry.size > inMemoryFileBytes) {
          await this.#write(path, inTree, entry, reader.body(entry.size).chunks);
        } else {
          const bytes = await reader.read(entry.size);
          await settle(writers - 1);
          const write = this.#write(path, inTree, entry, [bytes]).catch((error: unknown) => {
            failed ??= error;
          });
          writing.add(write);
          void write.finally(() => writing.delete(write));
        }
        await reader.skip(padding(entry.size).byteLength);
      }
      if (final === undefined) throw new ArchiveFormatError("The part ends without its end");
      if ((await reader.readOrEnd(1)) !== null)
        throw new ArchiveFormatError("The part continues past its end marker");
      await settle(0);
    } finally {
      await Promise.allSettled(writing);
    }
    // Links last: nothing in a part is written through one it brought.
    for (const { path, inTree, target, tree } of links) {
      await this.#refuseAnother(path, inTree);
      const arriving = join(this.#arriving, randomUUID());
      await this.#room.takeEntry(this.#arriving);
      await makeLink(target, arriving, tree, path);
      await rename(arriving, path);
    }
    for (const folder of touched) await syncDirectory(folder);
    return { final, modes };
  }

  #locate(path: string) {
    for (const [root, directory] of Object.entries(this.#options.directories))
      if (path === root || path.startsWith(`${root}/`))
        return {
          root: root as ArchiveTreeRoot,
          directory,
          segments: treeSegments(path, root as ArchiveTreeRoot),
        };
    throw new ArchiveFormatError(`${path} is in a tree this copy does not carry`);
  }

  /** What is no longer reached through folders already went with what held it. */
  async #remove(name: string): Promise<void> {
    const { directory, segments } = this.#locate(name);
    let folder = directory;
    for (const segment of segments.slice(0, -1)) {
      folder = join(folder, segment);
      if (!(await lstat(folder).catch(absent))?.isDirectory()) return;
    }
    const gone = segments.length === 0 ? directory : join(folder, segments.at(-1)!);
    await rm(gone, { recursive: true, force: true });
    await syncDirectory(dirname(gone));
  }

  /** Refuses to go on where what is at `path` has another name than the one it is to get. */
  async #refuseAnother(path: string, inTree: string): Promise<void> {
    const there = await storedName(path);
    const name = basename(path);
    if (there === null || there === name) return;
    // The old Mac format writes é its own way: there it is the same name if it makes that of it.
    const folder = join(this.#arriving, randomUUID());
    await mkdir(folder, { mode: 0o700 });
    await writeFile(join(folder, name), "", { flag: "wx", mode: 0o600 });
    const [made] = await readdir(folder);
    await rm(folder, { recursive: true });
    if (made !== there)
      throw new SameNameError(inTree, [...inTree.split("/").slice(0, -1), there].join("/"));
  }

  async #write(
    path: string,
    inTree: string,
    entry: TarEntry,
    body: AsyncIterable<Buffer> | Iterable<Buffer>,
  ): Promise<void> {
    const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | noFollowFlag();
    let arriving: string | undefined;
    await this.#room.takeEntry(this.#options.stateDirectory);
    const handle = await open(path, flags, 0o600).catch(async (error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
      await this.#refuseAnother(path, inTree);
      // A new version is written aside and takes the old one's place whole.
      arriving = join(this.#arriving, randomUUID());
      return open(arriving, flags, 0o600);
    });
    try {
      for await (const chunk of body) {
        await this.#room.take(chunk.byteLength, dirname(path));
        await writeAll(handle, chunk);
      }
      await setPrivateHandleMode(handle, entry.mode & 0o777);
      if (entry.mtime) await handle.utimes(entry.mtime, entry.mtime);
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (arriving) await rename(arriving, path);
  }
}

function absent(error: NodeJS.ErrnoException): null {
  if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
  throw error;
}

/** The name of what is at `path` as its folder has it; null where nothing is. */
async function storedName(path: string): Promise<string | null> {
  const there = await lstat(path, { bigint: true }).catch(absent);
  if (!there) return null;
  if (!there.isSymbolicLink()) return basename(await realpath(path));
  // Asked for a link's own name, the system answers with what it leads to.
  const folder = dirname(path);
  const names = await readdir(folder);
  if (names.includes(basename(path))) return basename(path);
  for (const name of names) {
    const one = await lstat(join(folder, name), { bigint: true }).catch(absent);
    if (one?.ino === there.ino) return name;
  }
  throw new Error("A link here went away while its name was read");
}

/** Whether every folder above an entry is a real one, not a link that leads elsewhere. */
async function isInFolders(
  directory: string,
  segments: readonly string[],
  known: Set<string>,
): Promise<boolean> {
  let folder = directory;
  for (const segment of ["", ...segments.slice(0, -1)]) {
    if (segment) folder = join(folder, segment);
    if (known.has(folder)) continue;
    if (!(await lstat(folder).catch(absent))?.isDirectory()) return false;
    known.add(folder);
  }
  return true;
}

async function control<Value>(
  reader: BlockReader,
  entry: TarEntry,
  check: (value: unknown) => value is Value,
): Promise<Value> {
  if (entry.type !== "File" || entry.size > maximumControlBytes)
    throw new ArchiveFormatError(`${entry.path} is not valid`);
  const bytes = await reader.read(entry.size);
  await reader.skip(padding(entry.size).byteLength);
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString("utf8"));
  } catch {
    value = undefined;
  }
  if (!check(value)) throw new ArchiveFormatError(`${entry.path} is not valid`);
  return value;
}

function isNames(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((name) => typeof name === "string");
}

function isEnd(value: unknown): value is { final: boolean } {
  return typeof (value as { final?: unknown } | null)?.final === "boolean";
}

/** How far a copy is, as its source knows it. */
export interface CopyProgress {
  readonly caughtUp: boolean;
  /** How often everything was looked over to the end, since this source was opened. */
  readonly looks: number;
  /** The seal the target has everything under. */
  readonly completed: string | null;
  readonly sentBytes: number;
  /** The bytes the target confirmed to hold; absent from a source of an earlier release. */
  readonly heldBytes?: number | undefined;
  /** The bytes of all the files the copy brings, once counted. */
  readonly totalBytes: number | null;
}

/**
 * A copy's source for whoever serves it: an answer has to begin before anything on the way gives up
 * on it, so what takes longer is "making" until it is there.
 */
export class ServedCopy {
  readonly #sender: TreeCopySender;
  readonly #withinMs: number;
  readonly #answers = new Map<string, Promise<NextPart>>();

  private constructor(sender: TreeCopySender, withinMs: number) {
    this.#sender = sender;
    this.#withinMs = withinMs;
  }

  static async open(
    options: TreeCopySenderOptions & { readonly answerWithinMs: number },
  ): Promise<ServedCopy> {
    const { answerWithinMs, ...sender } = options;
    return new ServedCopy(await TreeCopySender.open(sender), answerWithinMs);
  }

  get progress(): CopyProgress {
    const { caughtUp, completed, heldBytes, looks, sentBytes, totalBytes } = this.#sender;
    return { caughtUp, completed, heldBytes, looks, sentBytes, totalBytes };
  }

  async next(position: CopyPosition, state: CopyState): Promise<NextPart | "making"> {
    const asked = `${position.part} ${position.chain} ${state.seal} ${state.ahead === true}`;
    let answer = this.#answers.get(asked);
    if (!answer) {
      answer = this.#sender.next(position, state);
      this.#answers.set(asked, answer);
      const forget = () => this.#answers.delete(asked);
      answer.then(forget, forget);
    }
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<"making">((resolve) => {
      timer = setTimeout(() => resolve("making"), this.#withinMs);
    });
    return Promise.race([answer, late]).finally(() => clearTimeout(timer));
  }

  /** Ends what is being read; the copy stays on disk for the next start. */
  close(): Promise<void> {
    return this.#sender.close();
  }
}
