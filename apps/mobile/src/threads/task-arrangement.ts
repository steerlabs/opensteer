import {
  taskSection,
  type TaskList,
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

/** One line of the sheet: a section's heading, or a task in that section. */
export type ArrangeLine =
  | {
      readonly kind: "heading";
      readonly key: string;
      readonly pinned: boolean;
      readonly groupId: string | null;
      readonly title: string;
    }
  | {
      readonly kind: "task";
      readonly key: string;
      readonly pinned: boolean;
      readonly groupId: string | null;
      readonly row: TaskRow;
      readonly index: number;
      readonly size: number;
      readonly title: string;
    };

/** The sections a person arranges: Pinned, then the rest of their open tasks. */
export type ArrangeList = Pick<TaskList, "pinned" | "open" | "groups">;

const pinnedHeading = "arrange:pinned";
const recentHeading = "arrange:recent";

/** What a person can arrange of a list: its open tasks, Pinned first; Done ones are not theirs to move. */
export function arrangeable(list: ArrangeList): ArrangeList {
  return {
    groups: list.groups.map((group) => ({ ...group, rows: group.rows.filter((row) => !row.done) })),
    pinned: list.pinned.filter((row) => !row.done),
    open: list.open.filter((row) => !row.done),
  };
}

/** Every heading is a drop target, even when there is nothing under it. */
export function arrangeLines(list: ArrangeList): readonly ArrangeLine[] {
  const lines: ArrangeLine[] = [];
  function section(
    key: string,
    title: string,
    rows: readonly TaskRow[],
    groupId: string | null,
    pinned = false,
  ) {
    lines.push({ kind: "heading", key, title, groupId, pinned });
    rows.forEach((row, index) =>
      lines.push({
        kind: "task",
        key: row.threadId,
        row,
        index,
        size: rows.length,
        title,
        pinned,
        groupId,
      }),
    );
  }
  section(pinnedHeading, "Pinned", list.pinned, null, true);
  section(recentHeading, "Recent", taskSection(list, { pinned: false, groupId: null }), null);
  for (const group of list.groups)
    section(`arrange:group:${group.id}`, group.name, group.rows, group.id);
  return lines;
}

/**
 * Where a task dropped directly below `above` goes: atop a heading's section, or below a task.
 * Pinned says nothing of the task's group, which is where it goes back to.
 */
export function placementBelow(above: ArrangeLine): TaskPlacement {
  return {
    pinned: above.pinned,
    ...(above.pinned ? {} : { groupId: above.groupId }),
    after: above.kind === "task" ? above.key : null,
  };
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

/** How a placement reads: its section, and the task's place in it, counted from 1. */
export function placementWords(
  list: ArrangeList,
  threadId: string,
  placement: TaskPlacement,
): string {
  const groupId =
    placement.groupId === undefined
      ? ([...list.pinned, ...list.open].find((row) => row.threadId === threadId)?.groupId ?? null)
      : placement.groupId;
  const group = list.groups.find((item) => item.id === groupId);
  const rows = taskSection(list, { pinned: placement.pinned, groupId }).filter(
    (row) => row.threadId !== threadId,
  );
  const at =
    placement.after === null ? 0 : rows.findIndex((row) => row.threadId === placement.after) + 1;
  return `In ${placement.pinned ? "Pinned" : (group?.name ?? "Recent")}, ${at + 1} of ${rows.length + 1}`;
}

/** The lines' keys and heights, as the UI thread holds them. */
export interface ArrangeLayout {
  readonly keys: readonly string[];
  readonly heights: readonly number[];
}

/** A drag's lines without the one it holds: where each would stand, and how tall it is. */
export interface ArrangeRest {
  readonly keys: readonly string[];
  readonly tops: readonly number[];
  readonly heights: readonly number[];
}

/** Where each line stands, from the list's top. */
export function topsOf(layout: ArrangeLayout): Record<string, number> {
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
export function heightOf(layout: ArrangeLayout): number {
  "worklet";
  let height = 0;
  for (const line of layout.heights) height += line;
  return height;
}

/** The lines a drag moves among: every line but the one at `from`, closed up. */
export function restOf(layout: ArrangeLayout, from: number): ArrangeRest {
  "worklet";
  const keys: string[] = [];
  const tops: number[] = [];
  const heights: number[] = [];
  let top = 0;
  for (let index = 0; index < layout.keys.length; index++) {
    if (index === from) continue;
    keys.push(layout.keys[index]!);
    tops.push(top);
    heights.push(layout.heights[index]!);
    top += layout.heights[index]!;
  }
  return { keys, tops, heights };
}

/** Where the held line's top stands when it would drop below `rest.keys[gap]`. */
export function gapTop(rest: ArrangeRest, gap: number): number {
  "worklet";
  return rest.tops[gap]! + rest.heights[gap]!;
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
  let distance = Math.abs(gapTop(rest, current) + height / 2 - middle) - height / 6;
  for (let gap = 0; gap < rest.keys.length; gap++) {
    const away = Math.abs(gapTop(rest, gap) + height / 2 - middle);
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
