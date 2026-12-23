import { beforeEach, describe, expect, it, vi } from "vitest";
import * as draftFiles from "./attachment-draft-files.js";
import type { HostClient } from "@opensteer/client/host";

const disk = vi.hoisted(() => ({
  files: new Map<string, Uint8Array>(),
  copyFailure: null as null | "before" | "partial",
  ordinal: 0,
  writeGate: null as Promise<void> | null,
  sharedBytes: [] as (Uint8Array | undefined)[],
  /** What the picker hands over: a name, and an address that need not contain it. */
  picked: [{ name: "source.txt", uri: "file:///picker/source.txt" }],
}));

vi.mock("expo-crypto", () => ({
  randomUUID: () => `00000000-0000-4000-8000-${String(++disk.ordinal).padStart(12, "0")}`,
}));
vi.mock("expo-file-system", () => {
  class Directory {
    readonly uri: string;
    constructor(...parts: (string | Directory)[]) {
      this.uri = parts.map((part) => (part instanceof Directory ? part.uri : part)).join("/");
    }
    create(): void {}
  }
  class File {
    readonly uri: string;
    constructor(directory: string | Directory, name?: string) {
      this.uri =
        name === undefined
          ? String(directory)
          : `${directory instanceof Directory ? directory.uri : directory}/${name}`;
    }
    get exists(): boolean {
      return disk.files.has(this.uri);
    }
    get size(): number {
      return disk.files.get(this.uri)?.byteLength ?? 0;
    }
    get md5(): string | null {
      const bytes = disk.files.get(this.uri);
      return bytes ? [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("") : null;
    }
    get name(): string {
      return this.uri.split("/").at(-1) ?? "";
    }
    get type(): string {
      return "text/plain";
    }
    async copy(destination: File): Promise<void> {
      const bytes = disk.files.get(this.uri);
      if (!bytes) throw new Error("Source disappeared");
      const failure = disk.copyFailure;
      disk.copyFailure = null;
      if (failure === "before") throw new Error("Copy failed before writing");
      disk.files.set(destination.uri, failure === "partial" ? bytes.slice(0, 2) : bytes.slice());
      if (failure === "partial") throw new Error("Copy failed after partial write");
    }
    delete(): void {
      disk.files.delete(this.uri);
    }
    async write(bytes: Uint8Array): Promise<void> {
      await disk.writeGate;
      disk.files.set(this.uri, bytes);
    }
    open() {
      const bytes = disk.files.get(this.uri) ?? new Uint8Array();
      let offset = 0;
      let closed = false;
      return {
        close: () => {
          closed = true;
        },
        readBytes: async (length: number) => {
          await Promise.resolve();
          if (closed) throw new Error("The file was closed before reading finished");
          const chunk = bytes.slice(offset, offset + length);
          offset += chunk.byteLength;
          return chunk;
        },
      };
    }
  }
  return { Directory, File, Paths: { document: "file:///documents", cache: "file:///cache" } };
});
vi.mock("expo-document-picker", () => ({
  getDocumentAsync: async () => ({
    canceled: false,
    assets: disk.picked.map((file) => ({ mimeType: "text/plain", ...file })),
  }),
}));
vi.mock("expo-image-picker", () => ({
  UIImagePickerPreferredAssetRepresentationMode: { Compatible: "compatible" },
  launchImageLibraryAsync: async () => ({ canceled: true, assets: [] }),
}));
vi.mock("./photo-file.js", () => ({
  photoAsJpeg: async (uri: string) => {
    if (disk.files.get(uri)?.at(-1) === 0) throw new Error("Cannot decode");
    disk.files.set("file:///cache/converted.jpg", jpegBytes);
    return "file:///cache/converted.jpg";
  },
}));
vi.mock("expo-sharing", () => ({
  shareAsync: async (uri: string) => {
    disk.sharedBytes.push(disk.files.get(uri));
  },
}));

const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2]);
/** The head of a HEIC file; its last byte says whether it decodes. */
const heic = (last: number) =>
  new Uint8Array([0, 0, 0, 24, ...new TextEncoder().encode("ftypheic"), 0, 0, 0, last]);
const deploymentId = "dep_0192f4a1-1111-4000-8000-000000000001";
const otherDeploymentId = "dep_0192f4a1-9999-4000-8000-000000000009";
const userId = "usr_0192f4a1-aaaa-4000-8000-00000000000a";
const otherUserId = "usr_0192f4a1-bbbb-4000-8000-00000000000b";
const threadId = "thr_0192f4a1-2222-4000-8000-000000000002";
const otherThreadId = "thr_0192f4a1-3333-4000-8000-000000000003";
const intro = { kind: "home-intro" as const, deploymentId, userId };
const target = { deploymentId, userId, threadId };
const sourceBytes = new Uint8Array([11, 22, 33, 44, 55]);

/** The one file picked, copied for `scope` as a message or answer copies it. */
async function pickChatFile(scope: Parameters<typeof draftFiles.importAttachment>[0]) {
  const [source] = await draftFiles.chooseFiles();
  return draftFiles.importAttachment(scope, source!);
}

beforeEach(() => {
  disk.files.clear();
  disk.copyFailure = null;
  disk.ordinal = 0;
  disk.writeGate = null;
  disk.sharedBytes = [];
  disk.files.set("file:///picker/source.txt", sourceBytes);
  disk.picked = [{ name: "source.txt", uri: "file:///picker/source.txt" }];
});

describe("sharing a Host attachment", () => {
  const client = {
    readAttachment: async () => new Blob([sourceBytes], { type: "text/plain" }),
  } as unknown as HostClient;

  it("finishes writing before sharing and removes the temporary file afterwards", async () => {
    let release!: () => void;
    disk.writeGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const sharing = draftFiles.shareChatAttachment(client, "attachment", "file.txt");
    await vi.waitFor(() => expect(disk.ordinal).toBe(1));
    expect(disk.sharedBytes).toEqual([]);
    release();
    await sharing;
    expect(disk.sharedBytes).toEqual([sourceBytes]);
    expect([...disk.files.keys()]).toEqual(["file:///picker/source.txt"]);
  });

  it("propagates a failed write without opening the share sheet", async () => {
    disk.writeGate = Promise.reject(new Error("disk full"));
    await expect(draftFiles.shareChatAttachment(client, "attachment", "file.txt")).rejects.toThrow(
      "disk full",
    );
    expect(disk.sharedBytes).toEqual([]);
    expect([...disk.files.keys()]).toEqual(["file:///picker/source.txt"]);
  });
});

describe("a chosen file's private copy", () => {
  const draft = { deploymentId, threadId, userId };
  const source = { mediaType: "image/heic", name: "IMG_4.HEIC", temporary: true };

  it("is named as the person knows the file, not by where Android keeps it", async () => {
    const uri = "content://com.android.providers.media.documents/document/document%3A25";
    disk.files.set(uri, sourceBytes);
    disk.picked = [{ name: "Museum hours.txt", uri }];
    expect((await pickChatFile(draft)).name).toBe("Museum hours.txt");
  });

  it("turns a HEIC photo into a JPEG, and leaves nothing else behind", async () => {
    disk.files.set("file:///cache/picked", heic(1));
    const copy = await draftFiles.importAttachment(draft, {
      ...source,
      uri: "file:///cache/picked",
    });
    expect(copy).toMatchObject({ mediaType: "image/jpeg", name: "IMG_4.jpg", sizeBytes: 6 });
    expect([...disk.files.keys()]).toEqual(["file:///picker/source.txt", copy.localUri]);
  });

  it("says so when a HEIC photo cannot be converted, or a file is gone", async () => {
    disk.files.set("file:///cache/picked", heic(0));
    await expect(
      draftFiles.importAttachment(draft, { ...source, uri: "file:///cache/picked" }),
    ).rejects.toThrow("IMG_4.HEIC is a HEIC photo this phone could not convert.");
    await expect(
      draftFiles.importAttachment(draft, { ...source, uri: "file:///cache/gone" }),
    ).rejects.toThrow("IMG_4.HEIC is no longer there. Choose it again.");
    expect([...disk.files.keys()]).toEqual(["file:///picker/source.txt"]);
  });

  it("never deletes the person's own document", async () => {
    await pickChatFile(draft);
    expect(disk.files.has("file:///picker/source.txt")).toBe(true);
  });
});

describe("new-task attachment drafts", () => {
  const first = {
    deploymentId,
    draftId: "0192f4a1-7777-4000-8000-000000000007",
    kind: "new-task" as const,
    userId,
  };
  const second = { ...first, draftId: "0192f4a1-8888-4000-8000-000000000008" };

  it("keeps each draft's files out of every other draft's reach", async () => {
    disk.files.set("file:///picker/source.txt", sourceBytes);
    const picked = await pickChatFile(first);
    expect(picked?.localUri).toContain(`/new-task-${first.draftId}/`);
    expect(() => draftFiles.openChatDraftFile(second, picked!.localUri)).toThrow();
    expect(() => draftFiles.removeChatDraftFile(second, picked!.localUri)).toThrow();
    expect(disk.files.has(picked!.localUri)).toBe(true);
    draftFiles.removeChatDraftFile(first, picked!.localUri);
    expect(disk.files.has(picked!.localUri)).toBe(false);
  });

  it("still finds a file saved under its Workspace's one draft", () => {
    const workspaceId = "wsp_0192f4a1-4444-4000-8000-000000000004";
    const saved = `file:///documents/attachment-drafts/${deploymentId}/${userId}/new-task-${workspaceId}/00000000-0000-4000-8000-000000000001.draft`;
    disk.files.set(saved, sourceBytes);
    expect(draftFiles.openChatDraftFile({ ...first, draftId: workspaceId }, saved).uri).toBe(saved);
  });

  it("refuses a draft id that would name another folder", async () => {
    await expect(pickChatFile({ ...first, draftId: "../thread" })).rejects.toThrow("invalid scope");
  });
});

describe("Home-intro attachment drafts", () => {
  it("copies a picked file under an explicit local intro scope while rejecting malformed Threads", async () => {
    const picked = await pickChatFile(intro);
    expect(picked?.localUri).toContain("/home-intro/");
    expect(draftFiles.openChatDraftFile(intro, picked!.localUri).size).toBe(sourceBytes.length);
    expect(() =>
      draftFiles.openChatDraftFile(
        { deploymentId, userId, threadId: "not-a-thread" },
        picked!.localUri,
      ),
    ).toThrow();
  });

  it("copies into the real Home Thread idempotently and keeps intro ownership until explicit cleanup", async () => {
    const picked = await pickChatFile(intro);
    const localUri = picked!.localUri;
    const copied = await draftFiles.copyFirstMessageDraftFileToThread(intro, target, localUri);
    if (copied === null) throw new Error("The picked file was not copied.");
    expect(copied).toContain(`/${threadId}/`);
    expect(draftFiles.openChatDraftFile(target, copied).size).toBe(sourceBytes.length);
    expect(await draftFiles.copyFirstMessageDraftFileToThread(intro, target, localUri)).toBe(
      copied,
    );
    expect(draftFiles.openChatDraftFile(intro, localUri).size).toBe(sourceBytes.length);
    expect(() => draftFiles.openChatDraftFile(intro, copied)).toThrow();
    expect(() => draftFiles.openChatDraftFile(target, localUri)).toThrow();

    draftFiles.removeChatDraftFile(intro, localUri);
    await expect(
      draftFiles.copyFirstMessageDraftFileToThread(intro, target, localUri),
    ).resolves.toBeNull();
    expect(() => draftFiles.openChatDraftFile(intro, localUri)).toThrow();
    expect(draftFiles.openChatDraftFile(target, copied).size).toBe(sourceBytes.length);
  });

  it("rejects cross-deployment, cross-account and cross-Thread reads and transfers", async () => {
    const picked = await pickChatFile(intro);
    const localUri = picked!.localUri;
    expect(() =>
      draftFiles.openChatDraftFile({ ...intro, deploymentId: otherDeploymentId }, localUri),
    ).toThrow();
    expect(() =>
      draftFiles.openChatDraftFile({ ...intro, userId: otherUserId }, localUri),
    ).toThrow();
    await expect(
      draftFiles.copyFirstMessageDraftFileToThread(
        intro,
        { ...target, userId: otherUserId },
        localUri,
      ),
    ).rejects.toThrow();
    const copied = await draftFiles.copyFirstMessageDraftFileToThread(intro, target, localUri);
    if (copied === null) throw new Error("The picked file was not copied.");
    expect(() =>
      draftFiles.openChatDraftFile({ ...target, threadId: otherThreadId }, copied),
    ).toThrow();
  });

  it.each(["before", "partial"] as const)(
    "retains the intro source after a %s-copy failure and returns one stable destination on retry",
    async (failure) => {
      const picked = await pickChatFile(intro);
      const localUri = picked!.localUri;
      disk.copyFailure = failure;
      await expect(
        draftFiles.copyFirstMessageDraftFileToThread(intro, target, localUri),
      ).rejects.toThrow();
      expect(draftFiles.openChatDraftFile(intro, localUri).size).toBe(sourceBytes.length);
      const copied = await draftFiles.copyFirstMessageDraftFileToThread(intro, target, localUri);
      if (copied === null) throw new Error("The picked file was not copied on retry.");
      expect(draftFiles.openChatDraftFile(target, copied).size).toBe(sourceBytes.length);
      expect(await draftFiles.copyFirstMessageDraftFileToThread(intro, target, localUri)).toBe(
        copied,
      );
    },
  );
});
