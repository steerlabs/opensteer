import { describe, expect, it, vi } from "vitest";
import type { TaskGroupView } from "@opensteer/core";
import {
  movedTaskGroup,
  taskGroupEmpty,
  taskGroupState,
  taskGroupStep,
  taskGroupWords,
  TaskGroupChanges,
  type TaskGroupChange,
} from "./task-groups.js";

const group = (id: string, name = id) => ({ id, name }) as TaskGroupView;
const groups = ["a", "b", "c"].map((id) => group(id));
const ids = (list: readonly { readonly id: string }[] | null) => list?.map(({ id }) => id);

describe("a group's place", () => {
  it("goes directly below another, first with none above it, and nowhere below itself", () => {
    expect(ids(movedTaskGroup(groups, "a", "b"))).toEqual(["b", "a", "c"]);
    expect(ids(movedTaskGroup(groups, "c", null))).toEqual(["c", "a", "b"]);
    expect(ids(movedTaskGroup(groups, "b", "gone"))).toEqual(["b", "a", "c"]);
    expect(movedTaskGroup(groups, "b", "b")).toBe(groups);
    expect(movedTaskGroup(groups, "gone", "a")).toBe(groups);
  });

  it("steps up and down, and not past either end", () => {
    for (const { id } of groups)
      for (const step of [-1, 1] as const) {
        const after = taskGroupStep(groups, id, step);
        const at = groups.findIndex((entry) => entry.id === id);
        if (at + step < 0 || at + step >= groups.length) expect(after).toBeUndefined();
        else
          expect(
            movedTaskGroup(groups, id, after!).findIndex((entry) => entry.id === id),
            `${id} ${step}`,
          ).toBe(at + step);
      }
    expect(taskGroupStep(groups, "gone", 1)).toBeUndefined();
  });
});

describe("what a collapsed group says", () => {
  it("counts who waits on the person, and says whether anything works or is new", () => {
    expect(taskGroupState([])).toEqual({ asking: 0, working: false, unread: false });
    expect(
      taskGroupState([
        { tone: "needs-you", unread: true },
        { tone: "needs-you", unread: false },
        { tone: "working", unread: false },
        { tone: "finished", unread: false },
      ]),
    ).toEqual({ asking: 2, working: true, unread: true });
  });
});

describe("what a heading says", () => {
  const quiet = { asking: 0, working: false, unread: false };
  it("counts its tasks, and says what a screen reader should hear of them", () => {
    expect(taskGroupWords("Sales", 1, false, quiet)).toEqual({
      count: "1",
      label: "Sales, 1 task",
    });
    expect(
      taskGroupWords("Sales", 12, false, { asking: 2, working: true, unread: true }).label,
    ).toBe("Sales, 12 tasks, 2 need you, working, unread");
  });

  it("claims no total, and no emptiness, while the list holds more than was read", () => {
    expect(taskGroupWords("Sales", 1, true, quiet)).toEqual({
      count: "1+",
      label: "Sales, 1+ tasks",
    });
    expect(taskGroupWords("Sales", 0, true, quiet)).toEqual({ count: null, label: "Sales" });
    expect(taskGroupEmpty(true)).toBe("No tasks loaded yet");
    expect(taskGroupEmpty(false)).toBe("No open tasks");
  });
});

describe("changes the Home has not answered", () => {
  const rename =
    (id: string, name: string): TaskGroupChange =>
    (list) =>
      list.map((entry) => (entry.id === id ? { ...entry, name } : entry));
  const remove =
    (id: string): TaskGroupChange =>
    (list) =>
      list.filter((entry) => entry.id !== id);
  /** A Home that answers when told to, with its groups as of a sequence. */
  const deferred = () => {
    const pending: {
      readonly answer: (asOfSequence: string, groups: readonly TaskGroupView[]) => void;
      readonly refuse: (error: Error) => void;
    }[] = [];
    const send = () =>
      new Promise<{
        readonly asOfSequence: string;
        readonly taskGroups: readonly TaskGroupView[];
      }>((resolve, reject) =>
        pending.push({
          answer: (asOfSequence, taskGroups) => resolve({ asOfSequence, taskGroups }),
          refuse: reject,
        }),
      );
    return { pending, send };
  };
  /** Waits until the Home has been sent its nth change. */
  const sent = (home: ReturnType<typeof deferred>, count: number) =>
    vi.waitFor(() => expect(home.pending).toHaveLength(count));
  const names = (list: readonly TaskGroupView[] | null) => list?.map(({ name }) => name);

  it("show at once and reach the Home one at a time, in the order they were made", async () => {
    const changes = new TaskGroupChanges();
    const home = deferred();
    changes.read(groups, "1");
    const first = changes.make(rename("a", "Sales"), home.send);
    const second = changes.make(remove("b"), home.send);
    expect(names(changes.view())).toEqual(["Sales", "c"]);
    await sent(home, 1);
    // The Home's list read again while both are pending still has them on top.
    expect(names(changes.read([...groups, group("d")], "2"))).toEqual(["Sales", "c", "d"]);
    home.pending[0]!.answer("3", [group("a", "Sales"), group("b"), group("c"), group("d")]);
    await first;
    await sent(home, 2);
    home.pending[1]!.answer("4", [group("a", "Sales"), group("c"), group("d")]);
    await second;
    expect(names(changes.view())).toEqual(["Sales", "c", "d"]);
  });

  it("drop a refused change and still send the one after it", async () => {
    const changes = new TaskGroupChanges();
    const home = deferred();
    changes.read(groups, "1");
    const refused = changes.make(remove("a"), home.send);
    const after = changes.make(rename("c", "Hiring"), home.send);
    await sent(home, 1);
    home.pending[0]!.refuse(new Error("refused"));
    await expect(refused).rejects.toThrow("refused");
    expect(names(changes.view())).toEqual(["a", "b", "Hiring"]);
    await sent(home, 2);
    home.pending[1]!.answer("2", [group("a"), group("b"), group("c", "Hiring")]);
    await after;
    expect(names(changes.view())).toEqual(["a", "b", "Hiring"]);
  });

  it("keep the Home's later groups, whichever of a read and an answer arrives last", async () => {
    const changes = new TaskGroupChanges();
    const home = deferred();
    changes.read(groups, "1");
    const renamed = changes.make(rename("a", "Deals"), home.send);
    await sent(home, 1);
    // Another device deleted it since, and that reached this one before the answer did.
    changes.read([group("b"), group("c")], "3");
    home.pending[0]!.answer("2", [group("a", "Deals"), group("b"), group("c")]);
    await renamed;
    expect(names(changes.view())).toEqual(["b", "c"]);
    // A read that left before the change it answers is older too.
    const removed = changes.make(remove("b"), home.send);
    await sent(home, 2);
    home.pending[1]!.answer("10", [group("c")]);
    await removed;
    expect(names(changes.read([group("b"), group("c")], "9"))).toEqual(["c"]);
  });

  it("never show one viewer's groups to the next, even from a late answer", async () => {
    const changes = new TaskGroupChanges();
    const home = deferred();
    changes.read(groups, "5");
    const late = changes.make(remove("a"), home.send);
    await sent(home, 1);
    changes.clear();
    expect(changes.view()).toBeNull();
    home.pending[0]!.answer("6", [group("b"), group("c")]);
    await late;
    expect(changes.view()).toBeNull();
    // Another Home counts from its own start.
    expect(names(changes.read([group("d")], "1"))).toEqual(["d"]);
  });
});
