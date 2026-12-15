import type { TaskList, TaskPlacement, TaskRow } from "@opensteer/client/host";
import { sortRest, type SortGeometry, type SortSlot } from "./row-sort.js";
import type { SortPick, SortPlan } from "./use-row-sort.js";

/** The Pinned heading's key in the task list. Pinned starts below it. */
export const pinnedHeadingKey = "tasks:pinned";
/** The key of the line under Pinned. The rest of the list starts below it. */
export const pinnedEndKey = "tasks:pinned-end";

/**
 * The task list as drag-and-drop sees it: the Pinned heading, its tasks and
 * the line under them while anything is pinned, then the rest. Every row
 * moves out of the way of a lifted task; only an open task lifts.
 */
export type TaskSortRow =
  | {
      readonly kind: "task";
      readonly key: string;
      readonly pinned: boolean;
      /** Done but still listed until it is read: it never lifts, and nothing goes below it. */
      readonly done: boolean;
    }
  | { readonly kind: "heading"; readonly key: typeof pinnedHeadingKey }
  | { readonly kind: "rule"; readonly key: typeof pinnedEndKey };

/** Where a lifted task can land: a place in Pinned or in the rest of the list. */
export interface TaskSlot extends SortSlot {
  readonly gap: number;
  readonly onto: null;
  readonly placement: TaskPlacement;
  /** Its place in its section, from 1. */
  readonly position: number;
  /** How many tasks its section holds with the lifted one in it. */
  readonly count: number;
}

/** A drop: one task, to a place in a section. */
export interface TaskMove {
  readonly threadId: string;
  readonly placement: TaskPlacement;
}

export type TaskSortList = Pick<TaskList, "pinned" | "open">;

/** The rows of the list as drawn: the order `taskSortRows` gives is the order the list draws. */
export function taskSortRows(list: TaskSortList): TaskSortRow[] {
  const task =
    (pinned: boolean) =>
    (row: TaskRow): TaskSortRow => ({ kind: "task", key: row.threadId, pinned, done: row.done });
  if (!list.pinned.length) return list.open.map(task(false));
  return [
    { kind: "heading", key: pinnedHeadingKey },
    ...list.pinned.map(task(true)),
    { kind: "rule", key: pinnedEndKey },
    ...list.open.map(task(false)),
  ];
}

/**
 * Every place the task at `from` can land: any gap in Pinned or in the rest,
 * never above the Pinned heading. Each says where in its section the task
 * goes, as the task above it there; a Done task still listed is passed over,
 * since only open tasks hold places.
 */
export function taskSlots(
  { rows, from }: SortPick<TaskSortRow>,
  geometry: SortGeometry | null,
): TaskSlot[] {
  const rest = rows.filter((_, index) => index !== from);
  const { at } = sortRest(geometry, from, rows.length);
  const count = { pinned: 1, open: 1 };
  for (const row of rest) if (row.kind === "task") count[row.pinned ? "pinned" : "open"]++;
  const before = { pinned: 0, open: 0 };
  const above: { pinned: string | null; open: string | null } = { pinned: null, open: null };
  const slots: TaskSlot[] = [];
  for (let gap = 0; gap <= rest.length; gap++) {
    const previous = rest[gap - 1];
    if (previous?.kind === "task") {
      const section = previous.pinned ? "pinned" : "open";
      before[section]++;
      if (!previous.done) above[section] = previous.key;
    }
    if (!previous && rest[gap]?.kind === "heading") continue;
    const pinned = previous?.kind === "heading" || (previous?.kind === "task" && previous.pinned);
    const section = pinned ? "pinned" : "open";
    slots.push({
      gap,
      onto: null,
      y: at(gap),
      placement: { pinned, after: above[section] },
      position: before[section] + 1,
      count: count[section],
    });
  }
  return slots;
}

/** The slot the task already stands in. */
export function taskHomeSlot({ from }: SortPick<TaskSortRow>, slots: readonly TaskSlot[]): number {
  return slots.findIndex((slot) => slot.gap === from);
}

/**
 * The move a drop on `slot` makes, or null when the task would keep its
 * place: its own gap, or one that differs only by a Done task passed over.
 */
export function taskSlotMove(
  pick: SortPick<TaskSortRow>,
  slots: readonly TaskSlot[],
  slot: number,
): TaskMove | null {
  const target = slots[slot];
  const home = slots[taskHomeSlot(pick, slots)];
  if (!target || !home) return null;
  if (
    target.placement.pinned === home.placement.pinned &&
    target.placement.after === home.placement.after
  )
    return null;
  return { threadId: pick.rows[pick.from]!.key, placement: target.placement };
}

/** Where a slot is, in words, for the live region. */
export function taskSlotWords(slot: TaskSlot): string {
  return `In ${slot.placement.pinned ? "Pinned" : "Recent"}, ${slot.position} of ${slot.count}`;
}

/** The task list's rules for drag-and-drop and ⌘↑/⌘↓: only an open task moves. */
export const taskSortPlan: SortPlan<TaskSortList, TaskSortRow, TaskSlot, TaskMove> = {
  pick: (list, key) => {
    const rows = taskSortRows(list);
    const from = rows.findIndex((row) => row.key === key);
    const lifted = rows[from];
    return lifted?.kind === "task" && !lifted.done ? { rows, from } : null;
  },
  slots: taskSlots,
  home: taskHomeSlot,
  move: taskSlotMove,
  words: (_pick, slot) => taskSlotWords(slot),
};
