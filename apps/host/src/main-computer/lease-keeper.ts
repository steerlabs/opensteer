import { randomUUID } from "node:crypto";
import {
  hostLeaseClockMarginMilliseconds,
  hostLeaseRenewIntervalMilliseconds,
  type HostLeaseResponse,
  type MainComputerKind,
  type TransferView,
  type WaitingCloudComputer,
} from "@opensteer/control-plane-protocol/main-computer";
import type {
  HostTransferCompleteRequest,
  MainComputerRefusalReason,
} from "@opensteer/control-plane-protocol/main-computer-completion";
import type { DeploymentId, HostInstanceId } from "@opensteer/core";
import { accountRetryDelay, reportsAccountFailure } from "../access/account-retry.js";
import {
  MainComputerAccountError,
  type MainComputerAccount,
} from "./main-computer-account-client.js";
import type { MainComputerState } from "./main-computer-state.js";

/** What the Account calls a computer that has no name of its own: what it is, plainly. */
const unnamedComputer: Readonly<Record<MainComputerKind, string>> = {
  mac: "Computer",
  "cloud-computer": "Cloud Computer",
};

export interface LeaseKeeperClock {
  /** The wall clock, as the database's `lease_until` is counted. */
  readonly wall: () => number;
  /** A clock no one can set; it may stop while the computer sleeps. */
  readonly monotonic: () => number;
}

export const systemLeaseClock: LeaseKeeperClock = {
  wall: () => Date.now(),
  monotonic: () => performance.now(),
};

/** A moment on both clocks: it has come as soon as either says so. */
interface Moment {
  readonly wall: number;
  readonly monotonic: number;
}

/**
 * How often a wait looks at the clocks again. A timer stands still while the computer sleeps, so
 * a long one would fire hours late; this is the most that waking up takes to be noticed.
 */
const clockCheckMs = 5_000;

export interface LeaseKeeperOptions {
  readonly state: MainComputerState;
  readonly account: Pick<MainComputerAccount, "lease"> &
    Partial<Pick<MainComputerAccount, "completeTransfer" | "releaseLease">>;
  readonly deploymentId: DeploymentId;
  readonly hostInstanceId: HostInstanceId;
  /** Whether this Home is signed in to an Opensteer account now. */
  readonly linked: () => Promise<boolean>;
  readonly kind: MainComputerKind;
  /** This computer's name when no device of the Home names it yet (the host name). */
  readonly fallbackName: () => string;
  /**
   * What this Host signs to complete an adopted move at the Account: its discovery envelope and a
   * short-lived proof bound to the transfer, the epoch it came from and the completion token.
   */
  readonly completionProof?: (input: {
    readonly transferId: string;
    readonly completionToken: string;
    readonly fromEpoch: number;
  }) => Pick<HostTransferCompleteRequest, "authorityEnvelope" | "proof">;
  /** Account issuer fallback when storing the credential from a completed transfer. */
  readonly completionIssuer?: () => Promise<string | null>;
  /** Fired once an adopted target completes its transfer and installs its Account credential. */
  readonly onTransferCompleted?: () => void;
  readonly clock?: LeaseKeeperClock;
  /** A lease was granted to a Home that held none, or whose own had run out: what waited goes on. */
  readonly onWorkMayStart?: () => void;
  /** The Account moved Opensteer to another computer; already recorded durably. */
  readonly onSuperseded?: (epoch: number) => void;
  /**
   * The transfer a renewed lease reported, so a move under way learns it was cancelled; `sentAt`
   * is when that renewal was asked for, so an answer older than the move is never read as its end.
   */
  readonly onTransfer?: (transfer: TransferView | null, sentAt: Date) => void;
  /**
   * A paid, booted Cloud Computer of this account waiting to adopt this Opensteer, reported by
   * the Account on a `current` lease answer. Checked at Host start, on each 5-minute lease
   * renewal (5-minute worst case; no separate push channel), and when the Mac app nudges renewal.
   */
  readonly onWaitingCloudComputer?: (computer: WaitingCloudComputer) => void;
  readonly onError?: (error: unknown) => void;
  /** How long boot waits for the first renewal before it decides from what it has. */
  readonly bootTimeoutMs?: number;
  readonly retryDelay?: typeof accountRetryDelay;
}

/** Authenticated refusals of a renewal that mean this Host may not work now. */
const leaseEndingRefusals: ReadonlySet<MainComputerRefusalReason> = new Set([
  "main-computer-signed-out",
  "main-computer-epoch-moved",
  "main-computer-lease-ended",
]);

/**
 * Keeps this main computer's lease on its Opensteer. A Host never trusts a lease it finds on disk:
 * at every start it holds none until one renewal sent by this process is granted, and it counts
 * that lease on the monotonic clock from the moment the renewal was sent, less the clock margin;
 * the wall clock only ever ends it sooner (sleep stops the monotonic clock), never extends it.
 *
 * It does one thing in turn: ask the Account, then wait to ask again. A lease that runs out is a
 * reason to ask at once, not an ending of its own: the computer may only have slept. `homeWorkHeld`
 * holds work from the moment it runs out; only an attempt that then fails clears it from the
 * database, so no later clock can revive it, and tells the apps Opensteer is paused. An attempt is
 * far shorter than the clock margin, so the Account still counts the lease when it is cleared.
 *
 * The Account issues the lease generation: a start's first renewal asks for a new one, and this
 * process sends it with every renewal and with the release. An authenticated refusal that says
 * work must not go on (signed out, another epoch, a generation no longer current)
 * clears the lease at once. A generation no longer current means a newer start of this same
 * Opensteer (a copy of this computer's disk) took the lease: this process never asks for a new one,
 * so the two copies never take it from each other; it waits until it is started again, which takes
 * the lease back. Sign out clears it here before the release is sent, and from then on
 * neither an answer to a renewal already in flight (here) nor that renewal itself (at the Account)
 * grants one. A Home that is not signed in to an Opensteer account and never was holds no row and
 * is never held. A Home that was told it is superseded records that first, durably, and never
 * renews again; every other failure (unreachable, a refused credential, a server error) only makes
 * it wait, the lease running down, and ask again.
 */
export class MainComputerLeaseKeeper {
  readonly #options: LeaseKeeperOptions;
  readonly #clock: LeaseKeeperClock;
  readonly #retryDelay: typeof accountRetryDelay;
  #timer: ReturnType<typeof setTimeout> | undefined;
  /** When the lease this process was granted runs out; null when it holds none. */
  #leaseEnd: Moment | null = null;
  #failures = 0;
  #closed = false;
  #superseded = false;
  #renewing: Promise<void> | undefined;
  /** The generation the Account issued this process; null until its first renewal is granted. */
  #generation: number | null = null;
  /**
   * This start of the Host, sent while it holds no generation: the Account gives one start one
   * generation, however many times its first renewal is asked or however late one arrives.
   */
  readonly #start = randomUUID();
  /**
   * Sign out released the lease, or a newer start of this Opensteer took it: this process never
   * renews again; a new start does.
   */
  #released = false;
  /** Lease writes, one at a time, so a release's clearing is never overtaken by a renewal's record. */
  #writes: Promise<unknown> = Promise.resolve();

  constructor(options: LeaseKeeperOptions) {
    this.#options = options;
    this.#clock = options.clock ?? systemLeaseClock;
    this.#retryDelay = options.retryDelay ?? accountRetryDelay;
  }

  get superseded(): boolean {
    return this.#superseded;
  }

  /**
   * Before anything can start work: clears whatever lease the database holds (a restart, a clock
   * set back, or a database restored from an older copy never brings one back), then renews once.
   * If the Account cannot be reached, this Home waits to confirm and keeps trying.
   */
  async start(): Promise<void> {
    await this.#exclusive(async () => {
      const row = await this.#options.state.read();
      if (row?.supersededEpoch != null) this.#superseded = true;
      else if (row) {
        await this.#options.state.endLease();
        await this.#options.state.recordLeaseTaken(null);
      }
    });
    if (this.#superseded) return;
    const timeout = this.#options.bootTimeoutMs ?? 20_000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      this.renewNow(),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeout);
      }),
    ]);
    clearTimeout(timer);
  }

  /** Renews now (a boot, a change that needs the Account's latest answer). */
  renewNow(): Promise<void> {
    if (this.#closed || this.#superseded || this.#released) return Promise.resolve();
    this.#renewing ??= this.#renew().finally(() => {
      this.#renewing = undefined;
    });
    return this.#renewing;
  }

  /**
   * Releases this main computer's lease on Sign out, before the local Host stops. The lease ends
   * here first, durably, so nothing starts here even if the release's answer is lost; then the
   * Account is told, bounded in time. A first renewal still in flight is waited for (within the
   * same bound) so the release names the generation it was granted. With no generation, or if the
   * Account cannot be reached, its lease runs out by itself. This process never renews again:
   * after Sign in, only a fresh grant to a newly started Host lets work start.
   */
  async release(options: { readonly timeoutMs?: number } = {}): Promise<void> {
    if (this.#closed || this.#superseded || !this.#options.account.releaseLease) return;
    if (!(await this.#options.linked())) return;
    this.#released = true;
    clearTimeout(this.#timer);
    await this.#endLease();
    const timeoutMs = options.timeoutMs ?? 4_000;
    if (this.#generation === null && this.#renewing) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        this.#renewing,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
        }),
      ]);
      clearTimeout(timer);
    }
    const generation = this.#generation;
    if (generation === null) return;
    const epoch = await this.#options.state.epoch();
    // `released: false` (not the current generation) ends nothing more: this lease is over here.
    await this.#options.account.releaseLease(
      {
        deploymentId: this.#options.deploymentId,
        hostInstanceId: this.#options.hostInstanceId,
        epoch,
        leaseGeneration: generation,
      },
      { timeoutMs },
    );
  }

  close(): void {
    this.#closed = true;
    clearTimeout(this.#timer);
  }

  async #renew(): Promise<void> {
    clearTimeout(this.#timer);
    let next = hostLeaseRenewIntervalMilliseconds;
    try {
      const existing = await this.#options.state.read();
      // A completed move hands over the credential only; the lease comes from renewing below.
      if (existing?.pendingCompletionTransferId && existing.pendingCompletionToken) {
        const completed = await this.#completePendingTransfer(
          existing.pendingCompletionTransferId,
          existing.pendingCompletionToken,
        );
        if (!completed || this.#closed) return;
      }
      const managed = await this.#managed();
      if (!managed) return;
      const epoch = await this.#options.state.epoch();
      const name = ((await this.#options.state.computerName()) ?? this.#options.fallbackName())
        .trim()
        .slice(0, 120);
      const generation = this.#generation;
      const sent = this.#now();
      const answer = await this.#options.account.lease({
        deploymentId: this.#options.deploymentId,
        hostInstanceId: this.#options.hostInstanceId,
        epoch,
        ...(generation === null ? { leaseStart: this.#start } : { leaseGeneration: generation }),
        mainComputer: {
          kind: this.#options.kind,
          name: name || unnamedComputer[this.#options.kind],
        },
      });
      if (this.#closed) return;
      await this.#apply(answer, epoch, generation, sent);
      this.#failures = 0;
    } catch (error) {
      if (this.#closed) return;
      this.#failures += 1;
      next = this.#retryDelay(error, this.#failures);
      if (reportsAccountFailure(error, this.#failures)) this.#options.onError?.(error);
      await this.#holdAfter(error).catch((cause: unknown) => this.#options.onError?.(cause));
    } finally {
      if (!this.#closed && !this.#superseded && !this.#released) this.#renewIn(next);
    }
  }

  /** Renews after `delay`, or as the lease runs out if that is sooner, however the clocks move. */
  #renewIn(delay: number): void {
    const now = this.#now();
    const left = this.#leaseEnd ? this.#until(this.#leaseEnd) : 0;
    const wait = left > 0 ? Math.min(delay, left) : delay;
    const due = { wall: now.wall + wait, monotonic: now.monotonic + wait };
    const check = () => {
      this.#timer = setTimeout(
        () => {
          if (this.#until(due) > 0) check();
          else void this.renewNow();
        },
        Math.min(Math.max(this.#until(due), 0), clockCheckMs),
      );
    };
    check();
  }

  /**
   * What a failed renewal means for work here. The Account said, to this Host's own credential,
   * that it may not work: the lease ends now. Anything else (unreachable, 401/403, 5xx) leaves it
   * running down, and ends it once it has run out.
   */
  async #holdAfter(error: unknown): Promise<void> {
    const refusal = error instanceof MainComputerAccountError ? error.refusal : undefined;
    const refused = refusal != null && leaseEndingRefusals.has(refusal);
    // Released by Sign out: only a Host started again after Sign in renews. Taken by a newer
    // start of this same Opensteer: asking for a new generation would take it back, and the two
    // would take it from each other forever; only starting this one again does.
    if (refusal === "main-computer-signed-out" || refusal === "main-computer-lease-ended")
      this.#released = true;
    if (refusal === "main-computer-lease-ended") {
      this.#generation = null;
      await this.#exclusive(() =>
        this.#options.state.recordLeaseTaken(new Date(this.#clock.wall())),
      );
    }
    if (refused || !this.#leaseEnd || this.#until(this.#leaseEnd) <= 0) await this.#endLease();
  }

  /**
   * Completes an adopted move at the Account before this Host may start any work, and
   * stores the credential it answers. Retrying is safe whenever the answer is unknown or refused
   * for a reason that may pass; only the Account's authenticated answer that another Host is
   * pinned (the move completed elsewhere or was cancelled) marks this Home `moved` for good.
   * Returns whether the credential is now installed.
   */
  async #completePendingTransfer(transferId: string, completionToken: string): Promise<boolean> {
    if (!this.#options.account.completeTransfer || !this.#options.completionProof)
      throw new Error("Transfer completion is not configured on this Host");
    const epoch = await this.#options.state.epoch();
    const name = ((await this.#options.state.computerName()) ?? this.#options.fallbackName())
      .trim()
      .slice(0, 120);
    let answer;
    try {
      answer = await this.#options.account.completeTransfer(transferId, {
        completionToken,
        ...this.#options.completionProof({ transferId, completionToken, fromEpoch: epoch - 1 }),
        mainComputer: {
          kind: this.#options.kind,
          name: name || unnamedComputer[this.#options.kind],
        },
      });
    } catch (error) {
      if (this.#closed) return false;
      if (
        error instanceof MainComputerAccountError &&
        (error.refusal === "main-computer-epoch-moved" ||
          error.refusal === "main-computer-transfer-not-ready")
      ) {
        await this.#finish(Math.max(epoch + 1, 2));
        return false;
      }
      // Its proof is right but its time is not: it says so, so the apps ask the person to check
      // this computer's date and time, and it tries again.
      if (
        error instanceof MainComputerAccountError &&
        error.refusal === "main-computer-clock-wrong"
      )
        await this.#options.state.recordClockWrong(new Date(this.#clock.wall()));
      throw error;
    }
    if (this.#closed) return false;
    if (answer.epoch !== epoch)
      throw new Error(
        `The Account completed the move at epoch ${answer.epoch}, but this Home adopted epoch ${epoch}`,
      );
    const issuer = await this.#options.completionIssuer?.().catch(() => null);
    const recorded = await this.#options.state.recordTransferCompleted({
      transferId,
      deploymentCredential: answer.deploymentCredential,
      ...(issuer ? { issuer } : {}),
    });
    if (!recorded) return false;
    this.#options.onTransferCompleted?.();
    return true;
  }

  /** Durable before anything else: from this write on, nothing starts here, ever. */
  async #finish(epoch: number): Promise<void> {
    await this.#exclusive(async () => {
      await this.#options.state.recordSuperseded({ epoch, at: new Date(this.#clock.wall()) });
      this.#superseded = true;
      this.#leaseEnd = null;
    });
    this.#options.onSuperseded?.(epoch);
  }

  /** Signed in now, or held a lease before: a Home that ever was managed stays managed. */
  async #managed(): Promise<boolean> {
    if (await this.#options.linked()) {
      await this.#options.state.ensure();
      return true;
    }
    if (await this.#options.state.read())
      throw new Error("This computer isn’t signed in to its Opensteer account");
    return false;
  }

  async #apply(
    answer: HostLeaseResponse,
    epoch: number,
    sentGeneration: number | null,
    sent: Moment,
  ): Promise<void> {
    if (answer.status === "superseded") {
      await this.#finish(answer.epoch);
      return;
    }
    if (answer.epoch !== epoch)
      throw new Error(
        `The Account answered for epoch ${answer.epoch}, but this Home holds epoch ${epoch}`,
      );
    if (sentGeneration !== null && answer.leaseGeneration !== sentGeneration)
      throw new Error(
        `The Account answered for lease generation ${answer.leaseGeneration}, but this Host renewed ${sentGeneration}`,
      );
    // Kept even after Sign out released the lease meanwhile, so the release can name it.
    this.#generation = answer.leaseGeneration;
    const lifetime = answer.leaseSeconds * 1_000 - hostLeaseClockMarginMilliseconds;
    const end = { wall: sent.wall + lifetime, monotonic: sent.monotonic + lifetime };
    // The computer slept between asking and hearing the answer: ask again.
    if (this.#until(end) <= 0) throw new Error("The lease ran out before its answer arrived");
    const workWaited = await this.#exclusive(async () => {
      // Not recorded once Sign out released the lease, or the keeper closed/superseded, while this renewal was in flight.
      if (this.#released || this.#closed || this.#superseded) return null;
      const recorded = await this.#options.state.recordLeaseRenewed({
        leaseUntil: new Date(end.wall),
        renewedAt: new Date(sent.wall),
      });
      if (!recorded) return null;
      const previous = this.#leaseEnd;
      this.#leaseEnd = end;
      // Read only now: whatever looked for work after the last lease ran out saw it held.
      return previous === null || this.#until(previous) <= 0;
    });
    if (workWaited === null) return;
    if (workWaited && !this.#closed) this.#options.onWorkMayStart?.();
    this.#options.onTransfer?.(answer.transfer, new Date(sent.wall));
    if (answer.waitingCloudComputer)
      this.#options.onWaitingCloudComputer?.(answer.waitingCloudComputer);
  }

  /** The lease ends here, durably, before anything else this keeper does. */
  async #endLease(): Promise<void> {
    await this.#exclusive(async () => {
      await this.#options.state.endLease();
      this.#leaseEnd = null;
    });
  }

  #exclusive<T>(work: () => Promise<T>): Promise<T> {
    const run = this.#writes.then(work, work);
    this.#writes = run.catch(() => undefined);
    return run;
  }

  #now(): Moment {
    return { wall: this.#clock.wall(), monotonic: this.#clock.monotonic() };
  }

  /** Milliseconds until `moment`, by whichever clock says it comes first; 0 or less once it came. */
  #until(moment: Moment): number {
    const now = this.#now();
    return Math.min(moment.wall - now.wall, moment.monotonic - now.monotonic);
  }
}
