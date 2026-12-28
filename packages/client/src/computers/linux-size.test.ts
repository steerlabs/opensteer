import type { LinuxWorkspace } from "@opensteer/control-plane-protocol";
import { expect, it } from "vitest";
import { restartEnds, sizeView } from "./linux-size.js";

const at = (memoryGiB: number, processors: number, usdPerHour: number) => ({
  memoryGiB,
  processors,
  usdPerHour,
});
const [small, ordinary, large] = [at(16, 4, 0.26), at(32, 8, 0.43), at(64, 16, 0.79)];
const largest = at(128, 32, 1.51);
const workspace: LinuxWorkspace = {
  state: "running",
  revision: 1,
  alwaysOn: false,
  keys: [],
  workerLimit: 0,
  activeWorkers: 0,
  size: { now: small, big: ordinary, larger: large, largest, mayGrowBig: false },
};
const wishing = (next: typeof small, now = small): LinuxWorkspace => ({
  ...workspace,
  size: { now, next, larger: large, mayGrowBig: true },
});

it("says the size and its price, and asks for the leave with the prices of what it opens", () => {
  expect(sizeView(workspace)).toEqual({
    title: "16 GB, 4 processors",
    detail: "It costs about $0.26 an hour while it runs.",
    growth: { kind: "growth", big: true },
    growthOn: false,
    growthDetail:
      "It and its agents may then grow to 64 GB, 16 processors, about $0.79 an hour while it runs, and from there to 128 GB, 32 processors, about $1.51 an hour while it runs.",
  });
  expect(sizeView({ ...workspace, size: undefined })).toBeUndefined();
});

it("offers to change now or to stay only while another size is wished", () => {
  expect(sizeView(wishing(large))).toMatchObject({
    detail: "Bigger from its next start: 64 GB, 16 processors, about $0.79 an hour while it runs.",
    keepLabel: "Stay small",
    keep: { kind: "keep-size" },
    restart: { kind: "resize" },
    growth: { kind: "growth", big: false },
  });
  expect(sizeView(wishing(small, large))).toMatchObject({
    detail: expect.stringMatching(/^Smaller from its next start: 16 GB/u),
    keepLabel: "Stay big",
  });
  // Without the leave it can't stay that big, so nothing offers it.
  const { size } = wishing(ordinary, large);
  expect(sizeView({ ...workspace, size: { ...size!, mayGrowBig: false } })).toMatchObject({
    restart: { kind: "resize" },
  });
  expect(sizeView({ ...workspace, size: { ...size!, mayGrowBig: false } })).not.toHaveProperty(
    "keep",
  );
  // Asleep it takes the size as it wakes from power-off. There is nothing to end.
  expect(sizeView({ ...wishing(large), state: "stopped" })).not.toHaveProperty("restart");
});

it("names no price for a computer that was given", () => {
  for (const view of [sizeView(wishing(large), true), sizeView(workspace, true)])
    expect(JSON.stringify(view)).not.toContain("$");
  expect(sizeView(workspace, true)?.detail).toBeNull();
});

it("names all that a restart ends, and says so where there can be more", () => {
  const tasks = [
    { title: "Flights", working: true, programs: [] },
    { title: " ", working: false, programs: ["node server.js in ~/site, port 3000", "tmux"] },
  ];
  expect(restartEnds(tasks, workspace)).toEqual([
    "Flights (goes on by itself afterwards)",
    "Untitled task: node server.js in ~/site, port 3000; tmux",
  ]);
  const unseen = "Possibly programs we can’t see";
  // With a task at work the computer reports nothing else, so nobody knows.
  expect(restartEnds(tasks, { ...workspace, idleBlocker: "opensteer" }).at(-1)).toBe(unseen);
  expect(restartEnds([], { ...workspace, idleBlocker: "ssh" })).toEqual([
    "An open terminal",
    unseen,
  ]);
  expect(
    restartEnds([], { ...workspace, idleBlocker: "program", idleProgram: "postgres" }),
  ).toEqual(["postgres", unseen]);
  // As Linux names it: 15 letters.
  expect(
    restartEnds(tasks.slice(1), {
      ...workspace,
      idleBlocker: "program",
      idleProgram: "opensteer-proce",
    }),
  ).toEqual(["Untitled task: node server.js in ~/site, port 3000; tmux", unseen]);
  // Seen from another Opensteer, or from one too old to say.
  expect(restartEnds(undefined, workspace)).toEqual([unseen]);
  expect(restartEnds([], workspace)).toEqual([]);
  const many = Array.from({ length: 14 }, (_, i) => ({
    title: `Task ${i}`,
    working: false,
    programs: ["a", "b", "c", "d", "e", "f"],
  }));
  const lines = restartEnds(many, { ...workspace, activeWorkers: 2 });
  expect(lines[0]).toBe("Task 0: a; b; c; d and 2 more");
  expect(lines.slice(12)).toEqual(["2 more tasks", "What runs on extra computers now"]);
});
