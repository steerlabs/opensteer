/**
 * Coordinates the renewals of one sign-in on this computer, however many Runs
 * on workers ask for one.
 *
 * A renewal is the computer's own engine renewing its own sign-in. The
 * provider may already have issued a new renewing credential and retired the
 * old one before the engine has written it, so a renewal is not stopped: a
 * caller that has waited long enough stops waiting and the renewal finishes by
 * itself, and every later caller joins it instead of starting another. Only one
 * that has not ended after ten minutes is given up on, and its engine ended: it
 * would keep the computer awake. Only a renewal's effect counts, never how the
 * engine ended: the sign-in on disk lasts longer than before. One without that
 * effect is not tried again for a while, and for longer once several in a row
 * had none.
 */
export type SignInRenewalOutcome =
  /** The sign-in on disk now lasts longer, whoever renewed it. */
  | "renewed"
  /** A renewal finished without that effect. */
  | "unchanged"
  /** A renewal is still running; it was left to finish by itself. */
  | "pending"
  /** A renewal recently had no effect; none was started. */
  | "cooling";

/** A sign-in as it is on disk, held in memory only to compare it. */
export interface RenewableSignIn {
  readonly credential: string;
  /** Milliseconds since the epoch, when the sign-in says. */
  readonly expiresAt: number | undefined;
}

export interface SignInRenewalOptions {
  /**
   * Starts the computer's own engine renewing. Its promise settles when that
   * process has ended. Once `givenUp` aborts, it starts none and ends the one
   * it started, as soon as that cannot be saving a sign-in.
   */
  readonly start: (givenUp: AbortSignal) => Promise<void>;
  /** Reads the sign-in on disk; undefined while there is none or it cannot be read. */
  readonly read: () => Promise<RenewableSignIn | undefined>;
  /**
   * For an engine that only renews a sign-in that is due: whether one read just
   * now is. Without it, whatever is on disk is renewed.
   */
  readonly due?: (signIn: RenewableSignIn) => boolean;
  /** How long this caller waits before leaving the renewal to finish by itself. */
  readonly waitMs: number;
  /** Told once for each renewal started, when it has ended and the sign-in was read again. */
  readonly finished?: (result: SignInRenewalResult) => void;
  readonly now?: () => number;
}

export interface SignInRenewalResult {
  readonly renewed: boolean;
  readonly elapsedMs: number;
  /** It had not ended after ten minutes, and was given up on. */
  readonly abandoned?: true;
  /** What kept the renewal from running at all. */
  readonly error?: unknown;
}

/** After a renewal that changed nothing, the next waits about a minute. */
export const signInRenewalCooldownMs = 60_000;
/**
 * The first few are a minute apart, as a sign-in may have only minutes left.
 * After that a Run that stays open would have an engine started for nothing
 * over and over.
 */
const renewalsBeforeBackoff = 3;
const longestCooldownMs = 8 * signInRenewalCooldownMs;
/**
 * Far past any limit of the engines themselves: one still running has nothing
 * in flight that another could cut short, and would keep every later renewal
 * from starting.
 */
export const signInRenewalAbandonMs = 10 * 60_000;
/**
 * How long the engine of one given up on is waited for. Claude's is ended a
 * minute after it last said that it is renewing, and may need forcing.
 */
export const signInRenewalEndingMs = 90_000;
/** One that does not end even so may be followed by another, and no more than that. */
const abandonedAtMost = 1;

interface SignInRenewalState {
  running: Promise<boolean> | undefined;
  coolingUntil: number;
  /** How many in a row changed nothing, and the sign-in they were to renew. */
  failed: { readonly times: number; readonly credential: string | undefined };
  /** Renewals given up on that have still not ended. */
  abandoned: number;
}

const underWay = new Set<Promise<void>>();

/** Counts something that may be renewing a sign-in among the renewals under way. */
export function trackSignInRenewal<T>(renewal: Promise<T>): Promise<T> {
  const settled = renewal.then(
    () => undefined,
    () => undefined,
  );
  underWay.add(settled);
  void settled.then(() => underWay.delete(settled));
  return renewal;
}

/** The renewals a Runner that is stopping would cut short. */
export function signInRenewalsUnderWay(): readonly Promise<void>[] {
  return [...underWay];
}

/** Keyed by the sign-in file, so every Run and mechanism using one file shares it. */
const signIns = new Map<string, SignInRenewalState>();

export async function renewSignIn(
  key: string,
  options: SignInRenewalOptions,
): Promise<SignInRenewalOutcome> {
  const now = options.now ?? Date.now;
  let state = signIns.get(key);
  if (!state) {
    state = {
      running: undefined,
      coolingUntil: 0,
      failed: { times: 0, credential: undefined },
      abandoned: 0,
    };
    signIns.set(key, state);
  }
  if (!state.running) {
    if (now() < state.coolingUntil || state.abandoned > abandonedAtMost) return "cooling";
    const before = await options.read().catch(() => undefined);
    // Another caller may have started, or finished, one while this one read.
    if (!state.running) {
      if (now() < state.coolingUntil) return "cooling";
      // Nothing to renew: it is unreadable just now, or something else renewed it.
      if (options.due && !before) return "unchanged";
      if (options.due && before && !options.due(before)) return "renewed";
      state.running = trackSignInRenewal(startRenewal(state, before, options, now));
    }
  }
  const running = state.running;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const waited = new Promise<"pending">((resolve) => {
    timer = setTimeout(() => resolve("pending"), options.waitMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([
      running.then((changed): SignInRenewalOutcome => (changed ? "renewed" : "unchanged")),
      waited,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function startRenewal(
  state: SignInRenewalState,
  before: RenewableSignIn | undefined,
  options: SignInRenewalOptions,
  now: () => number,
): Promise<boolean> {
  const running = (async () => {
    const began = performance.now();
    let error: unknown;
    // A renewal that could not run changes nothing; the sign-in is read below.
    const givenUp = new AbortController();
    const ended = options.start(givenUp.signal).catch((reason: unknown) => {
      // What ending it caused says nothing about why it hung.
      if (!givenUp.signal.aborted) error = reason;
    });
    const abandoned = !(await settlesWithin(ended, signInRenewalAbandonMs));
    if (abandoned) {
      givenUp.abort(new Error("The sign-in renewal was given up on"));
      if (!(await settlesWithin(ended, signInRenewalEndingMs))) {
        state.abandoned += 1;
        void ended.then(() => (state.abandoned -= 1));
      }
    }
    const after = await options.read().catch(() => undefined);
    const renewed = lastsLonger(after, before);
    const times =
      state.failed.credential === before?.credential || !before ? state.failed.times + 1 : 1;
    state.failed = renewed
      ? { times: 0, credential: undefined }
      : { times, credential: before?.credential };
    if (!renewed) state.coolingUntil = now() + cooldownAfter(times);
    const elapsedMs = Math.round(performance.now() - began);
    options.finished?.({
      renewed,
      elapsedMs,
      ...(abandoned ? { abandoned } : {}),
      ...(error === undefined ? {} : { error }),
    });
    return renewed;
  })();
  void running.finally(() => {
    if (state.running === running) state.running = undefined;
  });
  return running;
}

async function settlesWithin(promise: Promise<void>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
    timer.unref?.();
  });
  try {
    return await Promise.race([promise.then(() => true), late]);
  } finally {
    clearTimeout(timer);
  }
}

function cooldownAfter(times: number): number {
  const doublings = Math.max(0, times - renewalsBeforeBackoff);
  return Math.min(longestCooldownMs, signInRenewalCooldownMs * 2 ** doublings);
}

function lastsLonger(after: RenewableSignIn | undefined, before: RenewableSignIn | undefined) {
  if (!after) return false;
  if (!before) return true;
  // A sign-in that names no expiry can only be told by having been replaced.
  if (after.expiresAt === undefined || before.expiresAt === undefined)
    return after.credential !== before.credential;
  return after.expiresAt > before.expiresAt;
}

export interface SignInKeeperOptions {
  readonly read: () => Promise<RenewableSignIn | undefined>;
  /** Has the sign-in renewed through `renewSignIn`, which spaces the attempts. */
  readonly renew: () => Promise<unknown>;
  /** Whether a sign-in read just now is due. */
  readonly due: (signIn: RenewableSignIn) => boolean;
}

/** How often a sign-in in use on workers is looked at. Only its file is read. */
export const signInKeeperIntervalMs = 30_000;

interface SignInKeeper {
  /** In the order they began. The last one knows the engine installed most recently. */
  readonly users: Set<SignInKeeperOptions>;
  readonly timer: NodeJS.Timeout;
}

const keepers = new Map<string, SignInKeeper>();

/**
 * Keeps one sign-in from expiring while Runs on workers use it: those Runs
 * cannot renew it themselves, and one may go an hour without asking for
 * anything. However many Runs share the sign-in, one timer looks at it, at once
 * and then regularly, until the last of them has called what this returns.
 */
export function keepSignInFresh(key: string, options: SignInKeeperOptions): () => void {
  // Its own object, so that one caller's end is never taken for another's.
  const user = { ...options };
  const existing = keepers.get(key);
  if (existing) {
    existing.users.add(user);
    return () => releaseKeeper(key, existing, user);
  }
  const users = new Set([user]);
  let looking = false;
  const look = async () => {
    const latest = [...users].at(-1);
    if (looking || !latest) return;
    looking = true;
    try {
      const signIn = await latest.read();
      if (signIn && latest.due(signIn)) await latest.renew();
    } catch {
      // The next look tries again; a request that needs the sign-in says why it failed.
    } finally {
      looking = false;
    }
  };
  const keeper = { users, timer: setInterval(() => void look(), signInKeeperIntervalMs).unref() };
  keepers.set(key, keeper);
  void look();
  return () => releaseKeeper(key, keeper, user);
}

function releaseKeeper(key: string, keeper: SignInKeeper, user: SignInKeeperOptions): void {
  if (!keeper.users.delete(user) || keeper.users.size) return;
  clearInterval(keeper.timer);
  keepers.delete(key);
}

/** For tests: forgets every sign-in's renewal state. */
export function resetSignInRenewalsForTest(): void {
  signIns.clear();
  for (const { timer } of keepers.values()) clearInterval(timer);
  keepers.clear();
}
