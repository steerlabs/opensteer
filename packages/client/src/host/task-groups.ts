import {
  TaskGroupIdSchema,
  ThreadIdSchema,
  type TaskGroupId,
  type TaskGroupView,
  type ThreadId,
} from "@opensteer/core";
import type { TaskGroupRows, TaskRow } from "./task-list.js";

/** One of the person's groups, where it stands in their list (`TaskOrderKey`). */
export interface TaskGroup extends TaskGroupView {
  readonly orderKey: string;
}

/** A row of the list as a command names it: a task's ID or a group's. */
export function listRowId(id: string): ThreadId | TaskGroupId {
  return TaskGroupIdSchema.safeParse(id).data ?? ThreadIdSchema.parse(id);
}

export type TaskGroupChange = (groups: readonly TaskGroup[]) => readonly TaskGroup[];

/**
 * A person's groups as the Home last gave them, under the changes it has not answered yet. Each
 * change shows at once, so what is on screen is always the Home's groups with what the person just
 * did, and a refused change is simply no longer shown. The Home gives them in a read and in its
 * answer to a change, which may arrive in either order: the ones it had at the later sequence are
 * held.
 */
export class TaskGroupChanges {
  #home: { readonly groups: readonly TaskGroup[]; readonly asOf: bigint } | null = null;
  readonly #pending = new Set<TaskGroupChange>();

  /**
   * The groups as the Home had them at `asOf`; null from a Home that has none to give, or keeps
   * them last in the list: nothing there says where one stands, so none is shown.
   */
  read(groups: readonly TaskGroupView[] | null, asOf: string): readonly TaskGroup[] | null {
    const at = BigInt(asOf);
    const placed = groups?.flatMap(({ orderKey, ...group }) =>
      orderKey === undefined ? [] : [{ ...group, orderKey }],
    );
    if (placed === undefined || placed.length < groups!.length) this.#home = null;
    else if (this.#home === null || at >= this.#home.asOf)
      this.#home = { groups: placed, asOf: at };
    return this.view();
  }

  view(): readonly TaskGroup[] | null {
    return (
      this.#home && [...this.#pending].reduce((groups, change) => change(groups), this.#home.groups)
    );
  }

  async make<
    Result extends { readonly asOfSequence: string; readonly taskGroups: readonly TaskGroupView[] },
  >(change: TaskGroupChange, send: () => Promise<Result>): Promise<Result> {
    // Two of one kind can be the same function; each is its own entry.
    const entry: TaskGroupChange = (groups) => change(groups);
    this.#pending.add(entry);
    try {
      const result = await send();
      // Not once cleared: it answers another viewer.
      if (this.#pending.has(entry)) this.read(result.taskGroups, result.asOfSequence);
      return result;
    } finally {
      this.#pending.delete(entry);
    }
  }

  /** Another viewer: nothing held or pending is theirs. */
  clear(): void {
    this.#home = null;
    this.#pending.clear();
  }
}

/** What deleting a group does to its tasks, as the confirmation says it on every surface. */
export function taskGroupDeletion({ pinned }: Pick<TaskGroupRows, "pinned">): string {
  return pinned
    ? "Its tasks stay in your list, below Pinned and in no group."
    : "Its tasks stay where they are in your list, in no group.";
}

/**
 * What putting a task in a group is called wherever it is offered. A task in none is added to one;
 * a task in one is moved to another, or removed from it, so being in no group is never a choice
 * of its own: it is where a task is before the first, and after the last.
 */
export function taskGroupOffer(groupId: string | null): {
  readonly label: "Add to group" | "Move to group";
  /** The way out of the group it is in; null for a task in none. */
  readonly remove: "Remove from group" | null;
} {
  return groupId === null
    ? { label: "Add to group", remove: null }
    : { label: "Move to group", remove: "Remove from group" };
}

/** What a collapsed group says of the tasks it hides: the most pressing thing first. */
export interface TaskGroupState {
  /** How many of its tasks wait on the person. */
  readonly asking: number;
  readonly working: boolean;
  readonly unread: boolean;
}

/**
 * What a group's heading says, the same on every surface: its count, and all of it for a screen
 * reader. A list with more tasks than were read cannot count them all, or say there are none.
 */
export function taskGroupWords(
  name: string,
  held: number,
  hasMore: boolean,
  { asking, unread, working }: TaskGroupState,
): { readonly count: string | null; readonly label: string } {
  const count = hasMore ? (held > 0 ? `${held}+` : null) : String(held);
  return {
    count,
    label: [
      name,
      count && `${count} ${count === "1" ? "task" : "tasks"}`,
      asking > 0 && `${asking} ${asking === 1 ? "needs" : "need"} you`,
      working && "working",
      unread && "unread",
    ]
      .filter(Boolean)
      .join(", "),
  };
}

/** What an open group says in place of its tasks while it has none to show. */
export function taskGroupEmpty(hasMore: boolean): string {
  return hasMore ? "No tasks loaded yet" : "No open tasks";
}

export function taskGroupState(rows: readonly Pick<TaskRow, "tone" | "unread">[]): TaskGroupState {
  return {
    asking: rows.filter(({ tone }) => tone === "needs-you").length,
    working: rows.some(({ tone }) => tone === "working"),
    unread: rows.some(({ unread }) => unread),
  };
}
