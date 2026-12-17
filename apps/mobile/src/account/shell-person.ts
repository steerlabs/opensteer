import {
  localMachineOwnerEmail,
  type AccountSignInProvider,
  type AuthenticatedUser,
} from "@opensteer/core";
import type { OwnerProfileView } from "@opensteer/protocol";
import type { DesktopAccountAuthState } from "@opensteer/protocol/desktop";
import { isMacHomeRow, type DeploymentRow } from "../client/deployment-rows.js";

/** The person this app is signed in as, as the drawer footer and Account screen show them. */
export interface ShellPerson {
  readonly name: string;
  readonly email: string | null;
  readonly image: string | null;
  /** One or two letters for an avatar without a picture. */
  readonly initials: string;
  /** Which sign-in provider this session used, when known. */
  readonly signInProvider?: AccountSignInProvider;
}

/**
 * Who is signed in, or null when nobody is (for example a legacy non-account Opensteer).
 * Source order matches web (`apps/web/src/account/shell-person.ts`):
 * owner profile name, then the user's display name, then the email's local part.
 */
export function shellPerson(input: {
  readonly user: AuthenticatedUser | null;
  readonly ownerProfile: OwnerProfileView | null;
  readonly account: DesktopAccountAuthState["account"] | null;
}): ShellPerson | null {
  const { account, ownerProfile } = input;
  const user = input.user && input.user.email !== localMachineOwnerEmail ? input.user : null;
  const accountSignedIn = account?.status === "signed-in" && account.identity !== null;
  if (!accountSignedIn && user === null) return null;
  const email = (accountSignedIn ? account.identity?.email : null) ?? user?.email ?? null;
  const name =
    present(ownerProfile?.name) ??
    present(user?.displayName) ??
    present(email ? email.slice(0, Math.max(0, email.lastIndexOf("@"))) : null) ??
    email ??
    "Signed in";
  const signInProvider = accountSignedIn ? account.identity?.signInProvider : undefined;
  return {
    name,
    email,
    image: user?.image ?? null,
    initials: initialsOf(name),
    ...(signInProvider ? { signInProvider } : {}),
  };
}

function present(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

/** "Tim Jang" → "TJ", "alex" → "A", "" → "·". */
export function initialsOf(name: string): string {
  const words = name
    .trim()
    .split(/[\s._-]+/u)
    .filter((word) => /\p{L}|\p{N}/u.test(word));
  const letters = [words[0], words.length > 1 ? words.at(-1) : undefined]
    .map((word) => (word ? [...word].find((character) => /\p{L}|\p{N}/u.test(character)) : ""))
    .join("");
  return letters ? letters.toLocaleUpperCase() : "·";
}

export interface FooterStatus {
  readonly label: string;
  readonly tone: "amber" | "muted" | "red";
  readonly live?: boolean;
}

/**
 * A status word for the drawer footer only when something is wrong (asleep, offline,
 * sign in again); null when all is well.
 */
export function footerStatus(input: {
  readonly account: DesktopAccountAuthState["account"] | null;
  readonly row: Pick<DeploymentRow, "kindLabel" | "remoteAccessOff" | "status"> | null;
}): FooterStatus | null {
  const { account, row } = input;
  if (account?.status === "error" && account.identity === null) {
    return { label: "Sign in again", tone: "amber" };
  }
  if (row === null) return null;
  switch (row.status) {
    case "connected":
    case "connecting":
    case "signed-in":
      return null;
    case "needs-sign-in":
      return { label: "Sign in again", tone: "amber" };
    case "unavailable":
      // A person's computer sleeps; a server or a Cloud Computer never does: it isn't responding.
      if (!isMacHomeRow(row)) return { label: "Not responding", tone: "muted" };
      return row.remoteAccessOff === true
        ? { label: "Offline", tone: "muted" }
        : { label: "Asleep", tone: "muted" };
    case "offline":
      return { label: "Offline", tone: "muted" };
    case "reconnecting":
      return { label: "Offline", tone: "amber", live: true };
    case "update-required":
      return { label: "Update required", tone: "amber" };
    case "unverified":
      return { label: "Unverified", tone: "red" };
  }
}

export function sameShellPerson(left: ShellPerson | null, right: ShellPerson | null): boolean {
  if (left === right) return true;
  if (left === null || right === null) return false;
  return (
    left.name === right.name &&
    left.email === right.email &&
    left.image === right.image &&
    left.initials === right.initials &&
    left.signInProvider === right.signInProvider
  );
}

export function sameFooterStatus(left: FooterStatus | null, right: FooterStatus | null): boolean {
  if (left === right) return true;
  if (left === null || right === null) return false;
  return left.label === right.label && left.tone === right.tone && left.live === right.live;
}
