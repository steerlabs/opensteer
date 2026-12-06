import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { knownContentType, type DesktopHomeUiFiles } from "../app/app-protocol.js";
import {
  UiBuildFileSchema,
  UiBuildIdSchema,
  type UiBuildFile,
  type UiBuildId,
  type UiBuildManifest,
} from "./home-ui-contract.js";

const BuildRecordSchema = z.object({
  buildId: UiBuildIdSchema,
  files: z.array(UiBuildFileSchema),
  usedAt: z.number(),
});
type BuildRecord = z.infer<typeof BuildRecordSchema>;

/** One build whose every file is on this computer, verified when it was fetched and loaded. */
export class HomeUiCachedBuild implements DesktopHomeUiFiles {
  readonly buildId: UiBuildId;
  readonly #files: ReadonlyMap<string, UiBuildFile>;
  readonly #blobs: string;

  constructor(buildId: UiBuildId, files: readonly UiBuildFile[], blobs: string) {
    this.buildId = buildId;
    this.#files = new Map(files.map((file) => [file.path, file]));
    this.#blobs = blobs;
  }

  file(filePath: string): {
    readonly filePath: string;
    readonly contentType: string;
    readonly sizeBytes: number;
  } | null {
    const file = this.#files.get(filePath);
    if (!file) return null;
    return {
      filePath: path.join(this.#blobs, file.sha256),
      // The rule this app has for a kind of file wins; the Home names the rest.
      contentType: knownContentType(file.path) ?? file.contentType,
      sizeBytes: file.sizeBytes,
    };
  }
}

export class HomeUiCacheError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HomeUiCacheError";
  }
}

/**
 * Home UI builds on this computer, file contents stored once by sha256 and
 * shared between builds. Only the most recently used builds are kept.
 */
export class HomeUiBuildCache {
  readonly #blobs: string;
  readonly #builds: string;
  readonly #keepBuilds: number;
  readonly #maximumBuildBytes: number;
  readonly #maximumFileBytes: number;
  readonly #concurrency: number;
  readonly #now: () => number;
  /** Stores and evictions run one at a time, so a build's blobs are never evicted mid-store. */
  #queue: Promise<unknown> = Promise.resolve();

  constructor(options: {
    readonly directory: string;
    readonly keepBuilds?: number;
    readonly maximumBuildBytes?: number;
    readonly maximumFileBytes?: number;
    readonly concurrency?: number;
    readonly now?: () => number;
  }) {
    this.#blobs = path.join(options.directory, "blobs");
    this.#builds = path.join(options.directory, "builds");
    this.#keepBuilds = options.keepBuilds ?? 3;
    this.#maximumBuildBytes = options.maximumBuildBytes ?? 512 * 1_024 * 1_024;
    this.#maximumFileBytes = options.maximumFileBytes ?? 24 * 1_024 * 1_024;
    this.#concurrency = options.concurrency ?? 6;
    this.#now = options.now ?? Date.now;
  }

  /**
   * The build when every one of its files is here and still matches its sha256; null
   * otherwise, and a file that no longer matches is removed for the next store to fetch.
   * Marks it used.
   */
  load(buildId: UiBuildId): Promise<HomeUiCachedBuild | null> {
    return this.#serially(async () => {
      const record = await this.#record(buildId);
      if (!record || !(await this.#verified(record.files))) return null;
      await this.#writeRecord({ ...record, usedAt: this.#now() });
      return new HomeUiCachedBuild(buildId, record.files, this.#blobs);
    });
  }

  /**
   * Fetches the files of `manifest` this computer does not have, each checked
   * against its sha256 and size, then keeps only the most recent builds and
   * those `pinned`. Nothing of a build that fails is used.
   */
  store(
    manifest: UiBuildManifest,
    fetch: (file: UiBuildFile, signal: AbortSignal) => Promise<Uint8Array>,
    options: { readonly signal: AbortSignal; readonly pinned?: Iterable<UiBuildId> },
  ): Promise<HomeUiCachedBuild> {
    return this.#serially(async () => {
      const total = manifest.files.reduce((sum, file) => sum + file.sizeBytes, 0);
      if (total > this.#maximumBuildBytes)
        throw new HomeUiCacheError("The Home's UI build is larger than this app keeps.");
      if (manifest.files.some((file) => file.sizeBytes > this.#maximumFileBytes))
        throw new HomeUiCacheError("A file of the Home's UI build is larger than this app serves.");
      await mkdir(this.#blobs, { recursive: true, mode: 0o700 });
      await mkdir(this.#builds, { recursive: true, mode: 0o700 });
      const unique = [...new Map(manifest.files.map((file) => [file.sha256, file])).values()];
      let next = 0;
      const worker = async () => {
        while (next < unique.length) {
          const file = unique[next++]!;
          options.signal.throwIfAborted();
          if (await this.#hasBlob(file)) continue;
          const bytes = await fetch(file, options.signal);
          if (
            bytes.byteLength !== file.sizeBytes ||
            createHash("sha256").update(bytes).digest("hex") !== file.sha256
          )
            throw new HomeUiCacheError(`${file.path} does not match the build's manifest.`);
          await atomicWrite(path.join(this.#blobs, file.sha256), bytes);
        }
      };
      await Promise.all(
        Array.from({ length: Math.min(this.#concurrency, unique.length) }, () => worker()),
      );
      options.signal.throwIfAborted();
      await this.#writeRecord({
        buildId: manifest.buildId,
        files: manifest.files,
        usedAt: this.#now(),
      });
      await this.#evict(new Set([manifest.buildId, ...(options.pinned ?? [])]));
      return new HomeUiCachedBuild(manifest.buildId, manifest.files, this.#blobs);
    });
  }

  #serially<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#queue.then(operation, operation);
    this.#queue = result.catch(() => undefined);
    return result;
  }

  async #evict(pinned: ReadonlySet<UiBuildId>): Promise<void> {
    const records: BuildRecord[] = [];
    for (const name of await readdir(this.#builds).catch(() => [] as string[])) {
      const buildId = UiBuildIdSchema.safeParse(name.replace(/\.json$/u, ""));
      const record =
        buildId.success && name.endsWith(".json") ? await this.#record(buildId.data) : null;
      if (record) records.push(record);
      else await rm(path.join(this.#builds, name), { force: true, recursive: true });
    }
    records.sort((a, b) => b.usedAt - a.usedAt);
    const kept = records.filter(
      (record, index) => index < this.#keepBuilds || pinned.has(record.buildId),
    );
    for (const record of records)
      if (!kept.includes(record))
        await rm(path.join(this.#builds, `${record.buildId}.json`), { force: true });
    const referenced = new Set(kept.flatMap((record) => record.files.map((file) => file.sha256)));
    for (const name of await readdir(this.#blobs).catch(() => [] as string[]))
      if (!referenced.has(name))
        await rm(path.join(this.#blobs, name), { force: true, recursive: true });
  }

  async #record(buildId: UiBuildId): Promise<BuildRecord | null> {
    try {
      const record = BuildRecordSchema.parse(
        JSON.parse(await readFile(path.join(this.#builds, `${buildId}.json`), "utf8")),
      );
      return record.buildId === buildId ? record : null;
    } catch {
      return null;
    }
  }

  async #writeRecord(record: BuildRecord): Promise<void> {
    await mkdir(this.#builds, { recursive: true, mode: 0o700 });
    await atomicWrite(path.join(this.#builds, `${record.buildId}.json`), JSON.stringify(record));
  }

  async #verified(files: readonly UiBuildFile[]): Promise<boolean> {
    const unique = [...new Map(files.map((file) => [file.sha256, file])).values()];
    let next = 0;
    let valid = true;
    const worker = async () => {
      while (next < unique.length) {
        const file = unique[next++]!;
        if (!(await this.#hasBlob(file))) valid = false;
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(this.#concurrency, unique.length) }, () => worker()),
    );
    return valid;
  }

  /**
   * Whether `file`'s blob is on disk with the expected size and sha256; removes any
   * mismatched blob so the next fetch replaces it.
   */
  async #hasBlob(file: UiBuildFile): Promise<boolean> {
    const blob = path.join(this.#blobs, file.sha256);
    let metadata;
    try {
      metadata = await stat(blob);
    } catch {
      return false;
    }
    if (!metadata.isFile()) return false;
    if (
      metadata.size === file.sizeBytes &&
      (await sha256Of(blob).catch(() => null)) === file.sha256
    )
      return true;
    await rm(blob, { force: true });
    return false;
  }
}

async function sha256Of(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

async function atomicWrite(target: string, data: Uint8Array | string): Promise<void> {
  const temporary = `${target}.${randomUUID()}.partial`;
  try {
    await writeFile(temporary, data, { mode: 0o600 });
    await rename(temporary, target);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}
