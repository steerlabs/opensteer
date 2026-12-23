import { z } from "zod";
import { nonTerminalRunStatuses, type Run } from "./models.js";

type RunStatus = Run["status"];

/**
 * What a task's work is doing beyond its own status: its own Run's phase, the engine work that Run
 * still has running, and what each child task it delegated is really doing. The Home derives it
 * from its rows whenever it is read or published; every surface shows it through one view.
 *
 * `background` is a Run whose turn ended while subagents, workflows or awaited commands still run;
 * `commands` is one whose only remaining work is commands nobody awaits (a dev server), which keep
 * running without holding the task's completion.
 */
export const TaskWorkPhaseSchema = z.enum([
  "none",
  "queued",
  "turn",
  "background",
  "commands",
  "waiting",
  "stopping",
]);
export type TaskWorkPhase = z.infer<typeof TaskWorkPhaseSchema>;

const count = z.int().nonnegative();

export const TaskWorkSchema = z.strictObject({
  phase: TaskWorkPhaseSchema,
  /** Live subagents of its own Run, workflow members included and workflows themselves not. */
  subagents: count,
  /** Live background commands and monitors of its own Run. */
  commands: count,
  /** Its outstanding child tasks, by what each one's own subtree is doing: `needsYou` asks. */
  tasks: z.strictObject({ working: count, needsYou: count, stalled: count }),
});
export type TaskWork = z.infer<typeof TaskWorkSchema>;

export const idleTaskWork: TaskWork = Object.freeze({
  phase: "none",
  subagents: 0,
  commands: 0,
  tasks: Object.freeze({ working: 0, needsYou: 0, stalled: 0 }),
}) as TaskWork;

/** What one outstanding child task's subtree is doing, as its parent counts it. */
export type TaskWorkChild = keyof TaskWork["tasks"];

export interface TaskWorkFacts {
  /** The Run `deriveThreadStatus` would pick: the earliest active, non-maintenance one. */
  readonly ownRun: {
    readonly status: RunStatus;
    readonly phase: "turn" | "background";
    readonly holdsCompletion: boolean;
    readonly stopping: boolean;
  } | null;
  readonly inputQueuePaused: boolean;
  readonly liveNodes: { readonly subagents: number; readonly commands: number };
  readonly children: readonly TaskWorkChild[];
}

/** The one derivation of a task's work from the facts the Home read. */
export function deriveTaskWork(facts: TaskWorkFacts): TaskWork {
  const tasks = { working: 0, needsYou: 0, stalled: 0 };
  for (const child of facts.children) tasks[child] += 1;
  return {
    phase: ownPhase(facts),
    subagents: facts.liveNodes.subagents,
    commands: facts.liveNodes.commands,
    tasks,
  };
}

function ownPhase({ ownRun, inputQueuePaused }: TaskWorkFacts): TaskWorkPhase {
  if (ownRun === null) return "none";
  if (ownRun.status === "queued") return inputQueuePaused ? "none" : "queued";
  if (ownRun.stopping) return "stopping";
  if (ownRun.status === "waiting") return "waiting";
  if (ownRun.phase === "background") return ownRun.holdsCompletion ? "background" : "commands";
  return "turn";
}

/** Anything still runs or is owed: the task belongs with active work. */
export function taskWorkOutstanding(work: TaskWork): boolean {
  return (
    work.phase !== "none" ||
    work.commands > 0 ||
    work.tasks.working + work.tasks.needsYou + work.tasks.stalled > 0
  );
}

export function taskWorkIsIdle(work: TaskWork): boolean {
  return !taskWorkOutstanding(work) && work.subagents === 0;
}

const activeRunStatuses: ReadonlySet<RunStatus> = new Set(nonTerminalRunStatuses);

/**
 * Whether a Run still holds its task's completion (T3 Code's rule): a non-terminal Run does, except
 * one in the background phase whose engine said only unawaited commands remain.
 */
export function runHoldsCompletion(run: {
  readonly status: RunStatus;
  readonly phase: "turn" | "background";
  readonly backgroundHoldsCompletion: boolean;
}): boolean {
  if (!activeRunStatuses.has(run.status)) return false;
  return !(run.phase === "background" && !run.backgroundHoldsCompletion);
}
