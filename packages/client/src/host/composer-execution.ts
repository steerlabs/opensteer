import {
  enforceableAccessMode,
  ExecutionSelectionSchema,
  harnessDriverLabel,
  isFreeModel,
  sameExecutionChoice,
  threadAccessModeAtMost,
  ThreadAccessModeSchema,
  type ExecutionPreferences,
  type ThreadAccessMode,
} from "@opensteer/core";
import type { RunExecutionChange } from "@opensteer/protocol/transcript";
import { canonicalJson } from "@opensteer/shared/canonicalJson";
import { z } from "zod";
import { accessModeConflict, accessModeOptions } from "./access-modes.js";
import type { HostClient, ThreadSummary } from "./client.js";
import {
  resolveComposerExecution,
  type ComposerExecutionState,
  type ResolveComposerExecutionInput,
} from "./execution-computers.js";
import type { ExecutionSelection, SentExecution } from "./execution-preferences.js";
import type { StoredMessage } from "./message-outbox.js";
import { placementForSelection, runsChosenExecution } from "./model-catalog.js";
import { outboxLane } from "./pending-send.js";
import { accountGettingReady, type ThreadPlacementOption } from "./thread-placement.js";
import { usageLimitReached } from "./usage-notice.js";

/**
 * What the person picked for the message they are writing. It is part of the draft: Send carries
 * it, and until then it changes nothing anywhere else.
 */
export const DraftPickSchema = z.strictObject({
  selection: ExecutionSelectionSchema.optional(),
  accessMode: ThreadAccessModeSchema.optional(),
  /** Leave the earlier messages out of the next one. */
  freshContext: z.literal(true).optional(),
});
export interface DraftPick {
  readonly selection?: ExecutionSelection | undefined;
  readonly accessMode?: ThreadAccessMode | undefined;
  readonly freshContext?: true | undefined;
}

/** The pick as it is kept: none at all once it says nothing. */
export function keptPick(pick: DraftPick): DraftPick | undefined {
  const { selection, accessMode, freshContext } = pick;
  if (!selection && !accessMode && !freshContext) return undefined;
  return {
    ...(selection ? { selection } : {}),
    ...(accessMode ? { accessMode } : {}),
    ...(freshContext ? { freshContext } : {}),
  };
}

/** Whether two drafts hold the same pick, however each was stored. */
export function samePick(left: DraftPick | undefined, right: DraftPick | undefined): boolean {
  return canonicalJson(left ?? null) === canonicalJson(right ?? null);
}

const strictness = accessModeOptions.map(({ mode }) => mode);

/**
 * The mode work would run in on this engine: the one in force when the engine enforces it, else
 * the strictest one it has. Null when that would be wider, which nobody agreed to. Under a limit
 * of the Home's it is the next stricter one the engine still has, by the Home's own rule. An
 * engine that has not said which modes it enforces rules nothing out.
 */
export function engineAccessMode(
  mode: ThreadAccessMode,
  engine: Pick<ThreadPlacementOption, "accessModes" | "withheldAccessModes">,
): ThreadAccessMode | null {
  const { accessModes } = engine;
  if (accessModes === null || accessModes.includes(mode)) return mode;
  // What is left is within the Home's limit already, so only the mode itself bounds it.
  if (engine.withheldAccessModes) return enforceableAccessMode(accessModes, mode, mode);
  const strictest = strictness.find((candidate) => accessModes.includes(candidate));
  return strictest !== undefined && strictness.indexOf(strictest) < strictness.indexOf(mode)
    ? strictest
    : null;
}

/**
 * The mode a task's work runs in now: the task's own, lowered where the Home lowers it. The task
 * keeps its mode, so this is only what to show.
 */
export function homeAccessMode(
  mode: ThreadAccessMode,
  engine: Pick<ThreadPlacementOption, "accessModes" | "withheldAccessModes"> | null,
): ThreadAccessMode {
  return engine?.withheldAccessModes ? (engineAccessMode(mode, engine) ?? mode) : mode;
}

export function accessModeLabel(mode: ThreadAccessMode): string {
  return accessModeOptions.find((option) => option.mode === mode)?.label ?? mode;
}

/** What work runs on, and how much it may do. */
export interface ChosenExecution {
  readonly selection: ExecutionSelection;
  readonly accessMode: ThreadAccessMode;
}

/** The pick a task's last waiting message on this device carries, as the Home will read it. */
export function lastOutboxExecution(
  messages: readonly StoredMessage[],
  threadId: string,
): SentExecution | null {
  return (
    messages.findLast(
      ({ command, phase }) =>
        outboxLane(command) === threadId &&
        command.execution !== undefined &&
        phase !== "rejected" &&
        phase !== "restoring",
    )?.command.execution ?? null
  );
}

/**
 * What a message sent to this task without a pick runs on: the last pick still on this device,
 * else the last one waiting at the Home, else the task's own choice.
 */
export function nextTaskExecution(
  thread: Pick<
    ThreadSummary,
    "accessMode" | "environmentId" | "harnessInstanceId" | "modelSelection" | "nextExecution"
  >,
  onDevice: SentExecution | null = null,
): ChosenExecution {
  const next: SentExecution = onDevice ?? thread.nextExecution ?? thread;
  return {
    accessMode: next.accessMode ?? thread.accessMode,
    selection: {
      environmentId: thread.environmentId,
      harnessInstanceId: next.harnessInstanceId,
      modelSelection: next.modelSelection,
    },
  };
}

/** Whether two choices run the same work, read through the account's own catalog. */
export function sameExecution(
  left: ChosenExecution,
  right: ChosenExecution,
  placements: readonly ThreadPlacementOption[],
): boolean {
  return runsChosenExecution({ ...left.selection, accessMode: left.accessMode }, right, placements);
}

/** What the composer shows: the pick over what the next message would run on anyway. */
export function pickedExecution(next: ChosenExecution, pick: DraftPick | undefined) {
  return {
    accessMode: pick?.accessMode ?? next.accessMode,
    selection: pick?.selection ?? next.selection,
  } satisfies ChosenExecution;
}

/**
 * The draft after the person picks an AI for its next message. Picking what would run anyway
 * leaves no pick. Null when the engine could only run with more access than the task has.
 */
export function pickExecution(
  next: ChosenExecution,
  pick: DraftPick | undefined,
  selection: ExecutionSelection,
  placements: readonly ThreadPlacementOption[],
): DraftPick | null {
  const placement = placementForSelection(placements, selection);
  const accessMode = placement ? engineAccessMode(next.accessMode, placement) : next.accessMode;
  if (accessMode === null) return null;
  const chosen = { accessMode, selection };
  return {
    ...(pick?.freshContext ? { freshContext: true } : {}),
    ...(sameExecution(next, chosen, placements)
      ? {}
      : { selection, ...(accessMode === next.accessMode ? {} : { accessMode }) }),
  };
}

/** What Send carries of a pick, or nothing when the person made none. */
export function messageExecution(pick: DraftPick | undefined): SentExecution | undefined {
  if (!pick?.selection) return undefined;
  const { harnessInstanceId, modelSelection } = pick.selection;
  return {
    harnessInstanceId,
    modelSelection,
    ...(pick.accessMode ? { accessMode: pick.accessMode } : {}),
  };
}

/** What a new task would start on, and how much it may do. */
export interface NewTaskExecution extends ComposerExecutionState {
  /** The mode it would run in: the one asked for, or the strictest its engine has. */
  readonly accessMode: ThreadAccessMode;
  /** The mode asked for, which every engine is measured against. */
  readonly keptAccessMode: ThreadAccessMode;
  /** Whether the person picked it for this task. Send says so (`thread.start`). */
  readonly picked: boolean;
  /** Why the engine cannot run it at all: it only offers more access. */
  readonly accessReason: string | null;
}

/** The pick over what the person last chose, on the computer they chose for it. */
export function newTaskExecution(
  home: Omit<ResolveComposerExecutionInput, "chosen" | "executionPreferences"> & {
    readonly executionPreferences: ExecutionPreferences;
  },
  pick: DraftPick | undefined,
): NewTaskExecution {
  const chosen = pick?.selection ?? null;
  const resolved = resolveComposerExecution({
    ...home,
    chosen,
    chosenEnvironmentId: home.chosenEnvironmentId ?? chosen?.environmentId ?? null,
  });
  const { selectedPlacement } = resolved;
  const keptAccessMode = pick?.accessMode ?? home.executionPreferences.accessMode;
  const enforced = selectedPlacement
    ? engineAccessMode(keptAccessMode, selectedPlacement)
    : keptAccessMode;
  return {
    ...resolved,
    accessMode: enforced ?? keptAccessMode,
    accessReason:
      enforced === null && selectedPlacement
        ? accessModeConflict(keptAccessMode, selectedPlacement)
        : null,
    keptAccessMode,
    picked: chosen !== null,
  };
}

/**
 * What the person's choice for a new task waits for, and what they can do. Null while it can run
 * or nothing was chosen.
 */
export function blockedChoiceReason({
  blocked,
  blockedPlacement: account,
  runnable,
}: Pick<ComposerExecutionState, "blocked" | "blockedPlacement" | "runnable">): string | null {
  if (!blocked) return null;
  if (!account) return "The chosen AI account is no longer here. Choose another AI to start.";
  const { accountName, availability, detail, models, whereLabel, withheld } = account;
  const model = models.find(({ modelId }) => modelId === blocked.modelSelection.modelId);
  // What the Home rules out it says in a sentence of its own, and there may be no other AI.
  const ruledOut = withheld ? detail : model?.withheld && model.unavailableReason;
  if (ruledOut)
    return `${accountName}: ${ruledOut}${runnable.length > 0 ? ` Choose another ${withheld ? "AI" : "model"} to start.` : ""}`;
  if (account.available)
    return `${accountName} no longer offers ${blocked.modelSelection.modelId}. Choose another model to start.`;
  if (availability === "authentication-required")
    return `Sign in to ${accountName}, or choose another AI to start.`;
  if (availability === "preparing")
    return `${accountGettingReady(`${accountName} on ${whereLabel}`)}. Wait for it, or choose another AI to start.`;
  return `${accountName} on ${whereLabel}: ${detail}. Choose another AI to start.`;
}

/**
 * As a new task is sent: tells the Home of a free model the person picked for it. The Home takes
 * one it isn't told of for the one Opensteer starts on by itself, and forgets it once the person
 * has an AI account.
 */
export function rememberFreePick(
  client: Pick<HostClient, "getSnapshot" | "rememberExecution">,
  selection: ExecutionSelection,
): void {
  if (!isFreeModel(selection.modelSelection)) return;
  const own = newTaskExecution(
    { ...client.getSnapshot(), chosenEnvironmentId: selection.environmentId },
    undefined,
  ).selection;
  if (own && sameExecutionChoice(own, selection)) return;
  // Not waited for: the task runs on it either way.
  void client.rememberExecution({ selection }).catch(() => undefined);
}

/**
 * Makes a choice the task's own at once, where there is no message to carry it: Voice, moving off
 * an account whose usage ran out, and Resume. `chosenMode` is the task's own unless the person
 * picked another.
 */
export async function applyTaskExecution(
  client: Pick<HostClient, "updateThreadAccess" | "updateThreadExecution">,
  thread: Pick<ThreadSummary, "accessMode" | "id">,
  selection: ExecutionSelection,
  placements: readonly ThreadPlacementOption[],
  chosenMode: ThreadAccessMode = thread.accessMode,
): Promise<ThreadSummary> {
  const placement = placementForSelection(placements, selection);
  const accessMode = placement ? engineAccessMode(chosenMode, placement) : chosenMode;
  if (accessMode === null) throw new Error("This AI needs more access than the task has.");
  // Before the engine, whose switch can start work. The mode only narrows or is the person's own
  // choice, so it can stand alone should the Home refuse the engine.
  if (accessMode !== thread.accessMode) await client.updateThreadAccess(thread.id, accessMode);
  return client.updateThreadExecution(thread.id, {
    harnessInstanceId: selection.harnessInstanceId,
    modelSelection: selection.modelSelection,
  });
}

type ComposerPick = {
  readonly execution: SentExecution | undefined;
  readonly selection: ExecutionSelection;
};

/** Whether a composer pick moves a stopped task onto another AI that can run now. */
export function pickedOtherReadyAi(
  thread: Pick<ThreadSummary, "harnessInstanceId">,
  pick: ComposerPick,
  placements: readonly ThreadPlacementOption[],
  now?: number,
): boolean {
  if (!pick.execution || pick.selection.harnessInstanceId === thread.harnessInstanceId)
    return false;
  const placement = placementForSelection(placements, pick.selection);
  return (
    placement?.available === true &&
    !placement.reportedSignedOut &&
    !usageLimitReached(placement, pick.selection.modelSelection, now)
  );
}

/**
 * Resumes a stopped reply on the composer's picked AI and in the mode it shows, or resumes a held
 * queue as it stands.
 */
export async function resumeTaskExecution(
  client: Pick<
    HostClient,
    "resumeThreadInputQueue" | "updateThreadAccess" | "updateThreadExecution"
  >,
  thread: Pick<ThreadSummary, "accessMode" | "id">,
  resume: { readonly runId?: string | undefined },
  pick: ComposerPick & { readonly keptAccessMode: ThreadAccessMode },
  placements: readonly ThreadPlacementOption[],
): Promise<void> {
  if (resume.runId && pick.execution) {
    // Without a mode of its own the pick shows the next message's, which counts where it is stricter.
    const kept = threadAccessModeAtMost(pick.keptAccessMode, thread.accessMode)
      ? pick.keptAccessMode
      : thread.accessMode;
    const updated = await applyTaskExecution(
      client,
      thread,
      pick.selection,
      placements,
      pick.execution.accessMode ?? kept,
    );
    if (updated.status === "running") return;
  }
  await client.resumeThreadInputQueue(thread.id, resume.runId);
}

/** The transcript's one line where a reply ran on something else than the one before it. */
export function executionChangeLabel(change: RunExecutionChange): string {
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
  const { from, to } = change;
  if (from && to && from !== to) return `${harnessDriverLabel(from)} to ${harnessDriverLabel(to)}`;
  const engine = to ?? from;
  return engine ? `New ${harnessDriverLabel(engine)} session` : "New session";
}
