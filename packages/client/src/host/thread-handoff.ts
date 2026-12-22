import {
  harnessDriverLabel,
  sameProviderContinuationIdentity,
  type ThreadAccessMode,
} from "@opensteer/core";
import { accessModeOptions } from "./access-modes.js";
import type { HostSnapshot, RunQueueEntry, ThreadSummary } from "./client.js";
import type { ExecutionSelection } from "./execution-preferences.js";
import {
  placementAccountTitle,
  findRoute,
  placementForSelection,
  runsChosenExecution,
} from "./model-catalog.js";
import {
  canContinueThreadOnPlacement,
  threadPlacementOptions,
  type ThreadPlacementOption,
} from "./thread-placement.js";

/**
 * The target engine cannot keep the conversation's access mode. The Host keeps
 * a Thread's mode across a change of engine and refuses an engine that cannot
 * enforce it, so the reader picks one of the modes the engine can before the
 * change is applied — never one chosen for them.
 */
export interface AccessChange {
  readonly current: ThreadAccessMode;
  /** The modes the target engine enforces, in the order the product lists them. */
  readonly offered: readonly ThreadAccessMode[];
}

/**
 * What choosing an AI for a conversation would actually do, decided before
 * anything is applied.
 *
 * `unavailable` and `incompatible` are deliberately separate: one is "this
 * cannot run", the other is "this runs, and starts fresh". `fresh` is the same
 * consequence asked for deliberately on the AI already in use.
 *
 * A choice never waits for the conversation: a reply in progress finishes on
 * the AI it started with, and the choice applies from the next one.
 */
export type ExecutionSwitchReview =
  | { readonly kind: "compatible" }
  | {
      /** The session continues; only the access mode has to change first. */
      readonly kind: "access";
      readonly access: AccessChange;
      readonly engineName: string;
    }
  | {
      readonly kind: "fresh" | "incompatible";
      /** Present when the engine it lands on cannot keep the conversation's access mode. */
      readonly access: AccessChange | null;
      /** The engine the conversation would start fresh on, as the reader knows it. */
      readonly engineName: string;
      /** The account behind that engine, so two accounts are never confused. */
      readonly accountName: string;
      /** The session the reader reviewed, sent back so a raced switch is refused. */
      readonly expectedProviderSessionId: string | null;
      /** The engine the conversation is on now, named by the Keep action. */
      readonly currentEngineName: string;
      /** A reply is in progress, which finishes before the fresh start. */
      readonly replying: boolean;
    }
  | { readonly kind: "unavailable"; readonly detail: string };

/** Whether a reply is under way that a fresh start would wait for. */
function replying(runQueue: readonly RunQueueEntry[], threadId: string): boolean {
  return runQueue.some((run) => run.threadId === threadId);
}

function accessChange(
  current: ThreadAccessMode,
  target: Pick<ThreadPlacementOption, "accessModes">,
): AccessChange | null {
  const enforced = target.accessModes;
  if (enforced === null || enforced.includes(current)) return null;
  return {
    current,
    offered: accessModeOptions.map(({ mode }) => mode).filter((mode) => enforced.includes(mode)),
  };
}

export function reviewExecutionSwitch(input: {
  readonly placements: readonly ThreadPlacementOption[];
  readonly runQueue: readonly RunQueueEntry[];
  readonly selection: ExecutionSelection;
  readonly thread: Pick<
    ThreadSummary,
    "accessMode" | "continuationIdentity" | "harnessInstanceId" | "id" | "providerSessionId"
  >;
}): ExecutionSwitchReview {
  const { placements, runQueue, selection, thread } = input;
  const target = placementForSelection(placements, selection);
  if (!target) {
    return { detail: "This AI is no longer offered on this work location.", kind: "unavailable" };
  }
  if (!target.available) return { detail: target.detail, kind: "unavailable" };
  const continues = canContinueThreadOnPlacement(thread, target);
  const access = accessChange(thread.accessMode, target);
  if (continues) {
    return access
      ? { access, engineName: target.engineName, kind: "access" }
      : { kind: "compatible" };
  }
  const current =
    placements.find((placement) => placement.harnessInstanceId === thread.harnessInstanceId) ??
    null;
  return {
    access,
    accountName: placementAccountTitle(target),
    currentEngineName: current?.engineName ?? "the current AI",
    engineName: target.engineName,
    expectedProviderSessionId: thread.providerSessionId,
    kind: "incompatible",
    replying: replying(runQueue, thread.id),
  };
}

/**
 * Starting the AI already in use over again, on purpose: the recovery for a
 * native session whose start is uncertain or whose state has gone. It keeps the
 * account, model and options exactly as they are, so the only thing reviewed is
 * the loss of native context.
 */
export function reviewFreshStart(input: {
  readonly placements: readonly ThreadPlacementOption[];
  readonly runQueue: readonly RunQueueEntry[];
  readonly thread: Pick<ThreadSummary, "harnessInstanceId" | "id" | "providerSessionId">;
}): ExecutionSwitchReview {
  const { placements, runQueue, thread } = input;
  const current =
    placements.find((placement) => placement.harnessInstanceId === thread.harnessInstanceId) ??
    null;
  if (!current) {
    return { detail: "This AI is no longer offered on this work location.", kind: "unavailable" };
  }
  if (!current.available) return { detail: current.detail, kind: "unavailable" };
  return {
    access: null,
    accountName: placementAccountTitle(current),
    currentEngineName: current.engineName,
    engineName: current.engineName,
    expectedProviderSessionId: thread.providerSessionId,
    kind: "fresh",
    replying: replying(runQueue, thread.id),
  };
}

/** An unsent choice belongs to one composer and the session it was made against. */
export interface ThreadHandoff {
  readonly destination: ThreadPlacementOption["continuationIdentity"];
  readonly source: ExecutionSelection;
  readonly selection: ExecutionSelection;
  readonly accessMode: ThreadAccessMode;
  readonly session: string | null;
  readonly threadId: string;
}

export function draftHandoff(
  thread: ThreadSummary,
  selection: ExecutionSelection,
  placements: readonly ThreadPlacementOption[],
): ThreadHandoff {
  const { id, environmentId, harnessInstanceId, modelSelection, accessMode, providerSessionId } =
    thread;
  return {
    threadId: id,
    destination: placementForSelection(placements, selection)?.continuationIdentity ?? null,
    source: { environmentId, harnessInstanceId, modelSelection },
    selection,
    accessMode,
    session: providerSessionId,
  };
}

export type HandoffState =
  | { kind: "applied" }
  | { kind: "blocked"; reason: string }
  | {
      kind: "pending";
      from: string;
      to: string;
      model: string;
      fromDriver: string;
      toDriver: string;
    };

export function inspectHandoff(
  snapshot: Pick<HostSnapshot, "environments" | "harnesses" | "threads">,
  draft: ThreadHandoff,
): HandoffState {
  const thread = snapshot.threads.find((t) => t.id === draft.threadId);
  const changed = {
    kind: "blocked",
    reason: "This conversation changed. Choose the model again.",
  } as const;
  if (!thread || thread.status === "archived") return changed;
  const placements = threadPlacementOptions(snapshot.environments, snapshot.harnesses);
  const { selection, source, accessMode, session } = draft;
  if (runsChosenExecution(thread, { selection, accessMode }, placements))
    return { kind: "applied" };
  if (thread.providerSessionId !== session)
    return { kind: "blocked", reason: "A new session started. Choose the model again." };
  if (!runsChosenExecution(thread, { selection: source, accessMode }, placements)) return changed;
  const review = reviewExecutionSwitch({ placements, thread, selection, runQueue: [] });
  if (review.kind === "unavailable") return { kind: "blocked", reason: review.detail };
  if (review.kind !== "incompatible" || review.access !== null) return changed;
  const route = findRoute(placements, selection);
  if (!route || route.model.unavailableReason)
    return { kind: "blocked", reason: "This model is unavailable. Choose another." };
  const { placement: target, model: descriptor } = route;
  if (
    draft.destination &&
    (!target.continuationIdentity ||
      !sameProviderContinuationIdentity(draft.destination, target.continuationIdentity))
  )
    return { kind: "blocked", reason: "The AI account changed. Choose the model again." };
  const sameEngine = review.engineName === review.currentEngineName;
  const current = placements.find((p) => p.harnessInstanceId === thread.harnessInstanceId);
  return {
    kind: "pending",
    from:
      sameEngine && current
        ? placementAccountTitle(current)
        : thread.modelLabel || review.currentEngineName,
    to: sameEngine ? review.accountName : descriptor.displayName,
    model: descriptor.displayName,
    fromDriver: current?.driverKind ?? thread.continuationIdentity?.driverKind ?? "",
    toDriver: target.driverKind,
  };
}

export function executionChangeLabel(
  change: import("@opensteer/protocol/transcript").RunExecutionChange,
): string {
  if (change.kind === "clear") return "Started without earlier messages";
  if (change.kind === "model")
    return [
      change.model && `Model · ${change.model}`,
      change.effort && `Reasoning · ${change.effort}`,
    ]
      .filter(Boolean)
      .join(" · ");
  if (change.toMainComputer)
    return "This task moved to your main computer and goes on with its messages so far";
  const { from, to, messageCount } = change;
  const route =
    from && to && from !== to
      ? `${harnessDriverLabel(from)} → ${harnessDriverLabel(to)}`
      : "Account changed";
  if (messageCount === undefined) return `${route} · Context handoff`;
  return `${route} · ${messageCount === 0 ? "No messages" : messageCount === 1 ? "1 message" : messageCount + " messages"} carried over`;
}

export function handoffNotice(
  state: HandoffState,
  waiting: number,
  stopped: boolean,
  running = false,
): string | null {
  if (state.kind === "applied") return null;
  if (state.kind === "blocked") return state.reason;
  return [
    `Send to transfer context from ${state.from} to ${state.to}.`,
    stopped && "The stopped reply resumes first.",
    running && !stopped && "The current reply finishes first.",
    waiting > 0 && `Also applies to ${waiting} waiting ${waiting === 1 ? "message" : "messages"}.`,
  ]
    .filter(Boolean)
    .join(" ");
}
