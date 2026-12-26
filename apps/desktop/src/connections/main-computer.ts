import { z } from "zod";
import { companyGateReason } from "@opensteer/protocol";
import type {
  DesktopMainComputerStanding,
  DesktopPersonalAccountLinkStatus,
} from "@opensteer/protocol/desktop";
import type { AccountDestination, PrivateFilesystem } from "@opensteer/client/connections";

/**
 * One account has one Opensteer, and it runs on one main computer. This file holds the one
 * reconciler that keeps "this Mac hosts Opensteer and an account is signed in" converged on
 * "this Mac's Opensteer is the account's, reachable from the person's other devices", with no
 * step the person takes, and what this Mac remembers about its own Opensteer across launches.
 *
 * Its decisions are pure functions of facts (`mainComputerStanding`, `nextMainComputerStep`),
 * and `MainComputerReconciler` runs them: single-flight, re-run once if anything changed while
 * it ran, backing off quietly after a failure, and doing nothing once converged.
 */

const MarksSchema = z.strictObject({
  schemaVersion: z.literal(1),
  /** This Mac's own Opensteer the marks below describe; marks for another one are ignored. */
  deploymentId: z.string().min(1).max(200),
  /**
   * Stopped by an explicit Sign out on the main computer: who may start it again. `signingOut`
   * is set from before it stops until the account's sign-out has finished, so a launch after a
   * crash in between finishes the sign-out the person asked for instead of undoing it.
   */
  parked: z
    .strictObject({
      issuer: z.string().min(1),
      subject: z.string().min(1),
      signingOut: z.literal(true).optional(),
    })
    .nullable(),
  /** Replaced by the account's Opensteer on another computer: never started again. */
  retired: z.boolean(),
  /** The account this Mac's Opensteer belongs to, as last seen converged here. */
  owner: z
    .strictObject({
      email: z.string().max(320).nullable(),
      issuer: z.string().min(1),
      subject: z.string().min(1),
    })
    .nullable(),
});
export type MainComputerMarks = z.infer<typeof MarksSchema>;

/**
 * What the marks file says: the marks, `null` when there is no file (a Mac from before marks
 * existed, which starts as it always did), or `"unreadable"` when a file exists but can't be
 * read or parsed. Unreadable is not "no marks": it may have said parked or retired, so it stays
 * stopped until the signed-in account's own list says whose it is.
 */
export type StoredMainComputerMarks = MainComputerMarks | null | "unreadable";

export function emptyMarks(deploymentId: string): MainComputerMarks {
  return { deploymentId, owner: null, parked: null, retired: false, schemaVersion: 1 };
}

/**
 * Whether this Mac starts its own Opensteer at launch, as every launch did before: not one that
 * Sign out stopped (its account starts it again by signing in), never one replaced by the
 * account's Opensteer elsewhere, and not one whose marks can't be read (only an account whose
 * own list names it starts it).
 */
export function resumesAtLaunch(
  deploymentId: string | null,
  marks: StoredMainComputerMarks,
): boolean {
  if (deploymentId === null) return true;
  if (marks === "unreadable") return false;
  if (marks?.deploymentId !== deploymentId) return true;
  return marks.parked === null && !marks.retired;
}

export interface MainComputerMarksStore {
  read(): Promise<StoredMainComputerMarks>;
  write(marks: MainComputerMarks): Promise<void>;
}

/** The marks in one small private file beside this app's other records. */
export class FileMainComputerMarks implements MainComputerMarksStore {
  readonly #files: Pick<PrivateFilesystem, "readFile" | "writeFileAtomic">;
  readonly #path: string;

  constructor(options: {
    readonly files: Pick<PrivateFilesystem, "readFile" | "writeFileAtomic">;
    readonly path: string;
  }) {
    this.#files = options.files;
    this.#path = options.path;
  }

  /**
   * Only a missing file reads as no marks. A file that can't be read, isn't JSON, or doesn't
   * match the schema reads as unreadable, never as "no marks": it may say this Mac's Opensteer
   * was stopped by Sign out or replaced. Writes replace the file atomically (a fsynced temporary
   * file renamed over it), so a half-written file is never observed here.
   */
  async read(): Promise<StoredMainComputerMarks> {
    let bytes: Uint8Array | null;
    try {
      bytes = await this.#files.readFile(this.#path, 16_384);
    } catch {
      return "unreadable";
    }
    if (!bytes) return null;
    const parsed = MarksSchema.safeParse(
      (() => {
        try {
          return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
        } catch {
          return null;
        }
      })(),
    );
    return parsed.success ? parsed.data : "unreadable";
  }

  async write(marks: MainComputerMarks): Promise<void> {
    await this.#files.writeFileAtomic(this.#path, `${JSON.stringify(MarksSchema.parse(marks))}\n`);
  }
}

const SignOutIntentSchema = z.strictObject({
  schemaVersion: z.literal(1),
  issuer: z.string().min(1),
  subject: z.string().min(1),
});

/**
 * A Sign out on this computer that hasn't finished: who it is for, or `"unreadable"` when its
 * file is there but can't be read (which fails safe, as a sign-out for whoever is saved).
 */
export type PendingSignOut = { readonly issuer: string; readonly subject: string } | "unreadable";

/**
 * Who a Sign out on this computer is for, saved before anything is dropped and removed only once
 * it has finished, wherever the account's agents run. A launch that finds it finishes the sign-out
 * (leaving this computer's Opensteers too) before the saved sign-in is used again.
 */
export interface SignOutIntentStore {
  /** null only when there is none; a file that can't be read is `"unreadable"`, never none. */
  read(): Promise<PendingSignOut | null>;
  /**
   * Saves it, or with null removes it (the sign-out finished, or was undone with the account
   * still signed in). Rejects when the disk refused, so Sign out can stop before it starts.
   */
  write(who: { readonly issuer: string; readonly subject: string } | null): Promise<void>;
}

/** The sign-out intent in one small private file beside the marks. */
export class FileSignOutIntent implements SignOutIntentStore {
  readonly #files: Pick<PrivateFilesystem, "readFile" | "removeFile" | "writeFileAtomic">;
  readonly #path: string;

  constructor(options: {
    readonly files: Pick<PrivateFilesystem, "readFile" | "removeFile" | "writeFileAtomic">;
    readonly path: string;
  }) {
    this.#files = options.files;
    this.#path = options.path;
  }

  async read(): Promise<PendingSignOut | null> {
    let bytes: Uint8Array | null;
    try {
      bytes = await this.#files.readFile(this.#path, 4_096);
    } catch {
      return "unreadable";
    }
    if (!bytes) return null;
    let decoded: unknown = null;
    try {
      decoded = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      return "unreadable";
    }
    const parsed = SignOutIntentSchema.safeParse(decoded);
    return parsed.success
      ? { issuer: parsed.data.issuer, subject: parsed.data.subject }
      : "unreadable";
  }

  async write(who: { readonly issuer: string; readonly subject: string } | null): Promise<void> {
    if (!who) {
      await this.#files.removeFile(this.#path);
      return;
    }
    await this.#files.writeFileAtomic(
      this.#path,
      `${JSON.stringify(SignOutIntentSchema.parse({ schemaVersion: 1, issuer: who.issuer, subject: who.subject }))}\n`,
    );
  }
}

export interface AccountWho {
  readonly email: string | null;
  readonly issuer: string;
  readonly subject: string;
}

export interface MainComputerFacts {
  /** The account signed in now; null while none is. */
  readonly account: AccountWho | null;
  readonly online: boolean;
  /** This Mac's own Opensteer, whether or not it runs; null when it has none. */
  readonly local: { readonly deploymentId: string; readonly name: string | null } | null;
  /** Whether this Mac's own Opensteer is running and ready. */
  readonly localReady: boolean;
  /** Whether this computer's own Opensteer is running at all: starting, ready, or recovering. */
  readonly localRunning: boolean;
  /** Its account link as its Host reports it; `unavailable` while the Host doesn't answer. */
  readonly link: DesktopPersonalAccountLinkStatus;
  readonly marks: StoredMainComputerMarks;
  /** Whether the account's list was read, successfully, for the account signed in now. */
  readonly accountKnown: boolean;
  /**
   * The account's own Opensteers that do not run on this Mac, from that list: listed ones and
   * ones listed but unreachable. Empty when the account has none, or while it is unknown.
   */
  readonly ownedElsewhere: readonly {
    readonly deploymentId: string;
    readonly name: string;
  }[];
  /**
   * Where the account's Opensteer is, from that same list read by the rule every app shares
   * (`opensteerDestination`); null while it is unknown.
   */
  readonly destination: AccountDestination | null;
  /**
   * That same list names this Mac's own Opensteer as one the account owns. False while the list
   * is unknown: it is the evidence that starts one whose marks can't be read.
   */
  readonly ownedHere: boolean;
  /** Linking this Mac's Opensteer was refused because the account already has its one. */
  readonly refused: boolean;
}

function sameAccount(
  left: { readonly issuer: string; readonly subject: string } | null | undefined,
  right: { readonly issuer: string; readonly subject: string } | null | undefined,
): boolean {
  return Boolean(
    left &&
    right &&
    originOf(left.issuer) === originOf(right.issuer) &&
    left.subject === right.subject,
  );
}

function originOf(value: string): string {
  try {
    return new URL(value).origin;
  } catch {
    return value;
  }
}

/** The marks that describe this Mac's own Opensteer now; marks for an erased one are not. */
function currentMarks(facts: MainComputerFacts): MainComputerMarks | null {
  const marks = facts.marks;
  return facts.local && marks !== "unreadable" && marks?.deploymentId === facts.local.deploymentId
    ? marks
    : null;
}

/** This Mac has its own Opensteer and a marks file that can't be read. */
function marksUnreadable(facts: MainComputerFacts): boolean {
  return facts.local !== null && facts.marks === "unreadable";
}

type Here = DesktopMainComputerStanding["here"];

/**
 * Where this Mac stands. Unreadable marks may have said parked, retired, or another account's,
 * so only the signed-in account's own known list decides: it stays stopped ("parked") signed
 * out or while that list is unknown; it is the account's ("main") when the list names it; it is
 * as if retired ("none") when the list names the account's Opensteer elsewhere instead; and it
 * is another account's, whose unknown, otherwise. Its Host's link never decides it: the Host
 * isn't started to ask, and it isn't the account's list.
 */
function hereOf(facts: MainComputerFacts): Here {
  const local = facts.local;
  const marks = currentMarks(facts);
  if (!local || marks?.retired) return "none";
  if (marksUnreadable(facts)) {
    if (!facts.account || !facts.accountKnown) return "parked";
    if (facts.ownedHere) return "main";
    return facts.ownedElsewhere.length > 0 ? "none" : "other-account";
  }
  if (marks?.parked) {
    if (!facts.account) return "parked";
    return sameAccount(marks.parked, facts.account) ? "main" : "other-account";
  }
  const link = facts.link.deploymentId === local.deploymentId ? facts.link : null;
  switch (link?.status) {
    case "linked":
      // Signed out, or signed in as the account it belongs to.
      return facts.account && link.account && !sameAccount(link.account, facts.account)
        ? "other-account"
        : "main";
    case "linked-elsewhere":
      return "other-account";
    case "activating":
      return facts.account && link.account && !sameAccount(link.account, facts.account)
        ? "other-account"
        : "main";
    case "unlinked":
      return "unlinked";
    case "needs-repair":
    case "unlinking":
      return "unknown";
    default: {
      // The Host isn't answering yet: what this app last saw converged here stands in.
      const owner = marks?.owner ?? null;
      if (!owner) return "unknown";
      if (!facts.account) return "main";
      return sameAccount(owner, facts.account) ? "main" : "other-account";
    }
  }
}

type Elsewhere = Omit<NonNullable<DesktopMainComputerStanding["elsewhere"]>, "deploymentId"> & {
  readonly deploymentId: string | null;
};

/**
 * The account's Opensteer on another computer, from the list's destination: the one it opens, or
 * the one that can't open now and why, with what it runs on either way. Several to choose from
 * name none here: the person chooses first, before this computer joins any of them. Only what is
 * still listed elsewhere counts, so one forgotten since the list was read is never named.
 */
function destinationElsewhere(facts: MainComputerFacts): {
  readonly elsewhere: Elsewhere | null;
  readonly choose: boolean;
} {
  const destination = facts.destination;
  const opensteers =
    destination?.kind === "choose"
      ? destination.opensteers
      : destination?.kind === "open" || destination?.kind === "cant-open"
        ? [destination.opensteer]
        : [];
  const listed = opensteers.filter(({ deploymentId }) =>
    facts.ownedElsewhere.some((owned) => owned.deploymentId === deploymentId),
  );
  const [only] = listed;
  if (listed.length > 1) return { elsewhere: null, choose: true };
  if (!only) return { elsewhere: null, choose: false };
  const { cantOpen, cloudReason, computer, deploymentId, kind } = only;
  return {
    elsewhere: {
      deploymentId,
      name: computer,
      kind,
      ...(cantOpen ? { cantOpen } : {}),
      ...(cloudReason ? { cloudReason } : {}),
    },
    choose: false,
  };
}

/** The standing before the snapshot's schema brands its ids. */
export type MainComputerStanding = Omit<DesktopMainComputerStanding, "elsewhere"> & {
  readonly elsewhere: Elsewhere | null;
};

/** What the entry screens read: everything they decide from, derived once, here. */
export function mainComputerStanding(facts: MainComputerFacts): MainComputerStanding {
  const here = hereOf(facts);
  const known = facts.account !== null && facts.accountKnown;
  const found = known ? destinationElsewhere(facts) : { elsewhere: null, choose: false };
  // A refusal says the account has its Opensteer even when its list couldn't name it.
  const elsewhere =
    found.elsewhere ??
    (facts.account && facts.refused && here === "unlinked" && !found.choose
      ? { deploymentId: null, name: "another computer" }
      : null);
  return {
    accountKnown: known,
    elsewhere: here === "main" ? null : elsewhere,
    ...(found.choose && here !== "main" ? { choose: true } : {}),
    here,
    // Another account's Opensteer is kept out of sight, its name too.
    hereName: here === "none" || here === "other-account" ? null : (facts.local?.name ?? null),
    online: facts.online,
  };
}

export type MainComputerStep =
  | { readonly kind: "idle"; readonly why: string }
  | { readonly kind: "converged" }
  /**
   * Start the Opensteer Sign out stopped, for the account that stopped it; or, when its marks
   * can't be read and the signed-in account's known list names it as the account's, write fresh
   * marks recording that account as its owner and start it. Nothing else replaces unreadable
   * marks: without that evidence it stays stopped and the file is left as it is.
   */
  | { readonly kind: "resume" }
  /** Make this Mac's Opensteer the account's: the account has none yet. */
  | { readonly kind: "link" }
  /** Its link is on its way: finish it. */
  | { readonly kind: "finish-link" }
  /** Let the person's other devices reach it. */
  | { readonly kind: "reach" }
  /** Remember who it belongs to, so a later launch knows before its Host answers. */
  | { readonly kind: "record-owner" }
  /**
   * It belongs to an account other than the one signed in, and it is running: stop it, kept for
   * its owner as a Sign out keeps it. Only the account signed in is ever active on this computer,
   * so another account's agents never use it while someone else is signed in here.
   */
  | { readonly kind: "park-other" };

/**
 * The one decision: what, if anything, this Mac needs next for "signed in on the computer that
 * hosts Opensteer" to mean "it is the account's Opensteer and reachable". It never starts an
 * Opensteer that doesn't exist, never links one while the account's list is unknown or names
 * the account's Opensteer elsewhere, never links again after the account refused, and does
 * nothing at all while a Sign out is still being finished (`parked.signingOut`).
 */
export function nextMainComputerStep(
  facts: MainComputerFacts,
  reach: "off" | "connect" | "private" | null,
): MainComputerStep {
  const account = facts.account;
  if (!account) return { kind: "idle", why: "signed-out" };
  const marks = currentMarks(facts);
  // A Sign out the person asked for is not over yet: starting anything would undo it.
  if (marks?.parked?.signingOut) return { kind: "idle", why: "signing-out" };
  const here = hereOf(facts);
  if (here === "none") return { kind: "idle", why: "nothing-here" };
  if (here === "other-account")
    return facts.localRunning ? { kind: "park-other" } : { kind: "idle", why: "other-account" };
  if (marksUnreadable(facts)) {
    return here === "main" ? { kind: "resume" } : { kind: "idle", why: "account-unknown" };
  }
  if (marks?.parked) return { kind: "resume" };
  if (!facts.localReady) return { kind: "idle", why: "starting" };
  if (here === "unknown") return { kind: "idle", why: "link-unknown" };
  if (here === "unlinked") {
    if (facts.refused) return { kind: "idle", why: "refused" };
    if (!facts.accountKnown) return { kind: "idle", why: "account-unknown" };
    if (facts.ownedElsewhere.length > 0) return { kind: "idle", why: "elsewhere" };
    if (!facts.online) return { kind: "idle", why: "offline" };
    return { kind: "link" };
  }
  // here === "main"
  if (facts.link.status === "activating") {
    return facts.online ? { kind: "finish-link" } : { kind: "idle", why: "offline" };
  }
  if (facts.link.status !== "linked") return { kind: "idle", why: "link-unknown" };
  if (reach === null) return { kind: "idle", why: "reach-unknown" };
  // Reachable through the account is the one way in: a stored "off", or a private network an
  // earlier app set up, is moved to it, since a new device can only sign in.
  if (reach !== "connect")
    return facts.online ? { kind: "reach" } : { kind: "idle", why: "offline" };
  const owner = marks?.owner;
  if (!owner || !sameAccount(owner, account) || owner.email !== account.email)
    return { kind: "record-owner" };
  return { kind: "converged" };
}

/** Whether a failure, or what caused it, was refused for this reason. */
function refusedBecause(error: unknown, reason: string): boolean {
  for (let cause: unknown = error, depth = 0; cause && depth < 6; depth += 1) {
    if (
      typeof cause === "object" &&
      cause !== null &&
      "reason" in cause &&
      (cause as { reason: unknown }).reason === reason
    )
      return true;
    cause = cause instanceof Error ? cause.cause : undefined;
  }
  return false;
}

/** Whether a failure is the account refusing a second Opensteer. */
export const isSecondOpensteerRefusal = (error: unknown): boolean =>
  refusedBecause(error, "account-deployment-quota-exceeded");

/**
 * Who a pass works for: the account signed in and this Mac's own Opensteer when it began. A
 * pass's result describes that pair only; once either changes, it is discarded.
 */
export interface MainComputerScope {
  readonly account: AccountWho | null;
  readonly deploymentId: string | null;
}

function scopeOf(facts: MainComputerFacts | null): MainComputerScope {
  return { account: facts?.account ?? null, deploymentId: facts?.local?.deploymentId ?? null };
}

function sameScope(left: MainComputerScope, right: MainComputerScope): boolean {
  return (
    left.deploymentId === right.deploymentId &&
    (left.account === null
      ? right.account === null
      : right.account !== null && sameAccount(left.account, right.account))
  );
}

export interface MainComputerReconcilerPorts {
  /** The facts now; null until the app knows enough to decide anything. */
  facts(): MainComputerFacts | null;
  /** Whether other devices can reach this Mac's Opensteer: its Host's remote mode. */
  reach(): Promise<"off" | "connect" | "private">;
  link(): Promise<void>;
  /**
   * Reads the account's list again; resolves only once it is known for the account signed in,
   * and rejects otherwise, so an unknown list is asked for again with backoff.
   */
  readAccountList(): Promise<void>;
  turnOnReach(): Promise<void>;
  resume(): Promise<void>;
  /** Stop this computer's Opensteer, which belongs to another account, kept for that account. */
  parkOther(): Promise<void>;
  /** Remember `owner`; writes nothing once `current()` says the pass is stale. */
  recordOwner(owner: AccountWho, current: () => boolean): Promise<void>;
  /**
   * The account refused a second Opensteer for this account and this Mac's Opensteer: remember
   * it for exactly that pair and read the account's list again. A list that then names none of
   * the account's Opensteers elsewhere drops it again (`facts().refused` reads false).
   */
  refused(scope: { readonly account: AccountWho; readonly deploymentId: string }): Promise<void>;
  log?(event: string, error: unknown): void;
}

const firstBackoffMilliseconds = 5_000;
const maxBackoffMilliseconds = 5 * 60_000;
/** How often a Home that waits for its company is asked again: the person joins at any moment. */
const companyGateMilliseconds = 15_000;

/**
 * Runs `nextMainComputerStep` until it says converged or idle. One run at a time: a nudge while
 * a run is going asks for one more pass after it, never a second concurrent one. A failure is
 * retried quietly with backoff; a refusal for a second Opensteer is never retried while the
 * account's list names its Opensteer elsewhere, and is retried with backoff while it names none
 * (a reservation held the slot).
 *
 * Every pass is fenced twice. A generation, bumped by `suspend`, ends a pass for good: Sign out
 * suspends reconciling for its whole length, and nothing a pass started before that is acted on
 * afterwards. A scope (account and this Mac's Opensteer, captured when the pass reads its
 * facts) discards a step's result when either changed while it ran, and the loop goes on with
 * a fresh look at the new facts.
 */
export class MainComputerReconciler {
  readonly #ports: MainComputerReconcilerPorts;
  readonly #setTimer: (run: () => void, ms: number) => () => void;
  #running: Promise<void> | null = null;
  #again = false;
  /** The facts a pass last settled on: the same facts again need no second look. */
  #settledKey: string | null = null;
  #backoff = 0;
  #cancelTimer: (() => void) | null = null;
  #disposed = false;
  /** Bumped by every suspension: a pass from an older generation acts on nothing. */
  #generation = 0;
  /** How many suspensions are held; no pass starts while any is. */
  #holds = 0;
  /** The step a pass is carrying out on this Mac or its Host now, if any. */
  #effect: Promise<unknown> | null = null;

  constructor(
    ports: MainComputerReconcilerPorts,
    options: { readonly setTimer?: (run: () => void, ms: number) => () => void } = {},
  ) {
    this.#ports = ports;
    this.#setTimer =
      options.setTimer ??
      ((run, ms) => {
        const timer = setTimeout(run, ms);
        timer.unref?.();
        return () => clearTimeout(timer);
      });
  }

  /** Whether reconciling is suspended now. */
  get suspended(): boolean {
    return this.#holds > 0;
  }

  /** Asks for a pass; resolves when the pass that covers this ask has finished. */
  nudge(): Promise<void> {
    // A failure waits out its backoff: nudges meanwhile are not retries.
    if (this.#disposed || this.#holds > 0 || this.#cancelTimer) return Promise.resolve();
    if (this.#running) {
      this.#again = true;
      return this.#running;
    }
    const run = this.#loop().finally(() => {
      if (this.#running === run) this.#running = null;
    });
    this.#running = run;
    return run;
  }

  /** A network came back, or the account changed: any waiting backoff starts over now. */
  reset(): Promise<void> {
    this.#backoff = 0;
    this.#settledKey = null;
    this.#cancelTimer?.();
    this.#cancelTimer = null;
    return this.nudge();
  }

  /**
   * Stops reconciling until the returned release is called: no new pass starts, the running one
   * acts on nothing more, and this resolves once any step it had already begun on this Mac or
   * its Host (a start, a link, turning reach on, a marks write) has returned, so none is still
   * in flight. Reads it was waiting on are not waited for: their answers are discarded. Release
   * starts a fresh pass on the facts then.
   */
  async suspend(): Promise<() => void> {
    this.#holds += 1;
    this.#generation += 1;
    this.#settledKey = null;
    this.#cancelTimer?.();
    this.#cancelTimer = null;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.#holds -= 1;
      if (this.#holds === 0) void this.reset();
    };
    try {
      await this.#effect;
    } catch {
      // Its pass sees the failure, and discards it: suspended, it is no longer current.
    }
    return release;
  }

  dispose(): void {
    this.#disposed = true;
    this.#cancelTimer?.();
    this.#cancelTimer = null;
  }

  async #loop(): Promise<void> {
    const generation = this.#generation;
    try {
      // Each step changes a fact the next decision reads, so a pass is bounded: it ends on
      // converged or idle, or on a failure that waits for backoff.
      for (let steps = 0; steps < 8 && this.#live(generation); steps += 1) {
        this.#again = false;
        const outcome = await this.#once(generation);
        if (outcome === "settled" && !this.#again) return;
        if (outcome === "failed") return;
      }
    } finally {
      // Done deciding, in the same turn as the last look: a nudge from here on starts a new
      // pass instead of joining this one, so no change of facts is ever left unseen.
      this.#running = null;
    }
  }

  #live(generation: number): boolean {
    return !this.#disposed && this.#holds === 0 && generation === this.#generation;
  }

  async #once(generation: number): Promise<"progressed" | "settled" | "failed"> {
    const facts = this.#ports.facts();
    if (!facts) return "settled";
    const key = JSON.stringify(facts);
    if (key === this.#settledKey) return "settled";
    const scope = scopeOf(facts);
    // Still this pass's to act on: not suspended, and the same account and Opensteer.
    const current = () => this.#live(generation) && sameScope(scope, scopeOf(this.#ports.facts()));
    let step: MainComputerStep;
    try {
      const reach =
        facts.account && facts.localReady && facts.link.status === "linked"
          ? await this.#ports.reach()
          : null;
      if (!current()) return "progressed";
      step = nextMainComputerStep(facts, reach);
    } catch (error) {
      if (!current()) return "progressed";
      this.#fail(error);
      return "failed";
    }
    if (step.kind === "idle" && step.why === "account-unknown" && facts.online) {
      // Never linked blind: the list is read again, and a read that fails backs off.
      try {
        await this.#ports.readAccountList();
      } catch (error) {
        if (!current()) return "progressed";
        this.#fail(error);
        return "failed";
      }
      return "progressed";
    }
    if (step.kind === "idle" || step.kind === "converged") {
      if (step.kind === "converged") this.#backoff = 0;
      this.#settledKey = key;
      return "settled";
    }
    this.#settledKey = null;
    const begin = (): Promise<void> => {
      switch (step.kind) {
        case "resume":
          return this.#ports.resume();
        case "link":
        case "finish-link":
          return this.#ports.link();
        case "reach":
          return this.#ports.turnOnReach();
        case "record-owner":
          return this.#ports.recordOwner(facts.account!, current);
        case "park-other":
          return this.#ports.parkOther();
      }
    };
    let effect: Promise<void>;
    try {
      effect = begin();
    } catch (error) {
      effect = Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
    this.#effect = effect;
    try {
      await effect;
    } catch (error) {
      // An answer for an account, or an Opensteer, that is no longer the one here describes
      // nothing here: not a refusal for this account, not a failure to back off from.
      if (!current()) return "progressed";
      if (isSecondOpensteerRefusal(error) && scope.account && scope.deploymentId) {
        // The account already has its one Opensteer: the same as its list naming it. Never
        // tried again for this account; the screens offer adding this Mac to it instead.
        await this.#ports
          .refused({ account: scope.account, deploymentId: scope.deploymentId })
          .catch((cause: unknown) =>
            this.#ports.log?.("desktop.main-computer.refused-refresh-failed", cause),
          );
        if (!current()) return "progressed";
        // Unless the list read after it names nothing of the account's elsewhere: then what
        // held the slot was a reservation (a checkout, another Mac's link on its way) that
        // expires, and linking is tried again with backoff.
        if (this.#ports.facts()?.refused === false) {
          this.#fail(error);
          return "failed";
        }
        return "progressed";
      }
      this.#fail(error);
      return "failed";
    } finally {
      if (this.#effect === effect) this.#effect = null;
    }
    return "progressed";
  }

  #fail(error: unknown): void {
    this.#settledKey = null;
    // Waiting for its company is a state of this Mac's Opensteer and no failure of it.
    const waits = refusedBecause(error, companyGateReason);
    if (!waits) this.#ports.log?.("desktop.main-computer.reconcile-failed", error);
    if (this.#disposed || this.#holds > 0) return;
    this.#backoff = waits
      ? 0
      : this.#backoff === 0
        ? firstBackoffMilliseconds
        : Math.min(this.#backoff * 2, maxBackoffMilliseconds);
    this.#cancelTimer?.();
    this.#cancelTimer = this.#setTimer(
      () => {
        this.#cancelTimer = null;
        void this.nudge();
      },
      waits ? companyGateMilliseconds : this.#backoff,
    );
  }
}
