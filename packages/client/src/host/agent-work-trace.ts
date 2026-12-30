import { agentReasonLine, queuedForAgentLine } from "@opensteer/core";
import type {
  AgentCommandActivity,
  AgentOperationTarget,
  AgentOperationView,
} from "@opensteer/core";
import type { ActivityIcon } from "./agent-activity-model.js";
import {
  agentPlaceKey,
  agentPlaceParts,
  commandActivityRow,
  operationDetail,
  operationTime,
  operationToolKey,
} from "./agent-work.js";
import { workSentence, workWords, type AgentWorkCopyId } from "./agent-work-copy.js";
import { named, plainSentence, type SentencePart } from "./sentence-parts.js";

export function agentClockTime(timestamp: string): string {
  const date = new Date(timestamp);
  return Number.isFinite(date.getTime())
    ? new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(date)
    : "";
}

export type WorkStepState = "done" | "active" | "failed" | "refused" | "asking" | "unknown";
type Event = AgentOperationView | AgentCommandActivity;

export interface WorkTraceStep {
  readonly id: string;
  readonly state: WorkStepState;
  readonly headline: string;
  readonly headlineParts: readonly SentencePart[];
  readonly detailParts: readonly SentencePart[] | null;
  readonly reason: readonly SentencePart[] | null;
  readonly callsId: AgentOperationView["id"] | null;
  readonly status: string | null;
  /** Its status is something to look at: a failure, a question, contact lost; not a known end. */
  readonly alert: boolean;
  readonly startedAt: string;
  readonly at: string;
}

export interface WorkTraceStretch {
  readonly key: string;
  readonly place: {
    readonly key: string;
    readonly name: string;
    readonly parts: readonly SentencePart[];
    readonly icon: ActivityIcon;
  };
  readonly lastAt: string;
  readonly time: string;
  readonly now: string | null;
  readonly live: boolean;
  readonly status: string | null;
  readonly alert: boolean;
  readonly reason: readonly SentencePart[] | null;
  readonly steps: readonly WorkTraceStep[];
}

const placeIcons: Readonly<Record<AgentOperationTarget["grant"]["kind"], ActivityIcon>> = {
  "browser-profile": "browser",
  "device-thing": "laptop",
  plugin: "puzzle",
  device: "list",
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

function stepFrom(event: Event): WorkTraceStep {
  const base = {
    id: event.id,
    startedAt: event.createdAt,
    reason: event.agentReason ? [named(event.agentReason)] : null,
  };
  if (!("tool" in event)) {
    const row = commandActivityRow(event);
    const state =
      event.status === "asked"
        ? "asking"
        : row.outcome.tone === "busy"
          ? "active"
          : row.outcome.tone === "ok"
            ? "done"
            : row.outcome.tone === "bad"
              ? "failed"
              : row.detail
                ? "unknown"
                : "refused";
    return {
      ...base,
      at: row.at,
      headline: row.action,
      headlineParts: [row.action],
      state,
      status:
        state === "done" && event.task?.queuedForAgent
          ? queuedForAgentLine(event.task.queuedForAgent)
          : state === "done" && event.task?.stopped
            ? workWords("op.ending.stopped")
            : state === "done" || state === "active"
              ? null
              : (row.detail ?? row.outcome.label),
      alert: state === "failed" || state === "asking" || state === "unknown",
      detailParts: null,
      callsId: null,
    };
  }
  const state = workStepState(event);
  const headlineParts = sessionStepHeadlineParts(event);
  const failure = event.failure;
  let status: string | null = null;
  if (state === "failed") status = workWords("op.outcome.failed");
  if (state === "asking") status = workWords("op.state.pending");
  if (state === "unknown") status = operationDetail(event);
  if (state === "refused") {
    const decision = event.decision;
    status =
      event.ending || (decision?.by === "refused" && decision.reason === "stopped")
        ? operationDetail(event)
        : decision?.by === "refused" && decision.reason === "person"
          ? workWords("op.refused.person")
          : workWords("op.outcome.notSent");
  }
  return {
    ...base,
    state,
    headline: plainSentence(headlineParts, { quoteNames: false }),
    headlineParts,
    status,
    alert:
      state === "failed" ||
      state === "asking" ||
      (state === "unknown" && (!event.ending || event.ending === "contact-lost")),
    detailParts:
      (state === "failed" || state === "unknown") && failure
        ? [failure.from === "work" ? named(failure.words) : failure.words]
        : null,
    at: operationTime(event),
    callsId: event.canReadCalls ? event.id : null,
  };
}

function placeOf(event: Event, sharedDeviceName?: string | null): WorkTraceStretch["place"] {
  const { page } = event;
  if (page && (page.title || page.site)) {
    const name = page.title || page.site;
    return {
      // Two tabs of one title read as one place.
      key: `page:${name}`,
      name,
      parts: [named(name)],
      icon: "browser",
    };
  }
  if (!("tool" in event)) {
    if (event.browserName)
      return {
        key: `browser:${event.browserName}`,
        name: event.browserName,
        parts: [named(event.browserName)],
        icon: "browser",
      };
    const name = event.task?.title ?? event.sentence;
    return {
      key: event.task ? `task:${event.task.id}` : event.id,
      name,
      parts: event.task ? [named(name)] : [name],
      icon: "list",
    };
  }
  const { target } = event;
  return {
    key: agentPlaceKey(target),
    name: target.name,
    parts:
      target.grant.kind === "browser-profile"
        ? [named(target.name)]
        : agentPlaceParts(target, sharedDeviceName),
    icon: placeIcons[target.grant.kind],
  };
}

/** Only adjacent visits join. Keep every attempt for the disclosure, including repeated scripts. */
export function workTrace(
  events: readonly Event[],
  options: {
    readonly sharedDeviceName?: string | null;
    readonly liveId?: string | undefined;
    /** The latest word to each task of the agent's that works now. */
    readonly working?: ReadonlySet<string>;
  } = {},
) {
  const visits: { place: WorkTraceStretch["place"]; steps: WorkTraceStep[] }[] = [];
  let current: WorkTraceStep | null = null;
  for (const event of events) {
    const step = stepFrom(event);
    const place = placeOf(event, options.sharedDeviceName);
    const previous = visits.at(-1);
    if (previous?.place.key === place.key) previous.steps.push(step);
    else visits.push({ place, steps: [step] });
    if (isLive(step)) current = step;
  }
  const stretches = visits.map(({ place, steps }): WorkTraceStretch => {
    const first = steps[0]!;
    const lastAt = steps.reduce(
      (at, step) => (Date.parse(step.at) > Date.parse(at) ? step.at : at),
      first.at,
    );
    const ended = steps.findLast((step) => step.status);
    const status = ended?.status ?? null;
    const active =
      steps.find((s) => s.state === "active" && s.id === options.liveId) ??
      steps.findLast((s) => s.state === "active");
    const reason = active
      ? active.reason
      : ended?.state === "failed"
        ? (ended.reason ??
          ended.detailParts?.map((part) => (typeof part === "string" ? named(part) : part)) ??
          null)
        : (steps.findLast((step) => step.reason)?.reason ?? null);
    const words = reason?.[0];
    const shortened =
      words && typeof words === "object" && "name" in words && words.name.length > 160;
    return {
      key: first.id,
      place,
      lastAt,
      // History can outlive a time zone change. Format alongside the expanded steps.
      get time() {
        const start = agentClockTime(first.startedAt);
        const end = agentClockTime(lastAt);
        return start && end && start !== end ? `${start}–${end}` : start || end;
      },
      now: active || steps.some((step) => options.working?.has(step.id)) ? "Now" : null,
      live: steps.some(isLive),
      status,
      alert: ended?.alert ?? false,
      reason: shortened ? [named(agentReasonLine(words.name))] : reason,
      // What the visit's own line says is not said again under it; an earlier step's own words and
      // another ending are.
      steps: steps.map((step) => ({
        ...step,
        reason: !shortened && step.reason === reason ? null : step.reason,
        detailParts:
          !active && !shortened && step === ended && step.state === "failed" && !step.reason
            ? null
            : (step.detailParts ?? (step.status && step.status !== status ? [step.status] : null)),
      })),
    };
  });
  return { stretches, current: current ?? visits.at(-1)?.steps.at(-1) ?? null };
}

function isLive(step: WorkTraceStep) {
  return step.state === "active" || step.state === "asking";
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
