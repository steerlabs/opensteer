import type { LinuxWorkspace } from "@opensteer/control-plane-protocol";
import { expect, it } from "vitest";
import { workersView } from "./linux-workers.js";

const workspace: LinuxWorkspace = {
  state: "running",
  revision: 1,
  alwaysOn: false,
  keys: [],
  workerLimit: 128,
  activeWorkers: 0,
  workerAccess: { revision: 3, limit: 64 },
};
const off = { ...workspace, workerAccess: { revision: 4, limit: 0 } };

it("is one switch that asks for as many as the Account allows, or for none", () => {
  expect(workersView(workspace)).toEqual({
    on: true,
    detail: "Tests and builds run on temporary computers, so this one stays free.",
    change: { kind: "stop-workers", accessRevision: 3 },
  });
  expect(workersView(off)).toEqual({
    on: false,
    detail: "Tests and builds take turns on this computer.",
    change: { kind: "allow-workers", accessRevision: 4, limit: 64, durationHours: null },
  });
  expect(workersView({ ...off, workerLimit: 4 })?.change).toMatchObject({ limit: 4 });
});

it("says what it cost today and what turning it off now would lose", () => {
  const busy = { ...workspace, activeWorkers: 3, workersTodayUsd: 0.418 };
  expect(workersView(busy)).toMatchObject({
    detail: expect.stringContaining("3 at work now. Today: $0.42."),
    warning: expect.stringContaining("results of those commands are lost"),
  });
  expect(workersView({ ...workspace, workersTodayUsd: 0.004 })?.detail).toContain(
    "Today: less than $0.01.",
  );
  expect(workersView({ ...workspace, workersTodayUsd: 0 })?.detail).toContain("Today: $0.00.");
});

it("says what they may cost a day and lets its owner choose, where it costs them anything", () => {
  const limited = { ...workspace, workersTodayUsd: 3.2, workerDayUsd: 15 };
  expect(workersView(limited)).toMatchObject({
    detail: expect.stringContaining("Today: $3.20 of $15."),
    day: { usd: 15, choices: [5, 10, 15, 20, 50, 100] },
  });
  expect(workersView(limited, "personal")?.detail).toBe("$3.20 of $15 today");
  expect(JSON.stringify(workersView(limited, "given"))).not.toMatch(/\$|"day"/u);
  // Off, or from an Account that has no such limit, there is nothing to choose.
  expect(workersView({ ...limited, workerAccess: off.workerAccess })).not.toHaveProperty("day");
  expect(workersView({ ...workspace, workersTodayUsd: 3.2 })).not.toHaveProperty("day");
});

it("can always be turned off, and on only while the computer runs and has them", () => {
  expect(workersView({ ...off, state: "stopped" })?.change).toBeUndefined();
  expect(workersView({ ...workspace, state: "stopping", workerLimit: 0 })?.change).toMatchObject({
    kind: "stop-workers",
  });
  expect(workersView({ ...off, workerLimit: 0 })).toBeUndefined();
  expect(workersView({ ...workspace, workerAccess: undefined })).toBeUndefined();
});
