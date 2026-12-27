import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { nodeErrorCode } from "./nodeError.js";
import { noFollowFlag, readBounded } from "./privateFiles.js";
import {
  folderAt,
  SystemFolderStop,
  systemFolderPlace,
  type SystemFolderEntry,
  type SystemFolderPlace,
} from "./systemFolderTrust.js";

/**
 * What IT installed in the System folder, read whole. `files` and `secrets` go to
 * `parseCompanyFolder` in core, which says what they mean; an `unusable` folder means nothing.
 */
export type SystemFolderContent =
  | { readonly kind: "none" }
  /** `problem` is a finished sentence for the person. `strangers`: see `ofAdministrators`. */
  | {
      readonly kind: "unusable";
      readonly problem: string;
      readonly strangers?: true;
      /** Another look in seconds may find it right (`SystemFolderStop`). */
      readonly passing?: true;
    }
  | {
      readonly kind: "files";
      /** Of the files alone, as a company's server counts it: another secret does not change it. */
      readonly revision: string;
      readonly files: Readonly<Record<string, string>>;
      /** By name, each as its file has it. */
      readonly secrets: Readonly<Record<string, string>>;
    };

const none: SystemFolderContent = { kind: "none" };

/**
 * What the folder says to one that knows of no company. On Windows any login may make it, and one
 * that no administrator made is none there, so that nobody stops other people's work with it.
 */
export const ofAdministrators = (content: SystemFolderContent): SystemFolderContent =>
  content.kind === "unusable" && content.strangers ? none : content;

const mostFiles = 1_000;
const mostBytes = 16 * 1024 * 1024;

/** Changes with an entry's content, owner, mode or access list, and when another takes its place. */
const stampOf = ({ path, info }: SystemFolderEntry) =>
  [path, info.ino, info.mode, info.uid, info.size, info.mtimeNs, info.ctimeNs].join("\0");

/**
 * The one reader of the System folder: the desktop asks it before it starts anything, the Host
 * while it runs. Every entry must be an administrator's alone as it is opened, and the first that
 * is not makes the whole folder unusable.
 */
export class SystemFolder {
  readonly #place: SystemFolderPlace;
  #stamps: string | undefined;
  #content: SystemFolderContent = none;

  constructor(place: SystemFolderPlace = systemFolderPlace()) {
    this.#place = place;
  }

  /**
   * The folder now: the same object while nothing in it changed. Without a folder this is one
   * look at its place; with one, a look at each entry.
   */
  async read(): Promise<SystemFolderContent> {
    try {
      const root = await this.#place.directory();
      const folder = await folderAt(root);
      if (!folder) {
        this.#stamps = undefined;
        return (this.#content = none);
      }
      for (let attempt = 0; ; attempt += 1) {
        const entries = await this.#entries(root, folder);
        const stamps = entries.map(stampOf).join("\n");
        if (stamps === this.#stamps) return this.#content;
        const content = await this.#files(root, entries);
        // Read whole or not at all: nothing moved between the first look and the last.
        const after = await folderAt(root);
        if (after && (await this.#entries(root, after)).map(stampOf).join("\n") === stamps) {
          this.#stamps = stamps;
          return (this.#content = content);
        }
        if (attempt === 2) throw new SystemFolderStop("changing");
      }
    } catch (error) {
      const code = nodeErrorCode(error);
      const { message, passing, strangers } =
        error instanceof SystemFolderStop
          ? error
          : new SystemFolderStop(
              code === "ELOOP" || code === "ENOTDIR"
                ? "replaced"
                : // Windows lets nobody read a file while it is copied into place.
                  code === "ENOENT" || code === "EBUSY"
                  ? "changing"
                  : "unreadable",
            );
      this.#stamps = undefined;
      const content: SystemFolderContent = {
        kind: "unusable",
        problem: message,
        ...(strangers && { strangers }),
        ...(passing && { passing }),
      };
      return isDeepStrictEqual(content, this.#content) ? this.#content : (this.#content = content);
    }
  }

  /** Every entry, the folder it is in included, each an administrator's alone. */
  async #entries(root: string, folder: BigIntStats): Promise<SystemFolderEntry[]> {
    const above = dirname(root);
    const parent = await lstat(above, { bigint: true });
    const { controlled, strangers } = await this.#place.access(
      { path: above, info: parent },
      { path: root, info: folder },
    );
    if (strangers) throw new SystemFolderStop("changeable", true);
    if (!parent.isDirectory() || !folder.isDirectory()) throw new SystemFolderStop("replaced");
    if (!controlled) throw new SystemFolderStop("changeable");
    const entries: SystemFolderEntry[] = [
      { path: "..", info: parent },
      { path: "", info: folder },
    ];
    const walk = async (directory: string): Promise<void> => {
      for (const name of (await readdir(join(root, directory))).sort()) {
        const path = directory ? `${directory}/${name}` : name;
        const info = await lstat(join(root, path), { bigint: true });
        if (info.isSymbolicLink() || !(info.isFile() || info.isDirectory()))
          throw new SystemFolderStop("replaced");
        if (!this.#place.rule(info)) throw new SystemFolderStop("changeable");
        entries.push({ path, info });
        if (entries.length > mostFiles * 2) throw new SystemFolderStop("large");
        if (info.isDirectory()) await walk(path);
      }
    };
    await walk("");
    const inside = entries.slice(2).map(({ path, info }) => ({ path: join(root, path), info }));
    if (inside.length > 0 && (await this.#place.controlled?.(inside)) === false)
      throw new SystemFolderStop("changeable");
    return entries;
  }

  async #files(root: string, entries: readonly SystemFolderEntry[]): Promise<SystemFolderContent> {
    const files: Record<string, string> = {};
    const secrets: Record<string, string> = {};
    let bytes = 0;
    // Finder and editors leave files whose names start with a dot, and Explorer two of its own.
    // They say nothing.
    const own = entries.filter(
      ({ path, info }) =>
        info.isFile() && !/(?:^|\/)(?:\.|(?:desktop\.ini|thumbs\.db)$)/iu.test(path),
    );
    if (own.length > mostFiles) throw new SystemFolderStop("large");
    // Made ahead of what goes into it, or emptied to take it away: it says nothing, as none does.
    if (own.length === 0) return none;
    for (const { path } of own) {
      // What a newer version may read is named, so that a lock is seen not to be alone.
      if (!/^(?:settings\.json|AGENTS\.md|(?:skills|plugins|secrets)\/.+)$/su.test(path)) {
        files[path] = "";
        continue;
      }
      const text = await this.#text(join(root, path), mostBytes - bytes);
      bytes += Buffer.byteLength(text);
      const [, secret] = /^secrets\/(.+)$/su.exec(path) ?? [];
      if (secret) secrets[secret] = text;
      else files[path] = text;
    }
    const hash = createHash("sha256");
    for (const path of Object.keys(files).sort())
      hash.update(JSON.stringify([path, files[path]]) + "\n");
    return { kind: "files", revision: hash.digest("hex"), files, secrets };
  }

  async #text(path: string, maximum: number): Promise<string> {
    const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | noFollowFlag());
    try {
      const info = await handle.stat({ bigint: true });
      if (!info.isFile()) throw new SystemFolderStop("replaced");
      if (!this.#place.rule(info)) throw new SystemFolderStop("changeable");
      const bytes = await readBounded(handle, maximum, () => new SystemFolderStop("large"));
      try {
        const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
        if (!text.includes("\0")) return text;
      } catch {}
      throw new SystemFolderStop("text");
    } finally {
      await handle.close();
    }
  }
}
