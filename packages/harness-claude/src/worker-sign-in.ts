import {
  keepSignInFresh,
  renewSignIn,
  trackSignInRenewal,
  type HarnessWorkerRelay,
  type RenewableSignIn,
  type SignInRenewalOutcome,
  type SignInRenewalResult,
} from "@opensteer/harness";
import { readPrivateFileText } from "@opensteer/shared/atomicPrivateFile";
import { isRecord } from "@opensteer/shared/isRecord";
import { stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { claudeRenewalDue, startClaudeWorkerRelay, type ClaudeSignInRead } from "./worker-relay.js";

/** How long one request waits on a renewal before leaving it to finish by itself. */
const renewalWaitMs = 60_000;
/** A sign-in being rewritten is read again after these pauses. */
const readPausesMs = [50, 150, 400] as const;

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

/** A started Claude that was asked for nothing. */
export interface ClaudeRenewingStart {
  readonly exited: Promise<{
    readonly code: number | null;
    readonly signal: NodeJS.Signals | null;
  }>;
  /** Ends its input, which ends it. */
  end(): void;
  /** Ends its whole process tree, by force when it must. */
  stop(): Promise<void>;
}

/** One exact copy of the computer's own Claude, ready to renew one sign-in. */
export interface ClaudeRenewal {
  /** Absolute and free of links, so that it still names this copy after an update. */
  readonly executable: string;
  /** The version this copy had when it was chosen. Any other is never started. */
  readonly version: string | undefined;
  /** What the copy answers now; undefined when it cannot be asked. */
  readonly currentVersion: () => Promise<string | undefined>;
  /** Starts it as the account's own inspections do, with no prompt, so no model is used. */
  readonly start: () => Promise<ClaudeRenewingStart>;
  readonly finished?: ((result: ClaudeRenewalResult) => void) | undefined;
  /** The self-check has less time. */
  readonly holdMs?: number;
}

/** Why a renewal could not be made, in this Runner's own words. */
export class ClaudeRenewalError extends Error {}

export interface ClaudeRenewalResult extends SignInRenewalResult {
  /** False when there was nothing left for this Runner to renew. */
  readonly started: boolean;
  readonly exit: Awaited<ClaudeRenewingStart["exited"]> | undefined;
}

/**
 * Has the computer's own Claude renew its own sign-in. One renewal per sign-in
 * file runs at a time, however many Runs ask. Claude is held until the renewed
 * sign-in is on disk. `claude auth status`
 * would be no shorter way: it answers without renewing, always as `--json` in
 * a home already in use and some of the time as `--text` (2.1.347).
 */
export function renewClaudeSignIn(
  file: string,
  { currentVersion, finished, holdMs = startHoldMs, start, version }: ClaudeRenewal,
  waitMs = renewalWaitMs,
): Promise<SignInRenewalOutcome> {
  let exit: ClaudeRenewalResult["exit"];
  let started = false;
  return renewSignIn(file, {
    waitMs,
    due: claudeSignInDue,
    read: () => readRenewableClaudeSignIn(file),
    start: async (givenUp) => {
      if ((await currentVersion()) !== version)
        throw new ClaudeRenewalError(
          "The Claude Code chosen for this sign-in is no longer the one installed",
        );
      // Read last of all: with nothing to renew, Claude would be held for nothing.
      const before = await readRenewableClaudeSignIn(file);
      if (!before) throw new ClaudeRenewalError("The sign-in could not be read");
      if (!claudeSignInDue(before)) return;
      givenUp.throwIfAborted();
      started = true;
      const engine = await start();
      // Not while a Claude says that it is renewing, but it cannot say so for ever.
      const stop = () =>
        void trackSignInRenewal(
          untilRenewed(file, undefined, renewingQuietMs).then(() => engine.stop()),
        ).catch(() => undefined);
      if (givenUp.aborted) stop();
      else givenUp.addEventListener("abort", stop, { once: true });
      const ended = new AbortController();
      const exited = engine.exited.finally(() => ended.abort());
      exited.catch(() => undefined);
      await untilRenewed(file, before, holdMs, ended.signal);
      const early = ended.signal.aborted;
      engine.end();
      exit = await exited;
      if (early) throw new ClaudeRenewalError("Claude Code ended by itself before it was asked to");
    },
    finished: (result) => finished?.({ ...result, exit, started }),
  });
}

/**
 * Settles once another sign-in than `before` is on disk, or none, and otherwise
 * when no Claude is renewing any more. `holdMs` is for when none was ever seen
 * to. While one is, it settles only after `heldAtMostMs`.
 */
async function untilRenewed(
  file: string,
  before: RenewableSignIn | undefined,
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

async function replaced(file: string, before: RenewableSignIn): Promise<boolean> {
  const read = await readClaudeSignIn(file);
  if (read.state === "unreadable") return false;
  return (
    read.state === "signed-out" ||
    read.credential.accessToken !== before.credential ||
    read.credential.expiresAt !== before.expiresAt
  );
}

/** Whether any Claude on this computer is renewing the sign-in kept at `file`. */
async function claudeIsRenewing(file: string): Promise<boolean> {
  const lock = await stat(join(dirname(file), renewingLockName)).catch(() => undefined);
  return lock !== undefined && Date.now() - lock.mtimeMs < renewingLockStaleMs;
}

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Whether Claude would renew this sign-in and this Runner would have it do so. */
const claudeSignInDue = (signIn: RenewableSignIn) => claudeRenewalDue(signIn);

/**
 * A Run's relay, with the computer's sign-in kept from expiring for as long as
 * the relay is open: the engine on the worker cannot renew it.
 */
export async function openClaudeWorkerRelay(
  file: string,
  renewal: ClaudeRenewal,
): Promise<HarnessWorkerRelay> {
  const renew = () => renewClaudeSignIn(file, renewal);
  const relay = await startClaudeWorkerRelay({ read: () => readClaudeSignIn(file), renew });
  const release = keepSignInFresh(file, {
    read: () => readRenewableClaudeSignIn(file),
    due: claudeSignInDue,
    renew,
  });
  return {
    ...relay,
    close: () => {
      release();
      return relay.close();
    },
  };
}

async function readRenewableClaudeSignIn(file: string): Promise<RenewableSignIn | undefined> {
  const read = await readClaudeSignIn(file);
  if (read.state !== "signed-in") return undefined;
  const { accessToken, expiresAt } = read.credential;
  return { credential: accessToken, expiresAt };
}

/** Claude renews below five minutes; a start takes a moment to look. */
const startRenewsMarginMs = 5 * 60_000 + 30_000;
/** One that still has more than this left once Claude has looked is not renewed. */
const lookedRenewsMarginMs = 5 * 60_000 + 5_000;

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
  const before = await readRenewableClaudeSignIn(file);
  const ran = Promise.withResolvers<boolean>();
  const hold = { initialized: () => ran.resolve(true), failed: () => ran.resolve(false) };
  if (!before || !claudeRenewalDue(before, Date.now(), startRenewsMarginMs)) {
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
      return claudeRenewalDue(before, Date.now(), lookedRenewsMarginMs)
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
  wait: (ms: number) => Promise<void> = pause,
): Promise<ClaudeSignInRead> {
  for (let attempt = 0; ; attempt += 1) {
    const read = await readClaudeSignInOnce(file);
    const again = readPausesMs[attempt];
    if (read.state !== "unreadable" || again === undefined) return read;
    await wait(again);
  }
}

async function readClaudeSignInOnce(file: string): Promise<ClaudeSignInRead> {
  const invalid = () => new Error("Cannot read the Claude sign-in");
  let text: string | undefined;
  try {
    text = await readPrivateFileText(file, 64 * 1024, { exposed: invalid, invalid });
  } catch {
    return { state: "unreadable" };
  }
  if (text === undefined) return { state: "signed-out" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { state: "unreadable" };
  }
  const oauth = isRecord(parsed) ? parsed.claudeAiOauth : undefined;
  if (!isRecord(oauth) || typeof oauth.accessToken !== "string" || !oauth.accessToken)
    return { state: "signed-out" };
  if (Array.isArray(oauth.scopes) && !oauth.scopes.includes("user:inference"))
    return { state: "signed-out" };
  return {
    state: "signed-in",
    credential: {
      accessToken: oauth.accessToken,
      expiresAt: typeof oauth.expiresAt === "number" ? oauth.expiresAt : undefined,
    },
  };
}
