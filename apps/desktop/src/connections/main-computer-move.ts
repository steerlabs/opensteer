import { randomBytes } from "node:crypto";
import { createId, HostInstanceIdSchema } from "@opensteer/core";
import type {
  AccountDeploymentAbandonResponse,
  AccountDeploymentReclaimRequest,
  AccountDeploymentReclaimResponse,
  AccountTransferClaimRequest,
  AccountTransferCopyRequest,
  AccountTransferView,
  TransferClaim,
  TransferCopyOffer,
} from "@opensteer/control-plane-protocol/main-computer-completion";
import type { TransferView } from "@opensteer/control-plane-protocol/main-computer";
import { z } from "zod";

/**
 * Opensteer moving onto this Mac: a Change the main computer aimed at this Mac.
 *
 *   copy → claim → download → adopt → start → completed
 *
 * The copy runs while everybody still works on the old main computer: the files travel ahead
 * (`receive`, which goes on where it stopped), and the old Home pauses only once little is left.
 * Nothing on this Mac's own Home changes by it. A Home from before copies offers none, and then
 * everything comes with the archive.
 *
 * The Account is the authority at every step. Its claim hands over where the sealed archive is
 * (on the old main computer, answered by its own Host), the token that downloads it, its key and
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
 *
 * That record is the one authority for an unfinished move. Each step is written down before it is
 * carried out, and repeating it after a crash is harmless. While it says `adopting`, or names a
 * Home to set aside (`setAside`), no ordinary start opens a Home on this Mac (`moveHoldsHome`):
 * only the move itself does, so a half-adopted Home is never opened as if it were whole, and
 * nothing but adoption ever writes into the folder it is adopting into.
 *
 * A pass acts for the record's account only while that account is signed in and moves are not
 * suspended. Sign out suspends them (`suspend`) for its whole length: once suspended, a pass
 * started before acts on nothing more, and a step already under way on this Mac's Home (adopt,
 * start, set aside) has returned before Sign out goes on.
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
  /**
   * `restore`: this Mac takes Opensteer back from the Home it `kept`. One without `kept` is from an
   * app that restored from a backup; the Account has cancelled every such transfer.
   */
  kind: z.enum(["change", "restore"]),
  deploymentId: z.string().min(1).max(200),
  transferId: z.string().min(1).max(128),
  /** 32 random bytes, base64url: how the Account recognises this Mac's claims across launches. */
  claimantKey: z.string().regex(/^[A-Za-z0-9_-]{43}$/u),
  /**
   * `copying`: the Change is still prepared, and what travels ahead is brought here; nothing is
   * claimed. `fetching`: claiming and downloading, repeatable as a pair. `adopting`: the archive is whole
   * and the adopted Home is being made (never claimed again from here). `starting`: it is made;
   * its Host is started and completes the transfer.
   */
  step: z.enum(["copying", "fetching", "adopting", "starting"]),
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
  /** The archive whose files travel ahead of it, once they were offered: what lies here by its name. */
  archiveId: z.string().min(1).max(200).optional(),
  /** The Home set aside here when it moved away, by its Host instance: adopted from a copy of it. */
  kept: z.string().min(1).max(200).optional(),
  /** With `kept`: the number of the last route the Account knows, which that copy goes on after. */
  connectGeneration: z.number().int().min(0).optional(),
  /**
   * A Home this move made (the Host instance it was made with) that is to be set aside before
   * anything else happens, written down before it is. With step `fetching`, the download it was
   * made from didn't authenticate: it is set aside, that download's files are removed, and the
   * move goes on with a fresh claim into a Home made with `hostInstanceId`. With any other step,
   * the move is over: once it is set aside, the record goes.
   */
  setAside: z.string().min(1).max(200).optional(),
});
export type MoveRecord = z.infer<typeof MoveRecordSchema>;

/**
 * Whether the move's record keeps ordinary starts off this Mac's Home: while it is adopting, or
 * setting a Home it made aside, only the move itself opens one. Whoever is signed in.
 */
export function moveHoldsHome(record: MoveRecord | null): boolean {
  return record !== null && (record.step === "adopting" || record.setAside !== undefined);
}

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
  /** The main computer hasn't renewed its lease in time: Start new may replace it. */
  readonly leaseExpired: boolean;
  readonly transfer: TransferView | null;
}

export interface MoveAccountPort {
  /** The account signed in on this Mac now; null when none is. */
  identity(): MoveAccount | null;
  /** The account's list read now; null when it lists no Opensteer. Throws when it can't be read. */
  read(): Promise<ListedOpensteer | null>;
  /** One transfer of the account's, final states too. Throws `not_found` for one it doesn't have. */
  transfer(transferId: string): Promise<AccountTransferView>;
  /** What brings the copies here; null while none are offered. */
  copy(transferId: string, body: AccountTransferCopyRequest): Promise<TransferCopyOffer | null>;
  claim(transferId: string, body: AccountTransferClaimRequest): Promise<TransferClaim>;
  /** Cancels the transfer at the Account, as its owner. */
  cancel(transferId: string): Promise<void>;
  abandon(deploymentId: string): Promise<AccountDeploymentAbandonResponse>;
  reclaim(
    deploymentId: string,
    body: AccountDeploymentReclaimRequest,
  ): Promise<AccountDeploymentReclaimResponse>;
}

/** The record and the attempt's own folder, private to this user. */
export interface MoveFilesPort {
  /** The record; null when there is none. Throws when one exists but can't be read. */
  readRecord(): Promise<MoveRecord | null>;
  writeRecord(record: MoveRecord | null): Promise<void>;
  /** Where a file of this attempt lives; the folder is made private on first write. */
  path(transferId: string, name: "archive" | "arrived" | "data-key" | "completion-token"): string;
  /** Writes one small secret file readable only by its owner (mode 0600). */
  writeSecret(
    transferId: string,
    name: "data-key" | "completion-token",
    text: string,
  ): Promise<void>;
  /**
   * Streams `url` (sending `downloadToken` as its bearer) to the archive file, resuming a partial
   * download when the source allows, and resolves only once exactly `sizeBytes` are on disk.
   */
  download(
    transferId: string,
    source: { readonly url: string; readonly downloadToken: string },
    sizeBytes: number,
    signal: AbortSignal,
  ): Promise<void>;
  /** Removes the archive and its secrets; what travelled ahead stays. */
  removeDownload(transferId: string): Promise<void>;
  /** Removes this attempt's folder and everything in it. */
  removeAttempt(transferId: string): Promise<void>;
  /** Notes in an ended attempt's own folder whose it was, for as long as that folder stays. */
  leave(record: MoveRecord): Promise<void>;
  /** The ended attempts whose folders are still here. A note that can't be read counts for none. */
  left(): Promise<readonly MoveRecord[]>;
  /** Removes that note alone: its move goes on here after all. */
  takeUp(transferId: string): Promise<void>;
}

export interface MoveAdoptInput {
  readonly deploymentId: string;
  readonly name: string;
  readonly hostInstanceId: string;
  readonly transferId: string;
  readonly archivePath: string;
  /** Where the Home's own files that travelled ahead are, if any did. */
  readonly arrivedPath: string;
  readonly dataKeyPath: string;
  readonly completionTokenPath: string;
  readonly promoteRunnerId: string | null;
  /** The epoch the claim moves from. */
  readonly fromEpoch: number;
  /** Adopt a copy of this Home kept here instead of an archive. */
  readonly kept: string | undefined;
  /** With `kept`: the number of the last route the Account knows. */
  readonly connectGeneration: number | undefined;
}

/** The adopted Home on this Mac. */
export interface MoveHomePort {
  /**
   * Brings over what travels ahead, into `arrivedPath` and beside Agent home, for a while: `done`
   * has everything of the sealed source, `again` goes on where it stopped, `ended` is offered by
   * nobody now and stays as it is, `full` had no room, `away` found Agent home's disk not connected. Touches
   * no Home here; aborting it loses nothing.
   */
  receive(
    offer: TransferCopyOffer,
    arrivedPath: string,
    signal: AbortSignal,
  ): Promise<"done" | "again" | "ended" | "full" | "away">;
  /** Removes the Agent home that this archive's files brought beside the one here. */
  forgetArrived(archiveId: string): Promise<void>;
  /**
   * Makes the Home this attempt adopts (made with `hostInstanceId`) and adopts the archive into
   * it, never starting its Host. Any other Home on this Mac is set aside first, never deleted.
   * Repeating it for the same attempt starts the adoption over.
   */
  adopt(input: MoveAdoptInput): Promise<void>;
  /** Starts that Home as this Mac's own Opensteer; repeating it is harmless. */
  start(hostInstanceId: string): Promise<void>;
  /**
   * Whatever Home this Mac keeps now starts again as it would at launch, and this Mac is the
   * device it was: after a Home this move made was set aside, once the record no longer holds.
   */
  resume(): Promise<void>;
  /** What its Host says: `superseded` once the Account told it the move is not its. */
  hostState(hostInstanceId: string): Promise<"running" | "superseded" | "down">;
  /**
   * Stops the Home made with `hostInstanceId` if it is still the one on this Mac and sets it
   * aside, never deleted, and puts back whatever adopting set aside. Never touches any other Home,
   * and starts nothing: `resume` does, once the record allows it. Repeatable after a crash.
   */
  park(hostInstanceId: string, kept?: boolean): Promise<void>;
  /** The Home of `deploymentId` kept aside here since it moved away, and when that was. */
  kept(
    deploymentId: string,
  ): Promise<{ readonly hostInstanceId: string; readonly movedAt: string } | null>;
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
  /**
   * The Account, or the old main computer the archive downloads from (asleep, or briefly off the
   * network), couldn't be reached; tried again by itself.
   */
  | "account";

/** What the screens show. */
export interface MoveView {
  readonly step: "fetching" | "adopting" | "starting";
  readonly problem: MoveProblem | null;
  /** For `space`: the archive's size, the least this Mac needs free; null when unknown. */
  readonly neededBytes: number | null;
}

/** Said once, after the fact. */
export type MoveNotice =
  | { readonly kind: "move-stopped" }
  | { readonly kind: "start-new-later" | "go-on-later"; readonly until: string }
  | { readonly kind: "start-new-failed" | "go-on-failed" };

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

/** A pass that is no longer current (suspended, or another account signed in): it acts on nothing. */
class PassEnded extends Error {
  constructor() {
    super("This move isn't the signed-in account's to act on now.");
    this.name = "PassEnded";
  }
}

function sameAccount(a: MoveAccount | null, b: MoveAccount | null): boolean {
  return a !== null && b !== null && a.issuer === b.issuer && a.subject === b.subject;
}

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
  readonly setTimer?: (run: () => void, ms: number) => () => void;
  readonly now?: () => number;
  /** How often a started Home is asked whether it finished. */
  readonly pollMilliseconds?: number;
}

const firstRetryMilliseconds = 5_000;
const maxRetryMilliseconds = 5 * 60_000;
/** A main computer at work is seen at the Account every five minutes at least (its lease). */
const justSeenMilliseconds = 6 * 60_000;
/** How many looks in a row for a Change here may find nothing, or fail, before that ends. */
const maxLooks = 12;

/** A Change here is looked for: whose, how many more looks may find nothing, whether it was seen. */
interface ChangeLooks {
  readonly account: MoveAccount;
  readonly left: number;
  readonly seen: boolean;
}

/**
 * Runs one move onto this Mac at a time. `observe` hands it each fresh read of the account's list
 * (that is how a Change aimed at this Mac is noticed and how a cancelled one is seen); `startNew`
 * is the person's choice when the account's main computer is gone. Single-flight: a nudge while
 * a pass runs asks for one more pass after it.
 */
export class MainComputerMove {
  readonly #ports: MainComputerMoveOptions;
  readonly #listeners = new Set<() => void>();
  readonly #setTimer: (run: () => void, ms: number) => () => void;
  readonly #pollMilliseconds: number;
  #record: MoveRecord | null = null;
  #loaded = false;
  #problem: MoveProblem | null = null;
  #notice: MoveNotice | null = null;
  /** This Mac's own copy that was set aside when Opensteer moved away. */
  /** A Start new the Account wanted a recent sign-in for, kept for the account that chose it. */
  #afterSignIn: {
    readonly deploymentId: string;
    readonly account: MoveAccount;
    readonly fromKept: boolean;
  } | null = null;
  /** When the Home kept here moved away, read while its main computer can't be reached. */
  #kept: { readonly deploymentId: string; readonly movedAt: string } | null = null;
  /** Kept for this run: a claim whose answer was lost is made again as the same claimer. */
  readonly #reclaimKey = randomBytes(32).toString("base64url");
  /** The account's list as last read, and the account it was read for. */
  #listed: { readonly account: MoveAccount; readonly listed: ListedOpensteer | null } | null = null;
  #running: Promise<void> | null = null;
  /** Bumped by every suspension: a pass or a choice from an older one acts on nothing. */
  #generation = 0;
  /** The generation the pass running now started in. */
  #passGeneration = 0;
  /** How many suspensions are held; no pass runs while any is. */
  #holds = 0;
  /** The step under way on this Mac's Home now, if any: a suspension waits for it. */
  #inFlight: Promise<unknown> | null = null;
  #again = false;
  #transferChanged = false;
  #retry = 0;
  /** How often it looked while the agents rest, since the move last went on. */
  #restingLooks = 0;
  #cancelTimer: (() => void) | null = null;
  #cancelLook: (() => void) | null = null;
  #looks: ChangeLooks | null = null;
  #abort = new AbortController();
  readonly #now: () => number;
  /** Ends the copying under way now; it goes on where it stopped. */
  #copying: AbortController | null = null;
  /** The move of which everything has come: it is taken over from here, however often it looks. */
  #allArrived: string | null = null;
  #disposed = false;

  constructor(options: MainComputerMoveOptions) {
    this.#ports = options;
    this.#pollMilliseconds = options.pollMilliseconds ?? 5_000;
    this.#now = options.now ?? Date.now;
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

  /** Whether a move onto this Mac's own Home is under way for the account signed in now. */
  get active(): boolean {
    const record = this.#ours();
    return record !== null && record.step !== "copying";
  }

  /** Whether a move to this Mac is under way that an update here would only disturb. */
  get holdsUpdate(): boolean {
    return (
      !this.#disposed && this.#holds === 0 && this.#ours() !== null && this.#problem !== "update"
    );
  }

  view(): MoveView | null {
    const record = this.#ours();
    // While everybody still works, this Mac says nothing of it unless it needs the person.
    if (
      record?.step === "copying" &&
      this.#problem !== "sign-in" &&
      this.#problem !== "space" &&
      this.#problem !== "start"
    )
      return null;
    return record
      ? {
          step: record.step === "copying" ? "fetching" : record.step,
          problem: this.#problem,
          neededBytes: this.#problem === "space" ? record.archiveBytes : null,
        }
      : null;
  }

  /**
   * A new Opensteer can be started here: the last list read says the account's main computer
   * hasn't renewed its lease in time and no Change is open. A computer in use renews it; one
   * asleep or off for about an hour hasn't either, so it is offered then too.
   */
  startNewOffer(): {
    /** This Mac still has the Home as it moved away then, and can go on from it. */
    readonly keptFrom?: string;
    readonly deploymentId: string;
    readonly computerName: string;
    readonly computerKind: "mac" | "cloud-computer";
    readonly lastSeenAt: string;
  } | null {
    const listed = this.#listedOurs();
    if (!listed?.leaseExpired || !listed.mainComputer || listed.transfer?.kind === "change")
      return null;
    return {
      ...(this.#kept?.deploymentId === listed.deploymentId ? { keptFrom: this.#kept.movedAt } : {}),
      deploymentId: listed.deploymentId,
      computerName: listed.mainComputer.name,
      computerKind: listed.mainComputer.kind,
      lastSeenAt: listed.mainComputer.lastSeenAt,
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
    const account = this.#ports.account.identity();
    const previous = this.#listedOurs();
    // Remember news through the current pass, which may still set a retry for the old transfer.
    this.#transferChanged ||=
      previous?.activeHostInstanceId !== listed?.activeHostInstanceId ||
      previous?.transfer?.transferId !== listed?.transfer?.transferId ||
      previous?.transfer?.state !== listed?.transfer?.state;
    this.#listed = account ? { account, listed } : null;
    if (listed?.leaseExpired && this.#kept?.deploymentId !== listed.deploymentId)
      void this.#ports.home.kept(listed.deploymentId).then(
        (kept) => {
          this.#kept = kept && { deploymentId: listed.deploymentId, movedAt: kept.movedAt };
          if (kept) this.#emit();
        },
        (error: unknown) => this.#ports.log?.("desktop.main-computer-move.kept-unread", error),
      );
    this.#changed();
  }

  /**
   * This app asked Opensteer to move to a computer, perhaps this one. The person stays at this
   * window, so nothing else would read the account's list: look for the Change here.
   */
  expectChange(): void {
    const account = this.#ports.account.identity();
    if (account) this.#lookSoon({ account, left: maxLooks, seen: false });
  }

  /** One look after a moment; `null`, or none left, ends it. */
  #lookSoon(looks: ChangeLooks | null): void {
    this.#cancelLook?.();
    this.#cancelLook = null;
    this.#looks = looks && looks.left > 0 && !this.#disposed ? looks : null;
    if (this.#looks)
      this.#cancelLook = this.#setTimer(() => void this.#look(), this.#pollMilliseconds);
  }

  async #look(): Promise<void> {
    this.#cancelLook = null;
    const looks = this.#looks;
    const current = () =>
      looks !== null &&
      looks === this.#looks &&
      sameAccount(this.#ports.account.identity(), looks.account);
    if (!looks || !current()) return this.#lookSoon(null);
    try {
      const listed = await this.#ports.account.read();
      if (current()) this.observe(listed);
    } catch (error) {
      if (current())
        this.#lookSoon(
          classifyAccountFailure(error) === "sign-in" ? null : { ...looks, left: looks.left - 1 },
        );
    }
  }

  /**
   * Sign out (or anything else that changes whose this Mac is) begins: until the returned
   * release is called no pass runs, a pass already running acts on nothing more, and this
   * resolves once a step it had begun on this Mac's Home has returned. Release starts a pass.
   */
  async suspend(): Promise<() => void> {
    this.#holds += 1;
    this.#generation += 1;
    this.#lookSoon(null);
    this.#copying?.abort();
    this.#emit();
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.#holds -= 1;
      if (this.#holds > 0) return;
      this.#changed();
    };
    try {
      await this.#inFlight;
    } catch {
      // Its pass sees the failure, and discards it: suspended, it is no longer current.
    }
    await this.#emptyBeforeSignOut();
    return release;
  }

  /**
   * What travelled ahead doesn't stay on this Mac with nobody of its account signed in, while the
   * computer it came from is certainly at work: it has all of it. The record stays, so a sign-out
   * that doesn't happen only copies again. Once all of it is here nobody would send it again: it
   * stays, as it does from `fetching` on.
   */
  async #emptyBeforeSignOut(): Promise<void> {
    const record = this.#ours();
    if (record?.step !== "copying" || this.#allArrived === record.transferId) return;
    if (!this.#atWorkElsewhere(record, this.#listedOurs())) return;
    try {
      await this.#removeBrought(record);
    } catch (error) {
      this.#ports.log?.("desktop.main-computer-move.files-kept", error);
    }
  }

  /**
   * The Account wanted a recent sign-in for Start new, and one has begun: once the same account
   * is signed in again, Start new goes again by itself, and what came of it is said. The same for
   * going on from what this Mac kept (`fromKept`), which never turns into a Start new.
   */
  afterSignIn(deploymentId: string, fromKept = false): void {
    const account = this.#ports.account.identity();
    this.#afterSignIn = account ? { deploymentId, account, fromKept } : null;
  }

  /** A sign-in just finished: a step or a Start new that wanted a recent one goes again now. */
  signedIn(): void {
    const waiting = this.#afterSignIn;
    if (waiting) {
      this.#afterSignIn = null;
      if (sameAccount(this.#ports.account.identity(), waiting.account))
        void this.#chooseAgain(waiting.deploymentId, waiting.fromKept);
    }
    if (this.#problem === "sign-in" && this.#ours()) {
      this.#problem = null;
      this.#resetRetry();
    }
    this.#changed();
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
    this.#copying?.abort();
    this.#problem = null;
    this.#resetRetry();
    await this.nudge();
  }

  /**
   * Start new on this Mac: the account's main computer is gone. Answers when the old lease ends
   * if it hasn't yet.
   */
  startNew(deploymentId: string): Promise<AccountDeploymentAbandonResponse> {
    return this.#ports.account.abandon(deploymentId);
  }

  /**
   * The account's main computer is gone, and Opensteer goes on here from the Home this Mac kept when
   * it moved away. From the Account's answer on it is a move like any other.
   */
  async reclaim(deploymentId: string): Promise<AccountDeploymentReclaimResponse> {
    const account = this.#ports.account.identity();
    const generation = this.#generation;
    const kept = await this.#ports.home.kept(deploymentId);
    await this.#load();
    if (!account || !kept || this.#record)
      throw new Error("This Mac has no Opensteer of its own to go on from.");
    const answer = await this.#ports.account.reclaim(deploymentId, {
      claimantKey: this.#reclaimKey,
      hostInstanceId: HostInstanceIdSchema.parse(kept.hostInstanceId),
    });
    if (answer.status === "claimed") {
      const { transferId, fromEpoch, completionToken, connectGeneration } = answer;
      await this.#ports.files.writeSecret(transferId, "completion-token", completionToken);
      await this.#begin(
        {
          kind: "restore",
          deploymentId,
          transferId,
          promoteRunnerId: null,
          step: "adopting",
          fromEpoch,
          claimantKey: this.#reclaimKey,
          kept: kept.hostInstanceId,
          connectGeneration,
        },
        account,
        generation,
      );
      void this.nudge();
    }
    return answer;
  }

  async #chooseAgain(deploymentId: string, fromKept: boolean): Promise<void> {
    const kind = fromKept ? "go-on" : "start-new";
    try {
      const answer = await (fromKept ? this.reclaim(deploymentId) : this.startNew(deploymentId));
      if (answer.status === "abandoned") return this.#ports.startedNew?.(deploymentId);
      if (answer.status === "lease-active")
        this.#say({ kind: `${kind}-later`, until: answer.leaseEndsAt });
    } catch (error) {
      this.#ports.log?.("desktop.main-computer-move.choice-failed", error);
      // A sign-in that didn't finish says so on its own screen; anything else is said here.
      if (classifyAccountFailure(error) === "sign-in") return;
      this.#say({ kind: `${kind}-failed` });
    }
  }

  #say(notice: MoveNotice): void {
    this.#notice = notice;
    this.#emit();
  }

  dispose(): void {
    this.#disposed = true;
    this.#abort.abort(new Error("Opensteer is quitting."));
    this.#resetRetry();
    this.#lookSoon(null);
    this.#emit();
    this.#listeners.clear();
  }

  nudge(): Promise<void> {
    if (this.#disposed || this.#holds > 0) return Promise.resolve();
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

  async #load(): Promise<void> {
    if (this.#loaded) return;
    this.#record = await this.#ports.files.readRecord();
    this.#loaded = true;
    this.#emit();
  }

  /** The record, while the account it is for is the one signed in; null otherwise. */
  #ours(): MoveRecord | null {
    const record = this.#record;
    return record && sameAccount(this.#ports.account.identity(), record.account) ? record : null;
  }

  #listedOurs(): ListedOpensteer | null {
    const listed = this.#listed;
    return listed && sameAccount(this.#ports.account.identity(), listed.account)
      ? listed.listed
      : null;
  }

  /** Still `account`'s to act on: signed in, and nothing suspended since `generation`. */
  #stillFor(account: MoveAccount, generation: number): boolean {
    return (
      !this.#disposed &&
      this.#holds === 0 &&
      generation === this.#generation &&
      sameAccount(this.#ports.account.identity(), account)
    );
  }

  /**
   * Ends the running pass unless it is still current: not suspended since it started, and (for
   * `record`) that record's account signed in. Checked right before every effect.
   */
  #fence(record: MoveRecord | null): void {
    if (
      this.#disposed ||
      this.#holds > 0 ||
      this.#passGeneration !== this.#generation ||
      (record !== null && this.#ours()?.transferId !== record.transferId)
    )
      throw new PassEnded();
  }

  /** A step on this Mac's Home, begun only while the pass is current; a suspension waits for it. */
  async #onHome<T>(record: MoveRecord | null, run: () => Promise<T>): Promise<T> {
    this.#fence(record);
    const effect = run();
    this.#inFlight = effect;
    try {
      return await effect;
    } finally {
      if (this.#inFlight === effect) this.#inFlight = null;
    }
  }

  async #begin(
    input: {
      readonly deploymentId: string;
      readonly transferId: string;
      readonly promoteRunnerId: string | null;
      readonly step: "copying" | "fetching" | "adopting";
      /** With step `adopting`, already claimed: this Mac goes on from the Home it kept. */
      readonly kind?: "restore";
      readonly claimantKey?: string;
      readonly fromEpoch?: number;
      readonly kept?: string;
      readonly connectGeneration?: number;
    },
    account: MoveAccount,
    generation: number,
  ): Promise<void> {
    const kind = input.kind ?? "change";
    // Another account signed in meanwhile, and its own is back while the move is still open: the
    // Account knows this Mac by the key it claimed with, and what came lies here by its name.
    const before = (await this.#ports.files.left().catch(() => [])).find(
      (left) =>
        left.transferId === input.transferId &&
        left.deploymentId === input.deploymentId &&
        left.kind === kind &&
        sameAccount(left.account, account),
    );
    if (this.#record || !this.#stillFor(account, generation)) return;
    const record: MoveRecord = {
      schemaVersion: 2,
      account: { issuer: account.issuer, subject: account.subject },
      claimantKey: before?.claimantKey ?? randomBytes(32).toString("base64url"),
      ...(before?.archiveId ? { archiveId: before.archiveId } : {}),
      ...input,
      kind,
      hostInstanceId: createId("hostInstance"),
      archiveBytes: null,
      refusedDownloads: 0,
    };
    // Recorded before the first claim: a claim's answer that is lost is asked for again with
    // the same claimant key, never with a new one that another claim would block.
    await this.#ports.files.writeRecord(record);
    this.#record = record;
    if (before) await this.#ports.files.takeUp(record.transferId);
    this.#problem = null;
    // What is still said of an earlier move is over.
    this.#notice = null;
    this.#emit();
    // A pass running now (the one that noticed a Change) goes round once more for it.
    this.#again = true;
  }

  async #pass(): Promise<void> {
    this.#passGeneration = this.#generation;
    try {
      await this.#load();
    } catch (error) {
      this.#ports.log?.("desktop.main-computer-move.record-unreadable", error);
      return;
    }
    if (this.#transferChanged) {
      this.#transferChanged = false;
      this.#resetRetry();
    }
    if (!this.#record) {
      await this.#noticeChangeHere();
      if (!this.#record) await this.#clearLeft();
      return;
    }
    const record = this.#ours();
    if (!record) return this.#leaveOthers(this.#record);
    if (this.#cancelTimer) return; // A retry is scheduled; nudges meanwhile are not retries.
    try {
      // A Home this move made, written down to be set aside, is set aside before anything else:
      // until it is, the record holds every start on this Mac.
      if (record.setAside !== undefined) {
        if (record.step === "fetching") await this.#setAsideRefused(record);
        else await this.#stop(record);
        return;
      }
      // The Account's word first, even while waiting on the person: a move it finished, or one
      // that ended without this Mac, is settled before any step here pauses or goes on.
      if (await this.#settledByAccount(record)) {
        // The next Change may aim here already: its news came while this one was still ending.
        if (!this.#record) await this.#noticeChangeHere();
        return;
      }
      if (this.#problem === "sign-in" || this.#problem === "update" || this.#problem === "download")
        return;
      switch (record.step) {
        case "copying":
          await this.#copy(record);
          return;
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
      if (this.#abort.signal.aborted || error instanceof PassEnded) return;
      this.#fail(
        error,
        isOutOfSpace(error) ? "space" : error instanceof HomeStepError ? "start" : "account",
      );
    }
  }

  /** A Change the main computer aimed at this Mac starts without a question. */
  async #noticeChangeHere(): Promise<void> {
    const generation = this.#generation;
    const account = this.#listed?.account ?? null;
    const listed = this.#listedOurs();
    const transfer = listed?.transfer;
    const looks = this.#looks;
    if (!listed || transfer?.kind !== "change" || transfer.target?.kind !== "device") {
      // Not named yet, or over.
      if (looks) this.#lookSoon(looks.seen ? null : { ...looks, left: looks.left - 1 });
      return;
    }
    const runnerId = await this.#ports.device.runnerFor(listed.deploymentId);
    const here = account !== null && runnerId !== null && runnerId === transfer.target.deviceId;
    if (generation === this.#generation) this.#lookSoon(null);
    if (!here || (transfer.state !== "ready" && transfer.state !== "preparing")) return;
    await this.#begin(
      {
        deploymentId: listed.deploymentId,
        transferId: transfer.transferId,
        promoteRunnerId: runnerId,
        step: transfer.state === "ready" ? "fetching" : "copying",
      },
      account,
      generation,
    );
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
    this.#fence(record);
    this.#listed = { account: record.account, listed };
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

  /** Brings over what travels ahead for as long as the Change is prepared; then fetches the rest. */
  async #copy(copying: MoveRecord): Promise<void> {
    let record = copying;
    const open = this.#listedOurs()?.transfer;
    if (open?.transferId === record.transferId && open.state === "ready")
      return this.#advance(record, "fetching");
    let offer: TransferCopyOffer | null;
    try {
      offer = await this.#ports.account.copy(record.transferId, {
        claimantKey: record.claimantKey,
        deviceId: record.promoteRunnerId ?? "",
      });
    } catch (error) {
      const kind = classifyAccountFailure(error);
      if (kind === "sign-in") return this.#setProblem("sign-in");
      if (kind === "refused") return this.#stop(record);
      // An Account from before copies knows nothing of them.
      if (kind !== "not-found") throw error;
      offer = null;
    }
    this.#fence(record);
    this.#problem = null;
    this.#emit();
    if (offer && record.archiveId !== offer.archiveId)
      record = await this.#write({ ...record, archiveId: offer.archiveId });
    const outcome = offer && (await this.#receive(record, offer));
    if (outcome === "full")
      return this.#fail(new Error("This Mac has no room for what travels ahead."), "space");
    // Before anything pauses: the copying waits for the disk, and everybody goes on working.
    if (outcome === "away")
      return this.#fail(new Error("Agent home can't be reached; is its disk connected?"), "start");
    this.#retry = 0;
    if (outcome === "again") this.#again = true;
    // Nothing offered yet, everything here, or offered no longer: the Account says how it goes on.
    // With everything here the agents rest already, and the last of it comes in a moment.
    else if (outcome === "done") this.#lookWhileResting();
    else this.#schedule(this.#pollMilliseconds);
  }

  async #receive(record: MoveRecord, offer: TransferCopyOffer) {
    const copying = new AbortController();
    this.#copying = copying;
    try {
      return await this.#onHome(record, async () => {
        const outcome = await this.#ports.home.receive(
          offer,
          this.#ports.files.path(record.transferId, "arrived"),
          AbortSignal.any([copying.signal, this.#abort.signal]),
        );
        // Before a suspension that waits for this step goes on.
        if (outcome === "done") this.#allArrived = record.transferId;
        return outcome;
      });
    } catch (error) {
      this.#fence(record);
      // Stopped by the person: what the Account says about the move is read next.
      if (copying.signal.aborted) return "again";
      throw error;
    } finally {
      this.#copying = null;
    }
  }

  async #fetch(fetching: MoveRecord): Promise<void> {
    let record = fetching;
    let claim: TransferClaim;
    try {
      claim = await this.#ports.account.claim(record.transferId, {
        claimantKey: record.claimantKey,
        ...(record.promoteRunnerId ? { deviceId: record.promoteRunnerId } : {}),
        // This app downloads the archive from the old main computer itself.
        archive: "source",
      });
    } catch (error) {
      const kind = classifyAccountFailure(error);
      if (kind === "sign-in") return this.#setProblem("sign-in");
      // Refused before anything was adopted: this attempt's own files are all there is to remove.
      if (kind === "refused" || kind === "not-found") return this.#stop(record);
      throw error;
    }
    this.#fence(record);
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
    // The old main computer answers the download itself: while it is asleep or off the network
    // this throws, and the pass tries again later with the same claimant key, resuming the file.
    await files.download(
      record.transferId,
      { url: claim.archive.url, downloadToken: claim.archive.downloadToken },
      claim.archive.sizeBytes,
      this.#abort.signal,
    );
    await this.#advance({ ...record, fromEpoch: claim.fromEpoch }, "adopting");
  }

  async #adopt(record: MoveRecord): Promise<void> {
    const files = this.#ports.files;
    const name = this.#listedOurs()?.name ?? "Opensteer";
    try {
      await this.#onHome(record, () =>
        this.#ports.home.adopt({
          deploymentId: record.deploymentId,
          name,
          hostInstanceId: record.hostInstanceId,
          transferId: record.transferId,
          archivePath: files.path(record.transferId, "archive"),
          arrivedPath: files.path(record.transferId, "arrived"),
          dataKeyPath: files.path(record.transferId, "data-key"),
          completionTokenPath: files.path(record.transferId, "completion-token"),
          promoteRunnerId: record.promoteRunnerId,
          fromEpoch: record.fromEpoch!,
          kept: record.kept,
          connectGeneration: record.connectGeneration,
        }),
      );
    } catch (error) {
      if (error instanceof PassEnded) throw error;
      if (error instanceof MoveUpdateRequiredError) return this.#setProblem("update");
      if (error instanceof MoveArchiveRefusedError) return this.#refused(record);
      throw new HomeStepError(error);
    }
    await this.#advance(record, "starting");
  }

  /**
   * The archive arrived whole but didn't authenticate, so adopting it placed nothing. The archive
   * is downloaded again with a fresh claim, into a fresh Home. Written down first, in one record
   * write: the Home this try made is to be set aside and its files removed (`setAside`), and
   * the next try's Host instance. A crash anywhere after it finishes exactly that.
   */
  async #refused(record: MoveRecord): Promise<void> {
    this.#fence(record);
    await this.#write({
      ...record,
      step: "fetching",
      hostInstanceId: createId("hostInstance"),
      refusedDownloads: record.refusedDownloads + 1,
      setAside: record.hostInstanceId,
    });
    this.#again = true;
  }

  /**
   * Sets aside the Home a refused download was adopted into, puts back what it set aside, and
   * removes that download; then the move goes on. After `maxRefusedDownloads` in a row
   * the person is asked.
   */
  async #setAsideRefused(record: MoveRecord): Promise<void> {
    const { setAside, ...next } = record;
    await this.#onHome(record, () => this.#ports.home.park(setAside!));
    await this.#ports.files.removeDownload(record.transferId);
    this.#fence(record);
    await this.#write(next);
    this.#retry = 0;
    if (next.refusedDownloads >= maxRefusedDownloads) this.#setProblem("download");
    else {
      this.#problem = null;
      this.#emit();
      this.#again = true;
    }
    await this.#resumeHome(next);
  }

  /** This Mac's own Home runs again, now that the record no longer holds it. */
  async #resumeHome(record: MoveRecord | null): Promise<void> {
    try {
      await this.#onHome(record, () => this.#ports.home.resume());
    } catch (error) {
      if (error instanceof PassEnded) throw error;
      this.#ports.log?.("desktop.main-computer-move.resume-home-failed", error);
    }
  }

  async #finish(record: MoveRecord): Promise<void> {
    let state: Awaited<ReturnType<MoveHomePort["hostState"]>>;
    try {
      await this.#onHome(record, () => this.#ports.home.start(record.hostInstanceId));
      state = await this.#ports.home.hostState(record.hostInstanceId);
    } catch (error) {
      if (error instanceof PassEnded) throw error;
      throw new HomeStepError(error);
    }
    this.#fence(record);
    // The Host's own word that the Account turned it down: final.
    if (state === "superseded") return this.#stop(record);
    // Completion is the Account naming this Host; the next pass reads it.
    this.#problem = null;
    this.#lookWhileResting();
  }

  async #write(record: MoveRecord): Promise<MoveRecord> {
    this.#restingLooks = 0;
    await this.#ports.files.writeRecord(record);
    this.#record = record;
    return record;
  }

  async #advance(record: MoveRecord, step: MoveRecord["step"]): Promise<void> {
    this.#fence(record);
    await this.#write({ ...record, step });
    this.#problem = null;
    this.#retry = 0;
    this.#emit();
    this.#again = true;
  }

  async #completed(record: MoveRecord): Promise<void> {
    this.#fence(record);
    await this.#ports.files.removeAttempt(record.transferId);
    await this.#ports.files.writeRecord(null);
    this.#record = null;
    this.#problem = null;
    this.#retry = 0;
    // Opensteer runs here now, so what was said of an earlier move is no longer true.
    this.#notice = null;
    this.#emit();
    this.#ports.opened?.(record.deploymentId);
  }

  /**
   * The move is over without this Mac, on the Account's or the Host's word for this transfer:
   * set aside what this attempt made, and only that, and say so once. The adopted Home is never
   * deleted, only kept aside, and nothing happens while another account is signed in. Once a
   * Home was made, the stop is written down first (`setAside`): from then on it is final, and a
   * crash anywhere finishes it without asking anyone again. What it brought here goes only while an
   * Opensteer that has all of it is certainly at work; else it may be all that is left, and stays
   * until that is certain (`#clearLeft`).
   */
  async #stop(stopping: MoveRecord): Promise<void> {
    let record = stopping;
    if (this.#ours()?.transferId !== record.transferId) return;
    this.#fence(record);
    const madeHome = record.step === "adopting" || record.step === "starting";
    if (madeHome) {
      if (record.setAside === undefined)
        record = await this.#write({ ...record, setAside: record.hostInstanceId });
      const hostInstanceId = record.setAside!;
      await this.#onHome(record, () =>
        this.#ports.home.park(hostInstanceId, record.kept !== undefined),
      );
    }
    if (await this.#livesOnElsewhere(record)) await this.#removeBrought(record);
    else {
      await this.#ports.files.leave(record);
      this.#ports.log?.(
        "desktop.main-computer-move.files-kept",
        new Error(`What ${record.transferId} brought stays on this computer for now`),
      );
    }
    this.#fence(record);
    await this.#ports.files.writeRecord(null);
    this.#record = null;
    this.#problem = null;
    this.#retry = 0;
    // Of copying nothing was said here either.
    if (record.step !== "copying") this.#notice = { kind: "move-stopped" };
    this.#emit();
    if (madeHome) await this.#resumeHome(null);
  }

  async #removeBrought(record: MoveRecord): Promise<void> {
    // The folder with the note goes last: what a crash leaves is found again by it.
    if (record.archiveId) await this.#ports.home.forgetArrived(record.archiveId);
    await this.#ports.files.removeAttempt(record.transferId);
  }

  /** Looks again at what ended moves of this account left here, and removes what may go by now. */
  async #clearLeft(): Promise<void> {
    const generation = this.#generation;
    try {
      for (const record of await this.#ports.files.left()) {
        if (!this.#stillFor(record.account, generation)) continue;
        if ((await this.#livesOnElsewhere(record)) && this.#stillFor(record.account, generation))
          await this.#removeBrought(record);
      }
    } catch (error) {
      this.#ports.log?.("desktop.main-computer-move.files-kept", error);
    }
  }

  /**
   * The move of another account than the one signed in. Before it adopts anything it is over here:
   * its Opensteer is where it was, and a move of this account may begin. From then on only its own
   * account can say how it ended, so it is left exactly as it is, and nothing is asked about it.
   */
  async #leaveOthers(record: MoveRecord): Promise<void> {
    // Nobody signed in, or not known yet who, says nothing.
    if (!this.#ports.account.identity()) return;
    if (record.step !== "copying" && record.step !== "fetching") return;
    if (record.setAside !== undefined) return;
    await this.#ports.files.leave(record);
    await this.#ports.files.writeRecord(null);
    this.#record = null;
    this.#problem = null;
    this.#resetRetry();
    this.#emit();
    this.#again = true;
  }

  /**
   * Whether the Account says that this very transfer is over and that its Opensteer's main computer,
   * another than this Mac, has just been seen. That it can't be asked, or doesn't know the transfer,
   * says nothing.
   */
  async #livesOnElsewhere(record: MoveRecord): Promise<boolean> {
    try {
      const { state } = await this.#ports.account.transfer(record.transferId);
      const listed = await this.#ports.account.read();
      return (
        (state === "cancelled" || state === "completed") && this.#atWorkElsewhere(record, listed)
      );
    } catch {
      return false;
    }
  }

  /** Whether that Opensteer's main computer is another than this Mac, and has just been seen. */
  #atWorkElsewhere(record: MoveRecord, listed: ListedOpensteer | null): boolean {
    const seen = Date.parse(listed?.mainComputer?.lastSeenAt ?? "");
    return (
      listed?.deploymentId === record.deploymentId &&
      listed.activeHostInstanceId !== record.hostInstanceId &&
      !listed.leaseExpired &&
      Math.abs(this.#now() - seen) < justSeenMilliseconds
    );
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
    this.#schedule(this.#retry);
  }

  #resetRetry(): void {
    this.#retry = 0;
    this.#cancelTimer?.();
    this.#cancelTimer = null;
  }

  /** The agents rest and everybody waits for the next look: every second, for a minute. */
  #lookWhileResting(): void {
    this.#restingLooks += 1;
    this.#schedule(Math.min(this.#pollMilliseconds, this.#restingLooks > 60 ? Infinity : 1_000));
  }

  #schedule(ms: number): void {
    this.#cancelTimer?.();
    this.#cancelTimer = this.#setTimer(() => {
      this.#cancelTimer = null;
      void this.nudge();
    }, ms);
  }

  // Whose move this is can change even while a retry is waiting or a pass is suspended.
  #changed(): void {
    this.#emit();
    void this.nudge();
  }

  #emit(): void {
    for (const listener of new Set(this.#listeners)) listener();
  }
}
