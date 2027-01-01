import { randomUUID } from "node:crypto";
import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import { BroughtFiles } from "./brought-files.js";

vi.mock("node:fs/promises", { spy: true });

const helperBinary = fileURLToPath(
  new URL("../../native-fs-helper/opensteer-native-fs", import.meta.url),
);
const uploadsIn = (directory: string) => new BroughtFiles(directory, helperBinary);

it.each(["replacement", "same timestamp", "edit", "name-only receipt"])(
  "checks the placed file before reusing a completed upload (%s)",
  async (change) => {
    const base = await realpath(await mkdtemp(join(tmpdir(), "brought-files-")));
    try {
      const uploads = join(base, "Uploads");
      await mkdir(uploads);
      const incoming = join(base, "incoming");
      const original = Buffer.from("version2");
      const piece = {
        folder: async () => uploads,
        name: "data.bin",
        offset: 0,
        sizeBytes: original.byteLength,
        uploadId: randomUUID(),
      };
      const send = () => uploadsIn(incoming).put({ ...piece, read: async () => original });
      const check = () => uploadsIn(incoming).put({ ...piece, read: null });
      const yesterday = Math.floor(Date.now() / 1_000) - 86_400;
      if (change === "same timestamp") {
        // The last piece is already on disk. Give both files exactly the same modification time.
        await mkdir(incoming);
        const partial = join(incoming, piece.uploadId + ".part");
        await writeFile(partial, original);
        await utimes(partial, yesterday, yesterday);
      }
      const first = change === "same timestamp" ? await check() : await send();
      expect(first.name).toBe("data.bin");
      expect(await check()).toEqual(first);

      const target = join(uploads, piece.name);
      if (change === "name-only receipt") {
        await writeFile(join(incoming, piece.uploadId + ".done"), piece.name);
      } else {
        const older = change === "edit" ? target : join(base, "previous.bin");
        await writeFile(older, "version1");
        await utimes(older, yesterday, yesterday);
        if (older !== target) await rename(older, target);
      }

      expect(await check()).toEqual({ name: null, received: 0 });
      expect(await send()).toEqual({ name: "data 2.bin", received: original.byteLength });
      expect(await readFile(join(uploads, "data 2.bin"))).toEqual(original);
      expect(await readFile(target, "utf8")).toBe(
        change === "name-only receipt" ? "version2" : "version1",
      );
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  },
);

it("keeps both long names within the disk limit, with the extension", async () => {
  const base = await mkdtemp(join(tmpdir(), "brought-long-"));
  try {
    const uploads = join(base, "Uploads");
    await mkdir(uploads);
    const files = uploadsIn(join(base, "incoming"));
    const name = `${"a".repeat(250)}.jpeg`;
    const send = (text: string) =>
      files.put({
        folder: async () => uploads,
        name,
        offset: 0,
        read: async () => Buffer.from(text),
        sizeBytes: text.length,
        uploadId: randomUUID(),
      });
    expect((await send("one")).name).toBe(name);
    const second = (await send("two")).name!;
    expect(second).toMatch(/^a+ 2\.jpeg$/u);
    expect(Buffer.byteLength(second)).toBeLessThanOrEqual(255);
    expect(await readFile(join(uploads, name), "utf8")).toBe("one");
    expect(await readFile(join(uploads, second), "utf8")).toBe("two");
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

it("never sweeps the beginning of a resumed file while its last piece is arriving", async () => {
  const base = await mkdtemp(join(tmpdir(), "brought-resume-"));
  try {
    const incoming = join(base, "incoming");
    const files = uploadsIn(incoming);
    const piece = {
      folder: async () => base,
      name: "movie.mov",
      offset: 0,
      sizeBytes: 6,
      uploadId: randomUUID(),
    };
    await uploadsIn(incoming).put({ ...piece, read: async () => Buffer.from("abc") });
    expect(await files.put({ ...piece, read: null })).toEqual({ received: 3, name: null });
    const yesterday = Date.now() / 1_000 - 86_401;
    await utimes(join(incoming, piece.uploadId + ".part"), yesterday, yesterday);
    const result = await files.put({
      ...piece,
      offset: 3,
      read: async () => {
        // Starting a second upload collects old unfinished files.
        await files.put({ ...piece, uploadId: randomUUID(), read: null });
        return Buffer.from("def");
      },
    });
    expect(result).toEqual({ received: 6, name: piece.name });
    expect(await readFile(join(base, piece.name), "utf8")).toBe("abcdef");
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

it.each(["open", "short write", "last byte", "sync", "publish"])(
  "keeps the upload ready to retry after a private copy fails (%s)",
  async (failure) => {
    const base = await mkdtemp(join(tmpdir(), "brought-full-"));
    try {
      const incoming = join(base, "incoming");
      const uploads = join(base, "Uploads");
      await mkdir(incoming);
      await mkdir(uploads);
      const piece = {
        folder: async () => uploads,
        name: "film.mov",
        offset: 0,
        read: null,
        sizeBytes: 6,
        uploadId: randomUUID(),
      };
      await writeFile(join(incoming, piece.uploadId + ".part"), "abcdef");
      const crossDevice = Object.assign(new Error("another disk"), { code: "EXDEV" });
      const full = Object.assign(new Error("full"), { code: "ENOSPC" });
      vi.mocked(link).mockRejectedValueOnce(crossDevice);
      if (failure === "open") {
        vi.mocked(open).mockRejectedValueOnce(full);
      } else if (failure !== "publish") {
        vi.mocked(open).mockImplementationOnce(async (...args) => {
          const copy = await open(...args);
          if (failure === "sync") {
            vi.spyOn(copy, "sync").mockRejectedValueOnce(full);
            return copy;
          }
          vi.spyOn(copy, "writeFile").mockImplementationOnce(async (data) => {
            await copy.writeFile(data);
            if (failure === "short write") await copy.truncate(2);
            throw full;
          });
          return copy;
        });
      }
      if (failure === "publish") {
        const files = new BroughtFiles(incoming, join(base, "missing-helper"));
        await expect(files.put(piece)).rejects.toThrow("Could not safely place");
      } else {
        await expect(uploadsIn(incoming).put(piece)).rejects.toBe(full);
      }
      expect(await readdir(uploads)).toEqual([]);

      // Someone took the name before the status check and repeated last piece arrived.
      await writeFile(join(uploads, piece.name), "keep");
      vi.mocked(link).mockRejectedValueOnce(crossDevice);
      const retry = uploadsIn(incoming);
      const read = vi.fn(async () => Buffer.from("def"));
      const placed = { name: "film 2.mov", received: 6 };
      expect(
        await Promise.all([retry.put(piece), retry.put({ ...piece, offset: 3, read })]),
      ).toEqual([placed, placed]);
      expect(read).not.toHaveBeenCalled();
      expect(await readFile(join(uploads, piece.name), "utf8")).toBe("keep");
      expect(await readFile(join(uploads, placed.name), "utf8")).toBe("abcdef");
      expect(await readdir(uploads)).toHaveLength(2);
      expect(await readdir(incoming)).toEqual([piece.uploadId + ".done"]);
    } finally {
      vi.mocked(link).mockReset();
      vi.mocked(open).mockReset();
      await rm(base, { recursive: true, force: true });
    }
  },
);

it.each(["success", "failure"])(
  "keeps a name taken during a cross-disk copy (%s)",
  async (outcome) => {
    const base = await mkdtemp(join(tmpdir(), "brought-copy-"));
    try {
      const incoming = join(base, "incoming");
      await mkdir(incoming);
      const uploadId = randomUUID();
      await writeFile(join(incoming, uploadId + ".part"), "abcdef");
      const name = "letter.txt";
      const target = join(base, name);
      vi.mocked(link).mockRejectedValue(Object.assign(new Error("no links"), { code: "ENOTSUP" }));
      vi.mocked(open).mockImplementationOnce(async (...args) => {
        const copy = await open(...args);
        vi.spyOn(copy, "writeFile").mockImplementationOnce(async (data) => {
          await writeFile(target, "mine");
          if (outcome === "failure") throw new Error("copy stopped");
          await copy.writeFile(data);
        });
        return copy;
      });
      const attempt = uploadsIn(incoming).put({
        folder: async () => base,
        name,
        uploadId,
        sizeBytes: 6,
        offset: 0,
        read: null,
      });
      if (outcome === "failure") await expect(attempt).rejects.toThrow("copy stopped");
      else {
        expect(await attempt).toEqual({ name: "letter 2.txt", received: 6 });
        expect(await readFile(join(base, "letter 2.txt"), "utf8")).toBe("abcdef");
      }
      expect(await readFile(target, "utf8")).toBe("mine");
    } finally {
      vi.mocked(link).mockReset();
      await rm(base, { recursive: true, force: true });
    }
  },
);

it("places only one file if the hard link succeeded before an error was reported", async () => {
  const base = await mkdtemp(join(tmpdir(), "brought-link-"));
  try {
    const incoming = join(base, "incoming");
    const piece = {
      folder: async () => base,
      name: "film.mov",
      offset: 0,
      read: async () => Buffer.from("abc"),
      sizeBytes: 3,
      uploadId: randomUUID(),
    };
    vi.mocked(link).mockImplementationOnce(async (...args) => {
      await link(...args);
      throw Object.assign(new Error("lost reply"), { code: "EIO" });
    });
    const placed = { received: 3, name: piece.name };
    expect(await uploadsIn(incoming).put(piece)).toEqual(placed);
    // An inconclusive receipt check must not forget the placement either.
    const unreadable = Object.assign(new Error("cannot check"), { code: "EIO" });
    vi.mocked(lstat).mockRejectedValueOnce(unreadable);
    await expect(uploadsIn(incoming).put(piece)).rejects.toBe(unreadable);
    expect(await uploadsIn(incoming).put({ ...piece, read: null })).toEqual(placed);
    expect(await readFile(join(base, piece.name), "utf8")).toBe("abc");
    expect(await readdir(base)).toHaveLength(2);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

it("never resumes from a published file after an interruption before the receipt", async () => {
  const base = await mkdtemp(join(tmpdir(), "brought-published-"));
  try {
    const incoming = join(base, "incoming");
    await mkdir(incoming);
    const uploadId = randomUUID();
    const partial = join(incoming, uploadId);
    const name = "data.bin";
    const target = join(base, name);
    // The Runner stopped after publishing the link. Somebody edited the visible file.
    await writeFile(partial, "abc");
    await link(partial, target);
    await writeFile(target, "def");

    const result = await uploadsIn(incoming).put({
      folder: async () => base,
      name,
      offset: 0,
      read: async () => Buffer.from("abc"),
      sizeBytes: 3,
      uploadId,
    });
    expect(result).toEqual({ received: 3, name: "data 2.bin" });
    expect(await readFile(join(base, "data 2.bin"), "utf8")).toBe("abc");
    expect(await readFile(target, "utf8")).toBe("def");
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

it.each(["older Runner", "same length", "shorter"])(
  "never resumes a deleted public edit after interrupted publication (%s)",
  async (change) => {
    const base = await mkdtemp(join(tmpdir(), "brought-deleted-"));
    try {
      const incoming = join(base, "incoming");
      const piece = {
        folder: async () => base,
        name: "data.bin",
        offset: 0,
        read: async () => Buffer.from("abc"),
        sizeBytes: 3,
        uploadId: randomUUID(),
      };
      const send = () => uploadsIn(incoming).put(piece);
      const target = join(base, piece.name);
      if (change === "older Runner") {
        await mkdir(incoming);
        const partial = join(incoming, piece.uploadId);
        await writeFile(partial, "abc");
        await link(partial, target);
      } else {
        // Fail the unlink after the real publication, before saving a receipt.
        vi.mocked(rm).mockRejectedValueOnce(new Error("interrupted"));
        await expect(send()).rejects.toThrow("interrupted");
      }
      expect(await readFile(target, "utf8")).toBe("abc");
      await writeFile(target, change === "shorter" ? "d" : "def");
      await rm(target);

      if (change === "shorter") {
        const status = await uploadsIn(incoming).put({ ...piece, read: null });
        expect(status).toEqual({ received: 0, name: null });
      }
      const result = await send();
      expect(result).toEqual({ received: 3, name: piece.name });
      expect(await readFile(target, "utf8")).toBe("abc");
      expect(await send()).toEqual(result);
      expect(await readdir(incoming)).toEqual([piece.uploadId + ".done"]);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  },
);
