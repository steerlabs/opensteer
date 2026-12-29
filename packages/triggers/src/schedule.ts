import { CronExpressionParser } from "cron-parser";
import { OpensteerError, TimeZoneSchema } from "@opensteer/core";
import { cronLimitReason, shortCronFields } from "./bounds.js";
import type { TriggerSchedule } from "./models.js";

function parseSchedule(schedule: TriggerSchedule, currentDate: Date) {
  if (schedule.kind === "at") {
    const at = new Date(schedule.at);
    if (!Number.isFinite(at.getTime())) {
      throw invalidSchedule("One-shot schedule time must be a valid ISO-8601 instant");
    }
    return at;
  }
  const timeZone = TimeZoneSchema.safeParse(schedule.timezone);
  if (!timeZone.success) {
    throw invalidSchedule(`Invalid IANA timezone: ${schedule.timezone}`, timeZone.error);
  }
  const reason = cronLimitReason(schedule.expression);
  if (reason) throw invalidSchedule(reason);
  // Saved three- and four-field schedules end at the weekday. Give every
  // missing part its first value without changing the saved expression.
  const fields = shortCronFields(schedule.expression);
  const expression =
    fields?.length === 4
      ? `0 0 ${fields.join(" ")}`
      : fields?.length === 3
        ? `0 0 0 ${fields.join(" ")}`
        : schedule.expression;
  try {
    return CronExpressionParser.parse(expression, { currentDate, tz: schedule.timezone });
  } catch (error) {
    throw invalidSchedule(`Invalid cron expression: ${schedule.expression}`, error);
  }
}

export function validateTriggerSchedule(schedule: TriggerSchedule): void {
  parseSchedule(schedule, new Date());
}

export function firstTriggerFireAt(schedule: TriggerSchedule, now = new Date()): Date {
  const parsed = parseSchedule(schedule, now);
  return parsed instanceof Date ? parsed : parsed.next().toDate();
}

export function nextTriggerFireAfter(schedule: TriggerSchedule, after: Date): Date | null {
  const parsed = parseSchedule(schedule, after);
  return parsed instanceof Date ? null : parsed.next().toDate();
}

function invalidSchedule(message: string, cause?: unknown): OpensteerError {
  return new OpensteerError({
    cause,
    code: "bad_request",
    message,
  });
}
