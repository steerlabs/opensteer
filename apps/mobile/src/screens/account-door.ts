import {
  classifyClientFailure,
  type AccountDeploymentDirectoryUnavailable,
  type AccountDestination,
  type AccountOpensteer,
} from "@opensteer/client/connections";
import type { DesktopAccountAuthState } from "@opensteer/protocol/desktop";
import { deploymentUnavailableReasonExplanation } from "@opensteer/protocol/deployment-status";
import type { DeploymentRow } from "../client/deployment-rows.js";
import { signInStorageSentence } from "../platform/sign-in-storage.js";
import { signInStorageWords } from "../ui/client-feedback.js";

type AccountState = DesktopAccountAuthState["account"];

/** Expo's own words for a Keychain or Keystore call the platform refused. */
const secureStoreException =
  /Keychain|SecureStore|entitlement|(?:get|set|delete)ValueWithKeyAsync|isAvailableAsync/u;

export function accountDoorPresentation(
  account: AccountState,
  starting: boolean,
  noun: "iPhone" | "phone" = "phone",
): { readonly description: string; readonly disabled: boolean; readonly title: string } {
  const signingIn = starting || account.status === "authorizing";
  // The sign-in storage says this itself; an exception that still arrives in Expo's words
  // reads the same, never as the exception.
  const unavailableDetail =
    account.detail !== null && secureStoreException.test(account.detail)
      ? signInStorageSentence(noun)
      : account.detail;
  if (signingIn) {
    return {
      description: unavailableDetail ?? "Complete authorization in your browser.",
      disabled: true,
      title: "Finish signing in in your browser",
    };
  }
  return {
    description: account.available
      ? account.status === "error"
        ? (unavailableDetail ?? "Your Opensteer account could not be reached.")
        : "Sign in with your Opensteer account."
      : (unavailableDetail ?? "This build was made without the Opensteer account service."),
    // Without the account service there is nothing to try. A sign-in this phone couldn't read
    // (locked when the app opened) is read again by trying.
    disabled: !account.available && account.status !== "error",
    title: account.status === "error" ? "Try signing in again" : "Sign in",
  };
}

/**
 * What the first screen says when signing in to the Opensteer account didn't end signed in.
 * Cancellation and storage refusals each say why in one plain line.
 */
export function accountSignInFailureText(error: unknown): string {
  if (classifyClientFailure(error).kind === "cancelled") return "Sign-in was cancelled.";
  return signInStorageWords(error) ?? "Couldn't sign in to your Opensteer account.";
}

export type DeploymentsPresentation =
  "list" | "opening" | "signed-in-empty" | "unreachable" | "welcome";

/**
 * Decides what the root screen shows:
 * - signed out: Welcome, whatever this phone has saved (only a build with no account service
 *   presents saved entries without a sign-in);
 * - more than one openable entry (held from before one Account had one Opensteer): a list;
 * - the account's one Opensteer, which no phone can open now (`unopenableHere`): unreachable
 *   state, saying why, never opened only to fail;
 * - one openable entry: short "Opening…" state while opening directly;
 * - blocked legacy entries only: list so the person can see why they cannot open;
 * - zero entries, signed in, directory still loading: "Opening…";
 * - zero entries, signed in, unreachable/error directory, an Opensteer that can't open now, or a
 *   Cloud Computer of theirs still being set up or stopped: unreachable state (which says which),
 *   never first-time setup;
 * - zero entries, signed in, the account has no Opensteer: empty setup state.
 */
export function deploymentsPresentation(input: {
  readonly rows: readonly DeploymentRow[];
  readonly hasAccountIdentity: boolean;
  readonly signInRequired: boolean;
  readonly directoryStatus: "error" | "idle" | "loading" | "ready";
  readonly unavailableCount: number;
  /** Where the account's list sends the person (`MobileDirectoryState.destination`). */
  readonly destination?: AccountDestination | undefined;
}): DeploymentsPresentation {
  if (!input.hasAccountIdentity && input.signInRequired) return "welcome";
  const openableCount = input.rows.filter(deploymentCanOpen).length;
  if (openableCount > 1) return "list";
  const stuck = unopenableHere(input.destination);
  if (stuck && input.rows.every((row) => row.deploymentId === stuck.deploymentId))
    return "unreachable";
  if (openableCount === 1) return "opening";
  if (input.rows.length > 0) return "list";
  if (!input.hasAccountIdentity) return "welcome";
  if (input.directoryStatus === "idle" || input.directoryStatus === "loading") return "opening";
  if (
    input.directoryStatus === "error" ||
    input.unavailableCount > 0 ||
    input.destination?.kind === "cant-open" ||
    input.destination?.kind === "cloud-setup" ||
    input.destination?.kind === "cloud-stopped"
  )
    return "unreachable";
  return "signed-in-empty";
}

/**
 * The account's one Opensteer, when it can't be opened from a phone now and opening it would only
 * fail: nothing can reach its computer, Opensteer was signed out there, or its Cloud Computer is
 * stopped. One that is asleep or not responding still opens, and waits there for it to answer.
 */
export function unopenableHere(
  destination: AccountDestination | null | undefined,
): AccountOpensteer | null {
  if (destination?.kind !== "cant-open") return null;
  const { cantOpen } = destination.opensteer;
  return cantOpen === "unreachable" || cantOpen === "paused" || cantOpen === "cloud-stopped"
    ? destination.opensteer
    : null;
}

/**
 * Which places are shown, by the one rule every app keeps: a place only its own computer can open
 * (an account's Mac with no route a phone can use, left from before an account had one Opensteer)
 * is left out, unless it is the one open, which stays to say why. Asleep and unreachable places
 * stay: they open again on their own.
 */
export function shownDeployments(
  rows: readonly DeploymentRow[],
  selectedId: string | null,
): readonly DeploymentRow[] {
  return rows.filter((row) => row.remoteAccessOff !== true || row.deploymentId === selectedId);
}

/** Verification failures need repair before selecting them can be safe or useful. */
export function deploymentCanOpen(row: DeploymentRow): boolean {
  return row.status !== "unverified" && row.status !== "update-required";
}

/** Auto-open applies only when the destination is unambiguous (exactly one openable entry). */
export function eligibleSingletonDeployment(rows: readonly DeploymentRow[]): DeploymentRow | null {
  const eligible = rows.filter(deploymentCanOpen);
  return eligible.length === 1 ? eligible[0]! : null;
}

export function accountFlowCanContinue(input: {
  readonly active: boolean;
  readonly currentGeneration: number;
  readonly currentSelection: string | null;
  readonly expectedGeneration: number;
  readonly expectedSelection: string | null;
}): boolean {
  return (
    input.active &&
    input.currentGeneration === input.expectedGeneration &&
    input.currentSelection === input.expectedSelection
  );
}

export function deploymentOpenLabel(row: DeploymentRow): string {
  if (!deploymentCanOpen(row)) return `Show why ${row.name} cannot open`;
  if (row.signIn !== null) {
    return `Open and sign in to ${row.name}`;
  }
  return `Open ${row.name}`;
}

export function accountIdentityLabel(identity: NonNullable<AccountState["identity"]>): string {
  return identity.email ?? identity.subject;
}

export function accountDirectoryUnavailablePresentation(
  entry: AccountDeploymentDirectoryUnavailable,
): { readonly detail: string; readonly title: string } {
  const sharedDetail = deploymentUnavailableReasonExplanation(entry.reason);
  return {
    detail:
      entry.reason === "host-unavailable"
        ? `${sharedDetail} Pull down to try again.`
        : entry.reason === "not-active"
          ? "Opensteer isn’t ready on this computer yet."
          : sharedDetail,
    title: entry.name,
  };
}
