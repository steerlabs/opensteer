import type { ListingPrivateFilesystem } from "@opensteer/client/connections";

/**
 * `expo-file-system`'s `File`, as this adapter needs it. Named locally so the
 * module stays pure TypeScript: the concrete class arrives from the app root,
 * and the tests pass an in-memory one.
 */
export interface DocumentFile {
  readonly exists: boolean;
  readonly uri: string;
  readonly size: number;
  textSync(): string;
  bytes(): Promise<Uint8Array>;
  create(options?: { readonly intermediates?: boolean; readonly overwrite?: boolean }): void;
  delete(): void;
  writeSync(content: string | Uint8Array): void;
}

type AtomicTextFile = Pick<DocumentFile, "exists" | "size" | "textSync" | "create" | "writeSync">;

export interface DocumentDirectory {
  readonly exists: boolean;
  readonly uri: string;
  create(options?: { readonly idempotent?: boolean; readonly intermediates?: boolean }): void;
}

export interface DocumentFilesystem {
  /** The application's private storage root, as a `file://` URI. */
  readonly root: string;
  listDirectory(uri: string): Promise<readonly string[]>;
  directory(uri: string): DocumentDirectory;
  file(uri: string): DocumentFile;
  /**
   * Moves `sourceUri` onto `targetUri`. It sits here rather than on the file
   * because the platform's own move takes its own file type, and this adapter
   * never hands the platform an object it did not make.
   *
   * `targetUri` must not exist. Expo's move deletes an existing destination
   * before it renames — on iOS `removeItem` then `moveItem`, on Android
   * `deleteRecursively` then `renameTo` — so only a move onto free ground is
   * the single atomic rename this adapter's journal depends on.
   */
  replace(sourceUri: string, targetUri: string): void;
}

/**
 * Android's persistent filesDir is outside the SecureStore plugin's shared-preferences-only
 * backup and transfer rules. On iOS the native bridge marks an Application Support subtree.
 * If it cannot set that attribute, leave checkpointing unavailable for this launch.
 */
export function checkpointRoot(
  platform: "android" | "ios",
  documents: string,
  prepareIosRoot: () => string,
): string | null {
  if (platform === "android") return `${documents.replace(/\/$/u, "")}/checkpoints`;
  try {
    return prepareIosRoot().replace(/\/$/u, "");
  } catch {
    return null;
  }
}

/**
 * How many times a path is percent-decoded before it is judged. The platform
 * decodes a `file://` URI once; decoding until the string stops changing is
 * strictly stricter, and the only names this application writes are fixed
 * literals, so nothing legitimate is refused by the extra passes.
 */
const maximumDecodePasses = 4;

const stagedUri = (uri: string): string => `${uri}.new`;
const supersededUri = (uri: string): string => `${uri}.old`;

/** Expo may wrap the native error and expose only its description. */
export function isMissingDocument(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const code = Reflect.get(error, "code");
  if (
    code === "ENOENT" ||
    code === "NSFileReadNoSuchFileError" ||
    (code === 260 && Reflect.get(error, "domain") === "NSCocoaErrorDomain")
  )
    return true;
  const message = Reflect.get(error, "message");
  return (
    typeof message === "string" &&
    /\b(?:ENOENT|NSFileReadNoSuchFileError)\b|\bno such file\b|doesn[’']t exist[.!]?(?:\n|$)|does not exist[.!]?(?:\n|$)/iu.test(
      message,
    )
  );
}

/**
 * `PrivateFilesystem` over one private directory.
 *
 * The phone's guarantee is the sandbox: nothing outside this application can
 * read the directory, and nothing inside this adapter opens a path outside it —
 * every path is decoded and judged against the root before any Expo object is
 * constructed from it, so a caller cannot reach the bundle or another app's
 * container through a stored value.
 *
 * `expo-file-system` (SDK 57) has no primitive that renames over an existing
 * file: `move` with `overwrite` deletes the destination first, and `rename`
 * fails outright when the destination is there. So a replacement is journalled.
 * A write stages `name.new`, moves `name` aside to `name.old`, moves
 * `name.new` onto the now-free `name`, and deletes `name.old`; each move lands
 * on a path that does not exist, which is exactly the case where the platform's
 * move is one rename. A reader that finds `name` missing recovers from the
 * journal: `name.old` is the commit marker, so with it present `name.new` wins
 * and without it `name.old` is restored; a staged file with no marker is the
 * interrupted first write of a file that never existed and is discarded.
 */
export function createDocumentPrivateFilesystem(
  filesystem: DocumentFilesystem,
): ListingPrivateFilesystem & { atomicTextFile(path: string): AtomicTextFile } {
  const root = filesystem.root.endsWith("/") ? filesystem.root : `${filesystem.root}/`;
  const decodedRoot = fullyDecoded(root);

  const outside = (): Error =>
    new Error("This path is outside the application's private directory.");

  const within = (path: string): string => {
    if (!path.startsWith(root) || path.length === root.length) throw outside();
    const decoded = fullyDecoded(path);
    if (!decoded.startsWith(decodedRoot)) throw outside();
    const relative = decoded.slice(decodedRoot.length);
    // An empty segment is a leading slash or a doubled one, which is how an
    // absolute path is spelled inside a relative remainder; `.` and `..` are
    // the traversal itself. None of them is a name this application writes.
    for (const segment of relative.split("/")) {
      if (segment === "" || segment === "." || segment === "..") throw outside();
    }
    return path;
  };

  const parentOf = (path: string): string => path.slice(0, path.lastIndexOf("/"));
  const exists = (file: DocumentFile) => file.exists;

  const remove = (uri: string): void => {
    const file = filesystem.file(uri);
    if (file.exists) file.delete();
  };

  const finishJournal = (uri: string, committed: boolean, useStaged: boolean): boolean => {
    if (!committed) {
      remove(stagedUri(uri));
      return false;
    }
    filesystem.replace(useStaged ? stagedUri(uri) : supersededUri(uri), uri);
    if (useStaged) remove(supersededUri(uri));
    return true;
  };

  /**
   * Brings `uri` back to a settled state after an interrupted write, and says
   * whether anything is there. Total: a path with no file and no journal is an
   * ordinary missing file.
   *
   * `name.old` is the commit marker. It exists only once `name.new` was written
   * whole and `name` was moved out of the way, so a staged file without it is
   * the interrupted first write of a file that never existed — discarded,
   * because publishing half a document is worse than not creating it.
   */
  const settle = (uri: string, available = exists): boolean => {
    if (available(filesystem.file(uri))) {
      remove(stagedUri(uri));
      remove(supersededUri(uri));
      return true;
    }
    const committed = available(filesystem.file(supersededUri(uri)));
    return finishJournal(uri, committed, committed && available(filesystem.file(stagedUri(uri))));
  };

  const readBytes = async (file: DocumentFile): Promise<Uint8Array | null> => {
    try {
      return await file.bytes();
    } catch (error) {
      if (isMissingDocument(error)) return null;
      throw error;
    }
  };

  const present = async (file: DocumentFile) => file.exists || (await readBytes(file)) !== null;

  // Called after an actual read reported absence. An unreadable journal can still hold
  // committed data, so establish whether its files exist before touching them.
  const recoverMissing = async (uri: string): Promise<boolean> => {
    const committed = await present(filesystem.file(supersededUri(uri)));
    const useStaged = committed && (await present(filesystem.file(stagedUri(uri))));
    if (filesystem.file(uri).exists) return settle(uri);
    return finishJournal(uri, committed, useStaged);
  };

  // A protected file can report exists=false. Only a missing-file error means it is absent.
  const presentSync = (file: DocumentFile): boolean => {
    if (file.exists) return true;
    try {
      file.textSync();
      return true;
    } catch (error) {
      if (isMissingDocument(error)) return false;
      throw error;
    }
  };

  const writeAtomic = (path: string, content: string | Uint8Array, available = exists) => {
    const uri = within(path);
    filesystem.directory(parentOf(uri)).create({ idempotent: true, intermediates: true });
    // Finish an interrupted write before staging anything over it.
    settle(uri, available);
    const staged = filesystem.file(stagedUri(uri));
    staged.create({ overwrite: true });
    staged.writeSync(content);
    if (available(filesystem.file(uri))) filesystem.replace(uri, supersededUri(uri));
    filesystem.replace(stagedUri(uri), uri);
    remove(supersededUri(uri));
  };

  return {
    root,

    // Preferences read the size before the text and need to know immediately if a save fails.
    atomicTextFile(path) {
      const uri = within(path);
      const current = () => {
        settle(uri, presentSync);
        return filesystem.file(uri);
      };
      return {
        get exists() {
          return current().exists;
        },
        get size() {
          return current().size;
        },
        textSync: () => current().textSync(),
        create: (options) => current().create(options),
        writeSync: (content) => writeAtomic(uri, content, presentSync),
      };
    },

    async directoryEmpty(path): Promise<boolean> {
      const directory = filesystem.directory(within(path));
      return !directory.exists || (await filesystem.listDirectory(path)).length === 0;
    },

    async ensureDirectory(path): Promise<void> {
      filesystem.directory(within(path)).create({ idempotent: true, intermediates: true });
    },

    async listFiles(path): Promise<readonly string[]> {
      if (path === root) return filesystem.listDirectory(root);
      try {
        return await filesystem.listDirectory(within(path));
      } catch (error) {
        if (isMissingDocument(error)) return [];
        throw error;
      }
    },

    async fileExists(path): Promise<boolean> {
      const uri = within(path);
      const file = filesystem.file(uri);
      if (file.exists) return settle(uri);
      return (await readBytes(file)) !== null || (await recoverMissing(uri));
    },

    async readFile(path, maxBytes): Promise<Uint8Array | null> {
      const uri = within(path);
      const file = filesystem.file(uri);
      if (file.exists) settle(uri);
      let bytes = await readBytes(file);
      if (bytes === null && (await recoverMissing(uri))) bytes = await readBytes(file);
      if (bytes === null) return null;
      if (bytes.byteLength > maxBytes) {
        throw new Error("This private file exceeds its size limit.");
      }
      return bytes;
    },

    async removeFile(path): Promise<boolean> {
      const uri = within(path);
      // Verify journal absence before deleting the target: an unreadable `.old` or `.new`
      // must fail deletion rather than surviving to restore the file once access returns.
      const removeJournal = async (journalUri: string): Promise<void> => {
        const journal = filesystem.file(journalUri);
        if (await present(journal)) journal.delete();
      };
      const file = filesystem.file(uri);
      const existed = file.exists
        ? true
        : (await readBytes(file)) !== null || (await recoverMissing(uri));
      await removeJournal(stagedUri(uri));
      await removeJournal(supersededUri(uri));
      if (existed) file.delete();
      return existed;
    },

    async writeFileAtomic(path, content): Promise<void> {
      writeAtomic(path, content);
    },

    async writeFileExclusive(path, content): Promise<void> {
      const uri = within(path);
      filesystem.directory(parentOf(uri)).create({ idempotent: true, intermediates: true });
      // A half-written claim is still a claim: recovering first means an
      // interrupted write cannot be mistaken for free ground.
      settle(uri);
      const file = filesystem.file(uri);
      // `create` without `overwrite` is the exclusion: it fails when something
      // is already there, which is what makes this a claim rather than a write.
      file.create();
      file.writeSync(content);
    },
  };
}

/**
 * Percent-decodes until the string stops changing. A path the platform would
 * refuse to decode is not a path this application wrote, so it is refused here
 * rather than handed on.
 */
function fullyDecoded(path: string): string {
  let current = path;
  for (let pass = 0; pass < maximumDecodePasses; pass += 1) {
    let next: string;
    try {
      next = decodeURIComponent(current);
    } catch {
      throw new Error("This path is outside the application's private directory.");
    }
    if (next === current) return current;
    current = next;
  }
  throw new Error("This path is outside the application's private directory.");
}
