import type { ThreadId, TriggerId } from "@opensteer/core";
import { sql, type Expression, type Kysely } from "kysely";
import type { DatabaseSchema } from "./schema.js";

/** The automations that keep a task going with nobody asking: they run in it and are active. */
export const standingAutomationOf = (threadId: Expression<ThreadId> | ThreadId) =>
  sql<boolean>`(triggers.anchor_thread_id = ${threadId}
    and triggers.status = 'active')`;

/**
 * The tasks right under a chat that its automations run in (`ownTask`). Ending a chat ends what it
 * set going, these included. An ordinary task has none: its automations in tasks of their own keep
 * going when it is Done.
 */
export const chatAutomationTasks = (threadId: ThreadId) => sql`(
  select own.id from threads chat join threads own on own.parent_thread_id = chat.id
  where chat.id = ${threadId} and chat.chat and own.removed_at is null and exists (
    select 1 from triggers where triggers.anchor_thread_id = own.id
      and triggers.status <> 'archived'))`;

/** What Done of a task stops of its own: the active automations in it and in a chat's own tasks. */
export async function standingAutomations(
  database: Kysely<DatabaseSchema>,
  threadId: ThreadId,
): Promise<readonly { readonly id: TriggerId; readonly name: string }[]> {
  return database
    .selectFrom("triggers")
    .select(["id", "name"])
    .where((eb) =>
      eb.or([
        standingAutomationOf(threadId),
        eb.and([
          eb("status", "=", "active"),
          sql<boolean>`anchor_thread_id in ${chatAutomationTasks(threadId)}`,
        ]),
      ]),
    )
    .orderBy("id")
    .execute();
}
