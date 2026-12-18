import { z } from "zod";

/**
 * Where a task, or a group of them, stands in its person's list. Pinned tasks come first, then the
 * list itself, which its groups stand in among the tasks in none; a group's own tasks list inside
 * it. Within each, rows list in ascending key order, compared as plain strings (code units here,
 * `collate "C"` in the Home's database), ties by id the same way. Nothing reorders a list but its
 * person: a new task or group takes the key of the top at the moment it is made, and either moves
 * only when they place it, which writes its key alone.
 *
 * A key is lowercase hex digits that never ends in "0", so a key always fits between any two, and
 * before any one.
 */
const digits = "0123456789abcdef";

const keyPattern = /^[0-9a-f]*[1-9a-f]$/u;

/** The longest key the Home stores. A placement that would need more respaces the list first. */
export const taskOrderKeyMaxLength = 64;

export const TaskOrderKeySchema = z.string().max(taskOrderKeyMaxLength).regex(keyPattern);
export type TaskOrderKey = z.infer<typeof TaskOrderKeySchema>;

const timeKeyWidth = 12;
/** The latest millisecond a time key can name: 0xffffffffffff, in the year 10889. */
const timeKeyCeiling = 16 ** timeKeyWidth - 1;

/**
 * The key of the top of a list at `at`. A later time sorts higher, so a task made, reopened or
 * placed at the top lands above every task already there. Twelve digits of time count down from
 * the ceiling; the trailing "8" leaves room on both sides. The Home's database computes the same
 * key in SQL (`taskOrderKeyAtSql`), and a test holds the two together.
 */
export function taskOrderKeyAt(at: number | Date): TaskOrderKey {
  const ms = Math.floor(typeof at === "number" ? at : at.getTime());
  const clamped = Number.isFinite(ms) ? Math.min(Math.max(ms, 0), timeKeyCeiling) : 0;
  return `${(timeKeyCeiling - clamped).toString(16).padStart(timeKeyWidth, "0")}8`;
}

/** `taskOrderKeyAt` as a SQL expression of the timestamptz expression `at`. */
export function taskOrderKeyAtSql(at: string): string {
  return `lpad(to_hex(${timeKeyCeiling}::bigint - floor(extract(epoch from ${at}) * 1000)::bigint), ${timeKeyWidth}, '0') || '8'`;
}

/**
 * The digit string strictly between `low` and `high`, read as fractions in (0, 1); "" stands for
 * an open bound on either side. Requires `low < high` when `high` is given.
 */
function midpoint(low: string, high: string): string {
  if (high !== "") {
    let shared = 0;
    while ((low.charAt(shared) || digits[0]) === high.charAt(shared)) shared++;
    if (shared > 0) return high.slice(0, shared) + midpoint(low.slice(shared), high.slice(shared));
  }
  const lowDigit = low === "" ? 0 : digits.indexOf(low.charAt(0));
  const highDigit = high === "" ? digits.length : digits.indexOf(high.charAt(0));
  if (highDigit - lowDigit > 1) return digits.charAt(Math.round((lowDigit + highDigit) / 2));
  // Adjacent leading digits: the high one alone sorts between them when `high` goes on past it.
  if (high.length > 1) return high.charAt(0);
  return digits.charAt(lowDigit) + midpoint(low.slice(1), "");
}

/**
 * A key strictly between `above` and `below`, the keys of the tasks either side of the place;
 * null for no task on that side. Throws when the bounds are not in list order: callers read both
 * from one list. The result may be longer than the Home stores; the Home checks before storing.
 */
export function taskOrderKeyBetween(above: string | null, below: string | null): string {
  for (const key of [above, below])
    if (key !== null && !keyPattern.test(key)) throw new Error(`Not a task order key: ${key}`);
  if (above !== null && below !== null && above >= below)
    throw new Error(`Task order keys out of order: ${above} >= ${below}`);
  return midpoint(above ?? "", below ?? "");
}

/**
 * `count` keys in order strictly between `above` and `below`, spread evenly, so a group that leaves
 * its tasks where it stood leaves them short keys with room between them.
 */
export function taskOrderKeysBetween(
  above: string | null,
  below: string | null,
  count: number,
): string[] {
  if (count <= 0) return [];
  const middle = taskOrderKeyBetween(above, below);
  const before = Math.floor((count - 1) / 2);
  return [
    ...taskOrderKeysBetween(above, middle, before),
    middle,
    ...taskOrderKeysBetween(middle, below, count - 1 - before),
  ];
}

/**
 * The key that places a task first in a section whose first task has `first`. The top is a time
 * (`taskOrderKeyAt(now)`), so a task made or placed at the top afterwards still lands above it,
 * and placing at the top again and again never lengthens a key. When `first` is dated after `now`
 * (the clock went back), the task goes just above `first` rather than above every task to come.
 */
export function taskOrderKeyFirst(first: string | null, now: number): string {
  const top = taskOrderKeyAt(now);
  if (first === null || top < first) return taskOrderKeyBetween(top, first);
  // The time `first` stands at, read from its digits as a time key's: a shorter key, made by
  // placements between time keys, reads as if its missing digits were zeros.
  const time = first.slice(0, timeKeyWidth).padEnd(timeKeyWidth, "0");
  const above = time === "0".repeat(timeKeyWidth) ? null : `${countDown(time)}8`;
  return taskOrderKeyBetween(above, first);
}

/** The twelve time digits one millisecond later: one less, as time keys count down. */
function countDown(time: string): string {
  return (Number.parseInt(time, 16) - 1).toString(16).padStart(timeKeyWidth, "0");
}

/**
 * Fresh keys for a whole section, in its order, when placing in it would need a key the Home does
 * not store (too long, or between two equal keys): each as if placed at the top a second apart
 * before `now`. Short, distinct, and below anything placed at the top from `now` on.
 */
export function taskOrderKeysRespaced(count: number, now: number): TaskOrderKey[] {
  return Array.from({ length: count }, (_, index) => taskOrderKeyAt(now - (index + 1) * 1_000));
}

/** List order within one section: by key, then by id. */
export function compareOrderKeys(
  left: { readonly id: string; readonly orderKey: string },
  right: { readonly id: string; readonly orderKey: string },
): number {
  if (left.orderKey !== right.orderKey) return left.orderKey < right.orderKey ? -1 : 1;
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

/** What a task's place is read from. */
export interface TaskPlace {
  readonly pinned: boolean;
  readonly orderKey: string;
  readonly id: string;
}

/** A task's place, read as an older Home's task reads too: not pinned, newest asked first. */
export function taskPlaceOf(task: {
  readonly id: string;
  readonly askedAt: string;
  readonly pinned?: boolean | undefined;
  readonly orderKey?: string | undefined;
}): TaskPlace {
  return {
    id: task.id,
    pinned: task.pinned ?? false,
    orderKey: task.orderKey ?? taskOrderKeyAt(Date.parse(task.askedAt)),
  };
}

/** List order: pinned tasks first, then by key, then by id; the Home pages in exactly this order. */
export function compareTaskPlace(left: TaskPlace, right: TaskPlace): number {
  if (left.pinned !== right.pinned) return left.pinned ? -1 : 1;
  return compareOrderKeys(left, right);
}
