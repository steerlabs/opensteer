import { expect, it } from "vitest";
import type { LinuxWorkspace } from "./cloud-computers.js";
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
    warning: "The commands running there now stop. You lose their results.",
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

it("offers the current daily amount and choices through the Account maximum", () => {
  const limited = { ...workspace, workerDayUsd: 3, workerDayMostUsd: 7 };
  expect(workersView(limited)?.day).toMatchObject({ usd: 3, choices: [3, 5, 7] });
  expect(workersView({ ...limited, workerDayUsd: 10 })?.day).toMatchObject({
    usd: 7,
    choices: [5, 7],
  });
  expect(workersView({ ...limited, workerDayMostUsd: 3 })?.day?.choices).toEqual([3]);
  const given = workersView({ ...limited, workersTodayUsd: 1.2 }, "given");
  expect(given?.day).toBeUndefined();
  expect(given?.detail).toBe(
    "There is a daily limit. At the limit no new extra computer starts. Running ones still take commands, but end within an hour. When none is left, commands take turns on this computer.",
  );
  expect(workersView({ ...off, workerDayMostUsd: 7 }, "given")?.detail).not.toContain(
    "daily limit",
  );
});

it("shows sandbox hours and list without dollars for a computer on a monthly plan", () => {
  const basePlan = {
    diskGb: 37,
    sandbox: {
      usedCpuSeconds: 28_800, // 2 hours of a 4-processor sandbox
      included: 144_000, // 10 hours of a 4-processor sandbox
      resetsAt: "2027-01-07T18:00:00.000Z",
    },
    alone: {
      usedSeconds: 18_000,
      included: 82_800,
      resetsAt: "2027-02-01T00:00:00.000Z",
      awakeSeconds: 32_400,
    },
    sandboxes: [
      { name: "tests", state: "running" as const, cpus: 3, memoryGiB: 6, purpose: "unit tests" },
      { name: "proto", state: "resting" as const, cpus: 5, memoryGiB: 10 },
      {
        name: "build",
        state: "ended" as const,
        cpus: 3,
        memoryGiB: 6,
        filesUntil: "2027-01-07T18:00:00.000Z",
      },
    ],
  };
  const planned = {
    ...workspace,
    activeWorkers: 1,
    workersTodayUsd: 2.5,
    workerDayUsd: 10,
    workerDayMostUsd: 10,
    plan: basePlan,
  };
  const view = workersView(planned, "personal", "America/New_York");
  expect(view).toMatchObject({
    title: "Sandboxes",
    offTitle: "Turn off sandboxes",
    on: true,
    detail:
      "1 running now. 2 of 10 hours of a 4-processor sandbox used this week. Resets Thursday, January 7, 1 PM.",
    warning:
      "Running sandboxes stop and their open programs close. Sleeping sandboxes stay asleep, and saved files stay. You can turn sandboxes back on any time.",
    sandboxes: [
      {
        name: "tests",
        status: "Running",
        detail: "3 processors, 6 GB · unit tests",
        state: "running",
      },
      { name: "proto", status: "Sleeping", detail: "5 processors, 10 GB", state: "resting" },
      {
        name: "build",
        status: "Ended, files kept until Thursday, January 7, 1 PM",
        detail: "3 processors, 6 GB",
        state: "ended",
      },
    ],
  });
  expect(view?.day).toBeUndefined();
  expect(JSON.stringify(view)).not.toContain("$");
  expect(JSON.stringify(view)).not.toContain("UTC");

  // Second time zone (Tokyo: UTC+9 -> next day 3 AM) and missing time zone (explicit UTC).
  expect(workersView(planned, "personal", "Asia/Tokyo")?.detail).toBe(
    "1 running now. 2 of 10 hours of a 4-processor sandbox used this week. Resets Friday, January 8, 3 AM.",
  );
  expect(workersView(planned, "personal", null)?.detail).toBe(
    "1 running now. 2 of 10 hours of a 4-processor sandbox used this week. Resets Thursday, January 7, 6 PM UTC.",
  );

  // Clock change days (US DST spring-forward 2027-03-14 and fall-back 2027-11-07).
  const springBefore = workersView(
    {
      ...planned,
      plan: {
        ...basePlan,
        sandbox: { ...basePlan.sandbox, pausedUntil: "2027-03-14T06:30:00.000Z" },
      },
    },
    "personal",
    "America/New_York",
  );
  expect(springBefore?.detail).toContain("Sunday, March 14, 1:30 AM.");
  const springAfter = workersView(
    {
      ...planned,
      plan: {
        ...basePlan,
        sandbox: { ...basePlan.sandbox, pausedUntil: "2027-03-14T07:30:00.000Z" },
      },
    },
    "personal",
    "America/New_York",
  );
  expect(springAfter?.detail).toContain("Sunday, March 14, 3:30 AM.");
  const fallBack = workersView(
    {
      ...planned,
      plan: {
        ...basePlan,
        sandbox: { ...basePlan.sandbox, pausedUntil: "2027-11-07T07:00:00.000Z" },
      },
    },
    "personal",
    "America/New_York",
  );
  expect(fallBack?.detail).toContain("Sunday, November 7, 2 AM.");

  // Weekly limit reached without a daily allowance: omits the daily sentence completely.
  const usedUpWithoutDaily = workersView(
    {
      ...planned,
      plan: { ...basePlan, sandbox: { ...basePlan.sandbox, usedCpuSeconds: 144_000 } },
    },
    "linux",
    "America/New_York",
  );
  expect(usedUpWithoutDaily?.detail).toBe(
    "This week’s 10 full speed hours of a 4-processor sandbox are used up. Full speed hours reset Thursday, January 7, 1 PM.",
  );

  // Weekly limit reached with an Account-provided daily allowance.
  const withDaily = workersView(
    {
      ...planned,
      plan: {
        ...basePlan,
        sandbox: { ...basePlan.sandbox, usedCpuSeconds: 144_000, dailyIncluded: 28_800 },
      },
    },
    "linux",
    "America/New_York",
  );
  expect(withDaily?.detail).toBe(
    "This week’s 10 full speed hours of a 4-processor sandbox are used up. You still get 2 hours a day of a 4-processor sandbox at no extra charge. Full speed hours reset Thursday, January 7, 1 PM.",
  );

  // Paused at daily limit: first what happens now, then when it's back, then what one can do.
  const paused = workersView(
    {
      ...planned,
      plan: {
        ...basePlan,
        sandbox: {
          ...basePlan.sandbox,
          usedCpuSeconds: 158_400,
          pausedUntil: "2027-01-03T00:00:00.000Z",
        },
      },
    },
    "linux",
    "America/New_York",
  );
  expect(paused?.detail).toBe(
    "Sandboxes are paused with open programs kept. They resume automatically on Saturday, January 2, 7 PM. You can keep working on your main computer meanwhile.",
  );

  // Plan with 0 sandbox hours hides the dead toggle completely.
  expect(
    workersView({
      ...workspace,
      activeWorkers: 0,
      plan: { ...basePlan, sandbox: { ...basePlan.sandbox, included: 0 }, sandboxes: [] },
    }),
  ).toBeUndefined();
});
