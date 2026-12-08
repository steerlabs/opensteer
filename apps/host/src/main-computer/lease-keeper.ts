import {
  hostLeaseClockMarginMilliseconds,
  hostLeaseLifetimeMilliseconds,
  hostLeaseRenewIntervalMilliseconds,
  type HostLeaseResponse,
  type MainComputerKind,
  type TransferView,
  type WaitingCloudComputer,
} from "@opensteer/control-plane-protocol/main-computer";
import type { HostTransferCompleteRequest } from "@opensteer/control-plane-protocol/main-computer-completion";
import type { DeploymentId, HostInstanceId } from "@opensteer/core";
import { mainComputerStanding, type MainComputerStanding } from "@opensteer/database";
import {
  MainComputerAccountError,
  type MainComputerAccount,
} from "./main-computer-account-client.js";
import type { MainComputerState } from "./main-computer-state.js";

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
 * Keeps this main computer's lease on its Opensteer. It renews on the contract's interval,
 * counting the lease from the moment the request was sent less the clock margin, and treats the
 * lease as over when either the wall clock or a monotonic clock says so; a wall clock set back
 * never extends it. A lease that ran out is cleared from the database, so no later clock can
 * revive it. A persisted lease is trusted across a restart only while the wall clock is neither
 * past its end nor behind the latest time this Home has seen (`clock_seen_at`, written on every
 * renewal attempt). Each start counts a new lease generation: Sign out clears the lease here
 * before the release is sent, and from then on neither an answer to a renewal already in flight
 * (here) nor that renewal itself (at the Account) can grant one; only a Host started again after
 * Sign in renews. A Home that is not signed in to an Opensteer account and never was holds no row
 * and is never held. A Home that was told it is superseded records that first, durably, and never
 * renews again; every other failure, a refused credential included, only makes it wait and ask
 * again.
 */
export class MainComputerLeaseKeeper {
  readonly #options: LeaseKeeperOptions;
  readonly #clock: LeaseKeeperClock;
  readonly #retryBaseMs: number;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #expiryTimer: ReturnType<typeof setTimeout> | undefined;
  /** When the lease ends on the monotonic clock; null when this process holds none. */
  #monotonicEnd: number | null = null;
  #failures = 0;
  #closed = false;
  #superseded = false;
  #standing: MainComputerStanding | undefined;
  #renewing: Promise<void> | undefined;
  /** This start's lease generation, sent with every renewal and the release. */
  #generation = 0;
  /** Sign out released the lease: this process never renews again; a new start after Sign in does. */
  #released = false;

  constructor(options: LeaseKeeperOptions) {
    this.#options = options;
    this.#clock = options.clock ?? systemLeaseClock;
    this.#retryBaseMs = options.retryBaseMs ?? 5_000;
  }

  get superseded(): boolean {
    return this.#superseded;
  }

  /**
   * Before any work-starting loop runs: adopt a persisted lease only as far as the wall clock
   * allows, then renew once. If the Account cannot be reached, the persisted lease (if still
   * valid) is used; otherwise the Home waits to confirm and keeps trying with backoff.
   */
  async start(): Promise<void> {
    const row = await this.#options.state.read();
    if (row?.supersededEpoch != null) {
      this.#superseded = true;
      this.#standing = "moved";
      return;
    }
    this.#generation = await this.#options.state.beginGeneration();
    if (row && !row.pendingCompletionTransferId) await this.#adoptPersistedLease(row);
    if (row) await this.#options.state.recordClockSeen(new Date(this.#clock.wall()));
    const timeout = this.#options.bootTimeoutMs ?? 20_000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      this.renewNow(),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeout);
      }),
    ]);
    clearTimeout(timer);
    this.#standing ??= await this.#readStanding();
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
   * Account is told, bounded in time. If it cannot be reached, the error surfaces to the caller
   * (which treats it as best effort) and the Account's lease runs out by itself. This process
   * never renews again: after Sign in, only a fresh grant to a newly started Host lets work start.
   */
  async release(options: { readonly timeoutMs?: number } = {}): Promise<void> {
    if (this.#closed || this.#superseded || !this.#options.account.releaseLease) return;
    if (!(await this.#options.linked())) return;
    this.#released = true;
    clearTimeout(this.#timer);
    this.#monotonicEnd = null;
    clearTimeout(this.#expiryTimer);
    await this.#options.state.releaseLocally();
    await this.#refreshStanding();
    const epoch = await this.#options.state.epoch();
    await this.#options.account.releaseLease(
      {
        deploymentId: this.#options.deploymentId,
        hostInstanceId: this.#options.hostInstanceId,
        epoch,
        leaseGeneration: this.#generation,
      },
      { timeoutMs: options.timeoutMs ?? 4_000 },
    );
  }

  close(): void {
    this.#closed = true;
    clearTimeout(this.#timer);
    clearTimeout(this.#expiryTimer);
  }

  async #adoptPersistedLease(row: {
    readonly leaseUntil: Date | null;
    readonly leaseRenewedAt: Date | null;
    readonly clockSeenAt: Date | null;
  }): Promise<void> {
    const now = this.#clock.wall();
    const until = row.leaseUntil?.getTime() ?? null;
    const renewed = row.leaseRenewedAt?.getTime() ?? null;
    const seen = row.clockSeenAt?.getTime() ?? null;
    // A lease that ends later than a full lifetime from now, was renewed "after" now, or is read
    // by a clock behind a time this Home already saw, is read through a clock that has gone back:
    // it is not trusted, and is cleared so that no later reading trusts it either.
    const trusted =
      until !== null &&
      until > now &&
      until - now <= hostLeaseLifetimeMilliseconds &&
      renewed !== null &&
      renewed <= now &&
      (seen === null || seen <= now);
    if (trusted) this.#holdUntil(this.#clock.monotonic() + (until - now), until);
    else if (until !== null) await this.#options.state.endLease();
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
      await this.#options.state.recordClockSeen(new Date(this.#clock.wall()));
      const epoch = await this.#options.state.epoch();
      const name = ((await this.#options.state.computerName()) ?? this.#options.fallbackName())
        .trim()
        .slice(0, 120);
      const sentWall = this.#clock.wall();
      const sentMonotonic = this.#clock.monotonic();
      const answer = await this.#options.account.lease({
        deploymentId: this.#options.deploymentId,
        hostInstanceId: this.#options.hostInstanceId,
        epoch,
        leaseGeneration: this.#generation,
        mainComputer: { kind: this.#options.kind, name: name || "Main computer" },
      });
      if (this.#closed) return;
      await this.#apply(answer, epoch, sentWall, sentMonotonic);
      this.#failures = 0;
    } catch (error) {
      // Nothing but the Account's explicit `superseded` finishes this Host: a refused credential
      // (HTTP 401) may be a race with its own registration, so it waits and asks again.
      this.#failures += 1;
      next = Math.min(
        this.#retryBaseMs * 2 ** Math.min(this.#failures - 1, 10),
        hostLeaseRenewIntervalMilliseconds,
      );
      this.#options.onError?.(error);
      await this.#checkExpiry().catch((cause: unknown) => this.#options.onError?.(cause));
    } finally {
      if (!this.#closed && !this.#superseded && !this.#released)
        this.#timer = setTimeout(() => void this.renewNow(), next);
    }
  }

  /**
   * Completes an adopted move/restore at the Account before this Host may start any work, and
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
        mainComputer: { kind: this.#options.kind, name: name || "Main computer" },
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
    await this.#options.state.recordSuperseded({ epoch, at: new Date(this.#clock.wall()) });
    this.#superseded = true;
    this.#monotonicEnd = null;
    clearTimeout(this.#expiryTimer);
    this.#standing = "moved";
    this.#options.onSuperseded?.(epoch);
  }

  /** Signed in now, or held a lease before: a Home that ever was managed stays managed. */
  async #managed(): Promise<boolean> {
    if (await this.#options.linked()) {
      await this.#options.state.ensure();
      return true;
    }
    if (await this.#options.state.read())
      throw new Error("This main computer is not signed in to its Opensteer account");
    return false;
  }

  async #apply(
    answer: HostLeaseResponse,
    epoch: number,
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
    const lifetime = answer.leaseSeconds * 1_000 - hostLeaseClockMarginMilliseconds;
    const leaseUntil = sentWall + lifetime;
    // Not recorded once Sign out released the lease while this renewal was in flight.
    const recorded = await this.#options.state.recordLeaseRenewed({
      leaseUntil: new Date(leaseUntil),
      renewedAt: new Date(sentWall),
      generation: this.#generation,
    });
    if (!recorded || this.#released) return;
    this.#holdUntil(sentMonotonic + lifetime, leaseUntil);
    await this.#refreshStanding();
    this.#options.onTransfer?.(answer.transfer, new Date(sentWall));
    if (answer.waitingCloudComputer)
      this.#options.onWaitingCloudComputer?.(answer.waitingCloudComputer);
  }

  /** Arms the expiry check for whichever clock ends the lease first. */
  #holdUntil(monotonicEnd: number, wallEnd: number): void {
    this.#monotonicEnd = monotonicEnd;
    clearTimeout(this.#expiryTimer);
    const remaining = Math.max(
      0,
      Math.min(monotonicEnd - this.#clock.monotonic(), wallEnd - this.#clock.wall()),
    );
    this.#expiryTimer = setTimeout(
      () => void this.#checkExpiry().catch((error: unknown) => this.#options.onError?.(error)),
      Math.min(remaining, hostLeaseLifetimeMilliseconds) + 1,
    );
  }

  /**
   * Whichever clock says the lease is over first ends it, and ending it clears it from the
   * database: a lease that once ran out never becomes current again, however a clock moves later.
   */
  async #checkExpiry(): Promise<void> {
    if (this.#monotonicEnd !== null) {
      const row = await this.#options.state.read();
      const wallEnd = row?.leaseUntil?.getTime() ?? 0;
      if (this.#clock.monotonic() < this.#monotonicEnd && wallEnd > this.#clock.wall()) {
        // Woken early (a wall clock moved): wait on for whichever clock still runs.
        this.#holdUntil(this.#monotonicEnd, wallEnd);
      } else {
        this.#monotonicEnd = null;
        await this.#options.state.endLease();
      }
    }
    await this.#refreshStanding();
  }

  async #readStanding(): Promise<MainComputerStanding> {
    return mainComputerStanding(await this.#options.state.read(), new Date(this.#clock.wall()));
  }

  async #refreshStanding(): Promise<void> {
    const before = this.#standing;
    const now = await this.#readStanding();
    this.#standing = now;
    if (now === "ok" && before !== "ok") this.#options.onWorkMayStart?.();
  }
}
