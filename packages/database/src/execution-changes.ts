import { projectThreadState, publishRunQueue } from "./thread-status.js";
import { refreshInputQueue } from "./waiting-inputs.js";
import { utf8ByteLength, utf8Prefix, type RunId, type ThreadId } from "@opensteer/core";
import { sql, type Insertable, type Selectable, type Kysely, type InferResult } from "kysely";
import type {
  ExecutionRunChange,
  PersonalMutation,
  PersonalMutationTransaction,
} from "./personal-mutation.js";
import { itemColumns, itemView, type NodeFacts } from "./personal-sync-store.js";
import { runUsageFromRow } from "./thread-row-mappers.js";
import type { DatabaseSchema } from "./schema.js";
import {
  transcriptReturnId,
  type TranscriptPreview,
  type TranscriptItemTable,
} from "./personal-state-schema.js";
import type { MessageTextFacts } from "./transcript-store.js";
import type { TranscriptMessageRefs } from "@opensteer/protocol/transcript";

export async function updateExecutionThread(
  tx: PersonalMutationTransaction,
  threadId: ThreadId,
  now: Date,
) {
  await projectThreadState(tx, threadId, now);
  await publishRunQueue(tx, threadId);
}

export type TranscriptRunRow = InferResult<ReturnType<typeof transcriptRuns>>[number];

export const transcriptRunColumns = [
  "id",
  "threadId",
  "harnessInstanceId",
  sql<
    import("@opensteer/protocol/transcript").RunExecutionChange | null
  >`report_context -> 'executionChange'`.as("executionChange"),
  sql<
    number | null
  >`case when initial_context ->> 'finalized' = 'true' then jsonb_array_length(initial_context -> 'messageIds') - coalesce(jsonb_array_length(initial_context -> 'activity'), 0) end`.as(
    "carriedMessages",
  ),
  "status",
  "createdAt",
  "completedAt",
  "terminalReplyMessageId",
  transcriptReturnId.as("returnForAssignmentId"),
  "failure",
  "interruptedCause",
  "stopConfirmedAt",
  "providerRetry",
  "maintenance",
  "phase",
  "personWaited",
  "finishIntent",
  "inputTokens",
  "outputTokens",
  "cachedInputTokens",
  "cacheWriteTokens",
  "reasoningTokens",
  "costUsd",
  sql<number | null>`(
        select ordinal from run_attempts
        where run_id = runs.id and status = 'current'
        limit 1
      )`.as("attempt"),
  sql<boolean>`exists(
        select 1 from run_attempts
        where run_id = runs.id and status = 'current' and working_at is not null
      )`.as("attemptWorking"),
] as const;

export function transcriptRuns(database: Kysely<DatabaseSchema>) {
  return database.selectFrom("runs").select(transcriptRunColumns);
}

export function describeTranscriptRun(
  run: InferResult<ReturnType<typeof transcriptRuns>>[number],
): TranscriptPreview {
  const active = run.completedAt === null;
  const status =
    active && run.finishIntent
      ? "finishing"
      : active && run.phase === "background"
        ? "background"
        : active && run.status === "starting" && run.attemptWorking
          ? "running"
          : run.status;
  const usage = runUsageFromRow(run);
  const view = {
    status,
    personWaited: run.personWaited,
    ...(run.executionChange
      ? {
          executionChange:
            run.executionChange.kind === "handoff" && run.carriedMessages != null
              ? { ...run.executionChange, messageCount: run.carriedMessages }
              : run.executionChange,
        }
      : {}),
    ...(run.attempt != null && run.attempt > 1 ? { attempt: run.attempt } : {}),
    ...(run.completedAt ? { endedAt: run.completedAt.toISOString() } : {}),
    ...(run.stopConfirmedAt ? { stopConfirmedAt: run.stopConfirmedAt.toISOString() } : {}),
    ...(run.interruptedCause ? { interruptedCause: run.interruptedCause } : {}),
    // A known null saves a lookup when paging older transcripts.
    returnForAssignmentId: run.returnForAssignmentId,
    ...(run.terminalReplyMessageId ? { replyMessageId: run.terminalReplyMessageId } : {}),
    ...(usage ? { usage } : {}),
    ...(run.failure
      ? {
          failure: {
            ...run.failure,
            message: utf8Prefix(run.failure.message, 512),
            ...(run.failure.ownerMessage !== undefined
              ? { ownerMessage: utf8Prefix(run.failure.ownerMessage, 512) }
              : {}),
          },
        }
      : {}),
    harnessInstanceId: run.harnessInstanceId,
    ...(active && !run.finishIntent && run.providerRetry?.status === "retrying"
      ? {
          retry: {
            ...run.providerRetry,
            message: utf8Prefix(run.providerRetry.message, 256),
          },
        }
      : {}),
  };
  while (utf8ByteLength(JSON.stringify(view)) > 1_920) {
    if (view.failure?.ownerMessage) {
      view.failure.ownerMessage = utf8Prefix(
        view.failure.ownerMessage,
        Math.floor(utf8ByteLength(view.failure.ownerMessage) / 2),
      );
    } else if (view.failure?.message) {
      view.failure.message = utf8Prefix(
        view.failure.message,
        Math.floor(utf8ByteLength(view.failure.message) / 2),
      );
    } else if (view.retry?.message) {
      view.retry.message = utf8Prefix(
        view.retry.message,
        Math.floor(utf8ByteLength(view.retry.message) / 2),
      );
    } else {
      if (view.failure) view.failure.code = utf8Prefix(view.failure.code, 128);
      break;
    }
  }
  return view;
}

export async function publishTranscriptRun(
  tx: PersonalMutationTransaction,
  mutation: PersonalMutation,
  runId: RunId,
  preloadedRun?: TranscriptRunRow,
) {
  const run =
    preloadedRun ?? (await transcriptRuns(tx).where("id", "=", runId).executeTakeFirstOrThrow());
  if (run.maintenance) return;
  await writeExecutionItem(tx, mutation, {
    id: `run:${run.id}`,
    kind: "run",
    runId: run.id,
    threadId: run.threadId,
    nodeId: null,
    attemptId: null,
    createdAt: run.createdAt,
    visible: true,
    isTurnStart: false,
    view: describeTranscriptRun(run),
  });
}

export async function recordExecutionRunChange(
  tx: PersonalMutationTransaction,
  mutation: PersonalMutation,
  input: ExecutionRunChange,
) {
  if (input.transition === "usage-limit") {
    const run = await tx
      .updateTable("runs")
      .set({ revision: mutation.sequence })
      .where("id", "=", input.runId)
      .returning("environmentId")
      .executeTakeFirstOrThrow();
    await publishRunQueue(tx, input.threadId);
    mutation.react({ type: "runChanged", environmentId: run.environmentId, ...input });
    return;
  }
  const run = await tx
    .updateTable("runs")
    .set({ revision: mutation.sequence })
    .where("id", "=", input.runId)
    .returning(["environmentId", ...transcriptRunColumns])
    .executeTakeFirstOrThrow();
  mutation.ownWorkChanged(input.threadId);
  await publishTranscriptRun(tx, mutation, input.runId, run);
  await publishRunQueue(tx, input.threadId);
  mutation.react({ type: "runChanged", environmentId: run.environmentId, ...input });
}

/** `fresh` carries the position a caller reserved for an item whose source row it just inserted. */
export async function writeExecutionItem(
  tx: PersonalMutationTransaction,
  mutation: PersonalMutation,
  item: Omit<Insertable<TranscriptItemTable>, "position" | "revision">,
  fresh?: { readonly position: string | null },
  /** A node's card draws its node's facts. */
  node?: NodeFacts,
  /** Inline prose facts for a message item, already in memory on the write path. */
  messageText?: MessageTextFacts,
) {
  const old = fresh
    ? undefined
    : (mutation.transcriptPlacement(item.id) ??
      (await tx
        .selectFrom("transcriptItems")
        .select(["position", "nodeId", "visible"])
        .where("id", "=", item.id)
        .executeTakeFirst()));
  let position = fresh?.position ?? old?.position ?? null;
  if (item.visible && position === null) {
    const thread = await tx
      .updateTable("threads")
      .set({
        nextTranscriptPosition: sql<string>`next_transcript_position + 1`,
        revision: mutation.sequence,
      })
      .where("id", "=", item.threadId)
      .returning("nextTranscriptPosition")
      .executeTakeFirstOrThrow();
    position = thread.nextTranscriptPosition;
  }
  const { body, refs, ...fields } = item;
  const ownedRefs =
    refs === undefined
      ? {}
      : { refs: refs === null ? null : sql<TranscriptMessageRefs>`${JSON.stringify(refs)}::jsonb` };
  const ownedBody =
    body === undefined
      ? {}
      : {
          body: sql<
            string | import("./personal-state-schema.js").PlaceView | null
          >`${JSON.stringify(body)}::jsonb`,
        };
  if (old?.visible && (!item.visible || old.nodeId !== item.nodeId)) {
    mutation.change({
      scopeKey: old.nodeId ? `node:${old.nodeId}` : `thread:${item.threadId}`,
      entityKind: "item",
      entityId: item.id,
      operation: "remove",
    });
  }
  mutation.stageTranscript(
    item.id,
    {
      position,
      nodeId: item.nodeId ?? null,
      visible: item.visible,
      isTurnStart: item.isTurnStart,
    },
    async () => {
      const card = await tx
        .insertInto("transcriptItems")
        .values({ ...fields, ...ownedBody, ...ownedRefs, position, revision: mutation.sequence })
        .onConflict((conflict) =>
          conflict.column("id").doUpdateSet({
            nodeId: item.nodeId,
            runId: item.runId,
            isTurnStart: item.isTurnStart,
            view: item.view,
            visible: item.visible,
            position,
            ...ownedBody,
            ...ownedRefs,
            revision: mutation.sequence,
          }),
        )
        // A card draws from its view; only a place also draws from its bounded body.
        .returning([
          ...itemColumns.filter((column) => column !== "pluginId"),
          "visible",
          sql<TranscriptItemTable["body"]>`case when kind = 'place' then body end`.as("body"),
        ])
        .executeTakeFirstOrThrow();
      const scopeKey = card.nodeId
        ? (`node:${card.nodeId}` as const)
        : (`thread:${card.threadId}` as const);
      if (card.visible) {
        const nodeMessageText =
          card.kind === "node-message" && typeof body === "string" ? body : undefined;
        mutation.change(
          { scopeKey, entityKind: "item", entityId: card.id, operation: "upsert" },
          () =>
            itemView({
              ...card,
              pluginId: null,
              ...(node ? { node } : {}),
              ...(messageText ? { messageText } : {}),
              ...(nodeMessageText !== undefined ? { nodeMessageText } : {}),
            }),
        );
      }
    },
  );
}

export async function publishExecutionInput(
  tx: PersonalMutationTransaction,
  input: Pick<
    Selectable<import("./schema.js").DatabaseSchema["threadInputs"]>,
    "threadId" | "messageId"
  >,
  options?: { readonly skipProject?: boolean },
) {
  await refreshInputQueue(tx, input.threadId, input.messageId, options);
}
