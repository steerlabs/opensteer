import {
  assignmentSubagentCard,
  summarizeRunningNow,
  taskFamily,
  type AgentCard,
  type HostSnapshot,
  type RunningNow,
  type RunningRow,
  type SubagentCache,
} from "@opensteer/client/host";

/**
 * Running now with every task this conversation handed out that is still
 * open, wherever it came from: `runningNow` lists only work its own Runs
 * handed out while it is under way, so a task an automation of this
 * conversation started, or one the person paused, would otherwise have no
 * place on the phone. They come after what is listed, so no row moves. The
 * counts and words are said again over the whole list by `runningNow`'s own
 * summary.
 *
 * `tasks` are the open tasks' cards (`handedOutCards`). With nothing to add,
 * `model` itself comes back, so a screen holding it draws nothing new.
 */
export function withHandedOut(
  model: RunningNow | null,
  tasks: readonly AgentCard[],
): RunningNow | null {
  const listed = model?.rows ?? [];
  const keys = new Set(listed.map(({ card }) => card.key));
  // A worker is one task however often it was handed work: the row it already has stands.
  const workers = new Set(
    listed.flatMap(({ card }) =>
      card.origin === "task" && card.opens?.kind === "thread" ? [card.opens.threadId] : [],
    ),
  );
  const added: RunningRow[] = tasks
    .filter(
      (card) =>
        !keys.has(card.key) && (card.opens?.kind !== "thread" || !workers.has(card.opens.threadId)),
    )
    .map((card) => ({ card, depth: 0, within: null }));
  if (model !== null && added.length === 0) return model;
  return summarizeRunningNow([...listed, ...added], model?.commands ?? []);
}

/** The cards of the open tasks this conversation handed out, in the order they were handed out. */
export function handedOutCards(
  snapshot: HostSnapshot,
  threadId: string,
  cache: SubagentCache,
): readonly AgentCard[] {
  return taskFamily(snapshot, threadId).running.flatMap((task) => {
    const assignment = snapshot.assignments[task.assignmentId];
    return assignment === undefined ? [] : [assignmentSubagentCard(assignment, snapshot, cache)];
  });
}

/** Rows built through one cache keep their identity while unchanged. */
export function sameCards(left: readonly AgentCard[], right: readonly AgentCard[]): boolean {
  return left.length === right.length && left.every((card, index) => card === right[index]);
}
