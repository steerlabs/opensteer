import { constants as fsConstants } from "node:fs";
import { copyFile, lstat, mkdir, open, readdir, rm, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip, createGzip } from "node:zlib";
import { Header, Pax } from "tar";
import {
  noFollowFlag,
  setPrivateDirectoryMode,
  setPrivateHandleMode,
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
} from "./manifest.js";

const block = 512;
const zeroBlock = Buffer.alloc(block);
/** A file at most this large is read into memory whole; a larger one is copied aside first. */
const inMemoryFileBytes = 4 * 1024 * 1024;
const maximumManifestBytes = 64 * 1024;
const maximumPaxBytes = 64 * 1024;

/** The archive is not one this build reads, or was altered: nothing in it is trusted. */
export class ArchiveFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ArchiveFormatError";
  }
}

export interface ArchiveTreeSource {
  readonly root: ArchiveTreeRoot;
  /** The directory on this computer. It must exist: a missing one fails the export. */
  readonly directory: string;
}

export interface ArchiveWriteInput {
  readonly manifest: ArchiveManifest;
  /** A finished `pg_dump --format=custom` file. */
  readonly databaseDumpPath: string;
  readonly trees: readonly ArchiveTreeSource[];
  readonly credentialKey: Buffer;
  /** An empty directory the writer may copy large files into, so each is read at one moment. */
  readonly spoolDirectory: string;
}

export interface ArchiveWriteReport {
  /** Symlinks, sockets and devices: an archive carries only directories and regular files. */
  skipped: string[];
  files: number;
  bytes: number;
}

/**
 * Writes the plaintext container, gzip-compressed, to `output`: `manifest.json`, `database.dump`,
 * the trees under their logical names, then `keys/credential-key`. Paths are logical, modes are
 * kept, owners are not. Each file is read at one moment, so a file that changes during a live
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
  const report: ArchiveWriteReport = { skipped: [], files: 0, bytes: 0 };
  const entries = async function* (): AsyncGenerator<Buffer> {
    const manifestBytes = Buffer.from(`${JSON.stringify(manifest)}\n`);
    yield* bufferEntry(archiveManifestEntry, manifestBytes, 0o600);
    const dump = await open(input.databaseDumpPath, fsConstants.O_RDONLY | noFollowFlag());
    try {
      yield* handleEntry(archiveDatabaseEntry, dump, (await dump.stat()).size, 0o600);
    } finally {
      await dump.close();
    }
    for (const tree of input.trees)
      yield* treeEntries(tree.root, tree.directory, input.spoolDirectory, report);
    yield* bufferEntry(archiveCredentialKeyEntry, input.credentialKey, 0o600);
    yield zeroBlock;
    yield zeroBlock;
  };
  await pipeline(entries, createGzip(), output);
  return report;
}

function header(input: {
  readonly path: string;
  readonly type: "File" | "Directory";
  readonly mode: number;
  readonly size: number;
  readonly mtime?: Date;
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
  };
  const encoded = Buffer.alloc(block);
  const ustar = new Header(data);
  ustar.encode(encoded, 0);
  if (!ustar.needPax) return encoded;
  // Long paths and large sizes go in a PAX header, read by every tar since 2001.
  return Buffer.concat([new Pax(data).encode(), encoded]);
}

function padding(size: number): Buffer {
  const remainder = size % block;
  return remainder === 0 ? Buffer.alloc(0) : Buffer.alloc(block - remainder);
}

function* bufferEntry(path: string, bytes: Buffer, mode: number): Generator<Buffer> {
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

async function* treeEntries(
  root: ArchiveTreeRoot,
  directory: string,
  spool: string,
  report: ArchiveWriteReport,
): AsyncGenerator<Buffer> {
  const top = await lstat(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  // An archive missing a whole tree would restore without it: refuse to make one.
  if (!top)
    throw new ArchiveFormatError(
      `The ${root} folder ${directory} does not exist, so this Home cannot be exported`,
    );
  if (!top.isDirectory()) throw new Error(`The ${root} directory is not a directory`);
  yield header({ path: `${root}/`, type: "Directory", mode: top.mode, size: 0, mtime: top.mtime });
  yield* walk(root, directory, spool, report);
}

async function* walk(
  logical: string,
  directory: string,
  spool: string,
  report: ArchiveWriteReport,
): AsyncGenerator<Buffer> {
  const names = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
    // Removed while a live Home was being archived: it is simply not in this archive.
    if (error.code === "ENOENT") return [];
    throw error;
  });
  for (const name of names.sort()) {
    const path = join(directory, name);
    const entry = `${logical}/${name}`;
    const stat = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!stat) continue;
    if (stat.isDirectory()) {
      yield header({ path: `${entry}/`, type: "Directory", mode: stat.mode, size: 0 });
      yield* walk(entry, path, spool, report);
      continue;
    }
    if (!stat.isFile()) {
      report.skipped.push(entry);
      continue;
    }
    yield* fileEntry(entry, path, spool, report);
  }
}

async function* fileEntry(
  entry: string,
  path: string,
  spool: string,
  report: ArchiveWriteReport,
): AsyncGenerator<Buffer> {
  let source = path;
  let spooled: string | undefined;
  const opened = await openRegularFile(path);
  if (!opened) return;
  let handle = opened;
  try {
    let stat = await handle.stat();
    if (stat.size <= inMemoryFileBytes) {
      // One read of the whole file is one version of it.
      const bytes = await handle.readFile();
      report.files += 1;
      report.bytes += bytes.byteLength;
      yield header({
        path: entry,
        type: "File",
        mode: stat.mode,
        size: bytes.byteLength,
        mtime: stat.mtime,
      });
      yield bytes;
      yield padding(bytes.byteLength);
      return;
    }
    await handle.close();
    spooled = join(spool, `${report.files}-${Date.now()}`);
    // A clone where the filesystem offers one, so a large file is one version of it.
    await copyFile(source, spooled, fsConstants.COPYFILE_EXCL | fsConstants.COPYFILE_FICLONE);
    source = spooled;
    const reopened = await openRegularFile(source);
    if (!reopened) throw new Error(`${entry} could not be copied aside`);
    handle = reopened;
    stat = await handle.stat();
    report.files += 1;
    report.bytes += stat.size;
    yield* handleEntry(entry, handle, stat.size, stat.mode, stat.mtime);
  } finally {
    await handle.close().catch(() => undefined);
    if (spooled) await rm(spooled, { force: true });
  }
}

async function openRegularFile(path: string): Promise<FileHandle | null> {
  try {
    const handle = await open(path, fsConstants.O_RDONLY | noFollowFlag() | fsConstants.O_NONBLOCK);
    if ((await handle.stat()).isFile()) return handle;
    await handle.close();
    return null;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ELOOP") return null;
    throw error;
  }
}

/** Where an archive's contents go on this computer. */
export interface ArchiveUnpackTargets {
  /** Checked before anything is written: refuse here and nothing has been touched. */
  readonly onManifest: (manifest: ArchiveManifest) => Promise<void>;
  /** Receives `database.dump`; resolves once it has taken all of it. */
  readonly database: (dump: Readable) => Promise<void>;
  /** Each tree's directory. Each must be absent or empty; nothing in it is ever overwritten. */
  readonly trees: Readonly<Record<ArchiveTreeRoot, string>>;
  readonly onCredentialKey: (key: Buffer) => Promise<void>;
}

/**
 * Reads a plaintext container strictly. Anything but a directory or a regular file, an absolute
 * path, `..`, a path outside the known roots, or an entry out of order is refused. Files are
 * created exclusively with their archived modes; owners are not restored.
 */
export async function unpackArchive(
  source: Readable,
  targets: ArchiveUnpackTargets,
): Promise<ArchiveManifest> {
  const gunzip = createGunzip();
  const stop = new AbortController();
  // One pipeline: a failure anywhere upstream fails the read, and the read finishes only once the
  // source has ended and gzip has checked its own end.
  const flowing = pipeline(source, gunzip, { signal: stop.signal });
  flowing.catch(() => undefined);
  try {
    const manifest = await unpackEntries(new BlockReader(gunzip), targets);
    await flowing;
    return manifest;
  } catch (error) {
    stop.abort();
    throw error;
  }
}

async function unpackEntries(
  reader: BlockReader,
  targets: ArchiveUnpackTargets,
): Promise<ArchiveManifest> {
  let stage: "manifest" | "database" | "trees" | "end" = "manifest";
  let manifest: ArchiveManifest | undefined;
  const seenTrees = new Set<ArchiveTreeRoot>();
  const created = new Set<string>();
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
      await targets.onManifest(manifest);
      stage = "database";
      continue;
    }
    if (stage === "database") {
      if (path !== archiveDatabaseEntry || type !== "File")
        throw new ArchiveFormatError("The archive's database does not follow its manifest");
      const body = reader.body(size);
      await targets.database(Readable.from(body.chunks));
      if (!body.finished()) throw new Error("The archive's database was not read to its end");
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
      const key = await reader.read(size);
      await reader.skip(padding(size).byteLength);
      await targets.onCredentialKey(key);
      stage = "end";
      continue;
    }
    const placed = placeTreeEntry(path, targets.trees);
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
      await createDirectory(placed, mode, created);
      continue;
    }
    if (type !== "File") throw new ArchiveFormatError(`${path} is not a directory or a file`);
    await writeExclusive(placed, mode, reader.body(size).chunks, created);
    await reader.skip(padding(size).byteLength);
  }
  if (!manifest || stage !== "end")
    throw new ArchiveFormatError("The archive ended before its credential key");
  // Nothing may follow the end marker, not even a further gzip member.
  if ((await reader.readOrEnd(1)) !== null)
    throw new ArchiveFormatError("The archive continues past its end marker");
  return manifest;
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

async function createDirectory(
  placed: { readonly root: string; readonly segments: readonly string[] },
  mode: number,
  created: Set<string>,
): Promise<void> {
  await ensureParents(placed.root, placed.segments, created);
  const path = join(placed.root, ...placed.segments);
  if (placed.segments.length === 0) {
    await setPrivateDirectoryMode(path, mode & 0o777);
    return;
  }
  try {
    await mkdir(path, { mode: mode & 0o777 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST" || !created.has(path)) throw error;
  }
  created.add(path);
}

/** Every parent is one this unpack created, so nothing can redirect a write elsewhere. */
async function ensureParents(
  root: string,
  segments: readonly string[],
  created: Set<string>,
): Promise<void> {
  if (!created.has(root)) {
    await mkdir(root, { recursive: true, mode: 0o700 });
    const stat = await lstat(root);
    if (!stat.isDirectory()) throw new Error(`${root} is not a directory`);
    created.add(root);
  }
  let current = root;
  for (const segment of segments.slice(0, -1)) {
    current = join(current, segment);
    if (created.has(current)) continue;
    await mkdir(current, { mode: 0o700 });
    created.add(current);
  }
}

async function writeExclusive(
  placed: { readonly root: string; readonly segments: readonly string[] },
  mode: number,
  body: AsyncIterable<Buffer>,
  created: Set<string>,
): Promise<void> {
  if (placed.segments.length === 0) throw new ArchiveFormatError("A tree root cannot be a file");
  await ensureParents(placed.root, placed.segments, created);
  const path = join(placed.root, ...placed.segments);
  const handle = await open(
    path,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | noFollowFlag(),
    0o600,
  );
  try {
    for await (const chunk of body) await handle.write(chunk);
    await setPrivateHandleMode(handle, mode & 0o777);
  } finally {
    await handle.close();
  }
}

interface TarEntry {
  readonly path: string;
  readonly type: string;
  readonly mode: number;
  readonly size: number;
}

/** The next real entry, with PAX extended headers applied; null at the end of the archive. */
async function readEntry(reader: BlockReader): Promise<TarEntry | null> {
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
    const path = decoded.path ?? "";
    if (
      path === "" ||
      path.length > 4_096 ||
      path.startsWith("/") ||
      path.includes("\0") ||
      path.includes("\\") ||
      /^[A-Za-z]:/u.test(path)
    )
      throw new ArchiveFormatError(`An archive entry has an unsafe path: ${JSON.stringify(path)}`);
    const type = decoded.type;
    if (type !== "File" && type !== "OldFile" && type !== "Directory")
      throw new ArchiveFormatError(`${path} is a ${type}, which an archive never carries`);
    return {
      path: type === "Directory" ? path.replace(/\/$/u, "") : path,
      type: type === "OldFile" ? "File" : type,
      mode: decoded.mode ?? 0o600,
      size: type === "Directory" ? 0 : size,
    };
  }
}

/** Pull-based reads of exact byte counts, so a slow consumer slows the source. */
class BlockReader {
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
