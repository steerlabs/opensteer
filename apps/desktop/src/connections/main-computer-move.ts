import { randomBytes } from "node:crypto";
import { createId } from "@opensteer/core";
import type {
  AccountDeploymentAbandonResponse,
  AccountDeploymentRestoreResponse,
  AccountTransferView,
  TransferClaim,
} from "@opensteer/control-plane-protocol/main-computer-completion";
import type { TransferView } from "@opensteer/control-plane-protocol/main-computer";
import { z } from "zod";

/**
 * Opensteer moving onto this Mac: a Change the main computer aimed at this Mac, or a Restore the
 * person asked for here once the old main computer's lease ran out. One mechanism for both:
 *
 *   claim → download → adopt → start → completed
 *
 * The Account is the authority at every step. Its claim hands over the sealed archive, its key and
 * a one-use completion token; the adopted Home's Host completes the transfer itself once started,
 * and the Account's list then names that Host as the active one. Nothing here decides that a step
 * failed when it may have happened: an answer that did not arrive is asked for again, and the move
 * stops only on the Account's or the Host's own word for this transfer (it was cancelled, it ran
 * out, another computer completed it, or the Host was told it moved on). A list that merely no
 * longer shows the transfer open is not that word: the transfer's own state is read first. Even
 * then, the Home this attempt made is set aside, never deleted.
 *
 * What survives the app quitting is one small private record (the account it is for, transfer,
 * claimant key, step, the Host instance the adopted Home is made with) and the attempt's own
 * folder (archive, key and token files, each readable only by this user). A launch reads the
 * record and carries on where it was, while that account is the one signed in; another account
 * leaves it exactly as it is. Two claims by the same claimant replace each other's token, so once
 * adoption has begun with one token this Mac never claims again.
 */

/** An account as the sign-in names it. */
export const MoveAccountSchema = z.strictObject({
  issuer: z.string().min(1).max(2_048),
  subject: z.string().min(1).max(255),
});
export type MoveAccount = z.infer<typeof MoveAccountSchema>;

export const MoveRecordSchema = z.strictObject({
  schemaVersion: z.literal(2),
  /** The account this move is for: nothing here acts on it while another one is signed in. */
  account: MoveAccountSchema,
  kind: z.enum(["change", "restore"]),
  deploymentId: z.string().min(1).max(200),
  transferId: z.string().min(1).max(128),
  /** 32 random bytes, base64url: how the Account recognises this Mac's claims across launches. */
  claimantKey: z.string().regex(/^[A-Za-z0-9_-]{43}$/u),
  /**
   * `fetching`: claiming and downloading, repeatable as a pair. `adopting`: the archive is whole
   * and the adopted Home is being made (never claimed again from here). `starting`: it is made;
   * its Host is started and completes the transfer.
   */
  step: z.enum(["fetching", "adopting", "starting"]),
  /** The Host instance the adopted Home is made with, chosen before anything is made. */
  hostInstanceId: z.string().min(1).max(200),
  /** This Mac as a device of that Opensteer: its Runner becomes the main one (change only). */
  promoteRunnerId: z.string().min(1).max(255).nullable(),
  /** The archive's size, once a claim said it: what this Mac needs free at the least. */
  archiveBytes: z.number().int().min(1).nullable(),
  /** Downloads in a row that arrived whole but didn't authenticate; at the limit it waits. */
  refusedDownloads: z.number().int().min(0).max(100),
  /** The epoch the claim moves from; the adopted Home takes the next one. Set once claimed. */
  fromEpoch: z.number().int().min(1).optional(),
});
export type MoveRecord = z.infer<typeof MoveRecordSchema>;

/** What the account's list says about its Opensteer, read for the account signed in now. */
export interface ListedOpensteer {
  readonly deploymentId: string;
  readonly name: string;
  readonly epoch: number;
  /** The Host instance the Account pins as the main computer's. */
  readonly activeHostInstanceId: string;
  readonly mainComputer: {
    readonly kind: "mac" | "cloud-computer";
    readonly name: string;
    readonly lastSeenAt: string;
  } | null;
  readonly leaseExpired: boolean;
  readonly lastBackupAt: string | null;
  readonly transfer: TransferView | null;
}

export interface MoveAccountPort {
  /** The account signed in on this Mac now; null when none is. */
  identity(): MoveAccount | null;
  /** The account's list read now; null when it lists no Opensteer. Throws when it can't be read. */
  read(): Promise<ListedOpensteer | null>;
  /** One transfer of the account's, final states too. Throws `not_found` for one it doesn't have. */
  transfer(transferId: string): Promise<AccountTransferView>;
  claim(
    transferId: string,
    body: { readonly claimantKey: string; readonly deviceId?: string },
  ): Promise<TransferClaim>;
  /** Cancels the transfer at the Account, as its owner. */
  cancel(transferId: string): Promise<void>;
  restore(deploymentId: string): Promise<AccountDeploymentRestoreResponse>;
  abandon(deploymentId: string): Promise<AccountDeploymentAbandonResponse>;
}

/** The record and the attempt's own folder, private to this user. */
export interface MoveFilesPort {
  /** The record; null when there is none. Throws when one exists but can't be read. */
  readRecord(): Promise<MoveRecord | null>;
  writeRecord(record: MoveRecord | null): Promise<void>;
  /** Where a file of this attempt lives; the folder is made private on first write. */
  path(transferId: string, name: "archive" | "data-key" | "completion-token"): string;
  /** Writes one small secret file readable only by its owner (mode 0600). */
  writeSecret(
    transferId: string,
    name: "data-key" | "completion-token",
    text: string,
  ): Promise<void>;
  /**
   * Streams `url` to the archive file, resuming a partial download when the store allows, and
   * resolves only once exactly `sizeBytes` are on disk.
   */
  download(transferId: string, url: string, sizeBytes: number, signal: AbortSignal): Promise<void>;
  /** Removes this attempt's folder and everything in it. */
  removeAttempt(transferId: string): Promise<void>;
}

export interface MoveAdoptInput {
  readonly kind: "change" | "restore";
  readonly deploymentId: string;
  readonly name: string;
  readonly hostInstanceId: string;
  readonly transferId: string;
  readonly archivePath: string;
  readonly dataKeyPath: string;
  readonly completionTokenPath: string;
  readonly promoteRunnerId: string | null;
  /** The epoch the claim moves from; a restore's backup may be older. */
  readonly fromEpoch: number;
}

/** The adopted Home on this Mac. */
export interface MoveHomePort {
  /**
   * Makes the Home this attempt adopts (made with `hostInstanceId`) and adopts the archive into
   * it, never starting its Host. Any other Home on this Mac is set aside first, never deleted.
   * Repeating it for the same attempt starts the adoption over.
   */
  adopt(input: MoveAdoptInput): Promise<void>;
  /** Starts that Home as this Mac's own Opensteer; repeating it is harmless. */
  start(hostInstanceId: string): Promise<void>;
  /** What its Host says: `superseded` once the Account told it the move is not its. */
  hostState(hostInstanceId: string): Promise<"running" | "superseded" | "down">;
  /**
   * Stops the Home made with `hostInstanceId` if it is still the one on this Mac and sets it
   * aside, never deleted, and puts back whatever adopting set aside. Never touches any other Home.
   */
  park(hostInstanceId: string): Promise<void>;
}

/** This Mac as a device of the Opensteer moving here. */
export interface MoveDevicePort {
  /** The Home's id for this Mac as a device of `deploymentId`, or null when it isn't one. */
  runnerFor(deploymentId: string): Promise<string | null>;
}

export type MoveProblem =
  /** The Account wants a recent sign-in before it hands the archive over. */
  | "sign-in"
  /** The archive needs a newer Opensteer than this app has. */
  | "update"
  /** Downloaded again and again, it never authenticated: the person tries again or cancels. */
  | "download"
  /** This Mac ran out of space; tried again by itself. */
  | "space"
  /** Opensteer couldn't be set up or started here; tried again by itself. */
  | "start"
  /** The Account or the download couldn't be reached; tried again by itself. */
  | "account";

/** What the screens show. */
export type MoveView =
  | {
      readonly kind: "change" | "restore";
      readonly step: "fetching" | "adopting" | "starting";
      readonly problem: MoveProblem | null;
      /** For `space`: the archive's size, the least this Mac needs free; null when unknown. */
      readonly neededBytes: number | null;
    }
  /** Restore asked for while the old main computer's lease still runs: it continues at `until`. */
  | {
      readonly kind: "restore";
      readonly step: "waiting";
      readonly until: string;
      readonly problem: null;
      readonly neededBytes: null;
    };

/** Said once, after the fact. */
export type MoveNotice =
  | { readonly kind: "moved-away"; readonly computerName: string | null }
  | { readonly kind: "move-stopped" }
  | { readonly kind: "restore-stopped" }
  | { readonly kind: "restore-failed" }
  | { readonly kind: "start-new-later"; readonly until: string }
  | { readonly kind: "start-new-failed" };

/** The person's two choices on the Restore screen, as one waiting for a sign-in keeps them. */
export type MoveChoice = "restore" | "start-new";

/** Why the Account turned a step down, read from its error. */
export function classifyAccountFailure(
  error: unknown,
): "refused" | "not-found" | "sign-in" | "unknown" {
  for (let cause: unknown = error, depth = 0; cause && depth < 6; depth += 1) {
    if (typeof cause === "object" && cause !== null) {
      const { code, reason, status } = cause as {
        code?: unknown;
        reason?: unknown;
        status?: unknown;
      };
      if (code === "recent_sign_in_required" || status === 401) return "sign-in";
      if (typeof reason === "string" && reason.startsWith("main-computer-")) return "refused";
      if (status === 404) return "not-found";
      if (status === 403 || status === 409 || status === 410) return "refused";
    }
    cause = cause instanceof Error ? cause.cause : undefined;
  }
  return "unknown";
}

/** The adopt step was refused because the archive needs a newer Opensteer. */
export class MoveUpdateRequiredError extends Error {
  constructor() {
    super("Update Opensteer on this Mac to finish moving Opensteer here.");
    this.name = "MoveUpdateRequiredError";
  }
}

/** The adopt step was refused because the archive didn't authenticate: download it again. */
export class MoveArchiveRefusedError extends Error {
  constructor() {
    super("The copy of Opensteer that arrived didn't authenticate.");
    this.name = "MoveArchiveRefusedError";
  }
}

/** How many downloads in a row may fail to authenticate before the person is asked. */
export const maxRefusedDownloads = 3;

/** A step of the Home on this Mac (adopt or start) failed, rather than a step at the Account. */
class HomeStepError extends Error {
  constructor(cause: unknown) {
    super("Opensteer couldn't be set up on this Mac.", { cause });
    this.name = "HomeStepError";
  }
}

/** This Mac ran out of disk space somewhere under `error`. */
export function isOutOfSpace(error: unknown): boolean {
  for (let cause: unknown = error, depth = 0; cause && depth < 6; depth += 1) {
    if (typeof cause === "object" && cause !== null) {
      if ((cause as { code?: unknown }).code === "ENOSPC") return true;
      const message = (cause as { message?: unknown }).message;
      if (typeof message === "string" && /ENOSPC|No space left on device/u.test(message))
        return true;
    }
    cause = cause instanceof Error ? cause.cause : undefined;
  }
  return false;
}

export interface MainComputerMoveOptions {
  readonly account: MoveAccountPort;
  readonly files: MoveFilesPort;
  readonly home: MoveHomePort;
  readonly device: MoveDevicePort;
  /** The move finished: this Mac's own Opensteer is the account's. */
  readonly opened?: (deploymentId: string) => void;
  /** Start new went through: the account's Opensteer is gone, and this Mac starts its own. */
  readonly startedNew?: (deploymentId: string) => void;
  readonly log?: (event: string, error: unknown) => void;
  readonly now?: () => number;
  readonly setTimer?: (run: () => void, ms: number) => () => void;
  /** How often a started Home is asked whether it finished. */
  readonly pollMilliseconds?: number;
}

const firstRetryMilliseconds = 5_000;
const maxRetryMilliseconds = 5 * 60_000;

/**
 * Runs one move onto this Mac at a time. `observe` hands it each fresh read of the account's list
 * (that is how a Change aimed at this Mac is noticed and how a cancelled one is seen); `restore`
 * and `startNew` are the person's two choices on the Restore screen. Single-flight: a nudge while
 * a pass runs asks for one more pass after it.
 */
export class MainComputerMove {
  readonly #ports: MainComputerMoveOptions;
  readonly #listeners = new Set<() => void>();
  readonly #now: () => number;
  readonly #setTimer: (run: () => void, ms: number) => () => void;
  readonly #pollMilliseconds: number;
  #record: MoveRecord | null = null;
  #loaded = false;
  #problem: MoveProblem | null = null;
  #waiting: { readonly deploymentId: string; readonly until: string } | null = null;
  #notice: MoveNotice | null = null;
  /** A choice the Account wanted a recent sign-in for, kept for the account that made it. */
  #afterSignIn: {
    readonly choice: MoveChoice;
    readonly deploymentId: string;
    readonly account: MoveAccount;
  } | null = null;
  #listed: ListedOpensteer | null = null;
  #running: Promise<void> | null = null;
  #again = false;
  #retry = 0;
  #cancelTimer: (() => void) | null = null;
  #abort = new AbortController();
  #disposed = false;

  constructor(options: MainComputerMoveOptions) {
    this.#ports = options;
    this.#now = options.now ?? Date.now;
    this.#pollMilliseconds = options.pollMilliseconds ?? 5_000;
    this.#setTimer =
      options.setTimer ??
      ((run, ms) => {
        const timer = setTimeout(run, ms);
        timer.unref?.();
        return () => clearTimeout(timer);
      });
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Whether a move onto this Mac is under way for the account signed in now. */
  get active(): boolean {
    return this.#ours() !== null || this.#waiting !== null;
  }

  view(): MoveView | null {
    const record = this.#ours();
    if (record)
      return {
        kind: record.kind,
        step: record.step,
        problem: this.#problem,
        neededBytes: this.#problem === "space" ? record.archiveBytes : null,
      };
    const waiting = this.#waiting;
    return waiting
      ? { kind: "restore", step: "waiting", until: waiting.until, problem: null, neededBytes: null }
      : null;
  }

  /**
   * The account's Opensteer can be restored here: the last list read says its main computer's
   * lease ran out and no Change is open. Never while that computer is only asleep or away.
   */
  restoreOffer(): {
    readonly deploymentId: string;
    readonly computerName: string;
    readonly computerKind: "mac" | "cloud-computer";
    readonly lastSeenAt: string;
    readonly lastBackupAt: string | null;
  } | null {
    const listed = this.#listed;
    if (!listed?.leaseExpired || !listed.mainComputer || listed.transfer?.kind === "change")
      return null;
    return {
      deploymentId: listed.deploymentId,
      computerName: listed.mainComputer.name,
      computerKind: listed.mainComputer.kind,
      lastSeenAt: listed.mainComputer.lastSeenAt,
      lastBackupAt: listed.lastBackupAt,
    };
  }

  notice(): MoveNotice | null {
    return this.#notice;
  }

  dismissNotice(): void {
    if (!this.#notice) return;
    this.#notice = null;
    this.#emit();
  }

  /** Opensteer moved to another computer and this Mac's own copy was set aside. */
  movedAway(computerName: string | null): void {
    this.#notice = { kind: "moved-away", computerName };
    this.#emit();
  }

  /** At launch: carries on with a move the app quit during. */
  async resume(): Promise<void> {
    await this.#load();
    if (this.#record) await this.nudge();
  }

  /**
   * A fresh read of the account's list. A Change whose target is this Mac starts here; a move
   * under way learns from it that its transfer was cancelled, or that the Account finished it.
   */
  observe(listed: ListedOpensteer | null): void {
    this.#listed = listed;
    void this.nudge();
  }

  /**
   * The Account wanted a recent sign-in for `choice`, and one has begun: once the same account
   * is signed in again, exactly that choice goes again by itself, and what came of it is said.
   */
  afterSignIn(choice: MoveChoice, deploymentId: string): void {
    const account = this.#ports.account.identity();
    this.#afterSignIn = account ? { choice, deploymentId, account } : null;
  }

  /** A sign-in just finished: a step or a choice that wanted a recent one goes again now. */
  signedIn(): void {
    const waiting = this.#afterSignIn;
    if (waiting) {
      const account = this.#ports.account.identity();
      this.#afterSignIn = null;
      if (account?.issuer === waiting.account.issuer && account.subject === waiting.account.subject)
        void this.#choose(waiting.choice, waiting.deploymentId);
    }
    if (this.#problem !== "sign-in") return;
    this.#problem = null;
    this.#retry = 0;
    this.#cancelTimer?.();
    this.#cancelTimer = null;
    this.#emit();
    void this.nudge();
  }

  /**
   * Restore here, after the person confirmed with Touch ID. Opens the restore at the Account, or
   * learns when the old main computer's lease ends and asks again then by itself.
   */
  async restore(deploymentId: string): Promise<void> {
    await this.#load();
    if (this.#record) return this.nudge();
    const answer = await this.#ports.account.restore(deploymentId);
    if (answer.status === "lease-active") {
      this.#waiting = { deploymentId, until: answer.leaseEndsAt };
      this.#emit();
      this.#schedule(Math.max(1_000, Date.parse(answer.leaseEndsAt) - this.#now()), () => {
        void this.#askAgain(deploymentId);
      });
      return;
    }
    this.#waiting = null;
    await this.#begin({
      kind: "restore",
      deploymentId,
      transferId: answer.transfer.transferId,
      promoteRunnerId: null,
    });
    await this.nudge();
  }

  /** After downloads that never authenticated: download it again, as many times as before. */
  async retryDownload(): Promise<void> {
    const record = this.#ours();
    if (!record || this.#problem !== "download") return;
    await this.#write({ ...record, refusedDownloads: 0 });
    this.#problem = null;
    this.#emit();
    await this.nudge();
  }

  /**
   * The person doesn't want Opensteer moved here after all: the transfer is cancelled at the
   * Account, and the move stops on its word, as any cancellation does.
   */
  async cancel(): Promise<void> {
    const record = this.#ours();
    if (!record) return;
    await this.#ports.account.cancel(record.transferId);
    this.#problem = null;
    this.#cancelTimer?.();
    this.#cancelTimer = null;
    await this.nudge();
  }

  /** Stops waiting for a Restore the person no longer wants (they left the screen). */
  cancelWaiting(): void {
    if (!this.#waiting) return;
    this.#waiting = null;
    this.#cancelTimer?.();
    this.#cancelTimer = null;
    this.#emit();
  }

  /**
   * Start new on this Mac: the account's Opensteer has no backup and its main computer is gone.
   * Answers when the old lease ends if it hasn't yet.
   */
  startNew(deploymentId: string): Promise<AccountDeploymentAbandonResponse> {
    return this.#ports.account.abandon(deploymentId);
  }

  async #choose(choice: MoveChoice, deploymentId: string): Promise<void> {
    try {
      if (choice === "restore") return await this.restore(deploymentId);
      const answer = await this.startNew(deploymentId);
      if (answer.status === "abandoned") return this.#ports.startedNew?.(deploymentId);
      this.#say({ kind: "start-new-later", until: answer.leaseEndsAt });
    } catch (error) {
      this.#ports.log?.("desktop.main-computer-move.choice-failed", error);
      // A sign-in that didn't finish says so on its own screen; anything else is said here.
      if (classifyAccountFailure(error) === "sign-in") return;
      this.#say({ kind: choice === "restore" ? "restore-failed" : "start-new-failed" });
    }
  }

  #say(notice: MoveNotice): void {
    this.#notice = notice;
    this.#emit();
  }

  dispose(): void {
    this.#disposed = true;
    this.#abort.abort(new Error("Opensteer is quitting."));
    this.#cancelTimer?.();
    this.#cancelTimer = null;
    this.#listeners.clear();
  }

  nudge(): Promise<void> {
    if (this.#disposed) return Promise.resolve();
    if (this.#running) {
      this.#again = true;
      return this.#running;
    }
    const run = (async () => {
      try {
        do {
          this.#again = false;
          await this.#pass();
        } while (this.#again && !this.#disposed);
      } finally {
        this.#running = null;
      }
    })();
    this.#running = run;
    return run;
  }

  async #askAgain(deploymentId: string): Promise<void> {
    if (!this.#waiting || this.#waiting.deploymentId !== deploymentId) return;
    try {
      await this.restore(deploymentId);
    } catch (error) {
      this.#ports.log?.("desktop.main-computer-move.restore-retry-failed", error);
      // Unknown: asked again shortly, never assumed refused.
      this.#schedule(firstRetryMilliseconds, () => {
        void this.#askAgain(deploymentId);
      });
    }
  }

  async #load(): Promise<void> {
    if (this.#loaded) return;
    this.#record = await this.#ports.files.readRecord();
    this.#loaded = true;
    this.#emit();
  }

  /** The record, while the account it is for is the one signed in; null otherwise. */
  #ours(): MoveRecord | null {
    const record = this.#record;
    const account = record ? this.#ports.account.identity() : null;
    return record &&
      account?.issuer === record.account.issuer &&
      account.subject === record.account.subject
      ? record
      : null;
  }

  async #begin(input: {
    readonly kind: "change" | "restore";
    readonly deploymentId: string;
    readonly transferId: string;
    readonly promoteRunnerId: string | null;
  }): Promise<void> {
    if (this.#record) return;
    const account = this.#ports.account.identity();
    if (!account) return;
    const record: MoveRecord = {
      schemaVersion: 2,
      account: { issuer: account.issuer, subject: account.subject },
      ...input,
      claimantKey: randomBytes(32).toString("base64url"),
      step: "fetching",
      hostInstanceId: createId("hostInstance"),
      archiveBytes: null,
      refusedDownloads: 0,
    };
    // Recorded before the first claim: a claim's answer that is lost is asked for again with
    // the same claimant key, never with a new one that another claim would block.
    await this.#ports.files.writeRecord(record);
    this.#record = record;
    this.#problem = null;
    this.#emit();
    // A pass running now (the one that noticed a Change) goes round once more for it.
    this.#again = true;
  }

  async #pass(): Promise<void> {
    try {
      await this.#load();
    } catch (error) {
      this.#ports.log?.("desktop.main-computer-move.record-unreadable", error);
      return;
    }
    if (!this.#record) {
      await this.#noticeChangeHere();
      return;
    }
    // Another account's move is left exactly as it is, and nothing is asked about it.
    const record = this.#ours();
    if (!record) return;
    if (this.#cancelTimer) return; // A retry is scheduled; nudges meanwhile are not retries.
    try {
      // The Account's word first, even while waiting on the person: a move it finished, or one
      // that ended without this Mac, is settled before any step here pauses or goes on.
      if (await this.#settledByAccount(record)) return;
      if (this.#problem === "sign-in" || this.#problem === "update" || this.#problem === "download")
        return;
      switch (record.step) {
        case "fetching":
          await this.#fetch(record);
          return;
        case "adopting":
          await this.#adopt(record);
          return;
        case "starting":
          await this.#finish(record);
          return;
      }
    } catch (error) {
      if (this.#abort.signal.aborted) return;
      this.#fail(
        error,
        isOutOfSpace(error) ? "space" : error instanceof HomeStepError ? "start" : "account",
      );
    }
  }

  /** A Change the main computer aimed at this Mac, ready to adopt, starts without a question. */
  async #noticeChangeHere(): Promise<void> {
    const listed = this.#listed;
    const transfer = listed?.transfer;
    if (
      !listed ||
      !transfer ||
      transfer.kind !== "change" ||
      transfer.state !== "ready" ||
      transfer.target?.kind !== "device"
    )
      return;
    const runnerId = await this.#ports.device.runnerFor(listed.deploymentId);
    if (!runnerId || runnerId !== transfer.target.deviceId) return;
    await this.#begin({
      kind: "change",
      deploymentId: listed.deploymentId,
      transferId: transfer.transferId,
      promoteRunnerId: runnerId,
    });
  }

  /**
   * True when the Account has already settled this move: finished (its active Host is the one
   * this Mac adopted), or ended without this Mac (the transfer's own state says so). A list or a
   * transfer that can't be read settles nothing.
   */
  async #settledByAccount(record: MoveRecord): Promise<boolean> {
    let listed: ListedOpensteer | null;
    try {
      listed = await this.#ports.account.read();
    } catch (error) {
      if (classifyAccountFailure(error) === "sign-in") {
        this.#setProblem("sign-in");
        return true;
      }
      throw error;
    }
    this.#listed = listed;
    if (listed && listed.deploymentId === record.deploymentId) {
      if (listed.activeHostInstanceId === record.hostInstanceId) {
        await this.#completed(record);
        return true;
      }
      if (listed.transfer?.transferId === record.transferId && listed.transfer.state === "ready")
        return false;
    }
    // The list no longer shows this move open. That alone is no evidence of how it ended (a list
    // read while it completed, or an account with nothing listed): the transfer's own state is.
    let transfer: AccountTransferView | null;
    try {
      transfer = await this.#ports.account.transfer(record.transferId);
    } catch (error) {
      const kind = classifyAccountFailure(error);
      if (kind === "sign-in") {
        this.#setProblem("sign-in");
        return true;
      }
      if (kind !== "not-found") throw error;
      // The signed-in account has no such transfer: its Opensteer is gone, or it is not this
      // move's account any more (asked again just below).
      transfer = null;
    }
    if (
      transfer?.state === "completed" &&
      transfer.completedHostInstanceId === record.hostInstanceId
    ) {
      await this.#completed(record);
      return true;
    }
    if (transfer && transfer.state !== "completed" && transfer.state !== "cancelled") return false;
    await this.#stop(record);
    return true;
  }

  async #fetch(fetching: MoveRecord): Promise<void> {
    let record = fetching;
    let claim: TransferClaim;
    try {
      claim = await this.#ports.account.claim(record.transferId, {
        claimantKey: record.claimantKey,
        ...(record.promoteRunnerId ? { deviceId: record.promoteRunnerId } : {}),
      });
    } catch (error) {
      const kind = classifyAccountFailure(error);
      if (kind === "sign-in") return this.#setProblem("sign-in");
      // Refused before anything was adopted: this attempt's own files are all there is to remove.
      if (kind === "refused" || kind === "not-found") return this.#stop(record);
      throw error;
    }
    if (claim.deploymentId !== record.deploymentId || claim.kind !== record.kind)
      return this.#stop(record);
    if (record.archiveBytes !== claim.archive.sizeBytes)
      record = await this.#write({ ...record, archiveBytes: claim.archive.sizeBytes });
    const files = this.#ports.files;
    await files.writeSecret(
      record.transferId,
      "data-key",
      Buffer.from(claim.archive.dataKey, "base64").toString("base64url"),
    );
    await files.writeSecret(record.transferId, "completion-token", claim.completionToken);
    await files.download(
      record.transferId,
      claim.archive.url,
      claim.archive.sizeBytes,
      this.#abort.signal,
    );
    await this.#advance({ ...record, fromEpoch: claim.fromEpoch }, "adopting");
  }

  async #adopt(record: MoveRecord): Promise<void> {
    const files = this.#ports.files;
    const name = this.#listed?.name ?? "Opensteer";
    try {
      await this.#ports.home.adopt({
        kind: record.kind,
        deploymentId: record.deploymentId,
        name,
        hostInstanceId: record.hostInstanceId,
        transferId: record.transferId,
        archivePath: files.path(record.transferId, "archive"),
        dataKeyPath: files.path(record.transferId, "data-key"),
        completionTokenPath: files.path(record.transferId, "completion-token"),
        promoteRunnerId: record.promoteRunnerId,
        fromEpoch: record.fromEpoch!,
      });
    } catch (error) {
      if (error instanceof MoveUpdateRequiredError) return this.#setProblem("update");
      if (error instanceof MoveArchiveRefusedError) return this.#refused(record);
      throw new HomeStepError(error);
    }
    await this.#advance(record, "starting");
  }

  /**
   * The archive arrived whole but didn't authenticate, so adopting it placed nothing. Whatever
   * this attempt set aside is put back, and the archive is downloaded again with a fresh claim,
   * into a fresh Home; after `maxRefusedDownloads` in a row the person is asked.
   */
  async #refused(record: MoveRecord): Promise<void> {
    await this.#ports.home.park(record.hostInstanceId);
    await this.#ports.files.removeAttempt(record.transferId);
    const refusedDownloads = record.refusedDownloads + 1;
    await this.#write({
      ...record,
      step: "fetching",
      hostInstanceId: createId("hostInstance"),
      refusedDownloads,
    });
    this.#retry = 0;
    if (refusedDownloads >= maxRefusedDownloads) return this.#setProblem("download");
    this.#problem = null;
    this.#emit();
    this.#again = true;
  }

  async #finish(record: MoveRecord): Promise<void> {
    let state: Awaited<ReturnType<MoveHomePort["hostState"]>>;
    try {
      await this.#ports.home.start(record.hostInstanceId);
      state = await this.#ports.home.hostState(record.hostInstanceId);
    } catch (error) {
      throw new HomeStepError(error);
    }
    // The Host's own word that the Account turned it down: final.
    if (state === "superseded") return this.#stop(record);
    // Completion is the Account naming this Host; the next pass reads it.
    this.#problem = null;
    this.#schedule(this.#pollMilliseconds, () => void this.nudge());
  }

  async #write(record: MoveRecord): Promise<MoveRecord> {
    await this.#ports.files.writeRecord(record);
    this.#record = record;
    return record;
  }

  async #advance(record: MoveRecord, step: MoveRecord["step"]): Promise<void> {
    await this.#write({ ...record, step });
    this.#problem = null;
    this.#retry = 0;
    this.#emit();
    this.#again = true;
  }

  async #completed(record: MoveRecord): Promise<void> {
    await this.#ports.files.removeAttempt(record.transferId);
    await this.#ports.files.writeRecord(null);
    this.#record = null;
    this.#problem = null;
    this.#retry = 0;
    this.#emit();
    this.#ports.opened?.(record.deploymentId);
  }

  /**
   * The move is over without this Mac, on the Account's or the Host's word for this transfer:
   * set aside what this attempt made, and only that, and say so once. The adopted Home is never
   * deleted, only kept aside, and nothing happens while another account is signed in.
   */
  async #stop(record: MoveRecord): Promise<void> {
    if (this.#ours()?.transferId !== record.transferId) return;
    if (record.step !== "fetching") await this.#ports.home.park(record.hostInstanceId);
    await this.#ports.files.removeAttempt(record.transferId);
    await this.#ports.files.writeRecord(null);
    this.#record = null;
    this.#problem = null;
    this.#retry = 0;
    this.#notice = { kind: record.kind === "restore" ? "restore-stopped" : "move-stopped" };
    this.#emit();
  }

  #setProblem(problem: MoveProblem): void {
    this.#problem = problem;
    this.#emit();
  }

  #fail(error: unknown, problem: "space" | "start" | "account"): void {
    this.#ports.log?.("desktop.main-computer-move.step-failed", error);
    this.#problem = problem;
    this.#retry =
      this.#retry === 0 ? firstRetryMilliseconds : Math.min(this.#retry * 2, maxRetryMilliseconds);
    this.#emit();
    this.#schedule(this.#retry, () => void this.nudge());
  }

  #schedule(ms: number, run: () => void): void {
    this.#cancelTimer?.();
    this.#cancelTimer = this.#setTimer(() => {
      this.#cancelTimer = null;
      run();
    }, ms);
  }

  #emit(): void {
    for (const listener of new Set(this.#listeners)) listener();
  }
}
