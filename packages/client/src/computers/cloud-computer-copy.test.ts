import { LinuxWorkspaceSchema } from "@opensteer/control-plane-protocol";
import { expect, it } from "vitest";
import {
  cloudComputerDeleteWarning,
  cloudComputerStopWorkersWarning,
  cloudComputerSuspendWarning,
  linuxAvailabilityDetail,
} from "./cloud-computer-copy.js";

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
  const until = "2027-02-01T00:00:00.000Z";
  const used = LinuxWorkspaceSchema.parse({ ...workspace, aloneUsedUpUntil: until });
  expect(linuxAvailabilityDetail(used, true, "America/New_York")).toBe(
    "This month’s hours of running with nobody there are used up. Until January 31, 7 PM, your computer sleeps after 15 quiet minutes with everything left open, and wakes when you need it.",
  );
  expect(linuxAvailabilityDetail(used, true, "Asia/Tokyo")).toBe(
    "This month’s hours of running with nobody there are used up. Until February 1, 9 AM, your computer sleeps after 15 quiet minutes with everything left open, and wakes when you need it.",
  );
  expect(linuxAvailabilityDetail(used, true, null)).toBe(
    "This month’s hours of running with nobody there are used up. Until February 1, 12 AM UTC, your computer sleeps after 15 quiet minutes with everything left open, and wakes when you need it.",
  );
  // Across US spring-forward DST (March 14): April 1 midnight UTC is March 31, 8 PM in New York (EDT).
  const afterDst = LinuxWorkspaceSchema.parse({
    ...workspace,
    aloneUsedUpUntil: "2027-04-01T00:00:00.000Z",
  });
  expect(linuxAvailabilityDetail(afterDst, true, "America/New_York")).toContain(
    "Until March 31, 8 PM,",
  );
  expect(linuxAvailabilityDetail(workspace, true)).toBe(
    "Your computer stays on until you stop it.",
  );
  expect(linuxAvailabilityDetail({ ...used, alwaysOn: false }, true)).not.toContain("used up");
  expect(LinuxWorkspaceSchema.parse({ ...workspace, aloneUsedUpUntil: "soon" })).toEqual(workspace);
});

it("explains what On by itself hours are for, and sandbox stop/suspend/delete truth for planned computers", () => {
  const planned = LinuxWorkspaceSchema.parse({
    ...workspace,
    alwaysOn: false,
    plan: {
      size: { now: { memoryGiB: 8, processors: 2 } },
      diskGb: 50,
      timeZone: "America/New_York",
      sandbox: { usedCpuSeconds: 0, included: 864_000, resetsAt: "2027-01-07T18:00:00.000Z" },
      alone: {
        usedSeconds: 43_200,
        included: 540_000,
        resetsAt: "2027-02-01T00:00:00.000Z",
        awakeSeconds: 90_000,
      },
    },
  });
  // Default OFF: tells what the hours are for so nobody thinks they lose them.
  expect(linuxAvailabilityDetail(planned, true, "America/New_York")).toBe(
    "For your own programs, like a website or a bot, that should go on when nobody’s there. Your plan has 150 hours a month for that. 12 used, new ones from January 31, 7 PM.",
  );
  expect(linuxAvailabilityDetail(planned, true, "America/Los_Angeles")).toBe(
    "For your own programs, like a website or a bot, that should go on when nobody’s there. Your plan has 150 hours a month for that. 12 used, new ones from January 31, 4 PM.",
  );
  expect(linuxAvailabilityDetail(planned, true, "Asia/Tokyo")).toBe(
    "For your own programs, like a website or a bot, that should go on when nobody’s there. Your plan has 150 hours a month for that. 12 used, new ones from February 1, 9 AM.",
  );
  // Turned ON: stays awake when nobody's there, with the same clear explanation.
  expect(linuxAvailabilityDetail({ ...planned, alwaysOn: true }, true, "America/New_York")).toBe(
    "Stays awake when nobody’s there. For your own programs, like a website or a bot, that should go on when nobody’s there. Your plan has 150 hours a month for that. 12 used, new ones from January 31, 7 PM.",
  );
  // Old app without plan knowledge still shows no dollars for personalLinux.
  const withoutPlan = { ...planned, plan: undefined };
  expect(linuxAvailabilityDetail(withoutPlan, true)).not.toMatch(/\$|cost money/u);
  expect(cloudComputerStopWorkersWarning(planned, true)).toBe(
    "Shutting down stops running sandboxes and closes their open programs. Sleeping sandboxes stay asleep, and saved files stay.",
  );
  expect(
    cloudComputerSuspendWarning({
      id: "cc_00000000-0000-4000-8000-000000000001" as never,
      status: "ready",
      address: "https://example.opensteer.dev",
      egress: "assigned",
      personalLinux: true,
      workspace: planned,
    }),
  ).toContain("stops running sandboxes. Sleeping sandboxes stay asleep, and saved files stay.");
  expect(cloudComputerDeleteWarning({ personalLinux: true, workspace: planned })).toBe(
    "Your main computer, its installed apps, files and sandboxes will be deleted. Save any work you need to another computer first.",
  );
});
