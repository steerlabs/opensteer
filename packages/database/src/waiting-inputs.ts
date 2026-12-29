import { claimMessageAttachments } from "./attachment-store.js";
import { filesOnlyIn, keepFiles } from "./withdrawn-files.js";
import { syncTranscriptMessage } from "./message-visibility.js";
import { projectThreadState, publishThreadSummary } from "./thread-status.js";
import { commitPersonalMutation } from "./personal-mutation.js";
import {
  ContentPartSchema,
  MessageAuthorSchema,
  MessageContentSchema,
  MessageEditSchema,
  MessageViewSchema,
  MessageRevisionViewSchema,
  OpensteerError,
  createId,
  nonTerminalRunStatuses,
  threadInputEditLeaseMs,
  type AuthSessionId,
  type MessageId,
  type ThreadId,
  type UserId,
  type ThreadInputEditLeaseView,
} from "@opensteer/core";
import { messageRevisionsPageSize } from "@opensteer/protocol";
import { type Kysely, type Transaction, type Selectable } from "kysely";
import type { DatabaseSchema, ThreadRow, ThreadInputTable, MessageTable } from "./schema.js";
import {
  executionDate,
  isOfflineSettlement,
  withPersonalReadTransaction,
} from "./personal-transaction.js";
import { requirePersonalOwner } from "./personal-settings-store.js";
import { assertPersonMayContinue } from "./resource-access.js";
import {
  lockThreadRow,
  lockCommandIdempotency,
  jsonValue,
  idempotencyConflict,
} from "./store-primitives.js";
import { lockRunProjectionRows } from "./run-projection-locks.js";
import { messageViewFromRow } from "./thread-row-mappers.js";
import {
  ensureQueuedRun,
  deliverConversationInputsInTransaction,
  assertThreadInputCapacity,
  validateAttachmentRoute,
} from "./thread-inbox.js";
import { isDeepStrictEqual } from "node:util";

// An older Home paused even an empty queue when a neighbouring task
// retired its engine. Repair only that last outcome, never a person's
// Stop, a queued Run held after a restore, or an unconfirmed stop.
export function queuesPausedByRetiredEngine(database: Kysely<DatabaseSchema>) {
  return database
    .selectFrom("threads")
    .select("id as threadId")
    .where("inputQueuePaused", "=", true)
    .where("inputQueuePausedBy", "is", null)
    .where("removedAt", "is", null)
    .where("doneAt", "is", null)
    .where("status", "!=", "archived")
    .where("unconfirmedStopRunId", "is", null)
    .where(({ eb, selectFrom }) =>
      eb(
        selectFrom("runs")
          .select("interruptedCause")
          .whereRef("threadId", "=", "threads.id")
          .orderBy("runOrdinal", "desc")
          .limit(1),
        "=",
        "engine-retired",
      ),
    );
}

type InputRow = Selectable<ThreadInputTable>;
export const clearInputLease = {
  editLeaseId: null,
  editLeaseSessionId: null,
  editLeaseDeviceLabel: null,
  editLeaseExpiresAt: null,
} as const;

export function liveInputLease(
  database: Kysely<DatabaseSchema>,
  row: InputRow,
): ThreadInputEditLeaseView | null {
  return row.editLeaseId &&
    row.editLeaseExpiresAt &&
    row.editLeaseDeviceLabel &&
    row.editLeaseExpiresAt > executionDate(database)
    ? {
        leaseId: row.editLeaseId,
        deviceLabel: row.editLeaseDeviceLabel,
        expiresAt: row.editLeaseExpiresAt.toISOString(),
      }
    : null;
}

export function assertInputLease(
  database: Kysely<DatabaseSchema>,
  row: InputRow,
  leaseId?: string,
  sessionId?: AuthSessionId,
) {
  const lease = liveInputLease(database, row);
  if (lease && (lease.leaseId !== leaseId || row.editLeaseSessionId !== sessionId))
    throw new OpensteerError({
      code: "conflict",
      message: `Being edited on ${lease.deviceLabel}. Release that edit lease first.`,
    });
}

export async function inputLeaseBarrier(
  transaction: Transaction<DatabaseSchema>,
  threadId: ThreadId,
  queueRank: string,
): Promise<boolean> {
  return Boolean(
    await transaction
      .selectFrom("threadInputs")
      .select("messageId")
      .where("threadId", "=", threadId)
      .where("state", "=", "pending")
      .where("queueRank", "<=", queueRank)
      .where("editLeaseExpiresAt", ">", executionDate(transaction))
      .limit(1)
      .executeTakeFirst(),
  );
}

export async function lockInputQueueProjection(
  transaction: Transaction<DatabaseSchema>,
  threadId: ThreadId,
  inputMessageIds?: readonly MessageId[],
  attachmentIds: readonly string[] = [],
): Promise<ThreadRow> {
  const runs = await transaction
    .selectFrom("runs")
    .select("id")
    .where("threadId", "=", threadId)
    .where("status", "in", nonTerminalRunStatuses)
    .orderBy("id")
    .forNoKeyUpdate()
    .execute();
  await lockThreadRow(transaction, threadId);
  await lockRunProjectionRows(transaction, {
    attachmentIds,
    threadIds: [threadId],
    runIds: runs.map((row) => row.id),
    ...(inputMessageIds ? { inputMessageIds } : {}),
  });
  return transaction
    .selectFrom("threads")
    .selectAll()
    .where("id", "=", threadId)
    .executeTakeFirstOrThrow(
      () => new OpensteerError({ code: "not_found", message: "Task not found" }),
    );
}

/** Callers hold the full Run/Thread projection prefix before changing an input. */
export async function advanceThreadQueue(
  transaction: Transaction<DatabaseSchema>,
  thread: ThreadRow,
) {
  await ensureQueuedRun(transaction, thread);
  const active = await transaction
    .selectFrom("runs")
    .select("id")
    .where("threadId", "=", thread.id)
    .where("status", "=", "running")
    .executeTakeFirst();
  const handed = active
    ? await deliverConversationInputsInTransaction(transaction, active.id)
    : { revokedGrants: [] };
  return { revokedGrants: handed.revokedGrants };
}

export async function refreshInputQueue(
  tx: Transaction<DatabaseSchema>,
  threadId: ThreadId,
  messageId?: MessageId,
  options?: { readonly deferProjection?: boolean; readonly skipProject?: boolean },
): Promise<void> {
  if (isOfflineSettlement(tx)) return;
  await commitPersonalMutation(tx, async (tx, mutation) => {
    mutation.touchThread(threadId);
    if (messageId && !options?.deferProjection) await syncTranscriptMessage(tx, messageId);
    // The revision is this commit's head, so one update per task per commit is enough.
    mutation.deferQueue(threadId, messageId ? [messageId] : []);
    if (mutation.firstInputQueueChange(threadId))
      await tx
        .updateTable("threads")
        .set({ inputQueueRevision: mutation.sequence, revision: mutation.sequence })
        .where("id", "=", threadId)
        .execute();
    await publishThreadSummary(tx, threadId);
    if (!options?.deferProjection && !options?.skipProject) await projectThreadState(tx, threadId);
  });
}

export async function inputEditEligibility(
  transaction: Transaction<DatabaseSchema>,
  thread: ThreadRow,
  row: InputRow,
  message: Pick<Selectable<MessageTable>, "kind" | "author">,
  requestedBy: UserId,
  /** Whether the message seeds an unfinished Run, when the caller already read it for a queue. */
  seedsActiveRun?: boolean,
): Promise<boolean> {
  if (
    thread.createdBy !== requestedBy ||
    row.policy !== "queue" ||
    row.state !== "pending" ||
    row.steerCommandId ||
    message.kind !== "input"
  )
    return false;
  if (
    seedsActiveRun ??
    (await transaction
      .selectFrom("runs")
      .select("id")
      .where("seedInputId", "=", row.messageId)
      .where("status", "in", nonTerminalRunStatuses)
      .limit(1)
      .executeTakeFirst())
  )
    return false;
  return (
    message.author.kind === "human" &&
    message.author.userId === requestedBy &&
    row.requestedBy === requestedBy &&
    ["user-session", "connection"].includes(String(row.authoritySource.kind))
  );
}

export interface WaitingInputIdentity {
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  readonly requestedBy: UserId;
  readonly sessionId: AuthSessionId;
  readonly deviceLabel: string;
}

async function editable(
  transaction: Transaction<DatabaseSchema>,
  input: WaitingInputIdentity,
  attachmentIds: readonly string[] = [],
) {
  await requirePersonalOwner(transaction, input.requestedBy);
  const thread = await lockInputQueueProjection(
    transaction,
    input.threadId,
    undefined,
    attachmentIds,
  );
  await assertPersonMayContinue(transaction, input.requestedBy, thread.originConnectionId);
  const row = await transaction
    .selectFrom("threadInputs")
    .selectAll()
    .where("threadId", "=", input.threadId)
    .where("messageId", "=", input.messageId)
    .executeTakeFirst();
  const message = await transaction
    .selectFrom("messages")
    .selectAll()
    .where("threadId", "=", input.threadId)
    .where("id", "=", input.messageId)
    .executeTakeFirst();
  if (
    !row ||
    !message ||
    !(await inputEditEligibility(transaction, thread, row, message, input.requestedBy))
  )
    throw new OpensteerError({
      code: "conflict",
      message: "This input is no longer editable or its approval is being completed.",
    });
  return { thread, row, message };
}

export function takeThreadInputLease(
  database: Kysely<DatabaseSchema>,
  input: WaitingInputIdentity & { readonly leaseId: string; readonly takeOver: boolean },
) {
  return commitPersonalMutation(database, async (transaction, mutation) => {
    const files = await filesOnlyIn(transaction, input.messageId);
    const { thread, row, message } = await editable(transaction, input, files);
    const live = liveInputLease(transaction, row);
    if (
      live &&
      (live.leaseId !== input.leaseId || row.editLeaseSessionId !== input.sessionId) &&
      !input.takeOver
    )
      assertInputLease(transaction, row, input.leaseId, input.sessionId);
    // The device may keep them in a draft from now on, also once it gives the lease back.
    await keepFiles(transaction, files);
    const lease = {
      leaseId: input.leaseId,
      deviceLabel: input.deviceLabel,
      expiresAt: new Date(
        executionDate(transaction).getTime() + threadInputEditLeaseMs,
      ).toISOString(),
    };
    await transaction
      .updateTable("threadInputs")
      .set({
        editLeaseId: lease.leaseId,
        editLeaseSessionId: input.sessionId,
        editLeaseDeviceLabel: lease.deviceLabel,
        editLeaseExpiresAt: new Date(lease.expiresAt),
      })
      .where("messageId", "=", row.messageId)
      .execute();
    mutation.react({ type: "deadlinesChanged" });
    await refreshInputQueue(transaction, thread.id);
    return { lease, revision: message.revision };
  });
}

export function renewThreadInputLease(
  database: Kysely<DatabaseSchema>,
  input: WaitingInputIdentity & { readonly leaseId: string },
) {
  return commitPersonalMutation(database, async (transaction, mutation) => {
    const { thread, row } = await editable(transaction, input);
    if (!liveInputLease(transaction, row))
      throw new OpensteerError({ code: "conflict", message: "The edit lease expired." });
    assertInputLease(transaction, row, input.leaseId, input.sessionId);
    const expiresAt = new Date(executionDate(transaction).getTime() + threadInputEditLeaseMs);
    const saved = await transaction
      .updateTable("threadInputs")
      .set({ editLeaseExpiresAt: expiresAt })
      .where("messageId", "=", row.messageId)
      .returningAll()
      .executeTakeFirstOrThrow();
    mutation.react({ type: "deadlinesChanged" });
    await refreshInputQueue(transaction, thread.id);
    return { lease: liveInputLease(transaction, saved)! };
  });
}

export function releaseThreadInputLease(
  database: Kysely<DatabaseSchema>,
  input: WaitingInputIdentity & { readonly leaseId?: string },
) {
  return commitPersonalMutation(database, async (transaction, mutation) => {
    await requirePersonalOwner(transaction, input.requestedBy);
    const thread = await lockInputQueueProjection(transaction, input.threadId);
    const row = await transaction
      .selectFrom("threadInputs")
      .selectAll()
      .where("threadId", "=", input.threadId)
      .where("messageId", "=", input.messageId)
      .executeTakeFirst();
    if (
      !row ||
      !row.editLeaseId ||
      (input.leaseId &&
        (row.editLeaseId !== input.leaseId || row.editLeaseSessionId !== input.sessionId))
    )
      return { revokedGrants: [] };
    await transaction
      .updateTable("threadInputs")
      .set(clearInputLease)
      .where("messageId", "=", row.messageId)
      .execute();
    mutation.react({ type: "deadlinesChanged" });
    await refreshInputQueue(transaction, thread.id);
    const advanced = await advanceThreadQueue(transaction, thread);
    return { ...advanced };
  });
}

export function editThreadInput(
  database: Kysely<DatabaseSchema>,
  input: WaitingInputIdentity & {
    readonly leaseId?: string | undefined;
    readonly expectedRevision: number;
    readonly content: readonly unknown[];
    readonly validateNewAttachmentInput?: import("./thread-store.js").EnqueueThreadInputRequest["validateNewAttachmentInput"];
    readonly idempotencyKey: string;
  },
) {
  return commitPersonalMutation(database, async (transaction, mutation) => {
    await requirePersonalOwner(transaction, input.requestedBy);
    await lockCommandIdempotency(transaction, input.requestedBy, input.idempotencyKey);
    const request = {
      threadId: input.threadId,
      messageId: input.messageId,
      content: input.content,
      expectedRevision: input.expectedRevision,
      ...(input.leaseId ? { leaseId: input.leaseId } : {}),
    };
    const receipt = await transaction
      .selectFrom("commands")
      .selectAll()
      .where("requestedBy", "=", input.requestedBy)
      .where("idempotencyKey", "=", input.idempotencyKey)
      .executeTakeFirst();
    if (receipt) {
      const payload = receipt.payload as Record<string, unknown>;
      if (receipt.type !== "thread.input.edit" || !isDeepStrictEqual(payload.request, request))
        throw idempotencyConflict(input.idempotencyKey);
      return {
        message: MessageViewSchema.parse(payload.message),
        edit: MessageEditSchema.parse(payload.edit),
        revokedGrants: [],
      };
    }
    const content = MessageContentSchema.parse(input.content);
    const { thread, row, message } = await editable(
      transaction,
      input,
      content.flatMap((part) => (part.type === "artifact" ? [part.artifactId] : [])),
    );
    if (content.some((part) => part.type === "artifact"))
      await validateAttachmentRoute(
        transaction,
        { ...thread, ...row.execution },
        false,
        input.validateNewAttachmentInput,
      );
    await claimMessageAttachments(transaction, {
      content,
      messageId: input.messageId,
      requestedBy: input.requestedBy,
      threadId: input.threadId,
      source: { kind: "human" },
    });
    assertInputLease(transaction, row, input.leaseId, input.sessionId);
    if (message.revision !== input.expectedRevision)
      throw new OpensteerError({
        code: "conflict",
        message: "This message changed on another device.",
      });
    const remaining = ContentPartSchema.array()
      .parse(message.content)
      .filter((part) => part.type !== "text");
    for (const part of content.filter((part) => part.type !== "text" && part.type !== "artifact")) {
      const index = remaining.findIndex((original) => isDeepStrictEqual(original, part));
      if (index < 0)
        throw new OpensteerError({
          code: "bad_request",
          message: "An edit may only keep or remove existing places.",
        });
      remaining.splice(index, 1);
    }
    await assertThreadInputCapacity(
      transaction,
      thread.id,
      Buffer.byteLength(JSON.stringify(content)),
      "queue",
      message.id,
    );
    const now = executionDate(transaction);
    const principal = await transaction
      .selectFrom("principals")
      .select(["id", "displayName"])
      .where("kind", "=", "user")
      .where("userId", "=", input.requestedBy)
      .executeTakeFirstOrThrow();
    const author = MessageAuthorSchema.parse({
      kind: "human",
      userId: input.requestedBy,
      principalId: principal.id,
      displayName: principal.displayName,
    });
    if (message.revision === 0)
      await transaction
        .insertInto("messageRevisions")
        .values({
          messageId: message.id,
          revision: 0,
          content: jsonValue(message.content),
          author: jsonValue(message.author),
          deviceLabel: null,
          createdAt: message.createdAt,
        })
        .execute();
    await transaction
      .insertInto("messageRevisions")
      .values({
        messageId: message.id,
        revision: message.revision + 1,
        content: jsonValue(content),
        author: jsonValue(author),
        deviceLabel: input.deviceLabel,
        createdAt: now,
      })
      .execute();
    const updated = await transaction
      .updateTable("messages")
      .set({ content: jsonValue(content), revision: message.revision + 1, editedAt: now })
      .where("id", "=", message.id)
      .returningAll()
      .executeTakeFirstOrThrow();
    await transaction
      .updateTable("threadInputs")
      .set({ ...clearInputLease, updatedAt: now })
      .where("messageId", "=", message.id)
      .returningAll()
      .executeTakeFirstOrThrow();
    if (row.editLeaseExpiresAt) mutation.react({ type: "deadlinesChanged" });
    const view = messageViewFromRow(updated);
    const edit = view.edit!;
    await transaction
      .insertInto("commands")
      .values({
        id: createId("command"),
        type: "thread.input.edit",
        requestedBy: input.requestedBy,
        idempotencyKey: input.idempotencyKey,
        threadId: thread.id,
        runId: null,
        environmentId: thread.environmentId,
        actorPrincipalId: row.actorPrincipalId,
        authoritySource: jsonValue({ kind: "user-session", userId: input.requestedBy }),
        dispatcherId: null,
        status: "succeeded",
        lastError: null,
        payload: jsonValue({ request, message: view, edit }),
      })
      .execute();
    await refreshInputQueue(transaction, thread.id, updated.id);
    await refreshInputQueue(transaction, thread.id);
    const advanced = await advanceThreadQueue(transaction, thread);
    return { message: view, edit, ...advanced };
  });
}

export function listMessageRevisions(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly threadId: ThreadId;
    readonly messageId: MessageId;
    readonly requestedBy: UserId;
    readonly before?: number | undefined;
    readonly expectedRevision?: number | undefined;
    readonly leaseId?: string | undefined;
    readonly sessionId?: AuthSessionId | undefined;
  },
) {
  return withPersonalReadTransaction(database, async (transaction) => {
    await requirePersonalOwner(transaction, input.requestedBy);
    const message = await transaction
      .selectFrom("messages")
      .selectAll()
      .where("threadId", "=", input.threadId)
      .where("id", "=", input.messageId)
      .executeTakeFirst();
    if (!message) throw new OpensteerError({ code: "not_found", message: "Message not found" });
    if (input.expectedRevision !== undefined) {
      if (input.before !== undefined || message.revision !== input.expectedRevision)
        throw new OpensteerError({
          code: "conflict",
          message: "This message changed on another device.",
        });
      const thread = await transaction
        .selectFrom("threads")
        .selectAll()
        .where("id", "=", input.threadId)
        .where("removedAt", "is", null)
        .executeTakeFirst();
      const queued = await transaction
        .selectFrom("threadInputs")
        .selectAll()
        .where("threadId", "=", input.threadId)
        .where("messageId", "=", message.id)
        .executeTakeFirst();
      if (
        !thread ||
        !queued ||
        !(await inputEditEligibility(transaction, thread, queued, message, input.requestedBy))
      )
        throw new OpensteerError({
          code: "conflict",
          message: "This input is no longer editable.",
        });
      assertInputLease(transaction, queued, input.leaseId, input.sessionId);
      return {
        revisions: [
          MessageRevisionViewSchema.parse({
            revision: message.revision,
            content: message.content,
            author: message.author,
            deviceLabel: null,
            createdAt: (message.editedAt ?? message.createdAt).toISOString(),
          }),
        ],
        hasMore: false,
      };
    }
    if (!message.published)
      throw new OpensteerError({ code: "not_found", message: "Message not found" });
    const rows = await transaction
      .selectFrom("messageRevisions")
      .selectAll()
      .where("messageId", "=", input.messageId)
      .$if(input.before !== undefined, (q) => q.where("revision", "<", input.before!))
      .orderBy("revision", "desc")
      .limit(messageRevisionsPageSize + 1)
      .execute();
    const revisions = [];
    let bytes = 0;
    for (const row of rows.slice(0, messageRevisionsPageSize)) {
      const item = MessageRevisionViewSchema.parse({
        ...row,
        createdAt: row.createdAt.toISOString(),
      });
      const size = Buffer.byteLength(JSON.stringify(item));
      if (bytes + size > 2 * 1024 * 1024) break;
      bytes += size;
      revisions.push(item);
    }
    if (rows.length && !revisions.length)
      throw new OpensteerError({
        code: "resource_exhausted",
        message: "Message revision exceeds the history byte window",
      });
    return { revisions, hasMore: revisions.length < rows.length };
  });
}

export async function expireThreadInputLeases(database: Kysely<DatabaseSchema>) {
  const affected = await database
    .selectFrom("threadInputs")
    .select("threadId")
    .distinct()
    .where("editLeaseExpiresAt", "<=", executionDate(database))
    .orderBy("threadId")
    .limit(100)
    .execute();

  const revokedGrants = [];
  // One Thread whose queue fails to advance does not keep the rest waiting.
  const failures: unknown[] = [];
  for (const { threadId } of affected) {
    const result = await commitPersonalMutation(database, async (transaction) => {
      const thread = await lockInputQueueProjection(transaction, threadId);
      const expired = await transaction
        .selectFrom("threadInputs")
        .selectAll()
        .where("threadId", "=", threadId)
        .where("editLeaseExpiresAt", "<=", executionDate(transaction))
        .orderBy("messageId")
        .execute();

      for (const row of expired) {
        await transaction
          .updateTable("threadInputs")
          .set(clearInputLease)
          .where("messageId", "=", row.messageId)
          .execute();
        await refreshInputQueue(transaction, thread.id);
      }
      const advanced = await advanceThreadQueue(transaction, thread);
      return { ...advanced };
    }).catch((error: unknown) => {
      failures.push(error);
      return null;
    });
    if (result) revokedGrants.push(...result.revokedGrants);
  }
  // Failures are returned, not thrown, so the grants the committed Threads
  // revoked are still announced before the caller reports them.
  return { revokedGrants, settled: affected.length - failures.length, failures };
}
