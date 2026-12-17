import {
  localMachineOwnerEmail,
  type AccountSignInProvider,
  type AuthenticatedUser,
} from "@opensteer/core";
import type { OwnerProfileView } from "@opensteer/protocol";
import type { DeploymentAccessSnapshot } from "@opensteer/protocol/desktop";

/** The person this app is signed in as, as the sidebar's button and the Account page show them. */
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
 * Who is signed in, or null when nobody is: a desktop Home used without an account, or a browser
 * on this computer's own local owner session. A browser that came through the website signed in
 * with the Account this Opensteer belongs to, whose email the Opensteer keeps with the owner's
 * name. The name comes from the Home's owner profile, then the sign-in's display name, then the
 * email's local part.
 */
export function shellPerson(input: {
  readonly user: AuthenticatedUser | null;
  readonly ownerProfile: OwnerProfileView | null;
  /** The desktop app's Account, or null in a browser. */
  readonly account: DeploymentAccessSnapshot["account"] | null;
  readonly desktop: boolean;
  /** How a browser's session began; "personal-remote" came from the website with the Account. */
  readonly sessionSurface?: "canonical" | "personal-remote" | null;
}): ShellPerson | null {
  const { account, desktop, ownerProfile } = input;
  // This computer's own owner stands in for "nobody signed in": its name and email are made up.
  const user = input.user && input.user.email !== localMachineOwnerEmail ? input.user : null;
  const throughAccount = !desktop && input.sessionSurface === "personal-remote";
  const signedIn = desktop ? account?.status === "signed-in" : user !== null || throughAccount;
  if (!signedIn) return null;
  const email =
    (desktop ? account?.email : null) ??
    user?.email ??
    (throughAccount ? ownerProfile?.email : null) ??
    null;
  const name =
    present(ownerProfile?.name) ??
    present(user?.displayName) ??
    present(email ? email.slice(0, Math.max(0, email.lastIndexOf("@"))) : null) ??
    email ??
    "Signed in";
  const signInProvider = desktop ? account?.signInProvider : undefined;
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
