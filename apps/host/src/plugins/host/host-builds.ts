/**
 * Plugin builds and the sources they were compiled from, as files named by the SHA-256 of their
 * bytes under the plugin host's directory. The worker reads `builds/<digest>.js` itself (and checks
 * the digest again); the Home keeps `sources/<digest>.json` to export or rebuild a version.
 */
import { createHash } from "node:crypto";
import { readdir, rm, stat, utimes } from "node:fs/promises";
import { join } from "node:path";
import type { PluginHostStore } from "@opensteer/database";
import { compile, limits, type Compile } from "@opensteer/plugin-host/protocol";
import {
  createPrivateFileAtomically,
  privateFileTemporaryTarget,
  replacePrivateFileAtomically,
  securePrivateDirectory,
} from "@opensteer/shared/atomicPrivateFile";
import { canonicalJson } from "@opensteer/shared/canonicalJson";
import { isNodeError } from "@opensteer/shared/nodeError";
import { readBoundedRegularFile } from "@opensteer/shared/privateFiles";
import { archivedTreeDeletions } from "../../transfer/archived-tree-deletions.js";

/** What a build was compiled from: exactly the compile request, so it can be compiled again. */
export type HostSource = Compile;

const digestPattern = /^[0-9a-f]{64}$/u;
/** The registry's plugin ids: safe as file names, and nothing else is. */
const pluginIdPattern = /^app_[0-9A-Za-z-]{1,100}$/u;
/** A build compiled for a version not yet committed is younger than this and kept. */
const gcGraceMs = 10 * 60 * 1_000;
/** A source snapshot holds the source and its encoding; base64 grows binary files by a third. */
const sourceMaximumBytes = 2 * limits.sourceBytes;

const sha256 = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");

function checked(digest: string) {
  if (!digestPattern.test(digest)) throw new Error("A plugin build digest is 64 lowercase hex");
  return digest;
}

export class HostBuildFiles {
  readonly builds: string;
  readonly sources: string;
  readonly prepared: string;

  /** `directory` is the plugin host's own: `<data>/plugins/host`. */
  constructor(directory: string) {
    this.builds = join(directory, "builds");
    this.sources = join(directory, "sources");
    this.prepared = join(directory, "prepared");
  }

  buildPath(digest: string): string {
    return join(this.builds, `${checked(digest)}.js`);
  }

  sourcePath(digest: string): string {
    return join(this.sources, `${checked(digest)}.json`);
  }

  /** Stores a compiled bundle under its digest, which must be the digest of its bytes. */
  async putBuild(digest: string, bundle: string): Promise<void> {
    if (sha256(bundle) !== checked(digest))
      throw new Error("The plugin build does not match its digest");
    if (Buffer.byteLength(bundle) > limits.bundleBytes)
      throw new Error("The plugin build is too large");
    await this.#put(this.builds, digest, this.buildPath(digest), bundle, limits.bundleBytes);
  }

  /** The bundle stored under `digest`, or null when it is missing or its bytes do not match. */
  async readBuild(digest: string): Promise<string | null> {
    return (
      (await this.#read(this.buildPath(digest), digest, limits.bundleBytes))?.toString("utf8") ??
      null
    );
  }

  /** Stores a source snapshot and answers its digest: SHA-256 of its canonical JSON. */
  async putSource(source: HostSource): Promise<string> {
    const text = canonicalJson(compile.parse(source));
    if (Buffer.byteLength(text) > sourceMaximumBytes)
      throw new Error("The plugin source is too large");
    const digest = sha256(text);
    await this.#put(this.sources, digest, this.sourcePath(digest), text, sourceMaximumBytes);
    return digest;
  }

  async readSource(digest: string): Promise<HostSource | null> {
    const bytes = await this.#read(this.sourcePath(digest), digest, sourceMaximumBytes);
    return bytes ? compile.parse(JSON.parse(bytes.toString("utf8"))) : null;
  }

  /**
   * Notes that the host is about to hold data for a plugin no committed version names yet. A Home
   * that stops before the version commits leaves the note, and the host's next start deletes that
   * data unless a version came to name it.
   */
  async markPrepared(pluginId: string): Promise<void> {
    await securePrivateDirectory(this.prepared);
    await replacePrivateFileAtomically(this.#preparedPath(pluginId), `${pluginId}\n`);
  }

  /** The plugins with a note from `markPrepared` still standing. */
  async preparedPlugins(): Promise<readonly string[]> {
    const names = await readdir(this.prepared).catch((error: unknown) => {
      if (isNodeError(error) && error.code === "ENOENT") return [];
      throw error;
    });
    return names.filter((name) => pluginIdPattern.test(name)).sort();
  }

  async clearPrepared(pluginId: string): Promise<void> {
    await rm(this.#preparedPath(pluginId), { force: true });
  }

  #preparedPath(pluginId: string) {
    if (!pluginIdPattern.test(pluginId)) throw new Error("Not a plugin id");
    return join(this.prepared, pluginId);
  }

  /**
   * Forgets builds no version or listing names any more, then deletes the files no kept version
   * names. A file younger than the grace belongs to a build whose version is still being
   * committed, and stays. Deletions wait for a running export, which may name these files.
   * Where the host never started there is nothing to collect, and the store is not asked: the
   * host makes `builds` when it starts, and a build is recorded only once the host prepared it.
   */
  async collectGarbage(
    store: Pick<PluginHostStore, "referencedDigests" | "deleteUnreferencedBuilds">,
    graceMs = gcGraceMs,
  ): Promise<void> {
    const started = await stat(this.builds).then(
      () => true,
      (error: unknown) => {
        if (isNodeError(error) && error.code === "ENOENT") return false;
        throw error;
      },
    );
    if (!started) return;
    const cutoff = Date.now() - graceMs;
    await store.deleteUnreferencedBuilds(new Date(cutoff));
    const referenced = await store.referencedDigests();
    await this.#sweep(this.builds, ".js", new Set(referenced.builds), cutoff);
    await this.#sweep(this.sources, ".json", new Set(referenced.sources), cutoff);
  }

  async #put(
    directory: string,
    digest: string,
    path: string,
    content: string,
    maximumBytes: number,
  ) {
    await securePrivateDirectory(directory);
    // The same bytes again count as new: a version committed next must find them past the grace.
    if (await this.#read(path, digest, maximumBytes)) {
      const now = new Date();
      await utimes(path, now, now);
      return;
    }
    // A file whose bytes no longer match its name is replaced, never trusted.
    await archivedTreeDeletions.delete(() => rm(path, { force: true }));
    await createPrivateFileAtomically(path, content);
  }

  async #read(path: string, digest: string, maximumBytes: number): Promise<Buffer | null> {
    const invalid = new Error("The stored plugin file is invalid");
    let bytes: Buffer | null;
    try {
      bytes = await readBoundedRegularFile(path, maximumBytes, {
        missing: "null",
        invalidFileError: () => invalid,
        changedError: () => invalid,
        sizeError: () => invalid,
      });
    } catch (error) {
      // Not a regular file of a possible size, or replaced while read: not these bytes.
      if (error === invalid) return null;
      throw error;
    }
    return bytes && sha256(bytes) === digest ? bytes : null;
  }

  async #sweep(directory: string, suffix: string, kept: ReadonlySet<string>, cutoff: number) {
    const names = await readdir(directory).catch(() => []);
    for (const name of names) {
      const digest = name.endsWith(suffix) ? name.slice(0, -suffix.length) : undefined;
      const committed = digest !== undefined && digestPattern.test(digest);
      // A temporary file is a write that never finished; a younger one may still be finishing.
      if (committed ? kept.has(digest) : privateFileTemporaryTarget(name) === undefined) continue;
      const path = join(directory, name);
      const info = await stat(path).catch(() => null);
      if (!info || info.mtimeMs > cutoff) continue;
      if (committed) await archivedTreeDeletions.delete(() => rm(path, { force: true }));
      else await rm(path, { force: true });
    }
  }
}
