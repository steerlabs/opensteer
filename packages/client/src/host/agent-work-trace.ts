import type { AgentOperationTarget, AgentOperationView } from "@opensteer/core";
import {
  type ActivityIcon,
  type ActivityStepHead,
  type ActivityTone,
} from "./agent-activity-model.js";
import {
  agentPlaceKey,
  agentPlaceParts,
  operationDetail,
  operationTime,
  operationToolKey,
} from "./agent-work.js";
import { workSentence, workWords, type AgentWorkCopyId } from "./agent-work-copy.js";
import { formatClockTime } from "./thread-list-model.js";
import { named, plainSentence, type SentencePart } from "./sentence-parts.js";

/**
 * A connected agent's work read as a trace, the way a task's own work reads: where it worked,
 * then each step in plain words, how it went, and why one failed. The agent's own thinking and
 * words between calls never reach the Home, so a step is always an operation the Home ran, refused
 * or asked about; nothing here is invented to fill the gaps between them.
 *
 * Web and phone draw it with the rows they draw a task's trace with: each step carries the same
 * `ActivityStepHead` a native step does, so a step's head is drawn by the same code.
 */

/**
 * How one step stands. `active`: it runs now. `asking`: it waits on the person's Allow. `refused`:
 * nothing was sent (the person said no, stopped it, or its access or tab changed first).
 * `unknown`: it may have happened; the Home lost sight of it before it heard back.
 */
export type WorkStepState = "done" | "active" | "failed" | "refused" | "asking" | "unknown";

export interface WorkTraceStep {
  /** The first operation's id, stable while later identical ones join the step. */
  readonly id: string;
  readonly operationIds: readonly string[];
  readonly state: WorkStepState;
  /** How many identical operations in a row this step stands for. */
  readonly count: number;
  /** "Used Helium", "Couldn’t run a script on Personal": the place's name is a name part. */
  readonly headline: string;
  readonly headlineParts: readonly SentencePart[];
  /**
   * What the line adds beside the headline: why it failed or was not sent, that it waits for the
   * person, how many times it ran. Text the work returned is a name part (from outside, drawn
   * isolated); everything else is Opensteer's words. Null when the headline says it all.
   */
  readonly detail: string | null;
  readonly detailParts: readonly SentencePart[] | null;
  /** The Home's whole sentence for an uncertain or unsent step, for a step opened or read aloud. */
  readonly explanation: string | null;
  /** The compact row under the place heading, shared by both clients. */
  readonly head: ActivityStepHead;
  readonly startedAt: string;
  /** Latest recorded time among the operations represented by this step. */
  readonly at: string;
}

/** The explanation belongs below the row. Preserve the origin of words returned by the work. */
export function workStepReason(step: WorkTraceStep): readonly SentencePart[] | null {
  if (step.state !== "failed" && step.state !== "refused" && step.state !== "unknown") return null;
  return step.explanation ? [step.explanation] : step.detailParts;
}

/** Where a stretch of steps happened: a browser profile, a Mac app or phone, a plugin, a device. */
export interface WorkTracePlace {
  readonly key: string;
  readonly kind: AgentOperationTarget["grant"]["kind"];
  /** "Helium", "Personal": the name the Home (or the person's approval) gave it. */
  readonly name: string;
  /** "Helium · Studio Mac" as parts; the device is left out where it is the only one. */
  readonly parts: readonly SentencePart[];
  readonly deviceName: string | null;
  readonly icon: ActivityIcon;
  /** The tab its latest browser step worked in, where the Home recorded one; never a page title. */
  readonly tabId: string | null;
  readonly target: AgentOperationTarget;
}

export interface WorkTraceStretch {
  /** Its first step's id: stable as steps are appended. */
  readonly key: string;
  readonly place: WorkTracePlace;
  /** Overlapping calls can end in a different order than they started. */
  readonly lastAt: string;
  readonly time: string;
  readonly runs: readonly WorkTraceRun[];
  readonly steps: readonly WorkTraceStep[];
}

export interface WorkTraceRun {
  readonly key: string;
  readonly steps: readonly WorkTraceStep[];
  /** Short runs and interruptions stay visible without a disclosure. */
  readonly summary: { readonly completed: string | null; readonly failed: string | null } | null;
}

/** Keep live work, requests, interruptions and a final failure in sight on both surfaces. */
export function workTraceRuns(steps: readonly WorkTraceStep[]): WorkTraceRun[] {
  const runs: WorkTraceRun[] = [];
  let start = 0;
  let completed = 0;
  let failed = 0;
  function flush(end: number) {
    const first = steps[start];
    if (!first || start === end) return;
    // The threshold counts visible rows. The summary counts each underlying attempt.
    const summary =
      end - start > 3
        ? {
            completed: completed
              ? workWords(completed === 1 ? "trace.actionDone" : "trace.actionsDone", {
                  count: completed,
                })
              : null,
            failed: failed
              ? workWords(completed ? "trace.failed" : "trace.actionsFailed", { count: failed })
              : null,
          }
        : null;
    runs.push({ key: first.id, steps: steps.slice(start, end), summary });
    completed = 0;
    failed = 0;
  }
  for (const [index, step] of steps.entries()) {
    if (step.state === "done") completed += step.count;
    else if (step.state === "failed" && index < steps.length - 1) failed += step.count;
    else {
      flush(index);
      runs.push({ key: step.id, steps: [step], summary: null });
      start = index + 1;
    }
  }
  flush(steps.length);
  return runs;
}

export interface WorkTrace {
  readonly stretches: readonly WorkTraceStretch[];
  /** The step running or asking now, else the latest one; null before its first step. */
  readonly current: WorkTraceStep | null;
}

const placeIcons: Readonly<Record<AgentOperationTarget["grant"]["kind"], ActivityIcon>> = {
  "browser-profile": "browser",
  "computer-app": "laptop",
  plugin: "puzzle",
  device: "list",
};

const stepTones: Readonly<Record<WorkStepState, ActivityTone>> = {
  done: "done",
  active: "running",
  asking: "running",
  failed: "error",
  // Nothing was sent, or the Home lost sight of it: stopped short, as a native call that never
  // returned reads.
  refused: "stopped",
  unknown: "stopped",
};

/** How an operation stands, from what the Home recorded of it. */
export function workStepState(
  operation: Pick<AgentOperationView, "outcome" | "state">,
): WorkStepState {
  switch (operation.outcome) {
    case "completed":
      return "done";
    case "failed":
      return "failed";
    case "refused":
      return "refused";
    case "unknown":
      return "unknown";
    case null:
      return operation.state === "pending" ? "asking" : "active";
  }
}

const headlineForms: Readonly<Record<WorkStepState, string>> = {
  done: "op.",
  active: "op.now.",
  failed: "op.failed.",
  // Not done, or not known to be: the plain form, as a Request names it.
  asking: "op.base.",
  refused: "op.base.",
  unknown: "op.base.",
};

/** "Used Helium", "Using Helium", "Couldn’t use Helium", "Use Helium": by how it stands. */
export function sessionStepHeadlineParts(
  operation: Pick<AgentOperationView, "tool" | "target" | "outcome" | "state" | "effect">,
): readonly SentencePart[] {
  const tool =
    operation.tool === "computer_use" && operation.effect === "read"
      ? "computer_read"
      : operationToolKey(operation.tool);
  const key = `${headlineForms[workStepState(operation)]}${tool}`;
  return workSentence(key as AgentWorkCopyId, { target: named(operation.target.name) });
}

/**
 * What the step's line says beside its headline, short: why it failed, why nothing was sent, that
 * it waits for the person. An uncertain step says only that; its whole sentence is `explanation`.
 */
function stepDetailParts(operation: AgentOperationView): readonly SentencePart[] | null {
  const failure = operation.failure;
  switch (workStepState(operation)) {
    case "failed":
      return failure ? [failure.from === "work" ? named(failure.words) : failure.words] : null;
    case "unknown":
      return [failure?.from === "home" ? failure.words : workWords("op.outcome.unknown")];
    case "asking":
      return [workWords("op.state.pending")];
    case "refused": {
      const decision = operation.decision;
      if (decision?.by !== "refused") return [workWords("op.outcome.notSent")];
      if (decision.reason === "person") return [workWords("op.refused.person")];
      if (decision.reason === "stopped") return [workWords("work.stopped")];
      const unsent = operationDetail(operation);
      return [unsent ?? workWords("op.refused.other", { message: decision.message })];
    }
    case "done":
    case "active":
      return null;
  }
}

/** A computer call can include many clicks. Count calls, never guess the individual gestures. */
type StepDraft = Omit<WorkTraceStep, "head" | "operationIds" | "count" | "at"> & {
  operationIds: string[];
  count: number;
  at: string;
  readonly target: AgentOperationTarget;
  readonly computerAction: boolean;
};

function stepFrom(operation: AgentOperationView): StepDraft {
  const state = workStepState(operation);
  const headlineParts = sessionStepHeadlineParts(operation);
  const detailParts = stepDetailParts(operation);
  const explanation = state === "unknown" ? operationDetail(operation) : null;
  return {
    id: operation.id,
    operationIds: [operation.id],
    computerAction: operation.tool === "computer_use" && operation.effect === "write",
    state,
    count: 1,
    headline: plainSentence(headlineParts, { quoteNames: false }),
    headlineParts,
    detail: detailParts ? plainSentence(detailParts, { quoteNames: false }) : null,
    detailParts,
    explanation,
    startedAt: operation.createdAt,
    at: operationTime(operation),
    target: operation.target,
  };
}

/** Under the app's name, count generic computer actions. Keep the standalone headline for the dock.
 * Errors and interruptions have their own line below the head, including on the phone. */
function withHead({ target, computerAction, ...step }: StepDraft): WorkTraceStep {
  const { state, count } = step;
  let label = step.headline;
  let detail = count > 1 ? workWords("op.times", { count }) : "";
  if (state === "asking") detail = step.detail ?? "";
  if (computerAction && state === "done") {
    label = workWords(count === 1 ? "trace.actionDone" : "trace.actionsDone", { count });
    detail = "";
  } else if (computerAction && state === "failed") {
    label = workWords(count === 1 ? "trace.actionFailed" : "trace.actionsFailed", { count });
    detail = "";
  }
  return {
    ...step,
    head: {
      label,
      detail,
      detailKind: "prose",
      duration: null,
      errors: state === "failed" ? count : 0,
      icon: placeIcons[target.grant.kind],
      tone: stepTones[state],
    },
  };
}

/** Two steps read the same and both ended: the later joins the earlier with a count. */
function joins(previous: StepDraft, next: StepDraft): boolean {
  return (
    previous.state === next.state &&
    previous.state !== "active" &&
    previous.state !== "asking" &&
    previous.computerAction === next.computerAction &&
    previous.headline === next.headline &&
    previous.detail === next.detail &&
    previous.explanation === next.explanation
  );
}

function placeOf(key: string, target: AgentOperationTarget, sharedDeviceName?: string | null) {
  return {
    key,
    kind: target.grant.kind,
    name: target.name,
    parts: agentPlaceParts(target, sharedDeviceName),
    deviceName: target.device?.name ?? null,
    icon: placeIcons[target.grant.kind],
    target,
  };
}

function laterTime(left: string, right: string): string {
  return Date.parse(right) > Date.parse(left) ? right : left;
}

/**
 * An agent's operations, oldest first, as its trace: consecutive steps in one place form a
 * stretch under that place, and consecutive identical steps that ended become one step with a
 * count, so a run of the same call reads once. Pass the targets as the person is shown them
 * (`shownOperations`), so a Mac app goes by the name they approved.
 */
export function workTrace(
  operations: readonly AgentOperationView[],
  options: { readonly sharedDeviceName?: string | null } = {},
): WorkTrace {
  const stretches: {
    key: string;
    place: Omit<WorkTracePlace, "tabId">;
    tabId: string | null;
    lastAt: string;
    steps: StepDraft[];
  }[] = [];
  for (const operation of operations) {
    const step = stepFrom(operation);
    const key = agentPlaceKey(operation.target);
    let stretch = stretches.at(-1);
    if (stretch?.place.key !== key) {
      const place = placeOf(key, operation.target, options.sharedDeviceName);
      stretch = { key: operation.id, place, tabId: null, lastAt: step.at, steps: [] };
      stretches.push(stretch);
    } else {
      stretch.lastAt = laterTime(stretch.lastAt, step.at);
    }
    if (operation.tabId) stretch.tabId = operation.tabId;
    const previous = stretch.steps.at(-1);
    if (previous && joins(previous, step)) {
      previous.operationIds.push(operation.id);
      previous.count += 1;
      previous.at = laterTime(previous.at, step.at);
    } else stretch.steps.push(step);
  }
  let running: WorkTraceStep | undefined;
  const shown: WorkTraceStretch[] = stretches.map((stretch) => {
    const steps = stretch.steps.map(withHead);
    running =
      steps.findLast((step) => step.state === "active" || step.state === "asking") ?? running;
    const start = formatClockTime(steps[0]!.startedAt);
    const end = formatClockTime(stretch.lastAt);
    return {
      key: stretch.key,
      place: { ...stretch.place, tabId: stretch.tabId },
      steps,
      lastAt: stretch.lastAt,
      runs: workTraceRuns(steps),
      time: start && end && start !== end ? `${start}–${end}` : start || end,
    };
  });
  const current = running ?? shown.at(-1)?.steps.at(-1) ?? null;
  return { stretches: shown, current };
}

/** A running clock for a step under way: "0:28", "1:27", "1:02:03". */
export function workClock(since: string, now = new Date()): string | null {
  const start = Date.parse(since);
  if (!Number.isFinite(start)) return null;
  const seconds = Math.max(0, Math.floor((now.getTime() - start) / 1_000));
  const hours = Math.floor(seconds / 3_600);
  const minutes = Math.floor((seconds % 3_600) / 60);
  const rest = String(seconds % 60).padStart(2, "0");
  return hours > 0 ? `${hours}:${String(minutes).padStart(2, "0")}:${rest}` : `${minutes}:${rest}`;
}
