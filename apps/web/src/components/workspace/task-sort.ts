import type {
  TaskGroupPlacement,
  TaskList,
  TaskListItem,
  TaskPlacement,
  TaskRow,
  TaskSection,
} from "@opensteer/client/host";
import { sortRest, type SortGeometry, type SortRest, type SortSlot } from "./row-sort.js";
import type { SortPick, SortPlan } from "./use-row-sort.js";

/** The Pinned heading's key in the task list. Pinned starts below it. */
export const pinnedHeadingKey = "tasks:pinned";
/** The key of the Tasks heading. Pinned ends above it and the rest of the list starts below it. */
export const tasksHeadKey = "tasks:head";
/** The key of the row standing where the task being written will land. */
export const draftRowKey = "tasks:draft";

const pinnedSection: TaskSection = { pinned: true, groupId: null };
const restSection: TaskSection = { pinned: false, groupId: null };

/**
 * The task list as drawn, and as drag-and-drop sees it: the Pinned heading over what is pinned,
 * while anything is, then the Tasks heading over the rest. Both are in the person's order, tasks
 * and groups among each other, each group's heading over its tasks. Every row moves out of the way
 * of a lifted one; only an open task or a group lifts.
 */
export type TaskSortRow =
  | {
      readonly kind: "task";
      readonly key: string;
      readonly task: TaskRow;
      readonly section: TaskSection;
      /**
       * Its place in its section, from 1: in its group (counting those a collapsed group hides),
       * or among the tasks and groups of Pinned or the rest.
       */
      readonly place: number;
    }
  | { readonly kind: "heading"; readonly key: typeof pinnedHeadingKey }
  | { readonly kind: "head"; readonly key: typeof tasksHeadKey }
  | {
      readonly kind: "group";
      readonly key: string;
      readonly groupId: string;
      readonly name: string;
      readonly pinned: boolean;
      /** Its Home takes it into Pinned. */
      readonly pinnable: boolean;
      /** How many tasks it holds, drawn or not. */
      readonly count: number;
      /** Those it does not draw while collapsed. */
      readonly hidden: readonly TaskRow[];
      readonly collapsed: boolean;
      /** The collapsed header represents the task open on this device. */
      readonly current: boolean;
      /** Everything in it is settled and seen, and none of it is open: it steps back as they do. */
      readonly quiet: boolean;
      /** Its place among the tasks and groups of Pinned or the rest, from 1. */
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
  | { readonly kind: "group"; readonly placement: TaskGroupPlacement };

/** Where a lifted row can land: a task in a section, or a whole group in Pinned or the rest. */
export interface TaskSlot extends SortSlot {
  readonly to: TaskSlotPlace;
  /** Where that is, in words, for the live region. */
  readonly words: string;
}

/** A drop: one task to a place in a section, or one group to a place in Pinned or the rest. */
export type TaskMove =
  | { readonly kind: "task"; readonly threadId: string; readonly placement: TaskPlacement }
  | { readonly kind: "group"; readonly groupId: string; readonly placement: TaskGroupPlacement };

/** A collapsed group has one row, even when it contains the current task, or will. */
export function taskSortRows(
  list: Pick<TaskList, "pinned" | "items">,
  {
    collapsed,
    draft = null,
    groupsPinnable = false,
    omit = null,
    openThreadId,
    showPinned = false,
  }: {
    readonly collapsed: ReadonlySet<string>;
    /** The task being written, and the group it will start in; null while none is. */
    readonly draft?: { readonly groupId: string | null } | null;
    /** The Home takes groups into Pinned (`taskGroupPinsAvailable`). */
    readonly groupsPinnable?: boolean;
    /** Tasks drawn elsewhere, which their group still holds. */
    readonly omit?: ReadonlySet<string> | null;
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
  const part = (items: readonly TaskListItem[], root: TaskSection) =>
    items.flatMap((item, index): TaskSortRow[] => {
      if (item.kind === "task") return [task(item.row, root, index)];
      const { id, name, pinned } = item.group;
      const rows = item.group.rows.filter(({ threadId }) => !omit?.has(threadId));
      const folded = collapsed.has(id);
      const section: TaskSection = { pinned: false, groupId: id };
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
          pinned,
          pinnable: groupsPinnable,
          count: rows.length,
          hidden: folded ? rows : [],
          collapsed: folded,
          current: folded && (writing || rows.some(({ threadId }) => threadId === openThreadId)),
          quiet:
            !writing && rows.every(({ quiet, threadId }) => quiet && threadId !== openThreadId),
          place: index + 1,
        },
        ...(shown.length || folded ? shown : [emptyRow(id)]),
      ];
    });
  return [
    ...(showPinned || list.pinned.length
      ? [{ kind: "heading", key: pinnedHeadingKey } as const, ...part(list.pinned, pinnedSection)]
      : []),
    { kind: "head", key: tasksHeadKey },
    ...(draft && draft.groupId === null ? [draftRow(null)] : []),
    ...part(list.items, restSection),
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

const sameSection = (left: TaskSection, right: TaskSection) =>
  left.pinned === right.pinned && left.groupId === right.groupId;

/** The section a task or a group's heading stands in; null for any other row. */
const sectionOf = (row: TaskSortRow): TaskSection | null =>
  row.kind === "task"
    ? row.section
    : row.kind === "group"
      ? row.pinned
        ? pinnedSection
        : restSection
      : null;

/** The section inside a group, wherever the group stands. */
const inside = ({ groupId }: GroupRow): TaskSection => ({ pinned: false, groupId });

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
 * Every place the row at `from` can land, never above the first heading. A group lands anywhere
 * in Pinned or the rest, between the tasks and groups there. A task lands in any gap of any
 * section; at the foot of a group it lands first inside it, then, half a row on, just after it;
 * onto the heading of a group that shows nothing, it goes atop that group. Each gap says where in
 * its section the row goes, as the row above it there; a Done task still listed is passed over,
 * since only open tasks hold places, and so is the task being written, which nothing lands above.
 * Without geometry (the keyboard) every `y` is 0.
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

/** Where a gap puts a row in one section: below which row there, and its place, from 1. */
interface Spot {
  readonly section: TaskSection;
  readonly after: string | null;
  readonly place: number;
}

const atop = (section: TaskSection): Spot => ({ section, after: null, place: 1 });

/**
 * The spot once a gap is below `row` too: the same, unless the row stands in its section. Once the
 * lifted row has left its own place there, the places below that close up by one.
 */
function below(spot: Spot, row: TaskSortRow, lifted: TaskSortTask | GroupRow): Spot {
  if ((row.kind !== "task" && row.kind !== "group") || !standsIn(row, spot.section)) return spot;
  const closed = standsIn(lifted, spot.section) && row.place > lifted.place;
  return {
    section: spot.section,
    after: row.kind === "task" && row.task.done ? spot.after : row.key,
    place: row.place + (closed ? 0 : 1),
  };
}

const standsIn = (row: TaskSortRow, section: TaskSection): boolean => {
  const own = sectionOf(row);
  return own !== null && sameSection(own, section);
};

/** The spot in the first part a list draws: Pinned, when it has one, or the rest. */
const firstPart = (rows: readonly TaskSortRow[]): Spot =>
  atop(rows.some(({ kind }) => kind === "heading") ? pinnedSection : restSection);

/** The spot in the part a gap below `row` is in: the rest, from the Tasks heading on. */
const partBelow = (part: Spot, row: TaskSortRow, lifted: TaskSortTask | GroupRow): Spot =>
  row.kind === "head" ? atop(restSection) : below(part, row, lifted);

/**
 * Whether nothing lands just above `row`: it heads the part it starts (above the Tasks heading is
 * Pinned's foot, while there is a Pinned), or it is the task being written.
 */
const headsPart = (row: TaskSortRow | undefined, part: Spot): boolean =>
  row?.kind === "heading" ||
  row?.kind === "draft" ||
  (row?.kind === "head" && !part.section.pinned);

/** Where a drop lands, in words: the section's name, the place, and how many it then holds. */
const landingWords = (
  rest: readonly TaskSortRow[],
  { section, place }: Spot,
  name = section.pinned ? "Pinned" : "Tasks",
  held = rest.filter((row) => standsIn(row, section)).length,
) => `In ${name}, ${place} of ${held + 1}`;

function groupSlots(
  rest: readonly TaskSortRow[],
  lifted: GroupRow,
  at: (gap: number) => number,
): TaskSlot[] {
  const slots: TaskSlot[] = [];
  let part = firstPart(rest);
  for (let gap = 0; gap <= rest.length; gap++) {
    const previous = rest[gap - 1];
    const next = rest[gap];
    if (previous) part = partBelow(part, previous, lifted);
    // Nor between a group's heading and its tasks.
    if (headsPart(next, part) || underGroup(next)) continue;
    const { pinned } = part.section;
    if (pinned && !lifted.pinnable) continue;
    slots.push({
      gap,
      onto: null,
      y: at(gap),
      to: { kind: "group", placement: { pinned, after: part.after } },
      words: landingWords(rest, part),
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
  const landing = (spot: Spot, group: GroupRow | null = null) => {
    const { pinned, groupId } = spot.section;
    const { after } = spot;
    return {
      // Pinned says nothing of the task's group, which is where it goes back to.
      to: {
        kind: "task" as const,
        placement: pinned ? { pinned, after } : { pinned, groupId, after },
      },
      // A group counts its own tasks, drawn or not.
      words: group
        ? landingWords(
            rest,
            spot,
            group.name,
            group.count - (standsIn(lifted, spot.section) ? 1 : 0),
          )
        : landingWords(rest, spot),
    };
  };
  const slots: TaskSlot[] = [];
  let part = firstPart(rest);
  /** The group the gap is in or just after, and where in it the gap is. */
  let group: GroupRow | null = null;
  let inGroup = part;
  for (let gap = 0; gap <= rest.length; gap++) {
    const previous = rest[gap - 1];
    const next = rest[gap];
    if (previous) {
      part = partBelow(part, previous, lifted);
      inGroup = below(inGroup, previous, lifted);
    }
    if (previous?.kind === "group") {
      group = previous;
      inGroup = atop(inside(previous));
    } else if (previous?.kind === "head" || (previous?.kind === "task" && !underGroup(previous)))
      group = null;
    if (headsPart(next, part)) continue;
    const bare = next?.kind === "group" && next.collapsed ? next : null;
    // Hovering a bare heading holds the list still, so the heading stands where it always stood
    // and its middle drops into it. The gaps on either side move half a row out of its way.
    const y =
      at(gap) +
      (previous?.kind === "group" && previous.collapsed && gap - 1 >= from ? step / 2 : 0) -
      (bare && gap < from ? step / 2 : 0);
    if (group === null) slots.push({ gap, onto: null, y, ...landing(part) });
    else {
      // In the group: below its heading, unless it shows nothing there, or below one of its tasks.
      const within =
        (previous?.kind === "group" && !previous.collapsed) ||
        (previous?.kind !== "empty" && underGroup(previous));
      // Just after it: anywhere below it that is not one of its own rows.
      const after = !underGroup(next);
      // At a group's foot, both: the higher half of the gap is in it, the lower half after it.
      const foot = within && after ? step / 4 : 0;
      // The group ends below its last row. The breathing room before the next
      // root row belongs outside, so it must not shift the in-group target.
      const margin =
        within && after && geometry && gap < rest.length
          ? tops[gap]! - tops[gap - 1]! - heights[gap - 1]! - geometry.rowGap
          : 0;
      if (within) slots.push({ gap, onto: null, y: y - foot - margin, ...landing(inGroup, group) });
      if (after) slots.push({ gap, onto: null, y: y + foot, ...landing(part) });
    }
    if (bare) {
      const box = geometry?.boxes[gap >= from ? gap + 1 : gap];
      slots.push({
        gap: null,
        onto: bare.key,
        y: box ? box.top + box.height / 2 : 0,
        ...landing(atop(inside(bare)), bare),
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
    return section !== null && sameSection(section, lifted.section);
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
  if (!target || !home || samePlacement(target.placement, home.placement)) return null;
  return target.kind === "group"
    ? { kind: "group", groupId: key, placement: target.placement }
    : { kind: "task", threadId: key, placement: target.placement };
}

const samePlacement = (left: TaskPlacement, right: TaskPlacement) =>
  left.pinned === right.pinned && left.groupId === right.groupId && left.after === right.after;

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
