import { createId } from "@opensteer/core";
import { expect, it } from "vitest";
import { RunMemory } from "./run-memory.js";

const MiB = 1024 ** 2;

it("counts every Run that has started in full until it ends", () => {
  const memory = new RunMemory(16_384 * MiB);
  const runs = [createId("run"), createId("run")];
  expect(memory.required()).toBe((1536 + 768) * MiB);
  for (const run of runs) memory.started(run);
  expect(memory.required()).toBe((3 * 1536 + 768) * MiB);
  memory.ended(runs[0]!);
  memory.ended(runs[0]!);
  expect(memory.required()).toBe((2 * 1536 + 768) * MiB);
});

it("asks for less on a small computer", () => {
  expect(new RunMemory(2048 * MiB).required()).toBe((768 + 384) * MiB);
});
