import {
  listItemRows,
  type TaskGroupPlacement,
  type TaskList,
  type TaskListItem,
  type TaskPlacement,
  type TaskRow,
} from "@opensteer/client/host";

/**
 * The arrange sheet's model: its lines in the person's order, where a drop
 * puts a task, and the geometry its drag reads on the UI thread.
 *
 * Every line has a fixed height, so where each one stands is known without
 * measuring: the sheet places lines by their tops and moves them only by
 * transform, so a new order (the drag's, or the list's once the Home answers)
 * is a slide and never a reflow.
 */

/**
 * One line of the sheet: a fixed heading (Pinned or Recent), a movable group, a task, or the end of a
 * group, which stands nowhere and takes no room: what is dropped below it goes just after the group.
 * A task in a group is not pinned, even where the group is.
 */
export type ArrangeLine =
  | {
      readonly kind: "heading";
      readonly key: string;
      readonly pinned: boolean;
      readonly groupId: string | null;
      readonly title: string;
    }
  | {
      readonly kind: "group";
      readonly key: string;
      readonly groupId: string;
      readonly pinned: boolean;
      readonly title: string;
      readonly index: number;
      readonly size: number;
    }
  | {
      readonly kind: "task";
      readonly key: string;
      readonly pinned: boolean;
      readonly groupId: string | null;
      readonly row: TaskRow;
      /** Its place in its section, from 0: out of a group, among the tasks and groups there. */
      readonly index: number;
      readonly size: number;
      readonly title: string;
    }
  | {
      readonly kind: "end";
      readonly key: string;
      readonly pinned: boolean;
      readonly groupId: string;
    };

/** The sections a person arranges: Pinned, then the rest, each tasks and groups in one order. */
export type ArrangeList = Pick<TaskList, "pinned" | "items" | "open" | "groups">;

const pinnedHeading = "arrange:pinned";
const recentHeading = "arrange:recent";

/**
 * What a person can arrange of a list: its open tasks, Pinned first, and its groups; Done tasks
 * are not theirs to move. Without groups, every task is in none.
 */
export function arrangeable(list: ArrangeList, grouped = true): ArrangeList {
  const open = (rows: readonly TaskRow[]) => rows.filter((row) => !row.done);
  const part = (items: readonly TaskListItem[]): readonly TaskListItem[] =>
    grouped
      ? items.flatMap((item): TaskListItem[] =>
          item.kind === "group"
            ? [{ ...item, group: { ...item.group, rows: open(item.group.rows) } }]
            : item.row.done
              ? []
              : [item],
        )
      : open(listItemRows(items)).map((row) => ({ kind: "task", id: row.threadId, row }));
  const pinned = part(list.pinned);
  const items = part(list.items);
  const drawn = [...pinned, ...items];
  return {
    pinned,
    items,
    open: listItemRows(drawn),
    groups: drawn.flatMap((item) => (item.kind === "group" ? [item.group] : [])),
  };
}

/** Every heading is a drop target, even when there is nothing under it. */
export function arrangeLines(list: ArrangeList): readonly ArrangeLine[] {
  const lines: ArrangeLine[] = [];
  const task = (
    row: TaskRow,
    index: number,
    size: number,
    title: string,
    pinned: boolean,
    groupId: string | null,
  ) => lines.push({ kind: "task", key: row.threadId, row, index, size, title, pinned, groupId });
  const part = (key: string, pinned: boolean, items: readonly TaskListItem[]) => {
    const title = partTitle(pinned);
    const size = items.length;
    lines.push({ kind: "heading", key, title, groupId: null, pinned });
    items.forEach((item, index) => {
      if (item.kind === "task") {
        task(item.row, index, size, title, pinned, null);
        return;
      }
      const { id, name, rows } = item.group;
      const group = { groupId: id, pinned };
      lines.push({
        kind: "group",
        key: `arrange:group:${id}`,
        title: name,
        index,
        size,
        ...group,
      });
      rows.forEach((row, at) => task(row, at, rows.length, name, false, id));
      lines.push({ kind: "end", key: `arrange:end:${id}`, ...group });
    });
  };
  part(pinnedHeading, true, list.pinned);
  part(recentHeading, false, list.items);
  return lines;
}

/** What each part of the list is called, under its heading and as a move is said. */
export function partTitle(pinned: boolean): string {
  return pinned ? "Pinned" : "Recent";
}

/** Whether a task dropped directly below `line` lands in a group, and so stands indented. */
export function landsInGroup(line: ArrangeLine): boolean {
  return line.kind !== "end" && line.groupId !== null;
}

/**
 * Where something dropped directly below `above`, and in no group, goes: atop a heading's part,
 * below a task, or just after the group a group's end closes.
 */
function partPlacementBelow(above: ArrangeLine): TaskGroupPlacement {
  const after = above.kind === "end" ? above.groupId : above.kind === "task" ? above.key : null;
  return { pinned: above.pinned, after };
}

/**
 * Where a task dropped directly below `above` goes: into a group, or where a group would. Pinned
 * says nothing of the task's group, which is where it goes back to.
 */
export function placementBelow(above: ArrangeLine): TaskPlacement {
  if (landsInGroup(above))
    return {
      pinned: false,
      groupId: above.groupId,
      after: above.kind === "task" ? above.key : null,
    };
  const placement = partPlacementBelow(above);
  return placement.pinned ? placement : { ...placement, groupId: null };
}

/**
 * Where a task dropped below the line `aboveKey` goes, or null when that is where it stands
 * (or either line is gone).
 */
export function dropPlacement(
  lines: readonly ArrangeLine[],
  threadId: string,
  aboveKey: string,
): TaskPlacement | null {
  const from = lines.findIndex((line) => line.key === threadId);
  const above = lines.find((line) => line.key === aboveKey);
  if (from < 1 || above === undefined || above.key === threadId) return null;
  if (lines[from - 1]!.key === aboveKey) return null;
  return lines[from]!.kind === "task" ? placementBelow(above) : null;
}

/**
 * Where a group dropped below the line `aboveKey` goes: between whole tasks and groups, as a
 * group holds no other. Null when that is where it stands (or either line is gone).
 */
export function groupDropPlacement(
  lines: readonly ArrangeLine[],
  groupId: string,
  aboveKey: string,
): TaskGroupPlacement | null {
  const from = lines.findIndex((line) => line.kind === "group" && line.groupId === groupId);
  const above = lines.find((line) => line.key === aboveKey);
  if (from < 1 || !above || lines[from - 1]!.key === aboveKey) return null;
  return landsInGroup(above) || above.groupId === groupId ? null : partPlacementBelow(above);
}

/** How a task's or a group's placement reads: its section, and its place there, counted from 1. */
export function placementWords(list: ArrangeList, id: string, placement: TaskPlacement): string {
  const groupId = placement.pinned
    ? null
    : placement.groupId === undefined
      ? (list.open.find((row) => row.threadId === id)?.groupId ?? null)
      : placement.groupId;
  const group = list.groups.find((item) => item.id === groupId);
  // Out of a group, a group holds one place, as a task does.
  const ids = (
    group
      ? group.rows.map((row) => row.threadId)
      : (placement.pinned ? list.pinned : list.items).map((item) => item.id)
  ).filter((other) => other !== id);
  const at = placement.after === null ? 0 : ids.indexOf(placement.after) + 1;
  return `In ${group?.name ?? partTitle(placement.pinned)}, ${at + 1} of ${ids.length + 1}`;
}

/** The lines' keys and heights, as the UI thread holds them. */
export interface ArrangeLayout {
  readonly keys: readonly string[];
  readonly heights: readonly number[];
  /** Whether a task dropped below each line lands in a group. */
  readonly grouped: readonly boolean[];
  /** Whether each line is the end of a group. */
  readonly ends: readonly boolean[];
  /** Whether a group can be dropped below each line. */
  readonly takesGroup: readonly boolean[];
}

/**
 * The layout of a sheet's lines, each kind its own height and a group's end none. A group goes
 * into Pinned only where the Home pins groups.
 */
export function arrangeLayout(
  lines: readonly ArrangeLine[],
  heights: { readonly task: number; readonly heading: number },
  groupsPinnable: boolean,
): ArrangeLayout {
  return {
    keys: lines.map((line) => line.key),
    heights: lines.map((line) =>
      line.kind === "heading" ? heights.heading : line.kind === "end" ? 0 : heights.task,
    ),
    grouped: lines.map(landsInGroup),
    ends: lines.map((line) => line.kind === "end"),
    takesGroup: lines.map((line) => !landsInGroup(line) && (groupsPinnable || !line.pinned)),
  };
}

/** A drag's lines without the one it holds: where each would stand, and how tall it is. */
export interface ArrangeRest {
  /** Indices of legal predecessors: any line for a task, those that take one for a group. */
  readonly gaps: readonly number[];
  readonly movingGroup: boolean;
  readonly folded: number;
  readonly height: number;
  readonly keys: readonly string[];
  readonly tops: readonly number[];
  readonly heights: readonly number[];
  readonly grouped: readonly boolean[];
  readonly ends: readonly boolean[];
}

/** Where each line stands, from the list's top. */
export function topsOf(layout: Pick<ArrangeLayout, "keys" | "heights">): Record<string, number> {
  "worklet";
  const tops: Record<string, number> = {};
  let top = 0;
  for (let index = 0; index < layout.keys.length; index++) {
    tops[layout.keys[index]!] = top;
    top += layout.heights[index]!;
  }
  return tops;
}

/** How tall the lines stand together. */
export function heightOf(layout: Pick<ArrangeLayout, "heights">): number {
  "worklet";
  let height = 0;
  for (const line of layout.heights) height += line;
  return height;
}

/** A lifted group folds into its header. All other rows keep their measured positions
 * relative to one another, including the two task destinations at each group's foot. */
export function restOf(layout: ArrangeLayout, from: number, movingGroup = false): ArrangeRest {
  "worklet";
  const gaps: number[] = [];
  const keys: string[] = [];
  const tops: number[] = [];
  const heights: number[] = [];
  const grouped: boolean[] = [];
  const ends: boolean[] = [];
  let folded = 0;
  let top = 0;
  for (let index = 0; index < layout.keys.length; index++) {
    if (index === from) {
      if (movingGroup) {
        while (++index < layout.keys.length && !layout.ends[index])
          folded += layout.heights[index]!;
      }
      continue;
    }
    if (!movingGroup || layout.takesGroup[index]) gaps.push(keys.length);
    keys.push(layout.keys[index]!);
    tops.push(top);
    heights.push(layout.heights[index]!);
    grouped.push(layout.grouped[index]!);
    ends.push(layout.ends[index]!);
    top += layout.heights[index]!;
  }
  return { keys, tops, heights, grouped, ends, gaps, movingGroup, folded, height: top };
}

/** Where the held line's top stands when it would drop below `rest.keys[gap]`. */
export function gapTop(rest: ArrangeRest, gap: number): number {
  "worklet";
  return rest.tops[gap]! + rest.heights[gap]!;
}

/**
 * Where the held line's middle is aimed in a gap. At a group's foot two gaps stand in one place,
 * last in the group and just after it, so the upper half of that place is the first and the
 * lower half the second.
 */
function gapAim(rest: ArrangeRest, gap: number, height: number): number {
  "worklet";
  const foot = rest.movingGroup
    ? 0
    : rest.ends[gap]
      ? height / 4
      : rest.ends[gap + 1]
        ? -height / 4
        : 0;
  return gapTop(rest, gap) + height / 2 + foot;
}

/**
 * The gap nearest a held line whose middle is at `middle`, below any line (a heading opens its
 * section). Leaving the current gap takes a sixth of the line's height more, so a finger resting
 * between two gaps does not flicker between them.
 */
export function nearestGap(
  rest: ArrangeRest,
  height: number,
  middle: number,
  current: number,
): number {
  "worklet";
  let best = current;
  let distance = Math.abs(gapAim(rest, current, height) - middle) - height / 6;
  for (const gap of rest.gaps) {
    const away = Math.abs(gapAim(rest, gap, height) - middle);
    if (away < distance) {
      best = gap;
      distance = away;
    }
  }
  return best;
}

/** Where every line stands with the held line `key` dropped below `rest.keys[gap]`. */
export function topsWith(
  rest: ArrangeRest,
  gap: number,
  key: string,
  height: number,
): Record<string, number> {
  "worklet";
  const tops: Record<string, number> = {};
  for (let index = 0; index < rest.keys.length; index++)
    tops[rest.keys[index]!] = rest.tops[index]! + (index > gap ? height : 0);
  tops[key] = gapTop(rest, gap);
  return tops;
}
