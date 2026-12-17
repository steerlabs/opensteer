import type { Request, RequestSettlement } from "@opensteer/core";
import type { ThreadSummary } from "./client.js";
import type { ExecutionSelection } from "./execution-preferences.js";
import {
  requestedSignIn,
  signInUnavailable,
  type ResolvedSignIn,
} from "./harness-authentication.js";
import type { ThreadPlacementOption } from "./thread-placement.js";
import {
  pausedTaskResumeText,
  usageLimitAlternative,
  usageLimitRecoverySelection,
} from "./usage-notice.js";

/**
 * What a task its AI account could not run — signed out, or out of usage — offers its person, the
 * same on every client. The Home says which account refused, why, and when it continues the task
 * itself; every way forward is read from the client's live accounts, so one that recovers or runs
 * out meanwhile changes what is offered. A client draws `note` as one muted line and each way forward as one button.
 */
export interface PausedTaskView {
  /** One line under the title, or null when the title says enough. */
  readonly note: string | null;
  /** The exact account's own sign-in, when this client can start it. */
  readonly signIn: (ResolvedSignIn & { readonly buttonLabel: string }) | null;
  /** An account with capacity the task continues on in place; the Home resumes it once switched. */
  readonly switchTo: {
    readonly accountName: string;
    readonly selection: ExecutionSelection;
  } | null;
  /** The account to read again, for a sign-in made outside Opensteer. */
  readonly checkAgain: ThreadPlacementOption | null;
  /** Declining stops a task that would otherwise continue on its own, or just dismisses the ask. */
  readonly declineLabel: "Don’t continue" | "Dismiss";
}

export function pausedTaskView(input: {
  /** A `home-auth` settlement: the account the task could not run on, why, and when it continues. */
  readonly settlement: RequestSettlement;
  readonly placements: readonly ThreadPlacementOption[];
  /** The task, when this client has it: its account, model and how it may continue. */
  readonly thread: Pick<
    ThreadSummary,
    "accessMode" | "continuationIdentity" | "environmentId" | "harnessInstanceId" | "modelSelection"
  > | null;
  /** Whether this client can run an account's sign-in itself. */
  readonly canSignIn: boolean;
  /** Whether a check again has already found the account still signed out. */
  readonly checked?: boolean;
  readonly now?: number;
}): PausedTaskView {
  const { placements, settlement, thread } = input;
  const account =
    placements.find(
      (placement) =>
        placement.harnessInstanceId === settlement.harnessInstanceId &&
        (!thread || placement.environmentId === thread.environmentId),
    ) ?? null;
  if (settlement.authReason === "usage-limit") {
    const resumes = pausedTaskResumeText(settlement.resumesAt, input.now);
    // A task already moved off the account was continued by the move.
    const alternative =
      thread && thread.harnessInstanceId === settlement.harnessInstanceId
        ? usageLimitAlternative(placements, thread, input.now)
        : null;
    return {
      checkAgain: null,
      declineLabel: resumes ? "Don’t continue" : "Dismiss",
      note: resumes,
      signIn: null,
      switchTo:
        alternative && thread
          ? {
              accountName: alternative.accountName,
              selection: usageLimitRecoverySelection(alternative, thread.modelSelection),
            }
          : null,
    };
  }
  const signIn = input.canSignIn ? requestedSignIn(placements, settlement) : null;
  return {
    checkAgain: account,
    declineLabel: "Dismiss",
    // The provider refused an account this computer still reads as signed in: only running it
    // again can tell, and the task's next message does.
    note: account?.available
      ? `${account.accountName} is signed in here. Send a message to try again.`
      : // Only an account that reads as needing a sign-in is "still signed out"; one that could
        // not be inspected says why below instead.
        input.checked && account?.availability === "authentication-required"
        ? "Still signed out."
        : signIn
          ? null
          : signInUnavailable(placements, settlement),
    signIn: signIn
      ? { ...signIn, buttonLabel: signIn.request.useLocalSignIn ? signIn.label : "Sign in" }
      : null,
    switchTo: null,
  };
}

/**
 * The provider's own words under a request's title. A usage-limited task whose continuation the
 * Home has dated drops them: the line under it says when, in the reader's own time, and the
 * provider's message would only say it again in its own format.
 */
export function pausedTaskDetail(
  request: Pick<Request, "presentation" | "settlement">,
): string | undefined {
  const { settlement } = request;
  return settlement?.subjectKind === "home-auth" &&
    settlement.authReason === "usage-limit" &&
    settlement.resumesAt
    ? undefined
    : request.presentation.detail;
}
