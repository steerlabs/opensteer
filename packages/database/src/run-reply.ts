import {
  ContentPartSchema,
  contentSaysSomething,
  isHousekeepingTool,
  isThinReply,
  retainedAnswerIds,
  selectNotificationAnswerId,
  type ContentPart,
  type MessageId,
  type MessagePhase,
  type RunId,
  type ThreadId,
  type TurnReplyEntry,
} from "@opensteer/core";
import type { Transaction } from "kysely";
import type { DatabaseSchema } from "./schema.js";

export interface RunReplyMessage {
  readonly content: readonly ContentPart[];
  readonly id: MessageId;
  readonly sequence: string;
}

interface StretchMessage extends RunReplyMessage {
  readonly phase: MessagePhase | null;
}

const stretchMessageLimit = 64;
const stretchTranscriptLimit = 64;

function messageText(content: readonly ContentPart[]): string {
  return content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
}

function assistantEntry(message: StretchMessage): Extract<TurnReplyEntry, { kind: "assistant" }> {
  return {
    kind: "assistant",
    id: message.id,
    text: messageText(message.content),
    phase: message.phase,
    hasRichParts: message.content.some((part) => part.type !== "text"),
  };
}

async function readRunTerminalReply(
  transaction: Transaction<DatabaseSchema>,
  run: { readonly id: RunId; readonly threadId: ThreadId },
  terminalMessageId?: MessageId | null,
): Promise<StretchMessage | null> {
  if (terminalMessageId) {
    const message = await transaction
      .selectFrom("messages")
      .select(["content", "id", "phase", "sequence"])
      .where("id", "=", terminalMessageId)
      .where("threadId", "=", run.threadId)
      .where("runId", "=", run.id)
      .where("kind", "=", "assistant")
      .where("addressedToUserId", "is", null)
      .executeTakeFirst();
    if (!message) return null;
    const content = ContentPartSchema.array().parse(message.content);
    return contentSaysSomething(content)
      ? { content, id: message.id, phase: message.phase, sequence: message.sequence }
      : null;
  }
  // Read back from the newest one at a time: an engine that ended on an empty
  // result is the only reason the newest is not the answer.
  let before: string | null = null;
  for (;;) {
    const message = await transaction
      .selectFrom("messages")
      .select(["content", "id", "phase", "sequence"])
      .where("threadId", "=", run.threadId)
      .where("runId", "=", run.id)
      .where("kind", "=", "assistant")
      .where("addressedToUserId", "is", null)
      .$if(before !== null, (query) => query.where("sequence", "<", before ?? "0"))
      .orderBy("sequence", "desc")
      .limit(1)
      .executeTakeFirst();
    if (!message) return null;
    const content = ContentPartSchema.array().parse(message.content);
    if (contentSaysSomething(content)) {
      return { content, id: message.id, phase: message.phase, sequence: message.sequence };
    }
    before = message.sequence;
  }
}

/**
 * A Run's reply: the last message its agent wrote that says something — text
 * or a file. Recorded on `runs.terminalReplyMessageId` and used wherever a
 * caller needs the Run's terminal message itself.
 */
export async function runReply(
  transaction: Transaction<DatabaseSchema>,
  run: { readonly id: RunId; readonly threadId: ThreadId },
): Promise<{ readonly content: readonly ContentPart[]; readonly id: MessageId } | null> {
  const reply = await readRunTerminalReply(transaction, run);
  return reply ? { content: reply.content, id: reply.id } : null;
}

interface LoadedRunStretch {
  readonly terminal: StretchMessage;
  readonly byId: ReadonlyMap<MessageId, StretchMessage>;
  readonly entries: readonly TurnReplyEntry[];
  readonly hasToolEvidence: boolean;
}

async function loadRunStretch(
  transaction: Transaction<DatabaseSchema>,
  run: { readonly id: RunId; readonly threadId: ThreadId },
  options: { readonly terminalMessageId?: MessageId | null },
): Promise<LoadedRunStretch | null> {
  const terminal = await readRunTerminalReply(transaction, run, options.terminalMessageId);
  if (!terminal) return null;

  // Find the nearest non-assistant boundary (steer, continuation, or resumed attempt input)
  // before `terminal` so earlier stretches never bleed into this stretch.
  const boundary = await transaction
    .selectFrom("messages")
    .select("sequence")
    .where("threadId", "=", run.threadId)
    .where("runId", "=", run.id)
    .where("sequence", "<", terminal.sequence)
    .where("kind", "!=", "assistant")
    .orderBy("sequence", "desc")
    .limit(1)
    .executeTakeFirst();
  const afterSequence = boundary?.sequence ?? null;

  const tailRows = await transaction
    .selectFrom("messages")
    .select(["id", "content", "phase", "sequence"])
    .where("threadId", "=", run.threadId)
    .where("runId", "=", run.id)
    .where("kind", "=", "assistant")
    .where("addressedToUserId", "is", null)
    .where("sequence", "<=", terminal.sequence)
    .$if(afterSequence !== null, (query) => query.where("sequence", ">", afterSequence!))
    .orderBy("sequence", "desc")
    .limit(stretchMessageLimit)
    .execute();

  // If the stretch exceeded `stretchMessageLimit`, also load any earlier explicit `final_answer`
  // messages between the stretch boundary and the oldest loaded tail row.
  let earlierFinalRows: typeof tailRows = [];
  if (tailRows.length === stretchMessageLimit) {
    const oldestTailSequence = tailRows.at(-1)!.sequence;
    earlierFinalRows = await transaction
      .selectFrom("messages")
      .select(["id", "content", "phase", "sequence"])
      .where("threadId", "=", run.threadId)
      .where("runId", "=", run.id)
      .where("kind", "=", "assistant")
      .where("addressedToUserId", "is", null)
      .where("phase", "=", "final_answer")
      .where("sequence", "<", oldestTailSequence)
      .$if(afterSequence !== null, (query) => query.where("sequence", ">", afterSequence!))
      .orderBy("sequence", "asc")
      .execute();
  }

  const stretch: StretchMessage[] = [];
  for (const row of [...earlierFinalRows, ...tailRows.reverse()]) {
    const content = ContentPartSchema.array().parse(row.content);
    if (!contentSaysSomething(content)) continue;
    stretch.push({
      id: row.id,
      content,
      phase: row.phase,
      sequence: row.sequence,
    });
  }
  const byId = new Map<MessageId, StretchMessage>();
  for (const message of stretch) byId.set(message.id, message);
  if (!byId.has(terminal.id)) {
    byId.set(terminal.id, terminal);
    stretch.push(terminal);
  }

  if (stretch.length <= 1) {
    return {
      terminal,
      byId,
      entries: [assistantEntry(terminal)],
      hasToolEvidence: false,
    };
  }

  if (!isThinReply(assistantEntry(terminal).text)) {
    return {
      terminal,
      byId,
      entries: stretch.map(assistantEntry),
      hasToolEvidence: false,
    };
  }

  const transcriptRows = await transaction
    .selectFrom("transcriptItems")
    .select(["kind", "messageId", "view"])
    .where("threadId", "=", run.threadId)
    .where("runId", "=", run.id)
    .where("visible", "=", true)
    .where("nodeId", "is", null)
    .where("position", "is not", null)
    .orderBy("position", "desc")
    .orderBy("id", "desc")
    .limit(stretchTranscriptLimit)
    .execute();

  const itemsAsc = transcriptRows.reverse();
  const terminalItemIndex = itemsAsc.findLastIndex(
    (item) => item.kind === "message" && item.messageId === terminal.id,
  );
  if (terminalItemIndex < 0) {
    // No transcript_items tool evidence (e.g. legacy or messages-only fixtures).
    return {
      terminal,
      byId,
      entries: stretch.map(assistantEntry),
      hasToolEvidence: false,
    };
  }

  const entries: TurnReplyEntry[] = [];
  const seenMessageIds = new Set<MessageId>();
  let startIndex = 0;
  for (let index = terminalItemIndex; index >= 0; index -= 1) {
    const item = itemsAsc[index]!;
    if (
      item.kind === "message" &&
      item.view.messageKind !== undefined &&
      item.view.messageKind !== "assistant"
    ) {
      startIndex = index + 1;
      break;
    }
  }
  for (let index = startIndex; index <= terminalItemIndex; index += 1) {
    const item = itemsAsc[index]!;
    switch (item.kind) {
      case "message": {
        if (!item.messageId) break;
        const message = byId.get(item.messageId);
        if (!message) break;
        seenMessageIds.add(message.id);
        entries.push(assistantEntry(message));
        break;
      }
      case "reasoning":
        entries.push({ kind: "reasoning" });
        break;
      case "tool":
        entries.push({
          kind: "tool",
          namespace: item.view.tool?.namespace,
          name: item.view.tool?.name,
          stepKind: item.view.step?.kind,
        });
        break;
      // Where the agent was, not something it did.
      case "place":
        break;
      case "node":
      case "request":
        entries.push({ kind: "work" });
        break;
      default:
        break;
    }
  }

  // If explicit `final_answer` messages in the stretch sat earlier than the 64-item transcript
  // tail, prepend them so explicit finals are never silently dropped on long tool-heavy turns.
  const earlierFinals: TurnReplyEntry[] = [];
  for (const message of stretch) {
    if (
      message.id !== terminal.id &&
      message.phase === "final_answer" &&
      !seenMessageIds.has(message.id)
    ) {
      earlierFinals.push(assistantEntry(message));
    }
  }
  if (earlierFinals.length > 0) {
    entries.unshift(...earlierFinals, { kind: "work" });
  }

  return { terminal, byId, entries, hasToolEvidence: true };
}

/**
 * The ordered set of answers a completed Run surfaced in its final stretch (`[...retained, terminal]`),
 * matching the folded transcript view so channels and delegated returns never lose an earlier
 * substantive answer behind a Stop-hook note or housekeeping sign-off.
 */
export async function runAnswers(
  transaction: Transaction<DatabaseSchema>,
  run: { readonly id: RunId; readonly threadId: ThreadId },
  options: { readonly terminalMessageId?: MessageId | null } = {},
): Promise<readonly RunReplyMessage[]> {
  const loaded = await loadRunStretch(transaction, run, options);
  if (!loaded) return [];
  const retained = retainedAnswerIds(loaded.entries, loaded.terminal.id, {
    allowThinHeuristic: loaded.hasToolEvidence,
  });
  const ordered: RunReplyMessage[] = [];
  for (const id of retained) {
    const message = loaded.byId.get(id as MessageId);
    if (message)
      ordered.push({ id: message.id, content: message.content, sequence: message.sequence });
  }
  ordered.push({
    id: loaded.terminal.id,
    content: loaded.terminal.content,
    sequence: loaded.terminal.sequence,
  });
  return ordered;
}

/**
 * Whether a completed Run ended without a final reply: the last thing its agent wrote was a progress
 * remark, as its engine says or as the real work after it shows. Whoever waits for the result must
 * not take that remark for one.
 */
export async function endedWithoutFinalReply(
  transaction: Transaction<DatabaseSchema>,
  run: { readonly id: RunId; readonly threadId: ThreadId },
  lastMessageId: MessageId,
): Promise<boolean> {
  const message = await transaction
    .selectFrom("messages")
    .leftJoin("transcriptItems as item", (join) =>
      join
        .onRef("item.messageId", "=", "messages.id")
        .onRef("item.threadId", "=", "messages.threadId")
        .on("item.kind", "=", "message"),
    )
    .select(["messages.phase", "item.position"])
    .where("messages.id", "=", lastMessageId)
    .executeTakeFirst();
  if (message?.phase === "commentary") return true;
  if (!message?.position || message.phase === "final_answer") return false;
  const later = await transaction
    .selectFrom("transcriptItems")
    .select("view")
    .where("threadId", "=", run.threadId)
    .where("runId", "=", run.id)
    .where("kind", "=", "tool")
    .where("visible", "=", true)
    .where("nodeId", "is", null)
    .where("position", ">", message.position)
    .orderBy("position", "asc")
    .limit(stretchTranscriptLimit)
    .execute();
  return later.some(
    ({ view }) =>
      !isHousekeepingTool({
        kind: "tool",
        namespace: view.tool?.namespace,
        name: view.tool?.name,
        stepKind: view.step?.kind,
      }),
  );
}

/**
 * Selects one message's content for a single-line push notification preview on a completed Run.
 * Conservative: returns the terminal reply unless it is a thin sign-off with no real work,
 * question, link, or attachment since the retained substantive answer.
 */
export async function runNotificationAnswer(
  transaction: Transaction<DatabaseSchema>,
  run: { readonly id: RunId; readonly threadId: ThreadId },
  terminalMessageId: MessageId,
): Promise<RunReplyMessage | null> {
  const loaded = await loadRunStretch(transaction, run, { terminalMessageId });
  if (!loaded) return null;
  if (!loaded.hasToolEvidence) {
    return {
      id: loaded.terminal.id,
      content: loaded.terminal.content,
      sequence: loaded.terminal.sequence,
    };
  }
  const chosenId = selectNotificationAnswerId(loaded.entries, loaded.terminal.id, {
    allowThinHeuristic: true,
  });
  const chosen = loaded.byId.get(chosenId as MessageId) ?? loaded.terminal;
  return { id: chosen.id, content: chosen.content, sequence: chosen.sequence };
}

/** Filters `answers` to messages strictly newer than an already-delivered `turnReplyMessageId`. */
export async function undeliveredRunAnswers(
  transaction: Transaction<DatabaseSchema>,
  answers: readonly RunReplyMessage[],
  deliveredThroughId: MessageId | null,
): Promise<readonly RunReplyMessage[]> {
  if (answers.length === 0 || deliveredThroughId === null) return answers;
  const previous = await transaction
    .selectFrom("messages")
    .select("sequence")
    .where("id", "=", deliveredThroughId)
    .executeTakeFirst();
  if (!previous) {
    return answers.filter((answer) => answer.id !== deliveredThroughId);
  }
  const cutoff = BigInt(previous.sequence);
  return answers.filter(
    (answer) => answer.id !== deliveredThroughId && BigInt(answer.sequence) > cutoff,
  );
}
