import {
  OpensteerError,
  isAbsoluteThreadFolder,
  nextMarkColor,
  taskOrderKeyAt,
  type EnvironmentId,
  type HarnessInstanceId,
  type UserId,
  type ThreadTitleSource,
} from "@opensteer/core";
import { sql, type InsertObject, type Transaction } from "kysely";
import type { DatabaseSchema, ThreadRow } from "./schema.js";
import { agentsOffMessage, environmentAgentsOff } from "./device-store.js";
import { executionEnvironmentAdmitted } from "./resource-access.js";

type ThreadParents = {
  readonly createdBy: UserId;
  readonly environmentId: EnvironmentId;
  readonly harnessInstanceId: HarnessInstanceId;
};
type ThreadValues = Omit<
  InsertObject<DatabaseSchema, "threads">,
  keyof ThreadParents | "titleSource" | "color" | "createdAt" | "askedAt" | "orderKey" | "pinned"
> & {
  readonly titleSource: ThreadTitleSource;
};

export function harnessRevisionChanged() {
  return new OpensteerError({
    code: "conflict",
    reason: "harness-revision-changed",
    message: "This AI account changed after it was chosen, so nothing was sent to it. Try again.",
  });
}

/**
 * Acquire the parent prefix in ./lock-order.ts. Returning the inserter lets
 * callers check lineage under
 * Thread locks without acquiring parent locks in the opposite order. All Thread
 * creators share this boundary: FK KEY SHARE proves existence, not live authority.
 */
export async function prepareThreadInsertion(
  transaction: Transaction<DatabaseSchema>,
  parents: ThreadParents,
  expectedHarnessRevision?: number,
): Promise<(values: ThreadValues) => Promise<ThreadRow>> {
  const environment = await transaction
    .selectFrom("executionEnvironments")
    .select(["id", "kind"])
    .where("id", "=", parents.environmentId)
    .forShare()
    .executeTakeFirst();
  // The one predicate, and the computer's Agents switch, in one statement.
  const {
    rows: [place],
  } = await sql<{ admitted: boolean; agentsOff: boolean }>`
    select ${executionEnvironmentAdmitted(parents.environmentId, parents.createdBy)} as admitted,
      ${environmentAgentsOff(parents.environmentId)} as agents_off
  `.execute(transaction);
  if (!place?.admitted)
    throw new OpensteerError({
      code: "forbidden",
      message: "Execution environment is not available to this user",
    });
  if (place.agentsOff)
    throw new OpensteerError({
      code: "forbidden",
      reason: "device-access-off",
      message: agentsOffMessage,
    });
  const profile = await transaction
    .selectFrom("harnessInstances")
    .select(["enabled", "environmentId", "removedAt", "runtimeRevision"])
    .where("id", "=", parents.harnessInstanceId)
    .forShare()
    .executeTakeFirst();
  if (!profile) throw new OpensteerError({ code: "not_found", message: "AI engine not found" });
  if (profile.environmentId !== parents.environmentId) {
    throw new OpensteerError({
      code: "bad_request",
      message: "AI account belongs to a different computer",
    });
  }
  if (!profile.enabled || profile.removedAt !== null) {
    throw new OpensteerError({ code: "conflict", message: "AI engine is unavailable" });
  }
  if (expectedHarnessRevision !== undefined && profile.runtimeRevision !== expectedHarnessRevision)
    throw harnessRevisionChanged();
  return async (values) => {
    if (
      typeof values.folder === "string" &&
      values.folder.length > 0 &&
      !isAbsoluteThreadFolder(values.folder) &&
      environment?.kind !== "main"
    ) {
      throw new OpensteerError({
        code: "bad_request",
        message: "A folder given by a relative path works only on the main computer",
      });
    }
    const recent = await transaction
      .selectFrom("threads")
      .select("color")
      .where("createdBy", "=", parents.createdBy)
      .orderBy("createdAt", "desc")
      .orderBy("id", "desc")
      .limit(6)
      .execute();
    const createdAt = new Date();
    const row = await transaction
      .insertInto("threads")
      .values({
        ...values,
        ...parents,
        createdAt,
        askedAt: createdAt,
        // A new task lands at the top of its person's list.
        orderKey: taskOrderKeyAt(createdAt),
        color: nextMarkColor(recent.map((row) => row.color)),
      })
      .onConflict((conflict) => conflict.column("id").doNothing())
      .returningAll()
      .executeTakeFirst();
    // An app names the task it starts. An id in use is a refusal, not a failure to try again.
    if (!row)
      throw new OpensteerError({ code: "conflict", message: "Another task already has this id" });
    return row;
  };
}
