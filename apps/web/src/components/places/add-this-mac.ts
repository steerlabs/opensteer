import type { DeviceInitialAccess } from "@opensteer/protocol";

/**
 * "Add this Mac to Opensteer", remembered on this Mac until the account's Opensteer opens and
 * this Mac joins it as a device: the one switch the person set, for the Opensteer they chose.
 * It outlives a quit, because the main computer can be asleep for a while; it is forgotten
 * once the join is sent, or when another account signs in.
 */
export interface AddThisMacWish {
  readonly deploymentId: string;
  /** "Let agents use this Mac". */
  readonly agents: boolean;
  readonly issuer: string;
  readonly subject: string;
}

const storageKey = "opensteer.add-this-mac.v1";

function readAll(): AddThisMacWish | null {
  try {
    const raw = globalThis.localStorage?.getItem(storageKey);
    if (!raw) return null;
    const value = JSON.parse(raw) as Partial<AddThisMacWish>;
    return typeof value.deploymentId === "string" &&
      typeof value.agents === "boolean" &&
      typeof value.issuer === "string" &&
      typeof value.subject === "string"
      ? (value as AddThisMacWish)
      : null;
  } catch {
    return null;
  }
}

export function rememberAddThisMac(wish: AddThisMacWish): void {
  try {
    if (!globalThis.localStorage) throw new Error("No storage.");
    globalThis.localStorage.setItem(storageKey, JSON.stringify(wish));
    memory = null;
  } catch {
    // Without storage the wish lasts as long as this window: the join still happens once the
    // Opensteer opens in it.
    memory = wish;
  }
}

/** The wish only while storage refused it; stored wishes are read from storage alone. */
let memory: AddThisMacWish | null = null;

/** The wish for this account, when one is waiting. */
export function addThisMacWish(
  account: { readonly issuer?: string | undefined; readonly subject?: string | undefined } | null,
): AddThisMacWish | null {
  const wish = readAll() ?? memory;
  if (!wish || !account?.issuer || !account.subject) return null;
  return wish.issuer === account.issuer && wish.subject === account.subject ? wish : null;
}

export function forgetAddThisMac(): void {
  memory = null;
  try {
    globalThis.localStorage?.removeItem(storageKey);
  } catch {
    // Nothing kept, nothing to forget.
  }
}

/**
 * What the switch means for this Mac as a device, in the access model devices already have.
 * Off: it joins with nothing agents can use, and no tasks run on it. On: exactly what joining a
 * Mac offered before — its browser, apps and files, with tasks running on it.
 */
export function addThisMacAccess(agents: boolean): DeviceInitialAccess {
  return agents
    ? { apps: true, browser: true, files: true }
    : { agents: false, apps: false, browser: false, files: false };
}
