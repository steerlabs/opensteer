import { LinuxWorkspaceSchema } from "@opensteer/control-plane-protocol";
import { expect, it } from "vitest";
import { linuxAvailabilityDetail } from "./cloud-computer-copy.js";

const workspace = LinuxWorkspaceSchema.parse({
  revision: 1,
  state: "running",
  alwaysOn: true,
  keys: [],
  activeWorkers: 0,
  workerLimit: 0,
  idleMinutes: 15,
});

it("says at its own switch that the month's hours of running with nobody there are used up", () => {
  const until = "2028-08-01T00:00:00.000Z";
  const used = LinuxWorkspaceSchema.parse({ ...workspace, aloneUsedUpUntil: until });
  expect(linuxAvailabilityDetail(used, true)).toBe(
    "This month’s hours of running with nobody there are used up. Until August 1 (UTC), your computer sleeps after 15 quiet minutes with everything left open, and wakes when you need it.",
  );
  expect(linuxAvailabilityDetail(workspace, true)).toBe(
    "Your computer stays on until you stop it.",
  );
  expect(linuxAvailabilityDetail({ ...used, alwaysOn: false }, true)).not.toContain("used up");
  expect(LinuxWorkspaceSchema.parse({ ...workspace, aloneUsedUpUntil: "soon" })).toEqual(workspace);
});
