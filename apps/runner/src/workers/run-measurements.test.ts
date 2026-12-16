import { expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { JsonRunnerLogger } from "../runtime/logger.js";
import { RunMeasurements } from "./run-measurements.js";
import { GroupMemory } from "./group-memory.js";

vi.mock("node:fs", () => ({ readFileSync: vi.fn() }));

it("records first milestones once and attributes NFS deltas to the whole computer", () => {
  vi.mocked(readFileSync)
    .mockReturnValueOnce("io 100 22\n")
    .mockReturnValueOnce("io 300 44\n")
    .mockReturnValueOnce("io 550 60\n");
  const m = new RunMeasurements();
  expect(m.worked).toBe(false);
  m.mark("firstEvent");
  m.mark("firstEvent");
  expect(m.worked).toBe(false);
  m.mark("firstVisible");
  expect(m.worked).toBe(true);
  const memory = new GroupMemory();
  memory.sample("anon 800\nfile 356", 4000);
  memory.sample("anon 0\nfile 100", 3900);
  const write = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  new JsonRunnerLogger().info("run.measurements", m.finish({ memory, peakBytes: 1200 }));
  const line = String(write.mock.calls[0]![0]);
  write.mockRestore();
  expect(JSON.parse(line)).toMatchObject({
    message: "run.measurements",
    dispatch: expect.any(Number),
    firstEvent: expect.any(Number),
    firstVisible: expect.any(Number),
    computerNfsReadBytesAtFirstEvent: 200,
    computerNfsReadBytes: 450,
    memoryPeakBytes: 1200,
    peak_anon: 800,
    peak_file: 356,
    exit_anon: 0,
    exit_file: 100,
    availableBefore: 4000,
    availableAfter: 3900,
  });
});
