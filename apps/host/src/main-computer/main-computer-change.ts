import { isDeepStrictEqual } from "node:util";
import {
  transferCopyNames,
  type ArchiveManifestSummary,
  type HostTransferArchiveRequest,
  type TransferTarget,
  type TransferView,
  type WaitingCloudComputer,
} from "@opensteer/control-plane-protocol/main-computer";
import {
  OpensteerError,
  raisedBeforeEffect,
  opensteerMovedReason,
  type DeploymentId,
  type HostInstanceId,
} from "@opensteer/core";
import {
  mainComputerStanding,
  mainComputerStatus,
  type MainComputerChangeStep,
  type MainComputerRow,
} from "@opensteer/database";
import type { Command } from "@opensteer/protocol/command-table";
import { mainComputerDevices, type MainComputerStatus } from "@opensteer/protocol/personal-sync";
import { MutationQueue } from "@opensteer/shared/mutationQueue";
import type { MachineSummary } from "@opensteer/protocol";
import type { DeviceRemovalNotice } from "../administration/device-removal.js";
import { AccountRequestError } from "../access/account-directory-client.js";
import type { CopyPause } from "./spare-network.js";
import type { MoveCopies, MoveCopyOffer } from "./move-copies.js";
import { AccountRetry } from "../access/account-retry.js";
import {
  accountUnavailable,
  MainComputerAccountError,
  type MainComputerAccount,
} from "./main-computer-account-client.js";
import type { MainComputerState } from "./main-computer-state.js";
import { SealStillInFlight, type MainComputerSeal } from "./seal.js";
import { TimeLeft } from "./time-left.js";
import {
  newTransferArchiveSecrets,
  writeFailureLasts,
  type TransferArchiveWritten,
} from "./transfer-archive.js";

/** Where the person asked to move Opensteer, as the command names it. */
export type MainComputerChangeTarget = Extract<
  Command,
  { type: "mainComputer.change.start" }
>["target"];

export interface MainComputerChangePorts {
  readonly state: Pick<
    MainComputerState,
    "read" | "epoch" | "writeChange" | "recordDeclinedCloudComputer" | "recordWaitingCloudComputer"
  >;
  readonly account: Pick<
    MainComputerAccount,
    "beginTransfer" | "offerTransferCopy" | "attachTransferArchive" | "cancelTransfer"
  >;
  readonly seal: Pick<MainComputerSeal, "seal" | "unseal">;
  /** The move's sealed archive, in its private file on this computer (`transfer-archive.ts`). */
  readonly archive: {
    write(input: {
      readonly transferId: string;
      readonly archiveId: string;
      readonly dataKey: Buffer;
      /** The copies brought the files: the archive carries what is left. */
      readonly copied?: boolean;
      readonly onProgress?: (bytes: number) => void;
      readonly signal?: AbortSignal;
    }): Promise<TransferArchiveWritten>;
    remove(transferId: string): Promise<void>;
  };
  /** The files that travel before the Home seals (`move-copies.ts`); absent, all go in the archive. */
  readonly copies?: Pick<
    MoveCopies,
    | "agentHome"
    | "asked"
    | "asks"
    | "begin"
    | "caughtUp"
    | "completed"
    | "confirmed"
    | "fraction"
    | "reach"
    | "sameName"
    | "tooOld"
  >;
  readonly deploymentId: DeploymentId;
  readonly hostInstanceId: HostInstanceId;
  /**
   * The Account's name for the target, refused as the person reads it when it cannot be one:
   * not a Mac of this Opensteer, removed, or this very computer.
   */
  readonly resolveTarget: (target: MainComputerChangeTarget) => Promise<TransferTarget>;
  /**
   * Whether a move's target is one of this Opensteer's devices no longer: signed out there, or
   * removed here. It could take over nothing.
   */
  readonly targetGone: (target: TransferTarget) => Promise<boolean>;
  /** Roughly how many bytes the move's archive takes, for its progress; null when unknown. */
  readonly estimateBytes?: () => Promise<number | null>;
  /** A reason to defer a background copy, never a move the person started. */
  readonly copyPause?: () => Promise<CopyPause | null>;
  /** Asks the Account for the lease now: its answer says whether the transfer is still open. */
  readonly renewLease: () => Promise<void>;
  readonly onError?: (error: unknown) => void;
  readonly retry?: AccountRetry;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
}

/** The move as recorded on the main computer's row, so a restart resumes it where it was. */
interface StoredChange {
  readonly step: MainComputerChangeStep;
  readonly target: TransferTarget;
  readonly transferId: string | null;
  /** When the Account's transfer id was recorded: a lease asked for before it cannot end it. */
  readonly transferRecordedAt: string | null;
  /**
   * Made before anything travels and kept until the move ends, so writing the archive again after
   * a restart makes the same one: the archive's id, the key it and its copies are sealed with
   * (base64) and the token the other computer downloads them with.
   */
  readonly archiveId?: string;
  readonly dataKey?: string;
  readonly downloadToken?: string;
  /** Whether the files travelled as copies while everybody worked; each pause decides anew. */
  readonly copied?: boolean;
  /** How many times writing the archive began; it ends the move once it has failed too often. */
  readonly writeAttempts?: number;
  /** The written archive, as the Account is told of it. */
  readonly sizeBytes?: number;
  readonly manifest?: ArchiveManifestSummary;
  readonly fraction: number;
  /** About how many minutes the files still take, while that is measured (`TimeLeft`). */
  readonly minutesLeft?: number | undefined;
  /** The other Mac asks for nothing, or no longer: its person has to do something there. */
  readonly waitsForTarget?: true | undefined;
  /** When it was pressed, or its copying ahead began. Its name too: Stop says which one it ends. */
  readonly startedAt: string;
  /** Since when the agents stand still for this move: the files may have travelled for hours before. */
  readonly pausedSince?: string;
  /** The Account already said the transfer is not open: unsealing needs no cancel there. */
  readonly ended?: true;
  /**
   * How far files have come that go ahead to a Cloud Computer nobody has moved to yet
   * (`copyAhead`). Once it has them, "copied": both computers rest until the person starts the move.
   * Its `step` is "waiting" all the while: a Home from before this only waits then, where it would
   * finish a move that was "copying" without anybody having asked for one.
   */
  readonly ahead?: "beginning" | "copying" | "copied";
  readonly waitingFor?: CopyPause | null;
  /** An earlier app dismissed the notice for this copy. */
  readonly dismissed?: true;
  /** Ended because this computer could not write the archive, or the Account would not take it. */
  readonly failure?: "disk-full" | "write-failed" | "archive-refused";
  /** With it: the Cloud Computer said that its Opensteer is older than this one's data. */
  readonly cloudComputerIsOlder?: true;
  /** With it: the other computer asked for nothing for a day. */
  readonly targetSilent?: true;
  /** With it: the other computer is no device of this Opensteer any more. */
  readonly targetGone?: true;
  /** With it: two files or folders in Agent home whose names are one on the other computer. */
  readonly sameName?: readonly [string, string];
}

/** The step a move is at, and as such the one of files that go ahead. */
function stepOf(change: StoredChange): MainComputerChangeStep | "copied" {
  return change.step === "waiting" && change.ahead ? change.ahead : change.step;
}

/** The seal a copy ends under: only once nothing here is under way any more. */
function moveSeal(row: MainComputerRow | undefined): string | null {
  const step = (row?.change as StoredChange | null | undefined)?.step;
  return row?.sealedAt && (step === "backing-up" || step === "attaching" || step === "waiting")
    ? row.sealedAt.toISOString()
    : null;
}

/**
 * What `registerMoveCopies` serves for `transferId`, read from the main computer's row: only the
 * move under way here, from its offer until it ends, never once Opensteer moved.
 */
export function offeredMoveCopies(
  row: MainComputerRow | undefined,
  transferId: string,
): MoveCopyOffer | null {
  if (!row || row.supersededEpoch !== null) return null;
  const change = row.change as StoredChange | null;
  if (
    change?.transferId !== transferId ||
    change.step === "cancelling" ||
    change.waitingFor ||
    // Not of files that are all there: whoever still asks ends, and is offered them again once the
    // person starts the move.
    !(stepOf(change) === "copying" || change.copied) ||
    !change.archiveId ||
    !change.dataKey ||
    !change.downloadToken
  )
    return null;
  return {
    transferId,
    archiveId: change.archiveId,
    dataKey: change.dataKey,
    downloadToken: change.downloadToken,
    seal: moveSeal(row),
    ...(change.ahead ? { ahead: true as const } : {}),
  };
}

const progressEveryMs = 1_000;
/**
 * How long each of a Cloud Computer's machines has to ask for its first part. One is only made once
 * the copies are offered; nobody waits for it, so there is plenty. A Mac has all the time there is:
 * it may sleep, or its person has yet to sign in there.
 */
const firstPartsAskedMs = 15 * 60_000;
/** A Mac that can asks for its first part within seconds of the press. */
const macAsksMs = 10_000;
/** One part of the files may take a slow line minutes. A Mac silent for longer sleeps, or can't ask. */
const macSilentMs = 15 * 60_000;
/** Whoever asks for nothing for a day is gone. A night's sleep ends no move. */
const targetGoneMs = 24 * 60 * 60_000;
/**
 * How long agents may stay paused for the last of the copies. Then they go on, the copying too, and
 * the pause is tried again.
 */
const lastCopiesMs = 5 * 60_000;
/** How long what was under way may take to end in a pause. What doesn't by then never does. */
const sealWithinMs = 5 * 60_000;
/**
 * How long agents may stand still for a move at all, however far it is: then it ends, and they go on
 * here. A database of 1.7 GB takes two minutes at 100 Mbit/s and 25 at 2 Mbit/s. Ending it is always
 * safe: whether it ended or the other computer took over is one row at the Account.
 */
const pausedAtMostMs = 30 * 60_000;
/**
 * How often writing the archive may fail for a reason that may pass before the move ends: never
 * sealed for good.
 */
const writeAttemptsBeforeEnding = 5;

/** Why the move ended, as the person reads it in this Home's log. */
function couldNotWriteArchive(failure: "disk-full" | "write-failed", cause: unknown) {
  return new OpensteerError({
    code: "conflict",
    message:
      failure === "disk-full"
        ? "This computer's disk is full, so Opensteer couldn't get ready to move and stays here. Free up space and start the move again."
        : "Opensteer couldn't write its copy for the move on this computer, so it stays here. Start the move again.",
    retryable: false,
    cause,
  });
}

/**
 * The Account refused the archive in a way asking again cannot change while the transfer is open:
 * a request it cannot accept (400), or the transfer is already `ready` with an archive sealed by
 * another key (409 `main-computer-transfer-not-ready`). The same 409 also answers a transfer that
 * is over; the lease's answer, applied first, ends the move for that.
 */
function archiveRefusalLasts(error: unknown): boolean {
  if (!(error instanceof AccountRequestError)) return false;
  if (error.status === 400) return true;
  return (
    error instanceof MainComputerAccountError &&
    error.refusal === "main-computer-transfer-not-ready"
  );
}

/** Why the move ended, as the person reads it in this Home's log. */
function staysHere(why: string, cause?: unknown) {
  return new OpensteerError({
    code: "conflict",
    message: `${why}, so Opensteer stays here. Start the move again.`,
    retryable: false,
    ...(cause === undefined ? {} : { cause }),
  });
}

/** Why the move ended, as the person reads it in this Home's log. */
function accountRefusedArchive(cause: unknown) {
  return new OpensteerError({
    code: "conflict",
    message:
      "Your Opensteer account couldn't take this computer's copy for the move, so Opensteer stays here. Start the move again.",
    retryable: false,
    cause,
  });
}

/** Recheck the preview before starting a move. The store still verifies ownership. */
export function requireReadyMoveDevice(
  machines: readonly MachineSummary[],
  deviceId: string,
  /** Whether its Opensteer brings the files over ahead: all of them in the pause takes too long. */
  takesCopies: boolean,
): void {
  const listed = mainComputerDevices(machines).find(
    (device) => device.deviceId === deviceId,
  )?.state;
  const state = listed === "ready" && !takesCopies ? "update" : listed;
  if (state === "ready") return;
  if (!state) throw raisedBeforeEffect(refused("Choose another computer in Devices."));
  const reasons = {
    asleep: ["device-asleep", "Wake this computer and try again."],
    away: ["device-offline", "Open Opensteer on this computer and try again."],
    update: ["device-needs-update", "Update Opensteer on this computer and try again."],
  } as const;
  const [reason, message] = reasons[state];
  throw raisedBeforeEffect(new OpensteerError({ code: "conflict", reason, message }));
}

function refused(message: string, retryable = false): OpensteerError {
  return new OpensteerError({ code: "conflict", message, retryable });
}

/** The answer a moved Host gives every request: the app finds Opensteer where it is now. */
function movedAway(): OpensteerError {
  return new OpensteerError({
    code: "conflict",
    reason: opensteerMovedReason,
    message: "Opensteer moved to another computer.",
    retryable: false,
  });
}

/** The Account did not confirm the move ended: the change waiting on it is not made. */
function couldNotStopTheMove(cause?: unknown): OpensteerError {
  return new OpensteerError({
    code: "timeout",
    message: "Couldn't reach Opensteer to stop the move. Try again in a moment.",
    retryable: true,
    ...(cause === undefined ? {} : { cause }),
  });
}

/**
 * Moving Opensteer to another main computer, on the computer it moves from. Each step is recorded
 * before the next begins, and a restart resumes from the recorded step: begin the transfer at the
 * Account; to a Cloud Computer, let it copy the files while everybody works; seal; write one quiesced
 * archive to a private file here, tell the Account it is ready
 * (with the key and the download token the other computer needs), then wait for the other
 * computer to download and adopt it (its adoption arrives as `superseded` through the lease). An
 * archive that cannot be written, or that the Account refuses for good, ends the move as a cancel
 * does. Cancelling, or the Account
 * reporting the transfer cancelled, unseals only once the Account confirms it: an unreachable
 * Account or a refused cancel keeps Opensteer sealed, never unsealed on a guess.
 */
export class MainComputerChange {
  readonly #ports: MainComputerChangePorts;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #now: () => number;
  readonly #retry: AccountRetry;
  #driving: Promise<void> | undefined;
  #again = false;
  #closed = false;
  #step: AbortController | undefined;
  #wakeSleep: (() => void) | undefined;
  #serial: Promise<unknown> = Promise.resolve();
  /**
   * Beginning and ending a move at the Account, one after another. Whoever's turn it is reads what
   * is recorded then: a move that is over is neither begun nor ended any more.
   */
  readonly #atAccount = new MutationQueue();
  /** Each move has its own start, even when the caller supplied no idempotency key. */
  #startedBy: { readonly press: string | undefined } | undefined;
  /** For tests: how many failed attempts the next `idle()` lets through before it returns. */
  #failedAttempts = 0;

  constructor(ports: MainComputerChangePorts) {
    this.#ports = ports;
    this.#sleep =
      ports.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms).unref()));
    this.#now = ports.now ?? Date.now;
    this.#retry = ports.retry ?? new AccountRetry();
  }

  /** At boot: carries on a move a restart interrupted. */
  async resume(): Promise<void> {
    if (await this.#read()) this.#kick();
  }

  close(): void {
    this.#closed = true;
    this.#step?.abort(new Error("Opensteer is stopping"));
    this.#wakeSleep?.();
  }

  async start(target: MainComputerChangeTarget, press?: string): Promise<MainComputerStatus> {
    // What goes ahead to another computer, or was just stopped, ends first. It is stopped in the
    // same turn that saw it, so no other window's move can take its place meanwhile. If the Account
    // cannot say that it ended, the press may be sent again.
    for (let stopped = false; ; stopped = true) {
      const next = await this.#exclusive(async () => {
        const row = await this.#ports.state.read();
        if (!row)
          throw refused("Moving Opensteer needs it to be signed in to an Opensteer account.");
        const standing = mainComputerStanding(row, new Date(this.#now()));
        if (standing === "moved") throw refused("Opensteer already moved to another computer.");
        const change = row.change as StoredChange | null;
        const ahead = change?.ahead ? change : null;
        if ((change && !ahead) || standing === "moving")
          throw refused("Opensteer is already moving to another computer.");
        if (standing === "waiting-to-confirm")
          throw refused(
            "Opensteer needs to reach your Opensteer account before it can move. Try again once it does.",
            true,
          );
        if (press !== undefined && press === this.#startedBy?.press)
          throw refused("This move has ended. Start it again if you still want it.");
        if (ahead && ahead.step !== "cancelling" && isDeepStrictEqual(ahead.target, target)) {
          // From here on it is an ordinary move, most of whose files are there already.
          const { ahead: at, waitingFor: _waitingFor, ...move } = ahead;
          await this.#ports.state.writeChange({
            ...move,
            step: at === "beginning" ? "beginning" : "copying",
            startedAt: new Date(this.#now()).toISOString(),
          });
          this.#interrupt();
        } else {
          // Refused, it takes nothing away: what goes ahead ends only for a move that can start.
          const to = await this.#ports.resolveTarget(target);
          if (ahead && stopped) throw couldNotStopTheMove();
          if (ahead) return { copy: await this.#stopping(ahead) };
          await this.#beginMove(to);
        }
        this.#startedBy = { press };
        return { status: mainComputerStatus(await this.#ports.state.read())! };
      });
      if (next.status) return next.status;
      await this.#untilStopped(next.copy);
    }
  }

  /** Only the Account can say which purchase included a copy. Stop survives a late answer. */
  async offer(computer: WaitingCloudComputer | null): Promise<void> {
    await this.#exclusive(async () => {
      await this.#ports.state.recordWaitingCloudComputer(computer?.computerId ?? null);
      if (!computer?.copyAhead || !this.#ports.copies || this.#closed) return;
      const row = await this.#ports.state.read();
      if (
        !row ||
        row.change ||
        row.declinedCloudComputerIds.includes(computer.computerId) ||
        mainComputerStanding(row, new Date(this.#now())) !== "ok"
      )
        return;
      await this.#beginMove(
        await this.#ports.resolveTarget({
          kind: "cloud-computer",
          computerId: computer.computerId,
        }),
        { step: "waiting", ahead: "beginning" },
      );
    });
  }

  async #beginMove(
    target: TransferTarget,
    at: Pick<StoredChange, "step" | "ahead"> = { step: "beginning" },
  ): Promise<void> {
    const change: StoredChange = {
      ...at,
      target,
      transferId: null,
      transferRecordedAt: null,
      fraction: 0,
      startedAt: new Date(this.#now()).toISOString(),
    };
    await this.#ports.state.writeChange({ ...change });
    this.#kick();
  }

  /** Dismissing the notice leaves any preparation alone. Stop is in Devices. */
  async notNow(computerId: string): Promise<MainComputerStatus> {
    return this.#exclusive(async () => {
      const change = await this.#read();
      if (
        change?.ahead &&
        change.target.kind === "cloud-computer" &&
        change.target.computerId === computerId
      )
        await this.#ports.state.writeChange({ ...change, dismissed: true });
      else await this.#ports.state.recordDeclinedCloudComputer(computerId);
      return mainComputerStatus(await this.#ports.state.read())!;
    });
  }

  /** Ends the move or the copying that began at `startedAt`; without it, from older apps, any. */
  async cancel(startedAt?: string): Promise<MainComputerStatus> {
    return this.#exclusive(async () => {
      const change = await this.#read();
      if (startedAt !== undefined && change && change.startedAt !== startedAt)
        throw refused("What you stopped has already ended.");
      if (!change) {
        const row = await this.#ports.state.read();
        if (row && mainComputerStanding(row, new Date(this.#now())) === "moved")
          throw refused("Opensteer already moved to another computer.");
        throw refused("Opensteer isn't moving to another computer.");
      }
      if (change.target.kind === "cloud-computer") {
        await this.#ports.state.recordDeclinedCloudComputer(change.target.computerId);
      }
      if (change.step !== "cancelling")
        await this.#ports.state.writeChange({ ...change, step: "cancelling" });
      this.#interrupt();
      return mainComputerStatus(await this.#ports.state.read())!;
    });
  }

  /**
   * The person took authority away while this Home is sealed, so the snapshot no longer matches
   * it: the move ends as a cancel does, and this resolves only once the Account confirmed it ended
   * and this Home unsealed. Then the change may apply here, and the snapshot the other computer
   * adopts can never undo it. If the move already completed, this Home is no longer the main
   * computer: the change is refused as a moved Host refuses everything, so it is made again where
   * Opensteer is now. If the Account cannot say, the change is refused retryably; the move stays
   * cancelling, and the driver keeps asking. The move is the person's to start again.
   */
  async stopForNarrowing(): Promise<DeviceRemovalNotice | undefined> {
    const { change, start } = await this.#exclusive(async () => {
      const current = await this.#read();
      if (current) await this.#stopping(current);
      return { change: current, start: this.#startedBy };
    });
    await this.#untilStopped(change);
    if (!change?.pausedSince || change.step === "cancelling" || change.target.kind !== "device")
      return;

    // The device leaves only after the Account confirms the stop. The sign-out never waits
    // for its notice, and a later switch owns its own outcome even if it has already ended.
    const { deviceId } = change.target;
    return (removed) => {
      if (!removed.some((id) => id === deviceId)) return;
      void this.#exclusive(async () => {
        if (this.#startedBy !== start || this.#closed) return;
        const row = await this.#ports.state.read();
        if (!row || row.change || row.stayed || row.supersededEpoch !== null) return;
        await this.#ports.state.writeChange(null, {
          reason: "write-failed",
          targetGone: true,
          at: new Date(this.#now()).toISOString(),
        });
      }).catch((error: unknown) => this.#ports.onError?.(error));
    };
  }

  /** In the caller's turn. */
  async #stopping(current: StoredChange): Promise<StoredChange> {
    if (current.step === "cancelling") return current;
    const cancelling: StoredChange = { ...current, step: "cancelling" };
    await this.#ports.state.writeChange({ ...cancelling });
    this.#interrupt();
    return cancelling;
  }

  async #untilStopped(change: StoredChange | null): Promise<void> {
    let failure: unknown;
    if (change) {
      try {
        await this.#cancelAtAccount();
      } catch (error) {
        failure = error;
        // A refused cancel renewed the lease; its answer (superseded, or the transfer ended) is
        // recorded once the `onTransfer` it queued has run.
        await this.#serial;
        if ((await this.#read())?.ended) await this.#cancelAtAccount().catch(() => undefined);
      }
    }
    if (await this.#moved()) throw movedAway();
    // Still sealed for the move it asked to stop: the Account did not confirm it ended. (A new
    // move sealed since then waits for the change that is about to apply: it is counted.)
    const row = await this.#ports.state.read();
    if (row?.sealedAt && (!change || row.sealedTransferId === change.transferId))
      throw couldNotStopTheMove(failure);
  }

  async #moved(): Promise<boolean> {
    const row = await this.#ports.state.read();
    return row !== undefined && mainComputerStanding(row, new Date(this.#now())) === "moved";
  }

  /**
   * What a renewed lease said about the open transfer. Ours cancelled, or no longer the open one
   * in an answer asked for after it was recorded, ends the move: the step that unseals runs in turn.
   * So does an open one that has kept the agents waiting for too long (`pausedAtMostMs`).
   *
   * One that is still being prepared and that nobody here knows is from before a restore: a move is
   * recorded here before the Account hears of it. It is ended, or it would keep every other out.
   */
  onTransfer(transfer: TransferView | null, sentAt: Date): void {
    void this.#exclusive(async () => {
      const row = await this.#ports.state.read();
      const change = (row?.change as StoredChange | null | undefined) ?? null;
      if (
        row &&
        !change &&
        transfer?.kind === "change" &&
        transfer.state === "preparing" &&
        mainComputerStanding(row, new Date(this.#now())) === "ok"
      ) {
        await this.#ports.account.cancelTransfer(transfer.transferId);
        void this.#ports.renewLease().catch(() => undefined);
        return;
      }
      if (!change?.transferId || !change.transferRecordedAt || change.ended) return;
      const ours = transfer?.transferId === change.transferId;
      const ended = ours
        ? transfer.state === "cancelled"
        : sentAt.getTime() > Date.parse(change.transferRecordedAt);
      const late =
        !["beginning", "copying", "cancelling"].includes(change.step) &&
        change.pausedSince !== undefined &&
        this.#now() - Date.parse(change.pausedSince) > pausedAtMostMs;
      if (!ended && !late) return;
      if (!ended) this.#ports.onError?.(staysHere("The other computer took too long to take over"));
      await this.#ports.state.writeChange({
        ...change,
        step: "cancelling",
        ...(ended ? { ended: true } : { failure: "write-failed" }),
      });
      this.#interrupt();
    }).catch((error: unknown) => this.#ports.onError?.(error));
  }

  /**
   * Resolves once the move rests: waiting for the other computer, ended, or (with `attempts`)
   * after that many failed attempts. For tests and shutdown.
   */
  async idle(options: { readonly attempts?: number } = {}): Promise<void> {
    const limit = options.attempts;
    const failedAtStart = this.#failedAttempts;
    for (;;) {
      await this.#serial;
      const driving = this.#driving;
      if (!driving) return;
      if (limit !== undefined) {
        await Promise.race([driving, this.#untilFailures(failedAtStart + limit)]);
        if (this.#failedAttempts >= failedAtStart + limit) return;
      } else await driving;
    }
  }

  #untilFailures(count: number): Promise<void> {
    return new Promise((resolve) => {
      const check = () => {
        if (this.#failedAttempts >= count || !this.#driving) resolve();
        else setImmediate(check);
      };
      check();
    });
  }

  #exclusive<T>(work: () => Promise<T>): Promise<T> {
    const run = this.#serial.then(work, work);
    this.#serial = run.catch(() => undefined);
    return run;
  }

  async #read(): Promise<StoredChange | null> {
    const row = await this.#ports.state.read();
    return (row?.change as StoredChange | null | undefined) ?? null;
  }

  #interrupt(): void {
    this.#step?.abort(new Error("The move was cancelled"));
    this.#kick();
  }

  #kick(): void {
    if (this.#closed) return;
    if (this.#driving) {
      this.#again = true;
      this.#wakeSleep?.();
      return;
    }
    this.#driving = this.#drive().finally(() => {
      this.#driving = undefined;
      if (this.#again) {
        this.#again = false;
        this.#kick();
      }
    });
  }

  async #drive(): Promise<void> {
    for (;;) {
      if (this.#closed) return;
      this.#again = false;
      // Before the record is read: a Stop that is recorded right after that ends the step too.
      const controller = new AbortController();
      this.#step = controller;
      try {
        const change = await this.#read().catch(() => undefined);
        if (change === undefined) throw new Error("The main computer's record could not be read");
        if (change === null || ["waiting", "copied"].includes(stepOf(change))) return;
        await this.#advance(change, controller.signal);
        this.#retry.succeeded();
      } catch (error) {
        if (this.#closed) return;
        if (controller.signal.aborted) continue;
        this.#failedAttempts += 1;
        const { waitMs, report } = this.#retry.failed(error);
        if (report) this.#ports.onError?.(error);
        await this.#pause(waitMs);
      } finally {
        this.#step = undefined;
      }
    }
  }

  async #pause(ms: number): Promise<void> {
    if (this.#again) {
      // Heard once. A step that waits here again and again would otherwise never wait any more.
      this.#again = false;
      return;
    }
    await Promise.race([
      this.#sleep(ms),
      new Promise<void>((resolve) => {
        this.#wakeSleep = resolve;
      }),
    ]);
    this.#wakeSleep = undefined;
  }

  /** Records the next step, unless the move was cancelled or ended meanwhile. */
  async #transition(from: StoredChange, next: Partial<StoredChange>): Promise<void> {
    await this.#exclusive(async () => {
      const current = await this.#read();
      if (!current || current.step !== from.step || current.transferId !== from.transferId) return;
      // The person started the move meanwhile: what was decided for files going ahead is over.
      if (current.ahead !== from.ahead) return;
      await this.#ports.state.writeChange({ ...current, ...next });
    });
  }

  async #advance(change: StoredChange, signal: AbortSignal): Promise<void> {
    // An ordinary move can put everything in the final archive. Preparation must never seal,
    // including when a restart no longer has the service that copies files.
    if (change.ahead && !this.#ports.copies && change.step !== "cancelling") {
      await this.#endAfterFailure(change, "write-failed");
      return;
    }
    switch (stepOf(change)) {
      case "beginning":
        return this.#atAccount.run(() => this.#begin(signal));
      case "copying": {
        // A pause that took too long, cut off on the way back to work.
        await this.#ports.seal.unseal(change.transferId!);
        const { archiveId, dataKey, downloadToken } = change;
        const offer = {
          archiveId: archiveId!,
          dataKey: dataKey!,
          downloadToken: downloadToken!,
          agentHome: await this.#ports.copies!.agentHome(),
        };
        const offerCopy = async (resting: boolean) => {
          try {
            await this.#ports.account.offerTransferCopy(
              change.transferId!,
              resting ? { ...offer, resting: true } : offer,
            );
            return true;
          } catch (error) {
            if (accountUnavailable(error)) throw error;
            // An older Account may not know how to rest. Never keep a receiver running for days.
            await this.#ports.renewLease().catch(() => undefined);
            this.#ports.onError?.(
              staysHere("Your Opensteer account didn't pass on the copies", error),
            );
            await this.#endAfterFailure(change, "write-failed");
            return false;
          }
        };
        let hold = change.ahead && (await this.#ports.copyPause?.());
        if (hold) {
          if (change.waitingFor !== hold) await this.#transition(change, { waitingFor: hold });
          if (!(await offerCopy(true))) return;
          while (hold) {
            signal.throwIfAborted();
            await this.#pause(15_000);
            signal.throwIfAborted();
            const next = await this.#ports.copyPause!();
            if (next !== hold) await this.#transition(change, { waitingFor: next });
            hold = next;
          }
        } else if (change.waitingFor) await this.#transition(change, { waitingFor: null });
        signal.throwIfAborted();
        if (!(await offerCopy(false))) return;
        const copied = await this.#untilCopied(change, signal);
        if (copied === "pause") return;
        if (copied !== "copied") {
          // Nothing paused yet, and nothing does: all of it in the archive would keep the agents
          // waiting for as long as it travels, for a computer that may not work at all.
          const same = this.#ports.copies!.sameName(change.transferId!);
          this.#ports.onError?.(
            staysHere(
              copied === "too-old"
                ? "Your Cloud Computer has an older Opensteer, which can't read this one's data"
                : copied === "gone"
                  ? "The other computer is no device of this Opensteer any more"
                  : copied === "silent"
                    ? "The other computer has asked for nothing for a day"
                    : copied === "same-name"
                      ? `Two names in ${same?.copy === "host" ? "Opensteer's own files" : "Agent home"} are one name on the other computer`
                      : "Your Cloud Computer never fetched Opensteer's files",
            ),
          );
          await this.#endAfterFailure(change, "write-failed", {
            ...(copied === "too-old" && change.target.kind === "cloud-computer"
              ? { cloudComputerIsOlder: true }
              : {}),
            ...(copied === "gone" ? { targetGone: true } : {}),
            ...(copied === "silent" ? { targetSilent: true } : {}),
            // Nobody can rename one of Opensteer's own.
            ...(copied === "same-name" && same?.copy === "agent-home" && same.paths
              ? { sameName: same.paths }
              : {}),
          });
          return;
        }
        if (change.ahead) {
          // The Cloud Computer may sleep, and nothing looks over the files here any more.
          if (!(await offerCopy(true))) return;
          await this.#transition(change, { ahead: "copied", fraction: 1 });
          return;
        }
        await this.#transition(change, {
          step: "sealing",
          fraction: 0,
          copied: true,
          pausedSince: new Date(this.#now()).toISOString(),
        });
        return;
      }
      case "sealing":
        try {
          await this.#ports.seal.seal(change.transferId!, signal);
        } catch (error) {
          const since = Date.parse(change.pausedSince ?? change.startedAt);
          if (!(error instanceof SealStillInFlight) || this.#now() - since < sealWithinMs)
            throw error;
          // Its cause names what never ended. Everybody goes on; nothing left this computer.
          this.#ports.onError?.(staysHere("Something here never finished", error));
          await this.#endAfterFailure(change, "write-failed");
          return;
        }
        // It may have gone since the last look. From here on, going ends the move by itself: it
        // takes authority away, which a sealed Home does only once it moves no more.
        if (await this.#ports.targetGone(change.target)) {
          this.#ports.onError?.(
            staysHere("The other computer is no device of this Opensteer any more"),
          );
          await this.#endAfterFailure(change, "write-failed", { targetGone: true });
          return;
        }
        await this.#transition(change, {
          step: "backing-up",
          fraction: 0,
          ...(change.dataKey ? {} : newTransferArchiveSecrets()),
        });
        return;
      case "backing-up": {
        const { archiveId, dataKey, downloadToken } = change;
        if (!archiveId || !dataKey || !downloadToken) {
          // Recorded by a release that kept its archive with the Account.
          await this.#transition(change, newTransferArchiveSecrets());
          return;
        }
        const attempts = (change.writeAttempts ?? 0) + 1;
        await this.#transition(change, { writeAttempts: attempts });
        const estimate = await this.#ports.estimateBytes?.().catch(() => null);
        let reported = change.fraction;
        let reportedAt = 0;
        const key = Buffer.from(dataKey, "base64");
        let written: TransferArchiveWritten;
        const writing = new AbortController();
        const stopWriting = () => writing.abort(signal.reason);
        signal.addEventListener("abort", stopWriting, { once: true });
        // The last of the copies and the database travel side by side. If the copies take too long,
        // everybody goes on working at once: the database is not waited for either.
        let tooLong = false;
        const copied = change.copied
          ? this.#untilCompleted(change.transferId!, writing.signal)
          : Promise.resolve(true);
        copied.then(
          (completed) => {
            tooLong = !completed;
            if (tooLong) writing.abort(new Error("The last of the files took too long"));
          },
          () => undefined,
        );
        // Written down first: a restart in between unseals, and never writes unsealed.
        const goOn = () =>
          this.#transition(change, { step: "copying", fraction: 0, writeAttempts: 0 });
        try {
          written = await this.#ports.archive.write({
            transferId: change.transferId!,
            archiveId,
            dataKey: key,
            ...(change.copied ? { copied: true } : {}),
            onProgress: (bytes) => {
              if (!estimate || estimate <= 0) return;
              const fraction = Math.min(bytes / estimate, 0.99);
              const now = this.#now();
              if (fraction - reported < 0.01 || now - reportedAt < progressEveryMs) return;
              reported = fraction;
              reportedAt = now;
              void this.#transition(change, { fraction }).catch(() => undefined);
            },
            signal: writing.signal,
          });
          if (!(await copied)) return await goOn();
        } catch (error) {
          writing.abort(error);
          if (signal.aborted) throw error;
          if (tooLong) return await goOn();
          const failure =
            writeFailureLasts(error) ??
            (attempts >= writeAttemptsBeforeEnding ? ("write-failed" as const) : null);
          if (!failure) throw error;
          this.#ports.onError?.(couldNotWriteArchive(failure, error));
          await this.#endAfterFailure(change, failure);
          return;
        } finally {
          signal.removeEventListener("abort", stopWriting);
          key.fill(0);
        }
        signal.throwIfAborted();
        await this.#transition(change, {
          step: "attaching",
          sizeBytes: written.sizeBytes,
          manifest: written.manifest,
        });
        return;
      }
      case "attaching": {
        const { dataKey, downloadToken, sizeBytes, manifest } = change;
        if (!dataKey || !downloadToken || sizeBytes === undefined || !manifest) {
          // A Home that moved has forgotten its key and token: there is nothing left to attach.
          if (await this.#moved()) throw movedAway();
          // Recorded by a release that kept its archive with the Account: write it here instead.
          await this.#transition(change, {
            step: "backing-up",
            fraction: 0,
            ...(dataKey ? {} : newTransferArchiveSecrets()),
          });
          return;
        }
        const request: HostTransferArchiveRequest = { dataKey, downloadToken, sizeBytes, manifest };
        try {
          await this.#ports.account.attachTransferArchive(change.transferId!, request);
        } catch (error) {
          if (accountUnavailable(error)) throw error;
          // Refused: the lease's answer says whether the transfer is still open, and ends the move
          // if it is over (`onTransfer`, applied before the step below reads the move).
          await this.#ports.renewLease().catch(() => undefined);
          if (!archiveRefusalLasts(error) || (await this.#moved())) throw error;
          // Still open, and refused for good: sealed and retrying would only wait for someone to
          // stop it. It ends as a lasting write failure does.
          this.#ports.onError?.(accountRefusedArchive(error));
          await this.#endAfterFailure(change, "archive-refused");
          return;
        }
        await this.#transition(change, { step: "waiting", fraction: 1 });
        // From here on the lease's answers say when the other computer took over.
        void this.#ports.renewLease().catch(() => undefined);
        return;
      }
      case "cancelling":
        await this.#cancelAtAccount();
        return;
      case "copied":
      case "waiting":
        return;
    }
  }

  async #begin(signal: AbortSignal): Promise<void> {
    const change = await this.#read();
    if (!change || stepOf(change) !== "beginning") return;
    let begun;
    try {
      begun = await this.#beginAtAccount(change);
    } catch (error) {
      if (accountUnavailable(error)) throw error;
      // Refused: no transfer is open and nothing here was sealed.
      await this.#exclusive(async () => {
        const current = await this.#read();
        if (current && stepOf(current) === "beginning") {
          if (current.ahead && current.target.kind === "cloud-computer")
            await this.#ports.state.recordDeclinedCloudComputer(current.target.computerId);
          await this.#ports.state.writeChange(
            null,
            // Of files that only went ahead nobody waits for an answer.
            current.ahead
              ? undefined
              : { reason: "write-failed", at: new Date(this.#now()).toISOString() },
          );
        }
      });
      throw error;
    }
    const recordedAt = new Date(this.#now()).toISOString();
    const recorded = { transferId: begun.transferId, transferRecordedAt: recordedAt };
    if (!this.#ports.copies) {
      await this.#transition(change, { ...recorded, step: "sealing", pausedSince: recordedAt });
    } else if (await this.#ports.copies.reach(change.target, signal)) {
      await this.#transition(change, {
        ...recorded,
        ...(change.ahead ? { ahead: "copying" } : { step: "copying" }),
        ...newTransferArchiveSecrets(),
      });
    } else {
      // Everything in the archive would keep the agents waiting for as long as it travels.
      this.#ports.onError?.(staysHere("A computer of this move doesn't take part in its copies"));
      await this.#transition(change, {
        ...recorded,
        step: "cancelling",
        failure: "write-failed",
      });
    }
  }

  /**
   * Waits until the target's computers have all but a little of the files, however long that takes.
   * A Cloud Computer whose machines never asked for any of them does not work, and one whose
   * Opensteer is too old for this Home's database could never take it over.
   */
  async #untilCopied(
    change: StoredChange,
    signal: AbortSignal,
  ): Promise<"copied" | "gone" | "never-asked" | "same-name" | "silent" | "too-old" | "pause"> {
    const copies = this.#ports.copies!;
    copies.begin();
    const since = this.#now();
    // Each copy has a receiver of its own: one that goes on says nothing of the other.
    const heard = transferCopyNames.map((name) => ({ name, asks: copies.asks(name), at: since }));
    // One that has files of this move did ask, before this Home last started.
    const late = (ms: number) => !copies.asked && change.fraction === 0 && this.#now() - since > ms;
    const cloud = change.target.kind === "cloud-computer";
    let reported = change.fraction;
    let said = change.minutesLeft;
    let waited = change.waitsForTarget === true;
    const timeLeft = new TimeLeft();
    for (;;) {
      signal.throwIfAborted();
      if (await this.#ports.targetGone(change.target)) return "gone";
      if (copies.tooOld(change.transferId!)) return "too-old";
      if (copies.sameName(change.transferId!)) return "same-name";
      if (copies.caughtUp) return "copied";
      if (change.ahead && (await this.#ports.copyPause?.())) return "pause";
      if (cloud && late(firstPartsAskedMs)) return "never-asked";
      for (const copy of heard) {
        const asks = copies.asks(copy.name);
        if (asks !== copy.asks) Object.assign(copy, { asks, at: this.#now() });
      }
      const silentMs = this.#now() - Math.min(...heard.map(({ at }) => at));
      if (silentMs > targetGoneMs) return "silent";
      const waits = !cloud && (late(macAsksMs) || silentMs > macSilentMs);
      if (waits !== waited) {
        waited = waits;
        await this.#transition(change, { waitsForTarget: waits || undefined });
      }
      const fraction = Math.min(copies.fraction ?? reported, 0.99);
      if (Math.abs(fraction - reported) >= 0.01) {
        reported = fraction;
        await this.#transition(change, { fraction });
      }
      // Only of a move somebody waits for.
      const minutesLeft = change.ahead
        ? undefined
        : timeLeft.minutes(this.#now(), copies.confirmed);
      if (minutesLeft !== said) {
        said = minutesLeft;
        await this.#transition(change, { minutesLeft });
      }
      await this.#pause(progressEveryMs);
    }
  }

  /**
   * Whether the target's computers hold everything under this seal before agents waited too long.
   * One that can't have two of the names never will.
   */
  async #untilCompleted(transferId: string, signal: AbortSignal): Promise<boolean> {
    const since = this.#now();
    for (;;) {
      signal.throwIfAborted();
      const seal = moveSeal(await this.#ports.state.read());
      if (seal !== null && this.#ports.copies?.completed(seal)) return true;
      if (this.#ports.copies?.sameName(transferId)) return false;
      if (this.#now() - since > lastCopiesMs) return false;
      await this.#sleep(250);
    }
  }

  /**
   * The archive could not be written, or the Account will not take it: the move ends as the
   * person's Stop ends it (cancelled at the Account, then unsealed).
   */
  async #endAfterFailure(
    from: StoredChange,
    failure: NonNullable<StoredChange["failure"]>,
    why: Pick<
      StoredChange,
      "cloudComputerIsOlder" | "sameName" | "targetGone" | "targetSilent"
    > = {},
  ): Promise<void> {
    await this.#exclusive(async () => {
      const current = await this.#read();
      if (!current || current.step !== from.step || current.transferId !== from.transferId) return;
      await this.#ports.state.writeChange({
        ...current,
        step: "cancelling",
        failure,
        ...why,
      });
    });
  }

  /**
   * Unseals only on the Account's word: its cancel succeeded, or it said the transfer ended. Nothing
   * is left to do where somebody else who wanted it ended had the turn before.
   */
  #cancelAtAccount(): Promise<void> {
    return this.#atAccount.run(async () => {
      const change = await this.#read();
      if (change?.step !== "cancelling") return;
      let transferId = change.transferId;
      if (!change.ended) {
        if (!transferId) {
          // The begin may have reached the Account: beginning again names the transfer open for it.
          try {
            transferId = (await this.#beginAtAccount(change)).transferId;
          } catch (error) {
            if (accountUnavailable(error)) throw error;
            transferId = null;
          }
        }
        if (transferId) {
          try {
            await this.#ports.account.cancelTransfer(transferId);
          } catch (error) {
            // Refused: perhaps already cancelled, perhaps adopted. The lease's answer settles it.
            if (!accountUnavailable(error)) await this.#ports.renewLease().catch(() => undefined);
            throw error;
          }
        }
      }
      await this.#exclusive(async () => {
        const current = await this.#read();
        if (current?.step !== "cancelling") return;
        // A late lease answer for this purchase cannot restart a failed or expired copy.
        if (current.ahead && current.target.kind === "cloud-computer")
          await this.#ports.state.recordDeclinedCloudComputer(current.target.computerId);
        if (transferId) await this.#ports.seal.unseal(transferId);
        await this.#ports.state.writeChange(
          null,
          // Of files that only went ahead nobody waits for an answer.
          current.failure && !current.ahead
            ? {
                reason: current.failure,
                at: new Date(this.#now()).toISOString(),
                ...(current.cloudComputerIsOlder ? { cloudComputerIsOlder: true } : {}),
                ...(current.targetGone ? { targetGone: true } : {}),
                ...(current.targetSilent ? { targetSilent: true } : {}),
                ...(current.sameName ? { sameName: [...current.sameName] } : {}),
              }
            : undefined,
        );
        if (transferId) await this.#ports.archive.remove(transferId).catch(() => undefined);
      });
      // The Cloud Computer waits for Opensteer again. Only the lease's answer says so, and the next
      // renewal is minutes away.
      if (change.target.kind === "cloud-computer")
        void this.#ports.renewLease().catch(() => undefined);
    });
  }

  async #beginAtAccount({ target }: StoredChange) {
    return this.#ports.account.beginTransfer({
      deploymentId: this.#ports.deploymentId,
      hostInstanceId: this.#ports.hostInstanceId,
      epoch: await this.#ports.state.epoch(),
      target,
      archive: "source",
    });
  }
}
