import type { HostClient } from "./client.js";
import { mutationIdempotencyKey } from "./rpc-result.js";

const indefinite = { label: "Indefinitely", until: "9999-12-31T23:59:59.000Z" };
const localDateTimePattern = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/;

export function isIndefiniteReminder(until: string): boolean {
  return until === indefinite.until;
}

export function reminderTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

export function reminderTimeZoneLabel(
  timeZone = reminderTimeZone(),
  at: Date = new Date(),
): string {
  try {
    const short = new Intl.DateTimeFormat(undefined, {
      timeZone,
      timeZoneName: "short",
    })
      .formatToParts(at)
      .find((part) => part.type === "timeZoneName")?.value;
    return short && short !== timeZone ? `${timeZone} (${short})` : timeZone;
  } catch {
    return timeZone;
  }
}

export function reminderTime(until: string): string {
  return until === indefinite.until
    ? indefinite.label
    : new Date(until).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

export function reminderTimeInZone(until: string, timeZone = reminderTimeZone()): string {
  if (until === indefinite.until) return indefinite.label;
  const at = new Date(until);
  if (Number.isNaN(at.getTime())) return until;
  try {
    return new Intl.DateTimeFormat(undefined, {
      timeZone,
      month: "short",
      day: "numeric",
      year: "numeric",
      hour: "numeric",
      minute: "2-digit",
      timeZoneName: "short",
    }).format(at);
  } catch {
    return reminderTime(until);
  }
}

function zonedWallTimeParts(at: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(at);
  const read = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((part) => part.type === type)?.value ?? Number.NaN);
  return {
    year: read("year"),
    month: read("month"),
    day: read("day"),
    hour: read("hour") % 24,
    minute: read("minute"),
    second: read("second"),
  };
}

function parseWallTimeInZone(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  timeZone: string,
): Date | null {
  const calendarCheck = new Date(Date.UTC(year, month - 1, day));
  if (
    Number.isNaN(calendarCheck.getTime()) ||
    calendarCheck.getUTCFullYear() !== year ||
    calendarCheck.getUTCMonth() !== month - 1 ||
    calendarCheck.getUTCDate() !== day
  ) {
    return null;
  }
  try {
    const targetUtc = Date.UTC(year, month - 1, day, hour, minute, second, 0);
    const offsetAt = (instantMs: number) => {
      const parts = zonedWallTimeParts(new Date(instantMs), timeZone);
      return (
        Date.UTC(
          parts.year,
          parts.month - 1,
          parts.day,
          parts.hour,
          parts.minute,
          parts.second,
          0,
        ) - instantMs
      );
    };
    const first = targetUtc - offsetAt(targetUtc);
    const secondPass = targetUtc - offsetAt(first);
    // Match local Date's first occurrence in a repeated hour. Check that the
    // previous day's offset still applies so gaps keep their existing behavior.
    const previousOffset = offsetAt(secondPass - 86_400_000);
    const earlier = targetUtc - previousOffset;
    if (earlier < secondPass && offsetAt(earlier) === previousOffset) return new Date(earlier);
    const at = new Date(secondPass);
    return Number.isNaN(at.getTime()) ? null : at;
  } catch {
    return null;
  }
}

export function parseLocalReminderTime(raw: string, timeZone?: string): Date | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const match = localDateTimePattern.exec(trimmed);
  if (match) {
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const hour = Number(match[4]);
    const minute = Number(match[5]);
    const second = match[6] ? Number(match[6]) : 0;
    if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
      return null;
    }
    if (timeZone && timeZone !== reminderTimeZone()) {
      const zoned = parseWallTimeInZone(year, month, day, hour, minute, second, timeZone);
      if (zoned) return zoned;
    }
    const at = new Date(year, month - 1, day, hour, minute, second, 0);
    if (
      Number.isNaN(at.getTime()) ||
      at.getFullYear() !== year ||
      at.getMonth() !== month - 1 ||
      at.getDate() !== day
    ) {
      return null;
    }
    return at;
  }
  const fallback = new Date(trimmed.replace(" ", "T"));
  return Number.isNaN(fallback.getTime()) ? null : fallback;
}

export interface CustomReminderDraft {
  readonly value: string;
  readonly timeZone: string;
  readonly enteredUntil: string | null;
}

export type CustomReminderResolution =
  | { readonly kind: "invalid" }
  | { readonly kind: "past" }
  | { readonly kind: "ready"; readonly until: string }
  | {
      readonly kind: "zone-changed";
      readonly enteredTimeZone: string;
      readonly currentTimeZone: string;
      readonly originalUntil: string | null;
      readonly originalAhead: boolean;
      readonly currentUntil: string | null;
      readonly currentAhead: boolean;
    };

export function createCustomReminderDraft(timeZone = reminderTimeZone()): CustomReminderDraft {
  return { value: "", timeZone, enteredUntil: null };
}

export function updateCustomReminderDraft(
  value: string,
  timeZone = reminderTimeZone(),
): CustomReminderDraft {
  const at = parseLocalReminderTime(value, timeZone);
  return {
    value,
    timeZone,
    enteredUntil: at ? at.toISOString() : null,
  };
}

export function editCustomReminderDraft(
  current: CustomReminderDraft,
  value: string,
  shownTimeZone: string,
): CustomReminderDraft {
  if (!value.trim()) return { value, timeZone: shownTimeZone, enteredUntil: null };
  const anchorZone = current.value.trim() ? current.timeZone : shownTimeZone;
  return updateCustomReminderDraft(value, anchorZone);
}

export function resolveCustomReminderDraft(
  draft: CustomReminderDraft,
  now: Date = new Date(),
  currentTimeZone = reminderTimeZone(),
): CustomReminderResolution {
  if (!draft.value.trim()) return { kind: "invalid" };
  const currentAt = parseLocalReminderTime(draft.value, currentTimeZone);
  const currentUntil = currentAt ? currentAt.toISOString() : null;
  const originalAt = draft.enteredUntil ? new Date(draft.enteredUntil) : null;
  const originalUntil =
    originalAt && !Number.isNaN(originalAt.getTime()) ? originalAt.toISOString() : null;

  if (!currentAt && !originalAt) return { kind: "invalid" };

  if (draft.timeZone !== currentTimeZone && originalUntil !== currentUntil) {
    return {
      kind: "zone-changed",
      enteredTimeZone: draft.timeZone,
      currentTimeZone,
      originalUntil,
      originalAhead: originalAt !== null && originalAt.getTime() > now.getTime(),
      currentUntil,
      currentAhead: currentAt !== null && currentAt.getTime() > now.getTime(),
    };
  }

  if (!currentAt) return { kind: "invalid" };
  if (currentAt.getTime() <= now.getTime()) return { kind: "past" };
  return { kind: "ready", until: currentAt.toISOString() };
}

export function customReminderZoneMessage(
  conflict: Extract<CustomReminderResolution, { readonly kind: "zone-changed" }>,
  now: Date = new Date(),
): string {
  const fromZone = reminderTimeZoneLabel(
    conflict.enteredTimeZone,
    conflict.originalUntil ? new Date(conflict.originalUntil) : now,
  );
  const toZone = reminderTimeZoneLabel(
    conflict.currentTimeZone,
    conflict.currentUntil ? new Date(conflict.currentUntil) : now,
  );
  return conflict.originalAhead || conflict.currentAhead
    ? `Time zone changed from ${fromZone} to ${toZone}. Confirm which time you want.`
    : `Time zone changed from ${fromZone} to ${toZone}, and that time has passed. Choose a time in ${toZone}.`;
}

// Calendar choices use the clock and time zone of the device showing the menu.
export function reminderChoices(now: Date) {
  const calendar = (days: number, hour: number) =>
    new Date(now.getFullYear(), now.getMonth(), now.getDate() + days, hour);
  const monday = (8 - now.getDay()) % 7 || 7;
  const seen = new Set<number>();
  return [
    { label: "In 1 hour", at: new Date(now.getTime() + 3600000) },
    { label: "In 3 hours", at: new Date(now.getTime() + 10800000) },
    { label: "This evening", at: calendar(0, 18) },
    { label: "Tomorrow", at: calendar(1, 9) },
    { label: monday === 1 ? "Tomorrow" : "Next week", at: calendar(monday, 9) },
  ]
    .sort((a, b) => Math.floor(a.at.getTime() / 60000) - Math.floor(b.at.getTime() / 60000))
    .flatMap(({ label, at }) => {
      const minute = Math.floor(at.getTime() / 60000);
      if (at <= now || seen.has(minute)) return [];
      seen.add(minute);
      return [
        {
          label:
            label +
            " · " +
            at.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }),
          until: at.toISOString(),
        },
      ];
    })
    .concat(indefinite);
}

export function markTaskUnread(client: HostClient, threadId: string) {
  return client.dispatch({
    type: "thread.markUnread",
    threadId,
    idempotencyKey: mutationIdempotencyKey("mark-unread"),
  });
}

export function remindTask(client: HostClient, threadId: string, until: string | null) {
  return client.dispatch({
    type: "thread.reminder",
    threadId,
    until,
    idempotencyKey: mutationIdempotencyKey("reminder"),
  });
}
