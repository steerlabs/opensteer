import { withPersonalReadTransaction } from "./personal-transaction.js";
import {
  OpensteerError,
  type AssignmentId,
  type MessageId,
  type Run,
  type RunId,
  type ThreadId,
  type UserId,
  type Sequence,
  SequenceSchema,
} from "@opensteer/core";
import { sql, type Kysely } from "kysely";
import { runHoldsCompletion } from "./work-predicates.js";
import "./connection.js";
import type { DatabaseSchema } from "./schema.js";
import { messagesFromRows } from "./thread-row-mappers.js";
import { readPendingConnectionRequest } from "./request-agent-response.js";
import type { ThreadCallerAuthority } from "./thread-caller.js";
import { boundedSerializedPrefix } from "./message-window.js";

/**
 * The latest message the person got to this Run. An engine reads it only between steps, so a wait of
 * the Run ends when this changes.
 */
export async function lastPersonMessageInRun(
  database: Kysely<DatabaseSchema>,
  input: { readonly threadId: ThreadId; readonly runId: RunId },
): Promise<string | null> {
  const row = await database
    .selectFrom("threadInputs")
    .innerJoin("messages", "messages.id", "threadInputs.messageId")
    .select("threadInputs.messageId")
    .where("threadInputs.threadId", "=", input.threadId)
    .where("threadInputs.runId", "=", input.runId)
    .where("threadInputs.state", "=", "delivered")
    .where(sql<boolean>`messages.author->>'kind' = 'human'`)
    .orderBy("threadInputs.deliveredAt", "desc")
    .orderBy("threadInputs.messageId", "desc")
    .limit(1)
    .executeTakeFirst();
  return row?.messageId ?? null;
}

/**
 * Whether a wait that found nothing to tell would find the same again: asked in one statement at
 * each report of the watched task, most of which are its tools. Every condition that ends a wait is
 * here as `readThreadWaitSnapshot` reads it, and the Run is as it was read; a doubt is no.
 */
export async function threadWaitStillQuiet(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly threadId: ThreadId;
    readonly run: { readonly id: RunId; readonly status: Run["status"] };
    readonly until:
      | { readonly assignmentId: AssignmentId }
      | { readonly afterMessageId: MessageId }
      | { readonly afterSequence: Sequence };
  },
): Promise<boolean> {
  const { until } = input;
  const row = await database
    .selectNoFrom((eb) => {
      const run = eb
        .selectFrom("runs")
        .select("runs.id")
        .where("runs.id", "=", input.run.id)
        .where("runs.status", "=", input.run.status);
      const asked = eb
        .selectFrom("requests")
        .select("requests.id")
        .where("requests.originatingThreadId", "=", input.threadId)
        .where("requests.status", "=", "pending");
      const said = eb
        .selectFrom("messages")
        .select("messages.id")
        .where("messages.threadId", "=", input.threadId)
        .where("messages.published", "=", true);
      return eb
        .and([
          eb.not(eb.exists(asked)),
          ...("assignmentId" in until
            ? [
                eb.exists(run),
                eb.exists(
                  eb
                    .selectFrom("delegations")
                    .select("delegations.id")
                    .where("delegations.id", "=", until.assignmentId)
                    .where("delegations.status", "=", "open"),
                ),
              ]
            : [
                eb.exists(run.where(runHoldsCompletion())),
                eb.not(
                  eb.exists(
                    "afterSequence" in until
                      ? said.where("messages.sequence", ">", until.afterSequence)
                      : said.where("messages.sequence", ">", (inner) =>
                          inner
                            .selectFrom("messages as anchor")
                            .select("anchor.sequence")
                            .where("anchor.id", "=", until.afterMessageId),
                        ),
                  ),
                ),
              ]),
        ])
        .as("quiet");
    })
    .executeTakeFirstOrThrow();
  return row.quiet === true;
}

/** A repeatable snapshot so a completion and its reply cannot be observed apart. */
export function readThreadWaitSnapshot(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly threadId: ThreadId;
    readonly userId: UserId;
    readonly afterMessageId?: MessageId;
    readonly afterSequence?: Sequence;
    readonly runId?: RunId;
    readonly assignmentId?: AssignmentId;
    readonly connection?: Extract<ThreadCallerAuthority, { kind: "connection" }>;
  },
) {
  return withPersonalReadTransaction(
    database,
    async (tx) => {
      const thread = await tx
        .selectFrom("threads")
        .select("threads.id")
        .where("threads.id", "=", input.threadId)
        .executeTakeFirst();
      if (!thread)
        throw new OpensteerError({
          code: "forbidden",
          message: "Task is unavailable",
        });
      const visible = tx
        .selectFrom("messages")
        .where("messages.threadId", "=", input.threadId)
        .where("messages.published", "=", true);
      let after = input.afterSequence;
      if (input.afterMessageId) {
        const anchor = await visible
          .select("messages.sequence")
          .where("messages.id", "=", input.afterMessageId)
          .executeTakeFirst();
        if (!anchor)
          throw new OpensteerError({
            code: "not_found",
            message: "Message is unavailable in this conversation",
          });
        after = SequenceSchema.parse(anchor.sequence);
      }
      const latest = await visible
        .select("messages.sequence")
        .orderBy("messages.sequence", "desc")
        .limit(1)
        .executeTakeFirst();
      const messages =
        after === undefined
          ? []
          : await visible
              .selectAll("messages")
              .where("messages.sequence", ">", after)
              .orderBy("messages.sequence", "asc")
              .limit(101)
              .execute();
      const kept = boundedSerializedPrefix(messagesFromRows(messages), 100, 400 * 1024).items;
      let runQuery = tx
        .selectFrom("runs")
        .select(["id", "status"])
        .select(runHoldsCompletion().as("holdsCompletion"))
        .where("threadId", "=", input.threadId);
      if (input.assignmentId) runQuery = runQuery.where("assignmentId", "=", input.assignmentId);
      const run = await (
        input.runId
          ? runQuery.where("id", "=", input.runId)
          : runQuery.orderBy("runOrdinal", "desc").limit(1)
      ).executeTakeFirst();
      let requestQuery = tx
        .selectFrom("requests")
        .select(["id", "kind"])
        .where("originatingThreadId", "=", input.threadId)
        .where("status", "=", "pending");
      if (input.assignmentId)
        requestQuery = requestQuery.where("originatingRunId", "in", (eb) =>
          eb
            .selectFrom("runs")
            .select("runs.id")
            .where("runs.assignmentId", "=", input.assignmentId!),
        );
      const pendingRequest = input.connection
        ? await readPendingConnectionRequest(
            tx,
            input.connection,
            input.threadId,
            input.assignmentId,
          )
        : await requestQuery.orderBy("createdAt", "asc").limit(1).executeTakeFirst();
      return {
        ...(run
          ? {
              run: { id: run.id, status: run.status },
              runHoldsCompletion: run.holdsCompletion,
            }
          : {}),
        ...(pendingRequest
          ? {
              pendingRequest,
            }
          : {}),
        messages: kept,
        hasMore: messages.length > kept.length,
        lastSequence: latest ? SequenceSchema.parse(latest.sequence) : undefined,
      };
    },
    "repeatable read",
  );
}
