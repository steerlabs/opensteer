import type { TriggerSummary } from "@opensteer/triggers/models";
import cronstrue from "cronstrue";
import { describe, expect, it, vi } from "vitest";
import {
  describeRepeating,
  runControl,
  formatNextRun,
  latestRun,
  placeAutomation,
  runOutcome,
  sectionAutomations,
  watchState,
} from "./automation-presentation.js";

const now = new Date(2026, 10, 6, 16, 31).getTime();
const at = (days: number, hours: number, minutes = 0) =>
  new Date(2026, 10, 6 + days, hours, minutes).toISOString();

function automation(overrides: Partial<TriggerSummary> = {}): TriggerSummary {
  return {
    latestOccurrence: null,
    name: "Check the table",
    nextFireAt: at(0, 16, 35),
    pauseReason: null,
    source: {
      kind: "schedule",
      schedule: { expression: "*/5 * * * *", kind: "cron", timezone: "UTC" },
    },
    status: "active",
    updatedAt: at(-1, 9),
    ...overrides,
  } as unknown as TriggerSummary;
}

it("offers Stop for the current manual run until its computer is asked", () => {
  const once = { status: "running" as const, event: { source: { kind: "manual" } }, error: null };
  expect(runControl(once as never)).toBeNull();
  expect(runControl({ ...once, status: "pending" } as never)).toBe("Cancel");
  const manual = { ...once, canStop: true };
  expect(runControl(manual as never)).toBe("Stop");
  expect(runControl({ ...manual, status: "pending" } as never)).toBe("Cancel");
  expect(runControl({ ...manual, error: { stopRequested: true } } as never)).toBeNull();
  expect(runControl({ ...manual, contactLostAt: at(0, 16) } as never)).toBe("Mark unknown");
  expect(runControl({ ...manual, event: { source: { kind: "schedule" } } } as never)).toBeNull();
});

describe("placing automations", () => {
  it("puts one that waits, was stopped or lost contact where its owner looks", () => {
    const active = automation();
    expect(placeAutomation(active, now)).toEqual({ group: "repeating", problem: null });
    expect(placeAutomation({ ...active, waitingReason: "Its task is stopped" }, now)).toEqual({
      group: "attention",
      problem: "Its task is stopped",
    });
    expect(
      placeAutomation({ ...active, pauseReason: "It kept failing", status: "paused" }, now),
    ).toEqual({ group: "attention", problem: "It kept failing" });
    const lost = automation({
      latestOccurrence: {
        completedAt: null,
        contactLostAt: at(-1, 14, 15),
        createdAt: at(-1, 14, 0),
        status: "running",
      } as NonNullable<TriggerSummary["latestOccurrence"]>,
    });
    expect(placeAutomation(lost, now)).toEqual({
      group: "attention",
      problem: expect.stringMatching(
        /^Running as far as Opensteer knows — contact lost yesterday,/u,
      ),
    });
    expect(sectionAutomations([lost, active], now).map(({ id }) => id)).toEqual([
      "attention",
      "repeating",
    ]);
  });

  it("does not blame a pause that happened after the reminder failed", () => {
    const reminder = automation({
      latestOccurrence: {
        status: "failed",
        createdAt: at(0, 10),
        completedAt: at(0, 10, 1),
      } as NonNullable<TriggerSummary["latestOccurrence"]>,
      nextFireAt: null,
      source: { kind: "schedule", schedule: { at: at(0, 10), kind: "at" } },
      status: "paused",
      updatedAt: at(0, 11),
    });
    expect(placeAutomation(reminder, now).group).toBe("attention");
    const warning = sectionAutomations([reminder], now)[0]?.items[0]?.problem;
    expect(warning).toMatch(/Paused.*time has passed/);
    expect(warning).not.toContain("while it was paused");
    const bySystem = { ...reminder, pauseReason: "Its computer was removed." };
    const systemWarning = sectionAutomations([bySystem], now)[0]?.items[0]?.problem;
    expect(systemWarning).toMatch(/Paused by Opensteer.*time has passed/);
    expect(systemWarning).toContain(bySystem.pauseReason);
  });

  it("distinguishes a freshly queued run from one that started or is still waiting", () => {
    const queued = {
      status: "pending",
      createdAt: at(0, 16, 31),
    } as NonNullable<TriggerSummary["latestOccurrence"]>;
    const running = { ...queued, status: "running" as const };
    expect(latestRun(running, now)?.text).toBe("Running now");
    expect(runOutcome(running as never, null, null, now)).toBe("Running now");
    expect(latestRun(queued, now + 60_000)?.text).toBe("Waiting for its computer");
    expect(runOutcome(queued as never, null, null, now + 60_000)).toBe("Waiting for its computer");
    expect.soft(latestRun(queued, now)?.text).toBe("Queued");
    expect(runOutcome(queued as never, null, null, now)).toBe("Queued");
  });

  it("distinguishes a queued or waiting task from one working on the automation's request", () => {
    const script = { status: "succeeded" } as const;
    expect(runOutcome(script as never, "Brief", "queued", now)).toBe("Queued in Brief");
    expect(runOutcome(script as never, "Brief", "starting", now)).toBe("Starting in Brief");
    expect(runOutcome(script as never, "Brief", "waiting", now)).toBe("Waiting in Brief");
    expect(runOutcome(script as never, "Brief", "running", now)).toBe(
      "Opensteer is working in Brief",
    );
    expect(runOutcome({ status: "unknown" } as never, "Brief", "completed", now)).toBe(
      "Outcome unknown",
    );
  });

  it.each([false, true])(
    "leaves a restored reminder uncertain even with a contact loss time (sent: %s)",
    (sent) => {
      const restored = {
        completedAt: at(0, 16, 20),
        contactLostAt: at(0, 16, 20),
        createdAt: at(0, 16, 15),
        error: "Opensteer was restored from a backup. The outcome is unknown.",
        exitCode: null,
        sent,
        source: "schedule",
        status: "unknown",
      } as NonNullable<TriggerSummary["latestOccurrence"]>;
      const reminder = automation({
        latestOccurrence: restored,
        nextFireAt: null,
        source: { kind: "schedule", schedule: { at: restored.createdAt, kind: "at" } },
      });
      const [section] = sectionAutomations([reminder], now);
      expect(section?.id).toBe("attention");
      expect(section?.items[0]?.problem).toBe("We don’t know whether this reminder ran.");
      expect(runOutcome(restored as never, null, null, now)).toBe("Outcome unknown");
    },
  );

  it("places and describes unknown firing outcomes without claiming failure", () => {
    const unknownOccurrence = {
      completedAt: at(0, 16, 20),
      createdAt: at(0, 16, 15),
      status: "unknown",
    } as NonNullable<TriggerSummary["latestOccurrence"]>;
    const once = automation({
      latestOccurrence: unknownOccurrence,
      nextFireAt: null,
      source: { kind: "schedule", schedule: { at: at(0, 16, 15), kind: "at" } },
    });
    expect(placeAutomation(once, now)).toEqual({
      group: "attention",
      problem: "We don’t know whether this reminder ran.",
    });
    expect(latestRun(unknownOccurrence, now)).toEqual({
      text: "Last run outcome unknown",
      tone: "warn",
    });
    expect(runOutcome(unknownOccurrence as never, null, null, now)).toBe("Outcome unknown");
  });

  it("does not show an automation that fails every time as healthy", () => {
    const failed = { createdAt: at(-1, 14), status: "failed", exitCode: 1 } as NonNullable<
      TriggerSummary["latestOccurrence"]
    >;
    expect(placeAutomation(automation({ latestOccurrence: failed }), now)).toEqual({
      group: "attention",
      problem: "It failed the last time it ran (exit 1).",
    });
    expect(
      placeAutomation(automation({ latestOccurrence: { ...failed, status: "succeeded" } }), now)
        .group,
    ).toBe("repeating");
  });

  it("reports a running firing whose computer lost contact on list and detail", () => {
    const contactLostAt = at(-1, 14, 15);
    const lostRunning = {
      completedAt: null,
      contactLostAt,
      createdAt: at(-1, 14, 0),
      status: "running",
    } as NonNullable<TriggerSummary["latestOccurrence"]>;
    const once = automation({
      latestOccurrence: lostRunning,
      nextFireAt: null,
      source: { kind: "schedule", schedule: { at: at(-1, 14, 0), kind: "at" } },
    });
    expect(placeAutomation(once, now).group).toBe("attention");
    expect(placeAutomation(once, now).problem).toContain("Running as far as Opensteer knows");
    const repeating = automation({ latestOccurrence: lostRunning });
    expect(placeAutomation(repeating, now).group).toBe("attention");
    expect(placeAutomation(repeating, now).problem).toContain("Running as far as Opensteer knows");
    const webhook = automation({ latestOccurrence: lostRunning, source: { kind: "webhook" } });
    expect(placeAutomation(webhook, now).group).toBe("attention");
    expect(placeAutomation(webhook, now).problem).toContain("Running as far as Opensteer knows");
    expect(latestRun(lostRunning, now)).toEqual({
      text: expect.stringMatching(/^Running — contact lost yesterday,/u),
      tone: "warn",
    });
    expect(runOutcome(lostRunning as never, null, null, now)).toMatch(
      /^Running as far as Opensteer knows — contact lost yesterday,/u,
    );
  });

  it("reads Stopped for a sent firing ended by a pause and Canceled for one that never started (AA3)", () => {
    const unsent = {
      completedAt: at(0, 16, 20),
      createdAt: at(0, 16, 15),
      sent: false,
      status: "canceled",
    } as NonNullable<TriggerSummary["latestOccurrence"]>;
    const sent = {
      completedAt: at(0, 16, 20),
      createdAt: at(0, 16, 15),
      sent: true,
      status: "canceled",
    } as NonNullable<TriggerSummary["latestOccurrence"]>;
    expect(runOutcome(unsent as never, null, null, now)).toBe("Canceled");
    expect(runOutcome(sent as never, null, null, now)).toBe("Stopped");
    expect(latestRun(unsent, now)).toEqual({ text: "Last run canceled", tone: "muted" });
    expect(latestRun(sent, now)).toEqual({ text: "Last run stopped", tone: "muted" });
    const onceUnsent = automation({
      latestOccurrence: unsent,
      nextFireAt: null,
      source: { kind: "schedule", schedule: { at: at(0, 16, 15), kind: "at" } },
    });
    const onceSent = automation({
      latestOccurrence: sent,
      nextFireAt: null,
      source: { kind: "schedule", schedule: { at: at(0, 16, 15), kind: "at" } },
    });
    expect(placeAutomation(onceUnsent, now).problem).toBe("It was canceled before it ran.");
    expect(placeAutomation(onceSent, now).problem).toBe("It was stopped while running.");
  });

  it("reports a removed computer distinctly from lost contact when an occurrence is unknown (AA14.8)", () => {
    const removedUnknown = {
      completedAt: at(0, 16, 20),
      createdAt: at(0, 16, 15),
      error: "Outcome unknown: the computer was removed while this firing was running.",
      status: "unknown",
    } as NonNullable<TriggerSummary["latestOccurrence"]>;
    const onceRemoved = automation({
      latestOccurrence: removedUnknown,
      nextFireAt: null,
      source: { kind: "schedule", schedule: { at: at(0, 16, 15), kind: "at" } },
    });
    expect(placeAutomation(onceRemoved, now)).toEqual({
      group: "attention",
      problem: "Its computer was removed while it was running.",
    });
  });

  it("shows stored exit codes for failed, unknown, and stopped outcomes (AB2)", () => {
    const unknownExit3 = {
      completedAt: at(0, 16, 20),
      createdAt: at(0, 16, 15),
      exitCode: 3,
      status: "unknown",
    } as NonNullable<TriggerSummary["latestOccurrence"]>;
    const failedExit2 = {
      completedAt: at(0, 16, 20),
      createdAt: at(0, 16, 15),
      exitCode: 2,
      status: "failed",
    } as NonNullable<TriggerSummary["latestOccurrence"]>;
    const stoppedExit0 = {
      completedAt: at(0, 16, 20),
      createdAt: at(0, 16, 15),
      exitCode: 0,
      sent: true,
      status: "canceled",
    } as NonNullable<TriggerSummary["latestOccurrence"]>;

    expect(runOutcome(unknownExit3 as never, null, null, now)).toBe("Outcome unknown (exit 3)");
    expect(latestRun(unknownExit3, now)).toEqual({
      text: "Last run outcome unknown (exit 3)",
      tone: "warn",
    });
    expect(runOutcome(failedExit2 as never, null, null, now)).toBe("Failed (exit 2)");
    expect(latestRun(failedExit2, now)).toEqual({
      text: "Last run failed (exit 2)",
      tone: "bad",
    });
    expect(runOutcome(stoppedExit0 as never, null, null, now)).toBe("Stopped (exit 0)");
    expect(latestRun(stoppedExit0, now)).toEqual({
      text: "Last run stopped (exit 0)",
      tone: "muted",
    });

    const onceExit3 = automation({
      latestOccurrence: unknownExit3,
      nextFireAt: null,
      source: { kind: "schedule", schedule: { at: at(0, 16, 15), kind: "at" } },
    });
    expect(placeAutomation(onceExit3, now)).toEqual({
      group: "attention",
      problem: "It ended without saying whether its effect happened (exit 3).",
    });
  });

  it("places a halted watch in attention with pause-and-resume instructions (AB3)", () => {
    const haltedWatch = automation({
      latestOccurrence: { status: "failed" } as NonNullable<TriggerSummary["latestOccurrence"]>,
      source: { kind: "watch" },
      watch: {
        lastError:
          "Watch stopped restarting because prior process containment could not be verified.",
        observed: "halted",
      },
    });
    expect(placeAutomation(haltedWatch, now)).toEqual({
      group: "attention",
      problem:
        "Stopped and will not restart until you pause and resume it — check its computer for leftover processes.",
    });
  });

  it("qualifies a running watch when its computer is out of contact (AB8)", () => {
    const contactLostAt = at(-1, 14, 15);
    const lostWatch = automation({
      source: { kind: "watch" },
      watch: {
        contactLostAt,
        lastError: null,
        observed: "running",
      } as NonNullable<TriggerSummary["watch"]>,
    });
    expect(placeAutomation(lostWatch, now)).toEqual({
      group: "attention",
      problem: expect.stringMatching(
        /^Computer out of contact since yesterday, .*may still be running there\.$/u,
      ),
    });
    expect(watchState("running", contactLostAt, now)).toEqual({
      text: expect.stringMatching(
        /^Computer out of contact since yesterday, .*may still be running$/u,
      ),
      tone: "warn",
    });
  });
});

it("names another time zone as it is called now, not as it was in 1970", () => {
  const timezone = "America/Anchorage";
  const named = (date: Date) =>
    new Intl.DateTimeFormat(undefined, { timeZone: timezone, timeZoneName: "longGeneric" })
      .formatToParts(date)
      .find(({ type }) => type === "timeZoneName")!.value;
  expect(named(new Date())).not.toBe(named(new Date(0)));
  expect(describeRepeating({ expression: "0 8 * * *", kind: "cron", timezone })).toContain(
    `(${named(new Date())})`,
  );
});

it("explains a saved short schedule only on its detail page", () => {
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const schedule = { expression: "9 * * *", kind: "cron", timezone } as const;
  const note =
    "This schedule is missing a part, so it runs once at the first matching time. Check it.";
  expect(describeRepeating(schedule)).not.toContain(note);
  expect(describeRepeating(schedule, "detail")).toBe(`${describeRepeating(schedule)}\n${note}`);
  for (const expression of ["@daily", "0 9 * * *", "15 0 9 * * *"]) {
    const full = { ...schedule, expression };
    expect(describeRepeating(full, "detail")).toBe(describeRepeating(full));
  }
});

it("says when a schedule exceeds the limit", () => {
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const expression = "*,*,*,*,* 9 * * *";
  const format = vi.spyOn(cronstrue, "toString");
  try {
    expect(describeRepeating({ expression, kind: "cron", timezone })).toBe(
      `Invalid cron expression: ${expression}`,
    );
    expect(format).not.toHaveBeenCalled();
  } finally {
    format.mockRestore();
  }
});

describe("the next run", () => {
  it("counts down today, then names the day", () => {
    expect(formatNextRun(at(0, 16, 35), now).day).toBe("in 4 min");
    expect(formatNextRun(at(0, 18), now).day).toBe("in 1 h 29 min");
    expect(formatNextRun(at(1, 3), now).day).toBe("Tomorrow");
    expect(formatNextRun(at(3, 9), now).day).toMatch(/^[A-Z][a-z]{2}$/);
    expect(formatNextRun(at(20, 9), now).day).toMatch(/Nov 26|26 Nov/);
  });
});
