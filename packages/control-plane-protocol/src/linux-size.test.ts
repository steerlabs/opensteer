import { expect, it } from "vitest";
import type { LinuxWorkspace } from "./cloud-computers.js";
import { sizeView } from "./linux-size.js";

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
