import { compareTaskPlace, taskOrderKeyAt } from "@opensteer/core";
import type { TaskEntry, ThreadSummary } from "./client.js";

type Placed = Pick<ThreadSummary, "id" | "askedAt" | "pinned" | "orderKey">;

/**
 * List order (`compareTaskPlace`): Pinned first, then as the person put them; the Home pages in
 * it. A task from an older Home stands where `taskPlaceOf` reads it.
 */
export function compareTaskOrder(left: Placed, right: Placed): number {
  return compareTaskPlace(
    { id: left.id, pinned: left.pinned ?? false, orderKey: taskOrderKeyOf(left) },
    { id: right.id, pinned: right.pinned ?? false, orderKey: taskOrderKeyOf(right) },
  );
}

/** Where a task stands in its section; newest asked first from a Home that arranges no lists. */
export function taskOrderKeyOf(task: Pick<Placed, "askedAt" | "orderKey">): string {
  return task.orderKey ?? taskOrderKeyAt(Date.parse(task.askedAt));
}

/** History and active pages can overlap; the freshest entry owns each task's row. */
export function mergeTaskEntries(...pages: readonly (readonly TaskEntry[])[]): TaskEntry[] {
  const byId = new Map<string, TaskEntry>();
  for (const page of pages) {
    for (const entry of page) {
      const current = byId.get(entry.thread.id);
      if (!current || current.thread.updatedAt <= entry.thread.updatedAt)
        byId.set(entry.thread.id, entry);
    }
  }
  return [...byId.values()].sort((left, right) => compareTaskOrder(left.thread, right.thread));
}
