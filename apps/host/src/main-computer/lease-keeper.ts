import { randomUUID } from "node:crypto";
import {
  hostLeaseClockMarginMilliseconds,
  hostLeaseLifetimeMilliseconds,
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
import { mainComputerStanding, type MainComputerStanding } from "@opensteer/database";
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
  /** The Home went from not starting work to starting it (renewed, or a seal undone elsewhere). */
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
  readonly retryBaseMs?: number;
}

/**
 * Keeps this main computer's lease on its Opensteer. A Host never trusts a lease it finds on disk:
 * at every start it holds none until one renewal sent by this process is granted, and it counts
 * that lease on the monotonic clock from the moment the renewal was sent, less the clock margin;
 * the wall clock only ever ends it sooner (sleep stops the monotonic clock), never extends it. A
 * lease that ran out is cleared from the database, so no later clock can revive it.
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
/** Authenticated refusals of a renewal that mean this Host may not work now. */
const leaseEndingRefusals: ReadonlySet<MainComputerRefusalReason> = new Set([
  "main-computer-signed-out",
  "main-computer-epoch-moved",
  "main-computer-lease-ended",
]);

export class MainComputerLeaseKeeper {
  readonly #options: LeaseKeeperOptions;
  readonly #clock: LeaseKeeperClock;
  readonly #retryBaseMs: number;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #expiryTimer: ReturnType<typeof setTimeout> | undefined;
  /** When the lease ends on the monotonic clock; null when this process holds none. */
  #monotonicEnd: number | null = null;
  /** Bumped on every lease arm/clear under `#exclusive` so older expiry timers discard themselves. */
  #leaseSeq = 0;
  #failures = 0;
  #closed = false;
  #superseded = false;
  #standing: MainComputerStanding | undefined;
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
    this.#retryBaseMs = options.retryBaseMs ?? 5_000;
  }

  get superseded(): boolean {
    return this.#superseded;
  }

  /**
   * Before anything can start work: clears whatever lease the database holds (a restart, a clock
   * set back, or a database restored from an older copy never brings one back), then renews once.
   * If the Account cannot be reached, this Home waits to confirm and keeps trying with backoff.
   */
  async start(): Promise<void> {
    const superseded = await this.#exclusive(async () => {
      const row = await this.#options.state.read();
      if (row?.supersededEpoch != null) {
        this.#superseded = true;
        this.#standing = "moved";
        return true;
      }
      if (row) {
        this.#clearExpiryLocked();
        await this.#options.state.endLease();
        await this.#options.state.recordLeaseTaken(null);
      }
      return false;
    });
    if (superseded) return;
    const timeout = this.#options.bootTimeoutMs ?? 20_000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      this.renewNow(),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeout);
      }),
    ]);
    clearTimeout(timer);
    await this.#exclusive(async () => {
      this.#standing ??= await this.#readStanding();
    });
  }

  /** Renews now (a boot, a wake, a change that needs the Account's latest answer). */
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
    await this.#endLocally();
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
    this.#leaseSeq += 1;
    clearTimeout(this.#timer);
    clearTimeout(this.#expiryTimer);
    this.#expiryTimer = undefined;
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
      const sentWall = this.#clock.wall();
      const sentMonotonic = this.#clock.monotonic();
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
      await this.#apply(answer, epoch, generation, sentWall, sentMonotonic);
      this.#failures = 0;
    } catch (error) {
      this.#failures += 1;
      next = Math.min(
        this.#retryBaseMs * 2 ** Math.min(this.#failures - 1, 10),
        hostLeaseRenewIntervalMilliseconds,
      );
      this.#options.onError?.(error);
      // The Account said, to this Host's own credential, that it may not work: the lease ends now.
      // Anything else (unreachable, 401/403, 5xx) leaves the lease running down while it retries.
      const refusal = error instanceof MainComputerAccountError ? error.refusal : undefined;
      if (refusal && leaseEndingRefusals.has(refusal)) {
        // Released by Sign out: only a Host started again after Sign in renews. Taken by a newer
        // start of this same Opensteer: asking for a new generation would take it back, and the two
        // would take it from each other forever; only starting this one again does.
        if (refusal === "main-computer-signed-out" || refusal === "main-computer-lease-ended")
          this.#released = true;
        if (refusal === "main-computer-lease-ended") {
          this.#generation = null;
          await this.#exclusive(async () => {
            this.#clearExpiryLocked();
            await this.#options.state.recordLeaseTaken(new Date(this.#clock.wall()));
            await this.#options.state.endLease();
            await this.#refreshStandingLocked();
          }).catch((cause: unknown) => this.#options.onError?.(cause));
        } else {
          await this.#endLocally().catch((cause: unknown) => this.#options.onError?.(cause));
        }
      } else {
        await this.#checkExpiry().catch((cause: unknown) => this.#options.onError?.(cause));
      }
    } finally {
      if (!this.#closed && !this.#superseded && !this.#released)
        this.#timer = setTimeout(() => void this.renewNow(), next);
    }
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
      this.#clearExpiryLocked();
      this.#standing = "moved";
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
    sentWall: number,
    sentMonotonic: number,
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
    const leaseUntil = sentWall + lifetime;
    const applied = await this.#exclusive(async () => {
      // Not recorded once Sign out released the lease, or the keeper closed/superseded, while this renewal was in flight.
      if (this.#released || this.#closed || this.#superseded) return null;
      const recorded = await this.#options.state.recordLeaseRenewed({
        leaseUntil: new Date(leaseUntil),
        renewedAt: new Date(sentWall),
      });
      if (!recorded) return null;
      this.#armExpiryLocked(sentMonotonic + lifetime, leaseUntil);
      const becameOk = await this.#refreshStandingLocked();
      return { becameOk };
    });
    if (!applied) return;
    if (applied.becameOk && !this.#closed) this.#options.onWorkMayStart?.();
    this.#options.onTransfer?.(answer.transfer, new Date(sentWall));
    if (answer.waitingCloudComputer)
      this.#options.onWaitingCloudComputer?.(answer.waitingCloudComputer);
  }

  /** The lease ends here, durably, before anything else this keeper does. */
  async #endLocally(): Promise<void> {
    await this.#exclusive(async () => {
      this.#clearExpiryLocked();
      await this.#options.state.endLease();
      await this.#refreshStandingLocked();
    });
  }

  #exclusive<T>(work: () => Promise<T>): Promise<T> {
    const run = this.#writes.then(work, work);
    this.#writes = run.catch(() => undefined);
    return run;
  }

  #clearExpiryLocked(): void {
    this.#leaseSeq += 1;
    this.#monotonicEnd = null;
    clearTimeout(this.#expiryTimer);
    this.#expiryTimer = undefined;
  }

  /** Arms the expiry check for whichever clock ends the lease first. Must run under `#exclusive`. */
  #armExpiryLocked(monotonicEnd: number, wallEnd: number): void {
    if (this.#closed || this.#superseded || this.#released) return;
    const seq = ++this.#leaseSeq;
    this.#monotonicEnd = monotonicEnd;
    clearTimeout(this.#expiryTimer);
    const remaining = Math.max(
      0,
      Math.min(monotonicEnd - this.#clock.monotonic(), wallEnd - this.#clock.wall()),
    );
    this.#expiryTimer = setTimeout(
      () => void this.#checkExpiry(seq).catch((error: unknown) => this.#options.onError?.(error)),
      Math.min(remaining, hostLeaseLifetimeMilliseconds) + 1,
    );
  }

  /**
   * Whichever clock says the lease is over first ends it, and ending it clears it from the
   * database: a lease that once ran out never becomes current again, however a clock moves later.
   * Serialized with renewals under `#exclusive` so an expiry check for an older lease never clears
   * a freshly renewed one.
   */
  async #checkExpiry(expectedSeq?: number): Promise<void> {
    const becameOk = await this.#exclusive(async () => {
      if (this.#closed || this.#superseded) return false;
      if (expectedSeq !== undefined && expectedSeq !== this.#leaseSeq) return false;
      if (this.#monotonicEnd !== null) {
        const row = await this.#options.state.read();
        const wallEnd = row?.leaseUntil?.getTime() ?? 0;
        if (this.#clock.monotonic() < this.#monotonicEnd && wallEnd > this.#clock.wall()) {
          // Woken early (a wall clock moved): wait on for whichever clock still runs.
          this.#armExpiryLocked(this.#monotonicEnd, wallEnd);
        } else {
          this.#clearExpiryLocked();
          await this.#options.state.endLease();
        }
      }
      return this.#refreshStandingLocked();
    });
    if (becameOk && !this.#closed) this.#options.onWorkMayStart?.();
  }

  async #readStanding(): Promise<MainComputerStanding> {
    return mainComputerStanding(await this.#options.state.read(), new Date(this.#clock.wall()));
  }

  async #refreshStandingLocked(): Promise<boolean> {
    const before = this.#standing;
    const now = await this.#readStanding();
    this.#standing = now;
    return now === "ok" && before !== "ok";
  }
}
