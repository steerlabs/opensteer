import { assertActiveGrant, type ActiveExecutionBindingInput } from "./execution-authority.js";
import { requirePersonalOwner } from "./personal-settings-store.js";
import {
  lockPersonalSyncState,
  withPersonalReadTransaction,
  withPersonalTransaction,
} from "./personal-transaction.js";
import "./connection.js";
import { createHash, randomUUID } from "node:crypto";
import {
  attachmentMaxBytes,
  attachmentMessageMaxBytes,
  attachmentMessageMaxCount,
  attachmentPendingMaxBytes,
  attachmentUploadLifetimeMs,
  AttachmentNameSchema,
  AttachmentMediaTypeSchema,
  OpensteerError,
  type ArtifactContentPart,
  type ContentPart,
  type MessageId,
  type RequestId,
  type RunId,
  type ThreadId,
  type UserId,
} from "@opensteer/core";
import { sql, type Kysely, type Selectable, type Transaction } from "kysely";
import type { AttachmentTable, DatabaseSchema } from "./schema.js";
import "./store-primitives.js";
export type AttachmentRow = Selectable<AttachmentTable>;
export const attachmentRetainedMaxBytes = 2 * 1024 * 1024 * 1024;
export function attachmentUserAdmission(alias: string, userId: UserId) {
  return sql<boolean>`(${sql.ref(`${alias}.uploaderId`)} = ${userId}
    or ${sql.ref(`${alias}.messageId`)} is not null
    or ${sql.ref(`${alias}.requestId`)} is not null)`;
}

/** A message or an answered question owns the file: it no longer expires or moves. */
export function attachmentIsBound(row: Pick<AttachmentRow, "messageId" | "requestId">): boolean {
  return row.messageId !== null || row.requestId !== null;
}
const conflict = (message: string) =>
  new OpensteerError({
    code: "conflict",
    message,
  });
const missing = () =>
  new OpensteerError({
    code: "not_found",
    message: "Attachment not found",
  });
export class AttachmentStore {
  private readonly database: Kysely<DatabaseSchema>;
  constructor(database: Kysely<DatabaseSchema>) {
    this.database = database;
  }
  async reserve(input: {
    readonly uploaderId: UserId;
    readonly name: string;
    readonly mediaType: string;
    readonly sizeBytes: number;
    readonly idempotencyKey: string;
  }): Promise<AttachmentRow> {
    const name = AttachmentNameSchema.parse(input.name);
    const mediaType = AttachmentMediaTypeSchema.parse(input.mediaType);
    if (
      !Number.isSafeInteger(input.sizeBytes) ||
      input.sizeBytes < 0 ||
      input.sizeBytes > attachmentMaxBytes
    )
      throw conflict("Attachment size exceeds the file limit");
    if (!input.idempotencyKey || input.idempotencyKey.length > 255)
      throw conflict("Invalid upload key");
    const requestFingerprint = createHash("sha256")
      .update(
        JSON.stringify({
          name,
          mediaType,
          sizeBytes: input.sizeBytes,
        }),
      )
      .digest("hex");
    return withPersonalTransaction(this.database, async (transaction) => {
      const reservationKey = JSON.stringify([
        "attachment-upload",
        input.uploaderId,
        input.idempotencyKey,
      ]);
      await sql`select pg_advisory_xact_lock(hashtextextended(${reservationKey}, 0))`.execute(
        transaction,
      );
      await requirePersonalOwner(transaction, input.uploaderId);
      const existing = await transaction
        .selectFrom("attachments")
        .selectAll()
        .where("uploaderId", "=", input.uploaderId)
        .where("idempotencyKey", "=", input.idempotencyKey)
        .executeTakeFirst();
      if (existing) {
        if (existing.requestFingerprint !== requestFingerprint)
          throw conflict("Upload key was used for different attachment metadata");
        return existing;
      }
      const aggregate = await transaction
        .selectFrom("attachments")
        .select(({ fn }) => fn.sum<number>("sizeBytes").as("bytes"))
        .where("state", "in", ["uploading", "ready"])
        .where("messageId", "is", null)
        .where("requestId", "is", null)
        .executeTakeFirstOrThrow();
      if (Number(aggregate.bytes ?? 0) + input.sizeBytes > attachmentPendingMaxBytes)
        throw conflict("Pending attachment quota exceeded");
      const retained = await transaction
        .selectFrom("attachments")
        .select(({ fn }) => fn.sum<number>("sizeBytes").as("bytes"))
        .where("state", "!=", "deleting")
        .executeTakeFirstOrThrow();
      if (Number(retained.bytes ?? 0) + input.sizeBytes > attachmentRetainedMaxBytes)
        throw conflict("Attachment storage quota exceeded");
      return transaction
        .insertInto("attachments")
        .values({
          id: `att_${randomUUID()}`,
          uploaderId: input.uploaderId,
          name,
          mediaType,
          sizeBytes: input.sizeBytes,
          sha256: null,
          kind: null,
          width: null,
          height: null,
          state: "uploading",
          idempotencyKey: input.idempotencyKey,
          requestFingerprint,
          messageId: null,
          threadId: null,
          createdAt: new Date(),
          expiresAt: new Date(Date.now() + attachmentUploadLifetimeMs),
        })
        .returningAll()
        .executeTakeFirstOrThrow();
    });
  }
  get(attachmentId: string): Promise<AttachmentRow | undefined> {
    return this.database
      .selectFrom("attachments")
      .selectAll()
      .where("id", "=", attachmentId)
      .executeTakeFirst();
  }
  async getForUser(attachmentId: string, userId: UserId): Promise<AttachmentRow> {
    return withPersonalReadTransaction(this.database, async (transaction) => {
      await requirePersonalOwner(transaction, userId);
      const row = await transaction
        .selectFrom("attachments")
        .selectAll()
        .where("id", "=", attachmentId)
        .where(attachmentUserAdmission("attachments", userId))
        .executeTakeFirst();
      if (!row) throw missing();
      return row;
    });
  }
  async complete(input: {
    readonly attachmentId: string;
    readonly uploaderId: UserId;
    readonly sha256: string;
    readonly kind?: "image" | "file";
    readonly width?: number | null;
    readonly height?: number | null;
    readonly install: () => Promise<void>;
  }): Promise<AttachmentRow> {
    if (!/^[0-9a-f]{64}$/u.test(input.sha256)) throw conflict("Invalid attachment checksum");
    // Non-retrying: install publishes attachment bytes while this row fence is held.
    return this.database.transaction().execute(async (transaction) => {
      await lockPersonalSyncState(transaction);
      const row = await transaction
        .selectFrom("attachments")
        .selectAll()
        .where("id", "=", input.attachmentId)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (!row || row.uploaderId !== input.uploaderId) throw missing();
      if (row.state === "ready") {
        if (row.sha256 !== input.sha256) throw conflict("Finalized attachment bytes cannot change");
        return row;
      }
      if (row.state !== "uploading" || row.expiresAt <= new Date())
        throw conflict("Upload is no longer active");
      await input.install();
      return transaction
        .updateTable("attachments")
        .set({
          sha256: input.sha256,
          state: "ready",
          kind: input.kind ?? "file",
          width: input.width ?? null,
          height: input.height ?? null,
        })
        .where("id", "=", row.id)
        .returningAll()
        .executeTakeFirstOrThrow();
    });
  }
  async discard(input: {
    readonly attachmentId: string;
    readonly uploaderId: UserId;
  }): Promise<AttachmentRow> {
    return withPersonalTransaction(this.database, async (transaction) => {
      const row = await transaction
        .selectFrom("attachments")
        .selectAll()
        .where("id", "=", input.attachmentId)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (!row || row.uploaderId !== input.uploaderId) throw missing();
      if (row.messageId) throw conflict("An accepted message owns this attachment");
      if (row.requestId) throw conflict("An answered question owns this attachment");
      if (row.state === "deleting") return row;
      return transaction
        .updateTable("attachments")
        .set({
          state: "deleting",
        })
        .where("id", "=", row.id)
        .returningAll()
        .executeTakeFirstOrThrow();
    });
  }
  async removeDeleting(attachmentId: string): Promise<void> {
    await this.database
      .deleteFrom("attachments")
      .where("id", "=", attachmentId)
      .where("state", "=", "deleting")
      .execute();
  }
  async expireUnbound(limit: number): Promise<AttachmentRow[]> {
    return withPersonalTransaction(this.database, async (transaction) => {
      const rows = await transaction
        .selectFrom("attachments")
        .selectAll()
        .where("messageId", "is", null)
        .where("requestId", "is", null)
        .where("state", "in", ["uploading", "ready"])
        .where("expiresAt", "<=", new Date())
        .orderBy("expiresAt")
        .limit(limit)
        .forNoKeyUpdate()
        .skipLocked()
        .execute();
      if (rows.length === 0) return [];
      return transaction
        .updateTable("attachments")
        .set({
          state: "deleting",
        })
        .where(
          "id",
          "in",
          rows.map((row) => row.id),
        )
        .returningAll()
        .execute();
    });
  }
  listDeleting(limit: number): Promise<AttachmentRow[]> {
    return this.database
      .selectFrom("attachments")
      .selectAll()
      .where("state", "=", "deleting")
      .orderBy("createdAt")
      .limit(limit)
      .execute();
  }
  async bindRunImport(
    input: ActiveExecutionBindingInput & {
      readonly attachmentId: string;
    },
  ): Promise<AttachmentRow> {
    return withPersonalTransaction(this.database, async (tx) => {
      const run = await tx
        .selectFrom("runs")
        .select(["threadId", "seedInputId"])
        .where("id", "=", input.runId)
        .forNoKeyUpdate()
        .executeTakeFirst();
      await assertActiveGrant(tx, input);
      if (!run?.seedInputId || run.threadId !== input.threadId)
        throw new OpensteerError({
          code: "forbidden",
          message: "This execution does not own the file transfer",
        });
      const row = await tx
        .selectFrom("attachments")
        .selectAll()
        .where("id", "=", input.attachmentId)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (
        !row ||
        row.uploaderId !== input.requestedBy ||
        row.state !== "ready" ||
        attachmentIsBound(row) ||
        row.expiresAt <= new Date()
      )
        throw conflict("File import is no longer available");
      return tx
        .updateTable("attachments")
        .set({ messageId: run.seedInputId, threadId: run.threadId })
        .where("id", "=", row.id)
        .returningAll()
        .executeTakeFirstOrThrow();
    });
  }
  async listForRun(input: {
    readonly after: string | null;
    readonly limit: number;
    readonly runId: RunId;
    readonly threadId: ThreadId;
  }): Promise<AttachmentRow[]> {
    if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 100)
      throw conflict("Invalid attachment page size");
    let query = this.database
      .selectFrom("attachments")
      .innerJoin("threadInputs", "threadInputs.messageId", "attachments.messageId")
      .selectAll("attachments")
      .where("attachments.threadId", "=", input.threadId)
      .where("attachments.state", "=", "ready")
      .where((eb) =>
        eb.or([
          eb("threadInputs.state", "=", "delivered"),
          eb.and([
            eb("threadInputs.runId", "=", input.runId),
            eb("threadInputs.state", "in", ["claimed", "unknown"]),
          ]),
        ]),
      )
      .orderBy("attachments.id")
      .limit(input.limit);
    if (input.after) query = query.where("attachments.id", ">", input.after);
    return query.execute();
  }
  async getForRun(input: {
    readonly attachmentId: string;
    readonly runId: RunId;
    readonly threadId: ThreadId;
  }): Promise<AttachmentRow> {
    const row = await this.database
      .selectFrom("attachments")
      .innerJoin("threadInputs", "threadInputs.messageId", "attachments.messageId")
      .selectAll("attachments")
      .where("attachments.id", "=", input.attachmentId)
      .where("attachments.threadId", "=", input.threadId)
      .where("attachments.state", "=", "ready")
      .where((eb) =>
        eb.or([
          eb("threadInputs.state", "=", "delivered"),
          eb.and([
            eb("threadInputs.runId", "=", input.runId),
            eb("threadInputs.state", "in", ["claimed", "unknown"]),
          ]),
        ]),
      )
      .executeTakeFirst();
    if (!row) throw missing();
    return row;
  }
}
/**
 * The person's own message, or the continuation that hands an agent the
 * answers to its questions. Only those carry the person's files.
 */
export interface AttachmentClaimSource {
  readonly kind: string;
  readonly cause?: string | undefined;
  readonly sourceRunId?: RunId | undefined;
}

export async function claimMessageAttachments(
  transaction: Transaction<DatabaseSchema>,
  input: {
    readonly content: readonly ContentPart[];
    readonly messageId: MessageId;
    readonly requestedBy: UserId;
    readonly source: AttachmentClaimSource;
    readonly threadId: ThreadId;
  },
): Promise<void> {
  const parts = input.content.filter((part) => part.type === "artifact");
  if (parts.length === 0) return;
  const answerSourceRun =
    input.source.kind === "platform" && input.source.cause === requestResolvedCause
      ? (input.source.sourceRunId ?? null)
      : null;
  if (input.source.kind !== "human" && answerSourceRun === null)
    throw new OpensteerError({
      code: "forbidden",
      message: "Attachments require a human upload",
    });
  if (parts.length > attachmentMessageMaxCount)
    throw conflict("Too many attachments in one message");
  const ids = parts.map((part) => part.artifactId);
  if (new Set(ids).size !== ids.length)
    throw conflict("An attachment can appear only once in a message");
  const rows = await transaction
    .selectFrom("attachments")
    .selectAll()
    .where("id", "in", ids)
    .orderBy("id")
    .forNoKeyUpdate()
    .execute();
  const byId = new Map(rows.map((row) => [row.id, row]));
  if (answerSourceRun !== null) {
    await assertAnswerAttachments(transaction, {
      parts,
      rows: byId,
      requestedBy: input.requestedBy,
      sourceRunId: answerSourceRun,
      threadId: input.threadId,
    });
  } else {
    await assertHumanAttachments(transaction, {
      parts,
      rows,
      byId,
      requestedBy: input.requestedBy,
      threadId: input.threadId,
    });
  }
  if (rows.reduce((total, row) => total + row.sizeBytes, 0) > attachmentMessageMaxBytes)
    throw conflict("Message attachments exceed the size limit");
  await transaction
    .updateTable("attachments")
    .set({
      messageId: input.messageId,
      threadId: input.threadId,
    })
    .where("id", "in", ids)
    .execute();
}

/** The cause of the continuation that hands an agent what became of its Requests. */
export const requestResolvedCause = "request-resolved";

async function assertHumanAttachments(
  transaction: Transaction<DatabaseSchema>,
  input: {
    readonly parts: readonly ArtifactContentPart[];
    readonly rows: readonly AttachmentRow[];
    readonly byId: ReadonlyMap<string, AttachmentRow>;
    readonly requestedBy: UserId;
    readonly threadId: ThreadId;
  },
): Promise<void> {
  const previousMessageIds = input.rows.flatMap((row) => (row.messageId ? [row.messageId] : []));
  const previousInputs = previousMessageIds.length
    ? await transaction
        .selectFrom("threadInputs")
        .select([
          "messageId",
          "threadId",
          "requestedBy",
          "policy",
          "state",
          "cancelReason",
          "deliveredAt",
          "runId",
          "steerCommandId",
        ])
        .where("messageId", "in", previousMessageIds)
        .orderBy("messageId")
        .forNoKeyUpdate()
        .execute()
    : [];
  const previousByMessage = new Map(previousInputs.map((row) => [row.messageId, row]));
  for (const part of input.parts) {
    const row = input.byId.get(part.artifactId);
    if (!row || row.uploaderId !== input.requestedBy)
      throw conflict("Attachment is not available for this send");
    if (row.state !== "ready") throw conflict("Attachment is not ready for this send");
    if (row.requestId) throw conflict("Attachment belongs to an answered question");
    if (row.messageId) {
      const previous = previousByMessage.get(row.messageId);
      if (
        row.threadId !== input.threadId ||
        !previous ||
        previous.threadId !== input.threadId ||
        previous.requestedBy !== input.requestedBy ||
        previous.policy !== "queue" ||
        previous.state !== "cancelled" ||
        previous.cancelReason !== "withdrawn" ||
        previous.deliveredAt !== null ||
        previous.runId !== null ||
        previous.steerCommandId !== null
      ) {
        throw conflict("Attachment belongs to an accepted message");
      }
    } else if (row.expiresAt <= new Date()) {
      throw conflict("Attachment reservation expired");
    }
    assertSameMetadata(row, part);
  }
}

/**
 * The continuation carries only files the person attached to their answer of a
 * question the same Run asked them, in its own task, and no message has them yet.
 */
async function assertAnswerAttachments(
  transaction: Transaction<DatabaseSchema>,
  input: {
    readonly parts: readonly ArtifactContentPart[];
    readonly rows: ReadonlyMap<string, AttachmentRow>;
    readonly requestedBy: UserId;
    readonly sourceRunId: RunId;
    readonly threadId: ThreadId;
  },
): Promise<void> {
  const requestIds = [
    ...new Set([...input.rows.values()].flatMap((row) => (row.requestId ? [row.requestId] : []))),
  ];
  const answered = requestIds.length
    ? await transaction
        .selectFrom("requests")
        .select(["id"])
        .where("id", "in", requestIds)
        .where("kind", "=", "person.question")
        .where("status", "=", "fulfilled")
        .where("originatingRunId", "=", input.sourceRunId)
        .where("originatingThreadId", "=", input.threadId)
        .where("requestedBy", "=", input.requestedBy)
        .execute()
    : [];
  const answeredIds = new Set(answered.map(({ id }) => id));
  for (const part of input.parts) {
    const row = input.rows.get(part.artifactId);
    if (
      !row ||
      row.uploaderId !== input.requestedBy ||
      row.state !== "ready" ||
      row.messageId !== null ||
      row.threadId !== input.threadId ||
      row.requestId === null ||
      !answeredIds.has(row.requestId)
    )
      throw conflict("Attachment is not one the person answered with");
    assertSameMetadata(row, part);
  }
}

function assertSameMetadata(row: AttachmentRow, part: ArtifactContentPart): void {
  if (
    row.name !== part.name ||
    row.mediaType !== part.mediaType ||
    ("sizeBytes" in part && part.sizeBytes !== row.sizeBytes)
  )
    throw conflict("Attachment metadata changed");
}

/**
 * Locks the uploads an answer names, before its question's Request row, as the
 * lock order puts attachments ahead of requests. The bind that follows finds
 * them already held.
 */
export async function lockAnswerAttachments(
  transaction: Transaction<DatabaseSchema>,
  artifactIds: readonly string[],
): Promise<void> {
  const ids = [...new Set(artifactIds)];
  if (ids.length === 0) return;
  await transaction
    .selectFrom("attachments")
    .select("id")
    .where("id", "in", ids)
    .orderBy("id")
    .forNoKeyUpdate()
    .execute();
}

/**
 * Binds the files the person attached to their answer to the question it
 * answers, in the answer's transaction. Each must be their own finished upload
 * that nothing owns yet, whose name, type and size are the ones they answered with.
 */
export async function bindAnswerAttachments(
  transaction: Transaction<DatabaseSchema>,
  input: {
    readonly parts: readonly ArtifactContentPart[];
    readonly requestId: RequestId;
    readonly resolvedBy: UserId;
    readonly threadId: ThreadId;
  },
): Promise<void> {
  if (input.parts.length === 0) return;
  if (input.parts.length > attachmentMessageMaxCount)
    throw conflict(`An answer can carry at most ${attachmentMessageMaxCount} files`);
  const ids = input.parts.map((part) => part.artifactId);
  if (new Set(ids).size !== ids.length) throw conflict("An answer carries the same file twice");
  const rows = await transaction
    .selectFrom("attachments")
    .selectAll()
    .where("id", "in", ids)
    .orderBy("id")
    .forNoKeyUpdate()
    .execute();
  const byId = new Map(rows.map((row) => [row.id, row]));
  const now = new Date();
  for (const part of input.parts) {
    const row = byId.get(part.artifactId);
    if (!row || row.uploaderId !== input.resolvedBy)
      throw conflict("Attachment is not available for this answer");
    if (row.state !== "ready") throw conflict("Attachment is not ready for this answer");
    if (attachmentIsBound(row)) throw conflict("Attachment already belongs to a message or answer");
    if (row.expiresAt <= now) throw conflict("Attachment reservation expired");
    assertSameMetadata(row, part);
  }
  if (rows.reduce((total, row) => total + row.sizeBytes, 0) > attachmentMessageMaxBytes)
    throw conflict("Answer attachments exceed the size limit");
  await transaction
    .updateTable("attachments")
    .set({ requestId: input.requestId, threadId: input.threadId })
    .where("id", "in", ids)
    .execute();
}
