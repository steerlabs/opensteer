import { createId } from "@opensteer/core";
import { describe, expect, it } from "vitest";
import {
  LiveMachineFactsSchema,
  RunnerMachineFactsSchema,
  RunnerToHostMessageSchema,
} from "./index.js";

const fence = {
  bootId: `rbt_00000000-0000-4000-8000-000000000001`,
  connectionGeneration: 1,
  connectionId: `rcn_00000000-0000-4000-8000-000000000001`,
  connectionLeaseId: `rls_00000000-0000-4000-8000-000000000001`,
  runnerId: createId("runner"),
} as const;

const heartbeat = {
  ...fence,
  activeRunIds: [],
  activeTriggerOccurrenceIds: [],
  activeWatchActivationIds: [],
  sentAt: "2026-12-03T00:00:00.000Z",
  type: "runner.heartbeat",
} as const;

const laptop = {
  cpuCount: 10,
  loadAverage1m: 2.31,
  memoryAvailableBytes: 6 * 1024 ** 3,
  memoryTotalBytes: 16 * 1024 ** 3,
  power: { batteryPercent: 84, source: "battery" },
} as const;

describe("runner machine facts", () => {
  it("rides the heartbeat, and the heartbeat stays valid without them", () => {
    expect(RunnerToHostMessageSchema.parse({ ...heartbeat, machine: laptop })).toEqual({
      ...heartbeat,
      machine: laptop,
    });
    expect(RunnerToHostMessageSchema.parse(heartbeat)).toEqual(heartbeat);
  });

  it("accepts a computer without load or power, and mains power without a battery", () => {
    const server = { cpuCount: 2, memoryAvailableBytes: 0, memoryTotalBytes: 2_450 * 1024 ** 2 };
    expect(RunnerMachineFactsSchema.parse(server)).toEqual(server);
    expect(RunnerMachineFactsSchema.parse({ ...server, power: { source: "ac" } })).toEqual({
      ...server,
      power: { source: "ac" },
    });
  });

  it("refuses facts out of bounds or beyond the shape", () => {
    for (const invalid of [
      { ...laptop, memoryTotalBytes: 0 },
      { ...laptop, memoryTotalBytes: 1.5 },
      { ...laptop, memoryTotalBytes: 2 ** 51 },
      { ...laptop, memoryAvailableBytes: -1 },
      { ...laptop, cpuCount: 0 },
      { ...laptop, cpuCount: 2.5 },
      { ...laptop, loadAverage1m: -0.1 },
      { ...laptop, loadAverage1m: Number.POSITIVE_INFINITY },
      { ...laptop, loadAverage1m: Number.NaN },
      { ...laptop, power: { source: "unknown" } },
      { ...laptop, power: { batteryPercent: 101, source: "battery" } },
      { ...laptop, power: { batteryPercent: 50.5, source: "battery" } },
      { ...laptop, power: { source: "ac", surprise: true } },
      { ...laptop, swapBytes: 0 },
    ]) {
      expect(RunnerMachineFactsSchema.safeParse(invalid).success, JSON.stringify(invalid)).toBe(
        false,
      );
    }
    expect(
      RunnerToHostMessageSchema.safeParse({ ...heartbeat, machine: { cpuCount: 4 } }).success,
    ).toBe(false);
  });

  it("adds the Runs a computer executes to its live facts", () => {
    expect(LiveMachineFactsSchema.parse({ ...laptop, runningTasks: 3 })).toEqual({
      ...laptop,
      runningTasks: 3,
    });
    expect(LiveMachineFactsSchema.safeParse(laptop).success).toBe(false);
    expect(LiveMachineFactsSchema.safeParse({ ...laptop, runningTasks: -1 }).success).toBe(false);
  });
});
