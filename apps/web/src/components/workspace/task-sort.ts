import {
  taskSection,
  type TaskList,
  type TaskPlacement,
  type TaskRow,
  type TaskSection,
} from "@opensteer/client/host";
import { sortRest, type SortGeometry, type SortSlot } from "./row-sort.js";
import type { SortPick, SortPlan } from "./use-row-sort.js";

/** The Pinned heading's key in the task list. Pinned starts below it. */
export const pinnedHeadingKey = "tasks:pinned";
/** The key of the line under Pinned. The tasks in no group start below it. */
export const pinnedEndKey = "tasks:pinned-end";

const pinnedSection: TaskSection = { pinned: true, groupId: null };
const recentSection: TaskSection = { pinned: false, groupId: null };

/**
 * The task list as drawn, and as drag-and-drop sees it: the Pinned heading, its tasks and the
 * line under them while anything is pinned, the tasks in no group, then each group's heading and
 * tasks. Every row moves out of the way of a lifted one; only an open task or a group lifts.
 */
export type TaskSortRow =
  | {
      readonly kind: "task";
      readonly key: string;
      readonly task: TaskRow;
      readonly section: TaskSection;
      /** Its place among its section's tasks, from 1, those a collapsed group hides counted too. */
      readonly place: number;
    }
  | { readonly kind: "heading"; readonly key: typeof pinnedHeadingKey }
  | { readonly kind: "rule"; readonly key: typeof pinnedEndKey }
  | {
      readonly kind: "group";
      readonly key: string;
      readonly groupId: string;
      readonly name: string;
      /** How many tasks it holds, drawn or not. */
      readonly count: number;
      /** Those it does not draw while collapsed. */
      readonly hidden: readonly TaskRow[];
      readonly collapsed: boolean;
      /** Nothing of it is drawn below its heading, so a task drops onto the heading itself. */
      readonly bare: boolean;
    }
  /** The line an open group holding no task draws in place of one. */
  | { readonly kind: "empty"; readonly key: string; readonly groupId: string };

type TaskSlotPlace =
  | { readonly kind: "task"; readonly placement: TaskPlacement }
  /** Directly below another group, or first. */
  | { readonly kind: "group"; readonly after: string | null };

/** Where a lifted row can land: a task in a section, or a whole group among the others. */
export interface TaskSlot extends SortSlot {
  readonly to: TaskSlotPlace;
  /** Where that is, in words, for the live region. */
  readonly words: string;
}

/** A drop: one task to a place in a section, or one group to a place among the others. */
export type TaskMove =
  | { readonly kind: "task"; readonly threadId: string; readonly placement: TaskPlacement }
  | { readonly kind: "group"; readonly groupId: string; readonly after: string | null };

/**
 * The rows of the list, in the order it draws them. A collapsed group draws its heading alone,
 * and below it the task open on this screen, so where the person is never leaves the list.
 */
export function taskSortRows(
  list: Pick<TaskList, "pinned" | "open" | "groups">,
  {
    collapsed,
    openThreadId,
  }: { readonly collapsed: ReadonlySet<string>; readonly openThreadId: string | null },
): TaskSortRow[] {
  const tasks = (rows: readonly TaskRow[], section: TaskSection): TaskSortRow[] =>
    rows.map((task, index) => ({
      kind: "task",
      key: task.threadId,
      task,
      section,
      place: index + 1,
    }));
  return [
    ...(list.pinned.length
      ? [
          { kind: "heading", key: pinnedHeadingKey } as const,
          ...tasks(list.pinned, pinnedSection),
          { kind: "rule", key: pinnedEndKey } as const,
        ]
      : []),
    ...tasks(taskSection(list, recentSection), recentSection),
    ...list.groups.flatMap(({ id, name, rows }): TaskSortRow[] => {
      const folded = collapsed.has(id);
      const shown = tasks(rows, { pinned: false, groupId: id }).filter(
        ({ key }) => !folded || key === openThreadId,
      );
      return [
        {
          kind: "group",
          key: id,
          groupId: id,
          name,
          count: rows.length,
          hidden: folded ? rows.filter(({ threadId }) => threadId !== openThreadId) : [],
          collapsed: folded,
          bare: folded && shown.length === 0,
        },
        ...(rows.length || folded ? shown : [emptyRow(id)]),
      ];
    }),
  ];
}

const emptyRow = (groupId: string): TaskSortRow => ({
  kind: "empty",
  key: `${groupId}:empty`,
  groupId,
});

/**
 * Every place the row at `from` can land. A group lands between the others. A task lands in any
 * gap of any section, never above the Pinned heading, or on the heading of a group that shows
 * nothing, which puts it atop that group. Each gap says where in its section the task goes, as
 * the task above it there; a Done task still listed is passed over, since only open tasks hold
 * places. Without geometry (the keyboard) every `y` is 0.
 */
export function taskSlots(
  { rows, from }: SortPick<TaskSortRow>,
  geometry: SortGeometry | null,
): TaskSlot[] {
  const lifted = rows[from]!;
  const rest = rows.filter((_, index) => index !== from);
  const { step, at } = sortRest(geometry, from, rows.length);
  return lifted.kind === "group"
    ? groupSlots(rest, at)
    : lifted.kind === "task"
      ? placeSlots(rest, from, lifted, step, at, geometry)
      : [];
}

function groupSlots(rest: readonly TaskSortRow[], at: (gap: number) => number): TaskSlot[] {
  const count = rest.filter(({ kind }) => kind === "group").length + 1;
  const slots: TaskSlot[] = [];
  let after: string | null = null;
  for (let gap = 0; gap <= rest.length; gap++) {
    const previous = rest[gap - 1];
    if (previous?.kind === "group") after = previous.groupId;
    const next = rest[gap];
    if (next && next.kind !== "group") continue;
    slots.push({
      gap,
      onto: null,
      y: at(gap),
      to: { kind: "group", after },
      words: `Group ${slots.length + 1} of ${count}`,
    });
  }
  return slots;
}

function placeSlots(
  rest: readonly TaskSortRow[],
  from: number,
  lifted: Extract<TaskSortRow, { kind: "task" }>,
  step: number,
  at: (gap: number) => number,
  geometry: SortGeometry | null,
): TaskSlot[] {
  const sameSection = (section: TaskSection) =>
    section.pinned === lifted.section.pinned && section.groupId === lifted.section.groupId;
  // How many tasks each section holds without the lifted one; a group's heading counts its own.
  const others = { pinned: 0, recent: 0 };
  for (const row of rest)
    if (row.kind === "task" && row.section.groupId === null)
      others[row.section.pinned ? "pinned" : "recent"]++;
  const landing = (
    { pinned, groupId }: TaskSection,
    group: Extract<TaskSortRow, { kind: "group" }> | null,
    after: string | null,
    place: number,
  ): Pick<TaskSlot, "to" | "words"> => {
    const held = group
      ? group.count - (sameSection({ pinned, groupId }) ? 1 : 0)
      : others[pinned ? "pinned" : "recent"];
    const name = group?.name ?? (pinned ? "Pinned" : "Recent");
    return {
      // Pinned says nothing of the task's group, which is where it goes back to.
      to: { kind: "task", placement: pinned ? { pinned, after } : { pinned, groupId, after } },
      words: `In ${name}, ${place} of ${held + 1}`,
    };
  };
  const slots: TaskSlot[] = [];
  let section = recentSection;
  let group: Extract<TaskSortRow, { kind: "group" }> | null = null;
  let after: string | null = null;
  let place = 1;
  for (let gap = 0; gap <= rest.length; gap++) {
    const previous = rest[gap - 1];
    const next = rest[gap];
    if (previous?.kind === "task") {
      // The places below the lifted task's own each close up by one.
      place =
        previous.place + (sameSection(previous.section) && previous.place > lifted.place ? 0 : 1);
      if (!previous.task.done) after = previous.key;
    } else if (previous && previous.kind !== "empty") {
      group = previous.kind === "group" ? previous : null;
      section = group
        ? { pinned: false, groupId: group.groupId }
        : previous.kind === "heading"
          ? pinnedSection
          : recentSection;
      after = null;
      place = 1;
    }
    const bare = next?.kind === "group" && next.bare ? next : null;
    const placeless =
      next?.kind === "heading" ||
      previous?.kind === "empty" ||
      (previous?.kind === "group" && previous.bare);
    // Hovering a bare heading holds the list still, so the heading stands where it always stood
    // and its middle drops into it. The gap before it then moves half a row out of its way.
    const below = gap >= from;
    if (!placeless)
      slots.push({
        gap,
        onto: null,
        y: at(gap) - (bare && !below ? step / 2 : 0),
        ...landing(section, group, after, place),
      });
    if (bare) {
      const box = geometry?.boxes[below ? gap + 1 : gap];
      slots.push({
        gap: null,
        onto: bare.key,
        y: box ? box.top + box.height / 2 : 0,
        ...landing({ pinned: false, groupId: bare.groupId }, bare, null, 1),
      });
    }
  }
  return slots;
}

/** The slot the row already stands in. */
export function taskHomeSlot({ from }: SortPick<TaskSortRow>, slots: readonly TaskSlot[]): number {
  return slots.findIndex((slot) => slot.gap === from);
}

/**
 * The move a drop on `slot` makes, or null when everything would keep its
 * place: its own gap, or one that differs only by a Done task passed over.
 */
export function taskSlotMove(
  pick: SortPick<TaskSortRow>,
  slots: readonly TaskSlot[],
  slot: number,
): TaskMove | null {
  const target = slots[slot]?.to;
  const home = slots[taskHomeSlot(pick, slots)]?.to;
  const { key } = pick.rows[pick.from]!;
  if (!target || !home) return null;
  if (target.kind === "group")
    return home.kind === "group" && target.after !== home.after
      ? { kind: "group", groupId: key, after: target.after }
      : null;
  if (
    home.kind === "task" &&
    target.placement.pinned === home.placement.pinned &&
    target.placement.groupId === home.placement.groupId &&
    target.placement.after === home.placement.after
  )
    return null;
  return { kind: "task", threadId: key, placement: target.placement };
}

/** The task list's rules for drag-and-drop and ⌘↑/⌘↓: an open task moves, and so does a group. */
export const taskSortPlan: SortPlan<readonly TaskSortRow[], TaskSortRow, TaskSlot, TaskMove> = {
  pick: (rows, key) => {
    const lifted = rows.find((row) => row.key === key);
    if (lifted?.kind === "task" && !lifted.task.done) return { rows, from: rows.indexOf(lifted) };
    if (lifted?.kind !== "group") return null;
    // A group on the move folds its tasks under its heading until it lands.
    const header: TaskSortRow = { ...lifted, collapsed: true, bare: true };
    const folded = rows.flatMap((row): TaskSortRow[] =>
      row === lifted
        ? [header]
        : (row.kind === "empty" && row.groupId === key) ||
            (row.kind === "task" && row.section.groupId === key)
          ? []
          : [row],
    );
    return { rows: folded, from: folded.indexOf(header) };
  },
  slots: taskSlots,
  home: taskHomeSlot,
  move: taskSlotMove,
  words: (_pick, slot) => slot.words,
};
