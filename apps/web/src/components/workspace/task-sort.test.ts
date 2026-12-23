import { describe, expect, it } from "vitest";
import type { TaskListItem, TaskPlacement, TaskRow } from "@opensteer/client/host";
import {
  draftRowKey,
  pinnedHeadingKey,
  tasksHeadKey,
  taskHomeSlot,
  taskSlotMove,
  taskSlots,
  taskSortPlan,
  taskSortRows,
  type TaskSlot,
  type TaskSortRow,
} from "./task-sort.js";

type Entry = string | [string, "done"];
/** A group of tasks by name; collapsed when its name starts with `-`. */
type Group = Record<string, Entry[]>;
/**
 * A list of tasks by name: Pinned, then the rest, each in order, tasks and groups among each other.
 */
const listOf = (
  pinned: (Entry | Group)[],
  rest: (Entry | Group)[],
  openThreadId: string | null = null,
  draft: { readonly groupId: string | null } | null = null,
  groupsPinnable = true,
): readonly TaskSortRow[] => {
  const rows = (entries: readonly Entry[], groupId: string | null = null) =>
    entries.map(
      (entry) =>
        ({
          threadId: typeof entry === "string" ? entry : entry[0],
          done: typeof entry !== "string",
          groupId,
        }) as TaskRow,
    );
  const collapsed = new Set<string>();
  const part = (entries: (Entry | Group)[], isPinned: boolean) =>
    entries.map((entry): TaskListItem => {
      if (typeof entry === "string" || Array.isArray(entry)) {
        const [row] = rows([entry]);
        return { kind: "task", id: row!.threadId, row: row! };
      }
      const [[name, held]] = Object.entries(entry) as [[string, Entry[]]];
      const id = name.replace("-", "");
      if (name.startsWith("-")) collapsed.add(id);
      const group = { id, name: id, pinned: isPinned, rows: rows(held, id) };
      return { kind: "group", id, group };
    });
  return taskSortRows(
    { pinned: part(pinned, true), items: part(rest, false) },
    { collapsed, draft, groupsPinnable, openThreadId },
  );
};
const keys = (rows: readonly TaskSortRow[]) => rows.map(({ key }) => key);
const pick = (list: readonly TaskSortRow[], key: string) => {
  const found = taskSortPlan.pick(list, key);
  if (!found) throw new Error(`${key} does not lift`);
  return found;
};
/** A slot's place: `pinned`, `rest` or its group, and the row above it; a heading as `>group`. */
const place = ({ onto, to }: TaskSlot) => {
  const { after, groupId, pinned }: TaskPlacement = to.placement;
  return onto === null
    ? `${pinned ? "pinned" : (groupId ?? "rest")}:${after ?? "top"}`
    : `>${onto}`;
};
const places = (list: readonly TaskSortRow[], key: string) =>
  taskSlots(pick(list, key), null).map(place);
const words = (list: readonly TaskSortRow[], key: string) =>
  taskSlots(pick(list, key), null).map((slot) => slot.words);

describe("the task list as drag-and-drop sees it", () => {
  it("draws Pinned under its heading and the rest under Tasks', or Tasks alone with nothing pinned", () => {
    expect(keys(listOf([], ["a", "b"]))).toEqual([tasksHeadKey, "a", "b"]);
    expect(keys(listOf(["p"], ["a"]))).toEqual([pinnedHeadingKey, "p", tasksHeadKey, "a"]);
    // With nothing left unpinned, Tasks still stands: the rest starts below it.
    expect(keys(listOf(["p", "q"], []))).toEqual([pinnedHeadingKey, "p", "q", tasksHeadKey]);
  });

  it("lifts only an open task", () => {
    const list = listOf(["p"], ["a", ["x", "done"]]);
    expect(taskSortPlan.pick(list, "a")).not.toBeNull();
    expect(taskSortPlan.pick(list, "p")).not.toBeNull();
    expect(taskSortPlan.pick(list, "x")).toBeNull();
    expect(taskSortPlan.pick(list, pinnedHeadingKey)).toBeNull();
    expect(taskSortPlan.pick(list, tasksHeadKey)).toBeNull();
    expect(taskSortPlan.pick(list, "missing")).toBeNull();
  });

  it("lands anywhere in Pinned or the rest, never above the first heading", () => {
    const list = listOf(["p", "q"], ["a", "b"]);
    expect(places(list, "a")).toEqual(["pinned:top", "pinned:p", "pinned:q", "rest:top", "rest:b"]);
    expect(places(list, "p")).toEqual(["pinned:top", "pinned:q", "rest:top", "rest:a", "rest:b"]);
    // Alone in Pinned, it keeps its place between the two headings.
    expect(places(listOf(["p"], ["a"]), "p")).toEqual(["pinned:top", "rest:top", "rest:a"]);
    // With nothing pinned there is no Pinned to drop into: the menu pins.
    expect(places(listOf([], ["a", "b", "c"]), "b")).toEqual(["rest:top", "rest:a", "rest:c"]);
  });

  it("goes below the open task above it, passing over a Done one still listed", () => {
    const list = listOf([], ["a", ["x", "done"], "b", "c"]);
    expect(places(list, "c")).toEqual(["rest:top", "rest:a", "rest:a", "rest:b"]);
    const lifted = pick(list, "c");
    const slots = taskSlots(lifted, null);
    // Between a and the Done task, or after it: both are below a.
    expect(taskSlotMove(lifted, slots, 1)).toEqual({
      kind: "task",
      threadId: "c",
      placement: { pinned: false, groupId: null, after: "a" },
    });
    // Just above its own place, past the Done task alone, it keeps its place.
    const b = pick(list, "b");
    const bSlots = taskSlots(b, null);
    expect(taskHomeSlot(b, bSlots)).toBe(2);
    expect(taskSlotMove(b, bSlots, 1)).toBeNull();
    expect(taskSlotMove(b, bSlots, 2)).toBeNull();
    expect(taskSlotMove(b, bSlots, 0)).toEqual({
      kind: "task",
      threadId: "b",
      placement: { pinned: false, groupId: null, after: null },
    });
  });

  it("pins a task dropped in Pinned and unpins one dropped below Tasks' heading", () => {
    const list = listOf(["p", "q"], ["a", "b"]);
    const a = pick(list, "a");
    // Nothing is said of its group: unpinned later, it goes back there.
    expect(taskSlotMove(a, taskSlots(a, null), 2)).toEqual({
      kind: "task",
      threadId: "a",
      placement: { pinned: true, after: "q" },
    });
    const p = pick(list, "p");
    const pSlots = taskSlots(p, null);
    expect(taskSlotMove(p, pSlots, 2)).toEqual({
      kind: "task",
      threadId: "p",
      placement: { pinned: false, groupId: null, after: null },
    });
    expect(taskSlotMove(p, pSlots, taskHomeSlot(p, pSlots))).toBeNull();
  });

  it("says where each place is in its section, counting the task that moves", () => {
    expect(words(listOf(["p", "q"], ["a", "b", "c"]), "b")).toEqual([
      "In Pinned, 1 of 3",
      "In Pinned, 2 of 3",
      "In Pinned, 3 of 3",
      "In Tasks, 1 of 3",
      "In Tasks, 2 of 3",
      "In Tasks, 3 of 3",
    ]);
  });

  it("stands each place where the lifted row's centre sits once the rows close up", () => {
    // Headings 20 tall and rows 30 tall, with a 2px gap.
    const list = listOf(["p"], ["a", "b"]);
    const tops = [0, 22, 54, 76, 108];
    const heights = [20, 30, 20, 30, 30];
    const slots = taskSlots(pick(list, "b"), {
      boxes: tops.map((top, index) => ({ top, height: heights[index]! })),
      rowGap: 2,
    });
    expect(slots.map(({ gap, y }) => [gap, y])).toEqual([
      [1, 22 + 15],
      [2, 54 + 15],
      [3, 76 + 15],
      [4, 76 + 30 + 2 + 15],
    ]);
  });
});

describe("with a task being written", () => {
  const rest = ["a", { sales: ["s", "t"] }, { hiring: [] }, { "-ops": ["o"] }];
  const writing = (groupId: string | null, pinned: string[] = []) =>
    listOf(pinned, rest, null, { groupId });

  it("stands where the task will land: atop its group, or atop the rest below Pinned", () => {
    expect(keys(writing(null, ["p"])).slice(0, 5)).toEqual([
      pinnedHeadingKey,
      "p",
      tasksHeadKey,
      draftRowKey,
      "a",
    ]);
    expect(keys(writing("sales"))).toEqual([
      tasksHeadKey,
      "a",
      "sales",
      draftRowKey,
      "s",
      "t",
      "hiring",
      "hiring:empty",
      "ops",
    ]);
    // In a group with no task it is the group's one row, not one beside "No open tasks".
    expect(keys(writing("hiring")).slice(5)).toEqual(["hiring", draftRowKey, "ops"]);
  });

  it("is told by a collapsed group's heading, as the open task in one is", () => {
    const rows = writing("ops");
    expect(keys(rows)).not.toContain(draftRowKey);
    expect(rows.at(-1)).toMatchObject({ key: "ops", current: true, count: 1 });
  });

  it("is not a task: it never lifts, and counts nowhere", () => {
    expect(taskSortPlan.pick(writing("sales"), draftRowKey)).toBeNull();
    expect(words(writing("sales"), "a")).toEqual(words(listOf([], rest), "a"));
    expect(words(writing(null, ["p"]), "a")).toEqual(words(listOf(["p"], rest), "a"));
  });

  it("leaves every task and group the places it had, all of them below it", () => {
    for (const groupId of [null, "sales", "hiring", "ops"]) {
      const list = writing(groupId, ["p"]);
      for (const key of ["p", "a", "s", "t", "sales", "hiring", "ops"]) {
        const lifted = pick(list, key);
        const slots = taskSlots(lifted, null);
        expect(slots.map(place), `${key} over a draft in ${groupId}`).toEqual(
          places(listOf(["p"], rest), key),
        );
        const home = taskHomeSlot(lifted, slots);
        expect(home, `${key} over a draft in ${groupId}`).toBeGreaterThanOrEqual(0);
        expect(taskSlotMove(lifted, slots, home)).toBeNull();
        const gaps = slots.flatMap(({ gap }) => (gap === null ? [] : [gap]));
        const draft = keys(lifted.rows.filter((_, at) => at !== lifted.from)).indexOf(draftRowKey);
        if (draft >= 0) expect(gaps).not.toContain(draft);
      }
    }
  });

  it("folds with its group while the group moves", () => {
    expect(keys(pick(writing("sales"), "sales").rows)).toEqual([
      tasksHeadKey,
      "a",
      "sales",
      "hiring",
      "hiring:empty",
      "ops",
    ]);
  });
});

describe("with groups", () => {
  it("draws each group's heading over its tasks, where the person put it among the rest", () => {
    expect(keys(listOf(["p"], ["a", { sales: ["s"] }, "b", { hiring: [] }]))).toEqual([
      pinnedHeadingKey,
      "p",
      tasksHeadKey,
      "a",
      "sales",
      "s",
      "b",
      "hiring",
      "hiring:empty",
    ]);
  });

  it("marks the collapsed heading containing the open task without exposing any members", () => {
    const rest = [{ "-sales": ["s", "t"] }, "a", { "-hiring": [] }];
    expect(keys(listOf([], rest))).toEqual([tasksHeadKey, "sales", "a", "hiring"]);
    const selected = listOf([], rest, "t");
    expect(keys(selected)).toEqual([tasksHeadKey, "sales", "a", "hiring"]);
    expect(selected[1]).toMatchObject({ current: true, count: 2 });
    expect(selected[3]).toMatchObject({ current: false });
  });

  it("steps back as its tasks do: with every one settled and seen, and none of them open", () => {
    const quiet = (
      settled: readonly boolean[],
      open: string | null = null,
      draft: { readonly groupId: string } | null = null,
    ) => {
      const rows = settled.map(
        (settledAndSeen, at) =>
          ({ threadId: `t${at}`, done: false, quiet: settledAndSeen }) as TaskRow,
      );
      const group = { id: "sales", name: "sales", pinned: false, rows };
      const [, heading] = taskSortRows(
        { pinned: [], items: [{ kind: "group", id: "sales", group }] },
        { collapsed: new Set(), draft, openThreadId: open },
      );
      return heading?.kind === "group" && heading.quiet;
    };
    expect(quiet([true, true])).toBe(true);
    expect(quiet([])).toBe(true);
    expect(quiet([true, false])).toBe(false);
    expect(quiet([true, true], "t1")).toBe(false);
    expect(quiet([true, true], null, { groupId: "sales" })).toBe(false);
  });

  it("lands a task in any group, or at a group's foot either last in it or just after it", () => {
    const list = listOf([], ["a", { sales: ["s"] }, "b", { hiring: [] }, { "-done": ["d", "e"] }]);
    expect(places(list, "a")).toEqual([
      "rest:top",
      "sales:top",
      "sales:s",
      "rest:sales",
      "rest:b",
      "hiring:top",
      "rest:hiring",
      ">done",
      "rest:done",
    ]);
    const a = pick(list, "a");
    const slots = taskSlots(a, null);
    // Dropped on a collapsed heading, it goes atop that group.
    expect(taskSlotMove(a, slots, 7)).toEqual({
      kind: "task",
      threadId: "a",
      placement: { pinned: false, groupId: "done", after: null },
    });
    // Just after a group, it stands in the rest directly below it.
    expect(taskSlotMove(a, slots, 3)).toEqual({
      kind: "task",
      threadId: "a",
      placement: { pinned: false, groupId: null, after: "sales" },
    });
    // And out of a group, into none.
    const s = pick(list, "s");
    expect(places(list, "s")).toEqual([
      "rest:top",
      "rest:a",
      "sales:top",
      "rest:sales",
      "rest:b",
      "hiring:top",
      "rest:hiring",
      ">done",
      "rest:done",
    ]);
    expect(taskSlotMove(s, taskSlots(s, null), 1)).toEqual({
      kind: "task",
      threadId: "s",
      placement: { pinned: false, groupId: null, after: "a" },
    });
  });

  it("keeps a task in its own place at a group's foot, inside the group or just after it", () => {
    const list = listOf([], [{ sales: ["s"] }, "a"]);
    const a = pick(list, "a");
    const slots = taskSlots(a, null);
    expect(slots.map(place)).toEqual(["rest:top", "sales:top", "sales:s", "rest:sales"]);
    expect(taskHomeSlot(a, slots)).toBe(3);
    expect(taskSlotMove(a, slots, 3)).toBeNull();
    expect(taskSlotMove(a, slots, 2)).toEqual({
      kind: "task",
      threadId: "a",
      placement: { pinned: false, groupId: "sales", after: "s" },
    });
  });

  it("keeps the last task of a group in its place as it lifts, including the selected one", () => {
    for (const [list, key] of [
      [listOf([], ["a", { sales: ["s"] }, { hiring: ["h"] }]), "s"],
      [listOf([], [{ sales: ["t"] }, { hiring: ["h"] }], "t"), "t"],
    ] as const) {
      const lifted = pick(list, key);
      const slots = taskSlots(lifted, null);
      const home = taskHomeSlot(lifted, slots);
      expect(home).toBeGreaterThanOrEqual(0);
      expect(place(slots[home]!)).toBe("sales:top");
      expect(taskSlotMove(lifted, slots, home)).toBeNull();
      // Just after the group it leaves, it stands directly below it.
      expect(place(slots[home + 1]!)).toBe("rest:sales");
    }
  });

  it("says which group and where in it, counting what a collapsed one hides", () => {
    const list = listOf([], ["a", { sales: ["s", "t"] }, { "-hiring": ["h", "i", "j"] }], "i");
    expect(words(list, "a")).toEqual([
      "In Tasks, 1 of 3",
      "In sales, 1 of 3",
      "In sales, 2 of 3",
      "In sales, 3 of 3",
      "In Tasks, 2 of 3",
      "In hiring, 1 of 4",
      "In Tasks, 3 of 3",
    ]);
    expect(words(list, "s")).toEqual([
      "In Tasks, 1 of 4",
      "In Tasks, 2 of 4",
      "In sales, 1 of 2",
      "In sales, 2 of 2",
      "In Tasks, 3 of 4",
      "In hiring, 1 of 4",
      "In Tasks, 4 of 4",
    ]);
  });

  it("lifts a whole group, its tasks folded under its heading, to any place in Pinned or the rest", () => {
    const list = listOf(
      ["p"],
      ["a", { sales: ["s", "t"] }, { hiring: [] }, "b", { "-ops": ["o"] }],
    );
    const lifted = pick(list, "hiring");
    expect(keys(lifted.rows)).toEqual([
      pinnedHeadingKey,
      "p",
      tasksHeadKey,
      "a",
      "sales",
      "s",
      "t",
      "hiring",
      "b",
      "ops",
    ]);
    const slots = taskSlots(lifted, null);
    // Never above the first heading, nor between a group's heading and its tasks.
    expect(slots.map(place)).toEqual([
      "pinned:top",
      "pinned:p",
      "rest:top",
      "rest:a",
      "rest:sales",
      "rest:b",
      "rest:ops",
    ]);
    expect(slots.map((slot) => slot.words)).toEqual([
      "In Pinned, 1 of 2",
      "In Pinned, 2 of 2",
      "In Tasks, 1 of 5",
      "In Tasks, 2 of 5",
      "In Tasks, 3 of 5",
      "In Tasks, 4 of 5",
      "In Tasks, 5 of 5",
    ]);
    expect(taskHomeSlot(lifted, slots)).toBe(4);
    expect(taskSlotMove(lifted, slots, 4)).toBeNull();
    expect(taskSlotMove(lifted, slots, 1)).toEqual({
      kind: "group",
      groupId: "hiring",
      placement: { pinned: true, after: "p" },
    });
    expect(taskSlotMove(lifted, slots, 2)).toEqual({
      kind: "group",
      groupId: "hiring",
      placement: { pinned: false, after: null },
    });
    expect(taskSlotMove(lifted, slots, 5)).toEqual({
      kind: "group",
      groupId: "hiring",
      placement: { pinned: false, after: "b" },
    });
    expect(keys(pick(list, "sales").rows)).not.toContain("s");
    // Alone, it has nowhere else to go.
    expect(places(listOf([], [{ sales: ["s"] }]), "sales")).toEqual(["rest:top"]);
    // A Done task is passed over: below it is below the open row above it.
    expect(places(listOf([], ["a", ["x", "done"], { sales: [] }]), "sales")).toEqual([
      "rest:top",
      "rest:a",
      "rest:a",
    ]);
    // A Home that pins no group is never asked to.
    const unpinnable = listOf(["p"], ["a", { sales: ["s"] }], null, null, false);
    expect(places(unpinnable, "sales")).toEqual(["rest:top", "rest:a"]);
    expect(places(unpinnable, "a")).toContain("pinned:p");
  });

  it("draws and moves a pinned group as it does one in the rest", () => {
    const list = listOf(
      ["p", { sales: ["s", "t"] }, "q", { "-ops": ["o"] }],
      ["a", { hiring: [] }],
    );
    expect(keys(list)).toEqual([
      pinnedHeadingKey,
      "p",
      "sales",
      "s",
      "t",
      "q",
      "ops",
      tasksHeadKey,
      "a",
      "hiring",
      "hiring:empty",
    ]);
    // A task goes between what is pinned, or into a group there, which pins it not.
    expect(places(list, "a")).toEqual([
      "pinned:top",
      "pinned:p",
      "sales:top",
      "sales:s",
      "sales:t",
      "pinned:sales",
      "pinned:q",
      ">ops",
      "pinned:ops",
      "rest:top",
      "hiring:top",
      "rest:hiring",
    ]);
    expect(words(list, "a")).toEqual([
      "In Pinned, 1 of 5",
      "In Pinned, 2 of 5",
      "In sales, 1 of 3",
      "In sales, 2 of 3",
      "In sales, 3 of 3",
      "In Pinned, 3 of 5",
      "In Pinned, 4 of 5",
      "In ops, 1 of 2",
      "In Pinned, 5 of 5",
      "In Tasks, 1 of 2",
      "In hiring, 1 of 1",
      "In Tasks, 2 of 2",
    ]);
    const a = pick(list, "a");
    const drop = (at: number) => taskSlotMove(a, taskSlots(a, null), at);
    expect(drop(5)).toMatchObject({ placement: { pinned: true, after: "sales" } });
    expect(drop(4)).toMatchObject({ placement: { pinned: false, groupId: "sales", after: "t" } });

    // Out of a pinned group it can stay in Pinned, pinned itself, or leave for the rest.
    expect(places(list, "t").slice(2, 5)).toEqual(["sales:top", "sales:s", "pinned:sales"]);
    // The group itself moves within Pinned and out of it, and stays put in its own place.
    const sales = pick(list, "sales");
    const slots = taskSlots(sales, null);
    expect(slots.map(place)).toEqual([
      "pinned:top",
      "pinned:p",
      "pinned:q",
      "pinned:ops",
      "rest:top",
      "rest:a",
      "rest:hiring",
    ]);
    expect(slots[0]!.words).toBe("In Pinned, 1 of 4");
    expect(slots[4]!.words).toBe("In Tasks, 1 of 3");
    expect(taskHomeSlot(sales, slots)).toBe(1);
    expect(taskSlotMove(sales, slots, 1)).toBeNull();
    expect(taskSlotMove(sales, slots, 2)).toEqual({
      kind: "group",
      groupId: "sales",
      placement: { pinned: true, after: "q" },
    });
    // The last of Pinned and the first of the rest are two places, either side of Tasks' heading.
    const ops = pick(list, "ops");
    const opsSlots = taskSlots(ops, null);
    const home = taskHomeSlot(ops, opsSlots);
    expect(place(opsSlots[home]!)).toBe("pinned:q");
    expect(taskSlotMove(ops, opsSlots, home + 1)).toEqual({
      kind: "group",
      groupId: "ops",
      placement: { pinned: false, after: null },
    });
  });

  it("stands a collapsed heading's place on the heading, clear of the gaps beside it", () => {
    // Every row 30 tall with a 2px gap: Tasks' heading, a, b, [ops], [sales], s.
    const list = listOf([], ["a", "b", { "-ops": ["o"] }, { sales: ["s"] }]);
    const geometry = {
      boxes: [0, 32, 64, 96, 128, 160].map((top) => ({ top, height: 30 })),
      rowGap: 2,
    };
    const drawn = (key: string) =>
      taskSlots(pick(list, key), geometry).map((slot) => [place(slot), slot.y]);
    // From above, the gap before the heading stands a whole row over it already, and the gap
    // past it half a row further on; at the foot of sales, a quarter row either way.
    expect(drawn("a")).toEqual([
      ["rest:top", 47],
      ["rest:b", 79],
      [">ops", 111],
      ["rest:ops", 127],
      ["sales:top", 143],
      ["sales:s", 167],
      ["rest:sales", 183],
    ]);
    // From below, it is the gap before the heading that stands out of its way.
    expect(drawn("s")).toEqual([
      ["rest:top", 47],
      ["rest:a", 79],
      ["rest:b", 95],
      [">ops", 111],
      ["rest:ops", 143],
      ["sales:top", 167],
      ["rest:sales", 183],
    ]);
  });

  it("keeps the last in-group target against the last member when the next row has extra clearance", () => {
    const list = listOf([], [{ sales: ["a"] }, "b", "c"]);
    const positions = (margin: number) =>
      taskSlots(pick(list, "c"), {
        boxes: [0, 35, 70, 121 + margin, 172 + margin].map((top, i) => ({
          top,
          height: i < 2 ? 34 : 50,
        })),
        rowGap: 1,
      }).map((slot) => [place(slot), slot.y]);
    expect(positions(12).slice(1, 3)).toEqual(positions(0).slice(1, 3));
    expect(positions(12)[3]).toEqual(["rest:sales", 170.75]);
  });

  it("dresses a lifted task in the indent of where it would land", () => {
    const list = listOf([], ["a", { sales: ["s"] }, { "-ops": [] }]);
    const lifted = (key: string) => {
      const found = pick(list, key);
      const element = { dataset: {} as DOMStringMap } as HTMLElement;
      const at = (slot: TaskSlot | null) => {
        taskSortPlan.dress!(element, found, slot);
        return element.dataset.sortPlace;
      };
      return { at, slots: taskSlots(found, null) };
    };
    const a = lifted("a");
    expect(a.slots.map((slot) => a.at(slot))).toEqual([
      "root", // rest:top
      "group", // sales:top
      "group", // sales:s
      "root", // rest:sales
      "root", // >ops: it stands on the heading
      "root", // rest:ops
    ]);
    // Held away, it would land back in its own place.
    expect(a.at(null)).toBe("root");
    expect(lifted("s").at(null)).toBe("group");
  });
});
