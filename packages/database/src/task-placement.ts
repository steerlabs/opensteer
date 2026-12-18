import { isDeepStrictEqual } from "node:util";
import {
  createId,
  OpensteerError,
  type Sequence,
  type TaskGroupId,
  type Thread,
  type ThreadId,
  type UserId,
} from "@opensteer/core";
import type { Kysely } from "kysely";
import { commitPersonalMutation } from "./personal-mutation.js";
import { requirePersonalOwner } from "./personal-settings-store.js";
import type { DatabaseSchema } from "./schema.js";
import {
  findCommandByIdempotency,
  idempotencyConflict,
  jsonValue,
  lockCommandIdempotency,
  principalIdForUser,
} from "./store-primitives.js";
import { requireTaskGroup } from "./task-groups.js";
import { listedTask, placeInList, requireOpenTask, writeTaskList } from "./task-list-order.js";
import { threadFromRow } from "./thread-row-mappers.js";
import { threadMutationHead } from "./thread-status.js";

export interface PlaceThreadInput {
  readonly requestedBy: UserId;
  readonly idempotencyKey: string;
  readonly threadId: ThreadId;
  /** The section it goes in: Pinned, or the rest of the open list. */
  readonly pinned: boolean;
  /**
   * What it goes directly below in that section: a task, or, where the groups stand, a group.
   * Null for the section's top.
   */
  readonly after: ThreadId | TaskGroupId | null;
  /** The group it goes in, or null for none; absent, it keeps its own, as a Pinned task does. */
  readonly groupId?: TaskGroupId | null;
}

export interface PlaceThreadResult {
  readonly asOfSequence: Sequence;
  readonly thread: Thread;
  readonly wasDuplicate: boolean;
}

/**
 * Puts one of a person's open tasks in their list: into Pinned or out of it, in a group or in
 * none, directly below `after`, or at the top of the section when `after` is null. It writes that
 * task alone, unless the place has no key the Home stores (`placeInList`), and nothing at all when
 * the task already stands there.
 */
export async function placeThread(
  database: Kysely<DatabaseSchema>,
  input: PlaceThreadInput,
): Promise<PlaceThreadResult> {
  if (input.after === input.threadId)
    throw new OpensteerError({ code: "bad_request", message: "A task cannot go below itself." });
  return commitPersonalMutation(database, async (tx) => {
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
    const thread = await listedTask(tx, input.requestedBy, input.threadId);
    if (existing)
      return {
        asOfSequence: await threadMutationHead(tx, thread.id),
        thread: threadFromRow(thread),
        wasDuplicate: true,
      };
    requireOpenTask(thread);
    if (input.groupId) await requireTaskGroup(tx, input.requestedBy, input.groupId);
    const { pinned } = input;
    const groupId = input.groupId === undefined ? thread.groupId : input.groupId;
    const { orderKey, others } = await placeInList(
      tx,
      { ownerId: input.requestedBy, pinned, groupId: input.groupId },
      { id: thread.id, orderKey: thread.pinned === pinned ? thread.orderKey : null },
      input.after,
    );
    if (thread.pinned !== pinned || thread.orderKey !== orderKey || thread.groupId !== groupId)
      await writeTaskList(tx, [{ id: thread.id, orderKey, moved: { pinned, groupId } }, ...others]);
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
      thread: threadFromRow({ ...thread, pinned, orderKey, groupId }),
      wasDuplicate: false,
    };
  });
}
