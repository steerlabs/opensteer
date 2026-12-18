import {
  compareOrderKeys,
  OpensteerError,
  TaskGroupIdSchema,
  taskOrderKeyFirst,
  taskOrderKeyMaxLength,
  taskOrderKeysBetween,
  taskOrderKeysRespaced,
  type TaskGroupId,
  type ThreadId,
  type UserId,
} from "@opensteer/core";
import { sql } from "kysely";
import { commitPersonalMutation, type PersonalMutationTransaction } from "./personal-mutation.js";
import { isSidebarTask, sidebarTaskSql } from "./sidebar-task.js";
import {
  threadContinuationIdentitySelection,
  threadPendingRequestsSelection,
  threadProviderSessionSelection,
  threadVisitSelection,
} from "./thread-row-mappers.js";
import { publishThreadSummary } from "./thread-status.js";

/**
 * The order of a person's open list, read and written here for tasks and groups alike. Everything
 * that changes it is a personal mutation, which the Home makes one at a time, so what a placement
 * reads holds until it commits.
 */

/** One section: rows that stand in one order together. */
export interface TaskListSection {
  readonly ownerId: UserId;
  /** Pinned: the tasks and groups pinned there, in one order. `groupId` says nothing of it. */
  readonly pinned: boolean;
  /**
   * Not Pinned: the group whose tasks these are, wherever it stands, or null for the rest of the
   * list, where the other groups stand among the tasks in none. Absent, every task not pinned
   * itself, whatever its group, with those groups: the one flat list an app from before groups
   * shows.
   */
  readonly groupId?: TaskGroupId | null | undefined;
}

export interface TaskListRow {
  readonly id: ThreadId | TaskGroupId;
  readonly orderKey: string;
}

/** A row to write: its key, and for one being moved, the rest of where it is. A group is in none. */
export type TaskListWrite = TaskListRow & {
  readonly moved?: { readonly pinned: boolean; readonly groupId: TaskGroupId | null };
};

/** One of a person's tasks, as its row shows it; refused unless it is theirs and in their list. */
export async function listedTask(
  tx: PersonalMutationTransaction,
  ownerId: UserId,
  threadId: ThreadId,
) {
  const thread = await tx
    .selectFrom("threads")
    .selectAll()
    .select([
      threadPendingRequestsSelection,
      threadVisitSelection,
      threadProviderSessionSelection,
      threadContinuationIdentitySelection,
    ])
    .where("id", "=", threadId)
    .where("createdBy", "=", ownerId)
    .where("removedAt", "is", null)
    .executeTakeFirst();
  if (!thread || !isSidebarTask(thread) || thread.status === "archived")
    throw new OpensteerError({ code: "not_found", message: "Task not found" });
  return thread;
}

/** Only an open task stands anywhere in the list. */
export function requireOpenTask(thread: { readonly doneAt: Date | null }): void {
  if (thread.doneAt !== null)
    throw new OpensteerError({
      code: "conflict",
      message: "This task is Done. Reopen it to put it in your list.",
    });
}

/** Which of a section's rows to read: all but `without`, or fewer. */
interface RowsRead {
  readonly without: ThreadId | TaskGroupId | null;
  readonly id?: ThreadId | TaskGroupId | undefined;
  readonly below?: TaskListRow | null | undefined;
  readonly limit?: number | undefined;
}

/**
 * A section's tasks in list order: every open one, working ones too, since a list never sorts by
 * state. Spelled with literals, so the partial index `threads_current_open` answers it.
 */
export function sectionTasks(
  tx: PersonalMutationTransaction,
  { ownerId, pinned, groupId }: TaskListSection,
  { without, id, below, limit }: RowsRead,
) {
  return tx
    .selectFrom("threads")
    .select(["id", "orderKey"])
    .where("createdBy", "=", ownerId)
    .where(sidebarTaskSql())
    .where(sql<boolean>`removed_at is null and done_at is null and status <> 'archived'`)
    .where("pinned", "=", pinned)
    .$if(!pinned && groupId === null, (query) => query.where("groupId", "is", null))
    .$if(!pinned && !!groupId, (query) => query.where("groupId", "=", groupId!))
    .$if(without !== null, (query) => query.where("id", "<>", without as ThreadId))
    .$if(id !== undefined, (query) => query.where("id", "=", id as ThreadId))
    .$if(!!below, (query) =>
      query.where(sql<boolean>`(order_key, id) > (${below!.orderKey}, ${below!.id})`),
    )
    .orderBy("orderKey")
    .orderBy("id")
    .$if(limit !== undefined, (query) => query.limit(limit!));
}

/** A section's rows in list order: its tasks, and, unless it is a group, the groups among them. */
async function sectionRows(
  tx: PersonalMutationTransaction,
  section: TaskListSection,
  read: RowsRead,
): Promise<TaskListRow[]> {
  const tasks: TaskListRow[] = await sectionTasks(tx, section, read).execute();
  if (!section.pinned && section.groupId) return tasks;
  // A person's groups are few, and all read.
  const groups = await tx
    .selectFrom("taskGroups")
    .select(["id", "orderKey"])
    .where("ownerId", "=", section.ownerId)
    .where("pinned", "=", section.pinned)
    .execute();
  const { without, id, below, limit } = read;
  return [
    ...tasks,
    ...groups.filter(
      (group) =>
        group.id !== without &&
        (id === undefined || group.id === id) &&
        (!below || compareOrderKeys(below, group) < 0),
    ),
  ]
    .toSorted(compareOrderKeys)
    .slice(0, limit);
}

/** The first row of a section, or the first below `upper`. */
async function rowBelow(
  tx: PersonalMutationTransaction,
  section: TaskListSection,
  without: ThreadId | TaskGroupId,
  upper: TaskListRow | null,
): Promise<TaskListRow | null> {
  return (await sectionRows(tx, section, { without, below: upper, limit: 1 }))[0] ?? null;
}

/**
 * The keys that stand `count` rows together between `upper` and `lower`, neighbours in a section,
 * and the other rows to write for it: none, unless the gap has no keys the Home stores (grown too
 * long by many placements into it, or two rows sharing a key). Then the whole section takes fresh
 * keys in its order. `without` is the row that is leaving its place.
 */
async function keysFor(
  tx: PersonalMutationTransaction,
  section: TaskListSection,
  without: ThreadId | TaskGroupId,
  [upper, lower]: readonly [upper: TaskListRow | null, lower: TaskListRow | null],
  count: number,
): Promise<{ readonly keys: readonly string[]; readonly others: readonly TaskListRow[] }> {
  const now = Date.now();
  if (!(upper && lower && upper.orderKey === lower.orderKey)) {
    const below = lower?.orderKey ?? null;
    const top = upper?.orderKey ?? taskOrderKeyFirst(below, now);
    const keys = upper
      ? taskOrderKeysBetween(top, below, count)
      : [top, ...taskOrderKeysBetween(top, below, count - 1)];
    if (keys.every((key) => key.length <= taskOrderKeyMaxLength)) return { keys, others: [] };
  }
  const rows = await sectionRows(tx, section, { without });
  const at = upper ? rows.filter((row) => compareOrderKeys(row, upper) <= 0).length : 0;
  const fresh = taskOrderKeysRespaced(rows.length + count, now);
  return {
    keys: fresh.slice(at, at + count),
    others: rows.flatMap(({ id, orderKey }, index) => {
      const key = fresh[index < at ? index : index + count]!;
      return key === orderKey ? [] : [{ id, orderKey: key }];
    }),
  };
}

/**
 * Where one row goes: directly below `after` in a section, or first when `after` is null. It keeps
 * its key when it already sorts there; `orderKey` is null for a row new to the list, or new to
 * Pinned or out of it.
 */
export async function placeInList(
  tx: PersonalMutationTransaction,
  section: TaskListSection,
  row: { readonly id: ThreadId | TaskGroupId; readonly orderKey: string | null },
  after: ThreadId | TaskGroupId | null,
): Promise<{ readonly orderKey: string; readonly others: readonly TaskListRow[] }> {
  const upper =
    after === null
      ? null
      : ((await sectionRows(tx, section, { without: row.id, id: after }))[0] ??
        listChanged(after, section));
  const lower = await rowBelow(tx, section, row.id, upper);
  if (row.orderKey !== null) {
    const standing = { id: row.id, orderKey: row.orderKey };
    if (
      (!upper || compareOrderKeys(upper, standing) < 0) &&
      (!lower || compareOrderKeys(standing, lower) < 0)
    )
      return { orderKey: row.orderKey, others: [] };
  }
  const { keys, others } = await keysFor(tx, section, row.id, [upper, lower], 1);
  return { orderKey: keys[0]!, others };
}

/**
 * What a group leaves when it goes: its open tasks, standing in their order where it stood, and
 * any others that had to make room. Its person pinned the group and none of its tasks, so a pinned
 * one leaves them at the top of the rest, where a task taken out of Pinned goes.
 */
export async function ungrouped(
  tx: PersonalMutationTransaction,
  ownerId: UserId,
  group: { readonly id: TaskGroupId; readonly pinned: boolean; readonly orderKey: string },
): Promise<TaskListWrite[]> {
  const tasks = await sectionRows(
    tx,
    { ownerId, pinned: false, groupId: group.id },
    { without: null },
  );
  if (tasks.length === 0) return [];
  const list: TaskListSection = { ownerId, pinned: false, groupId: null };
  const upper = group.pinned ? null : group;
  const lower = await rowBelow(tx, list, group.id, upper);
  const { keys, others } = await keysFor(tx, list, group.id, [upper, lower], tasks.length);
  const moved = { pinned: false, groupId: null };
  return [...tasks.map(({ id }, index) => ({ id, orderKey: keys[index]!, moved })), ...others];
}

function listChanged(after: ThreadId | TaskGroupId, { pinned }: TaskListSection): never {
  throw new OpensteerError({
    code: "conflict",
    message: `Your list changed: that ${isTaskGroup(after) ? "group" : "task"} is no longer ${pinned ? "pinned" : "in your list"}.`,
    retryable: true,
  });
}

function isTaskGroup(id: ThreadId | TaskGroupId): id is TaskGroupId {
  return TaskGroupIdSchema.safeParse(id).success;
}

/** Locks the tasks among `rows` in id order, as every multi-task write locks them. */
export async function lockListedTasks(
  tx: PersonalMutationTransaction,
  rows: readonly { readonly id: ThreadId | TaskGroupId }[],
): Promise<void> {
  const ids = rows.flatMap(({ id }) => (isTaskGroup(id) ? [] : [id]));
  if (ids.length > 0)
    await tx
      .selectFrom("threads")
      .select("id")
      .where("id", "in", ids)
      .orderBy("id")
      .forNoKeyUpdate()
      .execute();
}

/** Writes rows of a person's list and publishes each: a task as its row, groups as the settings. */
export async function writeTaskList(
  database: PersonalMutationTransaction,
  writes: readonly TaskListWrite[],
  options: { readonly deleteGroupId?: TaskGroupId } = {},
): Promise<void> {
  await commitPersonalMutation(database, async (tx, mutation) => {
    const updatedAt = new Date();
    await lockListedTasks(tx, writes);
    const entries: readonly (
      TaskListWrite | { readonly id: TaskGroupId; readonly remove: true }
    )[] =
      options.deleteGroupId === undefined
        ? writes
        : [...writes, { id: options.deleteGroupId, remove: true }];
    // In the order their rows lock (`databaseLockOrder`): tasks, then groups, as their ids sort.
    for (const write of entries.toSorted((left, right) =>
      left.id < right.id ? -1 : left.id > right.id ? 1 : 0,
    ))
      if ("remove" in write) {
        await tx.deleteFrom("taskGroups").where("id", "=", write.id).execute();
        mutation.bumpResource("settings");
      } else if (isTaskGroup(write.id)) {
        const { id, orderKey, moved } = write;
        await tx
          .updateTable("taskGroups")
          .set(moved ? { orderKey, pinned: moved.pinned, updatedAt } : { orderKey, updatedAt })
          .where("id", "=", id)
          .execute();
        mutation.bumpResource("settings");
      } else {
        const { id, orderKey, moved } = write;
        await tx
          .updateTable("threads")
          .set(moved ? { orderKey, ...moved, updatedAt } : { orderKey })
          .where("id", "=", id)
          .execute();
        await publishThreadSummary(tx, id);
      }
  });
}
