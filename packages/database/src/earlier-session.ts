import { canContinueSession, type ProviderSessionId, type SessionAccount } from "@opensteer/core";
import { sql } from "kysely";
import { freshContextBoundary } from "./fresh-context.js";
import type { PersonalMutationTransaction } from "./personal-mutation.js";
import type { RunRow, ThreadRow } from "./schema.js";

/**
 * The native session a task had the last time it ran on this account, when its engine can go on
 * with it: it holds that whole part of the conversation and needs only what came after
 * `runOrdinal`. Nothing said before a clear or a rewind may come back with it. An account that is
 * being looked at again has no known identity for a moment: it is still that account, and binding
 * the Run refuses one that turns out to be signed in as someone else.
 */
export async function earlierSession(
  transaction: PersonalMutationTransaction,
  input: {
    readonly run: RunRow;
    readonly thread: ThreadRow;
    readonly account: SessionAccount;
    readonly personalContext: boolean;
    readonly personLineage: boolean;
  },
): Promise<{ readonly id: ProviderSessionId; readonly runOrdinal: number } | null> {
  const { account, run, thread } = input;
  const sessions = await transaction
    .selectFrom("providerSessions")
    .select([
      "id",
      "continuationIdentity",
      "harnessInstanceId",
      "personalContext",
      "personLineage",
      "providerSessionReference",
      "stateLayout",
    ])
    .where("threadId", "=", thread.id)
    .where("active", "=", false)
    .orderBy("createdAt", "desc")
    .execute();
  // Only the newest: one that gave way to it was lost or could not go on.
  const session = sessions.find((candidate) => canContinueSession(candidate, account));
  if (
    !session?.providerSessionReference ||
    session.stateLayout !== "session" ||
    session.personalContext !== input.personalContext ||
    session.personLineage !== input.personLineage
  )
    return null;
  const used = await transaction
    .selectFrom("runs")
    .select([
      sql<number>`min(runs.run_ordinal)`.as("first"),
      sql<number>`max(runs.run_ordinal)`.as("last"),
      sql<boolean>`bool_and(runs.environment_id = ${thread.environmentId})`.as("here"),
    ])
    .where("runs.providerSessionId", "=", session.id)
    .where("runs.startedAt", "is not", null)
    .executeTakeFirstOrThrow();
  const cleared = await freshContextBoundary(transaction, run);
  if (
    used.last === null ||
    !used.here ||
    used.first < Math.max(thread.rewindOrdinal, cleared?.runOrdinal ?? 0)
  )
    return null;
  return { id: session.id, runOrdinal: used.last };
}
