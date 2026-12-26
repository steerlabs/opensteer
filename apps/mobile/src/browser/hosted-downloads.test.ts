import { afterEach, expect, it, vi } from "vitest";
import { HostedBrowserEventSchema } from "@opensteer/protocol/hosted-browser";
import { HostedDownloads, clearHostedDownloadCache } from "./hosted-downloads.js";

const disk = vi.hoisted(() => ({
  share: vi.fn(async (_uri: string) => {}),
  remove: vi.fn(),
  directories: new Set<string>(),
  full: false,
  written: 0,
  largest: 0,
}));
vi.mock("expo-sharing", () => ({ shareAsync: disk.share }));
vi.mock("expo-crypto", () => ({ randomUUID: () => "random" }));
vi.mock("expo-file-system", () => ({
  Paths: { cache: "cache" },
  Directory: class Directory {
    uri: string;
    constructor(...parts: string[]) {
      this.uri = parts.join("/");
    }
    get name() {
      return this.uri.split("/").at(-1)!;
    }
    get exists() {
      return disk.directories.has(this.uri);
    }
    create(options?: { intermediates?: boolean }) {
      if (options?.intermediates)
        disk.directories.add(this.uri.slice(0, this.uri.lastIndexOf("/")));
      disk.directories.add(this.uri);
    }
    delete() {
      disk.remove(this.uri);
      for (const path of disk.directories)
        if (path === this.uri || path.startsWith(this.uri + "/")) disk.directories.delete(path);
    }
    list() {
      return Array.from(disk.directories)
        .filter((path) => path.startsWith(this.uri + "/"))
        .map((path) => new Directory(path));
    }
  },
  File: class {
    uri: string;
    size = 0;
    constructor(dir: { uri: string }, name: string) {
      this.uri = dir.uri + "/" + name;
    }
    create() {}
    writeSync(data: string, { encoding, append }: { encoding: "base64"; append: boolean }) {
      if (disk.full) throw Error("full");
      const length = Buffer.from(data, encoding).length;
      disk.largest = Math.max(disk.largest, length);
      disk.written += length;
      this.size = (append ? this.size : 0) + length;
    }
  },
}));

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
  disk.directories.clear();
  disk.full = false;
  disk.written = disk.largest = 0;
});

const start = {
  t: "download-chunk",
  tabId: "a",
  id: "file",
  i: 0,
  name: "../folder\\file.pdf",
  size: 6,
  last: false,
  data: "Ym9vaw==",
} as const;
const end = { ...start, i: 1, data: "ISE=", last: true, receipt: true } as const;

it("checks a 300 MiB stream in 48 KiB writes, with no piece stored in the UI", async () => {
  const changed = vi.fn();
  const downloads = new HostedDownloads(changed);
  const size = 300 * 1024 * 1024;
  const data = Buffer.alloc(48 * 1024, 0xa7).toString("base64");
  expect(HostedBrowserEventSchema.safeParse({ ...start, data: data + "AAAA" }).success).toBe(false);
  const pieces = size / (48 * 1024);
  for (let i = 0; i < pieces; i++) {
    const piece = {
      ...start,
      size,
      data,
      i,
      last: i === pieces - 1,
      ...((i + 1) % 32 === 0 && { receipt: true as const }),
    };
    if (!downloads.write(piece)) throw Error("stopped at piece " + i);
  }
  expect(disk.largest).toBe(48 * 1024);
  expect(disk.written).toBe(size);
  expect(changed.mock.calls.length).toBeLessThanOrEqual(2);
  expect(downloads.ready?.name).toBe("file.pdf");
  downloads.dismiss(start.id);
  expect(disk.remove).toHaveBeenCalledOnce();
  expect(disk.share).not.toHaveBeenCalled();
});

it("keeps a share sheet’s file until it returns even if the page closes", async () => {
  const downloads = new HostedDownloads(() => {});
  const pending = Promise.withResolvers<void>();
  disk.share.mockReturnValueOnce(pending.promise);
  expect(downloads.write(start)).toBe(true);
  expect(downloads.write(end)).toBe(true);
  const sharing = downloads.share(start.id);
  expect(disk.share).toHaveBeenCalledWith("cache/hosted-downloads/random/file.pdf");
  downloads.clear();
  disk.directories.add("cache/hosted-downloads/abandoned");
  clearHostedDownloadCache();
  expect(disk.directories.has("cache/hosted-downloads/abandoned")).toBe(false);
  expect(disk.directories.has("cache/hosted-downloads/random")).toBe(true);
  pending.resolve();
  await sharing;
  expect(disk.directories.has("cache/hosted-downloads/random")).toBe(false);
});

it.each([
  { i: 2 },
  { name: "another" },
  { size: 9 },
  { data: "IQ==" },
  { data: "$%$=" },
  { last: false },
])("discards a corrupt transfer %j", (bad) => {
  const downloads = new HostedDownloads(() => {});
  downloads.write(start);
  expect(downloads.write({ ...end, ...bad })).toBe(false);
  expect(downloads.ready).toBeNull();
  expect(downloads.error).toContain("interrupted");
  expect(disk.remove).toHaveBeenCalledOnce();
});

it("rejects oversize files, storage failures and stalls, and accepts an empty file", () => {
  vi.useFakeTimers();
  const downloads = new HostedDownloads(() => {});
  expect(downloads.write({ ...start, size: 513 * 1024 * 1024 })).toBe(false);
  expect(disk.written).toBe(0);
  disk.full = true;
  expect(downloads.write(start)).toBe(false);
  expect(downloads.error).toContain("storage");
  disk.full = false;
  downloads.write(start);
  vi.advanceTimersByTime(30001);
  expect(downloads.error).toContain("Resuming download");
  expect(downloads.write(end)).toBe(false);
  expect(disk.remove).toHaveBeenCalledTimes(2);
  expect(downloads.write({ ...start, size: 0, last: true, data: "" })).toBe(true);
  downloads.clear();
  expect(disk.remove).toHaveBeenCalledTimes(3);
});

it("restarts at zero if the guest returns before the local timer, never appending to old bytes", () => {
  const downloads = new HostedDownloads(() => {});
  downloads.write(start);
  expect(downloads.write(start)).toBe(true);
  expect(downloads.write(end)).toBe(true);
  expect(downloads.ready?.name).toBe("file.pdf");
  expect(disk.remove).toHaveBeenCalledOnce();
  downloads.clear();
});

it("keeps a finished copy when the share sheet fails and lets the person share again", async () => {
  const downloads = new HostedDownloads(() => {});
  downloads.write(start);
  downloads.write(end);
  disk.share.mockRejectedValueOnce(new Error("busy"));
  await downloads.share(start.id);
  expect(downloads.ready?.name).toBe("Couldn’t share file.pdf");
  expect(disk.remove).not.toHaveBeenCalled();
  await downloads.share(start.id);
  expect(disk.remove).toHaveBeenCalledOnce();
});

it("reports a missing cloud file only on explicit notice from the guest", () => {
  const downloads = new HostedDownloads(() => {});
  downloads.write(start);
  downloads.interrupt();
  expect(downloads.error).toContain("Resuming download");
  downloads.failed(start.id, true);
  expect(downloads.error).toContain("no longer available");
});

it("sweeps only the download folder on cold start and sign-out", () => {
  disk.directories.add("cache/other");
  disk.directories.add("cache/hosted-downloads");
  disk.directories.add("cache/hosted-downloads/orphan");
  clearHostedDownloadCache();
  expect([...disk.directories]).toEqual(["cache/other"]);
  const downloads = new HostedDownloads(() => {});
  downloads.write(start);
  downloads.write(end);
  expect(disk.directories.has("cache/hosted-downloads/random")).toBe(true);
  clearHostedDownloadCache();
  expect([...disk.directories]).toEqual(["cache/other"]);
  downloads.clear();
});

it("trims spaces and dots exposed by taking the last 60 code points", () => {
  const downloads = new HostedDownloads(() => {});
  const suffix = " . .  " + "a".repeat(50) + ".pdf";
  expect(
    downloads.write({ ...start, name: "prefix" + suffix, data: "", size: 0, last: true }),
  ).toBe(true);
  expect(downloads.ready?.name).toBe("a".repeat(50) + ".pdf");
  downloads.clear();
});

it("replaces a paused notice with one size notice when a large file finishes in the cloud", () => {
  const downloads = new HostedDownloads(() => {});
  downloads.interrupt("big");
  downloads.completed("big", 512 * 1024 * 1024 + 1);
  expect(downloads.error).toContain("too large");
  downloads.dismiss();
  downloads.completed("big", 512 * 1024 * 1024 + 1);
  downloads.completed("boundary", 512 * 1024 * 1024);
  expect(downloads.error).toBeNull();
});
