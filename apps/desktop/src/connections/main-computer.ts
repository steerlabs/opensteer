import { z } from "zod";
import type {
  DesktopMainComputerStanding,
  DesktopPersonalAccountLinkStatus,
} from "@opensteer/protocol/desktop";
import type { PrivateFilesystem } from "@opensteer/client/connections";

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
  /** Stopped by an explicit Sign out on the main computer: who may start it again. */
  parked: z.strictObject({ issuer: z.string().min(1), subject: z.string().min(1) }).nullable(),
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

export function emptyMarks(deploymentId: string): MainComputerMarks {
  return { deploymentId, owner: null, parked: null, retired: false, schemaVersion: 1 };
}

/**
 * Whether this Mac starts its own Opensteer at launch, as every launch did before: not one that
 * Sign out stopped (its account starts it again by signing in), and never one replaced by the
 * account's Opensteer elsewhere.
 */
export function resumesAtLaunch(
  deploymentId: string | null,
  marks: MainComputerMarks | null,
): boolean {
  if (deploymentId === null || marks?.deploymentId !== deploymentId) return true;
  return marks.parked === null && !marks.retired;
}

export interface MainComputerMarksStore {
  read(): Promise<MainComputerMarks | null>;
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

  async read(): Promise<MainComputerMarks | null> {
    const bytes = await this.#files.readFile(this.#path, 16_384);
    if (!bytes) return null;
    // A damaged file says nothing: no mark is the state every older app ran in.
    const parsed = MarksSchema.safeParse(
      (() => {
        try {
          return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
        } catch {
          return null;
        }
      })(),
    );
    return parsed.success ? parsed.data : null;
  }

  async write(marks: MainComputerMarks): Promise<void> {
    await this.#files.writeFileAtomic(this.#path, `${JSON.stringify(MarksSchema.parse(marks))}\n`);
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
  /** Its account link as its Host reports it; `unavailable` while the Host doesn't answer. */
  readonly link: DesktopPersonalAccountLinkStatus;
  readonly marks: MainComputerMarks | null;
  /** Whether the account's list was read, successfully, for the account signed in now. */
  readonly accountKnown: boolean;
  /**
   * The account's own Opensteers that do not run on this Mac, from that list: listed ones and
   * ones listed but unreachable. Empty when the account has none, or while it is unknown.
   */
  readonly ownedElsewhere: readonly {
    readonly deploymentId: string;
    readonly name: string;
    readonly lastUsedAt?: string | null | undefined;
  }[];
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
  return facts.local && facts.marks?.deploymentId === facts.local.deploymentId ? facts.marks : null;
}

type Here = DesktopMainComputerStanding["here"];

function hereOf(facts: MainComputerFacts): Here {
  const local = facts.local;
  const marks = currentMarks(facts);
  if (!local || marks?.retired) return "none";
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

/**
 * Which of the account's Opensteers elsewhere is its main computer: the one used most recently
 * from this Mac, then the first the account lists. A legacy account may still have several;
 * every one stays listed and openable, and this only names one.
 */
function mainElsewhere(
  facts: MainComputerFacts,
): { readonly deploymentId: string; readonly name: string } | null {
  const owned = [...facts.ownedElsewhere];
  owned.sort((left, right) => (right.lastUsedAt ?? "").localeCompare(left.lastUsedAt ?? ""));
  const first = owned[0];
  return first ? { deploymentId: first.deploymentId, name: first.name } : null;
}

/** The standing before the snapshot's schema brands its ids. */
export type MainComputerStanding = Omit<DesktopMainComputerStanding, "elsewhere"> & {
  readonly elsewhere: { readonly deploymentId: string | null; readonly name: string } | null;
};

/** What the entry screens read: everything they decide from, derived once, here. */
export function mainComputerStanding(facts: MainComputerFacts): MainComputerStanding {
  const here = hereOf(facts);
  const marks = currentMarks(facts);
  const known = facts.account !== null && facts.accountKnown;
  const named = known ? mainElsewhere(facts) : null;
  // A refusal says the account has its Opensteer even when its list couldn't name it.
  const elsewhere =
    named ??
    (facts.account && facts.refused && here === "unlinked"
      ? { deploymentId: null, name: "another computer" }
      : null);
  return {
    accountKnown: known,
    elsewhere: here === "main" ? null : elsewhere,
    here,
    hereName: here === "none" ? null : (facts.local?.name ?? null),
    online: facts.online,
    ownerEmail: marks?.owner?.email ?? null,
  };
}

export type MainComputerStep =
  | { readonly kind: "idle"; readonly why: string }
  | { readonly kind: "converged" }
  /** Start the Opensteer Sign out stopped, for the account that stopped it. */
  | { readonly kind: "resume" }
  /** Make this Mac's Opensteer the account's: the account has none yet. */
  | { readonly kind: "link" }
  /** Its link is on its way: finish it. */
  | { readonly kind: "finish-link" }
  /** Let the person's other devices reach it. */
  | { readonly kind: "reach" }
  /** Remember who it belongs to, so a later launch knows before its Host answers. */
  | { readonly kind: "record-owner" };

/**
 * The one decision: what, if anything, this Mac needs next for "signed in on the computer that
 * hosts Opensteer" to mean "it is the account's Opensteer and reachable". It never starts an
 * Opensteer that doesn't exist, never links one while the account's list is unknown or names
 * the account's Opensteer elsewhere, and never links again after the account refused.
 */
export function nextMainComputerStep(
  facts: MainComputerFacts,
  reach: "off" | "connect" | "private" | null,
): MainComputerStep {
  const account = facts.account;
  if (!account) return { kind: "idle", why: "signed-out" };
  const here = hereOf(facts);
  const marks = currentMarks(facts);
  if (here === "none") return { kind: "idle", why: "nothing-here" };
  if (here === "other-account") return { kind: "idle", why: "other-account" };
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
  if (reach === "off") return facts.online ? { kind: "reach" } : { kind: "idle", why: "offline" };
  const owner = marks?.owner;
  if (!owner || !sameAccount(owner, account) || owner.email !== account.email)
    return { kind: "record-owner" };
  return { kind: "converged" };
}

/** Whether a failure is the account refusing a second Opensteer. */
export function isSecondOpensteerRefusal(error: unknown): boolean {
  for (let cause: unknown = error, depth = 0; cause && depth < 6; depth += 1) {
    if (
      typeof cause === "object" &&
      cause !== null &&
      "reason" in cause &&
      (cause as { reason: unknown }).reason === "account-deployment-quota-exceeded"
    )
      return true;
    cause = cause instanceof Error ? cause.cause : undefined;
  }
  return false;
}

export interface MainComputerReconcilerPorts {
  /** The facts now; null until the app knows enough to decide anything. */
  facts(): MainComputerFacts | null;
  /** Whether other devices can reach this Mac's Opensteer: its Host's remote mode. */
  reach(): Promise<"off" | "connect" | "private">;
  link(): Promise<void>;
  turnOnReach(): Promise<void>;
  resume(): Promise<void>;
  recordOwner(owner: AccountWho): Promise<void>;
  /** The account refused a second Opensteer: remember it and read the account's list again. */
  refused(): Promise<void>;
  log?(event: string, error: unknown): void;
}

const firstBackoffMilliseconds = 5_000;
const maxBackoffMilliseconds = 5 * 60_000;

/**
 * Runs `nextMainComputerStep` until it says converged or idle. One run at a time: a nudge while
 * a run is going asks for one more pass after it, never a second concurrent one. A failure is
 * retried quietly with backoff; a refusal for a second Opensteer is never retried.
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

  /** Asks for a pass; resolves when the pass that covers this ask has finished. */
  nudge(): Promise<void> {
    // A failure waits out its backoff: nudges meanwhile are not retries.
    if (this.#disposed || this.#cancelTimer) return Promise.resolve();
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

  dispose(): void {
    this.#disposed = true;
    this.#cancelTimer?.();
    this.#cancelTimer = null;
  }

  async #loop(): Promise<void> {
    // Each step changes a fact the next decision reads, so a pass is bounded: it ends on
    // converged or idle, or on a failure that waits for backoff.
    for (let steps = 0; steps < 8 && !this.#disposed; steps += 1) {
      this.#again = false;
      const outcome = await this.#once();
      if (outcome === "settled" && !this.#again) return;
      if (outcome === "failed") return;
    }
  }

  async #once(): Promise<"progressed" | "settled" | "failed"> {
    const facts = this.#ports.facts();
    if (!facts) return "settled";
    const key = JSON.stringify(facts);
    if (key === this.#settledKey) return "settled";
    let step: MainComputerStep;
    try {
      const reach =
        facts.account && facts.localReady && facts.link.status === "linked"
          ? await this.#ports.reach()
          : null;
      step = nextMainComputerStep(facts, reach);
    } catch (error) {
      this.#fail(error);
      return "failed";
    }
    if (step.kind === "idle" || step.kind === "converged") {
      if (step.kind === "converged") this.#backoff = 0;
      this.#settledKey = key;
      return "settled";
    }
    this.#settledKey = null;
    try {
      switch (step.kind) {
        case "resume":
          await this.#ports.resume();
          break;
        case "link":
        case "finish-link":
          await this.#ports.link();
          break;
        case "reach":
          await this.#ports.turnOnReach();
          break;
        case "record-owner":
          await this.#ports.recordOwner(facts.account!);
          break;
      }
    } catch (error) {
      if (isSecondOpensteerRefusal(error)) {
        // The account already has its one Opensteer: the same as its list naming it. Never
        // tried again for this account; the screens offer adding this Mac to it instead.
        await this.#ports
          .refused()
          .catch((cause: unknown) =>
            this.#ports.log?.("desktop.main-computer.refused-refresh-failed", cause),
          );
        return "progressed";
      }
      this.#fail(error);
      return "failed";
    }
    return "progressed";
  }

  #fail(error: unknown): void {
    this.#settledKey = null;
    this.#ports.log?.("desktop.main-computer.reconcile-failed", error);
    if (this.#disposed) return;
    this.#backoff =
      this.#backoff === 0
        ? firstBackoffMilliseconds
        : Math.min(this.#backoff * 2, maxBackoffMilliseconds);
    this.#cancelTimer?.();
    this.#cancelTimer = this.#setTimer(() => {
      this.#cancelTimer = null;
      void this.nudge();
    }, this.#backoff);
  }
}
