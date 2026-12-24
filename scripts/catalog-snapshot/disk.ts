/**
 * The disk side of the catalog tools: where they may write, reading a directory as plain files
 * only, replacing a snapshot only once its replacement is complete, and assembling a release.
 */
import { createHash, randomUUID } from "node:crypto";
import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { createReadStream, createWriteStream } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  catalogSignaturePath,
  type CatalogAppDocument,
} from "@opensteer/plugin-engine-catalog/feed";
import {
  cacheHeaders,
  checkContent,
  publishedManifest,
  retained,
  setProblems,
  signatureProblem,
  SnapshotIndexSchema,
  snapshotPathKind,
  type FileRecord,
  type Manifest,
} from "./core.ts";
import { firstPartyDocument, parseFirstParty, type FirstPartyOverlay } from "./first-party.ts";
import rootPackage from "../../package.json" with { type: "json" };

/** A path with every existing part resolved through symlinks, as a write to it would land. */
export async function realTarget(path: string): Promise<string> {
  const absolute = resolve(path);
  const rest: string[] = [];
  for (let current = absolute; ; current = dirname(current)) {
    try {
      return join(await realpath(current), ...rest.reverse());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || dirname(current) === current)
        throw error;
      rest.push(basename(current));
    }
  }
}

const inside = (child: string, parent: string) =>
  child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep);

/**
 * Resolve each named place and refuse any inside the repository (public; plugin source is not
 * ours to publish there) or overlapping another place.
 */
export async function separatePlaces<K extends string>(
  places: Record<K, string>,
  repository: string,
): Promise<Record<K, string>> {
  const root = await realpath(repository);
  const resolved = {} as Record<K, string>;
  for (const key of Object.keys(places) as K[]) {
    const real = await realTarget(places[key]);
    if (inside(real, root) || inside(root, real))
      throw new Error(`--${key} ${real} is inside the repository; keep catalog files outside it`);
    for (const other of Object.keys(resolved) as K[])
      if (inside(real, resolved[other]) || inside(resolved[other], real))
        throw new Error(`--${key} ${real} overlaps --${other} ${resolved[other]}`);
    resolved[key] = real;
  }
  return resolved;
}

/**
 * Write `path` whole: the bytes go to a new file with a unique name beside it, created
 * exclusively (an existing entry, a symlink included, fails it and is never followed), which is
 * then renamed over `path`. The directory is created if missing and must be its own real path, so
 * nothing on the way to it is a symlink.
 */
export async function writeFileAtomic(path: string, bytes: Uint8Array) {
  const directory = dirname(path);
  await mkdir(directory, { recursive: true });
  if ((await realpath(directory)) !== directory)
    throw new Error(`${directory} is reached through a symlink; nothing is written there`);
  const part = join(directory, `.${basename(path)}.${randomUUID()}.part`);
  try {
    await writeFile(part, bytes, { flag: "wx" });
    await rename(part, path);
  } catch (error) {
    await rm(part, { force: true });
    throw error;
  }
}

/** Whether process `pid` is running (one owned by another user counts). */
function running(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Hold `path` as an exclusive lock for `what` until the returned release is called. The lock file
 * holds this process's PID and start time; it is written whole to a unique file and then linked to
 * `path`, which fails if `path` exists, so a reader never sees half of one. An existing lock is
 * always refused, saying whether its process is still running. A lock left by a stopped run is
 * removed by the operator, never taken over here: two runs cannot both decide that safely.
 */
export async function holdLock(path: string, what: string): Promise<() => Promise<void>> {
  const mine = JSON.stringify({
    pid: process.pid,
    started: new Date().toISOString(),
    token: randomUUID(),
  });
  const part = `${path}.${randomUUID()}.part`;
  await writeFile(part, mine, { flag: "wx" });
  try {
    for (;;) {
      try {
        await link(part, path);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      let held: string;
      try {
        held = await readFile(path, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; // released meanwhile
        throw error;
      }
      let holder: { pid?: unknown; started?: unknown } = {};
      try {
        holder = JSON.parse(held) as typeof holder;
      } catch {
        // Not a lock this tool wrote.
      }
      const alive = typeof holder.pid !== "number" || running(holder.pid);
      throw new Error(
        `${what} is in use by process ${String(holder.pid)}, started ${String(holder.started)} (lock ${path}). ` +
          (alive
            ? "Wait for it to finish."
            : `That process is no longer running: remove ${path} and run again.`),
      );
    }
  } finally {
    await rm(part, { force: true });
  }
  return async () => {
    if ((await readFile(path, "utf8").catch(() => undefined)) === mine) await rm(path);
  };
}

/** Refuse a directory that holds a symlink or anything else that is not a file or directory. */
export async function refuseLinks(directory: string) {
  const refused: string[] = [];
  const walk = async (folder: string) => {
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      const path = join(folder, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (!entry.isFile()) refused.push(relative(directory, path));
    }
  };
  if (!(await lstat(directory)).isDirectory()) throw new Error(`${directory} is not a directory`);
  await walk(directory);
  if (refused.length > 0)
    throw new Error(
      `${directory} holds entries that are not regular files (symlinks are refused): ${refused.sort().join(", ")}`,
    );
}

/** Every regular file under a directory, by relative path. A symlink or any other entry is refused. */
export async function listTree(directory: string): Promise<string[]> {
  await refuseLinks(directory);
  return (await readdir(directory, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => relative(directory, join(entry.parentPath, entry.name)).split(sep).join("/"))
    .sort();
}

/** The path of a snapshot's file on disk, which must stay below the snapshot. */
function fileIn(directory: string, path: string) {
  const target = join(directory, ...path.split("/"));
  if (!inside(target, directory)) throw new Error(`${path} would leave ${directory}`);
  return target;
}

/** Writes files into a directory that must not hold any of them yet. */
export const treeWriter = (directory: string) => async (path: string, bytes: Uint8Array) => {
  const target = fileIn(directory, path);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, bytes, { flag: "wx" });
};

/** Hash and size of a regular file, read as a stream; with `to`, of the new file copied there. */
export async function fileRecord(from: string, to?: string): Promise<FileRecord> {
  const hash = createHash("sha256");
  let bytes = 0;
  if (!(await lstat(from)).isFile()) throw new Error(`${from} is not a regular file`);
  const count = async function* (chunks: AsyncIterable<Uint8Array>) {
    for await (const chunk of chunks) {
      hash.update(chunk);
      bytes += chunk.byteLength;
      if (to !== undefined) yield chunk;
    }
  };
  if (to !== undefined) await mkdir(dirname(to), { recursive: true });
  await pipeline(
    createReadStream(from),
    count,
    to === undefined ? new Writable() : createWriteStream(to, { flags: "wx" }),
  );
  return { sha256: hash.digest("hex"), bytes };
}

const stagingPrefix = (target: string) => `.${basename(target)}.staging-`;
/** Where an earlier `target` waits while its replacement is renamed into place. */
export const asideOf = (target: string) => join(dirname(target), `.${basename(target)}.previous`);
/** The lock a run writing `target` holds from before `recoverBeside` until after its swap. */
export const lockOf = (target: string) => join(dirname(target), `.${basename(target)}.lock`);

/**
 * The name beside `target` that `path` is, or lies inside, when recovery may remove or move it: a
 * staging directory, the set-aside copy, the lock, or one of `others` (full paths). Undefined for
 * any other path.
 */
export function reservedBeside(target: string, path: string, others: readonly string[] = []) {
  const parent = dirname(target);
  if (path === parent || !inside(path, parent)) return undefined;
  const name = relative(parent, path).split(sep)[0]!;
  if (name.startsWith(stagingPrefix(target))) return join(parent, `${stagingPrefix(target)}*`);
  return [asideOf(target), lockOf(target), ...others].find(
    (reserved) => join(parent, name) === reserved,
  );
}

/** A new, empty directory of its own beside `target`, for building its replacement. */
export const stagingBeside = (target: string) =>
  mkdtemp(join(dirname(target), stagingPrefix(target)));

/**
 * Before writing `target`: create its parent, refuse a mount root (it cannot be renamed), and
 * finish an interrupted replacement. When `target` is missing and an earlier one waits aside, the
 * swap stopped between its two renames, so the earlier one is put back; one left aside beside a
 * present `target` is the end of a swap that completed. Staging directories from a stopped run are
 * removed. Returns what it did, to say. Call it only while holding `lockOf(target)`: otherwise the
 * staging directory and set-aside snapshot of a run still going would look like leftovers.
 */
export async function recoverBeside(target: string): Promise<string[]> {
  const done: string[] = [];
  const parent = dirname(target);
  if (parent === target) throw new Error(`${target} is a mount root; choose a directory inside it`);
  await mkdir(parent, { recursive: true });
  const present = await lstat(target).then(
    (entry) => entry,
    () => undefined,
  );
  if (present !== undefined && present.dev !== (await stat(parent)).dev)
    throw new Error(`${target} is a mount root; choose a directory inside it`);
  const aside = asideOf(target);
  if (
    await lstat(aside).then(
      () => true,
      () => false,
    )
  ) {
    if (present === undefined) {
      await rename(aside, target);
      done.push(
        `${target} was missing after an interrupted swap; the earlier snapshot was put back`,
      );
    } else {
      await rm(aside, { recursive: true, force: true });
      done.push(`removed ${aside}, left by a swap that completed`);
    }
  }
  for (const entry of await readdir(parent))
    if (entry.startsWith(stagingPrefix(target))) {
      await rm(join(parent, entry), { recursive: true, force: true });
      done.push(`removed ${join(parent, entry)}, left by an interrupted run`);
    }
  return done;
}

/**
 * Put `staged` at `target` with two renames: an earlier `target` aside, then `staged` into place.
 * If the second fails, the earlier one is moved back; a run stopped between them is put right by
 * `recoverBeside`. The earlier one is removed once the replacement is in place.
 */
export async function replaceDirectory(target: string, staged: string) {
  const aside = asideOf(target);
  let moved = false;
  try {
    await rename(target, aside);
    moved = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  try {
    await rename(staged, target);
  } catch (error) {
    if (moved) await rename(aside, target);
    throw error;
  }
  if (moved) await rm(aside, { recursive: true, force: true });
}

/**
 * A plugin's folder, `plugins/<id>/`, as the package the engine builds: every file in it but its
 * `README.md`, its catalog icon (`icon.svg` or `icon.png`) and dotfiles, whatever the engine
 * accepts. Text stays text; a file under `ui/public/` that is not UTF-8 travels as base64.
 */
export async function readPluginFolder(
  repository: string,
  id: string,
): Promise<CatalogAppDocument["files"]> {
  const root = await pluginFolder(repository, id);
  const files: CatalogAppDocument["files"] = [];
  for (const path of await listTree(root)) {
    if (/^(?:README\.md|icon\.(?:svg|png))$|(?:^|\/)\./u.test(path)) continue;
    const bytes = await readFile(join(root, path));
    const text = utf8(bytes);
    if (text !== undefined) files.push({ path, content: text });
    else if (path.startsWith("ui/public/"))
      files.push({ path, content: bytes.toString("base64"), encoding: "base64" });
    else throw new Error(`Plugin ${id}: ${path} is not UTF-8 text`);
  }
  return files;
}
async function pluginFolder(repository: string, id: string) {
  const root = join(await realpath(repository), "plugins", id);
  if ((await realTarget(root)) !== root)
    throw new Error(`Plugin ${id}: ${root} is reached through a symlink`);
  return root;
}
/** A plugin's catalog icon, `icon.svg` or `icon.png` in its folder. */
export async function readPluginIcon(repository: string, id: string) {
  const root = await pluginFolder(repository, id);
  for (const extension of ["svg", "png"]) {
    const bytes = await readFile(join(root, `icon.${extension}`)).catch(() => undefined);
    if (bytes) return { extension, bytes: new Uint8Array(bytes) };
  }
  return undefined;
}
const utf8 = (bytes: Uint8Array) => {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return undefined;
  }
};

/** Read and validate a first-party catalog overlay file and the plugins it names. */
export async function readFirstParty(file: string, repository: string): Promise<FirstPartyOverlay> {
  if (!(await lstat(file)).isFile())
    throw new Error(`--first-party ${file} must be a regular file (symlinks are refused)`);
  const { apps, rename, remove } = parseFirstParty(await readFile(file, "utf8"));
  return {
    apps: await Promise.all(
      apps.map(async (app) => ({
        ...app,
        ...firstPartyDocument(app.id, await readPluginFolder(repository, app.id)),
      })),
    ),
    rename,
    remove,
  };
}

/** One snapshot directory, checked: its manifest, its index and every file's hash and size. */
export async function readSnapshot(directory: string) {
  const read = (path: string) => readFile(fileIn(directory, path));
  const records = new Map<string, FileRecord>();
  let signature: Uint8Array | undefined;
  for (const path of await listTree(directory))
    if (path === catalogSignaturePath) signature = await read(path);
    else if (path !== "manifest.json") records.set(path, await fileRecord(fileIn(directory, path)));
  const manifest = await read("manifest.json").catch(() => new Uint8Array());
  const index = records.has("index.json") ? await read("index.json") : undefined;
  const problems = await setProblems({
    manifest,
    index,
    records,
    content: async (path, entry) => checkContent(path, await read(path), entry),
  });
  if (problems.length > 0 || index === undefined)
    throw new Error(
      `${directory} is not the snapshot its manifest describes:\n${problems.join("\n")}`,
    );
  return {
    records,
    signature,
    manifestBytes: manifest,
    indexBytes: index,
    manifest: JSON.parse(manifest.toString()) as Manifest,
    index: SnapshotIndexSchema.parse(JSON.parse(index.toString())),
  };
}

/**
 * Assemble a release in `staging`: the signed snapshot's files under `public/`, its manifest
 * recording the publish time, plus the content-addressed documents and icons of the live
 * release's snapshot, so an index cached from it still resolves; then the Hosting configuration
 * beside `public/`, never in a snapshot. Every source is checked against its own manifest, and
 * every copy against what was checked. An index no newer than the live one is refused: no Host
 * that read that one would take it. So is a snapshot without one of the live one's apps, which
 * somebody may go back to.
 */
export async function stageRelease(input: {
  readonly snapshot: string;
  readonly previous: readonly string[];
  readonly staging: string;
  readonly site: string;
  /** When this release is published, as an ISO time. */
  readonly published: string;
  /** Who may sign the index; the pinned keys unless a test names its own. */
  readonly keys?: readonly string[] | undefined;
}) {
  const snapshot = await readSnapshot(input.snapshot);
  const unsigned = signatureProblem(snapshot.indexBytes, snapshot.signature, input.keys);
  if (unsigned !== undefined) throw new Error(`${input.snapshot}: ${unsigned}`);
  const target = join(input.staging, "public");
  const copy = async (from: string, path: string, expected: FileRecord) => {
    const copied = await fileRecord(fileIn(from, path), fileIn(target, path));
    if (copied.sha256 !== expected.sha256) throw new Error(`${path} changed while it was copied`);
  };
  const write = treeWriter(target);
  await write("manifest.json", publishedManifest(snapshot.manifestBytes, input.published));
  await write(catalogSignaturePath, snapshot.signature!);
  for (const [path, record] of snapshot.records) await copy(input.snapshot, path, record);
  const released = new Map(snapshot.records);
  for (const directory of input.previous) {
    const earlier = await readSnapshot(directory);
    if (earlier.index.epoch >= snapshot.index.epoch)
      throw new Error(`${input.snapshot} is not newer than ${directory}: take the snapshot again`);
    for (const [path, record] of earlier.records) {
      if (!retained(path) || released.has(path)) continue;
      if (snapshotPathKind(path) === "blob")
        throw new Error(
          `${input.snapshot} has no ${path}, an app the catalog served: take it again with --previous ${directory}`,
        );
      released.set(path, record);
      await copy(directory, path, record);
    }
  }
  const configuration = {
    hosting: {
      site: input.site,
      public: "public",
      // Upload exactly what was staged and checked.
      ignore: [],
      headers: cacheHeaders.map(({ source, value }) => ({
        source,
        headers: [{ key: "Cache-Control", value }],
      })),
    },
  };
  await writeFile(
    join(input.staging, "firebase.json"),
    JSON.stringify(configuration, null, 2) + "\n",
    { flag: "wx" },
  );
  // The deploy runs here, outside the repository, with the pnpm the repository pins.
  await writeFile(
    join(input.staging, "package.json"),
    JSON.stringify({ private: true, packageManager: rootPackage.packageManager }) + "\n",
    { flag: "wx" },
  );
  return {
    files: released.size + 2,
    retained: released.size - snapshot.records.size,
    manifest: snapshot.manifest,
    configuration,
  };
}
