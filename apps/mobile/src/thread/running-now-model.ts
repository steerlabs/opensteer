import {
  assignmentSubagentCard,
  taskFamily,
  type AgentCard,
  type AgentPhrase,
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
 * place on the phone. Whoever needs the person comes first; a nested
 * subagent stays under the one that started it. The counts and words are
 * said again over the whole list, in `runningNow`'s own terms.
 *
 * `tasks` are the open tasks' cards (`handedOutCards`). With nothing to add
 * and nothing to move, `model` itself comes back, so a screen holding it
 * draws nothing new.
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
  const rows = needsFirst([...listed, ...added]);
  if (model !== null && added.length === 0 && rows.every((row, index) => row === listed[index]))
    return model;
  return summarize(rows, model?.commands ?? []);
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

/**
 * Each top row with the rows nested under it, those holding anyone who needs
 * the person first, each group keeping its order.
 */
function needsFirst(rows: readonly RunningRow[]): readonly RunningRow[] {
  const groups: RunningRow[][] = [];
  for (const row of rows) {
    const last = groups.at(-1);
    if (row.depth > 0 && last !== undefined) last.push(row);
    else groups.push([row]);
  }
  const asks = (group: readonly RunningRow[]) =>
    group.some(({ card }) => card.tone === "needs-you");
  return [...groups.filter(asks).flat(), ...groups.filter((group) => !asks(group)).flat()];
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

/**
 * What the capsule says of these rows and commands, in `runningNow`'s words,
 * with a paused task said to be paused.
 */
function summarize(
  rows: readonly RunningRow[],
  commands: RunningNow["commands"],
): RunningNow | null {
  if (rows.length === 0 && commands.length === 0) return null;
  const subagents = rows.filter((row) => row.card.origin === "subagent").length;
  const tasks = rows.length - subagents;
  const who = [
    ...(subagents ? [plural(subagents, "subagent")] : []),
    ...(tasks ? [plural(tasks, "task")] : []),
  ].join(", ");
  const asking = rows.filter((row) => row.card.tone === "needs-you").length;
  // An open task the person paused is listed, and is not said to be working.
  const paused = rows.filter((row) => row.card.tone === "stopped").length;
  const offline = rows.some((row) => row.card.lastKnown);
  const working = rows.length - asking - paused;
  const pausedPhrase: AgentPhrase[] = paused ? [{ text: `${paused} paused`, tone: "quiet" }] : [];
  const commandPhrase: AgentPhrase[] = commands.length
    ? [{ text: plural(commands.length, "command"), tone: "quiet" }]
    : [];
  const count =
    rows.length === 0
      ? plural(commands.length, "command")
      : offline || asking || paused
        ? who
        : `${who} working`;
  const detail: AgentPhrase[] =
    rows.length === 0
      ? [{ text: "running", tone: "quiet" }]
      : offline
        ? [{ text: "last known", tone: "quiet" }, ...commandPhrase]
        : asking
          ? [
              { text: `${asking} ${asking === 1 ? "needs" : "need"} you`, tone: "attention" },
              ...(working ? [{ text: `${working} working`, tone: "quiet" as const }] : []),
              ...pausedPhrase,
              ...commandPhrase,
            ]
          : paused
            ? [
                ...(working ? [{ text: `${working} working`, tone: "quiet" as const }] : []),
                ...pausedPhrase,
                ...commandPhrase,
              ]
            : commandPhrase;
  const newest = offline
    ? null
    : ([...rows]
        .filter((row) => row.card.moving && row.card.detail[0]?.tone === "live")
        .sort((left, right) => right.card.startedAt.localeCompare(left.card.startedAt))
        .map((row) => ({ key: row.card.key, text: row.card.detail[0]!.text }))[0] ?? null);
  const lead =
    rows.find((row) => row.card.tone === "needs-you")?.card ??
    rows.find((row) => row.card.key === newest?.key)?.card ??
    rows[0]?.card ??
    null;
  return {
    commands,
    count,
    detail,
    lead,
    name: `Running now: ${[count, ...detail.map((phrase) => phrase.text)].join(", ")}`,
    newest,
    rows,
  };
}
