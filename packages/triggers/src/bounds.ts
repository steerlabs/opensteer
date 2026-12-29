/** Maximum UTF-8 byte length of an automation script's text. */
export const MAX_SCRIPT_BYTES = 256 * 1_024;

/** Maximum UTF-8 byte length kept for each firing output stream (stdout and stderr). */
export const MAX_OUTPUT_TAIL_BYTES = 64 * 1_024;

/** Most recent completed firings per automation whose output and raw webhook body are kept. */
export const RETAINED_OUTPUT_OCCURRENCES = 100;

/** Maximum raw webhook request body size accepted on /hooks/v1/:routeKey. */
export const MAX_WEBHOOK_BODY_BYTES = 256 * 1_024;

/** Maximum sealed environment-variable secrets stored on a single automation. */
export const MAX_AUTOMATION_SECRETS = 64;

/** Maximum UTF-8 byte length of a single sealed automation secret value. */
export const MAX_AUTOMATION_SECRET_VALUE_BYTES = 64 * 1_024;

/** Maximum combined UTF-8 byte length of all sealed secrets on a single automation. */
export const MAX_AUTOMATION_SECRETS_TOTAL_BYTES = 64 * 1_024;

export const MAX_CRON_LENGTH = 255;

/** A shortened expression can be shown in the existing wire field but never scheduled. */
export function cronExpressionForDisplay(expression: string): string {
  return expression.length > MAX_CRON_LENGTH
    ? `${expression.slice(0, MAX_CRON_LENGTH - 1)}…`
    : expression;
}

/** Named schedules such as @daily stand on their own. */
export function shortCronFields(expression: string): string[] | null {
  const text = expression.trim();
  if (text.startsWith("@")) return null;
  const fields = text.split(/\s+/u);
  return fields.length < 5 ? fields : null;
}

/** For a new or changed schedule only. Saved short schedules can still be read. */
export function cronSaveReason(expression: string): string | null {
  const reason = cronLimitReason(expression);
  if (reason) return reason;
  return shortCronFields(expression)
    ? "Use five fields (minute, hour, day, month and weekday), for example 0 9 * * MON-FRI."
    : null;
}

// Seconds through weekday. Short expressions end at the weekday too.
const cronFields = [
  [0, 59],
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 7],
] as const;
// The widest field has 60 distinct numbers. Leave room for overlapping lists.
const maxValuesPerField = 256;

/** Why an expression is no schedule Opensteer keeps, or null. Input, calculations and display ask the same. */
export function cronLimitReason(expression: string): string | null {
  const invalid = () => `Invalid cron expression: ${expression}`;
  if (expression.length > MAX_CRON_LENGTH || expression.endsWith("…")) return invalid();
  const fields = expression.trim().split(/\s+/u);
  if (fields.length > cronFields.length) return invalid();
  for (const [index, field] of fields.entries()) {
    const [min, max] = cronFields[cronFields.length - fields.length + index]!;
    if (cronFieldSize(field, min, max) > maxValuesPerField) return invalid();
  }
  return null;
}

function cronFieldSize(field: string, min: number, max: number): number {
  // A stepped H becomes a list before ordinary ranges are checked. Count it
  // with the widest possible offset, even when embedded inside another item.
  let values = 0;
  const remaining = field.replace(
    /H(?:\(([^(),/]*)\))?\/(\d*)/gu,
    (_, range: string | undefined, step: string) => {
      values += Math.ceil(hashRangeWidth(range, min, max) / (Number(step) || 1));
      return ",";
    },
  );
  for (const item of remaining.split(",")) {
    if (!item) continue;
    if (/^H\([^)]+\)$/u.test(item) || !/[?*\-/]/u.test(item)) {
      values++;
      continue;
    }
    // A range or n/step stays within the field. Allow the full width
    // for named endpoints, and both Sunday numbers when a range ends at 7.
    const step = Number(/\/(\d+)$/u.exec(item)?.[1]) || 1;
    const range = /^(\d+)(?:-(\d+))?(?:\/\d+)?$/u.exec(item);
    const start = Math.max(min, Number(range?.[1] ?? min));
    const end = Math.min(max, Number(range?.[2] ?? max));
    values += Math.max(1, Math.ceil((end - start + 1) / step));
    if (max === 7 && end === 7 && (start > 0 || step > 1)) values++;
  }
  return values;
}

function hashRangeWidth(range: string | undefined, min: number, max: number): number {
  if (range === undefined || range === "*" || range === "?") return max - min + 1;
  // The parser substitutes month and weekday names before expanding H.
  // Bound a name by 0..12 without interpreting which name it is.
  const ends = /^(\d+|[a-z]{3})-(\d+|[a-z]{3})$/iu.exec(range);
  if (!ends) return Infinity;
  const start = Math.max(min, Number(ends[1]) || 0);
  const end = Number.isNaN(Number(ends[2])) ? 12 : Number(ends[2]);
  if (!Number.isSafeInteger(end)) return Infinity;
  return Math.max(1, end - start + 1);
}
