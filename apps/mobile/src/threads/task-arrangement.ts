import type { TaskList, TaskListItem, TaskPlacement, TaskRow } from "@opensteer/client/host";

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
 * group, which stands nowhere and takes no room: a task dropped below it goes just after the group.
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
      readonly pinned: false;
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
      /** Its place in its section, from 0: in Recent, among the tasks and groups there. */
      readonly index: number;
      readonly size: number;
      readonly title: string;
    }
  | { readonly kind: "end"; readonly key: string; readonly groupId: string };

/** The sections a person arranges: Pinned, then the rest, tasks and groups among each other. */
export type ArrangeList = Pick<TaskList, "pinned" | "items" | "open" | "groups">;

const pinnedHeading = "arrange:pinned";
const recentHeading = "arrange:recent";

/**
 * What a person can arrange of a list: its open tasks, Pinned first, and its groups; Done tasks
 * are not theirs to move. Without groups, every task is in none.
 */
export function arrangeable(list: ArrangeList, grouped = true): ArrangeList {
  const open = (rows: readonly TaskRow[]) => rows.filter((row) => !row.done);
  const items: readonly TaskListItem[] = grouped
    ? list.items.flatMap((item): TaskListItem[] =>
        item.kind === "group"
          ? [{ ...item, group: { ...item.group, rows: open(item.group.rows) } }]
          : item.row.done
            ? []
            : [item],
      )
    : open(list.open).map((row) => ({ kind: "task", id: row.threadId, row }));
  return {
    pinned: open(list.pinned),
    items,
    open: items.flatMap((item) => (item.kind === "task" ? [item.row] : item.group.rows)),
    groups: items.flatMap((item) => (item.kind === "group" ? [item.group] : [])),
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
    groupId: string | null,
    pinned = false,
  ) => lines.push({ kind: "task", key: row.threadId, row, index, size, title, pinned, groupId });
  lines.push({ kind: "heading", key: pinnedHeading, title: "Pinned", groupId: null, pinned: true });
  list.pinned.forEach((row, index) => task(row, index, list.pinned.length, "Pinned", null, true));
  lines.push({
    kind: "heading",
    key: recentHeading,
    title: "Recent",
    groupId: null,
    pinned: false,
  });
  list.items.forEach((item, index) => {
    if (item.kind === "task") {
      task(item.row, index, list.items.length, "Recent", null);
      return;
    }
    const { id, name, rows } = item.group;
    lines.push({
      kind: "group",
      index,
      size: list.items.length,
      key: `arrange:group:${id}`,
      title: name,
      groupId: id,
      pinned: false,
    });
    rows.forEach((row, at) => task(row, at, rows.length, name, id));
    lines.push({ kind: "end", key: `arrange:end:${id}`, groupId: id });
  });
  return lines;
}

/**
 * Where a task dropped directly below `above` goes: atop a heading's section, below a task, or
 * just after the group a group's end closes. Pinned says nothing of the task's group, which is
 * where it goes back to.
 */
export function placementBelow(above: ArrangeLine): TaskPlacement {
  if (above.kind === "end") return { pinned: false, groupId: null, after: above.groupId };
  return {
    pinned: above.pinned,
    ...(above.pinned ? {} : { groupId: above.groupId }),
    after: above.kind === "task" ? above.key : null,
  };
}

/** Whether a task dropped directly below `line` lands in a group, and so stands indented. */
export function landsInGroup(line: ArrangeLine): boolean {
  return line.kind !== "end" && !line.pinned && line.groupId !== null;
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

/** Groups move between whole rows in Recent. A group's end represents the whole group. */
export function groupDrop(
  lines: readonly ArrangeLine[],
  groupId: string,
  aboveKey: string,
): string | null | undefined {
  const from = lines.findIndex((line) => line.kind === "group" && line.groupId === groupId);
  const above = lines.find((line) => line.key === aboveKey);
  if (from < 1 || !above || lines[from - 1]!.key === aboveKey) return undefined;
  if (above.kind === "end") return above.groupId === groupId ? undefined : above.groupId;
  if (above.pinned || above.groupId !== null) return undefined;
  return above.kind === "task" ? above.key : null;
}

/** How a placement reads: its section, and the task's place in it, counted from 1. */
export function placementWords(
  list: ArrangeList,
  threadId: string,
  placement: TaskPlacement,
): string {
  const groupId = placement.pinned
    ? null
    : placement.groupId === undefined
      ? ([...list.pinned, ...list.open].find((row) => row.threadId === threadId)?.groupId ?? null)
      : placement.groupId;
  const group = list.groups.find((item) => item.id === groupId);
  // In Recent a group holds one place, as a task does.
  const ids = (
    placement.pinned
      ? list.pinned.map((row) => row.threadId)
      : group
        ? group.rows.map((row) => row.threadId)
        : list.items.map((item) => item.id)
  ).filter((id) => id !== threadId);
  const at = placement.after === null ? 0 : ids.indexOf(placement.after) + 1;
  return `In ${placement.pinned ? "Pinned" : (group?.name ?? "Recent")}, ${at + 1} of ${ids.length + 1}`;
}

/** The lines' keys and heights, as the UI thread holds them. */
export interface ArrangeLayout {
  readonly keys: readonly string[];
  readonly heights: readonly number[];
  /** Whether a task dropped below each line lands in a group. */
  readonly grouped: readonly boolean[];
  /** Whether each line is the end of a group. */
  readonly ends: readonly boolean[];
}

/** The layout of a sheet's lines, each kind its own height and a group's end none. */
export function arrangeLayout(
  lines: readonly ArrangeLine[],
  heights: { readonly task: number; readonly heading: number },
): ArrangeLayout {
  return {
    keys: lines.map((line) => line.key),
    heights: lines.map((line) =>
      line.kind === "heading" ? heights.heading : line.kind === "end" ? 0 : heights.task,
    ),
    grouped: lines.map(landsInGroup),
    ends: lines.map((line) => line.kind === "end"),
  };
}

/** A drag's lines without the one it holds: where each would stand, and how tall it is. */
export interface ArrangeRest {
  /** Indices of legal predecessors. A group has no stops inside Pinned or another group. */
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
  const recent = movingGroup ? layout.keys.indexOf(recentHeading) : 0;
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
    if (!movingGroup || (index >= recent && !layout.grouped[index])) gaps.push(keys.length);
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
