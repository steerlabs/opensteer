import { agentAccessNotices } from "./agent-access-notices.js";
import { quietChatRun } from "./personal-attention-store.js";
import { personalOwner } from "./personal-settings-store.js";
import { personalDeploymentOwner } from "./machine-store.js";
import { withPersonalReadTransaction } from "./personal-transaction.js";

import { isPlaceContentPart } from "@opensteer/core";
import { withDatabaseTransaction } from "./connection.js";
import { createHash, randomUUID } from "node:crypto";
import { liveConnection } from "./connection-liveness.js";
import { settleCommandAttempt } from "./command-attempts.js";
import {
  placeContentLabel,
  ContentPartSchema,
  isThinReply,
  notificationBodyMaxCharacters,
  notificationPushWindowMilliseconds,
  NotificationIdSchema,
  notificationTitleMaxCharacters,
  NotificationViewSchema,
  OpensteerError,
  requestTitleText,
  runTerminationUnprovenCode,
  type AgentConnectionId,
  type ContentPart,
  type DeviceId,
  type EventId,
  type MessageId,
  type NotificationId,
  type NotificationKind,
  type NotificationView,
  type RequestId,
  type RequestRequiredActor,
  type RunId,
  type ThreadId,
  type UserId,
} from "@opensteer/core";
import { plainTextExcerpt } from "@opensteer/shared/plainTextExcerpt";
import { sql, type Kysely, type Transaction } from "kysely";
import { runWasStopped } from "./run-grants.js";
import { runNotificationAnswer } from "./run-reply.js";
import { deviceConnectedNoticeLifetimeMs } from "./device-inventory-store.js";
import type { DatabaseSchema } from "./schema.js";
import type { PersonalCommitReaction } from "./personal-mutation.js";
import { requestFromRow } from "./request-persistence.js";
import { outstandingDelegation } from "./work-predicates.js";

/** Process-local decided alert; only sealed text crosses the Account boundary. */
export interface NotificationPublication {
  readonly title: string;
  readonly body: string;
  /** The subject of a person's access notice. It is never the caller of the publication. */
  readonly agentConnectionId?: AgentConnectionId | undefined;
  readonly deviceId?: DeviceId | null | undefined;
  readonly eventId: EventId;
  readonly expiresAt: Date;
  readonly id: NotificationId;
  readonly kind: NotificationKind;
  readonly messageId: MessageId | null;
  readonly occurredAt: Date;
  readonly requestId: RequestId | null;
  readonly runId: RunId | null;
  readonly sequence: string;
  readonly threadId: ThreadId | null;
  readonly userId: UserId;
  /**
   * The connection whose Request this alert is for, or null (your own agents, replies, failed
   * Runs). A connection's alert is an attempt in its Disconnect set, recorded at hand-off (A5).
   */
  readonly connectionId: string | null;
}

/**
 * What the hand-off of a connection's alert found, in the statement that records it:
 * the attempt begun; an earlier attempt for the same alert, which answers instead (running,
 * done, or unknown: it may have reached the phone, so it is never sent again); or refused,
 * nothing recorded and nothing sent.
 */
export type NotificationPublicationHandoff =
  | { readonly kind: "begun"; readonly attemptId: string }
  | { readonly kind: "prior"; readonly state: "running" | "done" | "unknown" }
  | { readonly kind: "refused"; readonly reason: string };

/** The type of a connection's alert's row in `command_attempts`, where its Disconnect finds it. */
export const notificationPublicationAttemptType = "notification.publish";
const notificationPublicationCallerKey = "opensteer.notification";

/** A notification as it was decided, for the recipient's connected clients. */
export interface DecidedNotification {
  readonly userId: UserId;
  readonly view: NotificationView;
}

export interface NotificationStoreOptions {
  readonly now?: () => Date;
}

export function requestNotificationAudience(input: {
  readonly ownerId: UserId;
  readonly requestedBy: UserId;
  readonly requiredActor: RequestRequiredActor;
}): readonly UserId[] {
  return input.requestedBy === input.ownerId ? [input.ownerId] : [];
}

export type NotificationTransition =
  | Extract<
      PersonalCommitReaction,
      { type: "requestChanged" | "runFinished" | "deviceConnected" | "agentAccess" }
    >
  | {
      readonly type: "replyPublished";
      readonly runId: RunId | null;
      readonly threadId: ThreadId;
      readonly messageId: MessageId;
      readonly addressedToUserId?: UserId;
    };

export function mayNotify(change: NotificationTransition): boolean {
  return change.type !== "requestChanged" || (change.opened && change.status === "pending");
}

/** Reads current facts after an event commits; no notification state is persisted. */
export class NotificationStore {
  readonly #database: Kysely<DatabaseSchema>;
  readonly #now: () => Date;
  constructor(database: Kysely<DatabaseSchema>, options: NotificationStoreOptions = {}) {
    this.#database = database;
    this.#now = options.now ?? (() => new Date());
  }
  async decide(
    change: NotificationTransition,
  ): Promise<readonly (DecidedNotification & { sequence: string; connectionId: string | null })[]> {
    if (!mayNotify(change)) return [];
    const now = this.#now();
    return withPersonalReadTransaction(this.#database, async (transaction) =>
      (await candidatesFor(transaction, change, now))
        .filter(
          (candidate) =>
            Date.parse(candidate.occurredAt) + notificationPushWindowMilliseconds > now.getTime(),
        )
        .map((candidate) => {
          const { connectionId, deviceId, ...view } = candidate;
          return {
            userId: candidate.userId,
            sequence: candidate.sequence,
            connectionId,
            view: NotificationViewSchema.parse({
              ...view,
              ...(deviceId ? { deviceId } : {}),
              id: notificationIdFor(candidate),
              threadId: "threadId" in change ? change.threadId : null,
            }),
          };
        }),
    );
  }

  /**
   * Why a notification is no longer worth waking a phone for, or `null` while
   * it still is. The same facts the event decision used are read again,
   * because a reply can be read or a Request answered while publication waited.
   */
  async publicationSkipReason(entry: NotificationPublication): Promise<string | null> {
    if (entry.expiresAt.getTime() <= this.#now().getTime()) {
      return "Notification expired before it could be published";
    }
    const recipient = await this.#database
      .selectFrom("users")
      .select("users.id")
      .where("users.id", "=", entry.userId)
      .where("users.id", "=", personalOwner)
      .where("users.disabledAt", "is", null)
      .executeTakeFirst();
    if (!recipient) return "Recipient can no longer open this Thread";
    switch (entry.kind) {
      case "request-opened": {
        if (!entry.requestId) return "Notification names no Request";
        const request = await this.#database
          .selectFrom("requests")
          .select("status")
          .where("id", "=", entry.requestId)
          .executeTakeFirst();
        return request?.status === "pending"
          ? null
          : "Request was answered before the notification was published";
      }
      case "reply-published": {
        if (!entry.messageId) return "Notification names no reply";
        const read = await this.#database
          .selectFrom("messages")
          .innerJoin("threadVisits", (join) =>
            join
              .onRef("threadVisits.threadId", "=", "messages.threadId")
              .on("threadVisits.userId", "=", entry.userId),
          )
          .select("messages.id")
          .where("messages.id", "=", entry.messageId)
          // Older rows keep microseconds; visits carry the millisecond times clients see.
          .where(
            sql<boolean>`thread_visits.last_visited_at >= date_trunc('milliseconds', messages.created_at)`,
          )
          .executeTakeFirst();
        return read ? "Reply was read before publication" : null;
      }
      case "run-failed": {
        if (!entry.runId) return "Notification names no Run";
        const run = await this.#database
          .selectFrom("runs")
          .leftJoin("threadVisits", (join) =>
            join
              .onRef("threadVisits.threadId", "=", "runs.threadId")
              .on("threadVisits.userId", "=", entry.userId),
          )
          .select([
            "runs.status",
            "runs.failure",
            sql<boolean>`(runs.completed_at is not null and thread_visits.last_visited_at >= date_trunc('milliseconds', runs.completed_at))`.as(
              "seen",
            ),
          ])
          .where("runs.id", "=", entry.runId)
          .executeTakeFirst();
        if (!run || run.status !== "failed" || run.failure?.code === runTerminationUnprovenCode) {
          return "Run is no longer failed";
        }
        if (await runWasStopped(this.#database, entry.runId)) {
          return "Run was stopped before publication";
        }
        return run.seen ? "Failure was read before publication" : null;
      }
      case "agent-access": {
        const active = await agentAccessNotices(this.#database, entry.userId, this.#now())
          .where("agentAccessNotices.id", "=", entry.id)
          .executeTakeFirst();
        return active ? null : "Agent access notice is no longer active";
      }
      case "device-connected": {
        if (!entry.deviceId) return "Notification names no device";
        const cutoff = new Date(this.#now().getTime() - deviceConnectedNoticeLifetimeMs);
        const active = await this.#database
          .selectFrom("deviceConnectedNotices")
          .innerJoin("devices", "devices.id", "deviceConnectedNotices.deviceId")
          .select("deviceConnectedNotices.deviceId")
          .where("deviceConnectedNotices.deviceId", "=", entry.deviceId)
          .where("deviceConnectedNotices.ownerUserId", "=", entry.userId)
          .where("deviceConnectedNotices.dismissedAt", "is", null)
          .where("deviceConnectedNotices.connectedAt", ">", cutoff)
          .where("devices.removedAt", "is", null)
          .executeTakeFirst();
        return active ? null : "Device connected notice is no longer active";
      }
    }
  }

  /**
   * The hand-off of a connected agent's alert (A5, F1, rule 3), for its Request or for its
   * Run's reply or failure, after every await before the send: in one transaction that holds
   * the connection row (the row Disconnect's revoke locks), the statement that records the
   * attempt also checks the alert is still the connection's to send (live; its Request still
   * pending; not below a narrowed grant's floor). A revoke that committed first refuses it,
   * and nothing is sent; one that commits after finds the attempt
   * in the connection's Disconnect set and waits for its outcome. One attempt per alert: the
   * same notification id is never begun twice unless the first is known never to have left.
   */
  async beginPublication(entry: NotificationPublication): Promise<NotificationPublicationHandoff> {
    const connectionId = entry.connectionId;
    const subject = publicationSubject(entry);
    if (!connectionId || !subject)
      return { kind: "refused", reason: "Notification names no connection's Request or Run" };
    return withDatabaseTransaction(this.#database, async (tx) => {
      const floor = await connectionFloor(tx, connectionId);
      if (!floor) return { kind: "refused", reason: "The connected agent's access ended" };
      const id = `cat_${randomUUID()}`;
      const { rows } = await sql<{ readonly id: string }>`
        insert into command_attempts
          (id, requested_by, caller_key, connection_id, type, idempotency_key, settled_at)
        select ${id}, ${entry.userId}, ${notificationPublicationCallerKey}, ${connectionId},
          ${notificationPublicationAttemptType}, ${entry.id}, null
        where ${stillTheConnections(subject, floor.minimumGrantRevision)}
        on conflict (requested_by, caller_key, idempotency_key) where state <> 'failed' do nothing
        returning id`.execute(tx);
      if (rows[0]) return { kind: "begun", attemptId: rows[0].id };
      const prior = await tx
        .selectFrom("commandAttempts")
        .select("state")
        .where("requestedBy", "=", entry.userId)
        .where("callerKey", "=", notificationPublicationCallerKey)
        .where("idempotencyKey", "=", entry.id)
        .where("state", "<>", "failed")
        .executeTakeFirst();
      if (prior) return { kind: "prior", state: prior.state as "running" | "done" | "unknown" };
      return {
        kind: "refused",
        reason:
          subject.kind === "request"
            ? "Request is no longer waiting for the person"
            : subject.kind === "message"
              ? "Direct message is no longer the connected agent's to tell the person about"
              : "Run is no longer the connected agent's to tell the person about",
      };
    });
  }

  /**
   * The same hand-off again before the same alert is sent once more (a lost acknowledgement, or
   * the account's refusal of sealed previews): the same check, in the statement that touches the
   * running attempt. Sending the same notification id again is the completion of that one
   * attempt, not a second effect: the Opensteer account records one publication per Deployment
   * and notification id in the transaction that fans it out, and answers a repeat from that
   * receipt (`apps/control-plane/src/notifications/notification-store.ts`, `ingest`), so no
   * phone is reached twice. It is still a hand-off, because if the first never arrived the
   * repeat is the one that reaches the phone.
   */
  async continuePublication(attemptId: string, entry: NotificationPublication): Promise<boolean> {
    const connectionId = entry.connectionId;
    const subject = publicationSubject(entry);
    if (!connectionId || !subject) return false;
    return withDatabaseTransaction(this.#database, async (tx) => {
      const floor = await connectionFloor(tx, connectionId);
      if (!floor) return false;
      const { rows } = await sql<{ readonly id: string }>`
        update command_attempts set started_at = started_at
        where id = ${attemptId} and state = 'running' and connection_id = ${connectionId}
          and ${stillTheConnections(subject, floor.minimumGrantRevision)}
        returning id`.execute(tx);
      return rows.length === 1;
    });
  }

  /**
   * What is known of one alert's outcome: acknowledged (`done`), known never to have reached
   * the account (`failed`), or `unknown`: a send that may have landed and whose acknowledgement
   * was lost. Unknown is never sent again (rule 4) and shows on the connection as uncertain.
   */
  async settlePublication(attemptId: string, state: "done" | "failed" | "unknown"): Promise<void> {
    await settleCommandAttempt(this.#database, attemptId, state);
  }

  /**
   * Host users are reached through their Opensteer Account, read at the moment
   * of publication because a person can link or lose one at any time.
   */
  async accountSubjects(userId: UserId): Promise<readonly string[]> {
    return withPersonalReadTransaction(this.#database, (transaction) =>
      accountSubjectsForUsers(transaction, [userId]),
    );
  }
}
interface NotificationCandidate {
  readonly id?: NotificationId;
  readonly agentConnectionId?: AgentConnectionId;
  readonly connectionId: string | null;
  readonly deviceId?: DeviceId | null;
  readonly occurredAt: string;
  readonly sequence: string;
  readonly body: string;
  readonly kind: NotificationKind;
  readonly messageId: MessageId | null;
  readonly requestId: RequestId | null;
  readonly runId: RunId | null;
  readonly title: string;
  readonly userId: UserId;
}

function notificationIdFor(candidate: NotificationCandidate) {
  if (candidate.id) return candidate.id;
  const subjectId =
    candidate.kind === "reply-published"
      ? candidate.messageId
      : candidate.kind === "request-opened"
        ? candidate.requestId
        : candidate.kind === "device-connected"
          ? candidate.deviceId
          : candidate.runId;
  if (!subjectId)
    throw new OpensteerError({
      code: "internal",
      message: "Notification lacks a subject",
    });
  const digest = createHash("sha256")
    .update(`${candidate.userId}|${candidate.kind}|${subjectId}`)
    .digest();
  // RFC 9562 version 8 reserves the version and variant bits for this
  // application-defined hash; subjects shared by events retain one id.
  digest[6] = (digest[6]! & 0x0f) | 0x80;
  digest[8] = (digest[8]! & 0x3f) | 0x80;
  const hex = digest.subarray(0, 16).toString("hex");
  return NotificationIdSchema.parse(
    `ntf_${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`,
  );
}

/** The people one event notifies, and what each is told. */
async function candidatesFor(
  transaction: Transaction<DatabaseSchema>,
  change: NotificationTransition,
  now: Date,
): Promise<readonly NotificationCandidate[]> {
  if (change.type === "agentAccess") {
    const notice = await agentAccessNotices(transaction, change.ownerUserId, now)
      .innerJoin("users", "users.id", "agentConnections.userId")
      .where("users.id", "=", personalOwner)
      .where("users.disabledAt", "is", null)
      .where("agentAccessNotices.id", "=", change.noticeId)
      .executeTakeFirst();
    if (!notice) return [];
    return [
      {
        ...notice,
        userId: change.ownerUserId,
        sequence: "0",
        connectionId: null,
        occurredAt: notice.occurredAt.toISOString(),
        kind: "agent-access",
        title: "Opensteer",
        messageId: null,
        requestId: null,
        runId: null,
      },
    ];
  }
  if (change.type === "deviceConnected") return deviceConnectedCandidates(transaction, change);
  if (change.type === "requestChanged") return requestCandidates(transaction, change);
  if (change.type === "replyPublished")
    return replyCandidates(transaction, change, change.messageId, change.addressedToUserId);

  const run = await transaction
    .selectFrom("runs")
    .select(["status", "revision", "terminalReplyMessageId", "completedAt", "failure"])
    .where("id", "=", change.runId)
    .where("threadId", "=", change.threadId)
    .executeTakeFirst();
  if (!run?.completedAt || change.outcome !== run.status) return [];
  if (run.status === "completed") {
    return run.terminalReplyMessageId
      ? replyCandidates(transaction, change, run.terminalReplyMessageId)
      : [];
  }
  if (
    run.status !== "failed" ||
    run.failure?.code === runTerminationUnprovenCode ||
    (await runWasStopped(transaction, change.runId))
  ) {
    return [];
  }
  return failureCandidates(
    transaction,
    change,
    failureBody(run.failure?.ownerMessage ?? run.failure?.message ?? ""),
    run.completedAt,
    run.revision,
  );
}

async function deviceConnectedCandidates(
  transaction: Transaction<DatabaseSchema>,
  change: Extract<NotificationTransition, { type: "deviceConnected" }>,
): Promise<readonly NotificationCandidate[]> {
  const row = await transaction
    .selectFrom("deviceConnectedNotices")
    .innerJoin("devices", "devices.id", "deviceConnectedNotices.deviceId")
    .innerJoin("users", "users.id", "deviceConnectedNotices.ownerUserId")
    .select([
      "deviceConnectedNotices.deviceId",
      "deviceConnectedNotices.ownerUserId",
      "deviceConnectedNotices.deviceName as recordedName",
      "deviceConnectedNotices.connectedAt",
      "devices.name as deviceName",
    ])
    .where("deviceConnectedNotices.deviceId", "=", change.deviceId)
    .where("deviceConnectedNotices.ownerUserId", "=", change.ownerUserId)
    .where("deviceConnectedNotices.dismissedAt", "is", null)
    .where("devices.removedAt", "is", null)
    .where("users.disabledAt", "is", null)
    .executeTakeFirst();
  if (!row) return [];
  const name = row.deviceName || row.recordedName;
  const body =
    plainTextExcerpt(`${name} was added`, notificationBodyMaxCharacters) ??
    "A new device connected";
  return [
    {
      body,
      connectionId: null,
      deviceId: row.deviceId,
      kind: "device-connected",
      messageId: null,
      occurredAt: row.connectedAt.toISOString(),
      requestId: null,
      runId: null,
      sequence: "0",
      title: "Opensteer",
      userId: row.ownerUserId,
    },
  ];
}

async function requestCandidates(
  transaction: Transaction<DatabaseSchema>,
  change: Extract<NotificationTransition, { type: "requestChanged" }>,
): Promise<readonly NotificationCandidate[]> {
  const found = await transaction
    .selectFrom("requests")
    .selectAll()
    // Read in the same statement: whose Request this is, so a connection's alert is handed
    // off through its Disconnect set (A5) and your own agents' pays nothing more.
    .select(requestLineageConnection().as("lineageConnectionId"))
    .where("id", "=", change.requestId)
    .where("status", "=", "pending")
    .executeTakeFirst();
  if (!found) return [];
  const { lineageConnectionId, ...row } = found;
  const request = requestFromRow(row);
  // One lost AI sign-in stops every task on that account. Each shows its own question, and signing
  // in answers them all, so only the first alerts.
  if (request.settlement?.subjectKind === "home-auth" && request.settlement.harnessInstanceId) {
    const alerted = await transaction
      .selectFrom("requests")
      .select("id")
      .where("status", "=", "pending")
      // Two asked in one instant still have a first.
      .where(
        sql<boolean>`(created_at, id) < (select this.created_at, this.id from requests this where this.id = ${row.id})`,
      )
      .where(sql<string>`settlement->>'subjectKind'`, "=", "home-auth")
      .where(
        sql<string>`settlement->>'harnessInstanceId'`,
        "=",
        request.settlement.harnessInstanceId,
      )
      .limit(1)
      .executeTakeFirst();
    if (alerted) return [];
  }
  const ownerId = await personalDeploymentOwner(transaction);
  // Nobody hears of it while the Home has no owner who may act.
  if (!ownerId) return [];
  const userIds = requestNotificationAudience({
    ownerId,
    requestedBy: request.requestedBy,
    requiredActor: request.requiredActor,
  });
  if (userIds.length === 0) return [];
  const recipients = await transaction
    .selectFrom("users")
    .select("id")
    .where("id", "in", userIds)
    .where("disabledAt", "is", null)
    .execute();
  const title =
    change.threadId !== null
      ? await threadTitle(transaction, change.threadId)
      : row.originatingConnectionId !== null
        ? await connectionTitle(transaction, row.originatingConnectionId)
        : "Opensteer";
  if (!title) return [];
  const body =
    plainTextExcerpt(requestTitleText(request.presentation), notificationBodyMaxCharacters) ??
    "Input needed";
  return recipients.map(({ id: userId }) => ({
    body,
    connectionId: lineageConnectionId,
    kind: "request-opened",
    occurredAt: request.createdAt,
    sequence: row.revision,
    messageId: null,
    requestId: request.id,
    runId: null,
    title,
    userId,
  }));
}

/** An automation direct message (`send_to_person` without a Run) alerts its anchor task's owner. */
async function programDirectMessageCandidates(
  transaction: Transaction<DatabaseSchema>,
  threadId: ThreadId,
  messageId: MessageId,
  addressed: UserId,
): Promise<readonly NotificationCandidate[]> {
  const thread = await transaction
    .selectFrom("threads")
    .innerJoin("users", "users.id", "threads.createdBy")
    .select(["threads.revision", "threads.originConnectionId"])
    .where("threads.id", "=", threadId)
    .where("threads.createdBy", "=", addressed)
    .where("threads.purpose", "<>", "background-job")
    .where("threads.removedAt", "is", null)
    .where("threads.status", "<>", "archived")
    .where("users.disabledAt", "is", null)
    .executeTakeFirst();
  if (!thread) return [];
  const message = await transaction
    .selectFrom("messages")
    .leftJoin("threadVisits", (join) =>
      join
        .onRef("threadVisits.threadId", "=", "messages.threadId")
        .on("threadVisits.userId", "=", addressed),
    )
    .select([
      "messages.content",
      "messages.createdAt",
      "threadVisits.lastVisitedAt as lastVisitedAt",
    ])
    .select(messageLineageConnection().as("lineageConnectionId"))
    .where("messages.id", "=", messageId)
    .where("messages.threadId", "=", threadId)
    .where("messages.published", "=", true)
    .where("messages.addressedToUserId", "=", addressed)
    .where("messages.runId", "is", null)
    .executeTakeFirst();
  if (!message) return [];
  if (message.lastVisitedAt !== null && message.lastVisitedAt >= message.createdAt) {
    return [];
  }
  const content = ContentPartSchema.array().safeParse(message.content);
  if (!content.success) return [];
  const body = replyBody(content.data);
  if (!body) return [];
  const title = await threadTitle(transaction, threadId);
  if (!title) return [];
  return [
    {
      body,
      connectionId: message.lineageConnectionId ?? thread.originConnectionId,
      kind: "reply-published",
      occurredAt: message.createdAt.toISOString(),
      sequence: thread.revision,
      messageId,
      requestId: null,
      runId: null,
      title,
      userId: addressed,
    },
  ];
}

/** A reply alerts only the person the Run answers directly. */
async function replyCandidates(
  transaction: Transaction<DatabaseSchema>,
  change: { readonly threadId: ThreadId; readonly runId: RunId | null },
  replyMessageId: MessageId,
  addressed?: UserId,
): Promise<readonly NotificationCandidate[]> {
  if (change.runId === null) {
    return addressed !== undefined
      ? programDirectMessageCandidates(transaction, change.threadId, replyMessageId, addressed)
      : [];
  }
  const recipient = await personAnswered(transaction, change, addressed);
  // Work the Home or a chat started on its own finishes quietly unless it explicitly addressed the
  // person.
  if (
    !recipient ||
    ((recipient.homeStarted || recipient.quietChat || recipient.betweenResults) &&
      addressed === undefined)
  )
    return [];
  const reply = await transaction
    .selectFrom("messages")
    .leftJoin("threadVisits", (join) =>
      join
        .onRef("threadVisits.threadId", "=", "messages.threadId")
        .on("threadVisits.userId", "=", recipient.userId),
    )
    .select([
      "messages.content",
      "messages.createdAt",
      "messages.addressedToUserId",
      "messages.runId",
      "messages.sequence",
      "threadVisits.lastVisitedAt as lastVisitedAt",
    ])
    .where("messages.kind", "=", "assistant")
    .where("messages.id", "=", replyMessageId)
    .where("messages.threadId", "=", change.threadId)
    .where("messages.published", "=", true)
    .executeTakeFirst();
  // The person heard of a message to them when it was sent, though a Run also ended on it.
  if (
    !reply ||
    reply.addressedToUserId !== (addressed ?? null) ||
    (addressed !== undefined && reply.runId !== change.runId)
  )
    return [];
  if (reply.lastVisitedAt !== null && reply.lastVisitedAt >= reply.createdAt) {
    return [];
  }
  const content = ContentPartSchema.array().safeParse(reply.content);
  if (!content.success) return [];
  let previewContent: readonly ContentPart[] = content.data;
  if (addressed === undefined && change.runId !== null) {
    const text = content.data
      .flatMap((part) => (part.type === "text" ? [part.text] : []))
      .join("\n");
    if (isThinReply(text)) {
      const answer = await runNotificationAnswer(
        transaction,
        { id: change.runId, threadId: change.threadId },
        replyMessageId,
      );
      if (answer) previewContent = answer.content;
    }
  }
  const body = replyBody(previewContent) ?? replyBody(content.data);
  if (!body) return [];
  return [
    {
      body,
      connectionId: recipient.connectionId,
      kind: "reply-published",
      occurredAt: reply.createdAt.toISOString(),
      sequence: recipient.revision,
      messageId: replyMessageId,
      requestId: null,
      runId: change.runId,
      title: recipient.title,
      userId: recipient.userId,
    },
  ];
}
async function failureCandidates(
  transaction: Transaction<DatabaseSchema>,
  change: { readonly threadId: ThreadId; readonly runId: RunId | null },
  body: string,
  completedAt: Date,
  sequence: string,
): Promise<readonly NotificationCandidate[]> {
  const recipient = await personAnswered(transaction, change);
  if (!recipient || recipient.quietChat) return [];
  const visit = await transaction
    .selectFrom("threadVisits")
    .select("lastVisitedAt")
    .where("threadId", "=", change.threadId)
    .where("userId", "=", recipient.userId)
    .executeTakeFirst();
  if (visit && visit.lastVisitedAt >= completedAt) return [];
  return [
    {
      body,
      connectionId: recipient.connectionId,
      kind: "run-failed",
      occurredAt: completedAt.toISOString(),
      sequence,
      messageId: null,
      requestId: null,
      runId: change.runId,
      title: recipient.title,
      userId: recipient.userId,
    },
  ];
}

/**
 * The person a Run answers, if it answers one directly and they can still
 * open its Thread: work a person started or joined. Assigned results
 * return to the assigner; channel Runs answer where they were asked. A
 * message the Run addressed to its requester (`send_to_person`) reaches them
 * from any task, one inside another included; a background job's never does.
 */
async function personAnswered(
  transaction: Transaction<DatabaseSchema>,
  change: { readonly threadId: ThreadId; readonly runId: RunId | null },
  addressedToUserId?: UserId,
): Promise<{
  readonly title: string;
  readonly userId: UserId;
  readonly revision: string;
  /** The connection whose lineage the Run is in, the same way the Disconnect set reads it. */
  readonly connectionId: string | null;
  /** The Home started this Run's work on its own, and the person neither wrote in it nor waited. */
  readonly homeStarted: boolean;
  /** A chat's own Run, which says nothing by ending (`quietChatRun`). */
  readonly quietChat: boolean;
  /** A helper's result started this Run and others still work: the person hears of it at the end. */
  readonly betweenResults: boolean;
} | null> {
  if (!change.runId) return null;
  const run = await transaction
    .selectFrom("runs")
    .innerJoin("threads", "threads.id", "runs.threadId")
    .innerJoin("users", "users.id", "runs.requestedBy")
    .select([
      "runs.personWaited",
      "runs.revision",
      "runs.assignmentId",
      "runs.replyTarget",
      "runs.requestedBy",
      "threads.parentThreadId",
      "threads.purpose",
      "threads.chat",
      // In the same statement: a connection's Run has its alert handed off through that
      // connection's Disconnect set (F1); your own agents' Runs read nothing more.
      sql<string | null>`coalesce(runs.connection_id, threads.origin_connection_id)`.as(
        "lineageConnectionId",
      ),
    ])
    .select(
      sql<boolean>`exists (select 1 from messages input where
      (input.id = runs.seed_input_id or (input.run_id = runs.id and input.kind = 'input'))
      and input.author->>'kind' = 'human')`.as("personInput"),
    )
    // A platform message with no Run before it: the Home began this work itself.
    .select(
      sql<boolean>`exists (select 1 from thread_inputs seed where
      seed.message_id = runs.seed_input_id and seed.authority_source->>'kind' = 'platform'
      and seed.authority_source->>'sourceRunId' is null
      and seed.authority_source->>'noticeId' is null)`.as("homeStartedSeed"),
    )
    .select(
      sql<boolean>`(exists (select 1 from thread_inputs seed where
      seed.message_id = runs.seed_input_id
      and seed.authority_source->>'cause' = 'assignment-result')
      and exists (select 1 from delegations where delegations.parent_thread_id = runs.thread_id
      and ${outstandingDelegation()}))`.as("betweenResults"),
    )
    .select(quietChatRun("runs").as("quietChat"))
    .where("runs.id", "=", change.runId)
    .where("runs.maintenance", "is", null)
    .where("threads.removedAt", "is", null)
    .where("runs.threadId", "=", change.threadId)
    .where("users.disabledAt", "is", null)
    .executeTakeFirst();
  if (
    !run ||
    (!run.personWaited &&
      !run.personInput &&
      ((!addressedToUserId && run.parentThreadId !== null) || run.purpose === "background-job")) ||
    (addressedToUserId
      ? run.requestedBy !== addressedToUserId
      : run.assignmentId !== null || run.replyTarget !== null)
  )
    return null;
  const title = await threadTitle(transaction, change.threadId);
  if (!title) return null;
  return {
    title,
    userId: run.requestedBy,
    revision: run.revision,
    connectionId: run.lineageConnectionId,
    homeStarted: run.homeStartedSeed && !run.personWaited && !run.personInput,
    quietChat: run.quietChat && !run.personInput,
    // In a chat the person waits for the last of what was handed out, and reads the rest there.
    betweenResults: run.betweenResults && (!run.personWaited || run.chat) && !run.personInput,
  };
}

/** Voice speaks as Opensteer; task notifications name their task. */
/** An agent's own ask is titled by the agent, as the person named it. */
async function connectionTitle(
  transaction: Transaction<DatabaseSchema>,
  connectionId: string,
): Promise<string | null> {
  const connection = await transaction
    .selectFrom("agentConnections")
    .select("label")
    .where("id", "=", connectionId)
    .executeTakeFirst();
  if (!connection) return null;
  return plainTextExcerpt(connection.label, notificationTitleMaxCharacters) ?? "Connected agent";
}

async function threadTitle(
  transaction: Transaction<DatabaseSchema>,
  threadId: ThreadId,
): Promise<string | null> {
  const thread = await transaction
    .selectFrom("threads")
    .select(["threads.title", "threads.purpose"])
    .where("threads.id", "=", threadId)
    .where("threads.removedAt", "is", null)
    .executeTakeFirst();
  if (!thread) return null;
  if (thread.purpose === "voice") return "Opensteer";
  return plainTextExcerpt(thread.title, notificationTitleMaxCharacters) ?? "Task";
}

function failureBody(message: string): string {
  const summary = plainTextExcerpt(
    message,
    notificationBodyMaxCharacters - "Opensteer couldn't finish: ".length,
  );
  return summary ? `Opensteer couldn't finish: ${summary}` : "Opensteer couldn't finish this.";
}

/** What a reply says, as one line: its words, the pages it names, or the files it carries. */
function replyBody(content: readonly ContentPart[]): string | null {
  const words = plainTextExcerpt(
    content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n"),
    notificationBodyMaxCharacters,
  );
  if (words) return words;
  // Historical references may remain in replies; lock screens show only their labels.
  const pages = plainTextExcerpt(
    content
      .flatMap((part) => (isPlaceContentPart(part) ? [placeContentLabel(part)] : []))
      .join(", "),
    notificationBodyMaxCharacters,
  );
  if (pages) return pages;
  const files = content.filter((part) => part.type === "artifact").length;
  if (files === 0) return null;
  return files === 1 ? "Sent a file" : `Sent ${files} files`;
}

/**
 * Host users are notified through their Opensteer Account, so a user with no
 * Account identity is dropped without comment: there is no phone to reach.
 * The owner links an Account once, and the link row is the only place that
 * subject exists.
 */
export async function accountSubjectsForUsers(
  transaction: Transaction<DatabaseSchema>,
  userIds: readonly UserId[],
  issuer?: string,
): Promise<readonly string[]> {
  if (userIds.length === 0) return [];
  const linked = await personalLinkSubjectForOwner(transaction, userIds, issuer);
  return linked ? [linked] : [];
}

async function personalLinkSubjectForOwner(
  transaction: Transaction<DatabaseSchema>,
  userIds: readonly UserId[],
  issuer?: string,
): Promise<string | null> {
  const owner = await transaction
    .selectFrom("users")
    .select("users.id")
    .where("users.id", "in", [...userIds])
    .where("users.id", "=", personalOwner)
    .where("users.disabledAt", "is", null)
    .executeTakeFirst();
  if (!owner) return null;
  const link = await transaction
    .selectFrom("personalRemoteAccountLink")
    .select("subject")
    .where("singletonKey", "=", "opensteer-account")
    .where("state", "=", "active")
    .$if(issuer !== undefined, (query) => query.where("issuer", "=", issuer!))
    .executeTakeFirst();
  return link?.subject ?? null;
}

/**
 * The connection a Request belongs to, as the Disconnect set attributes it
 * (`connection-disconnect.ts`, its `request` rows): the originating Run's, occurrence's or Watch
 * activation's connection (or its automation's origin), the asking agent's own, else the task's
 * origin. Null for your own agents' Requests on your own tasks. `requests` is unaliased.
 */
function requestLineageConnection() {
  return sql<string | null>`coalesce(
    (select lineage_run.connection_id from runs lineage_run
      where lineage_run.id = requests.originating_run_id),
    (select coalesce(lineage_occurrence.connection_id, lineage_trigger.origin_connection_id)
      from trigger_occurrences lineage_occurrence
      join triggers lineage_trigger on lineage_trigger.id = lineage_occurrence.trigger_id
      where lineage_occurrence.id = requests.originating_occurrence_id),
    (select coalesce(lineage_watch.connection_id, lineage_trigger.origin_connection_id)
      from trigger_watch_activations lineage_watch
      join triggers lineage_trigger on lineage_trigger.id = lineage_watch.trigger_id
      where lineage_watch.id = requests.originating_watch_activation_id),
    requests.originating_connection_id,
    (select lineage_thread.origin_connection_id from threads lineage_thread
      where lineage_thread.id = requests.originating_thread_id))`;
}

/**
 * The connection an automation direct message belongs to: its trigger occurrence's or Watch
 * activation's connection (or its automation's origin). Callers fall back to the anchor task's
 * origin when null. `messages` is unaliased.
 */
function messageLineageConnection() {
  return sql<string | null>`coalesce(
    (select coalesce(lineage_occurrence.connection_id, lineage_trigger.origin_connection_id)
      from trigger_occurrences lineage_occurrence
      join triggers lineage_trigger on lineage_trigger.id = lineage_occurrence.trigger_id
      where lineage_occurrence.id = messages.author->>'occurrenceId'),
    (select coalesce(lineage_watch.connection_id, lineage_trigger.origin_connection_id)
      from trigger_watch_activations lineage_watch
      join triggers lineage_trigger on lineage_trigger.id = lineage_watch.trigger_id
      where lineage_watch.id = messages.author->>'activationId'),
    (select lineage_trigger.origin_connection_id
      from triggers lineage_trigger
      where lineage_trigger.id = messages.author->>'triggerId'))`;
}

/** The connection row held for a hand-off, when it is live: and its narrowed floor, if any. */
async function connectionFloor(
  tx: Kysely<DatabaseSchema>,
  connectionId: string,
): Promise<{ readonly minimumGrantRevision: number | null } | null> {
  const connection = await tx
    .selectFrom("agentConnections")
    .select(["cleanupMinimumGrantRevision", liveConnection(tx).as("live")])
    .where("id", "=", connectionId)
    .forShare()
    .executeTakeFirst();
  return connection?.live
    ? { minimumGrantRevision: connection.cleanupMinimumGrantRevision ?? null }
    : null;
}

/** What a connection's alert speaks for: its Request, its Run, or an automation direct message. */
type PublicationSubject =
  | { readonly kind: "request"; readonly id: RequestId }
  | { readonly kind: "run"; readonly id: RunId }
  | { readonly kind: "message"; readonly id: MessageId };

function publicationSubject(entry: NotificationPublication): PublicationSubject | null {
  if (entry.kind === "request-opened")
    return entry.requestId ? { kind: "request", id: entry.requestId } : null;
  if (entry.runId) return { kind: "run", id: entry.runId };
  if (entry.kind === "reply-published" && entry.messageId)
    return { kind: "message", id: entry.messageId };
  return null;
}

/**
 * The alert is still the live connection's to send: its Request still pending (below), its
 * Run not admitted under a grant below a narrowed grant's floor, or its direct message still
 * on a live Thread.
 */
function stillTheConnections(subject: PublicationSubject, minimumGrantRevision: number | null) {
  if (subject.kind === "request") return stillTheConnectionsToAsk(subject.id, minimumGrantRevision);
  if (subject.kind === "message")
    return sql<boolean>`exists (
      select 1 from messages m
      join threads t on t.id = m.thread_id
      left join trigger_occurrences o on o.id = m.author->>'occurrenceId'
      left join trigger_watch_activations w on w.id = m.author->>'activationId'
      where m.id = ${subject.id} and m.published and t.removed_at is null and t.status <> 'archived'
        and not coalesce(
          coalesce(o.admitted_grant_revision, w.admitted_grant_revision)
            < ${minimumGrantRevision}::integer,
          false))`;
  return sql<boolean>`exists (
    select 1 from runs r where r.id = ${subject.id}
      and not coalesce(r.admitted_grant_revision < ${minimumGrantRevision}::integer, false))`;
}

/**
 * The Request is pending and not below a narrowed grant's floor: what the Disconnect set's
 * `request` rows would not cancel. The grant it was asked under is its originating Run's,
 * occurrence's or Watch's, its operation's, or its proposer's, as there.
 */
function stillTheConnectionsToAsk(requestId: RequestId, minimumGrantRevision: number | null) {
  return sql<boolean>`exists (
    select 1 from requests q
    left join runs r on r.id = q.originating_run_id
    left join trigger_occurrences o on o.id = q.originating_occurrence_id
    left join trigger_watch_activations w on w.id = q.originating_watch_activation_id
    left join agent_operations op on op.request_id = q.id
    where q.id = ${requestId} and q.status = 'pending'
      and not coalesce(
        coalesce(r.admitted_grant_revision, o.admitted_grant_revision, w.admitted_grant_revision,
          op.grant_revision, (q.command->'proposer'->>'grantRevision')::integer)
          < ${minimumGrantRevision}::integer,
        false))`;
}
