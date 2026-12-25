export { nextAccountName } from "@opensteer/core";

/**
 * Whose account it was on the computer it came from, for the person to tell which sign-in goes
 * where. Null once that address is signed in, or nobody says whose the sign-in is.
 */
export function addressBefore(
  account: { readonly wasSignedInAs?: string | undefined },
  signedIn: { readonly accountLabel?: string | undefined } | null,
): string | null {
  const before = account.wasSignedInAs;
  if (!before || (signedIn && (signedIn.accountLabel ?? before) === before)) return null;
  return `Before the move: ${before}`;
}

export function accountDisplayName(input: {
  readonly name: string;
  readonly engineName: string;
  readonly accountLabel?: string | undefined;
}): string {
  const suffix = input.name.slice(input.engineName.length);
  return input.accountLabel !== undefined &&
    (input.name === input.engineName ||
      (input.name.startsWith(input.engineName) && /^ [0-9]+$/u.test(suffix)))
    ? input.accountLabel
    : input.name;
}
