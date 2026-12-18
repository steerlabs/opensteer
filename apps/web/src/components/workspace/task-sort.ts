import type { TaskList, TaskPlacement, TaskRow, TaskSection } from "@opensteer/client/host";
import { sortRest, type SortGeometry, type SortRest, type SortSlot } from "./row-sort.js";
import type { SortPick, SortPlan } from "./use-row-sort.js";

/** The Pinned heading's key in the task list. Pinned starts below it. */
export const pinnedHeadingKey = "tasks:pinned";
/** The key of the line under Pinned. The rest of the list starts below it. */
export const pinnedEndKey = "tasks:pinned-end";
/** The key of the row standing where the task being written will land. */
export const draftRowKey = "tasks:draft";

const pinnedSection: TaskSection = { pinned: true, groupId: null };
const recentSection: TaskSection = { pinned: false, groupId: null };

/**
 * The task list as drawn, and as drag-and-drop sees it: the Pinned heading, its tasks and the
 * line under them while anything is pinned, then the rest in the person's order, tasks and groups
 * among each other, each group's heading over its tasks. Every row moves out of the way of a
 * lifted one; only an open task or a group lifts.
 */
export type TaskSortRow =
  | {
      readonly kind: "task";
      readonly key: string;
      readonly task: TaskRow;
      readonly section: TaskSection;
      /**
       * Its place in its section, from 1: in Pinned, in its group (counting those a collapsed
       * group hides), or among the tasks and groups of the rest.
       */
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
      /** The collapsed header represents the task open on this device. */
      readonly current: boolean;
      /** Its place among the tasks and groups of the rest, from 1. */
      readonly place: number;
    }
  /** The line an open group holding no task draws in place of one. */
  | { readonly kind: "empty"; readonly key: string; readonly groupId: string }
  /** The task being written, atop the group it will start in, or atop the rest for none. */
  | {
      readonly kind: "draft";
      readonly key: typeof draftRowKey;
      readonly groupId: string | null;
    };

type GroupRow = Extract<TaskSortRow, { kind: "group" }>;
type TaskSortTask = Extract<TaskSortRow, { kind: "task" }>;

type TaskSlotPlace =
  | { readonly kind: "task"; readonly placement: TaskPlacement }
  /** Directly below a task or group of the rest, or first. */
  | { readonly kind: "group"; readonly after: string | null };

/** Where a lifted row can land: a task in a section, or a whole group in the rest. */
export interface TaskSlot extends SortSlot {
  readonly to: TaskSlotPlace;
  /** Where that is, in words, for the live region. */
  readonly words: string;
}

/** A drop: one task to a place in a section, or one group to a place in the rest. */
export type TaskMove =
  | { readonly kind: "task"; readonly threadId: string; readonly placement: TaskPlacement }
  | { readonly kind: "group"; readonly groupId: string; readonly after: string | null };

/** A collapsed group has one row, even when it contains the current task, or will. */
export function taskSortRows(
  list: Pick<TaskList, "pinned" | "items">,
  {
    collapsed,
    draft = null,
    openThreadId,
    showPinned = false,
  }: {
    readonly collapsed: ReadonlySet<string>;
    /** The task being written, and the group it will start in; null while none is. */
    readonly draft?: { readonly groupId: string | null } | null;
    readonly openThreadId: string | null;
    readonly showPinned?: boolean;
  },
): TaskSortRow[] {
  const task = (row: TaskRow, section: TaskSection, index: number): TaskSortTask => ({
    kind: "task",
    key: row.threadId,
    task: row,
    section,
    place: index + 1,
  });
  return [
    ...(showPinned || list.pinned.length
      ? [
          { kind: "heading", key: pinnedHeadingKey } as const,
          ...list.pinned.map((row, index) => task(row, pinnedSection, index)),
          { kind: "rule", key: pinnedEndKey } as const,
        ]
      : []),
    ...(draft && draft.groupId === null ? [draftRow(null)] : []),
    ...list.items.flatMap((item, index): TaskSortRow[] => {
      if (item.kind === "task") return [task(item.row, recentSection, index)];
      const { id, name, rows } = item.group;
      const folded = collapsed.has(id);
      const section = { pinned: false, groupId: id };
      const writing = draft?.groupId === id;
      const shown = folded
        ? []
        : [...(writing ? [draftRow(id)] : []), ...rows.map((row, at) => task(row, section, at))];
      return [
        {
          kind: "group",
          key: id,
          groupId: id,
          name,
          count: rows.length,
          hidden: folded ? rows : [],
          collapsed: folded,
          current: folded && (writing || rows.some(({ threadId }) => threadId === openThreadId)),
          place: index + 1,
        },
        ...(shown.length || folded ? shown : [emptyRow(id)]),
      ];
    }),
  ];
}

const emptyRow = (groupId: string): TaskSortRow => ({
  kind: "empty",
  key: `${groupId}:empty`,
  groupId,
});

const draftRow = (groupId: string | null): TaskSortRow => ({
  kind: "draft",
  key: draftRowKey,
  groupId,
});

/** Whether a row stands in the rest: a task in no group, or a group's heading. */
const ofTheRest = (row: TaskSortRow): row is TaskSortTask | GroupRow =>
  row.kind === "group" || (row.kind === "task" && !row.section.pinned && !row.section.groupId);

/** Whether a row is drawn under a group's heading as part of it. */
const underGroup = (row: TaskSortRow | undefined): boolean => groupOver(row) !== null;

/** The group a row is drawn under the heading of; null for one under none. */
export const groupOver = (row: TaskSortRow | undefined): string | null =>
  row?.kind === "task"
    ? row.section.groupId
    : row?.kind === "empty" || row?.kind === "draft"
      ? row.groupId
      : null;

/**
 * Every place the row at `from` can land. A group lands anywhere in the rest, between its tasks
 * and groups. A task lands in any gap of any section, never above the Pinned heading; at the
 * foot of a group it lands first inside it, then, half a row on, just after it; onto the heading
 * of a group that shows nothing, it goes atop that group. Each gap says where in its section the
 * task goes, as the row above it there; a Done task still listed is passed over, since only open
 * tasks hold places, and so is the task being written, which nothing lands above. Without geometry
 * (the keyboard) every `y` is 0.
 */
export function taskSlots(
  { rows, from }: SortPick<TaskSortRow>,
  geometry: SortGeometry | null,
): TaskSlot[] {
  const lifted = rows[from]!;
  const rest = rows.filter((_, index) => index !== from);
  const layout = sortRest(geometry, from, rows.length);
  return lifted.kind === "group"
    ? groupSlots(rest, lifted, layout.at)
    : lifted.kind === "task"
      ? placeSlots(rest, from, lifted, layout, geometry)
      : [];
}

/**
 * Where the row below `previous` stands in its section, once the lifted row has left its own
 * place there: the places below that close up by one.
 */
const placeBelow = (
  previous: TaskSortTask | GroupRow,
  lifted: TaskSortTask | GroupRow,
  same: boolean,
) => previous.place + (same && previous.place > lifted.place ? 0 : 1);

function groupSlots(
  rest: readonly TaskSortRow[],
  lifted: GroupRow,
  at: (gap: number) => number,
): TaskSlot[] {
  const count = rest.filter(ofTheRest).length + 1;
  const slots: TaskSlot[] = [];
  let after: string | null = null;
  let place = 1;
  for (let gap = 0; gap <= rest.length; gap++) {
    const previous = rest[gap - 1];
    const next = rest[gap];
    if (previous && ofTheRest(previous)) {
      if (previous.kind === "group" || !previous.task.done) after = previous.key;
      place = placeBelow(previous, lifted, true);
    }
    // Never in Pinned, above its heading, or between a group's heading and its tasks.
    const inPinned =
      previous?.kind === "heading" || (previous?.kind === "task" && previous.section.pinned);
    if (inPinned || next?.kind === "heading" || next?.kind === "draft" || underGroup(next))
      continue;
    slots.push({
      gap,
      onto: null,
      y: at(gap),
      to: { kind: "group", after },
      words: `In Recent, ${place} of ${count}`,
    });
  }
  return slots;
}

function placeSlots(
  rest: readonly TaskSortRow[],
  from: number,
  lifted: TaskSortTask,
  { step, at, tops, heights }: SortRest,
  geometry: SortGeometry | null,
): TaskSlot[] {
  const own = lifted.section;
  const sameSection = ({ pinned, groupId }: TaskSection) =>
    pinned === own.pinned && groupId === own.groupId;
  // How many rows Pinned and the rest hold without the lifted one; a group's heading counts its own.
  const pinnedCount = rest.filter((row) => row.kind === "task" && row.section.pinned).length;
  const restCount = rest.filter(ofTheRest).length;
  /** A task's place in a section: the row it goes below there, and its place, from 1. */
  interface Spot {
    after: string | null;
    place: number;
  }
  const landing = (section: TaskSection, group: GroupRow | null, { after, place }: Spot) => {
    const { pinned, groupId } = section;
    const held = section.pinned
      ? pinnedCount
      : group
        ? group.count - (sameSection(section) ? 1 : 0)
        : restCount;
    const name = group?.name ?? (pinned ? "Pinned" : "Recent");
    return {
      // Pinned says nothing of the task's group, which is where it goes back to.
      to: {
        kind: "task" as const,
        placement: pinned ? { pinned, after } : { pinned, groupId, after },
      },
      words: `In ${name}, ${place} of ${held + 1}`,
    };
  };
  const slots: TaskSlot[] = [];
  const pinned: Spot = { after: null, place: 1 };
  const top: Spot = { after: null, place: 1 };
  const inGroup: Spot = { after: null, place: 1 };
  let group: GroupRow | null = null;
  for (let gap = 0; gap <= rest.length; gap++) {
    const previous = rest[gap - 1];
    const next = rest[gap];
    if (previous?.kind === "task") {
      const spot = previous.section.pinned ? pinned : previous.section.groupId ? inGroup : top;
      if (!previous.task.done) spot.after = previous.key;
      spot.place = placeBelow(previous, lifted, sameSection(previous.section));
      if (spot === top) group = null;
    } else if (previous?.kind === "group") {
      top.after = previous.groupId;
      top.place = placeBelow(previous, lifted, sameSection(recentSection));
      group = previous;
      inGroup.after = null;
      inGroup.place = 1;
    } else if (previous?.kind === "rule") group = null;
    if (next?.kind === "heading" || next?.kind === "draft") continue;
    const bare = next?.kind === "group" && next.collapsed ? next : null;
    // Hovering a bare heading holds the list still, so the heading stands where it always stood
    // and its middle drops into it. The gaps on either side move half a row out of its way.
    const y =
      at(gap) +
      (previous?.kind === "group" && previous.collapsed && gap - 1 >= from ? step / 2 : 0) -
      (bare && gap < from ? step / 2 : 0);
    const inPinned =
      previous?.kind === "heading" || (previous?.kind === "task" && previous.section.pinned);
    // Inside a group: below its heading, unless it shows nothing there, or below one of its tasks.
    const inside =
      group !== null &&
      ((previous?.kind === "group" && !previous.collapsed) ||
        (previous?.kind !== "empty" && underGroup(previous)));
    // Just after a group: anywhere below it that is not one of its own rows.
    const after = group !== null && !underGroup(next);
    if (inPinned) slots.push({ gap, onto: null, y, ...landing(pinnedSection, null, pinned) });
    else if (group === null)
      slots.push({ gap, onto: null, y, ...landing(recentSection, null, top) });
    else {
      // At a group's foot, both: the higher half of the gap is in it, the lower half after it.
      const foot = inside && after ? step / 4 : 0;
      // The group ends below its last row. The breathing room before the next
      // root row belongs outside, so it must not shift the in-group target.
      const margin =
        inside && after && geometry && gap < rest.length
          ? tops[gap]! - tops[gap - 1]! - heights[gap - 1]! - geometry.rowGap
          : 0;
      const section = { pinned: false, groupId: group.groupId };
      if (inside)
        slots.push({ gap, onto: null, y: y - foot - margin, ...landing(section, group, inGroup) });
      if (after) slots.push({ gap, onto: null, y: y + foot, ...landing(recentSection, null, top) });
    }
    if (bare) {
      const box = geometry?.boxes[gap >= from ? gap + 1 : gap];
      slots.push({
        gap: null,
        onto: bare.key,
        y: box ? box.top + box.height / 2 : 0,
        ...landing({ pinned: false, groupId: bare.groupId }, bare, { after: null, place: 1 }),
      });
    }
  }
  return slots;
}

/** The section a task slot puts the task in. */
const slotSection = (slot: TaskSlot): TaskSection | null =>
  slot.to.kind === "task"
    ? {
        pinned: slot.to.placement.pinned,
        groupId: slot.to.placement.pinned ? null : (slot.to.placement.groupId ?? null),
      }
    : null;

/** The slot the row already stands in: in its own gap, and for a task, in its own section. */
export function taskHomeSlot(
  { rows, from }: SortPick<TaskSortRow>,
  slots: readonly TaskSlot[],
): number {
  const lifted = rows[from]!;
  return slots.findIndex((slot) => {
    if (slot.gap !== from) return false;
    if (lifted.kind !== "task") return true;
    const section = slotSection(slot);
    return (
      section !== null &&
      section.pinned === lifted.section.pinned &&
      (section.pinned || section.groupId === lifted.section.groupId)
    );
  });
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
    const header: TaskSortRow = { ...lifted, collapsed: true };
    const folded = rows.flatMap((row): TaskSortRow[] =>
      row === lifted ? [header] : groupOver(row) === key ? [] : [row],
    );
    return { rows: folded, from: folded.indexOf(header) };
  },
  slots: taskSlots,
  home: taskHomeSlot,
  move: taskSlotMove,
  words: (_pick, slot) => slot.words,
  // A task eases into the indent of the group it would land in, and out of it; held away, it
  // would land back where it was. Dropped onto a heading, it stands on that heading.
  dress: (lifted, { rows, from }, slot) => {
    const row = rows[from]!;
    if (row.kind !== "task") return;
    const section = slot === null ? row.section : slot.onto === null ? slotSection(slot) : null;
    lifted.dataset.sortPlace =
      section && !section.pinned && section.groupId !== null ? "group" : "root";
  },
  undress: (lifted) => lifted.removeAttribute("data-sort-place"),
};
