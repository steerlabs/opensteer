import { isDeepStrictEqual } from "node:util";
import {
  createId,
  OpensteerError,
  taskOrderKeyBetween,
  taskOrderKeyFirst,
  taskOrderKeyMaxLength,
  taskOrderKeysRespaced,
  type Sequence,
  type TaskGroupId,
  type Thread,
  type ThreadId,
  type UserId,
} from "@opensteer/core";
import { sql, type Kysely } from "kysely";
import { TransactionScopeChanged } from "./connection.js";
import { commitPersonalMutation, type PersonalMutationTransaction } from "./personal-mutation.js";
import { requirePersonalOwner } from "./personal-settings-store.js";
import type { DatabaseSchema } from "./schema.js";
import { isSidebarTask, sidebarTaskSql } from "./sidebar-task.js";
import {
  findCommandByIdempotency,
  idempotencyConflict,
  jsonValue,
  lockCommandIdempotency,
  principalIdForUser,
} from "./store-primitives.js";
import { requireTaskGroup } from "./task-groups.js";
import {
  threadContinuationIdentitySelection,
  threadFromRow,
  threadPendingRequestsSelection,
  threadProviderSessionSelection,
  threadVisitSelection,
} from "./thread-row-mappers.js";
import { publishThreadSummary, threadMutationHead } from "./thread-status.js";

export interface PlaceThreadInput {
  readonly requestedBy: UserId;
  readonly idempotencyKey: string;
  readonly threadId: ThreadId;
  /** The section it goes in: Pinned, or the rest of the open list. */
  readonly pinned: boolean;
  /** The task it goes directly below in that section; null for the section's top. */
  readonly after: ThreadId | null;
  /** The group it goes in, or null for none; absent, it keeps its own. */
  readonly groupId?: TaskGroupId | null;
}

export interface PlaceThreadResult {
  readonly asOfSequence: Sequence;
  readonly thread: Thread;
  readonly wasDuplicate: boolean;
}

type Place = { readonly id: ThreadId; readonly orderKey: string };

/**
 * One section of a person's list in list order, the task being placed left out: every open task,
 * working ones too, since a list never sorts by state. Spelled with literals, so the partial index
 * `threads_current_open` answers it.
 */
function sectionTasks(
  tx: PersonalMutationTransaction,
  viewerId: UserId,
  pinned: boolean,
  without: ThreadId,
) {
  return tx
    .selectFrom("threads")
    .select(["id", "orderKey"])
    .where("createdBy", "=", viewerId)
    .where(sidebarTaskSql())
    .where(sql<boolean>`removed_at is null and done_at is null and status <> 'archived'`)
    .where("pinned", "=", pinned)
    .where("id", "<>", without)
    .orderBy("orderKey")
    .orderBy("id");
}

/** Whether `left` lists above `right` within one section. */
function above(left: Place, right: Place): boolean {
  return left.orderKey < right.orderKey || (left.orderKey === right.orderKey && left.id < right.id);
}

/**
 * Puts one of a person's open tasks in their list: into Pinned or out of it, directly below
 * `after`, or at the top of the section when `after` is null. It writes that task's key alone,
 * unless the place has no key the Home stores (keys grown too long by many placements into one
 * gap, or two tasks sharing a key); then the section takes fresh keys in its order first.
 *
 * It reads where the task goes without locks, locks every task it writes in id order, as every
 * multi-task write locks them, and reads again: when anything it read has moved, the transaction
 * starts over.
 */
export async function placeThread(
  database: Kysely<DatabaseSchema>,
  input: PlaceThreadInput,
): Promise<PlaceThreadResult> {
  if (input.after === input.threadId)
    throw new OpensteerError({ code: "bad_request", message: "A task cannot go below itself." });
  return commitPersonalMutation(
    database,
    async (tx) => {
      await lockCommandIdempotency(tx, input.requestedBy, input.idempotencyKey);
      const payload = {
        threadId: input.threadId,
        pinned: input.pinned,
        after: input.after,
        ...(input.groupId === undefined ? {} : { groupId: input.groupId }),
      };
      const existing = await findCommandByIdempotency(tx, input.requestedBy, input.idempotencyKey);
      if (
        existing &&
        (existing.type !== "thread.place" || !isDeepStrictEqual(existing.payload, payload))
      )
        throw idempotencyConflict(input.idempotencyKey);
      await requirePersonalOwner(tx, input.requestedBy);
      const read = await placedTask(tx, input);
      if (existing)
        return {
          asOfSequence: await threadMutationHead(tx, read.id),
          thread: threadFromRow(read),
          wasDuplicate: true,
        };
      if (read.doneAt !== null)
        throw new OpensteerError({
          code: "conflict",
          message: "This task is Done. Reopen it to put it in your list.",
        });
      if (input.groupId) await requireTaskGroup(tx, input.requestedBy, input.groupId);
      const groupId = input.groupId === undefined ? read.groupId : input.groupId;
      const now = Date.now();
      const plan = await placement(tx, input, read, now);
      let thread = read;
      let orderKey = read.orderKey;
      if (plan) {
        await tx
          .selectFrom("threads")
          .select("id")
          .where(
            "id",
            "in",
            plan.writes.map(({ id }) => id),
          )
          .orderBy("id")
          .forNoKeyUpdate()
          .execute();
        thread = await placedTask(tx, input);
        if (
          !isDeepStrictEqual(placeOf(thread), placeOf(read)) ||
          !isDeepStrictEqual(await placement(tx, input, thread, now), plan)
        )
          throw new TransactionScopeChanged("A task's list changed while it was being placed");
        for (const write of plan.writes) {
          await tx
            .updateTable("threads")
            .set(
              write.id === thread.id
                ? {
                    pinned: input.pinned,
                    orderKey: write.orderKey,
                    groupId,
                    updatedAt: new Date(now),
                  }
                : { orderKey: write.orderKey },
            )
            .where("id", "=", write.id)
            .execute();
          await publishThreadSummary(tx, write.id);
        }
        orderKey = plan.writes.find(({ id }) => id === thread.id)!.orderKey;
      }
      await tx
        .insertInto("commands")
        .values({
          actorPrincipalId: await principalIdForUser(tx, input.requestedBy),
          authoritySource: jsonValue({ kind: "user-session", userId: input.requestedBy }),
          dispatcherId: null,
          environmentId: thread.environmentId,
          id: createId("command"),
          idempotencyKey: input.idempotencyKey,
          lastError: null,
          payload,
          requestedBy: input.requestedBy,
          runId: null,
          status: "succeeded",
          threadId: thread.id,
          type: "thread.place",
        })
        .execute();
      return {
        asOfSequence: await threadMutationHead(tx, thread.id),
        thread: threadFromRow({ ...thread, pinned: input.pinned, orderKey, groupId }),
        wasDuplicate: false,
      };
    },
    (error) => error instanceof TransactionScopeChanged,
  );
}

/** The person's open task being placed, as a task row shows it; refused unless it is theirs. */
async function placedTask(tx: PersonalMutationTransaction, input: PlaceThreadInput) {
  const thread = await tx
    .selectFrom("threads")
    .selectAll()
    .select([
      threadPendingRequestsSelection,
      threadVisitSelection,
      threadProviderSessionSelection,
      threadContinuationIdentitySelection,
    ])
    .where("id", "=", input.threadId)
    .where("createdBy", "=", input.requestedBy)
    .where("removedAt", "is", null)
    .executeTakeFirst();
  if (!thread || !isSidebarTask(thread) || thread.status === "archived")
    throw new OpensteerError({ code: "not_found", message: "Task not found" });
  return thread;
}

/** What a placement depends on of the task itself. */
function placeOf(thread: {
  readonly pinned: boolean;
  readonly orderKey: string;
  readonly groupId: TaskGroupId | null;
  readonly doneAt: Date | null;
}) {
  return {
    pinned: thread.pinned,
    orderKey: thread.orderKey,
    groupId: thread.groupId,
    doneAt: thread.doneAt,
  };
}

/**
 * Where a placement puts its task, read from its section: the neighbours the key goes between,
 * and the keys it writes, in id order; null when the task already stands there. A person has one
 * order, which each group shows its own tasks of, so a place in a group is a place in that order.
 */
async function placement(
  tx: PersonalMutationTransaction,
  input: PlaceThreadInput,
  thread: Place & { readonly pinned: boolean; readonly groupId: TaskGroupId | null },
  now: number,
) {
  const section = () => sectionTasks(tx, input.requestedBy, input.pinned, thread.id);
  let upper: Place | null = null;
  if (input.after !== null) {
    const { groupId } = input;
    upper =
      (await section()
        .where("id", "=", input.after)
        .$if(!input.pinned && groupId !== undefined, (query) =>
          query.where("groupId", "is not distinct from", groupId!),
        )
        .executeTakeFirst()) ?? changedList(input.pinned);
  }
  const lower: Place | null =
    (await (
      upper
        ? section().where(sql<boolean>`(order_key, id) > (${upper.orderKey}, ${upper.id})`)
        : section()
    )
      .limit(1)
      .executeTakeFirst()) ?? null;
  const stands =
    thread.pinned === input.pinned &&
    (upper === null || above(upper, thread)) &&
    (lower === null || above(thread, lower));
  const regrouped = input.groupId !== undefined && input.groupId !== thread.groupId;
  if (stands && !regrouped) return null;
  const orderKey = stands ? thread.orderKey : keyBetween(upper, lower, now);
  const writes =
    orderKey === null
      ? respaced(await section().execute(), upper, thread.id, now)
      : [{ id: thread.id, orderKey }];
  return { upper, lower, writes: writes.toSorted((left, right) => (left.id < right.id ? -1 : 1)) };
}

function changedList(pinned: boolean): never {
  throw new OpensteerError({
    code: "conflict",
    message: `Your list changed: that task is no longer ${pinned ? "pinned" : "in your list"}.`,
    retryable: true,
  });
}

/** The key between two neighbours, or null when there is none the Home stores. */
function keyBetween(upper: Place | null, lower: Place | null, now: number): string | null {
  if (upper && lower && upper.orderKey === lower.orderKey) return null;
  const key = upper
    ? taskOrderKeyBetween(upper.orderKey, lower?.orderKey ?? null)
    : taskOrderKeyFirst(lower?.orderKey ?? null, now);
  return key.length > taskOrderKeyMaxLength ? null : key;
}

/**
 * Fresh keys for a whole section in its order, with the task being placed directly below `upper`:
 * the placed task's key, and every other task's whose key changes.
 */
function respaced(
  rows: readonly Place[],
  upper: Place | null,
  threadId: ThreadId,
  now: number,
): Place[] {
  const at = upper ? rows.findIndex(({ id }) => id === upper.id) + 1 : 0;
  const order = [
    ...rows.slice(0, at).map(({ id }) => id),
    threadId,
    ...rows.slice(at).map(({ id }) => id),
  ];
  const keys = taskOrderKeysRespaced(order.length, now);
  const current = new Map(rows.map(({ id, orderKey }) => [id, orderKey]));
  return order.flatMap((id, index) =>
    id === threadId || current.get(id) !== keys[index] ? [{ id, orderKey: keys[index]! }] : [],
  );
}
