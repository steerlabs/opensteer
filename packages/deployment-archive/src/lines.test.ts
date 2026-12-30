import { appendFile, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { appendLines, linesIn } from "./index.js";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "archive-lines-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const anyLength = async () => undefined;
const read = async (path: string) => {
  const lines: string[] = [];
  for await (const { line } of linesIn(path)) if (line !== "") lines.push(line);
  return lines;
};

it("reads back what was added, also after half a line that a power cut left", async () => {
  const path = join(root, "lines");
  expect(await read(path)).toEqual([]);
  await appendLines(path, ["one", "two \u2028 of it"], anyLength);
  expect((await stat(path)).mode & 0o077).toBe(0);
  await appendFile(path, '{"half');
  await appendLines(path, ["three"], anyLength);
  expect(await read(path)).toEqual(["one", "two \u2028 of it", '{"half', "three"]);
  const text = await readFile(path, "utf8");
  for await (const { at, line } of linesIn(path))
    expect(Buffer.from(text).subarray(at).toString("utf8").startsWith(line)).toBe(true);
});

it("adds and reads many lines that are longer than what is read at once", async () => {
  const path = join(root, "lines");
  const lines = Array.from({ length: 40 }, (_, at) => `${at} ${"x".repeat(100_000)}`);
  let taken = 0;
  await appendLines(path, lines, async (bytes) => void (taken += bytes));
  expect(await read(path)).toEqual(lines);
  expect(taken).toBe((await stat(path)).size);
  // Whoever has no room for more says so before it is written.
  const full = async () => {
    throw new Error("no room");
  };
  await expect(appendLines(path, lines, full)).rejects.toThrow("no room");
  expect((await stat(path)).size).toBe(taken);
});
