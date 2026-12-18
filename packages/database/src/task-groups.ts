import {
  createId,
  normalizeTaskGroupName,
  OpensteerError,
  SequenceSchema,
  TaskGroupNameSchema,
  taskGroupLimit,
  type Sequence,
  type TaskGroupId,
  type TaskGroupView,
  type ThreadId,
  type UserId,
} from "@opensteer/core";
import { sql, type Kysely } from "kysely";
import {
  administrationCommand,
  type AdministrationCommandIdentity,
} from "./administration-command.js";
import { commitPersonalMutation, type PersonalMutationTransaction } from "./personal-mutation.js";
import { requirePersonalOwner } from "./personal-settings-store.js";
import type { DatabaseSchema } from "./schema.js";
import {
  listedTask,
  lockListedTasks,
  placeInList,
  requireOpenTask,
  ungrouped,
  writeTaskList,
} from "./task-list-order.js";

const taskGroupFields = ["id", "name", "pinned", "orderKey"] as const;

/**
 * A person's groups in the order they stand, pinned ones first. Every change to them is one
 * personal mutation, which the Home makes one at a time, and publishes the settings resource that
 * carries them.
 */
export function readTaskGroups(
  database: Kysely<DatabaseSchema>,
  ownerId: UserId,
): Promise<TaskGroupView[]> {
  return database
    .selectFrom("taskGroups")
    .select(taskGroupFields)
    .where("ownerId", "=", ownerId)
    .orderBy("pinned", "desc")
    .orderBy("orderKey")
    .orderBy("id")
    .execute();
}

/** Refuses a group that is not this person's: every write that puts a task in one asks here. */
export async function requireTaskGroup(
  database: Kysely<DatabaseSchema>,
  ownerId: UserId,
  groupId: TaskGroupId,
) {
  const group = await database
    .selectFrom("taskGroups")
    .select(taskGroupFields)
    .where("id", "=", groupId)
    .where("ownerId", "=", ownerId)
    .executeTakeFirst();
  if (!group) throw taskGroupNotFound();
  return group;
}

/** What says a task cannot be in a group: only the person's sidebar tasks are listed in them. */
export function notAListedTask(): OpensteerError {
  return new OpensteerError({
    code: "bad_request",
    message: "Only a task in the person's list can be in a group.",
  });
}

function taskGroupNotFound(): OpensteerError {
  return new OpensteerError({
    code: "not_found",
    message: "Group not found. It may have been deleted.",
  });
}

interface TaskGroupChange {
  /** An agent's: admitted again here, and recorded as its command, in this transaction. */
  readonly administration?: AdministrationCommandIdentity | undefined;
  readonly ownerId: UserId;
}

/**
 * One change to a person's groups, and the groups after it, as of the commit that makes it. Each
 * change names the state it asks for, so a person's retry of one that already happened finds it
 * done and changes nothing.
 */
function changeTaskGroups<Result>(
  database: Kysely<DatabaseSchema>,
  { administration, ownerId }: TaskGroupChange,
  change: (tx: PersonalMutationTransaction) => Promise<Result>,
): Promise<Result & { readonly asOfSequence: Sequence; readonly taskGroups: TaskGroupView[] }> {
  return commitPersonalMutation(database, (tx, mutation) =>
    administrationCommand(tx, administration, async () => {
      await requirePersonalOwner(tx, ownerId);
      const result = await change(tx);
      mutation.bumpResource("settings");
      return {
        ...result,
        asOfSequence: SequenceSchema.parse(mutation.sequence),
        taskGroups: await readTaskGroups(tx, ownerId),
      };
    }),
  );
}

/** The person's group of this name, however it is capitalized. */
function groupNamed(tx: PersonalMutationTransaction, ownerId: UserId, name: string) {
  return tx
    .selectFrom("taskGroups")
    .select(taskGroupFields)
    .where("ownerId", "=", ownerId)
    .where(sql<boolean>`lower(name) = lower(${name})`)
    .executeTakeFirst();
}

/**
 * Adds a group at the top of the person's list, or finds theirs that already has the name. Made
 * from a task, it stands where that task stood, Pinned included, and holds it; from a task in a
 * group, directly below that group.
 */
export async function createTaskGroup(
  database: Kysely<DatabaseSchema>,
  input: TaskGroupChange & { readonly name: string; readonly threadId?: ThreadId | undefined },
) {
  const { ownerId, threadId } = input;
  const name = normalizeTaskGroupName(TaskGroupNameSchema.parse(input.name));
  return changeTaskGroups(database, input, async (tx) => {
    const task = threadId === undefined ? null : await listedTask(tx, ownerId, threadId);
    if (task) requireOpenTask(task);
    const named = await groupNamed(tx, ownerId, name);
    if (named) {
      if (task && (task.pinned || task.groupId !== named.id)) {
        const { orderKey, others } = await placeInList(
          tx,
          { ownerId, pinned: false, groupId: named.id },
          { id: task.id, orderKey: task.pinned ? null : task.orderKey },
          null,
        );
        const moved = { pinned: false, groupId: named.id };
        await writeTaskList(tx, [{ id: task.id, orderKey, moved }, ...others]);
      }
      return { group: named };
    }
    const { count } = await tx
      .selectFrom("taskGroups")
      .select(({ fn }) => fn.countAll<string>().as("count"))
      .where("ownerId", "=", ownerId)
      .executeTakeFirstOrThrow();
    if (Number(count) >= taskGroupLimit)
      throw new OpensteerError({
        code: "conflict",
        message: `You have ${taskGroupLimit} groups, the most there can be. Delete one first.`,
      });
    const id = createId("taskGroup");
    // A task Pinned itself stands there, whatever its group.
    const from =
      task && !task.pinned && task.groupId !== null
        ? await requireTaskGroup(tx, ownerId, task.groupId)
        : null;
    const pinned = (from ?? task)?.pinned ?? false;
    // A task that stood in no group leaves its place to the group, so the group takes that very one.
    const { orderKey, others } =
      task && !from
        ? { orderKey: task.orderKey, others: [] }
        : await placeInList(
            tx,
            { ownerId, pinned, groupId: null },
            { id, orderKey: null },
            from?.id ?? null,
          );
    const group = await tx
      .insertInto("taskGroups")
      .values({ id, ownerId, name, pinned, orderKey })
      .returning(taskGroupFields)
      .executeTakeFirstOrThrow();
    // The task takes the group's key too: an app that hears of the task before the group draws
    // it where the group is about to stand.
    const moved = { pinned: false, groupId: id };
    await writeTaskList(tx, [...(task ? [{ id: task.id, orderKey, moved }] : []), ...others]);
    return { group };
  });
}

export async function renameTaskGroup(
  database: Kysely<DatabaseSchema>,
  input: TaskGroupChange & { readonly groupId: TaskGroupId; readonly name: string },
) {
  const name = normalizeTaskGroupName(TaskGroupNameSchema.parse(input.name));
  return changeTaskGroups(database, input, async (tx) => {
    await requireTaskGroup(tx, input.ownerId, input.groupId);
    const named = await groupNamed(tx, input.ownerId, name);
    if (named && named.id !== input.groupId)
      throw new OpensteerError({
        code: "conflict",
        message: `You already have a group called ${named.name}.`,
      });
    await tx
      .updateTable("taskGroups")
      .set({ name, updatedAt: new Date() })
      .where("id", "=", input.groupId)
      .execute();
    return {};
  });
}

/**
 * Puts a group in Pinned or in the rest of the person's list, directly below `after` there, a task
 * or another group, or at the top when `after` is null. Its tasks go with it.
 */
export async function moveTaskGroup(
  database: Kysely<DatabaseSchema>,
  input: TaskGroupChange & {
    readonly groupId: TaskGroupId;
    readonly pinned: boolean;
    readonly after: ThreadId | TaskGroupId | null;
  },
) {
  if (input.after === input.groupId)
    throw new OpensteerError({ code: "bad_request", message: "A group cannot go below itself." });
  return changeTaskGroups(database, input, async (tx) => {
    const { ownerId, pinned } = input;
    const group = await requireTaskGroup(tx, ownerId, input.groupId);
    const { orderKey, others } = await placeInList(
      tx,
      { ownerId, pinned, groupId: null },
      { id: group.id, orderKey: group.pinned === pinned ? group.orderKey : null },
      input.after,
    );
    const moved = { pinned, groupId: null };
    if (group.pinned !== pinned || group.orderKey !== orderKey)
      await writeTaskList(tx, [{ id: group.id, orderKey, moved }, ...others]);
    return {};
  });
}

/**
 * Deletes a group and leaves its open tasks in the person's list where it stood, or at the top of
 * the rest when it was pinned (`ungrouped`). Every client reads a task's group through the person's
 * groups, so a Pinned or Done task it held, which does not move, is not published. A group already
 * gone is deleted.
 */
export async function deleteTaskGroup(
  database: Kysely<DatabaseSchema>,
  input: TaskGroupChange & { readonly groupId: TaskGroupId },
) {
  return changeTaskGroups(database, input, async (tx) => {
    const group = await tx
      .selectFrom("taskGroups")
      .select(["id", "pinned", "orderKey"])
      .where("id", "=", input.groupId)
      .where("ownerId", "=", input.ownerId)
      .executeTakeFirst();
    if (!group) return {};
    const left = await ungrouped(tx, input.ownerId, group);
    const held = await tx
      .selectFrom("threads")
      .select("id")
      .where("groupId", "=", group.id)
      .execute();
    await lockListedTasks(tx, [...held, ...left]);
    await writeTaskList(tx, left);
    await tx
      .updateTable("threads")
      .set({ groupId: null })
      .where("groupId", "=", group.id)
      .execute();
    await tx.deleteFrom("taskGroups").where("id", "=", group.id).execute();
    return {};
  });
}
