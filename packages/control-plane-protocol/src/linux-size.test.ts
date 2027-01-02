import { expect, it } from "vitest";
import { z } from "zod";
import { LinuxWorkspaceSchema, type LinuxWorkspace } from "./cloud-computers.js";
import { sizeView } from "./linux-size.js";
import { workersView } from "./linux-workers.js";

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

it("shows flat plan size and disk from plan.size without dollars, Stay big, or May grow big", () => {
  const basePlan = {
    size: { now: { memoryGiB: 8, processors: 2 } },
    diskGb: 50,
    sandbox: { usedCpuSeconds: 0, included: 864_000, resetsAt: "2027-01-07T18:00:00.000Z" },
    alone: {
      usedSeconds: 0,
      included: 540_000,
      resetsAt: "2027-02-01T00:00:00.000Z",
      awakeSeconds: 0,
    },
  };
  const planned: LinuxWorkspace = {
    ...workspace,
    size: undefined,
    plan: basePlan,
  };
  expect(sizeView(planned)).toEqual({
    title: "8 GB, 2 processors, 50 GB disk",
    detail: "Included in your plan.",
    growth: undefined,
    growthOn: false,
    growthDetail: null,
  });
  // Missing plan.size returns undefined (no size row, nothing broken).
  expect(sizeView({ ...planned, plan: { ...basePlan, size: undefined } })).toBeUndefined();
  // Plan upgrade: size and disk change after shutdown and start; Restart now comes from plan.size.next, no Stay small/big.
  const upgraded: LinuxWorkspace = {
    ...planned,
    plan: {
      ...basePlan,
      size: { now: { memoryGiB: 8, processors: 2 }, next: { memoryGiB: 16, processors: 4 } },
      nextDiskGb: 125,
    },
  };
  const up = sizeView(upgraded);
  expect(up).toEqual({
    title: "8 GB, 2 processors, 50 GB disk",
    detail:
      "Changes to 16 GB, 4 processors and a 125 GB disk after you shut it down and start it again. Sleep and wake keeps the current size.",
    restart: { kind: "resize" },
    growth: undefined,
    growthOn: false,
    growthDetail: null,
  });
  expect(JSON.stringify(up)).not.toContain("$");
  // Stopped: Restart now is absent even with plan.size.next.
  expect(sizeView({ ...upgraded, state: "stopped" })).not.toHaveProperty("restart");
  // Plan downgrade: no dead Stay big button.
  const downgraded: LinuxWorkspace = {
    ...planned,
    plan: {
      ...basePlan,
      size: { now: { memoryGiB: 16, processors: 4 }, next: { memoryGiB: 8, processors: 2 } },
    },
  };
  const down = sizeView(downgraded);
  expect(down).not.toHaveProperty("keep");
  expect(down?.detail).toBe(
    "Changes to 8 GB, 2 processors after you shut it down and start it again. Sleep and wake keeps the current size.",
  );
  // Disk-only growth.
  const diskOnly = sizeView({ ...planned, plan: { ...basePlan, nextDiskGb: 125 } });
  expect(diskOnly?.detail).toBe(
    "Your disk grows to 125 GB after you shut it down and start it again. Sleep and wake keeps the current disk.",
  );
});

it("lets the last released app schema (Host API min 80) read a planned server payload with no price, Stay small, May grow big, or broken workers row", () => {
  // Exact pre-plan LinuxWorkspaceSchema shape: omits `plan` and `aloneUsedUpUntil` (stripped by z.object).
  const ReleasedLinuxWorkspaceSchema = z.object({
    revision: z.number().int().nonnegative(),
    state: z.enum(["available", "starting", "running", "stopping", "stopped", "failed"]),
    alwaysOn: z.boolean(),
    keepRunningOff: z.literal(true).optional().catch(undefined),
    autoWake: z.literal(true).optional(),
    size: LinuxWorkspaceSchema.shape.size,
    keys: LinuxWorkspaceSchema.shape.keys,
    activeWorkers: z.number().int().nonnegative(),
    workerLimit: z.number().int().nonnegative(),
    workersTodayUsd: z.number().nonnegative().optional(),
    workerDayUsd: z.number().int().positive().optional().catch(undefined),
    workerDayMostUsd: z.number().int().positive().optional().catch(undefined),
    workerAccess: LinuxWorkspaceSchema.shape.workerAccess,
  });

  // Server payload for a planned computer (upgrading 8 GB -> 16 GB): no top-level `size`, no `*Usd`.
  const serverWirePayload = {
    revision: 4,
    state: "running" as const,
    alwaysOn: false,
    keys: [],
    activeWorkers: 0,
    workerLimit: 4,
    workerAccess: { revision: 2, limit: 20 },
    plan: {
      size: { now: { memoryGiB: 8, processors: 2 }, next: { memoryGiB: 16, processors: 4 } },
      diskGb: 50,
      nextDiskGb: 125,
      timeZone: "America/New_York",
      sandbox: { usedCpuSeconds: 172_800, included: 864_000, resetsAt: "2027-01-07T18:00:00.000Z" },
      alone: {
        usedSeconds: 43_200,
        included: 540_000,
        resetsAt: "2027-02-01T00:00:00.000Z",
        awakeSeconds: 90_000,
      },
    },
  };

  // Current schema keeps plan.size and omits top-level size.
  const current = LinuxWorkspaceSchema.parse(serverWirePayload);
  expect(current.size).toBeUndefined();
  expect(current.plan?.size?.next).toEqual({ memoryGiB: 16, processors: 4 });

  // Last released app parses it cleanly, stripping unknown `plan`.
  const oldAppView = ReleasedLinuxWorkspaceSchema.parse(serverWirePayload) as LinuxWorkspace;
  expect(oldAppView).not.toHaveProperty("plan");
  expect(oldAppView.size).toBeUndefined();
  expect(oldAppView.workerDayUsd).toBeUndefined();
  expect(oldAppView.workersTodayUsd).toBeUndefined();

  // Old app renders NO size row (no hourly price, no Stay small, no May grow big).
  expect(sizeView(oldAppView)).toBeUndefined();

  // Old app's workersView shows no dollars and no "At most a day" control across all summaries.
  for (const summary of ["personal", "linux", "given"] as const) {
    const workers = workersView(oldAppView, summary);
    expect(workers).toBeDefined();
    expect(workers?.day).toBeUndefined();
    expect(JSON.stringify(workers)).not.toContain("$");
    expect(JSON.stringify(workers)).not.toContain("Stay small");
    expect(JSON.stringify(workers)).not.toContain("May grow big");
  }
  // When a plan includes 0 sandbox hours, server sends workerLimit: 0 and workerAccess.limit: 0 -> old app hides the switch.
  const zeroSandboxOld = ReleasedLinuxWorkspaceSchema.parse({
    ...serverWirePayload,
    workerLimit: 0,
    workerAccess: { revision: 2, limit: 0 },
  }) as LinuxWorkspace;
  expect(workersView(zeroSandboxOld, "personal")).toBeUndefined();
});
