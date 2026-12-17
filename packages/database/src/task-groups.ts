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

/**
 * A person's groups in their order. Every change to them is one personal mutation, which the
 * Home makes one at a time, and publishes the settings resource that carries them.
 */
export function readTaskGroups(
  database: Kysely<DatabaseSchema>,
  ownerId: UserId,
): Promise<TaskGroupView[]> {
  return database
    .selectFrom("taskGroups")
    .select(["id", "name"])
    .where("ownerId", "=", ownerId)
    .orderBy("position")
    .orderBy("id")
    .execute();
}

/** Refuses a group that is not this person's: every write that puts a task in one asks here. */
export async function requireTaskGroup(
  database: Kysely<DatabaseSchema>,
  ownerId: UserId,
  groupId: TaskGroupId,
): Promise<TaskGroupView> {
  const group = await database
    .selectFrom("taskGroups")
    .select(["id", "name"])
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
    .select(["id", "name"])
    .where("ownerId", "=", ownerId)
    .where(sql<boolean>`lower(name) = lower(${name})`)
    .executeTakeFirst();
}

/** Adds a group below the person's others, or returns theirs that already has the name. */
export async function createTaskGroup(
  database: Kysely<DatabaseSchema>,
  input: TaskGroupChange & { readonly name: string },
) {
  const name = normalizeTaskGroupName(TaskGroupNameSchema.parse(input.name));
  return changeTaskGroups(database, input, async (tx) => {
    const named = await groupNamed(tx, input.ownerId, name);
    if (named) return { group: named };
    const { count, last } = await tx
      .selectFrom("taskGroups")
      .select(({ fn }) => [
        fn.countAll<string>().as("count"),
        fn.max<number | null>("position").as("last"),
      ])
      .where("ownerId", "=", input.ownerId)
      .executeTakeFirstOrThrow();
    if (Number(count) >= taskGroupLimit)
      throw new OpensteerError({
        code: "conflict",
        message: `You have ${taskGroupLimit} groups, the most there can be. Delete one first.`,
      });
    const group = await tx
      .insertInto("taskGroups")
      .values({
        id: createId("taskGroup"),
        ownerId: input.ownerId,
        name,
        position: (last ?? -1) + 1,
      })
      .returning(["id", "name"])
      .executeTakeFirstOrThrow();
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

/** Puts a group directly below `after` in the person's order, or first when `after` is null. */
export async function moveTaskGroup(
  database: Kysely<DatabaseSchema>,
  input: TaskGroupChange & { readonly groupId: TaskGroupId; readonly after: TaskGroupId | null },
) {
  return changeTaskGroups(database, input, async (tx) => {
    await requireTaskGroup(tx, input.ownerId, input.groupId);
    const groups = await tx
      .selectFrom("taskGroups")
      .select(["id", "position"])
      .where("ownerId", "=", input.ownerId)
      .orderBy("position")
      .orderBy("id")
      .execute();
    const order = groups.map(({ id }) => id).filter((id) => id !== input.groupId);
    const above = input.after === null ? -1 : order.indexOf(input.after);
    if (input.after !== null && above < 0) throw taskGroupNotFound();
    order.splice(above + 1, 0, input.groupId);
    const positions = new Map(order.map((id, position) => [id, position]));
    for (const { id, position } of groups.toSorted((left, right) => (left.id < right.id ? -1 : 1)))
      if (positions.get(id) !== position)
        await tx
          .updateTable("taskGroups")
          .set({ position: positions.get(id)!, updatedAt: new Date() })
          .where("id", "=", id)
          .execute();
    return {};
  });
}

/**
 * Deletes a group; its tasks stay where they stand in the person's list, in no group. Every
 * client reads a task's group through the person's groups, so the settings that no longer list it
 * are all this publishes, however many tasks it held. A group already gone is deleted.
 */
export async function deleteTaskGroup(
  database: Kysely<DatabaseSchema>,
  input: TaskGroupChange & { readonly groupId: TaskGroupId },
) {
  return changeTaskGroups(database, input, async (tx) => {
    const group = await tx
      .selectFrom("taskGroups")
      .select("id")
      .where("id", "=", input.groupId)
      .where("ownerId", "=", input.ownerId)
      .executeTakeFirst();
    if (!group) return {};
    // Its tasks lock in id order, as every multi-task write locks them.
    await tx
      .with("members", (cte) =>
        cte
          .selectFrom("threads")
          .select("id")
          .where("groupId", "=", group.id)
          .orderBy("id")
          .forNoKeyUpdate(),
      )
      .updateTable("threads")
      .set({ groupId: null })
      .where("id", "in", (eb) => eb.selectFrom("members").select("id"))
      .execute();
    await tx.deleteFrom("taskGroups").where("id", "=", group.id).execute();
    return {};
  });
}
