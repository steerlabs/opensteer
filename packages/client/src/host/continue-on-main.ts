import { mainComputerWords } from "../computers/main-computer.js";
import {
  HostClientRequestError,
  type EnvironmentSummary,
  type RunQueueEntry,
  type ThreadAutomation,
} from "./client.js";
import { accountOwnerChangesReason, isAbsoluteThreadFolder } from "@opensteer/core";
import { threadStartWait } from "./thread-activity.js";
import { environmentWakesForTask } from "./thread-placement.js";

/** What a person can do about a task that waits for a computer other than the main one. */
export interface ContinueOnMainOffer {
  /** What it waits for. */
  readonly waiting: string;
  /** What going on elsewhere means. */
  readonly detail: string;
  /** The button. */
  readonly action: string;
}

/**
 * A task that can't start on its computer now, because that is offline, has tasks turned off or
 * never confirmed that the last Run stopped, can go on at the main computer. Null while it can
 * start, on the main computer itself, and at a Home that can't do it.
 */
export function continueOnMainOffer(input: {
  readonly capable: boolean;
  readonly environments: readonly EnvironmentSummary[];
  /** The task's automations; absent until they are read, and when that failed. */
  readonly automations?: readonly ThreadAutomation[] | undefined;
  readonly runQueue: readonly RunQueueEntry[];
  readonly thread: Parameters<typeof threadStartWait>[0]["thread"] & {
    readonly folder?: string | null | undefined;
  };
}): ContinueOnMainOffer | null {
  const { environments, thread } = input;
  if (!input.capable || thread.status === "archived") return null;
  const here = environments.find(({ id }) => id === thread.environmentId);
  const main = environments.find(({ kind }) => kind === "main");
  // One that wakes for its work needs no other computer.
  if (!here || !main || here.id === main.id || environmentWakesForTask(here)) return null;
  const wait = threadStartWait(input);
  const waiting =
    wait && wait.kind !== "account-preparing"
      ? wait.label
      : here.connected
        ? null
        : `${here.name} is offline`;
  if (!waiting) return null;
  const folder = thread.folder && isAbsoluteThreadFolder(thread.folder) ? thread.folder : null;
  const detail = folder
    ? mainComputerWords("continue.detailFolder", { folder, old: here.name })
    : mainComputerWords("continue.detail");
  // One that runs all the time may still do so on a computer that can't be heard. While nobody
  // knows whether the task has one, that is said too.
  const watches = here.connected
    ? null
    : !input.automations
      ? "continue.watchUnknown"
      : input.automations.some(
            ({ kind, paused, ended, taskId }) =>
              kind === "watch" && !paused && !ended && (taskId === null || taskId === thread.id),
          )
        ? "continue.watch"
        : null;
  return {
    waiting,
    detail: watches ? `${detail} ${mainComputerWords(watches, { old: here.name })}` : detail,
    action: mainComputerWords("continue.action", { main: main.name }),
  };
}

/**
 * The AI account a refusal told the person of, because the chat would go on with one of another
 * owner: the next press names it. Null for every other failure.
 */
export function accountToldOf(error: unknown): string | null {
  return error instanceof HostClientRequestError && error.reason === accountOwnerChangesReason
    ? (error.account ?? null)
    : null;
}
