import type { WaitingRequest } from "@opensteer/core";
import { backgroundWorkLabel, taskWorkView } from "./task-work-view.js";
import {
  groupTranscriptEntries,
  liveTurnWords,
  turnState,
  type TranscriptGroup,
} from "./agent-activity-model.js";
import { requestsWaitingOn } from "./waiting-requests.js";
import type {
  EnvironmentSummary,
  RunQueueEntry,
  ThreadSummary,
  TranscriptEntry,
} from "./client.js";
import {
  accountGettingReady,
  environmentWakesForTask,
  wakingWords,
  threadAccountStatus,
} from "./thread-placement.js";

/**
 * What a Thread is doing, as every surface shows it. `background` is a Run
 * whose turn has ended while work it started carries on.
 */
export type ThreadActivity =
  "background" | "idle" | "queued" | "stopping" | "waiting_for_you" | "working";

export interface ThreadActivityInput {
  /** The Thread's transcript, which carries a Stop already asked for. */
  readonly entries: readonly TranscriptEntry[];
  readonly runQueue: readonly RunQueueEntry[];
  readonly thread: Pick<ThreadSummary, "id" | "status" | "work">;
}

/**
 * The Host's word on the Thread decides whether it is at work at all; the Run
 * queue and the transcript the client keeps live only say how. A Run the
 * client still holds for a Thread the Host calls idle is therefore never shown
 * as executing.
 */
export function threadActivity(input: ThreadActivityInput): ThreadActivity {
  const { status, work } = input.thread;
  if (work.phase === "stopping") return "stopping";
  if (status !== "running" && status !== "waiting")
    return work.phase === "background" ? "background" : "idle";
  const runs = threadRuns(input.runQueue, input.thread.id);
  const executing = runs.find((run) => run.status !== "queued");
  const earliest = executing ?? runs[0];
  if (earliest && runStopRequested(input.entries, earliest.id)) return "stopping";
  if (work.phase === "background") return "background";
  if (work.phase === "commands") return "idle";
  if (work.phase === "queued") return "queued";
  if (work.phase === "waiting" || status === "waiting") return "waiting_for_you";
  return !executing && runs.length > 0 ? "queued" : "working";
}

/**
 * Whether the Host would start a Run for the person's message sent now, as it
 * admits one: an idle Thread with no Run still going, maintenance included. A
 * Stop's hold is no bar, since the person's message lifts it; what the hold
 * keeps waiting goes first, and a queue of waiting inputs ahead is the
 * caller's to weigh.
 */
export function threadStartsRunForMessage(input: {
  readonly runQueue: readonly RunQueueEntry[];
  readonly thread: Pick<ThreadSummary, "id" | "status">;
}): boolean {
  return (
    input.thread.status === "idle" &&
    !input.runQueue.some((run) => run.threadId === input.thread.id && run.status !== "queued")
  );
}

/**
 * What Resume goes on with: the messages a stop holds or, with nothing waiting, the task's latest
 * reply when it was stopped or failed. Null when there is nothing to go on with, or a question has
 * to be answered first.
 */
export function threadResume(input: {
  readonly entries: readonly TranscriptEntry[];
  readonly heldCount: number;
  readonly pendingRequest: boolean;
  /** A usage limit that has not reset would only stop it again. */
  readonly limited: boolean;
  readonly thread: Pick<ThreadSummary, "status">;
}): { readonly runId?: string } | null {
  const { entries, heldCount, limited, pendingRequest, thread } = input;
  if (limited || thread.status === "archived") return null;
  if (heldCount > 0) return {};
  if (pendingRequest || thread.status === "running" || thread.status === "waiting") return null;
  const last = entries.findLast(
    (entry) => entry.kind === "run" || (entry.kind === "message" && entry.messageKind === "input"),
  );
  // A message after it is the way on: its own reply follows.
  if (last?.kind !== "run" || last.compaction || !last.runId) return null;
  return last.status === "interrupted" || last.status === "failed" ? { runId: last.runId } : null;
}

/** The person's last message in full, which Up brings back into an empty composer. */
export function lastOwnMessage(
  entries: readonly TranscriptEntry[],
  viewerUserId: string | null,
): string | null {
  const last = entries.findLast(
    (entry) =>
      entry.kind === "message" &&
      entry.messageKind === "input" &&
      entry.author.kind === "human" &&
      entry.author.userId === viewerUserId &&
      entry.body !== "",
  );
  return last?.kind === "message" && !last.previewTruncated ? last.body : null;
}

export interface ThreadStopTargetInput {
  readonly runQueue: readonly RunQueueEntry[];
  readonly thread: Pick<ThreadSummary, "id" | "inputQueuePaused" | "status">;
}

/**
 * Maintenance remains stoppable while the Host keeps its Thread idle.
 */
export function threadStopTarget(input: ThreadStopTargetInput): RunQueueEntry | null {
  const { status } = input.thread;
  if (status !== "running" && status !== "waiting")
    return status === "idle"
      ? (threadRuns(input.runQueue, input.thread.id).find(
          (run) => run.maintenance && (run.status !== "queued" || !input.thread.inputQueuePaused),
        ) ?? null)
      : null;
  return (
    threadRuns(input.runQueue, input.thread.id).find((run) => run.status !== "queued") ??
    nextQueuedRun(input)
  );
}

/** Why the next Run has not started, in the order a person needs it: what is true now first. */
export type ThreadStartWaitKind =
  | "stop-unconfirmed"
  | "computer-offline"
  | "computer-starting"
  | "computer-waking"
  | "agents-stopped"
  | "files-arriving"
  | "tasks-off"
  | "account-preparing"
  | "account-signed-out";

export interface ThreadStartWait {
  readonly kind: ThreadStartWaitKind;
  readonly label: string;
}

/**
 * Why a task's next Run waits, for the web and the phone alike. What holds it now comes before
 * what held it last: an unconfirmed stop, then the computer offline, its agents stopped or their
 * files still on the way, then its account.
 */
export function threadStartWait(
  input: ThreadStopTargetInput & {
    readonly environments: readonly EnvironmentSummary[];
    readonly thread: Pick<
      ThreadSummary,
      "environmentId" | "harnessInstanceId" | "harnessLabel" | "runStartHoldReason"
    >;
  },
): ThreadStartWait | null {
  const queued = nextQueuedRun(input);
  if (queued === null) return null;
  const environment = input.environments.find(({ id }) => id === input.thread.environmentId);
  const held = (reason: string) =>
    queued.startHoldReason === reason || input.thread.runStartHoldReason === reason;
  if (held("previous-stop-unconfirmed")) {
    return {
      kind: "stop-unconfirmed",
      label: environment
        ? `Waiting: Opensteer couldn’t confirm the last Run stopped on ${environment.name}.`
        : "Waiting: Opensteer couldn’t confirm the last Run stopped on that device.",
    };
  }
  if (environment?.workspaceReturn && !environment.connected && !environment.startsAnew)
    return {
      kind: "computer-starting",
      label:
        environment.workspaceReturn.reason === "checking" ? "Queued." : "Sends when it's back.",
    };
  if (environment && !environment.connected)
    return environmentWakesForTask(environment)
      ? {
          kind: "computer-waking",
          label: `${wakingWords(environment)} This starts once it connects.`,
        }
      : { kind: "computer-offline", label: `${environment.name} is offline` };
  // The person stopped agents on the computer this task runs on.
  if (environment?.agentsStoppedSince)
    return {
      kind: "agents-stopped",
      label: `Waiting: agents are stopped on ${environment.name}. This starts when they’re resumed there.`,
    };
  // Opensteer moved here a moment ago. Without a word, agents would only seem mute.
  if (environment?.filesArriving)
    return {
      kind: "files-arriving",
      label: `Waiting: ${environment.name} is starting.`,
    };
  const tasksOff = tasksOffLabel(environment);
  if (tasksOff) return { kind: "tasks-off", label: tasksOff };
  const { harnessLabel } = input.thread;
  switch (threadAccountStatus(input.environments, input.thread)) {
    case "preparing":
      return { kind: "account-preparing", label: accountGettingReady(harnessLabel) };
    case "authentication-required":
      return {
        kind: "account-signed-out",
        label: `Waiting: sign in to ${harnessLabel}. This starts by itself after that.`,
      };
    default:
      return null;
  }
}

/** A disconnected computer or one that lost its tools is not evidence of a switch being off. */
export function tasksOffLabel(environment: EnvironmentSummary | undefined): string | null {
  if (
    !environment?.connected ||
    environment.agentsStoppedSince ||
    environment.filesArriving ||
    environment.can.executeTasks ||
    (environment.harnessDrivers.length > 0 &&
      environment.harnessDrivers.every((driver) => driver.readiness === "unavailable"))
  )
    return null;
  return `Waiting: tasks are turned off on ${environment.name}. Turn them on for it in Devices.`;
}

export function sameThreadStartWait(a: ThreadStartWait | null, b: ThreadStartWait | null): boolean {
  return a?.kind === b?.kind && a?.label === b?.label;
}

/**
 * The Run that starts next while none is executing, which can wait for
 * minutes on its computer or AI account. A paused queue holds its Runs for
 * the person instead, so none is next.
 */
function nextQueuedRun(input: ThreadStopTargetInput): RunQueueEntry | null {
  const { inputQueuePaused, status } = input.thread;
  if (inputQueuePaused || (status !== "running" && status !== "waiting")) return null;
  const runs = threadRuns(input.runQueue, input.thread.id);
  return runs.some((run) => run.status !== "queued") ? null : (runs[0] ?? null);
}

/**
 * What a place opened from a Thread says of that Thread, while there is
 * something to say: that it needs its reader, who answers it in the Thread, or
 * what its Run is doing, with the Run its Stop reaches. Null otherwise.
 */
export type ThreadWatch =
  | {
      readonly kind: "asking";
      /** The Run still at work while the question waits, which Stop reaches; null for none. */
      readonly runId: string | null;
      readonly stopping: boolean;
    }
  | {
      readonly kind: "working";
      readonly runId: string;
      readonly stopping: boolean;
      /** The Thread's live line, as its transcript says it. */
      readonly words: string;
    };

export function threadWatch(
  input: ThreadActivityInput & {
    readonly thread: Pick<ThreadSummary, "id" | "inputQueuePaused" | "status" | "work">;
    readonly waitingRequests: readonly WaitingRequest[];
  },
): ThreadWatch | null {
  const live = input.thread.status === "running" || input.thread.status === "waiting";
  if (requestsWaitingOn(input.waitingRequests, input.thread.id).length > 0) {
    // Answering is one way on; stopping stays the other, from the same row.
    const waiting = live ? threadStopTarget(input) : null;
    return {
      kind: "asking",
      runId: waiting?.id ?? null,
      stopping: waiting !== null && threadActivity(input) === "stopping",
    };
  }
  if (!live) return null;
  const target = threadStopTarget(input);
  if (target === null) return null;
  const activity = threadActivity(input);
  const words = liveWords(input.entries, input.thread.inputQueuePaused ?? false);
  return {
    kind: "working",
    runId: target.id,
    stopping: activity === "stopping",
    // A question someone else is to answer: this reader has nothing to answer.
    words:
      activity === "waiting_for_you"
        ? "Waiting on someone"
        : activity === "stopping"
          ? activityLabels.stopping
          : (taskWorkView(input.thread).line ??
            words ??
            activityLabels[activity === "idle" ? "working" : activity]),
  };
}

// A screen asks on every snapshot; a transcript is regrouped only when it changes.
const liveWordsMemo = new WeakMap<
  readonly TranscriptEntry[],
  { readonly paused: boolean; readonly words: string | null }
>();

function liveWords(entries: readonly TranscriptEntry[], paused: boolean): string | null {
  const held = liveWordsMemo.get(entries);
  if (held?.paused === paused) return held.words;
  const words = liveTurnWords(groupTranscriptEntries(entries, { inputQueuePaused: paused }));
  liveWordsMemo.set(entries, { paused, words });
  return words;
}

export type ThreadActivityIndicator =
  { readonly kind: "status"; readonly label: string } | { readonly kind: "typing" };

/**
 * The line under a Thread's transcript while it is at work, or null. The
 * latest turn already says what it is doing while it is live, so the line
 * stands in only until there is one. A conversation shows Opensteer typing
 * instead, and nothing while it waits: the question is docked in the composer.
 * Work held back from starting says why, as `threadStartWait` words it:
 * typing would claim a reply nobody is writing yet.
 */
export function threadActivityIndicator(
  activity: ThreadActivity,
  options: {
    readonly conversation: boolean;
    readonly groups: readonly TranscriptGroup[];
    readonly startHold?: string | null;
    readonly workLine?: string | null;
  },
): ThreadActivityIndicator | null {
  const latest = options.groups.at(-1);
  if (
    options.conversation &&
    options.groups.findLast((group) => group.kind === "turn")?.turn.personWaiting === false &&
    !(
      latest?.kind === "message" &&
      latest.entry.messageKind === "input" &&
      latest.entry.author.kind === "human"
    )
  )
    return null;
  if (options.workLine && activity !== "stopping")
    return { kind: "status", label: options.workLine };
  if (activity === "idle") return null;
  // A conversation draws no turn head, so this line says the work carries on.
  if (options.conversation && activity === "background") {
    return { kind: "status", label: activityLabels.background };
  }
  const last = options.groups.at(-1);
  if (last?.kind === "turn" && turnState(last.turn) !== "settled") return null;
  if (activity === "queued" && options.startHold) {
    return { kind: "status", label: options.startHold };
  }
  if (options.conversation) {
    // The reader's waiting message is drawn after the reply at work, which
    // already types where it stands.
    const replying = options.groups.some(
      (group) =>
        group.kind === "turn" &&
        group.turn.personWaiting !== false &&
        group.turn.continued !== true &&
        turnState(group.turn) !== "settled",
    );
    return replying || activity === "waiting_for_you" ? null : { kind: "typing" };
  }
  return { kind: "status", label: activityLabels[activity] };
}

const activityLabels: Readonly<Record<Exclude<ThreadActivity, "idle">, string>> = {
  background: backgroundWorkLabel,
  queued: "Starting",
  stopping: "Stopping",
  waiting_for_you: "Waiting for you",
  working: "Working",
};

function threadRuns(runQueue: readonly RunQueueEntry[], threadId: string): RunQueueEntry[] {
  return runQueue
    .filter((run) => run.threadId === threadId)
    .sort((left, right) => left.runOrdinal - right.runOrdinal);
}

export function runStopRequested(entries: readonly TranscriptEntry[], runId: string): boolean {
  return entries.some(
    (entry) => entry.kind === "run" && entry.runId === runId && entry.stopping === true,
  );
}
