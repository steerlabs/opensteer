import {
  continuationHistory,
  createId,
  SequenceSchema,
  type Message,
  type ThreadId,
} from "@opensteer/core";
import {
  commandFrom,
  runHistoryMaxMessages,
  runHistoryMaxSerializedBytes,
} from "@opensteer/protocol";
import { sql, type Kysely } from "kysely";
import type { DatabaseSchema, RunInitialContext } from "./schema.js";
import { safeCount } from "./store-primitives.js";
import { keptMessageSql, messageFromRow, rewoundMessageSql } from "./thread-row-mappers.js";

export type ComputedFreshSessionInitialContext = Omit<RunInitialContext, "finalized">;

/** Where a task's conversation starts since its last clear: that message and the Run it started. */
export interface FreshContextBoundary {
  readonly sequence: string;
  readonly runOrdinal: number;
}

export async function freshContextBoundary(
  database: Kysely<DatabaseSchema>,
  run: { readonly threadId: ThreadId; readonly runOrdinal: number },
): Promise<FreshContextBoundary | null> {
  // Freezing dispatch context commits with queued -> starting, even if native startup fails.
  const boundary = await database
    .selectFrom("runs")
    .innerJoin("threadInputs", "threadInputs.messageId", "runs.seedInputId")
    .innerJoin("messages", "messages.id", "runs.seedInputId")
    .select(["messages.sequence", "runs.runOrdinal"])
    .where("runs.threadId", "=", run.threadId)
    .where(sql<boolean>`not ${rewoundMessageSql()}`)
    .where("runs.runOrdinal", "<=", run.runOrdinal)
    .where("runs.reportContext", "is not", null)
    .where("threadInputs.freshContext", "=", true)
    .orderBy("runs.runOrdinal", "desc")
    .limit(1)
    .executeTakeFirst();
  return boundary ?? null;
}

/**
 * Whether a message belongs to the conversation since a clear. Waiting messages can be reordered,
 * so one sent after the clear may have run before it: a Run's messages follow their Run.
 */
export function sinceClear(boundary: FreshContextBoundary) {
  return sql<boolean>`coalesce(
    (select ran.run_ordinal >= ${boundary.runOrdinal} from runs ran where ran.id = messages.run_id),
    messages.sequence >= ${boundary.sequence})`;
}

/**
 * Computes the bounded portable conversation history for a Run starting on a
 * fresh provider session (no prior native conversation in this session), or on
 * an earlier one that missed the Runs after `afterRunOrdinal`.
 */
export async function computeFreshSessionInitialContext(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly threadId: ThreadId;
    readonly seedSequence: string;
    /** The Run it is for: what earlier Runs said counts, in whatever order it was sent. */
    readonly runOrdinal: number;
    readonly boundary: FreshContextBoundary | null;
    /** The last Run a session that goes on already knows; it gets only what came after. */
    readonly afterRunOrdinal?: number | undefined;
  },
): Promise<ComputedFreshSessionInitialContext | null> {
  if (BigInt(input.seedSequence) <= 0n) return null;
  const after = input.afterRunOrdinal;
  const history = database
    .selectFrom("messages")
    .leftJoin("threadInputs", "threadInputs.messageId", "messages.id")
    .where("messages.threadId", "=", input.threadId)
    .where(keptMessageSql())
    .where("messages.published", "=", true)
    .where(
      sql<boolean>`coalesce(
        (select ran.run_ordinal < ${input.runOrdinal} from runs ran where ran.id = messages.run_id),
        messages.sequence < ${input.seedSequence})`,
    )
    .$if(input.boundary !== null, (query) => query.where(sinceClear(input.boundary!)))
    .$if(after !== undefined, (query) =>
      query.where((eb) =>
        eb.exists(
          eb
            .selectFrom("runs as ran")
            .select("ran.id")
            .whereRef("ran.id", "=", "messages.runId")
            .where("ran.runOrdinal", ">", after!),
        ),
      ),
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
  const opening =
    safeCount(total.count) > candidates.length
      ? await history
          .selectAll("messages")
          .where(sql<boolean>`messages.author->>'kind' = 'human'`)
          .orderBy("messages.sequence")
          .executeTakeFirst()
      : undefined;
  if (opening && !candidates.some((row) => row.id === opening.id)) candidates.push(opening);
  const runs = database
    .selectFrom("runs")
    .innerJoin("messages", "messages.id", "runs.seedInputId")
    .where("runs.threadId", "=", input.threadId)
    .where(sql<boolean>`not ${rewoundMessageSql()}`)
    // A steered message can cut through a Run whose seed survived. Its later tools
    // and failure don't belong to the conversation that remains.
    .where(
      sql<boolean>`not exists (select 1 from thread_inputs cut
      join messages m on m.id=cut.message_id
      where cut.run_id=runs.id and cut.state='delivered' and cut.policy='steer' and not m.published)`,
    )
    .where("runs.runOrdinal", "<", input.runOrdinal)
    .$if(input.boundary !== null, (query) =>
      query.where("runs.runOrdinal", ">=", input.boundary!.runOrdinal),
    )
    .$if(after !== undefined, (query) => query.where("runs.runOrdinal", ">", after!));
  const outcomes = runs
    .innerJoin("toolCalls", "toolCalls.runId", "runs.id")
    .where("toolCalls.threadId", "=", input.threadId)
    .where("toolCalls.status", "=", "completed")
    .where(sql<boolean>`(step->>'kind' in ('command','edit') or is_error)`);
  const count = await outcomes
    .select(({ fn }) => fn.countAll<string>().as("total"))
    .executeTakeFirstOrThrow();
  // Keep the sort and count narrow. Large arguments and outputs are read only for the shortlist.
  const latest = outcomes
    .select(["toolCalls.id", "messages.sequence", "runs.createdAt"])
    .orderBy("toolCalls.completedAt", "desc")
    .orderBy("toolCalls.id", "desc");
  const recent = database.selectFrom(latest.limit(runHistoryMaxMessages).as("recent")).selectAll();
  const chosen =
    safeCount(count.total) > runHistoryMaxMessages
      ? recent.union(
          database
            .selectFrom(
              latest
                .where(sql<boolean>`step->>'kind'='edit' and not is_error`)
                .limit(1)
                .as("lastEdit"),
            )
            .selectAll(),
        )
      : recent;
  const calls = safeCount(count.total)
    ? await database
        .selectFrom(chosen.as("chosen"))
        .innerJoin("toolCalls", "toolCalls.id", "chosen.id")
        .select([
          "chosen.sequence",
          "chosen.createdAt",
          "toolCalls.id",
          "toolCalls.runId",
          "toolCalls.step",
          "toolCalls.arguments",
          "toolCalls.isError",
          "toolCalls.completedAt",
          sql<string>`right(coalesce(output->>'text',''), 2000)`.as("text"),
          sql<number | null>`(output->>'exitCode')::integer`.as("exitCode"),
        ])
        .orderBy("toolCalls.completedAt", "desc")
        .orderBy("toolCalls.id", "desc")
        .execute()
    : [];
  const failures = await runs
    .where("runs.failure", "is not", null)
    .select([
      "messages.sequence",
      "runs.id",
      "runs.completedAt",
      "runs.createdAt",
      sql<string>`failure->>'message'`.as("error"),
      sql<string>`count(*) over ()`.as("total"),
    ])
    .orderBy("runs.runOrdinal", "desc")
    .limit(runHistoryMaxMessages)
    .execute();
  const evidence: Message[] = [];
  for (const call of calls.reverse()) {
    const { step } = call;
    const command = step.kind === "command";
    const edited = step.kind === "edit" && !call.isError && !step.result?.declined;
    const text = command
      ? `Command: ${commandFrom(call.arguments) ?? step.target ?? "unknown"}\nExit code: ${call.exitCode ?? "unknown"}\n${call.text}`
      : edited
        ? "Changed files: " + (step.paths?.join(", ") ?? step.target ?? "unknown")
        : "Error: " + (step.result?.error ?? (call.isError ? call.text : "Edit declined"));
    evidence.push({
      author: {
        kind: "platform",
        cause: command ? "command" : edited ? "file-change" : "error",
        referenceId: call.id,
      },
      id: createId("message"),
      kind: "continuation",
      threadId: input.threadId,
      runId: call.runId,
      sequence: SequenceSchema.parse(call.sequence),
      createdAt: (call.completedAt ?? call.createdAt).toISOString(),
      content: [{ type: "text", text }],
    });
  }
  for (const failure of failures.reverse())
    evidence.push({
      author: { kind: "platform", cause: "error", referenceId: failure.id },
      id: createId("message"),
      kind: "continuation",
      threadId: input.threadId,
      runId: failure.id,
      sequence: SequenceSchema.parse(failure.sequence),
      createdAt: (failure.completedAt ?? failure.createdAt).toISOString(),
      content: [{ type: "text", text: "Error: " + failure.error }],
    });
  const messages = candidates.reverse().map((row) => messageFromRow(row));
  // Keep the transcript in sequence order even when the person reordered waiting messages.
  const ordered: Message[] = [];
  evidence.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  for (const message of messages) {
    while (evidence.length && evidence[0]!.createdAt < message.createdAt)
      ordered.push(evidence.shift()!);
    ordered.push(message);
  }
  ordered.push(...evidence);
  const selected = continuationHistory(
    ordered,
    runHistoryMaxSerializedBytes - 2,
    (message) => Buffer.byteLength(JSON.stringify(message), "utf8"),
    runHistoryMaxMessages,
  );
  const originalIds = new Set(messages.map((message) => message.id));
  const activity = selected.filter((message) => !originalIds.has(message.id));
  return {
    messageIds: selected.map((message) => message.id),
    ...(activity.length ? { activity } : {}),
    omittedCount:
      safeCount(total.count) +
      safeCount(count.total) +
      safeCount(failures[0]?.total ?? 0) -
      selected.length,
    throughSequence: (BigInt(input.seedSequence) - 1n).toString(),
  };
}
