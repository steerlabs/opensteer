import { isThinReply, retainedAnswerIds, type TurnReplyEntry } from "@opensteer/core";
import type { TranscriptGroup, Turn, WorkEntry } from "./agent-activity-model.js";
import type { MessageEntry } from "./client.js";

type TurnGroup = Extract<TranscriptGroup, { kind: "turn" }>;

/**
 * A completed delegated task can start a fresh run in its parent's thread.
 * Fold it with its launch only when the task ID proves the relationship and
 * there is no intervening prompt, card, or other response. As in T3 Code,
 * running and unsuccessful returns keep their own status and controls.
 */
export function joinTaskReturns(groups: TranscriptGroup[]): TranscriptGroup[] {
  let result: TranscriptGroup[] | undefined;
  for (let i = 0; i < groups.length; i++) {
    const head = groups[i]!;
    const next = groups[i + 1];
    if (
      head.kind !== "turn" ||
      head.turn.run?.status !== "completed" ||
      head.turn.run.compaction ||
      head.turn.run.executionChange ||
      head.turn.reply?.streaming ||
      !head.turn.assignments.length ||
      next?.kind !== "turn" ||
      !next.turn.returnForAssignmentId
    ) {
      result?.push(head);
      continue;
    }
    const launched = new Set<string>(head.turn.assignments.map((entry) => entry.assignment.id));
    const start = i;
    const members: TurnGroup[] = [head];
    while (i + 1 < groups.length) {
      const candidate = groups[i + 1]!;
      if (candidate.kind !== "turn") break;
      const { turn } = candidate;
      if (
        !turn.returnForAssignmentId ||
        !launched.has(turn.returnForAssignmentId) ||
        turn.run?.status !== "completed" ||
        turn.run.compaction ||
        turn.run.executionChange ||
        !turn.reply ||
        turn.reply.streaming ||
        !turn.answerId
      )
        break;
      members.push(candidate);
      for (const entry of turn.assignments) launched.add(entry.assignment.id);
      i++;
    }
    if (members.length === 1) {
      result?.push(head);
      continue;
    }
    result ??= groups.slice(0, start);
    const last = members.at(-1)!.turn;
    const answers = members.flatMap(({ turn }, index) => {
      const previous = turn.answers ?? [];
      if (turn === last) return previous;
      // Each run already retained the answers before its last message. Only
      // that last message needs to be reconsidered when another run follows.
      const reply = lastTurnMessage(turn);
      if (!reply || reply.streaming) return previous;
      const keep =
        reply.phase === "final_answer"
          ? reply.body.trim().length > 0 || carriesResult(reply)
          : !reply.phase &&
            reply.id === turn.answerId &&
            members[index + 1]?.turn === last &&
            beforeSignoff(turn, reply, last);
      return keep ? [...previous, reply] : previous;
    });
    result.push({
      kind: "turn",
      key: head.key,
      turn: {
        ...last,
        responseRuns: members.map(({ turn }) => turn.run!),
        answers,
        work: members.flatMap(({ turn }) => turn.work),
        assignments: members.flatMap(({ turn }) => turn.assignments),
        nodes: members.flatMap(({ turn }) => turn.nodes ?? []),
        deferredWork: members.flatMap(({ turn }) => turn.deferredWork ?? []),
      },
    });
  }
  return result ?? groups;
}

// Only the final return can be a sign-off. A short progress update between
// tasks should never promote the preceding update to an answer.
function beforeSignoff(turn: Turn, reply: MessageEntry, last: Turn): boolean {
  const terminal = last.reply;
  if (
    !terminal ||
    last.answers?.length ||
    (terminal.phase && terminal.phase !== "final_answer") ||
    !isThinReply(terminal.body)
  )
    return false;
  // Include intervening steps so real work breaks the link. Each run has
  // already handled rewrites within its own reports.
  const boundary = [...turn.work.slice(turn.work.lastIndexOf(reply)), ...last.work];
  return retainedAnswerIds(boundary.map(workEntryToTurnReplyEntry), terminal.id).includes(reply.id);
}

function lastTurnMessage(turn: Turn): MessageEntry | undefined {
  return (
    turn.reply ?? turn.work.findLast((entry): entry is MessageEntry => entry.kind === "message")
  );
}

function carriesResult(message: MessageEntry): boolean {
  return Boolean(message.attachments?.length || message.pages?.length || message.places?.length);
}

function workEntryToTurnReplyEntry(entry: WorkEntry): TurnReplyEntry {
  switch (entry.kind) {
    case "message":
      return {
        kind: "assistant",
        id: entry.id,
        text: entry.body,
        phase: entry.phase,
        hasRichParts: carriesResult(entry),
      };
    case "reasoning":
    case "tool":
      if (entry.deferredWork) return { kind: "work", count: entry.deferredWork.itemCount + 1 };
      if (entry.kind === "reasoning") return { kind: "reasoning" };
      return {
        kind: "tool",
        namespace: entry.tool?.namespace,
        name: entry.tool?.name,
        stepKind: entry.step.kind,
      };
    // Where the agent was, not something it did.
    case "place":
      return { kind: "reasoning" };
    case "node":
    case "request":
      return { kind: "work" };
  }
}

export function retainedTurnAnswers(
  work: readonly WorkEntry[],
  terminalId: string,
): readonly MessageEntry[] {
  const ids = new Set(retainedAnswerIds(work.map(workEntryToTurnReplyEntry), terminalId));
  if (ids.size === 0) return [];
  return work.filter(
    (entry): entry is MessageEntry => entry.kind === "message" && ids.has(entry.id),
  );
}

/** Opening a long trace keeps every folded message. Only the terminal reply
 * moves to the end, even when another message arrived after it. */
export function turnReplyIds(turn: Turn): readonly string[] | undefined {
  const terminal = turn.answerId ?? turn.reply?.id;
  const visible = visibleTurnWords(turn);
  // A progress note alone is not a reply, for example on a partial page.
  if (
    !terminal &&
    !turn.answers?.length &&
    !visible.some((entry) => entry.kind === "message" && carriesResult(entry))
  )
    return undefined;
  const ids: string[] = [];
  for (const entry of visible) {
    if (entry.kind === "message" && entry.id !== terminal) ids.push(entry.id);
  }
  if (terminal) ids.push(terminal);
  return ids.length ? ids : undefined;
}

const foldedWords = new WeakMap<Turn, readonly WorkEntry[]>();

/** The same list decides whether to offer a disclosure and what survives it. */
export function visibleTurnWords(turn: Turn): readonly WorkEntry[] {
  const cached = foldedWords.get(turn);
  if (cached) return cached;
  const last = lastTurnMessage(turn);
  const retained = turn.answers?.length ? new Set(turn.answers) : undefined;
  const words = turn.work.filter((entry) =>
    entry.kind === "message"
      ? entry === last || retained?.has(entry) || carriesResult(entry)
      : entry.kind === "node" && entry.nodeKind !== "task" && entry.status === "running",
  );
  foldedWords.set(turn, words);
  return words;
}

function sameItems<T>(a?: readonly T[], b?: readonly T[]): boolean {
  return a === b || (!!a && !!b && a.length === b.length && a.every((item, i) => item === b[i]));
}

/** Web memoization and mobile row reuse must both invalidate on action and fold changes. */
export function sameTranscriptGroup(left: TranscriptGroup, right: TranscriptGroup): boolean {
  if (left === right) return true;
  if (left.kind !== right.kind || left.key !== right.key) return false;
  if (left.kind !== "turn" || right.kind !== "turn")
    return (
      "entry" in left &&
      "entry" in right &&
      left.entry === right.entry &&
      (left.kind !== "message" ||
        right.kind !== "message" ||
        (left.joinedRun === right.joinedRun && left.answer === right.answer))
    );
  const a = left.turn,
    b = right.turn;
  return (
    a.run === b.run &&
    a.runId === b.runId &&
    a.reply === b.reply &&
    a.answerId === b.answerId &&
    a.keepOpen === b.keepOpen &&
    a.continued === b.continued &&
    a.since === b.since &&
    a.inputQueuePaused === b.inputQueuePaused &&
    a.startHold === b.startHold &&
    a.personWaiting === b.personWaiting &&
    a.startedBy === b.startedBy &&
    a.source?.task === b.source?.task &&
    a.source?.createdAt === b.source?.createdAt &&
    a.returnForAssignmentId === b.returnForAssignmentId &&
    sameItems(a.answers, b.answers) &&
    sameItems(a.responseRuns, b.responseRuns) &&
    sameItems(a.work, b.work) &&
    sameItems(a.assignments, b.assignments) &&
    sameItems(a.nodes, b.nodes) &&
    sameItems(a.deferredWork, b.deferredWork)
  );
}
