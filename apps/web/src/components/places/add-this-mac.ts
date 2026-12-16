/** Continue opening the selected Home when it wakes. A saved destination is never
 * permission to enroll the Mac or to let agents use it. */
export interface AddThisMacWish {
  readonly deploymentId: string;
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
    // Without storage the wish lasts as long as this window: the person can still wait for their main computer.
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
