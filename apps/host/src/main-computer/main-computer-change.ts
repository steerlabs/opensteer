import type { TransferTarget, TransferView } from "@opensteer/control-plane-protocol/main-computer";
import {
  OpensteerError,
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
import type { MainComputerStatus } from "@opensteer/protocol/personal-sync";
import type { BackupWritten } from "./backups.js";
import { accountUnavailable, type MainComputerAccount } from "./main-computer-account-client.js";
import type { MainComputerState } from "./main-computer-state.js";
import type { MainComputerSeal } from "./seal.js";

/** Where the person asked to move Opensteer, as the command names it. */
export type MainComputerChangeTarget = Extract<
  Command,
  { type: "mainComputer.change.start" }
>["target"];

export interface MainComputerChangePorts {
  readonly state: Pick<
    MainComputerState,
    "read" | "epoch" | "writeChange" | "recordDeclinedCloudComputer"
  >;
  readonly account: Pick<
    MainComputerAccount,
    "beginTransfer" | "attachTransferArchive" | "cancelTransfer"
  >;
  readonly seal: Pick<MainComputerSeal, "seal" | "unseal">;
  readonly backups: {
    writeQuiesced(
      onProgress?: (bytes: number) => void,
      signal?: AbortSignal,
      transferId?: string,
    ): Promise<BackupWritten>;
    clearPendingBackup?(transferId: string): Promise<void>;
  };
  readonly deploymentId: DeploymentId;
  readonly hostInstanceId: HostInstanceId;
  /**
   * The Account's name for the target, refused as the person reads it when it cannot be one:
   * not a Mac of this Opensteer, removed, or this very computer.
   */
  readonly resolveTarget: (target: MainComputerChangeTarget) => Promise<TransferTarget>;
  /** Roughly how many bytes the move's backup writes, for its progress; null when unknown. */
  readonly estimateBytes?: () => Promise<number | null>;
  /** Asks the Account for the lease now: its answer says whether the transfer is still open. */
  readonly renewLease: () => Promise<void>;
  /** Records in the Home's audit/activity log when a bought Cloud Computer triggers an auto-move. */
  readonly recordAutomaticMoveAudit?: (target: {
    readonly computerId: string;
    readonly name: string;
  }) => Promise<void>;
  readonly onChanged?: () => void;
  readonly onError?: (error: unknown) => void;
  readonly retryBaseMs?: number;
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
  readonly backupId: string | null;
  readonly fraction: number;
  readonly startedAt: string;
  /** The Account already said the transfer is not open: unsealing needs no cancel there. */
  readonly ended?: true;
  /** Started by itself for a Cloud Computer bought to run Opensteer, not by the person. */
  readonly automatic?: true;
  /** Ended because the person took authority away while sealed: it starts again by itself. */
  readonly again?: true;
}

const retryMaximumMs = 5 * 60 * 1_000;
const progressEveryMs = 1_000;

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
 * Account, seal, write one quiesced backup, attach it, then wait for the other computer (its
 * adoption arrives as `superseded` through the lease). Cancelling, or the Account reporting the
 * transfer cancelled, unseals only once the Account confirms it: an unreachable Account or a
 * refused cancel keeps Opensteer sealed, never unsealed on a guess.
 */
export class MainComputerChange {
  readonly #ports: MainComputerChangePorts;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #now: () => number;
  #driving: Promise<void> | undefined;
  #again = false;
  #closed = false;
  #step: AbortController | undefined;
  #wakeSleep: (() => void) | undefined;
  #serial: Promise<unknown> = Promise.resolve();
  /** For tests: how many failed attempts the next `idle()` lets through before it returns. */
  #failedAttempts = 0;

  constructor(ports: MainComputerChangePorts) {
    this.#ports = ports;
    this.#sleep = ports.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.#now = ports.now ?? Date.now;
  }

  status(row: MainComputerRow | undefined): MainComputerStatus | undefined {
    return mainComputerStatus(row, new Date(this.#now()));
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

  async start(target: MainComputerChangeTarget): Promise<MainComputerStatus> {
    return this.#exclusive(async () => {
      const row = await this.#ports.state.read();
      if (!row) throw refused("Moving Opensteer needs it to be signed in to an Opensteer account.");
      const standing = mainComputerStanding(row, new Date(this.#now()));
      if (standing === "moved") throw refused("Opensteer already moved to another computer.");
      if (row.change || standing === "moving")
        throw refused("Opensteer is already moving to another computer.");
      if (standing === "waiting-to-confirm")
        throw refused(
          "Opensteer needs to reach your Opensteer account before it can move. Try again once it does.",
          true,
        );
      await this.#beginMove(target);
      return this.status(await this.#ports.state.read())!;
    });
  }

  /**
   * Starts the same Change automatically when the Account's lease answer reports a paid, booted
   * Cloud Computer waiting to adopt this Opensteer. Never loops after a cancel or failure for that
   * computer id, and never starts while another change is running or the Home is sealed.
   */
  async startAutomaticCloudComputerMove(target: {
    readonly computerId: string;
    readonly name: string;
  }): Promise<boolean> {
    return this.#exclusive(async () => {
      const row = await this.#ports.state.read();
      if (!row) return false;
      const standing = mainComputerStanding(row, new Date(this.#now()));
      if (standing !== "ok" || row.change || row.sealedAt !== null) return false;
      const declined = Array.isArray(row.declinedCloudComputerIds)
        ? row.declinedCloudComputerIds
        : [];
      if (declined.includes(target.computerId)) return false;
      try {
        await this.#beginMove({ kind: "cloud-computer", computerId: target.computerId }, target);
      } catch (error) {
        if (!accountUnavailable(error)) {
          await this.#ports.state.recordDeclinedCloudComputer(target.computerId);
        }
        throw error;
      }
      return true;
    });
  }

  async #beginMove(
    target: MainComputerChangeTarget,
    automaticCloudComputer?: { readonly computerId: string; readonly name: string },
  ): Promise<void> {
    const resolved = await this.#ports.resolveTarget(target);
    const change: StoredChange = {
      step: "beginning",
      target: resolved,
      transferId: null,
      transferRecordedAt: null,
      backupId: null,
      fraction: 0,
      startedAt: new Date(this.#now()).toISOString(),
      ...(automaticCloudComputer ? { automatic: true as const } : {}),
    };
    await this.#ports.state.writeChange({ ...change });
    if (automaticCloudComputer) {
      await this.#ports.recordAutomaticMoveAudit?.(automaticCloudComputer);
    }
    this.#ports.onChanged?.();
    this.#kick();
  }

  async cancel(): Promise<MainComputerStatus> {
    return this.#exclusive(async () => {
      const change = await this.#read();
      if (!change) {
        const row = await this.#ports.state.read();
        if (row && mainComputerStanding(row, new Date(this.#now())) === "moved")
          throw refused("Opensteer already moved to another computer.");
        throw refused("Opensteer isn't moving to another computer.");
      }
      if (change.target.kind === "cloud-computer") {
        await this.#ports.state.recordDeclinedCloudComputer(change.target.computerId);
      }
      if (change.step !== "cancelling" || change.again) {
        // The person's own Stop: nothing starts it again by itself.
        const { again: _again, ...stopped } = change;
        await this.#ports.state.writeChange({ ...stopped, step: "cancelling" });
        this.#ports.onChanged?.();
      }
      this.#interrupt();
      return this.status(await this.#ports.state.read())!;
    });
  }

  /**
   * The person took authority away while this Home is sealed, so the snapshot no longer matches
   * it: the move ends as a cancel does, and this resolves only once the Account confirmed it ended
   * and this Home unsealed. Then the change may apply here, and the snapshot the other computer
   * adopts can never undo it. If the move already completed, this Home is no longer the main
   * computer: the change is refused as a moved Host refuses everything, so it is made again where
   * Opensteer is now. If the Account cannot say, the change is refused retryably; the move stays
   * cancelling, and the driver keeps asking. An automatic move to a Cloud Computer starts again
   * from a new snapshot once unsealed; any other move is the person's to start again.
   */
  async stopForNarrowing(): Promise<void> {
    const change = await this.#exclusive(async () => {
      const current = await this.#read();
      if (!current || current.step === "cancelling") return current;
      if (!current.automatic && current.target.kind === "cloud-computer")
        await this.#ports.state.recordDeclinedCloudComputer(current.target.computerId);
      const cancelling: StoredChange = {
        ...current,
        step: "cancelling",
        ...(current.automatic ? { again: true as const } : {}),
      };
      await this.#ports.state.writeChange({ ...cancelling });
      this.#ports.onChanged?.();
      this.#interrupt();
      return cancelling;
    });
    let failure: unknown;
    if (change) {
      try {
        await this.#cancelAtAccount(change);
      } catch (error) {
        failure = error;
        // A refused cancel renewed the lease; its answer (superseded, or the transfer ended) is
        // recorded once the `onTransfer` it queued has run.
        await this.#serial;
        const current = await this.#read();
        if (current?.ended) await this.#cancelAtAccount(current).catch(() => undefined);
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
   */
  onTransfer(transfer: TransferView | null, sentAt: Date): void {
    void this.#exclusive(async () => {
      const change = await this.#read();
      if (!change?.transferId || !change.transferRecordedAt || change.ended) return;
      const ours = transfer?.transferId === change.transferId;
      const ended = ours
        ? transfer.state === "cancelled"
        : sentAt.getTime() > Date.parse(change.transferRecordedAt);
      if (!ended) return;
      await this.#ports.state.writeChange({ ...change, step: "cancelling", ended: true });
      this.#ports.onChanged?.();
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
    let failures = 0;
    for (;;) {
      if (this.#closed) return;
      this.#again = false;
      const change = await this.#read().catch(() => undefined);
      if (change === null || change?.step === "waiting") return;
      const controller = new AbortController();
      this.#step = controller;
      try {
        if (change === undefined) throw new Error("The main computer's record could not be read");
        await this.#advance(change, controller.signal);
        failures = 0;
      } catch (error) {
        if (this.#closed) return;
        if (controller.signal.aborted) continue;
        failures += 1;
        this.#failedAttempts += 1;
        this.#ports.onError?.(error);
        await this.#pause(
          Math.min(
            (this.#ports.retryBaseMs ?? 5_000) * 2 ** Math.min(failures - 1, 10),
            retryMaximumMs,
          ),
        );
      } finally {
        this.#step = undefined;
      }
    }
  }

  async #pause(ms: number): Promise<void> {
    if (this.#again) return;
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
      await this.#ports.state.writeChange({ ...current, ...next });
      this.#ports.onChanged?.();
    });
  }

  async #advance(change: StoredChange, signal: AbortSignal): Promise<void> {
    switch (change.step) {
      case "beginning": {
        let begun;
        try {
          begun = await this.#ports.account.beginTransfer({
            deploymentId: this.#ports.deploymentId,
            hostInstanceId: this.#ports.hostInstanceId,
            epoch: await this.#ports.state.epoch(),
            target: change.target,
          });
        } catch (error) {
          if (accountUnavailable(error)) throw error;
          // Refused: no transfer is open and nothing here was sealed. Remember a Cloud Computer
          // target so the lease keeper does not loop retrying an automatic move for it.
          await this.#exclusive(async () => {
            const current = await this.#read();
            if (current?.step === "beginning") {
              if (current.target.kind === "cloud-computer") {
                await this.#ports.state.recordDeclinedCloudComputer(current.target.computerId);
              }
              await this.#ports.state.writeChange(null);
              this.#ports.onChanged?.();
            }
          });
          throw error;
        }
        await this.#transition(change, {
          step: "sealing",
          transferId: begun.transferId,
          transferRecordedAt: new Date(this.#now()).toISOString(),
        });
        return;
      }
      case "sealing":
        await this.#ports.seal.seal(change.transferId!, signal);
        await this.#transition(change, { step: "backing-up", fraction: 0 });
        return;
      case "backing-up": {
        const estimate = await this.#ports.estimateBytes?.().catch(() => null);
        let reported = change.fraction;
        let reportedAt = 0;
        const written = await this.#ports.backups.writeQuiesced(
          (bytes) => {
            if (!estimate || estimate <= 0) return;
            const fraction = Math.min(bytes / estimate, 0.99);
            const now = this.#now();
            if (fraction - reported < 0.01 || now - reportedAt < progressEveryMs) return;
            reported = fraction;
            reportedAt = now;
            void this.#transition(change, { fraction }).catch(() => undefined);
          },
          signal,
          change.transferId!,
        );
        signal.throwIfAborted();
        await this.#transition(change, { step: "attaching", backupId: written.backupId });
        await this.#ports.backups.clearPendingBackup?.(change.transferId!).catch(() => undefined);
        return;
      }
      case "attaching":
        try {
          await this.#ports.account.attachTransferArchive(change.transferId!, change.backupId!);
        } catch (error) {
          // Refused: the lease's answer says whether the transfer is still open.
          if (!accountUnavailable(error)) await this.#ports.renewLease().catch(() => undefined);
          throw error;
        }
        await this.#transition(change, { step: "waiting", fraction: 1 });
        return;
      case "cancelling":
        await this.#cancelAtAccount(change);
        return;
      case "waiting":
        return;
    }
  }

  /** Unseals only on the Account's word: its cancel succeeded, or it said the transfer ended. */
  async #cancelAtAccount(change: StoredChange): Promise<void> {
    let transferId = change.transferId;
    if (!change.ended) {
      if (!transferId) {
        // The begin may have reached the Account: beginning again names the transfer open for it.
        try {
          transferId = (
            await this.#ports.account.beginTransfer({
              deploymentId: this.#ports.deploymentId,
              hostInstanceId: this.#ports.hostInstanceId,
              epoch: await this.#ports.state.epoch(),
              target: change.target,
            })
          ).transferId;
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
    const again = await this.#exclusive(async () => {
      const current = await this.#read();
      if (!current || current.step !== "cancelling") return false;
      if (transferId) await this.#ports.seal.unseal(transferId);
      if (change.transferId && change.transferId !== transferId)
        await this.#ports.seal.unseal(change.transferId);
      if (current.target.kind === "cloud-computer" && !current.again) {
        await this.#ports.state.recordDeclinedCloudComputer(current.target.computerId);
      }
      await this.#ports.state.writeChange(null);
      if (transferId) {
        await this.#ports.backups.clearPendingBackup?.(transferId).catch(() => undefined);
      }
      if (change.transferId && change.transferId !== transferId) {
        await this.#ports.backups.clearPendingBackup?.(change.transferId).catch(() => undefined);
      }
      this.#ports.onChanged?.();
      return current.again === true;
    });
    // The lease's answer names the Cloud Computer still waiting, and the move starts again.
    if (again) void this.#ports.renewLease().catch(() => undefined);
  }
}
