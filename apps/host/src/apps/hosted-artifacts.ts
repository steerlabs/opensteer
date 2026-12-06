import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { appArchiveSha256 } from "@opensteer/shared/appArchive";

const digestPattern = /^[0-9a-f]{64}$/;
const archiveSuffix = ".tar.gz";
/** A write in progress is never swept as unreferenced before it is named on a hosted row. */
const defaultGraceMs = 24 * 60 * 60 * 1_000;

/**
 * The exact archives the Home handed to the hosted service, kept by the digest the hosted row
 * names (`appArchiveSha256`). The archive is pinned at command time, so a source edit after
 * publish never changes what an attempt, a replay or a rollback ships.
 */
export class HostedArtifactStore {
  readonly #directory: string;
  readonly #graceMs: number;
  readonly #now: () => number;

  constructor(options: {
    readonly directory: string;
    readonly graceMs?: number;
    readonly now?: () => number;
  }) {
    this.#directory = options.directory;
    this.#graceMs = options.graceMs ?? defaultGraceMs;
    this.#now = options.now ?? Date.now;
  }

  /** Keeps the archive and returns its digest; keeping it again restarts its grace. */
  async put(archive: Uint8Array): Promise<string> {
    const digest = appArchiveSha256(archive);
    const path = this.#path(digest);
    if (await exists(path)) {
      // A sweep must not remove it before a hosted row names it.
      const now = new Date(this.#now());
      await utimes(path, now, now);
      return digest;
    }
    await mkdir(this.#directory, { recursive: true });
    const partial = join(this.#directory, `.${digest}.${randomUUID()}.partial`);
    try {
      await writeFile(partial, archive, { flag: "wx" });
      const now = new Date(this.#now());
      await utimes(partial, now, now);
      await rename(partial, path);
    } finally {
      await rm(partial, { force: true });
    }
    return digest;
  }

  /** The kept archive, verified against its digest; null when it is not kept. */
  async get(digest: string): Promise<Uint8Array | null> {
    if (!digestPattern.test(digest)) return null;
    let archive: Uint8Array;
    try {
      archive = await readFile(this.#path(digest));
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
    if (appArchiveSha256(archive) !== digest)
      throw new Error(`The kept hosted archive ${digest} no longer matches its digest`);
    return archive;
  }

  /**
   * Removes archives no hosted row names, once older than the grace period, and stale partial
   * writes. `referenced` is read after listing, so an archive kept meanwhile is at most young.
   */
  async sweep(referenced: () => Promise<ReadonlySet<string>>): Promise<string[]> {
    let names: string[];
    try {
      names = await readdir(this.#directory);
    } catch (error) {
      if (isMissing(error)) return [];
      throw error;
    }
    const keep = await referenced();
    const cutoff = this.#now() - this.#graceMs;
    const removed: string[] = [];
    for (const name of names) {
      const digest = name.endsWith(archiveSuffix) ? name.slice(0, -archiveSuffix.length) : null;
      const partial = name.startsWith(".") && name.endsWith(".partial");
      if (!(digest && digestPattern.test(digest)) && !partial) continue;
      if (digest && keep.has(digest)) continue;
      const path = join(this.#directory, name);
      const info = await stat(path).catch(() => null);
      if (!info || info.mtimeMs > cutoff) continue;
      await rm(path, { force: true });
      if (digest) removed.push(digest);
    }
    return removed;
  }

  #path(digest: string) {
    return join(this.#directory, `${digest}${archiveSuffix}`);
  }
}

async function exists(path: string) {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

function isMissing(error: unknown) {
  return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
}
