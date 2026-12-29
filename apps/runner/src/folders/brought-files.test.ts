import { randomUUID } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { BroughtFiles } from "./brought-files.js";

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
      const send = () => new BroughtFiles(incoming).put({ ...piece, read: async () => original });
      const check = () => new BroughtFiles(incoming).put({ ...piece, read: null });
      const yesterday = Math.floor(Date.now() / 1_000) - 86_400;
      if (change === "same timestamp") {
        // The last piece is already on disk. Give both files exactly the same modification time.
        await mkdir(incoming);
        const partial = join(incoming, piece.uploadId);
        await writeFile(partial, original);
        await utimes(partial, yesterday, yesterday);
      }
      const first = await send();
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
