import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { writeFileWhole } from "./deployment-transfer-main.js";

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "opensteer-transfer-main-"));
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

const writeText = (text: string) => (output: NodeJS.WritableStream) =>
  new Promise<string>((resolve, reject) => {
    output.on("error", reject);
    output.end(text, () => resolve(text));
  });

it("puts the file in place, private, only once it is complete", async () => {
  const path = join(directory, "home.osarchive");
  await expect(writeFileWhole(path, writeText("archive"))).resolves.toBe("archive");
  expect(await readFile(path, "utf8")).toBe("archive");
  expect((await stat(path)).mode & 0o777).toBe(0o600);
  expect(await readdir(directory)).toEqual(["home.osarchive"]);
});

it("leaves nothing at the final name when the export fails", async () => {
  const path = join(directory, "home.osarchive");
  await expect(
    writeFileWhole(path, async (output) => {
      output.write("half an archive");
      throw new Error("pg_dump failed");
    }),
  ).rejects.toThrow("pg_dump failed");
  expect(await readdir(directory)).toEqual([]);
});

it("never replaces an existing file", async () => {
  const path = join(directory, "home.osarchive");
  await writeFile(path, "mine");
  await expect(writeFileWhole(path, writeText("archive"))).rejects.toThrow(/already exists/u);
  expect(await readFile(path, "utf8")).toBe("mine");
});
