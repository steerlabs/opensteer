import {
  automaticallyRunnable,
  CHATGPT_USAGE_URL,
  CHATGPT_WORKSPACE_ADMIN_REQUEST,
  classifyChatGptUsageLimit,
  freeModelUsedUp,
  harnessUsageLimitFailureCode,
  includedAiProvider,
  isFreeModel,
  parseUsageLimitResetAt,
} from "@opensteer/core";
import type { RunEntry, ThreadSummary, TranscriptEntry } from "./client.js";
import { placementForSelection } from "./model-catalog.js";
import type { ThreadPlacementOption } from "./thread-placement.js";
import { usageLimitReached } from "./usage-notice.js";
import { observedAccountConnection } from "./connection-usage.js";

export { CHATGPT_USAGE_URL, CHATGPT_WORKSPACE_ADMIN_REQUEST };

export const usageLimitRecoverySettingTitle = "Resume after usage limits";
export const usageLimitRecoverySettingHelp =
  "Continue tasks automatically when their limit resets. You can cancel this in any task.";

export const usageLimitRequestCopied = "Request copied. Send it to your workspace admin.";
const autoResumePending = "Auto-resume pending";

/** What the turn a usage limit stopped says, and what the reader can do about it. */
export interface UsageLimitRecoveryModel {
  readonly runId: string;
  /** Whose mark it wears: ChatGPT's for a limit on that plan, whichever engine met it. */
  readonly driverKind: string | null;
  readonly chatGptKind: "workspace" | "personal" | null;
  /** The free model of a first task is used up, and the person has no AI of their own yet. */
  readonly needsOwnAi?: boolean;
  readonly included?: "week" | "ended";
  readonly title: string;
  /** When it resets or goes on; null when nothing says. */
  readonly timing: string | null;
  /** What to do where the reset does not say it. */
  readonly detail: string | null;
  readonly resetAt: string | null;
  readonly resetPassed: boolean;
  readonly canSchedule: boolean;
  readonly scheduled: boolean;
  /** The scheduled reset has passed. Only a new run confirms that work has started. */
  readonly resuming: boolean;
  readonly resumeActionLabel: string | null;
  /** Before the reset, manual Resume would only meet the limit again. */
  readonly holdsMessages: boolean;
}

export function isUsageLimitRunFailure(
  run: Pick<RunEntry, "error" | "status"> | null | undefined,
): run is RunEntry & { readonly error: NonNullable<RunEntry["error"]> } {
  return run?.status === "failed" && run.error?.code === harnessUsageLimitFailureCode;
}

/**
 * The Run whose usage limit the task waits on: its latest, stopped by the account the task still
 * uses. A task moved to another account waits on nothing.
 */
function limitedRun(
  thread: ThreadSummary | null,
  entries: readonly TranscriptEntry[],
): (RunEntry & { readonly error: NonNullable<RunEntry["error"]> }) | null {
  if (thread?.status !== "failed") return null;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!;
    if (entry.kind !== "run") continue;
    return isUsageLimitRunFailure(entry) &&
      (entry.harnessInstanceId ?? thread.harnessInstanceId) === thread.harnessInstanceId
      ? entry
      : null;
  }
  return null;
}

const startedMs = (run: RunEntry, thread: ThreadSummary) => {
  const created = Date.parse(run.createdAt);
  return Number.isFinite(created)
    ? created
    : Date.parse(run.endedAt ?? thread.latestRunCompletedAt ?? thread.updatedAt);
};

/** When the limit a task waits on resets, in epoch milliseconds, or null when nothing says. */
export function usageLimitResetMs(
  thread: ThreadSummary | null,
  entries: readonly TranscriptEntry[],
): number | null {
  const run = limitedRun(thread, entries);
  if (!run || !thread) return null;
  const resetAt =
    thread.usageLimitResetAt ??
    run.error.usageLimitResetAt ??
    // A Run that failed before the Host kept resets says it only in words.
    parseUsageLimitResetAt(run.error.message, startedMs(run, thread));
  const resetMs = resetAt ? Date.parse(resetAt) : Number.NaN;
  return Number.isFinite(resetMs) ? resetMs : null;
}

/** The limit a task waits on, as the turn it stopped shows it; null when it waits on none. */
export function usageLimitRecoveryModel(input: {
  readonly thread: ThreadSummary | null;
  readonly entries: readonly TranscriptEntry[];
  readonly placements: readonly ThreadPlacementOption[];
  readonly hasPendingRequest?: boolean;
  readonly heldCount?: number;
  readonly now?: number;
}): UsageLimitRecoveryModel | null {
  const { entries, heldCount = 0, now = Date.now(), thread } = input;
  const run = limitedRun(thread, entries);
  if (!run || !thread) return null;
  const runId = run.runId ?? run.id;
  const placement = placementForSelection(input.placements, {
    environmentId: thread.environmentId,
    harnessInstanceId: thread.harnessInstanceId,
  });
  const chatGptKind = classifyChatGptUsageLimit({
    driverKind: placement?.driverKind,
    providerCode: run.error.providerCode ?? thread.failureProviderCode,
    message: run.error.message,
  });

  const included =
    run.error.message === "INCLUDED_AI_LIMIT"
      ? "week"
      : run.error.message === "INCLUDED_AI_ENDED"
        ? "ended"
        : undefined;
  // A run names the account, the task names its provider. Only the included account
  // can run this provider. Never infer it from an error or a missing account.
  if (
    included &&
    run.harnessInstanceId === thread.harnessInstanceId &&
    thread.modelSelection.providerId === includedAiProvider
  )
    return {
      runId,
      included,
      driverKind: null,
      chatGptKind: null,
      needsOwnAi: true,
      title:
        included === "week" ? "You’ve used this week’s included AI." : "Included AI has ended.",
      detail:
        included === "week"
          ? "It resets Thursday at 18:00 UTC. You can also choose your own AI in Settings → AI. Your provider bills API use separately."
          : "Choose your own AI in Settings → AI to continue. Your provider bills API use separately.",
      timing: null,
      resetAt: null,
      resetPassed: false,
      canSchedule: false,
      scheduled: false,
      resuming: false,
      resumeActionLabel: null,
      holdsMessages: false,
    };
  const free = isFreeModel(thread.modelSelection);
  const ownAi = input.placements.some(
    (option) =>
      option.environmentId === thread.environmentId &&
      option.harnessInstanceId !== thread.harnessInstanceId &&
      automaticallyRunnable(option),
  );

  const resetMs = usageLimitResetMs(thread, entries);
  const resetAt = resetMs === null ? null : new Date(resetMs).toISOString();
  const resetPassed = resetMs !== null && resetMs <= now;
  const canSchedule =
    thread.doneAt === null &&
    input.hasPendingRequest !== true &&
    resetMs !== null &&
    // A window that had ended when the Run started says nothing about the next one.
    !(resetMs <= startedMs(run, thread));
  const recovery = thread.limitRecovery;
  const scheduled =
    canSchedule &&
    recovery?.autoResume === true &&
    recovery.runId === runId &&
    Date.parse(recovery.resetAt) === resetMs;
  const resuming = scheduled && resetPassed;

  const at = resetMs === null ? null : resetTime(resetMs, now);
  // Somebody else may be signed in by now, so only the account's own reading puts its name here.
  const account =
    placement && !resetPassed && usageLimitReached(placement, thread.modelSelection, now)
      ? observedAccountConnection(placement.observedConnections)?.accountLabel
      : undefined;
  const held =
    heldCount > 0 ? ` with your ${heldCount} held message${heldCount > 1 ? "s" : ""}` : "";
  return {
    runId,
    // A free model wears no mark: the person never chose the engine that brought it.
    driverKind: free ? null : chatGptKind === null ? (placement?.driverKind ?? null) : "codex",
    chatGptKind,
    needsOwnAi: free && !ownAi,
    title: free
      ? freeModelUsedUp.title
      : `${chatGptKind === null ? (placement?.engineName ?? thread.harnessLabel) : "ChatGPT"} usage limit reached${account ? ` for ${account}` : ""}`,
    timing:
      at === null
        ? null
        : resuming
          ? autoResumePending
          : scheduled
            ? `Resumes ${at}${held}`
            : resetPassed
              ? `Limit reset ${at}`
              : `Resets ${at}`,
    detail: free
      ? ownAi
        ? "Pick your own AI below and send a message to go on."
        : freeModelUsedUp.signIn
      : chatGptKind === "workspace"
        ? "You’ve reached your workspace’s limit for using your ChatGPT plan in other apps. Copy a request to ask your workspace admin for increased usage limits."
        : at !== null
          ? null
          : chatGptKind === "personal"
            ? "Review your usage settings in ChatGPT."
            : "No reset time given. Send a message to try again.",
    resetAt,
    resetPassed,
    canSchedule,
    scheduled,
    resuming,
    resumeActionLabel:
      !canSchedule || resuming
        ? null
        : scheduled
          ? "Cancel auto-resume"
          : resetPassed
            ? "Resume now"
            : "Resume at reset",
    holdsMessages: resetMs !== null && !resetPassed,
  };
}

export interface UsageLimitAction {
  readonly kind:
    "wait" | "resume" | "sign-in" | "add-key" | "copy-request" | "manage-usage" | "switch-account";
  readonly label: string;
  /** The one step that gets the task going again; the rest stand back. */
  readonly primary: boolean;
}

/** What the reader can do about a limit, in order. Away from the Host, only what needs none. */
export function usageLimitActions(
  model: UsageLimitRecoveryModel,
  reader: {
    readonly canRespond: boolean;
    readonly copied: boolean;
    readonly plansBlocked?: boolean;
    /** The account `usageLimitAlternative` found, by name. */
    readonly switchTo: string | null;
  },
): readonly UsageLimitAction[] {
  if (model.included)
    return reader.canRespond
      ? [
          ...(model.included === "week"
            ? [{ kind: "wait", label: "Wait", primary: true } as const]
            : []),
          ...(reader.plansBlocked
            ? []
            : [
                {
                  kind: "sign-in",
                  label: "Sign in with your plan",
                  primary: model.included === "ended",
                } as const,
              ]),
          {
            kind: "add-key",
            label: "Add a key",
            primary: model.included === "ended" && !!reader.plansBlocked,
          },
        ]
      : [];
  if (model.resuming) return [];
  const resume = reader.canRespond ? model.resumeActionLabel : null;
  return [
    ...(resume === null
      ? []
      : [{ kind: "resume", label: resume, primary: !model.scheduled } as const]),
    ...(model.needsOwnAi && reader.canRespond
      ? [{ kind: "sign-in", label: "Sign in to your AI", primary: resume === null } as const]
      : []),
    ...(model.chatGptKind === "workspace"
      ? [
          {
            kind: "copy-request",
            label: reader.copied ? "Copy again" : "Copy request for admin",
            primary: resume === null && !reader.copied,
          } as const,
        ]
      : model.chatGptKind === "personal"
        ? [{ kind: "manage-usage", label: "Manage usage", primary: false } as const]
        : []),
    ...(reader.canRespond && reader.switchTo !== null
      ? [
          {
            kind: "switch-account",
            label: `Switch to ${reader.switchTo}`,
            primary: false,
          } as const,
        ]
      : []),
  ];
}

/** The limit a task's row shows, from the task's own facts. */
export interface TaskUsageLimit {
  readonly resetAt: string | null;
  readonly scheduled: boolean;
}

/** A limited task in a list: "Limited", "Resumes Mon", "Ready to resume". */
export function taskUsageLimitLabel(limit: TaskUsageLimit, now: number): string {
  const resetMs = limit.resetAt === null ? Number.NaN : Date.parse(limit.resetAt);
  if (!Number.isFinite(resetMs)) return "Limited";
  if (resetMs <= now) return limit.scheduled ? autoResumePending : "Ready to resume";
  if (!limit.scheduled) return "Limited";
  return `Resumes ${
    sameDay(resetMs, now)
      ? format(resetMs, time)
      : format(
          resetMs,
          resetMs - now < 6 * 24 * 60 * 60 * 1_000
            ? { weekday: "short" }
            : { month: "short", day: "numeric" },
        )
  }`;
}

const time = { hour: "numeric", minute: "2-digit" } as const;

/** "5:28 PM" today, otherwise "Dec 21, 5:28 PM". */
function resetTime(ms: number, now: number): string {
  return format(ms, sameDay(ms, now) ? time : { month: "short", day: "numeric", ...time });
}

function format(ms: number, options: Intl.DateTimeFormatOptions): string {
  return new Intl.DateTimeFormat(undefined, options).format(ms);
}

function sameDay(left: number, right: number): boolean {
  return new Date(left).toDateString() === new Date(right).toDateString();
}
