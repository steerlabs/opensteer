import type { RequestSettlement } from "@opensteer/core";
import type { ThreadSummary } from "./client.js";
import {
  requestedSignIn,
  signInUnavailable,
  type ResolvedSignIn,
} from "./harness-authentication.js";
import type { ThreadPlacementOption } from "./thread-placement.js";

/**
 * What a task whose AI account is signed out offers its person, the same on every client.
 * Every way forward is read from the client's live accounts, so signing in or a failed inspection
 * changes what is offered. A client draws `note` as one muted line and each way forward as one
 * button.
 */
export interface PausedTaskView {
  /** One line under the title, or null when the title says enough. */
  readonly note: string | null;
  /** The exact account's own sign-in, when this client can start it. */
  readonly signIn: (ResolvedSignIn & { readonly buttonLabel: string }) | null;
  /** The account to read again, for a sign-in made outside Opensteer. */
  readonly checkAgain: ThreadPlacementOption | null;
  readonly declineLabel: "Close";
}

export function pausedTaskView(input: {
  /** A `home-auth` settlement: the signed-out account the task could not run on. */
  readonly settlement: RequestSettlement;
  readonly placements: readonly ThreadPlacementOption[];
  /** The task, when this client has it: used to match the account's environment. */
  readonly thread: Pick<ThreadSummary, "environmentId"> | null;
  /** Whether this client can run an account's sign-in itself. */
  readonly canSignIn: boolean;
  /** Whether a check again has already found the account still signed out. */
  readonly checked?: boolean;
}): PausedTaskView {
  const { placements, settlement, thread } = input;
  const account =
    placements.find(
      (placement) =>
        placement.harnessInstanceId === settlement.harnessInstanceId &&
        (!thread || placement.environmentId === thread.environmentId),
    ) ?? null;
  const signIn = input.canSignIn ? requestedSignIn(placements, settlement) : null;
  return {
    checkAgain: account,
    declineLabel: "Close",
    // A locally saved sign-in can still be the one the provider refused.
    note: account?.available
      ? account.reportedSignedOut
        ? `The provider rejected the sign-in for ${account.accountName}. Sign in again to continue.`
        : `${account.accountName} is signed in here. Send a message to try again.`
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
  };
}
