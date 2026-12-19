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
    result.push({
      kind: "turn",
      key: head.key,
      turn: {
        ...last,
        responseRuns: members.map(({ turn }) => turn.run!),
        answers: members.flatMap(({ turn }) => turn.answers ?? []),
        work: members.flatMap(({ turn }) => turn.work),
        assignments: members.flatMap(({ turn }) => turn.assignments),
        nodes: members.flatMap(({ turn }) => turn.nodes ?? []),
        deferredWork: members.flatMap(({ turn }) => turn.deferredWork ?? []),
      },
    });
  }
  return result ?? groups;
}

function carriesResult(message: MessageEntry): boolean {
  return Boolean(message.attachments?.length || message.pages?.length || message.places?.length);
}

/** The core model already identifies explicit final answers and substantive replies
 * before sign-offs. Keep those messages visible and anchored when opening long traces. */
export function turnReplyIds(turn: Turn): readonly string[] | undefined {
  const ids = (turn.answers ?? []).map((message) => message.id);
  const terminal =
    turn.answerId ??
    turn.reply?.id ??
    (ids.length ? turn.work.findLast((entry) => entry.kind === "message")?.id : undefined);
  if (terminal) ids.push(terminal);
  return ids.length ? ids : undefined;
}

const foldedWords = new WeakMap<Turn, readonly WorkEntry[]>();

/** The same list decides whether to offer a disclosure and what survives it. */
export function visibleTurnWords(turn: Turn): readonly WorkEntry[] {
  const cached = foldedWords.get(turn);
  if (cached) return cached;
  const last = turn.reply ?? turn.work.findLast((entry) => entry.kind === "message");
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
