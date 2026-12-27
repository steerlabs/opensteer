import { posix } from "node:path";
import { threadExecutionAdmitted } from "./resource-access.js";
import { environmentAgentsOff } from "./device-store.js";
import { executionDate } from "./personal-transaction.js";
import { isDeepStrictEqual } from "node:util";
import {
  MessageContentSchema,
  nonTerminalRunStatuses,
  createId,
  isAbsoluteThreadFolder,
  OpensteerError,
  type MessageId,
  type RunnerId,
  type RunId,
  type ThreadId,
  type UserId,
} from "@opensteer/core";
import type { HostApiCommand, ReplyFolderResult } from "@opensteer/protocol";
import { sql, type Kysely } from "kysely";
import type { DatabaseSchema, ThreadRow } from "./schema.js";
import { commitPersonalMutation, type PersonalMutationTransaction } from "./personal-mutation.js";
import { requirePersonalOwner } from "./personal-settings-store.js";
import { threadContextLineage } from "./run-personal-context.js";
import {
  findCommandByIdempotency,
  idempotencyConflict,
  jsonValue,
  lockCommandIdempotency,
  principalIdForUser,
} from "./store-primitives.js";
import { prepareThreadInsertion } from "./thread-insertion.js";
import { publishThreadSummary } from "./thread-status.js";
import { unreadTaskContribution } from "./personal-attention-store.js";
import { keptMessageSql } from "./thread-row-mappers.js";

type HistoryCommand = Extract<
  HostApiCommand,
  { type: "thread.fork" | "thread.rewind" | "thread.markUnread" | "thread.reminder" }
>;

function missing(): never {
  throw new OpensteerError({
    code: "not_found",
    message: "That message is no longer in this task.",
  });
}

type Fork = Extract<HistoryCommand, { type: "thread.fork" }>;
type ReplySource = { runnerId: RunnerId; runId: RunId; bindingGeneration: number };
type OpenReply = (
  source: ReplySource,
  folder: string,
) => Promise<ReplyFolderResult | { reason: "offline" | "unsupported" }>;
const chatOnly = {
  missing: "there’s no saved folder for this reply on this computer.",
  outside: "the task folder is outside Agent home.",
  root: "the task didn’t use a subfolder of Agent home.",
  away: "the task ran on another computer.",
  size: "the folder exceeded the copy limit.",
  full: "the disk is full.",
  unavailable: "the computer couldn’t copy the files.",
  offline: "the computer is offline.",
  unsupported: "this computer can’t copy reply folders.",
} as const;

// Only the personal command door reaches this read. Derive the attempt and computer
// here, then read again under the source task lock before publishing the new task.
async function readReply(
  db: Kysely<DatabaseSchema>,
  userId: UserId,
  threadId: ThreadId,
  messageId: MessageId,
) {
  const row = await db
    .selectFrom("threads")
    .innerJoin("messages", "messages.threadId", "threads.id")
    .innerJoin("transcriptItems as item", "item.messageId", "messages.id")
    .innerJoin("executionEnvironments as env", "env.id", "threads.environmentId")
    .innerJoin("personalSettings as home", "home.ownerId", "threads.createdBy")
    .leftJoin("runs", (join) =>
      join
        .onRef("runs.id", "=", "messages.runId")
        .onRef("runs.threadId", "=", "threads.id")
        .onRef("runs.environmentId", "=", "env.id")
        .onRef("runs.terminalReplyMessageId", "=", "messages.id")
        .on("runs.status", "=", "completed")
        .on("runs.requestedBy", "=", userId)
        .on("runs.connectionId", "is", null),
    )
    .leftJoin("runAttempts as attempt", (join) =>
      join
        .onRef("attempt.runId", "=", "runs.id")
        .onRef("attempt.bindingGeneration", "=", "runs.bindingGeneration")
        .on("attempt.status", "=", "current")
        .onRef("attempt.runnerId", "=", "env.runnerId")
        .onRef("attempt.runnerId", "=", "home.agentHomeComputerId")
        .onRef("attempt.agentHomePath", "=", "home.agentHomePath")
        .on("home.agentHomeRebind", "=", false),
    )
    .select([
      "threads.folder",
      "threads.forkedFrom",
      "runs.id as terminalRunId",
      "home.agentHomePath",
      "home.agentHomeComputerId",
      "env.runnerId as computer",
      "messages.runId as messageRunId",
      "threads.environmentId",
      "threads.harnessInstanceId",
      "attempt.runId",
      "attempt.runnerId",
      "attempt.bindingGeneration",
    ])
    .where("threads.id", "=", threadId)
    .where("threads.createdBy", "=", userId)
    .where("threads.purpose", "=", "task")
    .where("threads.removedAt", "is", null)
    .where("threads.originConnectionId", "is", null)
    .where("messages.id", "=", messageId)
    .where("messages.kind", "=", "assistant")
    .where("messages.published", "=", true)
    .where("item.visible", "=", true)
    .where(threadExecutionAdmitted(userId))
    .where(sql<boolean>`not ${environmentAgentsOff(sql.ref("threads.environmentId"))}`)
    .executeTakeFirst();
  if (!row) return;
  const lineage = await threadContextLineage(db, threadId, userId);
  return lineage.personLineage && lineage.personalContext ? row : undefined;
}

async function replySource(db: Kysely<DatabaseSchema>, userId: UserId, command: Fork) {
  const selected = (await readReply(db, userId, command.threadId, command.messageId)) ?? missing();
  const parent = selected.forkedFrom;
  const original = selected.messageRunId
    ? { threadId: command.threadId, messageId: command.messageId }
    : parent?.copyMessageId === command.messageId
      ? parent.original
      : null;
  if (!original) missing();
  // Only the selected copied reply can refer to the original. Revalidate it
  // directly even if the person has made or removed intermediate forks.
  const source = selected.messageRunId
    ? selected
    : await readReply(db, userId, original.threadId, original.messageId);
  if (source && (!source.terminalRunId || source.environmentId !== selected.environmentId))
    missing();
  return { selected, original, source };
}

function withoutFolder(
  source: Awaited<ReturnType<typeof readReply>>,
): keyof typeof chatOnly | null {
  if (!source) return "missing";
  if (source.computer !== source.agentHomeComputerId) return "away";
  if (!source.folder || source.folder === source.agentHomePath) return "root";
  if (
    isAbsoluteThreadFolder(source.folder) &&
    !posix.normalize(source.folder).startsWith((source.agentHomePath ?? "") + "/")
  )
    return "outside";
  return null;
}

async function prepareFork(
  db: Kysely<DatabaseSchema>,
  userId: UserId,
  command: Fork,
  open?: OpenReply,
) {
  if (await findCommandByIdempotency(db, userId, command.idempotencyKey)) return null;
  const anchor = await replySource(db, userId, command);
  const { runId, runnerId, bindingGeneration } = anchor.source ?? {};
  // Parallel deliveries have separate destinations. Only the transaction that
  // wins the idempotency key keeps its own, never a sibling's, directory.
  const id = createId("thread");
  const name = forkFolder(id);
  const reason = withoutFolder(anchor.source);
  const result = reason
    ? ({ reason } as const)
    : !runId || !runnerId || !bindingGeneration
      ? { reason: "missing" as const }
      : open
        ? await open({ runId, runnerId, bindingGeneration }, name)
        : { reason: "unsupported" as const };
  return {
    id,
    anchor,
    folder: "savedId" in result ? name : null,
    details: "savedId" in result ? result : { chatOnly: "Chat only: " + chatOnly[result.reason] },
  };
}

const forkFolder = (id: ThreadId) => "Forks/try-" + id.slice(4).replaceAll("-", "");

// Only the Home sees task rows. Only the Runner sees directories. Match
// opaque names, preserving Done tasks and anyone still using a nested folder.
export async function unusedReplyFolders(
  db: Kysely<DatabaseSchema>,
  home: string,
  keys: readonly string[],
) {
  if (!keys.length) return [];
  const live = new Set<string>();
  const tasks = await db
    .selectFrom("threads")
    .select(["id", "folder"])
    .where("removedAt", "is", null)
    .execute();
  for (const { id, folder } of tasks) {
    live.add(forkFolder(id));
    if (folder) {
      const path = posix.relative(home, posix.resolve(home, folder));
      live.add(path.split("/").slice(0, 2).join("/"));
    }
  }
  const ids = keys
    .filter((k) => k.startsWith("save-"))
    .map((k) => k.slice(5, k.lastIndexOf("-")) as RunId);
  if (ids.length) {
    const kept = await db
      .selectFrom("runs")
      .innerJoin("threads", "threads.id", "runs.threadId")
      .select(["runs.id", "runs.bindingGeneration"])
      .where("runs.id", "in", ids)
      .where("threads.removedAt", "is", null)
      .execute();
    for (const { id, bindingGeneration } of kept) live.add("save-" + id + "-" + bindingGeneration);
  }
  return keys.filter((key) => !live.has(key));
}

async function forkDetails(
  tx: PersonalMutationTransaction,
  thread: ThreadRow,
  messageId: MessageId,
) {
  const base =
    (thread.forkedFrom?.copyMessageId
      ? thread.title.replace(/ · [0-9]+$/u, "")
      : thread.title
    ).slice(0, 225) + " · ";
  const titles = await tx
    .selectFrom("threads")
    .select("title")
    .where("createdBy", "=", thread.createdBy)
    .where(sql<boolean>`starts_with(title,${base})`)
    .execute();
  const taken = new Set(titles.map((t) => t.title));
  let n = 2;
  while (taken.has(base + n)) n++;
  return { title: base + n, from: { messageId, copyMessageId: createId("message") } };
}

export async function changeTaskHistory(
  database: Kysely<DatabaseSchema>,
  userId: UserId,
  command: HistoryCommand,
  open?: OpenReply,
  discard?: (runnerId: RunnerId, folder: string) => Promise<void>,
) {
  // Never hold a database lock across a request to the Runner.
  const fork =
    command.type === "thread.fork" && command.withFiles
      ? await prepareFork(database, userId, command, open)
      : null;
  const commit = commitPersonalMutation(database, async (tx, mutation) => {
    await requirePersonalOwner(tx, userId);
    const { type, idempotencyKey, ...payload } = command;
    await lockCommandIdempotency(tx, userId, idempotencyKey);
    const existing = await findCommandByIdempotency(tx, userId, idempotencyKey);
    if (existing && (existing.type !== type || !isDeepStrictEqual(existing.payload, payload)))
      throw idempotencyConflict(idempotencyKey);
    const source = tx
      .selectFrom("threads")
      .selectAll()
      .where("id", "=", command.threadId)
      .where("createdBy", "=", userId)
      .where("purpose", "=", "task")
      .where("removedAt", "is", null);
    const observed = (await source.executeTakeFirst()) ?? missing();
    // A copy keeps the words but none of what tells whose they were, so it would hand a chat's or
    // another agent's to the person's own agent, with all it may use.
    if (type === "thread.fork") {
      const lineage = await threadContextLineage(tx, observed.id, userId);
      if (observed.originConnectionId || !lineage.personLineage || !lineage.personalContext)
        conflict("A chat or another agent takes part in this task, so it can’t be forked.");
    }
    if (existing?.threadId) {
      if (command.type !== "thread.rewind")
        return { type: command.type, threadId: existing.threadId };
      const original = await tx
        .selectFrom("messages")
        .select("content")
        .where("threadId", "=", command.threadId)
        .where("id", "=", command.messageId)
        .executeTakeFirstOrThrow();
      return { type: command.type, content: MessageContentSchema.parse(original.content) };
    }
    const insert =
      type === "thread.fork"
        ? await prepareThreadInsertion(tx, {
            createdBy: userId,
            environmentId: observed.environmentId,
            harnessInstanceId: observed.harnessInstanceId,
          })
        : null;
    const actorPrincipalId = await principalIdForUser(tx, userId);
    const thread = (await source.forNoKeyUpdate().executeTakeFirst()) ?? missing();
    const threadId = insert ? (fork?.id ?? createId("thread")) : thread.id;
    let content;
    if (command.type === "thread.markUnread" || command.type === "thread.reminder") {
      const now = executionDate(tx);
      const before = await unreadTaskContribution(tx, thread.id);
      if (command.type === "thread.markUnread") {
        await tx
          .updateTable("threads")
          .set({ markedUnreadAt: now })
          .where("id", "=", thread.id)
          .execute();
      } else {
        mutation.react({ type: "deadlinesChanged" });
        const until = command.until ? new Date(command.until) : null;
        if (until) {
          if (until <= now) conflict("That time has passed. Choose another time.");
          if (thread.doneAt || thread.status === "archived")
            conflict("Reopen this task before snoozing.");
          if (
            await tx
              .selectFrom("runs")
              .select("id")
              .where("threadId", "=", thread.id)
              .where("status", "=", "queued")
              .executeTakeFirst()
          )
            conflict("Wait for the queued reply to start.");
          if (
            await tx
              .selectFrom("requests")
              .select("id")
              .where("originatingThreadId", "=", thread.id)
              .where("status", "=", "pending")
              .where("kind", "!=", "person.question")
              .executeTakeFirst()
          )
            conflict("Resolve pending approvals before snoozing.");
        }
        await tx
          .updateTable("threads")
          .set({
            snoozedUntil: until,
            ...(!until && thread.snoozedUntil ? { markedUnreadAt: now } : {}),
          })
          .where("id", "=", thread.id)
          .execute();
      }
      mutation.count("unreadTaskCount", (await unreadTaskContribution(tx, thread.id)) - before);
    } else {
      const target = await tx
        .selectFrom("messages")
        .innerJoin("transcriptItems as item", "item.messageId", "messages.id")
        .selectAll("messages")
        .select("item.position")
        .where("messages.threadId", "=", thread.id)
        .where("messages.id", "=", command.messageId)
        .where("messages.published", "=", true)
        .where("item.visible", "=", true)
        .where("messages.kind", "in", ["input", "assistant"])
        .executeTakeFirst();
      if (!target?.position) missing();
      if (
        thread.harnessInstanceId !== observed.harnessInstanceId ||
        thread.environmentId !== observed.environmentId
      )
        throw new OpensteerError({
          code: "conflict",
          message: "The computer or AI changed. Try again.",
        });
      if (command.type === "thread.rewind") {
        if (
          target.author.kind !== "human" ||
          target.author.principalId !== actorPrincipalId ||
          target.kind !== "input"
        )
          missing();
        if (thread.revision !== command.expectedRevision)
          conflict("This task changed. Review the conversation before editing.");
        await rewind(tx, thread, target.position, target.sequence, mutation.sequence);
        content = MessageContentSchema.parse(target.content);
        mutation.resetScope(`thread:${threadId}`);
      } else if (insert) {
        const selectedRun =
          target.runId ??
          (
            await tx
              .selectFrom("threadInputs")
              .select("runId")
              .where("messageId", "=", target.id)
              .executeTakeFirst()
          )?.runId;
        if (
          selectedRun &&
          (await tx
            .selectFrom("runs")
            .select("id")
            .where("id", "=", selectedRun)
            .where("status", "in", nonTerminalRunStatuses)
            .executeTakeFirst())
        )
          conflict("Wait for this reply to finish or stop it before forking.");
        if (
          command.type === "thread.fork" &&
          command.withFiles &&
          (!fork || !isDeepStrictEqual(fork.anchor, await replySource(tx, userId, command)))
        )
          missing();
        const details = fork ? await forkDetails(tx, thread, target.id) : null;
        await insert({
          id: threadId,
          createdByPrincipalId: actorPrincipalId,
          lineageRootThreadId: threadId,
          parentThreadId: null,
          purpose: "task",
          status: "idle",
          accessMode: thread.accessMode,
          folder: fork ? fork.folder : thread.folder,
          modelSelection: jsonValue(thread.modelSelection),
          title: details?.title ?? thread.title.slice(0, 235) + " fork",
          titleSource: "chosen",
          icon: thread.icon,
          iconSource: thread.iconSource,
          forkAfterMessageId: !fork && target.kind === "assistant" ? target.id : null,
          forkedFrom: jsonValue({
            threadId: thread.id,
            title: thread.title,
            ...details?.from,
            ...fork?.details,
            ...(fork ? { original: fork.anchor.original } : {}),
          }),
        });
        await copyConversation(
          tx,
          thread,
          threadId,
          target.position,
          mutation.sequence,
          details?.from,
        );
      }
    }
    await tx
      .insertInto("commands")
      .values({
        type,
        threadId,
        actorPrincipalId,
        authoritySource: jsonValue({ kind: "user-session", userId }),
        environmentId: thread.environmentId,
        id: createId("command"),
        idempotencyKey,
        payload: jsonValue(payload),
        requestedBy: userId,
        runId: null,
        status: "succeeded",
        dispatcherId: null,
        lastError: null,
      })
      .execute();
    await publishThreadSummary(tx, threadId);
    if (command.type === "thread.rewind") return { type: command.type, content: content! };
    return { type: command.type, threadId };
  });
  let kept = false;
  try {
    const result = await commit;
    kept = "threadId" in result && result.threadId === fork?.id;
    return result;
  } finally {
    if (!kept && discard && fork?.folder && fork.anchor.source?.runnerId) {
      // A failed acknowledgement can mask a committed transaction. Leave it
      // for collection if the database or the Runner cannot confirm.
      const { runnerId, agentHomePath } = fork.anchor.source;
      const unused = await unusedReplyFolders(database, agentHomePath!, [fork.folder]).catch(
        () => [],
      );
      if (unused.length) await discard(runnerId, fork.folder).catch(() => {});
    }
  }
}

// Copy the conversation, never the work graph. The new task has no provider, input or Run bindings.
async function copyConversation(
  tx: PersonalMutationTransaction,
  source: ThreadRow,
  threadId: ThreadId,
  position: string,
  revision: string,
  anchor?: { messageId: MessageId; copyMessageId: MessageId },
) {
  await sql`insert into messages (id,thread_id,sequence,author,actor_principal_id,kind,content,created_at,published,phase,quote)
    select case when messages.id=${anchor?.messageId ?? null} then ${anchor?.copyMessageId ?? null} else 'msg_'||gen_random_uuid() end, ${threadId}, messages.sequence, messages.author,messages.actor_principal_id,
      messages.kind,messages.content,messages.created_at,true,messages.phase,messages.quote
    from messages join transcript_items item on item.message_id=messages.id
    where messages.thread_id=${source.id} and messages.published and ${keptMessageSql()}
      and item.visible and item.position<=${position} and messages.kind in ('input','assistant')`.execute(
    tx,
  );
  await sql`insert into transcript_items (id,thread_id,kind,message_id,position,revision,visible,is_turn_start,created_at,view,refs)
    select copy.id,copy.thread_id,'message',copy.id,item.position,${revision},true,item.is_turn_start,
      copy.created_at,(item.view - 'edit' - 'delivery') || '{"edited":false}',item.refs
    from messages copy join messages original on original.thread_id=${source.id} and original.sequence=copy.sequence
      join transcript_items item on item.message_id=original.id where copy.thread_id=${threadId}`.execute(
    tx,
  );
  await tx
    .updateTable("threads")
    .set({ nextMessageSequence: source.nextMessageSequence, nextTranscriptPosition: position })
    .where("id", "=", threadId)
    .execute();
}

function conflict(message: string): never {
  throw new OpensteerError({ code: "conflict", message });
}

async function rewind(
  tx: PersonalMutationTransaction,
  thread: ThreadRow,
  position: string,
  sequence: string,
  revision: string,
) {
  const id = thread.id;
  if (thread.doneAt || thread.status === "archived") conflict("Reopen the task before editing.");
  if (
    thread.unconfirmedStopRunId ||
    (await tx
      .selectFrom("runs")
      .select("id")
      .where("threadId", "=", id)
      .where("status", "in", nonTerminalRunStatuses)
      .executeTakeFirst())
  )
    conflict("Stop the current reply before editing.");
  if (thread.backgroundWork?.items.length) conflict("Stop the work left running before editing.");
  if (thread.pendingRequestCount) conflict("Resolve the pending request before editing.");
  if (
    await tx
      .selectFrom("delegations")
      .select("id")
      .where("status", "=", "open")
      .where((eb) => eb.or([eb("parentThreadId", "=", id), eb("childThreadId", "=", id)]))
      .executeTakeFirst()
  )
    conflict("Wait for delegated work to finish or stop it before editing.");
  if (
    await tx
      .selectFrom("threadInputs")
      .select("messageId")
      .where("threadId", "=", id)
      .where("state", "in", ["pending", "claimed", "unknown"])
      .where("policy", "!=", "report")
      .executeTakeFirst()
  )
    conflict("Resolve waiting messages before editing.");
  const before = await unreadTaskContribution(tx, id);
  await tx
    .updateTable("providerSessions")
    .set({ active: false, updatedAt: executionDate(tx) })
    .where("threadId", "=", id)
    .where("active", "=", true)
    .execute();
  // A reordered waiting message may have been sent before the one above it.
  // Only records without a drawn position (such as reports) follow send order.
  const discarded = sql<boolean>`coalesce((select t.position >= ${position}
    from transcript_items t where t.id=messages.id and t.visible),messages.sequence >= ${sequence})`;
  const reports = await tx
    .selectFrom("threadInputs")
    .select("messageId")
    .where("threadId", "=", id)
    .where("policy", "=", "report")
    .where("state", "in", ["pending", "unknown"])
    .where(
      "messageId",
      "in",
      tx.selectFrom("messages").select("id").where("threadId", "=", id).where(discarded),
    )
    .orderBy("messageId")
    .forNoKeyUpdate()
    .execute();
  if (reports.length)
    await tx
      .updateTable("threadInputs")
      .set({ state: "cancelled", cancelReason: "withdrawn", updatedAt: executionDate(tx) })
      .where(
        "messageId",
        "in",
        reports.map((r) => r.messageId),
      )
      .execute();
  // Keep ids, sequence numbers and command receipts stable for late acknowledgements.
  await tx
    .selectFrom("messages")
    .select("id")
    .where("threadId", "=", id)
    .where(discarded)
    .orderBy("id")
    .forNoKeyUpdate()
    .execute();
  await tx
    .updateTable("messages")
    .set({ published: false })
    .where("threadId", "=", id)
    .where(discarded)
    .where("published", "=", true)
    .execute();
  await tx
    .selectFrom("transcriptItems")
    .select("id")
    .where("threadId", "=", id)
    .where("position", ">=", position)
    .orderBy("id")
    .forNoKeyUpdate()
    .execute();
  await tx
    .updateTable("transcriptItems")
    .set({ visible: false, isTurnStart: false, revision })
    .where("threadId", "=", id)
    .where("position", ">=", position)
    .where("visible", "=", true)
    .execute();
  const reply = await tx
    .selectFrom("messages")
    .innerJoin("transcriptItems as item", "item.messageId", "messages.id")
    .select(["messages.id", "item.view"])
    .where("messages.threadId", "=", id)
    .where("item.visible", "=", true)
    .where("messages.kind", "=", "assistant")
    .orderBy("item.position", "desc")
    .executeTakeFirst();
  await tx
    .updateTable("threads")
    .set({
      status: "idle",
      rewindOrdinal: thread.nextRunOrdinal,
      updatedAt: executionDate(tx),
      forkAfterMessageId:
        (
          await tx
            .selectFrom("messages")
            .select("id")
            .where("threadId", "=", id)
            .where("published", "=", true)
            .orderBy("sequence", "desc")
            .executeTakeFirst()
        )?.id === reply?.id
          ? (reply?.id ?? null)
          : null,
      lastReplyMessageId: reply?.id ?? null,
      lastReplyPreview: reply?.view.preview ?? null,
      failureCode: null,
      failureProviderCode: null,
      failurePreview: null,
      limitRecovery: null,
      usageLimitResetAt: null,
      latestRunCompletedAt: null,
      markedUnreadAt: null,
      latestDirectMessageAt: null,
      latestPlace: null,
      // The agent may have written it after the message being edited; it writes the next one.
      taskList: null,
    })
    .where("id", "=", id)
    .execute();
  await commitPersonalMutation(tx, async (_, mutation) =>
    mutation.count("unreadTaskCount", -before),
  );
}

// The Home's deadline loop also drains overdue reminders after a restart.
export async function wakeTaskReminders(database: Kysely<DatabaseSchema>, now: Date) {
  return commitPersonalMutation(database, async (tx, mutation) => {
    const due = await tx
      .selectFrom("threads")
      .select(["id", "snoozedUntil"])
      .where("snoozedUntil", "<=", now)
      .orderBy("id")
      .limit(64)
      .forNoKeyUpdate()
      .execute();
    for (const row of due) {
      const before = await unreadTaskContribution(tx, row.id);
      await tx
        .updateTable("threads")
        .set({ snoozedUntil: null, markedUnreadAt: sql`greatest(marked_unread_at,snoozed_until)` })
        .where("id", "=", row.id)
        .execute();
      mutation.count("unreadTaskCount", (await unreadTaskContribution(tx, row.id)) - before);
      await publishThreadSummary(tx, row.id);
    }
    return due.length;
  });
}
