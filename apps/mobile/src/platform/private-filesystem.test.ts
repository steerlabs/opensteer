import { clearBrowserPreferences } from "@opensteer/client/host";
import { describe, expect, it } from "vitest";
import { createBrowsingChoiceStorage } from "../client/browsing-choice-storage.js";
import { fileCheckpointStorage } from "../client/personal-checkpoint-files.js";
import {
  checkpointRoot,
  createDocumentPrivateFilesystem,
  type DocumentDirectory,
  type DocumentFile,
  type DocumentFilesystem,
} from "./private-filesystem.js";

const root = "file:///app/Documents/";

/**
 * `expo-file-system` without a disk, modelling exactly what the platform gives
 * and nothing stronger.
 *
 * `replace` is the crucial one: Expo's move with `overwrite` deletes the
 * destination and then renames into it, so a process that dies between the two
 * loses the destination outright. Modelling that is what makes the journal's
 * recovery paths provable — a single-step rename fake would prove nothing.
 *
 * `interrupt` is called before every mutating step with a label; a test that
 * throws from it stops the write exactly where a terminated app would.
 */
class MemoryDocumentFilesystem implements DocumentFilesystem {
  readonly root = root;
  readonly files = new Map<string, Uint8Array>();
  readonly directories = new Set<string>([root.slice(0, -1)]);
  interrupt: (step: string) => void = () => undefined;
  refused: (uri: string) => boolean = () => false;
  delayAsyncWrites = false;

  readonly directory = (uri: string): DocumentDirectory & { list(): unknown[] } => ({
    uri,
    exists: this.directories.has(uri),
    // Android Directory.list() can give an empty list even on a refused read.
    list: () =>
      this.refused(uri)
        ? []
        : [...this.files.keys()].filter((path) => path.startsWith(uri + "/")).map(this.file),
    create: () => {
      this.directories.add(uri);
    },
  });
  listDirectory = async (uri: string) => {
    if (this.refused(uri)) throw new Error("Cannot read directory");
    if (!this.directories.has(uri)) throw new Error("ENOENT");
    return [...this.files.keys()]
      .filter((path) => path.startsWith(`${uri}/`) && !path.slice(uri.length + 1).includes("/"))
      .map((path) => decodeURIComponent(path.slice(uri.length + 1)));
  };

  private contents(uri: string): Uint8Array {
    if (this.refused(uri)) throw new Error("You don’t have permission to view this file.");
    const bytes = this.files.get(uri);
    if (bytes === undefined) throw new Error(`${uri} does not exist.`);
    return bytes;
  }

  readonly file = (
    uri: string,
  ): DocumentFile & { write(content: string | Uint8Array): void | Promise<void> } => ({
    uri,
    exists: this.files.has(uri) && !this.refused(uri),
    size: this.files.get(uri)?.byteLength ?? 0,
    textSync: () => text(this.contents(uri)),
    bytes: async () => this.contents(uri),
    create: (options) => {
      if (this.files.has(uri) && options?.overwrite !== true) {
        throw new Error(`${uri} already exists.`);
      }
      this.interrupt(`create:${uri}`);
      this.files.set(uri, new Uint8Array());
    },
    delete: () => {
      this.interrupt(`delete:${uri}`);
      this.files.delete(uri);
    },
    write: (content) => {
      if (this.delayAsyncWrites) return new Promise<void>(() => undefined);
      return this.file(uri).writeSync(content);
    },
    writeSync: (content) => {
      this.interrupt(`write:${uri}`);
      this.files.set(
        uri,
        typeof content === "string" ? new TextEncoder().encode(content) : content,
      );
    },
  });

  replace(sourceUri: string, targetUri: string): void {
    const bytes = this.files.get(sourceUri);
    if (bytes === undefined) throw new Error(`${sourceUri} does not exist.`);
    this.interrupt(`replace:${sourceUri}`);
    // Delete-then-move, as the platform does it.
    this.files.delete(targetUri);
    this.files.set(targetUri, bytes);
    this.files.delete(sourceUri);
  }
}

const open = () => {
  const platform = new MemoryDocumentFilesystem();
  return { files: createDocumentPrivateFilesystem(platform), platform };
};

const catalog = `${root}opensteer/deployments.json`;
const text = (bytes: Uint8Array | null): string => new TextDecoder().decode(bytes ?? undefined);

/** Stops the write at `step`, the way a terminated process would. */
const dieAt = (platform: MemoryDocumentFilesystem, step: string): void => {
  platform.interrupt = (current) => {
    if (current === step) throw new Error("The operating system stopped this app.");
  };
};

describe("the phone's browsing choices", () => {
  const path = `${root}opensteer/browsing-choices.json`;
  const first = "opensteer.pinned.v1:dep:user:0";
  const second = "opensteer.pinned.v1:dep:user:1";
  const saved = { [first]: "plugin:trip" };
  const both = { ...saved, [second]: "plugin:maps" };
  const choices = (platform: MemoryDocumentFilesystem) =>
    createBrowsingChoiceStorage(createDocumentPrivateFilesystem(platform).atomicTextFile(path));

  it("clears only the signed-out Home's Favorites after an interrupted replacement", async () => {
    const { files, platform } = open();
    const other = { "opensteer.pinned.v1:other:user:0": "plugin:notes" };
    await files.writeFileAtomic(path, JSON.stringify({ ...saved, ...other }));
    dieAt(platform, `replace:${path}.new`);
    const updated = JSON.stringify({ ...both, ...other });
    await expect(files.writeFileAtomic(path, updated)).rejects.toThrow(/stopped/u);
    platform.interrupt = () => undefined;

    clearBrowserPreferences(choices(platform), { only: "dep" });
    expect([...platform.files.keys()]).toEqual([path]);
    expect(JSON.parse(text(platform.files.get(path)!))).toEqual(other);
    const reopened = choices(platform);
    expect(reopened.keys()).toEqual(Object.keys(other));
    expect(reopened.getItem(first)).toBeNull();
    expect(reopened.getItem(second)).toBeNull();
  });

  it("keeps the previous Favorites after an interrupted write and retries on the next edit", () => {
    const platform = new MemoryDocumentFilesystem();
    platform.files.set(path, new TextEncoder().encode(JSON.stringify(saved)));
    const before = choices(platform);
    platform.interrupt = (step) => {
      if (!step.startsWith("write:")) return;
      const partial = JSON.stringify(both).slice(0, 20);
      platform.files.set(step.slice("write:".length), new TextEncoder().encode(partial));
      throw new Error("Storage full");
    };
    before.setItem(second, "plugin:maps");
    expect(before.getItem(second)).toBe("plugin:maps");
    platform.interrupt = () => undefined;
    expect(choices(platform).getItem(first)).toBe("plugin:trip");
    expect(choices(platform).getItem(second)).toBeNull();
    const other = "opensteer.search-suggestions.v1:dep:user";
    before.setItem(other, "off");
    expect(JSON.parse(text(platform.files.get(path)!))).toEqual({ ...both, [other]: "off" });
    expect([...platform.files.keys()]).toEqual([path]);
  });

  it("keeps edits when the phone cannot create its first file", () => {
    const platform = new MemoryDocumentFilesystem();
    const before = choices(platform);
    dieAt(platform, `create:${path}`);
    before.setItem(first, "plugin:trip");
    before.setItem(second, "plugin:maps");
    expect(platform.files.size).toBe(0);
    platform.interrupt = () => undefined;
    expect(before.getItem(second)).toBe("plugin:maps");
    expect(JSON.parse(text(platform.files.get(path)!))).toEqual(both);
    expect([...platform.files.keys()]).toEqual([path]);
  });

  it("settles a replacement after a protected first read", async () => {
    const { files, platform } = open();
    await files.writeFileAtomic(path, JSON.stringify(saved));
    dieAt(platform, `replace:${path}.new`);
    await expect(files.writeFileAtomic(path, JSON.stringify(both))).rejects.toThrow(/stopped/u);
    platform.interrupt = () => undefined;
    platform.refused = (uri) => uri === `${path}.old`;
    const after = choices(platform);
    expect(after.getItem(second)).toBeNull();
    expect(platform.files.has(`${path}.new`)).toBe(true);
    platform.refused = () => false;
    expect(after.getItem(second)).toBe("plugin:maps");
    expect(after.getItem(first)).toBe("plugin:trip");
    expect([...platform.files.keys()]).toEqual([path]);
  });
});

describe("checkpointRoot", () => {
  it("uses the native backup-excluded Application Support URL on iOS", () => {
    const support = "file:///app/Library/Application%20Support/checkpoints";
    expect(checkpointRoot("ios", root, () => `${support}/`)).toBe(support);
  });

  it("never falls back to Documents if backup exclusion fails", () => {
    expect(
      checkpointRoot("ios", root, () => {
        throw new Error("protected");
      }),
    ).toBeNull();
  });

  it("uses a separate persistent filesDir subtree on Android", () => {
    const files = "file:///data/user/0/com.opensteer.mobile/files";
    expect(
      checkpointRoot("android", `${files}/`, () => {
        throw new Error("iOS only");
      }),
    ).toBe(`${files}/checkpoints`);
  });
});

describe("createDocumentPrivateFilesystem", () => {
  it.each(["atomic", "exclusive"] as const)(
    "persists %s bytes before completing with SDK 58 asynchronous writes",
    async (kind) => {
      const { files, platform } = open();
      platform.delayAsyncWrites = true;
      if (kind === "atomic") await files.writeFileAtomic(catalog, "committed");
      else await files.writeFileExclusive(catalog, "committed");
      expect(text(await files.readFile(catalog, 1_024))).toBe("committed");
      expect([...platform.files.keys()]).toEqual([catalog]);
    },
  );

  it("leaves no journal behind after an atomic write", async () => {
    const { files, platform } = open();
    await files.writeFileAtomic(catalog, "{}");
    await files.writeFileAtomic(catalog, '{"revision":1}');

    expect([...platform.files.keys()]).toEqual([catalog]);
  });

  it("acts in the order it was asked, though nobody waited for the one before", async () => {
    const { files, platform } = open();
    // A draft typed, sent and typed again, with the app put away in between: nothing awaits these.
    const writes = [
      files.writeFileAtomic(catalog, "first"),
      files.writeFileAtomic(catalog, "second, longer than the first"),
      files.writeFileAtomic(catalog, "third"),
    ];
    expect(text(await files.readFile(catalog, 1_024))).toBe("third");
    await Promise.all(writes);
    const written = files.writeFileAtomic(catalog, "sent");
    const removed = files.removeFile(catalog);
    await Promise.all([written, removed]);
    expect(await files.readFile(catalog, 1_024)).toBeNull();
    const again = files.writeFileAtomic(catalog, "typed again");
    expect(await files.fileExists(catalog)).toBe(true);
    await again;
    expect(text(await files.readFile(catalog, 1_024))).toBe("typed again");
    expect([...platform.files.keys()]).toEqual([catalog]);
  });

  it("refuses a read past the caller's bound", async () => {
    const { files } = open();
    await files.writeFileAtomic(catalog, "0123456789");

    await expect(files.readFile(catalog, 4)).rejects.toThrow(/size limit/u);
  });

  it("distinguishes denied reads from actual absence despite a negative existence check", async () => {
    const { files, platform } = open();
    await expect(files.readFile(catalog, 1_024)).resolves.toBeNull();
    await files.writeFileAtomic(catalog, "saved");
    platform.refused = (uri) => uri === catalog;
    await expect(files.readFile(catalog, 1_024)).rejects.toThrow("permission");
    await expect(files.fileExists(catalog)).rejects.toThrow("permission");
    await expect(files.removeFile(catalog)).rejects.toThrow("permission");
    platform.refused = () => false;
    expect(text(await files.readFile(catalog, 1_024))).toBe("saved");
  });

  it("refuses removeFile when a protected .old journal could otherwise resurrect the removed file", async () => {
    const { files, platform } = open();
    await files.writeFileAtomic(catalog, "current");
    platform.files.set(`${catalog}.old`, new TextEncoder().encode("previous"));
    platform.refused = (uri) => uri === `${catalog}.old`;
    await expect(files.removeFile(catalog)).rejects.toThrow("permission");
    expect(text(platform.files.get(catalog) ?? null)).toBe("current");
    platform.refused = () => false;
    expect(await files.removeFile(catalog)).toBe(true);
    expect(await files.readFile(catalog, 1_024)).toBeNull();
  });

  it("keeps a checkpoint revoked when iOS reports its protected fence as nonexistent", async () => {
    const { files, platform } = open();
    const directory = `${root}checkpoints`;
    const session = async () => ({ kind: "held", label: "login" }) as const;
    const viewer = { deploymentId: "deployment", viewerId: "viewer" };
    const key = JSON.stringify([72, viewer.deploymentId, viewer.viewerId, "epoch", "shell", null]);
    const writer = fileCheckpointStorage(files, directory, session);
    expect(await writer.write(key, "old", { ...viewer, fence: 0 })).toBe(true);
    await files.writeFileAtomic(
      `${directory}/fences.json`,
      JSON.stringify({ all: 1, deployments: {}, viewers: {} }),
    );
    platform.refused = (uri) => uri === `${directory}/fences.json`;
    const reopened = fileCheckpointStorage(files, directory, session);
    await expect(reopened.read(key)).rejects.toThrow();
    expect(await reopened.write(key, "old writer", { ...viewer, fence: 0 })).toBe(false);
    platform.refused = () => false;
    expect(await reopened.read(key)).toBeNull();
    expect(await reopened.write(key, "new writer", { ...viewer, fence: 1 })).toBe(true);
  });

  it("claims a path exclusively", async () => {
    const { files } = open();
    await files.writeFileExclusive(catalog, "{}");

    await expect(files.writeFileExclusive(catalog, "{}")).rejects.toThrow(/already exists/u);
  });

  it("refuses a path outside the private directory", async () => {
    const { files } = open();

    await expect(files.readFile("file:///etc/passwd", 16)).rejects.toThrow(/outside/u);
    await expect(files.readFile(`${root}../other/file`, 16)).rejects.toThrow(/outside/u);
    await expect(files.writeFileAtomic(`${root}a/../../b`, "{}")).rejects.toThrow(/outside/u);
    await expect(files.readFile(root, 16)).rejects.toThrow(/outside/u);
  });

  it("refuses percent-encoded traversal in any case, however many times it is wrapped", async () => {
    const { files } = open();

    await expect(files.readFile(`${root}%2e%2e/other`, 16)).rejects.toThrow(/outside/u);
    await expect(files.readFile(`${root}%2E%2E/other`, 16)).rejects.toThrow(/outside/u);
    await expect(files.readFile(`${root}a/%2E%2e/%2e%2E/b`, 16)).rejects.toThrow(/outside/u);
    await expect(files.readFile(`${root}%252E%252E/other`, 16)).rejects.toThrow(/outside/u);
    await expect(files.writeFileAtomic(`${root}%2F%2Fetc/passwd`, "{}")).rejects.toThrow(
      /outside/u,
    );
  });

  it("keeps the previous file when the staging write is interrupted", async () => {
    const { files, platform } = open();
    await files.writeFileAtomic(catalog, "first");
    dieAt(platform, `write:${catalog}.new`);

    await expect(files.writeFileAtomic(catalog, "second")).rejects.toThrow(/stopped this app/u);

    platform.interrupt = () => undefined;
    expect(text(await files.readFile(catalog, 1_024))).toBe("first");
    await files.writeFileAtomic(catalog, "third");
    expect(text(await files.readFile(catalog, 1_024))).toBe("third");
    expect([...platform.files.keys()]).toEqual([catalog]);
  });

  it("recovers the new content when the app died between the two renames", async () => {
    const { files, platform } = open();
    await files.writeFileAtomic(catalog, "first");
    dieAt(platform, `replace:${catalog}.new`);

    await expect(files.writeFileAtomic(catalog, "second")).rejects.toThrow(/stopped this app/u);
    // This is the window the platform's own overwrite loses the file in: the
    // name itself is gone, and both journal entries are on disk.
    expect(platform.files.has(catalog)).toBe(false);
    expect(platform.files.has(`${catalog}.new`)).toBe(true);
    expect(platform.files.has(`${catalog}.old`)).toBe(true);

    platform.interrupt = () => undefined;
    expect(text(await files.readFile(catalog, 1_024))).toBe("second");
    expect([...platform.files.keys()]).toEqual([catalog]);
  });

  it("keeps a staged write when the commit marker is protected during recovery", async () => {
    const { files, platform } = open();
    await files.writeFileAtomic(catalog, "first");
    dieAt(platform, `replace:${catalog}.new`);
    await expect(files.writeFileAtomic(catalog, "second")).rejects.toThrow(/stopped this app/u);
    platform.interrupt = () => undefined;
    platform.refused = (uri) => uri === `${catalog}.old`;
    await expect(files.readFile(catalog, 1_024)).rejects.toThrow("permission");
    expect(platform.files.has(`${catalog}.new`)).toBe(true);
    platform.refused = () => false;
    expect(text(await files.readFile(catalog, 1_024))).toBe("second");
  });

  it("restores the previous content when only the superseded copy is left", async () => {
    const { files, platform } = open();
    await files.writeFileAtomic(catalog, "first");
    platform.files.set(`${catalog}.old`, platform.files.get(catalog) ?? new Uint8Array());
    platform.files.delete(catalog);

    expect(await files.fileExists(catalog)).toBe(true);
    expect(text(await files.readFile(catalog, 1_024))).toBe("first");
    expect([...platform.files.keys()]).toEqual([catalog]);
  });

  it("reads as missing when the app died before the file ever existed", async () => {
    const { files, platform } = open();
    dieAt(platform, `write:${catalog}.new`);

    await expect(files.writeFileAtomic(catalog, "first")).rejects.toThrow(/stopped this app/u);

    platform.interrupt = () => undefined;
    expect(await files.readFile(catalog, 1_024)).toBeNull();
    expect(await files.fileExists(catalog)).toBe(false);
  });

  it("propagates an unreadable Documents root instead of reporting no denial markers", async () => {
    const files = createDocumentPrivateFilesystem(
      Object.assign(new MemoryDocumentFilesystem(), {
        listDirectory: async () => {
          throw new Error("Access denied");
        },
      }),
    );
    await expect(files.listFiles(files.root)).rejects.toThrow("Access denied");
  });

  it("refuses reads and clears when Android cannot enumerate the checkpoint directory", async () => {
    const { files, platform } = open();
    const directory = root + "cache";
    platform.refused = (uri) => uri === directory;
    const store = fileCheckpointStorage(files, directory, async () => ({ kind: "none" }));
    await expect(store.read("key")).rejects.toThrow("Cannot read directory");
    await expect(store.clear(() => true, {})).rejects.toThrow("Cannot read directory");
    platform.refused = () => false;
    expect(await store.read("key")).toBeNull();
  });

  it("names the files in a directory, journals included, and none for a missing one", async () => {
    const { files, platform } = open();
    await files.writeFileAtomic(`${root}cache/a b.json`, "a");
    platform.files.set(`${root}cache/b.json.new`, new Uint8Array());
    platform.files.set(`${root}cache/nested/c.json`, new Uint8Array());
    expect((await files.listFiles(`${root}cache`)).toSorted()).toEqual(["a b.json", "b.json.new"]);
    expect(await files.listFiles(`${root}missing`)).toEqual([]);
  });

  it("removes the journal along with the file", async () => {
    const { files, platform } = open();
    await files.writeFileAtomic(catalog, "first");
    dieAt(platform, `replace:${catalog}.new`);
    await expect(files.writeFileAtomic(catalog, "second")).rejects.toThrow(/stopped this app/u);

    platform.interrupt = () => undefined;
    expect(await files.removeFile(catalog)).toBe(true);
    expect([...platform.files.keys()]).toEqual([]);
    expect(await files.readFile(catalog, 1_024)).toBeNull();
  });

  it("does not let an interrupted write read as free ground for an exclusive claim", async () => {
    const { files, platform } = open();
    await files.writeFileAtomic(catalog, "first");
    dieAt(platform, `replace:${catalog}.new`);
    await expect(files.writeFileAtomic(catalog, "second")).rejects.toThrow(/stopped this app/u);

    platform.interrupt = () => undefined;
    await expect(files.writeFileExclusive(catalog, "third")).rejects.toThrow(/already exists/u);
  });
});
