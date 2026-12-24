import type { ThreadId, TriggerId } from "@opensteer/core";
import { sql, type Expression, type Kysely } from "kysely";
import type { DatabaseSchema } from "./schema.js";

/**
 * The automations that keep a task going with nobody asking: they run in it and are active. The
 * Home's own memory passes are not among them; it wakes and pauses those by rules of its own.
 */
export const standingAutomationOf = (threadId: Expression<ThreadId> | ThreadId) =>
  sql<boolean>`(triggers.anchor_thread_id = ${threadId}
    and triggers.status = 'active' and triggers.system_role is null)`;

export async function standingAutomations(
  database: Kysely<DatabaseSchema>,
  threadId: ThreadId,
): Promise<readonly { readonly id: TriggerId; readonly name: string }[]> {
  return database
    .selectFrom("triggers")
    .select(["id", "name"])
    .where(standingAutomationOf(threadId))
    .orderBy("id")
    .execute();
}
