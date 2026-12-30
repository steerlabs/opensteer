import { constants as fsConstants, existsSync, type BigIntStats } from "node:fs";
import { lstat, mkdir, open, readdir, readlink, rm, type FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { constants, createGunzip, createGzip } from "node:zlib";
import { Header, Pax } from "tar";
import {
  noFollowFlag,
  setPrivateDirectoryMode,
  setPrivateHandleMode,
  syncDirectory,
} from "@opensteer/shared/privateFiles";
import {
  ArchiveManifestSchema,
  archiveCredentialKeyEntry,
  archiveDatabaseEntry,
  archiveManifestEntry,
  archiveTreeRoots,
  credentialKeyBytes,
  type ArchiveManifest,
  type ArchiveTreeRoot,
  type CopiedTreeRoot,
} from "./manifest.js";
import { makeLink } from "./links.js";
import { RoomLeft, type RoomLeftOptions } from "./room.js";
import { openArchive, type SealedArchiveHeader } from "./sealing.js";

const block = 512;
export const zeroBlock = Buffer.alloc(block);
/** A file at most this large is read into memory whole; a larger one is copied aside first. */
const inMemoryFileBytes = 4 * 1024 * 1024;
const maximumManifestBytes = 64 * 1024;
const maximumPaxBytes = 64 * 1024;
const maximumPathLength = 4_096;
/** As many entries as any one tree or part may have. Each takes room besides (`RoomLeft`). */
const maximumEntries = 5_000_000;
/** Of an archive that brings its trees itself: each file's name is read again if it is interrupted. */
const maximumArchiveEntries = 1_500_000;
/** So much of names is kept in memory at once: half of what a Cloud Computer's Host may use at least. */
const maximumRememberedBytes = 256 * 1024 * 1024;
/** What a name takes beside its letters, with its place in a set or a list. */
const nameBytes = 128;

/** Counts what an archive brings, as it comes, and the names of it that are kept until all is read. */
export class EntryCount {
  #entries = 0;
  #remembered = 0;
  #files = 0;
  readonly #most: number;
  readonly #bytes: number;

  constructor(most = maximumEntries, bytes = maximumRememberedBytes) {
    this.#most = most;
    this.#bytes = bytes;
  }

  /** One more entry. */
  entry(): void {
    this.#entries += 1;
    if (this.#entries > this.#most) throw tooMany();
  }

  /** These names are kept. */
  remember(...names: readonly string[]): void {
    for (const name of names) this.#remembered += bytesOf(name);
    if (this.#remembered > this.#bytes) throw tooMany();
  }

  /** A file of this name is put in its place later, and written down for it (`placed.json`). */
  file(name: string): void {
    this.#files += bytesOf(name);
    if (this.#files > 2 * this.#bytes) throw tooMany();
  }
}

/** One letter beyond ASCII can make every one of a name take two bytes. */
const bytesOf = (name: string) => nameBytes + name.length * (/\P{ASCII}/u.test(name) ? 2 : 1);

const tooMany = () => new ArchiveFormatError("The archive has too many files and folders");

/**
 * The folders' own modes, set once all is in place. There may be many: each is kept as its path and
 * no more, and taken apart when somebody asks for it.
 */
export class FolderModes {
  readonly #folders = new Map<
    string,
    { readonly root: ArchiveTreeRoot; readonly mode: number; readonly depth: number }
  >();

  /** The name it is kept under. */
  static key(root: string, segments: readonly string[]): string {
    return `${root}/${segments.join("/")}`;
  }

  has(key: string): boolean {
    return this.#folders.has(key);
  }

  set(root: ArchiveTreeRoot, segments: readonly string[], mode: number): void {
    this.#folders.set(FolderModes.key(root, segments), { root, mode, depth: segments.length });
  }

  /** Deepest first, so a read-only folder comes after all in it. */
  list(): ArchiveDirectoryMode[] {
    return [...this.#folders]
      .sort(([, a], [, b]) => b.depth - a.depth)
      .map(([key, { root, mode }]) => ({
        root,
        mode,
        get segments() {
          const relative = key.slice(root.length + 1);
          return relative === "" ? [] : relative.split("/");
        },
      }));
  }
}

/** What is known of a tree or an archive while it is unpacked. */
interface Unpacking {
  /** Every folder this unpack made. */
  readonly created: Set<string>;
  readonly modes: FolderModes;
  readonly links: ArchivedLinks;
  readonly count: EntryCount;
  readonly room: RoomLeft;
}

/** The one tree that carries links: what a person's folder holds, no folder of the Home's own. */
export const linkedTree: ArchiveTreeRoot = "agent-home";

/** The archive is not one this build reads, or was altered: nothing in it is trusted. */
export class ArchiveFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ArchiveFormatError";
  }
}

export interface ArchiveTreeSource {
  readonly root: CopiedTreeRoot;
  /** The directory on this computer. It must exist: a missing one fails the export. */
  readonly directory: string;
  /**
   * Leaves out what a package manager installed here and a lockfile says how to install again
   * (`installedAgain`): made for this computer, it is of no use on another kind of one.
   */
  readonly withoutInstalled?: true;
}

/**
 * A tree another computer read, as the stream `packTree` writes: for a tree that is not on this
 * computer, such as an Agent home on its own machine. Its entries are checked as they pass through.
 */
export interface ArchiveTreeStream {
  readonly root: ArchiveTreeRoot;
  readonly tree: AsyncIterable<Uint8Array>;
}

export interface ArchiveWriteInput {
  readonly manifest: ArchiveManifest;
  /** A finished `pg_dump --format=custom` file; not read where the manifest says copies brought it. */
  readonly databaseDumpPath: string;
  readonly trees: readonly (ArchiveTreeSource | ArchiveTreeStream)[];
  readonly credentialKey: Buffer;
  /** An empty directory the writer may copy large files into, so each is read at one moment. */
  readonly spoolDirectory: string;
}

export interface ArchiveWriteReport {
  /** Sockets and devices, and links outside Agent home: an archive carries none of them. */
  skipped: string[];
  /** What `withoutInstalled` left out, by its topmost folder. */
  left: string[];
  files: number;
  bytes: number;
}

/**
 * Writes the plaintext container, gzip-compressed, to `output`: `manifest.json`, `database.dump`,
 * the trees under their logical names, then `keys/credential-key`. Paths are logical, modes are
 * kept, owners are not. A link in Agent home travels as the link it is: where it points is neither
 * read nor changed. A file with further names, in a tree or outside, is a file of its own under each
 * name it has here. Each file is read at one moment, so a file that changes during a live
 * export is the whole of one version of it, never a mix. Every stage is one pipeline: a failure
 * reading any entry fails the returned promise and ends `output` with it.
 */
export async function packArchive(
  input: ArchiveWriteInput,
  output: NodeJS.WritableStream,
): Promise<ArchiveWriteReport> {
  const manifest = ArchiveManifestSchema.parse(input.manifest);
  if (input.credentialKey.byteLength !== credentialKeyBytes)
    throw new ArchiveFormatError("The credential key must be 32 bytes");
  if (
    input.trees.length !== manifest.trees.length ||
    input.trees.some((tree, index) => tree.root !== manifest.trees[index])
  )
    throw new ArchiveFormatError("The archive's trees are not the ones its manifest lists");
  const report: ArchiveWriteReport = { skipped: [], left: [], files: 0, bytes: 0 };
  const entries = async function* (): AsyncGenerator<Buffer> {
    const manifestBytes = Buffer.from(`${JSON.stringify(manifest)}\n`);
    yield* bufferEntry(archiveManifestEntry, manifestBytes, 0o600);
    if (manifest.database.looks === undefined) {
      const dump = await open(input.databaseDumpPath, fsConstants.O_RDONLY | noFollowFlag());
      try {
        yield* handleEntry(archiveDatabaseEntry, dump, (await dump.stat()).size, 0o600);
      } finally {
        await dump.close();
      }
    }
    for (const tree of input.trees)
      yield* "tree" in tree
        ? relayTree(tree.root, tree.tree, report)
        : treeEntries(tree, input.spoolDirectory, report);
    yield* bufferEntry(archiveCredentialKeyEntry, input.credentialKey, 0o600);
    yield zeroBlock;
    yield zeroBlock;
  };
  // The dump is packed already. Once more takes longer than saving it, while everybody waits for a
  // move, and saves nothing. Unpacked in the same format, so every release reads it.
  const level =
    input.trees.length > 0 ? constants.Z_DEFAULT_COMPRESSION : constants.Z_NO_COMPRESSION;
  await pipeline(entries, createGzip({ level }), output);
  return report;
}

/**
 * One tree alone, uncompressed, in the archive's format: its entries under `root/`, then the end
 * marker. Read as `packArchive` reads a tree, so each file is one version of it.
 */
export async function* packTree(
  root: ArchiveTreeRoot,
  directory: string,
  spoolDirectory: string,
  report: ArchiveWriteReport = { skipped: [], left: [], files: 0, bytes: 0 },
): AsyncGenerator<Buffer> {
  yield* treeEntries({ root, directory }, spoolDirectory, report);
  yield zeroBlock;
  yield zeroBlock;
}

export async function* buffers(source: AsyncIterable<Uint8Array>): AsyncGenerator<Buffer> {
  for await (const chunk of source)
    yield Buffer.isBuffer(chunk)
      ? chunk
      : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.length);
}

/** An entry's place inside `root`, or a refusal: nothing outside it, nothing but plain names. */
export function treeSegments(path: string, root: CopiedTreeRoot): readonly string[] {
  if (path !== root && !path.startsWith(`${root}/`))
    throw new ArchiveFormatError(`${path} is outside the ${root} tree`);
  const relative = path.slice(root.length + 1);
  const segments = relative === "" ? [] : relative.split("/");
  for (const segment of segments)
    if (segment === "" || segment === "." || segment === ".." || segment.includes("\\"))
      throw new ArchiveFormatError(`${path} is not a plain relative path`);
  return segments;
}

/** Re-emits a `packTree` stream's entries into an archive, checking each as it passes. */
async function* relayTree(
  root: ArchiveTreeRoot,
  source: AsyncIterable<Uint8Array>,
  report: ArchiveWriteReport,
): AsyncGenerator<Buffer> {
  const reader = new BlockReader(buffers(source));
  let started = false;
  for (;;) {
    const next = await readEntry(reader);
    if (next === null) break;
    const segments = treeSegments(next.path, root);
    if (!started) {
      if (segments.length !== 0 || next.type !== "Directory")
        throw new ArchiveFormatError(`The ${root} tree does not start with its root`);
      started = true;
    } else if (segments.length === 0) throw new ArchiveFormatError(`${next.path} repeats its root`);
    const mtime = next.mtime ? { mtime: next.mtime } : {};
    if (next.type === "Directory") {
      yield header({
        path: `${next.path}/`,
        type: "Directory",
        mode: next.mode,
        size: 0,
        ...mtime,
      });
      continue;
    }
    if (next.type === "SymbolicLink") {
      if (root !== linkedTree) throw new ArchiveFormatError(`${next.path} is a link`);
      yield header({ ...next, type: "SymbolicLink" });
      continue;
    }
    yield header({ path: next.path, type: "File", mode: next.mode, size: next.size, ...mtime });
    const body = reader.body(next.size);
    yield* body.chunks;
    if (!body.finished()) throw new ArchiveFormatError(`${next.path} ended early`);
    await reader.skip(padding(next.size).byteLength);
    yield padding(next.size);
    report.files += 1;
    report.bytes += next.size;
  }
  if (!started) throw new ArchiveFormatError(`The ${root} tree is empty`);
  if ((await reader.readOrEnd(1)) !== null)
    throw new ArchiveFormatError(`The ${root} tree continues past its end marker`);
}

export interface UnpackedTree {
  readonly files: number;
  readonly bytes: number;
  /** Archived directory modes, deepest-first, applied only when asked. */
  readonly directoryModes: readonly ArchiveDirectoryMode[];
  readonly applyDirectoryModes: () => Promise<void>;
}

/**
 * Reads one `packTree` stream strictly into `stagingDirectory`, which must not exist yet and whose
 * parent must: exactly the checks `unpackArchive` makes of a tree. Directory modes are kept
 * owner-writable until `applyDirectoryModes`, so the caller can still move entries out.
 */
export async function unpackTree(
  source: AsyncIterable<Uint8Array>,
  root: ArchiveTreeRoot,
  stagingDirectory: string,
): Promise<UnpackedTree> {
  const reader = new BlockReader(buffers(source));
  const count = new EntryCount();
  const unpacking: Unpacking = {
    created: new Set(),
    modes: new FolderModes(),
    links: new ArchivedLinks(count),
    count,
    room: new RoomLeft(),
  };
  const { created, links, modes, room } = unpacking;
  let files = 0;
  let bytes = 0;
  let started = false;
  for (;;) {
    const next = await readEntry(reader);
    if (next === null) break;
    count.entry();
    const placed = { name: root, root: stagingDirectory, segments: treeSegments(next.path, root) };
    if (!started) {
      if (placed.segments.length !== 0 || next.type !== "Directory")
        throw new ArchiveFormatError(`The ${root} tree does not start with its root`);
      started = true;
    } else if (placed.segments.length === 0)
      throw new ArchiveFormatError(`${next.path} repeats its root`);
    if (next.type === "Directory") {
      await createDirectory(placed, next.mode, unpacking);
      continue;
    }
    await ensureParents(placed.root, placed.segments, unpacking);
    if (next.type === "SymbolicLink") {
      links.add(next, placed);
      continue;
    }
    await writeExclusive(
      join(placed.root, ...placed.segments),
      next.mode,
      reader.body(next.size).chunks,
      room,
    );
    await reader.skip(padding(next.size).byteLength);
    files += 1;
    bytes += next.size;
  }
  if (!started) throw new ArchiveFormatError(`The ${root} tree is empty`);
  if ((await reader.readOrEnd(1)) !== null)
    throw new ArchiveFormatError(`The ${root} tree continues past its end marker`);
  await links.place(room);
  for (const directory of created) await syncDirectory(directory);
  await syncDirectory(dirname(stagingDirectory));
  const directoryModes = modes.list();
  return {
    files,
    bytes,
    directoryModes,
    applyDirectoryModes: async () => {
      for (const { mode, segments } of directoryModes)
        await setPrivateDirectoryMode(join(stagingDirectory, ...segments), mode);
    },
  };
}

export function header(input: {
  readonly path: string;
  readonly type: "File" | "Directory" | "SymbolicLink";
  readonly mode: number;
  readonly size: number;
  readonly mtime?: Date;
  readonly linkpath?: string;
}): Buffer {
  const data = {
    path: input.path,
    type: input.type,
    mode: input.mode & 0o7777,
    size: input.size,
    uid: 0,
    gid: 0,
    uname: "",
    gname: "",
    mtime: input.mtime ?? new Date(0),
    ...(input.linkpath === undefined ? {} : { linkpath: input.linkpath }),
  };
  const encoded = Buffer.alloc(block);
  const ustar = new Header(data);
  ustar.encode(encoded, 0);
  if (!ustar.needPax) return encoded;
  // Long paths and large sizes go in a PAX header, read by every tar since 2001.
  return Buffer.concat([new Pax(data).encode(), encoded]);
}

export function padding(size: number): Buffer {
  const remainder = size % block;
  return remainder === 0 ? Buffer.alloc(0) : Buffer.alloc(block - remainder);
}

export function* bufferEntry(path: string, bytes: Buffer, mode: number): Generator<Buffer> {
  yield header({ path, type: "File", mode, size: bytes.byteLength });
  yield bytes;
  yield padding(bytes.byteLength);
}

/** Exactly `size` bytes from `handle`, refusing a file that shrank under it. */
async function* handleEntry(
  path: string,
  handle: FileHandle,
  size: number,
  mode: number,
  mtime?: Date,
): AsyncGenerator<Buffer> {
  yield header({ path, type: "File", mode, size, ...(mtime ? { mtime } : {}) });
  let remaining = size;
  const buffer = Buffer.alloc(Math.min(1024 * 1024, Math.max(size, 1)));
  while (remaining > 0) {
    const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, remaining), null);
    if (bytesRead === 0) throw new Error(`${path} became shorter while it was being archived`);
    remaining -= bytesRead;
    yield Buffer.from(buffer.subarray(0, bytesRead));
  }
  yield padding(size);
}

/**
 * Linux resolves `/proc/self/fd/<fd>/<name>` from the open directory itself, as `openat` does, so
 * nothing on the way to an entry can be swapped. Elsewhere an entry is reached by its pathname and
 * every directory on that path is proved afterwards to still be the one this walk opened; a
 * directory swapped out and back in between two checks is the one race that proof cannot see.
 */
const procDirectories = process.platform === "linux" && existsSync("/proc/self/fd");

interface OpenDirectory {
  readonly path: string;
  readonly handle: FileHandle;
  readonly dev: bigint;
  readonly ino: bigint;
  readonly mode: number;
  readonly mtime: Date;
  readonly parent: OpenDirectory | undefined;
}

function entryPath(directory: OpenDirectory, name: string): string {
  return procDirectories
    ? `/proc/self/fd/${directory.handle.fd}/${name}`
    : join(directory.path, name);
}

async function stillInPlace(directory: OpenDirectory): Promise<boolean> {
  if (procDirectories) return true;
  for (let current: OpenDirectory | undefined = directory; current; current = current.parent) {
    const stat = await lstat(current.path, { bigint: true }).catch(() => null);
    if (!stat || stat.dev !== current.dev || stat.ino !== current.ino) return false;
  }
  return true;
}

function errnoCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | null | undefined)?.code;
}

function missing(error: unknown): boolean {
  const code = errnoCode(error);
  return code === "ENOENT" || code === "ELOOP" || code === "ENOTDIR";
}

function entryError(entry: string, error: unknown): Error {
  const detail = error instanceof Error ? error.message : String(error);
  return new Error(`Could not archive ${entry}: ${detail}`, { cause: error });
}

/** A directory opened without following a symlink; null when it is gone or is not one. */
async function openDirectory(
  path: string,
  displayPath: string,
  parent: OpenDirectory | undefined,
): Promise<OpenDirectory | null> {
  let handle: FileHandle;
  try {
    handle = await open(
      path,
      fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | noFollowFlag() | fsConstants.O_NONBLOCK,
    );
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
  const stat = await handle.stat({ bigint: true });
  return {
    path: displayPath,
    handle,
    dev: stat.dev,
    ino: stat.ino,
    mode: Number(stat.mode),
    mtime: stat.mtime,
    parent,
  };
}

/** One look over a tree already copied once (`copying.ts`): which of its entries still have to go. */
export interface TreeLook {
  /** What a folder holds now, before any of it is looked at; and what goes before all of that. */
  listed(folder: string, names: readonly string[]): Iterable<Buffer>;
  /** Whether the target already has this entry as it is; `print` says what it is and its version. */
  has(entry: string, print: string): boolean;
  /** What goes before an entry that takes the place of another kind of thing. */
  before(entry: string, print: string): Buffer | undefined;
  /** The whole entry has been read out. */
  given(entry: string, print: string): void;
  /** The entry changed while it was read, before any of it was given: another look gets it. */
  missed(entry: string, error: ChangedWhileReadError): void;
}

/** Something was changed or moved while it was being read. */
export class ChangedWhileReadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ChangedWhileReadError";
  }
}

/** Until a file is this old, a later change might leave its times the same (a kernel's clock tick). */
const settledMs = 50;

function filePrint(stat: BigIntStats): string {
  return `f${Number(stat.mode) & 0o777}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.ino}`;
}

interface TreeWalkContext {
  readonly root: CopiedTreeRoot;
  readonly spool: string;
  readonly report: ArchiveWriteReport;
  readonly look: TreeLook | undefined;
  readonly withoutInstalled: boolean;
}

export async function* treeEntries(
  { root, directory, withoutInstalled }: ArchiveTreeSource,
  spool: string,
  report: ArchiveWriteReport,
  look?: TreeLook,
): AsyncGenerator<Buffer> {
  const top = await openDirectory(directory, directory, undefined);
  // An archive missing a whole tree would restore without it: refuse to make one.
  if (!top)
    throw new ArchiveFormatError(
      `The ${root} folder ${directory} does not exist, so this Home cannot be exported`,
    );
  const context: TreeWalkContext = {
    root,
    spool,
    report,
    look,
    withoutInstalled: withoutInstalled === true,
  };
  try {
    yield* directoryEntry(root, top, context, top.mtime);
    yield* walk(root, top, context, false);
    // Gone in between, its disk pulled out say: what was not found was not deleted.
    if (!(await stillInPlace(top))) throw moved(root);
  } finally {
    await top.handle.close();
  }
}

/** A directory that moved while it was archived could now lead anywhere: the export stops. */
function moved(logical: string): Error {
  return new ChangedWhileReadError(`${logical} moved while it was being archived; export again`);
}

function* directoryEntry(
  entry: string,
  directory: OpenDirectory,
  { look }: TreeWalkContext,
  mtime?: Date,
): Generator<Buffer> {
  const print = `d${directory.mode & 0o777}`;
  if (look?.has(entry, print)) return;
  const before = look?.before(entry, print);
  if (before) yield before;
  yield header({
    path: `${entry}/`,
    type: "Directory",
    mode: directory.mode,
    size: 0,
    ...(mtime ? { mtime } : {}),
  });
  look?.given(entry, print);
}

/** The files that say exactly which packages are installed beside them. */
const lockfiles = new Set([
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "bun.lock",
  "bun.lockb",
]);
/** What npm, pnpm and Yarn leave in the `node_modules` they installed into, not in a workspace's. */
const installRecords = new Set([
  ".package-lock.json",
  ".modules.yaml",
  ".yarn-integrity",
  ".yarn-state.yml",
]);

/**
 * Whether this `node_modules` can be installed again as it is: a lockfile is beside it, or it
 * belongs to an install further up that has one. Any other holds what nothing else says.
 */
async function installedAgain(
  directory: OpenDirectory,
  beside: boolean,
  above: boolean,
): Promise<boolean> {
  if (beside) return true;
  if (!above) return false;
  const names = await readdir(
    procDirectories ? `/proc/self/fd/${directory.handle.fd}` : directory.path,
  );
  return !names.some((name) => installRecords.has(name));
}

async function* walk(
  logical: string,
  directory: OpenDirectory,
  context: TreeWalkContext,
  /** A folder above this one, inside the tree, holds a lockfile. */
  lockedAbove: boolean,
): AsyncGenerator<Buffer> {
  let names: string[];
  try {
    names = await readdir(
      procDirectories ? `/proc/self/fd/${directory.handle.fd}` : directory.path,
    );
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return;
    throw entryError(logical, error);
  }
  if (!(await stillInPlace(directory))) throw moved(logical);
  if (context.look) yield* context.look.listed(logical, names);
  const locked = names.some((name) => lockfiles.has(name));
  for (const name of names.sort()) {
    const path = entryPath(directory, name);
    const entry = `${logical}/${name}`;
    const stat = await lstat(path, { bigint: true }).catch((error: unknown) => {
      if (errnoCode(error) === "ENOENT") return null;
      if (missing(error)) return "missing" as const;
      throw entryError(entry, error);
    });
    // Removed while a live Home was being archived: it is simply not in this archive.
    if (stat === null) continue;
    if (stat === "missing") {
      if (!(await stillInPlace(directory))) throw moved(entry);
      continue;
    }
    if (stat.isDirectory()) {
      let child: OpenDirectory | null = null;
      let replacedWith: string | undefined;
      try {
        child = await openDirectory(path, join(directory.path, name), directory);
      } catch (error) {
        throw entryError(entry, error);
      }
      if (!child) {
        const after = await lstat(path).catch((error: unknown) => {
          replacedWith = errnoCode(error);
          return null;
        });
        if (!after && (replacedWith === "ENOENT" || replacedWith === undefined)) continue;
        if (after?.isSymbolicLink()) {
          yield* linkEntry(entry, path, directory, context);
          continue;
        }
        throw new ChangedWhileReadError(
          `${entry} changed while it was being archived; export again`,
        );
      }
      try {
        if (!(await stillInPlace(child))) throw moved(entry);
        if (
          context.withoutInstalled &&
          name === "node_modules" &&
          (await installedAgain(child, locked, lockedAbove))
        ) {
          context.report.left.push(entry);
          continue;
        }
        yield* directoryEntry(entry, child, context);
        yield* walk(entry, child, context, locked || lockedAbove);
      } catch (error) {
        missedOrThrow(entry, error, context);
      } finally {
        await child.handle.close();
      }
      continue;
    }
    if (stat.isSymbolicLink()) {
      yield* linkEntry(entry, path, directory, context);
      continue;
    }
    // Sockets, fifos and devices are never archived.
    if (!stat.isFile()) {
      context.report.skipped.push(entry);
      continue;
    }
    if (context.look?.has(entry, filePrint(stat))) continue;
    try {
      yield* fileEntry(entry, path, directory, context);
    } catch (error) {
      missedOrThrow(entry, error, context);
    }
  }
}

/** Only a look goes on past what changed under it: an archive is read once, and stops. */
function missedOrThrow(entry: string, error: unknown, { look }: TreeWalkContext): void {
  if (!look || !(error instanceof ChangedWhileReadError)) throw error;
  look.missed(entry, error);
}

/** Where a link points, as it stands: never opened, followed or judged. */
async function* linkEntry(
  entry: string,
  path: string,
  directory: OpenDirectory,
  context: TreeWalkContext,
): AsyncGenerator<Buffer> {
  if (context.root !== linkedTree) {
    context.report.skipped.push(entry);
    return;
  }
  let linkpath: string;
  try {
    linkpath = await readlink(path);
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return;
    throw entryError(entry, error);
  }
  if (!(await stillInPlace(directory))) throw moved(entry);
  const print = `l${linkpath}`;
  if (context.look?.has(entry, print)) return;
  const before = context.look?.before(entry, print);
  if (before) yield before;
  yield header({ path: entry, type: "SymbolicLink", mode: 0o777, size: 0, linkpath });
  context.look?.given(entry, print);
}

async function* fileEntry(
  entry: string,
  path: string,
  directory: OpenDirectory,
  context: TreeWalkContext,
): AsyncGenerator<Buffer> {
  let handle: FileHandle;
  try {
    handle = await open(path, fsConstants.O_RDONLY | noFollowFlag() | fsConstants.O_NONBLOCK);
  } catch (error) {
    const code = errnoCode(error);
    if (code === "ENOENT") return;
    if (code === "ELOOP") {
      yield* linkEntry(entry, path, directory, context);
      return;
    }
    if (code === "ENOTDIR" && !(await stillInPlace(directory))) throw moved(entry);
    throw entryError(entry, error);
  }
  let spooled: string | undefined;
  try {
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile()) {
      if (stat.isDirectory())
        throw new ChangedWhileReadError(
          `${entry} changed while it was being archived; export again`,
        );
      context.report.skipped.push(entry);
      return;
    }
    if (!(await stillInPlace(directory))) throw moved(entry);
    if (Number(stat.size) <= inMemoryFileBytes) {
      const { bytes, version } = await steadily(entry, handle, context.look !== undefined, (size) =>
        readWhole(entry, handle, size),
      );
      context.report.files += 1;
      context.report.bytes += bytes.byteLength;
      const before = context.look?.before(entry, filePrint(version));
      if (before) yield before;
      yield header({
        path: entry,
        type: "File",
        mode: Number(version.mode),
        size: bytes.byteLength,
        mtime: version.mtime,
      });
      yield bytes;
      yield padding(bytes.byteLength);
      context.look?.given(entry, filePrint(version));
      return;
    }
    // A large file is copied aside from the handle already checked, so what the archive holds
    // is one version of it, read at one moment.
    spooled = join(context.spool, `${context.report.files}-${Date.now()}`);
    const target = spooled;
    const { version } = await steadily(entry, handle, context.look !== undefined, async (size) => {
      await rm(target, { force: true });
      await copyHandle(entry, handle, size, target);
      return null;
    });
    const copy = await open(spooled, fsConstants.O_RDONLY | noFollowFlag());
    try {
      const size = (await copy.stat()).size;
      if (size !== Number(version.size))
        throw new Error(`${entry} changed size while it was being archived; export again`);
      context.report.files += 1;
      context.report.bytes += size;
      const before = context.look?.before(entry, filePrint(version));
      if (before) yield before;
      yield* handleEntry(entry, copy, size, Number(version.mode), version.mtime);
      context.look?.given(entry, filePrint(version));
    } finally {
      await copy.close();
    }
  } finally {
    await handle.close().catch(() => undefined);
    if (spooled) await rm(spooled, { force: true });
  }
}

/**
 * Reads `read` until the file is the same before and after it, a few times at most. A file whose
 * size changes mid-read fails immediately rather than emitting partial or mismatched bytes.
 */
async function steadily<Value>(
  entry: string,
  handle: FileHandle,
  /** Only a version that no later change can leave looking the same (`settledMs`). */
  settled: boolean,
  read: (size: number) => Promise<Value>,
): Promise<{ readonly bytes: Value; readonly version: BigIntStats }> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    let before = await handle.stat({ bigint: true });
    if (settled && Math.abs(Date.now() - Number(before.ctimeMs)) < settledMs) {
      await new Promise((resolve) => setTimeout(resolve, settledMs));
      const later = await handle.stat({ bigint: true });
      if (later.ctimeNs !== before.ctimeNs) continue;
      before = later;
    }
    const bytes = await read(Number(before.size));
    const after = await handle.stat({ bigint: true });
    if (after.size !== before.size)
      throw new ChangedWhileReadError(
        `${entry} changed size while it was being archived; export again`,
      );
    if (after.mtimeNs === before.mtimeNs && after.ctimeNs === before.ctimeNs)
      return { bytes, version: after };
  }
  throw new ChangedWhileReadError(
    `${entry} kept changing while it was being archived; export again`,
  );
}

/** Exactly `size` bytes from the start of `handle`, refusing a file that shrank or grew under it. */
async function readWhole(entry: string, handle: FileHandle, size: number): Promise<Buffer> {
  const bytes = Buffer.alloc(size);
  let offset = 0;
  while (offset < size) {
    const { bytesRead } = await handle.read(bytes, offset, size - offset, offset);
    if (bytesRead === 0)
      throw new ChangedWhileReadError(
        `${entry} changed size while it was being archived; export again`,
      );
    offset += bytesRead;
  }
  const probe = Buffer.allocUnsafe(1);
  const extra = await handle.read(probe, 0, 1, size);
  if (extra.bytesRead > 0)
    throw new ChangedWhileReadError(
      `${entry} changed size while it was being archived; export again`,
    );
  return bytes;
}

async function copyHandle(
  entry: string,
  handle: FileHandle,
  size: number,
  target: string,
): Promise<void> {
  const output = await open(
    target,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | noFollowFlag(),
    0o600,
  );
  try {
    const buffer = Buffer.alloc(Math.min(1024 * 1024, Math.max(size, 1)));
    let position = 0;
    while (position < size) {
      const { bytesRead } = await handle.read(
        buffer,
        0,
        Math.min(buffer.length, size - position),
        position,
      );
      if (bytesRead === 0)
        throw new ChangedWhileReadError(
          `${entry} changed size while it was being archived; export again`,
        );
      await writeAll(output, buffer.subarray(0, bytesRead));
      position += bytesRead;
    }
    const probe = Buffer.allocUnsafe(1);
    const extra = await handle.read(probe, 0, 1, size);
    if (extra.bytesRead > 0)
      throw new ChangedWhileReadError(
        `${entry} changed size while it was being archived; export again`,
      );
  } finally {
    await output.close();
  }
}

/** Writes all of `bytes`: one `write` may take fewer. */
export async function writeAll(handle: FileHandle, bytes: Buffer): Promise<void> {
  let offset = 0;
  while (offset < bytes.byteLength) {
    const { bytesWritten } = await handle.write(bytes, offset, bytes.byteLength - offset);
    offset += bytesWritten;
  }
}

/** Where an archive's contents are staged on this computer until the whole archive is proved. */
export interface ArchiveStaging {
  /** Created exclusively; receives `database.dump`. */
  readonly databaseDumpPath: string;
  /** Each tree's staging directory: absent, in a directory that exists. */
  readonly trees: Readonly<Record<ArchiveTreeRoot, string>>;
}

/**
 * An archive to read. A sealed one is the product's only kind: its data key is the trust (see
 * `unpackArchive`). A plain one proves nothing about where it came from; only an operator who
 * vouches for the file says so, by naming it unauthenticated.
 */
export type ArchiveInput =
  | { readonly sealed: Readable; readonly dataKey: Buffer }
  | { readonly unauthenticatedPlain: Readable };

export interface ArchiveDirectoryMode {
  readonly root: ArchiveTreeRoot;
  /** Relative path segments inside `root`; empty for the tree root itself. */
  readonly segments: readonly string[];
  readonly mode: number;
}

export interface UnpackArchiveOptions {
  /**
   * Whether `unpackArchive` applies archived directory modes to staging after unpacking (default
   * `true`). Pass `false` when placing entries out of staging into their final folders, so
   * read-only roots and nested directories remain writable until placement finishes.
   */
  readonly applyDirectoryModes?: boolean;
  /** For tests: what the disk of a folder has left, and how often it is asked. */
  readonly room?: RoomLeftOptions;
  /** For tests: so many bytes of names may be remembered. */
  readonly rememberedBytes?: number;
}

export interface UnpackedArchive {
  readonly manifest: ArchiveManifest;
  readonly credentialKey: Buffer;
  /** Archived directory modes across all trees, deepest-first so a read-only parent comes last. */
  readonly directoryModes: readonly ArchiveDirectoryMode[];
}

/**
 * Reads an archive strictly into staging. Anything but a directory, a regular file or a link in
 * Agent home, an absolute path, `..`, a path outside the manifest's trees, or an entry out of order
 * is refused. Files are created exclusively with their archived modes; owners are not restored.
 * Links are made last (`ArchivedLinks`), so nothing is ever written through one.
 *
 * Where the trust comes from: a sealed archive opens only with the data key the Opensteer account
 * service made for it (wrapped by its KMS key, and handed only to the computer adopting it), so
 * what it holds was written by a Home that had that key. Each chunk is authenticated in order
 * before any of its bytes are read here, but a chunk only proves itself, not that the archive goes
 * on: until the final chunk authenticates, the source ends and gzip ends cleanly, everything is
 * still staging. This returns only then, and the caller uses nothing staged before it returns.
 */
export async function unpackArchive(
  input: ArchiveInput,
  onManifest: (manifest: ArchiveManifest) => Promise<ArchiveStaging>,
  options?: UnpackArchiveOptions,
): Promise<UnpackedArchive> {
  let sealedHeader: SealedArchiveHeader | undefined;
  const gunzip = createGunzip();
  const stop = new AbortController();
  // One pipeline: a failure anywhere upstream fails the read, and the read finishes only once the
  // source has ended, the seal has proved its end, and gzip has checked its own end.
  const flowing =
    "sealed" in input
      ? pipeline(
          input.sealed,
          openArchive(input.dataKey, {
            onHeader: (header) => {
              sealedHeader = header;
            },
          }),
          gunzip,
          { signal: stop.signal },
        )
      : pipeline(input.unauthenticatedPlain, gunzip, { signal: stop.signal });
  flowing.catch(() => undefined);
  try {
    const { manifest, credentialKey, directoryModes, applyDirectoryModes } = await unpackEntries(
      new BlockReader(gunzip),
      async (manifest) => {
        if (
          "sealed" in input &&
          (sealedHeader?.archiveId !== manifest.archiveId ||
            sealedHeader.deploymentId !== manifest.deploymentId)
        )
          throw new ArchiveFormatError("The sealed archive's header does not match its manifest");
        return onManifest(manifest);
      },
      new RoomLeft(options?.room),
      new EntryCount(maximumArchiveEntries, options?.rememberedBytes),
    );
    await flowing;
    if (options?.applyDirectoryModes ?? true) await applyDirectoryModes();
    return { manifest, credentialKey, directoryModes };
  } catch (error) {
    stop.abort();
    throw error;
  }
}

async function unpackEntries(
  reader: BlockReader,
  onManifest: (manifest: ArchiveManifest) => Promise<ArchiveStaging>,
  room: RoomLeft,
  count: EntryCount,
): Promise<UnpackedArchive & { readonly applyDirectoryModes: () => Promise<void> }> {
  let stage: "manifest" | "database" | "trees" | "end" = "manifest";
  let manifest: ArchiveManifest | undefined;
  let staging: ArchiveStaging | undefined;
  let credentialKey: Buffer | undefined;
  const seenTrees = new Set<ArchiveTreeRoot>();
  const unpacking: Unpacking = {
    created: new Set(),
    modes: new FolderModes(),
    links: new ArchivedLinks(count),
    count,
    room,
  };
  const { created, links, modes } = unpacking;
  for (;;) {
    const next = await readEntry(reader);
    if (next === null) break;
    const { path, type, mode, size } = next;
    if (stage === "manifest") {
      if (path !== archiveManifestEntry || type !== "File" || size > maximumManifestBytes)
        throw new ArchiveFormatError("The archive does not start with its manifest");
      const bytes = await reader.read(size);
      await reader.skip(padding(size).byteLength);
      let parsed: unknown;
      try {
        parsed = JSON.parse(bytes.toString("utf8"));
      } catch {
        throw new ArchiveFormatError("The archive manifest is not JSON");
      }
      const result = ArchiveManifestSchema.safeParse(parsed);
      if (!result.success) throw new ArchiveFormatError("The archive manifest is not valid");
      manifest = result.data;
      staging = await onManifest(manifest);
      stage = manifest.database.looks === undefined ? "database" : "trees";
      continue;
    }
    if (stage === "database") {
      if (path !== archiveDatabaseEntry || type !== "File")
        throw new ArchiveFormatError("The archive's database does not follow its manifest");
      await writeExclusive(staging!.databaseDumpPath, 0o600, reader.body(size).chunks, room);
      await reader.skip(padding(size).byteLength);
      stage = "trees";
      continue;
    }
    if (stage === "end") throw new ArchiveFormatError("The archive continues past its last entry");
    if (path === archiveCredentialKeyEntry) {
      if (manifest!.trees.some((tree) => !seenTrees.has(tree)))
        throw new ArchiveFormatError("The archive is missing a tree its manifest lists");
      if (type !== "File" || size !== credentialKeyBytes)
        throw new ArchiveFormatError("The archive's credential key is not valid");
      credentialKey = await reader.read(size);
      await reader.skip(padding(size).byteLength);
      stage = "end";
      continue;
    }
    count.entry();
    const placed = placeTreeEntry(path, staging!.trees);
    if (!manifest!.trees.includes(placed.name))
      throw new ArchiveFormatError(`${path} is in a tree the manifest does not list`);
    if (placed.segments.length === 0) {
      if (type !== "Directory" || seenTrees.has(placed.name))
        throw new ArchiveFormatError(`${path} is not a valid tree root`);
      seenTrees.add(placed.name);
    } else if (!seenTrees.has(placed.name))
      throw new ArchiveFormatError(`${path} comes before its tree's root`);
    if (type === "Directory") {
      if (size !== 0) throw new ArchiveFormatError(`${path} is not a valid directory`);
      await createDirectory(placed, mode, unpacking);
      continue;
    }
    if (placed.segments.length === 0) throw new ArchiveFormatError("A tree root cannot be a file");
    await ensureParents(placed.root, placed.segments, unpacking);
    if (type === "SymbolicLink") {
      links.add(next, placed);
      continue;
    }
    const file = join(placed.root, ...placed.segments);
    count.file(file);
    await writeExclusive(file, mode, reader.body(size).chunks, room);
    await reader.skip(padding(size).byteLength);
  }
  if (!manifest || stage !== "end" || !credentialKey)
    throw new ArchiveFormatError("The archive ended before its credential key");
  // Nothing may follow the end marker, not even a further gzip member.
  if ((await reader.readOrEnd(1)) !== null)
    throw new ArchiveFormatError("The archive continues past its end marker");
  await links.place(room);
  // Every file was synced as it was written; each directory holds its entries durably too.
  for (const directory of created) await syncDirectory(directory);
  await syncDirectory(dirname(staging!.databaseDumpPath));
  for (const tree of Object.values(staging!.trees)) await syncDirectory(dirname(tree));
  const directoryModes = modes.list();
  const applyDirectoryModes = async () => {
    for (const { mode, root, segments } of directoryModes)
      await setPrivateDirectoryMode(join(staging!.trees[root], ...segments), mode);
  };
  return { manifest, credentialKey, directoryModes, applyDirectoryModes };
}

function placeTreeEntry(
  path: string,
  trees: Readonly<Record<ArchiveTreeRoot, string>>,
): {
  readonly name: ArchiveTreeRoot;
  readonly root: string;
  readonly segments: readonly string[];
} {
  const name = archiveTreeRoots.find((root) => path === root || path.startsWith(`${root}/`));
  if (!name) throw new ArchiveFormatError(`${path} is outside the archive's known roots`);
  const relative = path.slice(name.length + 1);
  const segments = relative === "" ? [] : relative.split("/");
  for (const segment of segments)
    if (segment === "" || segment === "." || segment === ".." || segment.includes("\\"))
      throw new ArchiveFormatError(`${path} is not a plain relative path`);
  return { name, root: trees[name], segments };
}

/** A tree's root is its staging directory, created here and nowhere that already exists. */
async function createDirectory(
  placed: {
    readonly name: ArchiveTreeRoot;
    readonly root: string;
    readonly segments: readonly string[];
  },
  mode: number,
  unpacking: Unpacking,
): Promise<void> {
  const { count, created, modes, room } = unpacking;
  if (placed.segments.length > 0) await ensureParents(placed.root, placed.segments, unpacking);
  const path = join(placed.root, ...placed.segments);
  await room.takeEntry(dirname(path));
  try {
    // Created owner-writable while unpacking; the archived mode is applied deepest-first at the end.
    await mkdir(path, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST" || !created.has(path)) throw error;
  }
  if (!created.has(path)) count.remember(path);
  created.add(path);
  const key = FolderModes.key(placed.name, placed.segments);
  if (!modes.has(key)) count.remember(key);
  modes.set(placed.name, placed.segments, mode & 0o777);
}

/**
 * The links a tree brings, made only after its last directory and file: until then every path under
 * the tree's root is a real directory or file this unpack made, so no entry can be written through
 * a link, whatever order they come in. An entry in a link's place, or a second link there, is
 * refused as the link is made. Where a link points is kept and never followed.
 */
class ArchivedLinks {
  readonly #links: {
    readonly path: string;
    readonly name: string;
    readonly target: string;
    readonly root: string;
  }[] = [];
  readonly #count: EntryCount;

  constructor(count: EntryCount) {
    this.#count = count;
  }

  add(
    entry: TarEntry,
    placed: {
      readonly name: ArchiveTreeRoot;
      readonly root: string;
      readonly segments: readonly string[];
    },
  ): void {
    if (placed.name !== linkedTree || placed.segments.length === 0)
      throw new ArchiveFormatError(`${entry.path} is a link, which only Agent home carries`);
    const path = join(placed.root, ...placed.segments);
    this.#count.remember(path, entry.path, entry.linkpath!);
    this.#links.push({
      path,
      name: entry.path,
      target: entry.linkpath!,
      root: placed.root,
    });
  }

  async place(room: RoomLeft): Promise<void> {
    for (const { path, name, target, root } of this.#links) {
      await room.takeEntry(root);
      await makeLink(target, path, root).catch((error: unknown) => {
        if (errnoCode(error) !== "EEXIST") throw error;
        throw new ArchiveFormatError(`${name} is more than one entry`);
      });
    }
  }
}

/** Every parent is one this unpack created, so nothing can redirect a write elsewhere. */
async function ensureParents(
  root: string,
  segments: readonly string[],
  { count, created, room }: Unpacking,
): Promise<void> {
  if (!created.has(root)) throw new ArchiveFormatError("An entry comes before its tree's root");
  let current = root;
  for (const segment of segments.slice(0, -1)) {
    current = join(current, segment);
    if (created.has(current)) continue;
    await room.takeEntry(root);
    count.remember(current);
    await mkdir(current, { mode: 0o700 });
    created.add(current);
  }
}

async function writeExclusive(
  path: string,
  mode: number,
  body: AsyncIterable<Buffer>,
  room: RoomLeft,
): Promise<void> {
  await room.takeEntry(dirname(path));
  const handle = await open(
    path,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | noFollowFlag(),
    0o600,
  );
  try {
    for await (const chunk of body) {
      await room.take(chunk.byteLength, dirname(path));
      await writeAll(handle, chunk);
    }
    await setPrivateHandleMode(handle, mode & 0o777);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export interface TarEntry {
  readonly path: string;
  readonly type: "File" | "Directory" | "SymbolicLink";
  readonly mode: number;
  readonly size: number;
  readonly mtime?: Date;
  /** Where a link points; only and always a link's. */
  readonly linkpath?: string;
}

/** The next real entry, with PAX extended headers applied; null at the end of the archive. */
export async function readEntry(reader: BlockReader): Promise<TarEntry | null> {
  let extended: Pax | undefined;
  for (;;) {
    const raw = await reader.readOrEnd(block);
    if (raw === null) throw new ArchiveFormatError("The archive ended without its end marker");
    if (raw.equals(zeroBlock)) {
      const second = await reader.readOrEnd(block);
      if (second === null || !second.equals(zeroBlock))
        throw new ArchiveFormatError("The archive's end marker is not valid");
      return null;
    }
    const decoded = new Header(raw, 0, extended);
    if (!decoded.cksumValid) throw new ArchiveFormatError("An archive header is corrupt");
    const size = decoded.size ?? 0;
    if (!Number.isSafeInteger(size) || size < 0)
      throw new ArchiveFormatError("An archive entry has an invalid size");
    if (decoded.type === "ExtendedHeader") {
      if (extended || size > maximumPaxBytes)
        throw new ArchiveFormatError("An archive extended header is not valid");
      const body = await reader.read(size);
      await reader.skip(padding(size).byteLength);
      extended = Pax.parse(body.toString("utf8"));
      continue;
    }
    // `Header` puts the short name's folder before an extended path, which already has it.
    const path = extended?.path ?? decoded.path ?? "";
    if (
      path === "" ||
      path.length > maximumPathLength ||
      path.startsWith("/") ||
      path.includes("\0") ||
      path.includes("\\") ||
      /^[A-Za-z]:/u.test(path)
    )
      throw new ArchiveFormatError(`An archive entry has an unsafe path: ${JSON.stringify(path)}`);
    const type = decoded.type;
    if (type === "SymbolicLink") {
      // The header holds only a long target's beginning; the whole of it is the extended one's.
      const linkpath = extended?.linkpath ?? decoded.linkpath ?? "";
      if (
        size !== 0 ||
        linkpath === "" ||
        linkpath.length > maximumPathLength ||
        linkpath.includes("\0")
      )
        throw new ArchiveFormatError(`${path} is not a valid link`);
      return { path, type, mode: 0o777, size: 0, linkpath };
    }
    if (type !== "File" && type !== "OldFile" && type !== "Directory")
      throw new ArchiveFormatError(`${path} is a ${type}, which an archive never carries`);
    return {
      path: type === "Directory" ? path.replace(/\/$/u, "") : path,
      type: type === "OldFile" ? "File" : type,
      mode: decoded.mode ?? 0o600,
      size: type === "Directory" ? 0 : size,
      ...(decoded.mtime ? { mtime: decoded.mtime } : {}),
    };
  }
}

/** Pull-based reads of exact byte counts, so a slow consumer slows the source. */
export class BlockReader {
  readonly #iterator: AsyncIterator<Buffer>;
  #pending: Buffer = Buffer.alloc(0);
  #ended = false;

  constructor(source: AsyncIterable<Buffer>) {
    this.#iterator = source[Symbol.asyncIterator]();
  }

  async #fill(): Promise<boolean> {
    if (this.#ended) return false;
    const next = await this.#iterator.next();
    if (next.done) {
      this.#ended = true;
      return false;
    }
    this.#pending =
      this.#pending.length === 0 ? next.value : Buffer.concat([this.#pending, next.value]);
    return true;
  }

  async readOrEnd(size: number): Promise<Buffer | null> {
    while (this.#pending.length < size) {
      if (!(await this.#fill())) {
        if (this.#pending.length === 0) return null;
        throw new ArchiveFormatError("The archive ended inside an entry");
      }
    }
    const result = this.#pending.subarray(0, size);
    this.#pending = this.#pending.subarray(size);
    return result;
  }

  async read(size: number): Promise<Buffer> {
    if (size === 0) return Buffer.alloc(0);
    const result = await this.readOrEnd(size);
    if (result === null) throw new ArchiveFormatError("The archive ended inside an entry");
    return Buffer.from(result);
  }

  async skip(size: number): Promise<void> {
    await this.read(size);
  }

  /** An entry's body; `finished()` says whether all of it was read. */
  body(size: number): { readonly chunks: AsyncGenerator<Buffer>; finished(): boolean } {
    let remaining = size;
    const chunks = async function* (this: BlockReader): AsyncGenerator<Buffer> {
      while (remaining > 0) {
        if (this.#pending.length === 0 && !(await this.#fill()))
          throw new ArchiveFormatError("The archive ended inside an entry");
        const take = Math.min(remaining, this.#pending.length);
        const piece = Buffer.from(this.#pending.subarray(0, take));
        this.#pending = this.#pending.subarray(take);
        remaining -= take;
        yield piece;
      }
    }.call(this);
    return { chunks, finished: () => remaining === 0 };
  }
}
