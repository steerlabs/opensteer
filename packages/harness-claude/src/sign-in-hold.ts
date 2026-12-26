import { readPrivateJsonFile, trackSignInRenewal } from "@opensteer/harness";
import { isRecord } from "@opensteer/shared/isRecord";
import { stat } from "node:fs/promises";
import { dirname, join } from "node:path";

/** A sign-in as it is on disk, held in memory only to compare it. */
interface ClaudeSignIn {
  readonly accessToken: string;
  /** Milliseconds since the epoch, when the sign-in says. */
  readonly expiresAt: number | undefined;
}

/** What reading the sign-in found, a half-written file already retried. */
export type ClaudeSignInRead =
  | { readonly state: "signed-in"; readonly signIn: ClaudeSignIn }
  | { readonly state: "signed-out" }
  | { readonly state: "unreadable" };

/**
 * Every start of Claude renews a sign-in about to expire, beside whatever else
 * it was started for, and one that ends first loses the credential the provider
 * has just issued in exchange for the old one. Claude gives its sign-in service
 * 30 seconds, then may ask for the profile for 10 more before it saves, and may
 * first have waited up to 16 for another Claude. Counted from when it has initialized.
 */
const startHoldMs = 90_000;
/**
 * The folder Claude keeps beside its sign-in from before it asks for a renewal
 * until it has saved the result. It touches it every five seconds, and takes
 * over one left untouched for a minute, as by a Claude that was killed
 * (2.1.294 and 2.1.347).
 */
const renewingLockName = ".oauth_refresh.lock";
const renewingLockStaleMs = 60_000;
/**
 * One that waits for another, or tries again, has the lock within two seconds
 * of it being let go. Once it was seen and then left alone for longer, nothing
 * is being renewed any more.
 */
const renewingQuietMs = 5_000;
/** However long a Claude says it is renewing, a start is not held longer than this. */
const heldAtMostMs = 5 * 60_000;
const holdPollMs = 100;

/**
 * Settles once another sign-in than `before` is on disk, or none, and otherwise
 * when no Claude is renewing any more. `holdMs` is for when none was ever seen
 * to. While one is, it settles only after `heldAtMostMs`.
 */
async function untilRenewed(
  file: string,
  before: ClaudeSignIn | undefined,
  holdMs: number,
  ended?: AbortSignal,
): Promise<void> {
  const began = performance.now();
  let lastSeen: number | undefined;
  while (!ended?.aborted) {
    // Asked first: what it saves is on disk before it lets go.
    const renewing = await claudeIsRenewing(file);
    const now = performance.now();
    if (now - began >= heldAtMostMs) return;
    if (renewing) lastSeen = now;
    else if (before && (await replaced(file, before))) return;
    else if (lastSeen === undefined ? now - began >= holdMs : now - lastSeen >= renewingQuietMs)
      return;
    await pause(holdPollMs);
  }
}

async function replaced(file: string, before: ClaudeSignIn): Promise<boolean> {
  const read = await readClaudeSignIn(file);
  if (read.state === "unreadable") return false;
  return (
    read.state === "signed-out" ||
    read.signIn.accessToken !== before.accessToken ||
    read.signIn.expiresAt !== before.expiresAt
  );
}

/** Whether any Claude on this computer is renewing the sign-in kept at `file`. */
async function claudeIsRenewing(file: string): Promise<boolean> {
  const lock = await stat(join(dirname(file), renewingLockName)).catch(() => undefined);
  return lock !== undefined && Date.now() - lock.mtimeMs < renewingLockStaleMs;
}

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Claude renews below five minutes; a start takes a moment to look. */
const startRenewsMarginMs = 5 * 60_000 + 30_000;
/** One that still has more than this left once Claude has looked is not renewed. */
const lookedRenewsMarginMs = 5 * 60_000 + 5_000;

const expiresWithin = ({ expiresAt }: ClaudeSignIn, marginMs: number) =>
  expiresAt !== undefined && expiresAt - Date.now() < marginMs;

/**
 * Keeps a start of Claude that answers something else, and would be closed at
 * once, from being closed while it renews the sign-in.
 */
export interface ClaudeStartHold {
  /** Whether the sign-in is so near its expiry that this start may renew it. */
  readonly renews: boolean;
  /** It has initialized, and the time it may need counts from now. */
  readonly initialized: () => void;
  /** It ended without initializing. */
  readonly failed: () => void;
  /** Settles when the start may be closed. */
  readonly over: () => Promise<void>;
}

/**
 * Made just before the start. `file` is where the sign-in is kept, whether or
 * not it can be read: on macOS Claude keeps it in the keychain.
 */
export async function holdClaudeStart(file: string): Promise<ClaudeStartHold> {
  const read = await readClaudeSignIn(file);
  const before = read.state === "signed-in" ? read.signIn : undefined;
  const ran = Promise.withResolvers<boolean>();
  const hold = { initialized: () => ran.resolve(true), failed: () => ran.resolve(false) };
  if (!before || !expiresWithin(before, startRenewsMarginMs)) {
    // Claude says that it is renewing before it answers anything, so a start
    // misjudged here, or one whose expiry is not known, shows it by then.
    return {
      ...hold,
      renews: false,
      over: () => trackSignInRenewal(untilRenewed(file, undefined, 0)),
    };
  }
  const over = trackSignInRenewal(
    ran.promise.then((initialized) => {
      if (!initialized) return undefined;
      return expiresWithin(before, lookedRenewsMarginMs)
        ? untilRenewed(file, before, startHoldMs)
        : untilRenewed(file, undefined, 0);
    }),
  );
  return { ...hold, renews: true, over: () => over };
}

/**
 * Only the access token and its expiry are read, never the renewable part.
 * A file the engine is rewriting reads as unreadable for a moment, so it is
 * read again before it counts as unreadable; a missing or empty sign-in is
 * signed out.
 */
export async function readClaudeSignIn(
  file: string,
  wait?: (ms: number) => Promise<void>,
): Promise<ClaudeSignInRead> {
  const read = await readPrivateJsonFile(file, 64 * 1024, wait);
  if (read.state === "unreadable") return { state: "unreadable" };
  if (read.state === "missing") return { state: "signed-out" };
  const oauth = isRecord(read.value) ? read.value.claudeAiOauth : undefined;
  if (!isRecord(oauth) || typeof oauth.accessToken !== "string" || !oauth.accessToken)
    return { state: "signed-out" };
  if (Array.isArray(oauth.scopes) && !oauth.scopes.includes("user:inference"))
    return { state: "signed-out" };
  return {
    state: "signed-in",
    signIn: {
      accessToken: oauth.accessToken,
      expiresAt: typeof oauth.expiresAt === "number" ? oauth.expiresAt : undefined,
    },
  };
}
