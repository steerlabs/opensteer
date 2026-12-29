import { CronExpressionParser } from "cron-parser";
import parser from "cron-parser/package.json" with { type: "json" };
import { describe, expect, it, vi } from "vitest";
import { OpensteerError } from "@opensteer/core";
import { firstTriggerFireAt, nextTriggerFireAfter, validateTriggerSchedule } from "./schedule.js";

describe("trigger schedules", () => {
  it("evaluates cron expressions in their IANA timezone", () => {
    const schedule = {
      expression: "0 9 * * *",
      kind: "cron" as const,
      timezone: "America/Los_Angeles",
    };
    expect(firstTriggerFireAt(schedule, new Date("2026-07-01T15:00:00.000Z")).toISOString()).toBe(
      "2026-07-01T16:00:00.000Z",
    );
    expect(
      nextTriggerFireAfter(schedule, new Date("2026-07-01T16:00:00.000Z"))?.toISOString(),
    ).toBe("2026-07-02T16:00:00.000Z");
  });

  it("rejects invalid timezones and cron syntax", () => {
    for (const [schedule, message] of [
      [{ expression: "nope", kind: "cron", timezone: "UTC" }, "Invalid cron expression: nope"],
      [
        { expression: "0 9 * * *", kind: "cron", timezone: "Mars/Base" },
        "Invalid IANA timezone: Mars/Base",
      ],
    ] as const) {
      try {
        validateTriggerSchedule(schedule);
        throw new Error("Expected schedule validation to fail");
      } catch (error) {
        expect(error).toBeInstanceOf(OpensteerError);
        expect(error).toMatchObject({ code: "bad_request", message, retryable: false });
      }
    }
  });

  it("keeps a one-shot instant and has no later firing", () => {
    const schedule = { kind: "at", at: "2027-02-12T09:00:00Z" } as const;
    const at = new Date(schedule.at);
    expect(firstTriggerFireAt(schedule)).toEqual(at);
    expect(nextTriggerFireAfter(schedule, at)).toBeNull();
  });

  it("rejects invalid one-shot instants as a caller error", () => {
    expect(() => validateTriggerSchedule({ at: "not-a-date", kind: "at" })).toThrowError(
      expect.objectContaining({
        code: "bad_request",
        message: "One-shot schedule time must be a valid ISO-8601 instant",
      }),
    );
  });
});

describe("cron fields", () => {
  it.each([
    "0".repeat(248) + " 9 * * *",
    "*,*,*,*,* 9 * * *",
    "?,?,?,?,0-16 9 * * *",
    "0-59/2,".repeat(8) + "0-16 9 * * *",
    "0-59/2,".repeat(8) + "0-59/2 9 * * *",
    "H/1,H/1,H/1,H/1,H/1 9 * * *",
    "H(0-256)/1 9 * * *",
    "0,H(1-512)/2 9 * * *",
  ])("checks %s before reading the calendar", (expression) => {
    const schedule = { expression, kind: "cron", timezone: "UTC" } as const;
    const parse = vi.spyOn(CronExpressionParser, "parse").mockImplementation(() => {
      throw new Error("Unexpected calendar read");
    });
    try {
      for (const read of [validateTriggerSchedule, firstTriggerFireAt, nextTriggerFireAfter]) {
        expect(() => read(schedule, new Date())).toThrowError(
          expect.objectContaining({
            code: "bad_request",
            message: `Invalid cron expression: ${expression}`,
            retryable: false,
          }),
        );
      }
      expect(parse).not.toHaveBeenCalled();
    } finally {
      parse.mockRestore();
    }
  });

  it.each([
    "0".repeat(247) + " 9 * * *",
    "0-59/2,".repeat(8) + "0-15 9 * * *",
    Array.from({ length: 60 }, (_, i) => i).join(",") + " 9 * * *",
    "0-19/2,20-39/3,40-59/5 9 * * MON-FRI",
    "*/15 8-17 ? JAN,MAR MON#2",
    "0 0 9 L * *",
    "@weekdays",
    "H H(8-17) * * MON-FRI",
    "H(0-59)/5 9 * * *",
    "H/10 9 * * *",
    "H(0-14)/5,H(15-29)/5 9 * * MON-FRI",
    "0 9 * H(JAN-DEC)/3 MON",
  ])("accepts %s", (expression) => {
    validateTriggerSchedule({ expression, kind: "cron", timezone: "UTC" });
  });
});

describe("stored cron schedules", () => {
  it("uses the parser version compared across 192 schedule and time zone pairs", () => {
    expect(parser.version).toBe("5.8.1");
  });

  it("tracks the parser's four-field default separately from the Home's schedule", () => {
    const currentDate = new Date("2027-01-01T09:00Z");
    const parsed = CronExpressionParser.parse("9 1 * *", { currentDate, tz: "UTC" });
    expect(parsed.next().toDate()).toEqual(new Date("2027-01-01T09:00:01Z"));
  });

  it.each([
    ["9 * * *", "UTC", "2027-01-01T08:59:59Z", "2027-01-01T09:00Z", "2027-01-02T09:00Z"],
    ["1 * *", "UTC", "2027-01-31T23:59:59Z", "2027-02-01T00:00Z", "2027-03-01T00:00Z"],
    ["* * MON", "UTC", "2027-03-14T23:59:59Z", "2027-03-15T00:00Z", "2027-03-22T00:00Z"],
    [
      "2 * * *",
      "America/New_York",
      "2027-03-14T06:59:58Z",
      "2027-03-14T07:00Z",
      "2027-03-15T06:00Z",
    ],
    [
      "1 * * *",
      "America/New_York",
      "2027-11-07T04:59:58Z",
      "2027-11-07T05:00Z",
      "2027-11-08T06:00Z",
    ],
    ["@daily", "UTC", "2027-01-01T23:59:59Z", "2027-01-02T00:00Z", "2027-01-03T00:00Z"],
    ["* 0 9 * * *", "UTC", "2027-01-01T08:59:59Z", "2027-01-01T09:00Z", "2027-01-01T09:00:01Z"],
  ])("uses the first matching time for %s in %s", (expression, timezone, from, first, next) => {
    const schedule = { expression, kind: "cron", timezone } as const;
    expect(firstTriggerFireAt(schedule, new Date(from))).toEqual(new Date(first));
    expect(nextTriggerFireAfter(schedule, new Date(first))).toEqual(new Date(next));
  });

  it.each([
    ["30 1 * * *", "Antarctica/Troll", "2027-03-27T01:30Z", "2027-03-28T23:30Z"],
    ["30 2 * * *", "Antarctica/Troll", "2027-03-27T02:30Z", "2027-03-29T00:30Z"],
    ["9 1 * *", "UTC", "2027-01-01T09:00Z", "2027-02-01T09:00Z"],
    ["0 9 * * 0,7", "UTC", "2027-01-01T00:00Z", "2027-01-03T09:00Z"],
    ["0 9 * * *", "America/New_York", "2027-03-13T14:00Z", "2027-03-14T13:00Z"],
    ["0 9 * * *", "America/New_York", "2027-11-06T13:00Z", "2027-11-07T14:00Z"],
    ["0 9 * * *", "America/Los_Angeles", "2027-03-13T17:00Z", "2027-03-14T16:00Z"],
    ["0 9 * * *", "America/Los_Angeles", "2027-11-06T16:00Z", "2027-11-07T17:00Z"],
    ["0 9 * * *", "Europe/Berlin", "2027-03-27T08:00Z", "2027-03-28T07:00Z"],
    ["0 9 * * *", "Europe/Berlin", "2027-10-30T07:00Z", "2027-10-31T08:00Z"],
    ["0 9 * * *", "Asia/Kolkata", "2027-03-13T03:30Z", "2027-03-14T03:30Z"],
    ["0 9 29 2 *", "UTC", "2027-02-28T09:00Z", "2028-02-29T09:00Z"],
    ["0 9 31 * *", "UTC", "2027-01-31T09:00Z", "2027-03-31T09:00Z"],
  ])("reads %s in %s after %s", (expression, timezone, from, expected) => {
    const schedule = { expression, kind: "cron", timezone } as const;
    expect(firstTriggerFireAt(schedule, new Date(from))).toEqual(new Date(expected));
    expect(nextTriggerFireAfter(schedule, new Date(from))).toEqual(new Date(expected));
  });
});
