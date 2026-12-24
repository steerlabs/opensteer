import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { zipSync } from "fflate";
import { afterEach, expect, it } from "vitest";
import { unpackPluginApp } from "./app-archive.js";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

/** Unpacks `file` when the app holding it is held to 1,000 bytes, and says what was unpacked. */
async function unpacked(content: Uint8Array, level: 0 | 9, claims: number) {
  const directory = await mkdtemp(path.join(tmpdir(), "app-archive-"));
  cleanups.push(() => rm(directory, { force: true, recursive: true }));
  const bytes = Buffer.from(zipSync({ "App.app/file": [content, { level }] }));
  // The size it says it takes, in the archive's directory.
  bytes.writeUInt32LE(claims, bytes.indexOf("PK\u0001\u0002") + 24);
  const archive = path.join(directory, "archive.zip");
  await writeFile(archive, bytes);
  await unpackPluginApp(archive, directory, "App", 1_000);
  expect(await readdir(directory)).toEqual(["App.app", "archive.zip"]);
  return await readFile(path.join(directory, "App.app", "file"));
}

it("counts what an app takes, whatever its archive says", async () => {
  const large = Buffer.alloc(1_001, "a");
  await expect(unpacked(large, 0, 1)).rejects.toThrow("not packed as one");
  await expect(unpacked(large, 9, 1_001)).rejects.toThrow("not packed as one");
  // One that is squeezed is only ever given the room it asked for.
  expect(await unpacked(large, 9, 10)).toHaveLength(10);
  expect(await unpacked(Buffer.alloc(1_000, "a"), 0, 1_000)).toHaveLength(1_000);
});
