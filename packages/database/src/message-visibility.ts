import {
  MessageContentSchema,
  nonTerminalRunStatuses,
  utf8Prefix,
  type MessageId,
  type RunId,
  type ThreadId,
} from "@opensteer/core";
import {
  commitPersonalMutation,
  type PersonalMutation,
  type PersonalMutationTransaction,
} from "./personal-mutation.js";
import { isOfflineSettlement } from "./personal-transaction.js";
import { itemView } from "./personal-sync-store.js";
import { publishThreadSummary } from "./thread-status.js";
import { messageEditFromRow } from "./thread-row-mappers.js";
import { describeTranscriptMessage } from "./transcript-store.js";
import type { TranscriptItemTable } from "./personal-state-schema.js";
import { sql, type Insertable, type RawBuilder } from "kysely";
import type { TranscriptMessageRefs } from "@opensteer/protocol/transcript";

/** A published report is visible before consumption; waiting work is not. */
export function publishedMessagePredicate(inputAlias: string): RawBuilder<boolean> {
  const field = (name: string) => sql.ref(`${inputAlias}.${name}`);
  return sql<boolean>`(${field("messageId")} is null
    or ${field("state")} = 'delivered'
    or (${field("policy")} = 'report' and ${field("state")} <> 'cancelled'))`;
}

export async function allocateTranscriptPosition(
  tx: PersonalMutationTransaction,
  threadId: ThreadId,
) {
  const thread = await tx
    .updateTable("threads")
    .set({ nextTranscriptPosition: sql<string>`next_transcript_position + 1` })
    .where("id", "=", threadId)
    .returning("nextTranscriptPosition")
    .executeTakeFirstOrThrow();
  return thread.nextTranscriptPosition;
}

export async function syncTranscriptMessage(
  tx: PersonalMutationTransaction,
  messageId: MessageId,
  placement?: { readonly runId: RunId; readonly move: boolean },
): Promise<void> {
  if (isOfflineSettlement(tx)) return;
  await commitPersonalMutation(tx, async (tx, mutation) => {
    const message = await tx
      .selectFrom("messages")
      .selectAll()
      .where("id", "=", messageId)
      .executeTakeFirstOrThrow();
    const input = await tx
      .selectFrom("threadInputs")
      .select(["policy", "state", "runId", "cancelReason"])
      .where("messageId", "=", messageId)
      .executeTakeFirst();
    const seed =
      input && input.state !== "cancelled"
        ? await tx
            .selectFrom("runs")
            .select(["id", "status", "assignmentId"])
            .where("seedInputId", "=", messageId)
            .orderBy("runOrdinal", "desc")
            .limit(1)
            .executeTakeFirst()
        : undefined;
    const prior =
      mutation.transcriptPlacement(messageId) ??
      (await tx
        .selectFrom("transcriptItems")
        .select(["visible", "position", "nodeId", "isTurnStart"])
        .where("id", "=", messageId)
        .executeTakeFirst());
    const runId = placement?.runId ?? message.runId ?? input?.runId ?? seed?.id ?? null;
    const assigned =
      runId && runId !== seed?.id
        ? await tx
            .selectFrom("runs")
            .select("assignmentId")
            .where("id", "=", runId)
            .executeTakeFirst()
        : seed;
    const edit = messageEditFromRow(message);
    const { published, visible, isTurnStart, view, refs, messageText } = describeTranscriptMessage({
      kind: message.kind,
      content: MessageContentSchema.parse(message.content),
      author: message.author,
      ...(input
        ? { policy: input.policy, state: input.state, cancelReason: input.cancelReason }
        : {}),
      ...(edit ? { edit } : {}),
      edited: message.revision > 0,
      admittedSeed: Boolean(
        seed && nonTerminalRunStatuses.some((status) => status === seed.status),
      ),
      seedInRun: runId !== null && runId === seed?.id,
      assigned: assigned?.assignmentId != null,
      direct: message.addressedToUserId !== null,
    });
    if (published !== message.published)
      await tx.updateTable("messages").set({ published }).where("id", "=", messageId).execute();

    const move = Boolean(visible && prior?.visible && placement?.move);
    const position = visible
      ? !prior?.visible || move
        ? await allocateTranscriptPosition(tx, message.threadId)
        : prior.position
      : null;
    const fields = {
      position,
      revision: mutation.sequence,
      visible,
      isTurnStart: visible && prior?.visible && !move ? prior.isTurnStart : isTurnStart,
      runId,
      view,
      refs: refs === null ? null : sql<TranscriptMessageRefs>`${JSON.stringify(refs)}::jsonb`,
    };
    const scopeKey = `thread:${message.threadId}` as const;
    mutation.stageTranscript(messageId, { ...fields, nodeId: null }, async () => {
      const item = await tx
        .insertInto("transcriptItems")
        .values({
          id: messageId,
          messageId,
          threadId: message.threadId,
          attemptId: null,
          nodeId: null,
          kind: "message",
          createdAt: message.createdAt,
          ...fields,
        })
        .onConflict((conflict) => conflict.column("id").doUpdateSet(fields))
        .returningAll()
        .executeTakeFirstOrThrow();
      if (visible)
        mutation.change(
          { scopeKey, entityKind: "item", entityId: messageId, operation: "upsert" },
          () => itemView({ ...item, messageText }),
        );
      else if (prior?.visible)
        mutation.change({ scopeKey, entityKind: "item", entityId: messageId, operation: "remove" });
    });
    if (visible && (message.kind === "assistant" || message.addressedToUserId !== null)) {
      const updated = await tx
        .updateTable("threads")
        .set({
          lastReplyMessageId: messageId,
          lastReplyPreview: utf8Prefix(view.preview ?? "", 1120),
        })
        .where("id", "=", message.threadId)
        .where(
          sql<boolean>`(last_reply_message_id is null or last_reply_message_id = ${messageId}
          or not exists (select 1 from messages where id = last_reply_message_id and sequence > ${message.sequence}::bigint))`,
        )
        .executeTakeFirst();
      if (updated.numUpdatedRows) await publishThreadSummary(tx, message.threadId);
    }
  });
}

/**
 * Moves a message to the current tail of both canonical message sequence and
 * transcript position when newer items from the same attempt landed after it
 * was claimed. Callers hold the Thread lock.
 */
export async function moveTranscriptMessageToTail(
  tx: PersonalMutationTransaction,
  threadId: ThreadId,
  messageId: MessageId,
  runId: RunId,
): Promise<void> {
  const { nextMessageSequence } = await tx
    .selectFrom("threads")
    .select("nextMessageSequence")
    .where("id", "=", threadId)
    .executeTakeFirstOrThrow();
  const current = await tx
    .selectFrom("messages")
    .select("sequence")
    .where("id", "=", messageId)
    .executeTakeFirstOrThrow();
  if (BigInt(current.sequence) !== BigInt(nextMessageSequence) - 1n) {
    await tx
      .updateTable("messages")
      .set({ sequence: nextMessageSequence })
      .where("id", "=", messageId)
      .execute();
    await tx
      .updateTable("threads")
      .set({ nextMessageSequence: sql`next_message_sequence + 1` })
      .where("id", "=", threadId)
      .execute();
  }
  await syncTranscriptMessage(tx, messageId, { runId, move: true });
}

export async function publishThreadCard(
  tx: PersonalMutationTransaction,
  mutation: PersonalMutation,
  card: Pick<
    Insertable<TranscriptItemTable>,
    "id" | "threadId" | "runId" | "kind" | "delegationId" | "pluginId" | "createdAt" | "view"
  >,
  move = false,
) {
  const old =
    mutation.transcriptPlacement(card.id) ??
    (await tx
      .selectFrom("transcriptItems")
      .select("position")
      .where("id", "=", card.id)
      .executeTakeFirst());
  const position =
    !move && old?.position ? old.position : await allocateTranscriptPosition(tx, card.threadId);
  mutation.stageTranscript(
    card.id,
    { position, visible: true, nodeId: null, isTurnStart: false },
    async () => {
      const item = await tx
        .insertInto("transcriptItems")
        .values({
          ...card,
          position,
          visible: true,
          revision: mutation.sequence,
          isTurnStart: false,
          attemptId: null,
          nodeId: null,
        })
        .onConflict((conflict) =>
          conflict.column("id").doUpdateSet({
            view: card.view,
            runId: card.runId,
            revision: mutation.sequence,
            position,
            ...(move ? { createdAt: card.createdAt } : {}),
            visible: true,
          }),
        )
        .returningAll()
        .executeTakeFirstOrThrow();
      mutation.change(
        {
          scopeKey: `thread:${card.threadId}`,
          entityKind: "item",
          entityId: card.id,
          operation: "upsert",
        },
        () => itemView(item),
      );
    },
  );
}
