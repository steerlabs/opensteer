import { z } from "zod";
import { RunIdSchema } from "./ids.js";
import { IsoDateTimeSchema } from "./iso-date-time.js";

/** ChatGPT usage settings page for Codex / ChatGPT subscription limits. */
export const CHATGPT_USAGE_URL = "https://chatgpt.com/settings/usage";

/** Provider codes for ChatGPT subscription-sharing usage limits (OpenAI partner notices). */
export const CHATGPT_USAGE_LIMIT_CODE = "subscription_sharing_usage_limit_exceeded";
export const CHATGPT_WORKSPACE_USAGE_LIMIT_CODE =
  "subscription_sharing_workplace_individual_usage_limit_exceeded";

/** Copyable message for workspace admins when ChatGPT workspace sharing hits its limit. */
export const CHATGPT_WORKSPACE_ADMIN_REQUEST =
  "Please increase our workspace's usage limits for using ChatGPT plans in other apps.";

/** The cause of the platform message that lets a task go on after its usage limit reset. */
export const usageLimitContinuationCause = "usage-limit-recovery";

/**
 * Platform messages that only say a stopped task goes on. Their words are for the agent, so every
 * reader shows a short note instead of a message.
 */
export const recoveryNoteCauses: ReadonlySet<string> = new Set([
  "run-recovery",
  "manual-continuation",
  usageLimitContinuationCause,
]);

/** Do not auto-arm recovery for usage-limit failures whose reset passed more than 24 hours ago. */
export const MAX_USAGE_LIMIT_OVERDUE_ARM_MS = 24 * 60 * 60 * 1_000;

/**
 * Per-thread usage-limit recovery state: binds auto-resume to one specific failed Run
 * and its reported reset timestamp so a newer Run or a later window never reuses it.
 */
const threadLimitRecoveryShape = {
  runId: RunIdSchema,
  resetAt: IsoDateTimeSchema,
  autoResume: z.boolean(),
  requestId: z.string().min(1).max(160).optional(),
} as const;
export const ThreadLimitRecoverySchema = z.strictObject(threadLimitRecoveryShape);
export const ThreadLimitRecoveryViewSchema = z.object(threadLimitRecoveryShape);
export type ThreadLimitRecovery = z.infer<typeof ThreadLimitRecoverySchema>;

/** Home-wide preference for automatically resuming threads once their usage limit resets. */
const usageLimitRecoveryPolicyShape = {
  autoResume: z.boolean(),
} as const;
export const UsageLimitRecoveryPolicySchema = z.strictObject(usageLimitRecoveryPolicyShape);
export const UsageLimitRecoveryPolicyViewSchema = z.object(usageLimitRecoveryPolicyShape);
export type UsageLimitRecoveryPolicy = z.infer<typeof UsageLimitRecoveryPolicySchema>;
export const defaultUsageLimitRecoveryPolicy: UsageLimitRecoveryPolicy = { autoResume: false };

const monthIndexByName: Readonly<Record<string, number>> = {
  jan: 0,
  january: 0,
  feb: 1,
  february: 1,
  mar: 2,
  march: 2,
  apr: 3,
  april: 3,
  may: 4,
  jun: 5,
  june: 5,
  jul: 6,
  july: 6,
  aug: 7,
  august: 7,
  sep: 8,
  sept: 8,
  september: 8,
  oct: 9,
  october: 9,
  nov: 10,
  november: 10,
  dec: 11,
  december: 11,
};

function parseHourMinute(
  hourText: string,
  minuteText: string | undefined,
  meridiem?: string,
): {
  readonly hour: number;
  readonly minute: number;
} | null {
  let hour = Number.parseInt(hourText, 10);
  const minute = minuteText === undefined ? 0 : Number.parseInt(minuteText, 10);
  if (!Number.isInteger(hour) || !Number.isInteger(minute) || minute < 0 || minute > 59) {
    return null;
  }
  if (meridiem) {
    if (hour < 1 || hour > 12) return null;
    const upper = meridiem.toUpperCase();
    if (upper === "AM") {
      if (hour === 12) hour = 0;
    } else if (upper === "PM") {
      if (hour !== 12) hour += 12;
    } else {
      return null;
    }
  } else if (hour < 0 || hour > 23) {
    return null;
  }
  return { hour, minute };
}

function validIsoFromParts(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  utc: boolean,
): string | null {
  const date = utc
    ? new Date(Date.UTC(year, month, day, hour, minute, 0, 0))
    : new Date(year, month, day, hour, minute, 0, 0);
  if (Number.isNaN(date.getTime())) return null;
  const checkYear = utc ? date.getUTCFullYear() : date.getFullYear();
  const checkMonth = utc ? date.getUTCMonth() : date.getMonth();
  const checkDay = utc ? date.getUTCDate() : date.getDate();
  if (checkYear !== year || checkMonth !== month || checkDay !== day) return null;
  return date.toISOString();
}

/**
 * Extracts a reset timestamp from a provider's usage-limit error message when the driver
 * did not receive a structured header or snapshot timestamp.
 *
 * Handles:
 * - ISO-8601 timestamps (`2026-12-21T22:28:00Z`)
 * - Month/day/year + time (`Dec 21st, 2026 5:28 PM`, `Nov 11, 2033 at 3:37 PM UTC`)
 * - Month/day + time (`Dec 21, 5:28 PM`) resolved relative to `referenceMs`
 * - Relative durations (`try again in 2 hours 15 minutes`, `in 30 minutes`, `in 45 seconds`)
 * - Time-of-day (`try again at 5:28 PM`, `resets at 14:00 UTC`) rolled forward from `referenceMs`
 */
export function parseUsageLimitResetAt(
  message: string,
  referenceMs: number = Date.now(),
): string | null {
  const trimmed = message.trim();
  if (trimmed.length === 0) return null;

  // 1. Explicit ISO-8601 timestamp with timezone offset or Z.
  const isoMatch =
    /\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))\b/iu.exec(
      trimmed,
    );
  if (isoMatch?.[1]) {
    const parsed = Date.parse(isoMatch[1]);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }

  // 2. Month Day[, Year] [at] HH[:MM] [AM|PM] [UTC|GMT]
  // e.g. "try again at Dec 21st, 2026 5:28 PM." or "resets Dec 21, 5:28 PM"
  const monthDateMatch =
    /\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?(?:,?\s+(?:at\s+)?)(\d{1,2})(?::(\d{2}))?\s*(AM|PM)?(?:\s*(UTC|GMT))?\b/iu.exec(
      trimmed,
    );
  if (monthDateMatch) {
    const month = monthIndexByName[monthDateMatch[1]!.toLowerCase()];
    const day = Number.parseInt(monthDateMatch[2]!, 10);
    const explicitYear = monthDateMatch[3] ? Number.parseInt(monthDateMatch[3], 10) : null;
    const hm = parseHourMinute(monthDateMatch[4]!, monthDateMatch[5], monthDateMatch[6]);
    const utc = monthDateMatch[7] !== undefined;
    if (month !== undefined && hm !== null) {
      if (explicitYear !== null) {
        return validIsoFromParts(explicitYear, month, day, hm.hour, hm.minute, utc);
      }
      const ref = new Date(referenceMs);
      const baseYear = utc ? ref.getUTCFullYear() : ref.getFullYear();
      const candidate = validIsoFromParts(baseYear, month, day, hm.hour, hm.minute, utc);
      if (candidate !== null && Date.parse(candidate) > referenceMs - 60_000) return candidate;
      return validIsoFromParts(baseYear + 1, month, day, hm.hour, hm.minute, utc);
    }
  }

  // 3. Relative duration: "try again in 2 hours 15 minutes", "resets in 45m", "in 3 days 4 hours"
  const relativeMatch =
    /\b(?:try again|retry|resets?|available)\s+in\s+((?:\d+\s*(?:days?|d|hours?|hrs?|hr|h|minutes?|mins?|min|m|seconds?|secs?|sec|s)(?:,?\s*(?:and\s+)?)?)+)/iu.exec(
      trimmed,
    );
  if (relativeMatch?.[1]) {
    let totalMs = 0;
    const unitPattern =
      /(\d+)\s*(days?|d|hours?|hrs?|hr|h|minutes?|mins?|min|m|seconds?|secs?|sec|s)(?=\b|\d)/giu;
    for (const part of relativeMatch[1].matchAll(unitPattern)) {
      const amount = Number.parseInt(part[1]!, 10);
      const unit = part[2]!.toLowerCase();
      if (!Number.isFinite(amount) || amount <= 0) continue;
      if (unit.startsWith("d")) totalMs += amount * 24 * 60 * 60 * 1_000;
      else if (unit.startsWith("h")) totalMs += amount * 60 * 60 * 1_000;
      else if (unit.startsWith("m")) totalMs += amount * 60 * 1_000;
      else if (unit.startsWith("s")) totalMs += amount * 1_000;
    }
    if (totalMs > 0) return new Date(referenceMs + totalMs).toISOString();
  }

  // 4. Time-of-day only: "try again at 5:28 PM", "resets at 3 PM UTC", "resets at 14:00 UTC"
  const timeOnlyMatch =
    /\b(?:try again|retry|resets?|available)\s+(?:at\s+)?(\d{1,2})(?::(\d{2})\s*(AM|PM)?|\s*(AM|PM))(?:\s*(UTC|GMT))?\b/iu.exec(
      trimmed,
    );
  if (timeOnlyMatch) {
    const hm = parseHourMinute(
      timeOnlyMatch[1]!,
      timeOnlyMatch[2],
      timeOnlyMatch[3] ?? timeOnlyMatch[4],
    );
    const utc = timeOnlyMatch[5] !== undefined;
    if (hm !== null) {
      const ref = new Date(referenceMs);
      const year = utc ? ref.getUTCFullYear() : ref.getFullYear();
      const month = utc ? ref.getUTCMonth() : ref.getMonth();
      const day = utc ? ref.getUTCDate() : ref.getDate();
      const today = validIsoFromParts(year, month, day, hm.hour, hm.minute, utc);
      if (today !== null && Date.parse(today) > referenceMs) return today;
      const tomorrow = new Date(
        utc
          ? Date.UTC(year, month, day + 1, hm.hour, hm.minute, 0, 0)
          : new Date(year, month, day + 1, hm.hour, hm.minute, 0, 0).getTime(),
      );
      if (!Number.isNaN(tomorrow.getTime())) return tomorrow.toISOString();
    }
  }

  return null;
}

/**
 * Classifies whether a usage-limit failure is a ChatGPT plan or workspace limit
 * (including OpenAI's partner sharing limit codes and Codex usage-limit notices).
 */
export function classifyChatGptUsageLimit(input: {
  readonly driverKind?: string | null | undefined;
  readonly providerCode?: string | null | undefined;
  readonly message?: string | null | undefined;
}): "workspace" | "personal" | null {
  const code = input.providerCode?.trim();
  if (code === CHATGPT_WORKSPACE_USAGE_LIMIT_CODE) return "workspace";
  if (code === CHATGPT_USAGE_LIMIT_CODE) return "personal";
  const msg = input.message ?? "";
  if (
    /workspace(?:'s|’s)? limit for using (?:your )?chatgpt/iu.test(msg) ||
    /workplace_individual_usage_limit/iu.test(msg)
  ) {
    return "workspace";
  }
  if (
    input.driverKind === "codex" ||
    /chatgpt\.com\/settings\/usage/iu.test(msg) ||
    /subscription sharing usage limit/iu.test(msg)
  ) {
    return "personal";
  }
  return null;
}
