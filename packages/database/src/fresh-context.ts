import { continuationHistory, type ThreadId } from "@opensteer/core";
import { runHistoryMaxMessages, runHistoryMaxSerializedBytes } from "@opensteer/protocol";
import type { Kysely } from "kysely";
import type { DatabaseSchema, RunInitialContext } from "./schema.js";
import { safeCount } from "./store-primitives.js";
import { messageFromRow } from "./thread-row-mappers.js";

export type ComputedFreshSessionInitialContext = Omit<RunInitialContext, "finalized">;

export async function freshContextBoundary(
  database: Kysely<DatabaseSchema>,
  run: { readonly threadId: ThreadId; readonly runOrdinal: number },
): Promise<string | null> {
  // Freezing dispatch context commits with queued -> starting, even if native startup fails.
  const boundary = await database
    .selectFrom("runs")
    .innerJoin("threadInputs", "threadInputs.messageId", "runs.seedInputId")
    .innerJoin("messages", "messages.id", "runs.seedInputId")
    .select("messages.sequence")
    .where("runs.threadId", "=", run.threadId)
    .where("runs.runOrdinal", "<=", run.runOrdinal)
    .where("runs.reportContext", "is not", null)
    .where("threadInputs.freshContext", "=", true)
    .orderBy("runs.runOrdinal", "desc")
    .limit(1)
    .executeTakeFirst();
  return boundary?.sequence ?? null;
}

/**
 * Computes the bounded portable conversation history for a Run starting on a
 * fresh provider session (no prior native conversation in this session).
 */
export async function computeFreshSessionInitialContext(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly threadId: ThreadId;
    readonly seedSequence: string;
    readonly boundary: string | null;
  },
): Promise<ComputedFreshSessionInitialContext | null> {
  if (BigInt(input.seedSequence) <= 0n) return null;
  const history = database
    .selectFrom("messages")
    .leftJoin("threadInputs", "threadInputs.messageId", "messages.id")
    .where("messages.threadId", "=", input.threadId)
    .where("messages.sequence", "<", input.seedSequence)
    .$if(input.boundary !== null, (query) =>
      query.where("messages.sequence", ">=", input.boundary!),
    )
    .where((expression) =>
      expression.or([
        expression("threadInputs.messageId", "is", null),
        expression("threadInputs.state", "=", "delivered"),
      ]),
    );
  const total = await history
    .select(({ fn }) => fn.countAll<string>().as("count"))
    .executeTakeFirstOrThrow();
  if (safeCount(total.count) <= 0) return null;
  const candidates = await history
    .selectAll("messages")
    .orderBy("messages.sequence", "desc")
    .limit(runHistoryMaxMessages)
    .execute();
  const messageIds = continuationHistory(
    candidates.reverse().map((row) => messageFromRow(row)),
    runHistoryMaxSerializedBytes - 2,
    (message) => Buffer.byteLength(JSON.stringify(message), "utf8"),
  ).map((message) => message.id);
  return {
    messageIds,
    omittedCount: safeCount(total.count) - messageIds.length,
    throughSequence:
      BigInt(input.seedSequence) > 0n ? (BigInt(input.seedSequence) - 1n).toString() : null,
  };
}
