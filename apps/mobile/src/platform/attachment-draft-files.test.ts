import { beforeEach, describe, expect, it, vi } from "vitest";
import * as draftFiles from "./attachment-draft-files.js";
import type { HostClient } from "@opensteer/client/host";

const disk = vi.hoisted(() => ({
  files: new Map<string, Uint8Array>(),
  ordinal: 0,
  writeGate: null as Promise<void> | null,
  sharedBytes: [] as (Uint8Array | undefined)[],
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
      disk.files.set(destination.uri, bytes.slice());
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
    static async pickFileAsync() {
      return { canceled: false, result: new File("file:///picker/source.txt") };
    }
  }
  return { Directory, File, Paths: { document: "file:///documents", cache: "file:///cache" } };
});
vi.mock("expo-image-picker", () => ({
  UIImagePickerPreferredAssetRepresentationMode: { Compatible: "compatible" },
  launchImageLibraryAsync: async () => ({ canceled: true, assets: [] }),
}));
vi.mock("expo-sharing", () => ({
  shareAsync: async (uri: string) => {
    disk.sharedBytes.push(disk.files.get(uri));
  },
}));

const deploymentId = "dep_0192f4a1-1111-4000-8000-000000000001";
const otherDeploymentId = "dep_0192f4a1-9999-4000-8000-000000000009";
const userId = "usr_0192f4a1-aaaa-4000-8000-00000000000a";
const otherUserId = "usr_0192f4a1-bbbb-4000-8000-00000000000b";
const intro = { kind: "home-intro" as const, deploymentId, userId };
const sourceBytes = new Uint8Array([11, 22, 33, 44, 55]);

beforeEach(() => {
  disk.files.clear();
  disk.ordinal = 0;
  disk.writeGate = null;
  disk.sharedBytes = [];
  disk.files.set("file:///picker/source.txt", sourceBytes);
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
    const picked = await draftFiles.pickChatFile(first);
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
    await expect(draftFiles.pickChatFile({ ...first, draftId: "../thread" })).rejects.toThrow(
      "invalid scope",
    );
  });
});

describe("Home-intro attachment drafts", () => {
  it("copies a picked file under an explicit local intro scope while rejecting malformed Threads", async () => {
    const picked = await draftFiles.pickChatFile(intro);
    expect(picked?.localUri).toContain("/home-intro/");
    expect(draftFiles.openChatDraftFile(intro, picked!.localUri).size).toBe(sourceBytes.length);
    expect(() =>
      draftFiles.openChatDraftFile(
        { deploymentId, userId, threadId: "not-a-thread" },
        picked!.localUri,
      ),
    ).toThrow();
  });

  it("rejects cross-deployment and cross-account reads", async () => {
    const picked = await draftFiles.pickChatFile(intro);
    const localUri = picked!.localUri;
    expect(() =>
      draftFiles.openChatDraftFile({ ...intro, deploymentId: otherDeploymentId }, localUri),
    ).toThrow();
    expect(() =>
      draftFiles.openChatDraftFile({ ...intro, userId: otherUserId }, localUri),
    ).toThrow();
  });
});
