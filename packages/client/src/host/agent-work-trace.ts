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
  /** The step as a native trace row draws it (`StepHead` on web and phone). */
  readonly head: ActivityStepHead;
  readonly startedAt: string;
  /** When its last operation ended or was refused; its start while it still runs. */
  readonly at: string;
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
  readonly steps: readonly WorkTraceStep[];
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
  operation: Pick<AgentOperationView, "tool" | "target" | "outcome" | "state">,
): readonly SentencePart[] {
  const key = `${headlineForms[workStepState(operation)]}${operationToolKey(operation.tool)}`;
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

function stepFrom(operation: AgentOperationView): PlacedStep {
  const state = workStepState(operation);
  const headlineParts = sessionStepHeadlineParts(operation);
  const detailParts = stepDetailParts(operation);
  const explanation = state === "unknown" ? operationDetail(operation) : null;
  return withHead({
    id: operation.id,
    operationIds: [operation.id],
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
  });
}

/** A step while the trace is built: it keeps its target, to name its icon. */
type PlacedStep = WorkTraceStep & { readonly target: AgentOperationTarget };
type StepDraft = Omit<PlacedStep, "head">;

function withHead(draft: StepDraft): PlacedStep {
  const times = draft.count > 1 ? workWords("op.times", { count: draft.count }) : null;
  const detail = [draft.detail, times].filter((part): part is string => part !== null).join(" · ");
  return {
    ...draft,
    head: {
      label: draft.headline,
      detail,
      detailKind: "prose",
      duration: null,
      errors: draft.state === "failed" ? draft.count : 0,
      icon: placeIcons[draft.target.grant.kind],
      tone: stepTones[draft.state],
    },
  };
}

/** Two steps read the same and both ended: the later joins the earlier with a count. */
function joins(previous: PlacedStep, next: PlacedStep): boolean {
  return (
    previous.state === next.state &&
    previous.state !== "active" &&
    previous.state !== "asking" &&
    previous.headline === next.headline &&
    previous.detail === next.detail &&
    previous.explanation === next.explanation
  );
}

function placeOf(target: AgentOperationTarget, sharedDeviceName?: string | null) {
  return {
    key: agentPlaceKey(target),
    kind: target.grant.kind,
    name: target.name,
    parts: agentPlaceParts(target, sharedDeviceName),
    deviceName: target.device?.name ?? null,
    icon: placeIcons[target.grant.kind],
    target,
  };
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
    steps: PlacedStep[];
  }[] = [];
  for (const operation of operations) {
    const place = placeOf(operation.target, options.sharedDeviceName);
    let stretch = stretches.at(-1);
    if (stretch?.place.key !== place.key) {
      stretch = { key: operation.id, place, tabId: null, steps: [] };
      stretches.push(stretch);
    }
    if (operation.tabId) stretch.tabId = operation.tabId;
    const step = stepFrom(operation);
    const previous = stretch.steps.at(-1);
    if (previous && joins(previous, step))
      stretch.steps[stretch.steps.length - 1] = withHead({
        ...previous,
        operationIds: [...previous.operationIds, operation.id],
        count: previous.count + 1,
        at: step.at,
      });
    else stretch.steps.push(step);
  }
  const shown: WorkTraceStretch[] = stretches.map((stretch) => ({
    key: stretch.key,
    place: { ...stretch.place, tabId: stretch.tabId },
    steps: stretch.steps.map(({ target: _target, ...step }) => step),
  }));
  const steps = shown.flatMap((stretch) => stretch.steps);
  const current =
    steps.findLast((step) => step.state === "active" || step.state === "asking") ??
    steps.at(-1) ??
    null;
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
