import type { TaskGroupView } from "@opensteer/core";
import type { TaskRow } from "./task-list.js";

export type TaskGroupChange = (groups: readonly TaskGroupView[]) => readonly TaskGroupView[];

/** `groups` with one put directly below `after`, or first when `after` is null or gone. */
export function movedTaskGroup<Group extends { readonly id: string }>(
  groups: readonly Group[],
  groupId: string,
  after: string | null,
): readonly Group[] {
  const moved = groups.find(({ id }) => id === groupId);
  if (!moved || after === groupId) return groups;
  const others = groups.filter(({ id }) => id !== groupId);
  const at = others.findIndex(({ id }) => id === after) + 1;
  return [...others.slice(0, at), moved, ...others.slice(at)];
}

/**
 * Where moving a group one step up (-1) or down (1) puts it, as the group it goes below (null for
 * first); undefined at the end of the list.
 */
export function taskGroupStep(
  groups: readonly { readonly id: string }[],
  groupId: string,
  step: -1 | 1,
): string | null | undefined {
  const at = groups.findIndex(({ id }) => id === groupId);
  const to = at + step;
  if (at < 0 || to < 0 || to >= groups.length) return undefined;
  return (step === 1 ? groups[to] : groups[to - 1])?.id ?? null;
}

/**
 * A person's groups as the Home last gave them, under the changes it has not answered yet. Each
 * change shows at once and goes to the Home in turn, so what is on screen is always the Home's
 * groups with what the person just did, and a refused change is simply no longer shown. The Home
 * gives them in a read and in its answer to a change, which may arrive in either order: the ones
 * it had at the later sequence are held.
 */
export class TaskGroupChanges {
  #home: { readonly groups: readonly TaskGroupView[]; readonly asOf: bigint } | null = null;
  readonly #pending = new Set<TaskGroupChange>();
  #last: Promise<unknown> = Promise.resolve();

  /** The groups as the Home had them at `asOf`; null from a Home that has none to give. */
  read(groups: readonly TaskGroupView[] | null, asOf: string): readonly TaskGroupView[] | null {
    const at = BigInt(asOf);
    if (groups === null) this.#home = null;
    else if (this.#home === null || at >= this.#home.asOf) this.#home = { groups, asOf: at };
    return this.view();
  }

  view(): readonly TaskGroupView[] | null {
    return (
      this.#home && [...this.#pending].reduce((groups, change) => change(groups), this.#home.groups)
    );
  }

  make<
    Result extends { readonly asOfSequence: string; readonly taskGroups: readonly TaskGroupView[] },
  >(change: TaskGroupChange, send: () => Promise<Result>): Promise<Result> {
    // Two of one kind can be the same function; each is its own entry.
    const entry: TaskGroupChange = (groups) => change(groups);
    this.#pending.add(entry);
    const sent = this.#last.then(async () => {
      try {
        const result = await send();
        // Not once cleared: it answers another viewer.
        if (this.#pending.has(entry)) this.read(result.taskGroups, result.asOfSequence);
        return result;
      } finally {
        this.#pending.delete(entry);
      }
    });
    this.#last = sent.catch(() => undefined);
    return sent;
  }

  /** Another viewer: nothing held or pending is theirs. */
  clear(): void {
    this.#home = null;
    this.#pending.clear();
  }
}

/** What deleting a group does to its tasks, as the confirmation says it on every surface. */
export const taskGroupDeletion = "Its tasks stay in your list. They just leave the group.";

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
