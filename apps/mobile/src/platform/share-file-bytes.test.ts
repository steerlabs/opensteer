import { beforeEach, describe, expect, it, vi } from "vitest";
import { shareFileBytes } from "./share-file-bytes.js";

const disk = vi.hoisted(() => ({
  directories: new Set<string>(),
  files: new Map<string, Uint8Array>(),
  ordinal: 0,
  shared: [] as { readonly uri: string; readonly mimeType: string; readonly bytes: Uint8Array }[],
  writeGate: null as Promise<void> | null,
  shareError: null as Error | null,
  evictOnDelete: false,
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
    get exists(): boolean {
      return disk.directories.has(this.uri);
    }
    create(): void {
      disk.directories.add(this.uri);
    }
    delete(): void {
      if (disk.evictOnDelete) throw new Error("Already evicted");
      disk.directories.delete(this.uri);
    }
  }
  class File {
    readonly uri: string;
    constructor(directory: string | Directory, name: string) {
      this.uri = `${directory instanceof Directory ? directory.uri : directory}/${name}`;
    }
    get exists(): boolean {
      return disk.files.has(this.uri);
    }
    get size(): number {
      return disk.files.get(this.uri)?.byteLength ?? 0;
    }
    async write(bytes: Uint8Array): Promise<void> {
      const parent = this.uri.slice(0, this.uri.lastIndexOf("/"));
      if (parent !== "file:///cache" && !disk.directories.has(parent))
        throw new Error("Missing parent directory");
      await disk.writeGate;
      disk.files.set(this.uri, bytes);
    }
    delete(): void {
      if (disk.evictOnDelete) throw new Error("Already evicted");
      disk.files.delete(this.uri);
    }
  }
  return { Directory, File, Paths: { cache: "file:///cache" } };
});

vi.mock("expo-sharing", () => ({
  shareAsync: async (uri: string, options?: { readonly mimeType?: string }) => {
    const bytes = disk.files.get(uri);
    if (!bytes) throw new Error("Shared file does not exist");
    disk.shared.push({ uri, mimeType: options?.mimeType ?? "", bytes });
    if (disk.shareError) throw disk.shareError;
  },
}));

const sample = new Uint8Array([1, 2, 3, 4]);

beforeEach(() => {
  disk.directories.clear();
  disk.files.clear();
  disk.ordinal = 0;
  disk.shared = [];
  disk.writeGate = null;
  disk.shareError = null;
  disk.evictOnDelete = false;
});

describe("shareFileBytes", () => {
  it("shares the file under its own name inside a unique cache directory and cleans both up", async () => {
    await shareFileBytes(sample, "Q4 Report.pdf", "application/pdf");

    expect(disk.shared).toEqual([
      {
        bytes: sample,
        mimeType: "application/pdf",
        uri: "file:///cache/00000000-0000-4000-8000-000000000001/Q4 Report.pdf",
      },
    ]);
    expect(disk.files.size).toBe(0);
    expect(disk.directories.size).toBe(0);
  });

  it("keeps the extension of a long name and fits the phone's byte limit", async () => {
    const name = `${"a".repeat(250)}.pdf`;
    await shareFileBytes(sample, name, "application/pdf");
    expect(disk.shared.at(-1)?.uri.split("/").at(-1)).toBe(name);
    await shareFileBytes(sample, `${"ü📷".repeat(80)}.jpg`, "image/jpeg");
    const shared = disk.shared.at(-1)!.uri.split("/").at(-1)!;
    expect(shared).toMatch(/^(?:ü📷)+ü?\.jpg$/u);
    expect(new TextEncoder().encode(shared).length).toBeLessThanOrEqual(255);
  });

  it.each([
    [".", "attachment"],
    ["..", "attachment"],
    ["  ..  ", "attachment"],
    ["", "attachment"],
    ["   ", "attachment"],
    ["dir/sub\\a\u0007b.txt", "dir_sub_a_b.txt"],
    [".env", ".env"],
  ])("sanitizes %j to %j without leaving path traversal segments", async (raw, expected) => {
    await shareFileBytes(sample, raw, "");

    expect(disk.shared.at(-1)).toMatchObject({
      mimeType: "application/octet-stream",
      uri: `file:///cache/00000000-0000-4000-8000-${String(disk.ordinal).padStart(12, "0")}/${expected}`,
    });
    expect(disk.files.size).toBe(0);
    expect(disk.directories.size).toBe(0);
  });

  it("cleans up on share failure, pre-abort, mid-write abort, and cache eviction", async () => {
    disk.shareError = new Error("sheet cancelled");
    await expect(shareFileBytes(sample, "report.pdf", "application/pdf")).rejects.toThrow(
      "sheet cancelled",
    );
    expect(disk.files.size).toBe(0);
    expect(disk.directories.size).toBe(0);

    disk.shareError = null;
    const preAborted = new AbortController();
    preAborted.abort(new Error("already aborted"));
    await expect(
      shareFileBytes(sample, "report.pdf", "application/pdf", preAborted.signal),
    ).rejects.toThrow("already aborted");
    expect(disk.directories.size).toBe(0);
    expect(disk.files.size).toBe(0);

    let release!: () => void;
    disk.writeGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const controller = new AbortController();
    const pending = shareFileBytes(sample, "report.pdf", "application/pdf", controller.signal);
    await vi.waitFor(() => expect(disk.directories.size).toBe(1));
    controller.abort(new Error("cancelled mid-write"));
    release();
    await expect(pending).rejects.toThrow("cancelled mid-write");
    expect(disk.files.size).toBe(0);
    expect(disk.directories.size).toBe(0);

    disk.writeGate = null;
    disk.evictOnDelete = true;
    await expect(shareFileBytes(sample, "report.pdf", "application/pdf")).resolves.toBeUndefined();
  });
});
