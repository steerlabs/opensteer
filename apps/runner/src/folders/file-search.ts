import { execFile } from "node:child_process";
import type { Dirent } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import type { FileSearchResult, FoundFile } from "@opensteer/protocol";
import { normalizeSearchText, scoreSearchToken } from "@opensteer/shared/searchScore";

const run = promisify(execFile);

/** Long enough for one mention to be typed against one reading of the folder. */
const indexLifetimeMs = 20_000;
const indexedFolders = 4;
const maxEntries = 200_000;
const walkBudgetMs = 5_000;
const maxResults = 20;
/** Keeps live checks bounded on slow storage and leaves libuv worker threads free for other I/O. */
const statBatchSize = 2;
const statBudgetMs = 2_000;
const maxStatChecks = 4_000;
const gitDeletedTimeoutMs = 3_000;

/** Folders of generated files, for a folder Git does not list. */
const generatedFolders = new Set([
  ".git",
  ".hg",
  ".svn",
  ".next",
  ".venv",
  "__pycache__",
  "DerivedData",
  "node_modules",
  "Pods",
]);

/** macOS asks the person before an app reads these, and typing `@` is no reason to ask. */
const protectedHomeFolders = new Set([
  "Desktop",
  "Documents",
  "Downloads",
  "Library",
  "Movies",
  "Music",
  "Pictures",
]);

interface IndexedEntry extends FoundFile {
  readonly depth: number;
  readonly name: string;
  readonly search: string;
}
interface FolderIndex {
  readonly entries: readonly IndexedEntry[];
  readonly incomplete: boolean;
}

/** Finds files and folders of a task's folder by name, as a person types one after `@`. */
export class FileSearch {
  readonly #indexes = new Map<
    string,
    { readonly at: number; readonly index: Promise<FolderIndex> }
  >();

  async find(root: string, query: string, signal: AbortSignal): Promise<FileSearchResult> {
    const { entries, incomplete } = await this.#index(root);
    signal.throwIfAborted();
    const found: FoundFile[] = [];
    // Git lists a file its working tree no longer has, and a submodule as if it were a file.
    // Verify ranked candidates in small fixed batches under a time and check budget so slow
    // post-cache deletions return verified early hits instead of stalling the picker or libuv pool.
    const matches = ranked(entries, query);
    const deadline = Date.now() + statBudgetMs;
    let truncated = false;
    for (
      let offset = 0;
      offset < matches.length && found.length < maxResults;
      offset += statBatchSize
    ) {
      if (offset > 0 && (offset >= maxStatChecks || Date.now() >= deadline)) {
        truncated = true;
        break;
      }
      const checked = await Promise.all(
        matches
          .slice(offset, offset + statBatchSize)
          .map(async ({ path }): Promise<FoundFile | null> => {
            const stats = await lstat(join(root, path)).catch(() => null);
            return stats ? { kind: stats.isDirectory() ? "directory" : "file", path } : null;
          }),
      );
      signal.throwIfAborted();
      for (const file of checked) {
        if (!file) continue;
        found.push(file);
        if (found.length === maxResults) break;
      }
    }
    return { entries: found, incomplete: incomplete || truncated };
  }

  #index(root: string): Promise<FolderIndex> {
    const held = this.#indexes.get(root);
    if (held && Date.now() - held.at < indexLifetimeMs) return held.index;
    const index = readFolder(root);
    this.#indexes.delete(root);
    this.#indexes.set(root, { at: Date.now(), index });
    if (this.#indexes.size > indexedFolders)
      this.#indexes.delete(this.#indexes.keys().next().value!);
    index.catch(() => {
      if (this.#indexes.get(root)?.index === index) this.#indexes.delete(root);
    });
    return index;
  }
}

function ranked(entries: readonly IndexedEntry[], query: string): readonly IndexedEntry[] {
  const wanted = normalizeSearchText(query).replace(/^(?:\.?\/)+/u, "");
  if (!wanted)
    return entries
      .filter(({ depth }) => depth === 1)
      .toSorted(
        (a, b) =>
          Number(a.name.startsWith(".")) - Number(b.name.startsWith(".")) ||
          Number(b.kind === "directory") - Number(a.kind === "directory") ||
          a.path.localeCompare(b.path),
      );
  const scored: { readonly entry: IndexedEntry; readonly score: number }[] = [];
  for (const entry of entries) {
    const byName = wanted.includes("/") ? null : scoreSearchToken(entry.name, wanted, 0, true);
    const byPath = scoreSearchToken(entry.search, wanted, 10, true);
    const score = Math.min(byName ?? Infinity, byPath ?? Infinity);
    if (score < Infinity) scored.push({ entry, score });
  }
  return scored
    .sort(
      (a, b) =>
        a.score - b.score ||
        a.entry.depth - b.entry.depth ||
        a.entry.path.length - b.entry.path.length ||
        (a.entry.path < b.entry.path ? -1 : 1),
    )
    .map(({ entry }) => entry);
}

async function readFolder(root: string): Promise<FolderIndex> {
  const listed = (await gitFiles(root)) ?? (await walk(root));
  const kinds = new Map<string, FoundFile["kind"]>();
  for (const { kind, path } of listed.entries) {
    // A name with a line break or an escape in it cannot be written into a message.
    if (/\p{Cc}/u.test(path)) continue;
    kinds.set(path, kind);
    for (let at = path.lastIndexOf("/"); at > 0; at = path.lastIndexOf("/", at - 1)) {
      const parent = path.slice(0, at);
      if (kinds.has(parent)) break;
      kinds.set(parent, "directory");
    }
  }
  return {
    entries: [...kinds].map(([path, kind]) => ({
      depth: path.split("/").length,
      kind,
      name: normalizeSearchText(path.slice(path.lastIndexOf("/") + 1)),
      path,
      search: normalizeSearchText(path),
    })),
    incomplete: listed.incomplete,
  };
}

interface Listing {
  readonly entries: readonly FoundFile[];
  readonly incomplete: boolean;
}

/** What Git tracks or would track, so ignored files stay out; null outside a repository. */
async function gitFiles(root: string): Promise<Listing | null> {
  // A Mac without Git offers to install it when `git` runs, so a folder in no repository never asks.
  if (!(await inRepository(root))) return null;
  const gitOptions = {
    cwd: root,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  };
  try {
    const [listed, deleted] = await Promise.all([
      run(
        "git",
        // The repository's own monitor program never runs because someone typed `@`.
        ["-c", "core.fsmonitor=false", "ls-files", "-z", "-c", "-o", "--exclude-standard"],
        { ...gitOptions, timeout: 15_000 },
      ),
      run("git", ["-c", "core.fsmonitor=false", "ls-files", "-z", "-d"], {
        ...gitOptions,
        timeout: gitDeletedTimeoutMs,
      }).catch(() => null),
    ]);
    const paths = new Set(listed.stdout.split("\0").filter(Boolean));
    if (paths.size === 0) return null;
    if (deleted) {
      for (const path of deleted.stdout.split("\0")) {
        if (path) paths.delete(path);
      }
    }
    return {
      entries: [...paths].slice(0, maxEntries).map((path) => ({ kind: "file", path })),
      incomplete: paths.size > maxEntries,
    };
  } catch {
    return null;
  }
}

async function inRepository(root: string): Promise<boolean> {
  for (let folder = root; ; folder = dirname(folder)) {
    if (await lstat(join(folder, ".git")).catch(() => null)) return true;
    if (dirname(folder) === folder) return false;
  }
}

/** Nearest folders first, so what is left out of a very large one is what lies deepest. */
async function walk(root: string): Promise<Listing> {
  const until = Date.now() + walkBudgetMs;
  const home = homedir();
  const entries: FoundFile[] = [];
  const folders = [""];
  for (const folder of folders) {
    if (entries.length >= maxEntries || Date.now() > until) return { entries, incomplete: true };
    const directory = join(root, folder);
    const children: Dirent[] = await readdir(directory, { withFileTypes: true }).catch(() => []);
    for (const child of children) {
      const path = folder ? `${folder}/${child.name}` : child.name;
      const isFolder = child.isDirectory();
      if (isFolder && generatedFolders.has(child.name)) continue;
      entries.push({ kind: isFolder ? "directory" : "file", path });
      if (isFolder && !(directory === home && protectedHomeFolders.has(child.name)))
        folders.push(path);
    }
  }
  return { entries, incomplete: false };
}
