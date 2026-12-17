import { homeKindWords } from "@opensteer/client/computers";
import {
  describeConnectionAccess,
  isNetworkedHome,
  usesHostNativeOAuth,
  type DeploymentConnection,
} from "@opensteer/client/connections";
import type { HostSessionExchangeFailure } from "@opensteer/client/auth";
import type { DeploymentId } from "@opensteer/core";

/**
 * What the live attachment is doing. Only the one Deployment this phone is
 * attached to has one — every other row is a credential and an address, and
 * saying anything about a socket that was never opened would be an invention.
 */
export type DeploymentAttachment = "connected" | "connecting" | "offline" | "reconnecting";

/**
 * What a live verification of the route this phone would actually use found.
 *
 * The two version arms are the vocabulary the verification itself uses, and
 * they are kept apart because they name different repairs: one person updates
 * the deployment, the other updates the app. `identity-mismatch` is neither —
 * it means the address answered as some other Host — and is worth its own word
 * because treating it as "unknown" is how a route that leads somewhere else
 * goes unnoticed. A Host that could not be reached at all produces no
 * verification: that is a connection state, not a verdict.
 */
export type HostVerification = "client-too-old" | "host-too-old" | "identity-mismatch";

export const phoneUpdateDetail =
  "Update Opensteer on this phone from the App Store, TestFlight or Google Play. If no update is available yet, use Opensteer on your computer for now.";
export function homeUpdateDetail(name: string): string {
  return `Update Opensteer on ${name}. On that computer, open the Opensteer menu and choose Check for Updates…`;
}

/**
 * What a row on the Deployments screen says.
 *
 * Every word is something observed. `connected` and the three states beside it
 * come from the socket that is open; `signed-in` says only what it says — a
 * credential is held and usable — because a credential in protected storage is
 * not a connection and calling it one is the difference between a row a person
 * can trust and one they learn to ignore.
 */
export type DeploymentStatus =
  | DeploymentAttachment
  | "needs-sign-in"
  | "signed-in"
  | "unavailable"
  | "unverified"
  | "update-required";

/**
 * The door a Deployment that needs a credential opens.
 *
 * A Home at its own address runs its own authorization server, so the person
 * signs in through the system browser. A Personal computer reached over Opensteer
 * Connect needs nobody: the Account signs a grant for the route and the Host
 * exchanges it. A legacy private-route entry without a live session asks the
 * person to sign in with their Opensteer account.
 */
export type DeploymentSignIn = "account-grant" | "account-sign-in" | "host-oauth";

export interface DeploymentFacts {
  /** The open attachment's state, or null for every row that is not attached. */
  readonly attachment: DeploymentAttachment | null;
  /** Whether a credential this deployment accepts is held and still usable. */
  readonly credentialed: boolean;
  /** Why an automatic Personal-session exchange could not produce a credential. */
  readonly sessionFailure?: HostSessionExchangeFailure | null;
  /** Whether the person previously signed out or lost a Host session for this Deployment. */
  readonly signedOut?: boolean;
  /** What a live verification of the resolved route found, if one has answered. */
  readonly verification: HostVerification | null;
}

export interface DeploymentRow {
  readonly deploymentId: DeploymentId;
  /** True when the Account directory owns this row, so the phone may not drop it. */
  readonly accountManaged: boolean;
  readonly kindLabel: string;
  readonly name: string;
  /** Where this app would talk to it, which is also what the row shows. */
  readonly origin: string;
  /** Non-null exactly when the status is `needs-sign-in`. */
  readonly signIn: DeploymentSignIn | null;
  /** True when the person previously signed out or the Host rejected an active session. */
  readonly signedOut?: boolean;
  /** The last session-exchange answer for this attachment attempt. */
  readonly sessionFailure?: HostSessionExchangeFailure | null;
  /** Non-null exactly when the status is `update-required` or `unverified`. */
  readonly verification: HostVerification | null;
  readonly status: DeploymentStatus;
  /**
   * The Opensteer account lists this Mac's Home with no Remote access route: Remote access is
   * off there (or not yet on), which is not the same as the Mac being asleep.
   */
  readonly remoteAccessOff?: boolean;
}

/**
 * A phone never runs the Personal Host it is talking to, so the resolver is
 * always asked with a null local runtime: the owner arm belongs to the computer
 * at the keyboard and cannot be reached from here.
 */
export function describeDeploymentRow(
  connection: DeploymentConnection,
  facts: DeploymentFacts,
): DeploymentRow {
  const access = describeConnectionAccess(connection, null);
  const status = deploymentStatusOf(access.access !== null, facts);
  const sessionFailure = facts.sessionFailure ?? null;
  return {
    accountManaged: connection.source.kind === "account",
    deploymentId: access.deploymentId,
    kindLabel: deploymentKindLabel(connection),
    name: connection.name,
    origin: access.origin,
    signIn:
      status !== "needs-sign-in"
        ? null
        : sessionFailure === "account-required"
          ? "account-grant"
          : usesHostNativeOAuth(connection)
            ? "host-oauth"
            : access.access === "connect"
              ? "account-grant"
              : "account-sign-in",
    sessionFailure,
    ...(facts.signedOut ? { signedOut: true } : {}),
    status,
    verification: facts.verification,
    ...(connection.source.kind === "account" &&
    connection.reachability === "routed" &&
    connection.personalAccessRoute === null
      ? { remoteAccessOff: true }
      : {}),
  };
}

/**
 * Precedence, worst first. A verification that answered is ahead of everything
 * else because it is the only fact that says the connection itself is wrong
 * rather than merely absent; a route that resolves to nothing is ahead of the
 * credential because there is nowhere to present one; and the attachment is
 * read only once there is both a place and a credential, because it cannot
 * exist otherwise.
 */
function deploymentStatusOf(reachable: boolean, facts: DeploymentFacts): DeploymentStatus {
  if (facts.verification === "identity-mismatch") return "unverified";
  if (facts.verification !== null) return "update-required";
  if (!reachable) return "unavailable";
  if (facts.sessionFailure === "unavailable") return "offline";
  if (facts.sessionFailure !== undefined && facts.sessionFailure !== null) return "needs-sign-in";
  if (!facts.credentialed) return "needs-sign-in";
  return facts.attachment ?? "signed-in";
}

/** What the action on a row that needs a credential is called. */
export function deploymentSignInLabel(signIn: DeploymentSignIn): string {
  return signIn === "account-sign-in" ? "Sign in with Opensteer" : "Sign in";
}

/**
 * The kind, from the one table of words every client reads — and only the words its own
 * data supports. A Home reached at its own address is a server until the Account says it is
 * a Cloud Computer (`listedKind`); a phone never hosts a Home, so any other is a person's own computer.
 */
export function deploymentKindLabel(connection: DeploymentConnection): string {
  if (isNetworkedHome(connection.authority.document)) return homeKindWords("server").label;
  return macKind;
}
const macKind = homeKindWords("mac").label;

/**
 * What a row in the list of Homes calls its kind: "Cloud Computer" when the Account says it
 * is one, whatever its record alone would make of it; its record's kind
 * otherwise. The cloud symbol goes with the first.
 */
export function listedKind(
  row: Pick<DeploymentRow, "kindLabel">,
  cloud: boolean,
): { readonly label: string; readonly cloud: boolean } {
  return cloud
    ? { label: homeKindWords("cloud").label, cloud: true }
    : { label: row.kindLabel, cloud: false };
}

/**
 * A Home on a person's own Mac, never a server or Cloud Computer reached at its own address.
 */
export function isMacHomeRow(row: Pick<DeploymentRow, "kindLabel">): boolean {
  return row.kindLabel === macKind;
}

export function deploymentStatusLabel(status: DeploymentStatus): string {
  switch (status) {
    case "connected":
      return "Connected";
    case "connecting":
      return "Connecting";
    case "needs-sign-in":
      return "Needs sign-in";
    case "offline":
      return "Offline";
    case "reconnecting":
      return "Reconnecting";
    case "signed-in":
      return "Signed in";
    case "unavailable":
      return "Unavailable";
    case "unverified":
      return "Unverified";
    case "update-required":
      return "Update required";
  }
}

/**
 * What a row's state means, written out where there is room for a sentence. A
 * state the word already explains — connected, and a credential held for a
 * Deployment nobody has opened — says nothing more, and the row shows the
 * address instead.
 */
export function deploymentStatusDetail(row: DeploymentRow): string | null {
  switch (row.status) {
    case "connected":
    case "signed-in":
      return null;
    case "connecting":
      return "This phone is opening the connection.";
    case "reconnecting":
      return "The connection dropped. This phone is opening it again.";
    case "offline":
      return "This phone cannot reach it right now.";
    case "needs-sign-in":
      if (row.sessionFailure === "account-required") {
        return "Sign in to your Opensteer account again to reconnect.";
      }
      if (row.sessionFailure === "blocked") {
        return "Opensteer on this computer no longer accepts sign-in with your Opensteer account.";
      }
      return row.signIn === "account-sign-in"
        ? "Sign in with your Opensteer account to reconnect."
        : "Sign in to Opensteer to see your work.";
    case "unavailable":
      return isMacHomeRow(row)
        ? row.remoteAccessOff === true
          ? "Sign in to Opensteer on that computer to use it from here."
          : "That computer is asleep or off its network."
        : "Opensteer on this computer can’t be reached right now.";
    case "unverified":
      return "This computer answers as a different Opensteer.";
    case "update-required":
      return row.verification === "host-too-old" ? homeUpdateDetail(row.name) : phoneUpdateDetail;
  }
}
