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
import { mainComputerStanding } from "@opensteer/database";
import { AccountRetry } from "../access/account-retry.js";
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
 * How often the clocks are looked at again. A timer stands still while the computer sleeps, so a
 * long one would fire hours late; this is the most that waking up takes to be noticed.
 */
const clockCheckMs = 5_000;

interface AiLeasePreparation {
  readonly switching: boolean;
  readonly onRecorded?: () => Promise<void>;
}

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
  readonly onWaitingCloudComputer?: (computer: WaitingCloudComputer | null) => void;
  /** Apply the included-AI lease policy before a lease can release waiting commands. */
  readonly beforeAiLease?: (
    lease: string | undefined,
    leased: boolean,
  ) => Promise<void | AiLeasePreparation>;
  readonly onIncludedAi?: (lease: string | undefined) => void;
  /** The makers whose plan nobody can newly sign in to here, with every `current` answer. */
  readonly onAiPlansOff?: (plans: readonly string[]) => void;
  readonly onError?: (error: unknown) => void;
  /** How long boot waits for the first renewal before it decides from what it has. */
  readonly bootTimeoutMs?: number;
  readonly retry?: AccountRetry;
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
 * It watches two moments: when its lease runs out, and when to ask again. A lease that runs out
 * holds work at once and for good, whatever else is under way, and is a reason to ask at once; it
 * is not yet a pause, for the computer may only have slept. "Opensteer is paused" is recorded only
 * when the Account refuses, or when two attempts in a row leave this Home with no lease: the first
 * after waking often comes before the network.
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
  readonly #retry: AccountRetry;
  #timer: ReturnType<typeof setTimeout> | undefined;
  /** When the lease this process was granted runs out; null with none, or once it is over. */
  #leaseEnd: Moment | null = null;
  #grants = 0;
  #signedOut = false;

  async renewAfterSleep() {
    const before = this.#grants;
    await this.renewNow();
    if (this.#signedOut) return "signed-out" as const;
    return this.#grants > before && !this.#superseded && !this.#closed && !this.#released;
  }
  /** Which AI policy installation `#leaseEnd` owns; incremented before each `beforeAiLease`. */
  #aiTurn = 0;
  #leaseAiTurn = 0;
  /** Losing a grant never gives a guest the free models back. Keep no credential here. */
  #aiWithoutLease: "key-only" | "waiting" | "ended" | undefined;
  /** The write that ends the lease in the database too: here until it is made, or a new grant is. */
  #ending: (() => Promise<void>) | null = null;
  /** When to ask the Account again; null while it is being asked, and once it never will be. */
  #due: Moment | null = null;
  #closed = false;
  #superseded = false;
  #renewing: Promise<void> | undefined;
  /** Attempts in a row that failed and left this Home with no lease. */
  #inVain = 0;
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
    this.#retry = options.retry ?? new AccountRetry();
  }

  get superseded(): boolean {
    return this.#superseded;
  }

  /**
   * Before anything can start work: a signed-in Home is held from here on, by the row and with
   * whatever lease it holds cleared (a restart, a clock set back, or a database restored from an
   * older copy never brings one back). Then it renews once; if the Account cannot be reached, it
   * goes on held and keeps trying.
   */
  async start(): Promise<void> {
    await this.#exclusive(async () => {
      if (await this.#options.linked()) await this.#options.state.ensure();
      const row = await this.#options.state.read();
      if (row?.supersededEpoch != null) this.#superseded = true;
      else if (row) await this.#options.state.endLease();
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
    if (this.#closed || this.#superseded) return;
    this.#released = true;
    this.#due = null;
    await this.#pause(false);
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
    if (generation === null || !this.#options.account.releaseLease) return;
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
    this.#due = null;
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
      // A Home that ever was managed stays managed.
      const linked = await this.#options.linked();
      if (!linked && existing)
        throw new Error("This computer isn’t signed in to its Opensteer account");
      if (!linked) return;
      if (!existing) await this.#options.state.ensure();
      const epoch = await this.#options.state.epoch();
      const name = ((await this.#options.state.computerName()) ?? this.#options.fallbackName())
        .trim()
        .slice(0, 120);
      // Signed out or stopped meanwhile: a lease asked for now would be taken from the next start.
      if (this.#released || this.#closed) return;
      const generation = this.#generation;
      const workReady = await this.#workReady();
      const sent = this.#now();
      const answer = await this.#options.account.lease({
        deploymentId: this.#options.deploymentId,
        hostInstanceId: this.#options.hostInstanceId,
        epoch,
        ...(generation === null ? { leaseStart: this.#start } : { leaseGeneration: generation }),
        ...(workReady ? { workReady } : {}),
        mainComputer: {
          kind: this.#options.kind,
          name: name || unnamedComputer[this.#options.kind],
        },
      });
      if (this.#closed) return;
      await this.#apply(answer, epoch, generation, sent);
      next = await this.#nextRenewal();
      if (answer.status === "current" && answer.includedAi === "waiting")
        next = Math.min(next, 10_000);
      // The owner resumed work, or a move began, while this answer was on its way: say so now.
      if (workReady !== (await this.#workReady())) next = 0;
      this.#retry.succeeded();
      this.#inVain = 0;
    } catch (error) {
      if (this.#closed) return;
      const { waitMs, report } = this.#retry.failed(error);
      next = waitMs;
      if (report) this.#options.onError?.(error);
      if (!this.#superseded)
        await this.#holdAfter(error).catch((cause: unknown) => this.#options.onError?.(cause));
    } finally {
      if (!this.#superseded && !this.#released) this.#askIn(next);
    }
  }

  /**
   * Only an answer here tells this Home that the other computer took over, and until then the
   * person reads that it waits: it asks often at first, then ever less the longer that takes.
   */
  async #nextRenewal(): Promise<number> {
    const change = (await this.#options.state.read())?.change;
    if (change?.step !== "waiting" || change.ahead) return hostLeaseRenewIntervalMilliseconds;
    const since = Date.parse(String(change.pausedSince ?? change.startedAt));
    return Math.min(
      Math.max((this.#clock.wall() - since) / 10, clockCheckMs),
      hostLeaseRenewIntervalMilliseconds,
    );
  }

  /** What this Home tells the Account of its work beside the lease (`HostLeaseRequest`). */
  async #workReady(): Promise<true | undefined> {
    if (this.#options.kind !== "cloud-computer") return undefined;
    const row = await this.#options.state.read();
    // Moving away from here holds the work in this Home itself. Its Linux computer is still let in
    // and woken: Agent home is there, and goes along.
    return row?.restoreId || row?.pendingCompletionTransferId ? undefined : true;
  }

  /** Asks after `delay`, or as the lease runs out if that is sooner. */
  #askIn(delay: number): void {
    const now = this.#now();
    const left = this.#leaseEnd ? this.#until(this.#leaseEnd) : 0;
    const wait = left > 0 ? Math.min(delay, left) : delay;
    this.#due = { wall: now.wall + wait, monotonic: now.monotonic + wait };
    this.#watch();
  }

  /** Meets each moment that has come, then waits for the next, however the clocks move. */
  #watch(): void {
    clearTimeout(this.#timer);
    if (this.#closed) return;
    // Over from here on, also while the Account is being asked and however often the write fails:
    // the database counts by a clock that may be set back.
    if (this.#leaseEnd && this.#until(this.#leaseEnd) <= 0) {
      const expiredTurn = this.#leaseAiTurn;
      this.#leaseEnd = null;
      this.#dropGrant(expiredTurn);
      this.#ending = () => this.#options.state.endLease();
    }
    if (this.#ending) this.#recordEnd().catch((error: unknown) => this.#options.onError?.(error));
    if (this.#due && this.#until(this.#due) <= 0) void this.renewNow();
    const left = [this.#leaseEnd, this.#due].flatMap((at) => (at ? [this.#until(at)] : []));
    if (left.length === 0 && !this.#ending) return;
    this.#timer = setTimeout(
      () => this.#watch(),
      Math.min(clockCheckMs, ...left.filter((ms) => ms > 0)),
    );
  }

  /** Makes the write that ends the lease, unless a grant has undone it. */
  #recordEnd(): Promise<void> {
    return this.#exclusive(async () => {
      const write = this.#ending;
      await write?.();
      if (this.#ending === write) this.#ending = null;
    });
  }

  /**
   * What a failed renewal means for work here. The Account said, to this Host's own credential,
   * that it may not work: Opensteer is paused now. After anything else (unreachable, 401/403, 5xx)
   * the lease goes on running down, and Opensteer is paused once a second attempt in a row leaves
   * it with none.
   */
  async #holdAfter(error: unknown): Promise<void> {
    const refusal = error instanceof MainComputerAccountError ? error.refusal : null;
    const leased = this.#leaseEnd !== null && this.#until(this.#leaseEnd) > 0;
    this.#inVain = leased ? 0 : this.#inVain + 1;
    if (!(refusal && leaseEndingRefusals.has(refusal)) && this.#inVain !== 2) return;
    // Released by Sign out: only a Host started again after Sign in renews. Taken by a newer
    // start of this same Opensteer: asking for a new generation would take it back, and the two
    // would take it from each other forever; only starting this one again does.
    if (refusal === "main-computer-signed-out") this.#signedOut = true;
    if (refusal === "main-computer-signed-out" || refusal === "main-computer-lease-ended")
      this.#released = true;
    if (refusal === "main-computer-lease-ended") this.#generation = null;
    await this.#pause(refusal === "main-computer-lease-ended");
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
    this.#superseded = true;
    await this.#end(async () => {
      await this.#options.state.recordSuperseded({ epoch, at: new Date(this.#clock.wall()) });
      this.#options.onSuperseded?.(epoch);
    });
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
    // The computer slept between asking and using the answer: ask again.
    const inTime = () => {
      if (this.#until(end) <= 0) throw new Error("The lease ran out before it could be used");
    };
    inTime();
    const withoutLease =
      answer.includedAi === undefined
        ? undefined
        : answer.includedAi === "key-only" || answer.includedAi === "waiting"
          ? answer.includedAi
          : "ended";
    const hasGrant =
      answer.includedAi !== undefined &&
      answer.includedAi !== "key-only" &&
      answer.includedAi !== "waiting" &&
      answer.includedAi !== "ended";
    let preparedTurn: number | undefined;
    let prepared: AiLeasePreparation = { switching: false };
    let workWaited: boolean | null;
    try {
      workWaited = await this.#exclusive(async () => {
        // Not recorded once Sign out released the lease, or the keeper closed/superseded, while this renewal was in flight.
        if (this.#released || this.#closed || this.#superseded) return null;
        if (this.#options.beforeAiLease) {
          const turn = ++this.#aiTurn;
          this.#aiWithoutLease = withoutLease ?? this.#aiWithoutLease;
          preparedTurn = turn;
          const leased = this.#leaseEnd !== null && this.#until(this.#leaseEnd) > 0;
          prepared = (await this.#options.beforeAiLease(answer.includedAi, leased)) ?? prepared;
          // On a failed switch, settle the list under guest restrictions. On restart
          // the guest marker can be the only record of those restrictions.
          if (prepared.switching) this.#aiWithoutLease ??= "key-only";
          if (this.#released || this.#closed || this.#superseded) return null;
          inTime();
        }
        const row = await this.#options.state.recordLeaseRenewed({
          leaseUntil: new Date(end.wall),
          renewedAt: new Date(sent.wall),
        });
        // Released while it was recorded: the write that ends it comes next.
        if (!row || this.#released || this.#closed) return null;
        const previous = this.#leaseEnd;
        this.#leaseEnd = end;
        this.#grants++;
        if (preparedTurn !== undefined) this.#leaseAiTurn = preparedTurn;
        this.#ending = null;
        // Read only now: whatever looked for work after the last lease ran out saw it held.
        if (previous !== null && this.#until(previous) > 0) return false;
        // A sealed Home is still held; unsealing it lets go what waited.
        return mainComputerStanding(row, new Date(this.#clock.wall())) === "ok";
      });
      if (workWaited === null) {
        if (preparedTurn !== undefined) this.#dropGrant(preparedTurn);
        return;
      }
      inTime();
    } catch (error) {
      if (preparedTurn !== undefined) {
        const keepPrepared =
          hasGrant &&
          !prepared.switching &&
          !this.#released &&
          !this.#closed &&
          !this.#superseded &&
          this.#until(end) > 0 &&
          this.#leaseEnd !== null &&
          this.#until(this.#leaseEnd) > 0;
        if (keepPrepared) this.#leaseAiTurn = preparedTurn;
        else this.#dropGrant(preparedTurn);
      }
      throw error;
    }
    this.#aiWithoutLease = withoutLease;
    this.#options.onIncludedAi?.(answer.includedAi);
    if (workWaited) this.#options.onWorkMayStart?.();
    this.#options.onTransfer?.(answer.transfer, new Date(sent.wall));
    this.#options.onWaitingCloudComputer?.(answer.waitingCloudComputer ?? null);
    this.#options.onAiPlansOff?.(answer.aiPlansOff ?? []);
    await prepared.onRecorded?.();
  }

  /** The lease ends here, durably, and the apps say Opensteer is paused. */
  #pause(leaseTaken: boolean): Promise<void> {
    const at = new Date(this.#clock.wall());
    return this.#end(() => this.#options.state.recordPaused({ at, leaseTaken }));
  }

  // Only an actual current answer may say "no restriction". A pause before the first
  // reply must leave the Home's startup policy in force.
  #dropGrant(turn?: number) {
    if (turn !== undefined && turn !== this.#aiTurn) return;
    if (this.#aiWithoutLease !== undefined) this.#options.onIncludedAi?.(this.#aiWithoutLease);
  }

  /** Ends the lease now; a write that fails is made again until it is. */
  async #end(write: () => Promise<void>): Promise<void> {
    this.#leaseEnd = null;
    this.#dropGrant();
    this.#ending = write;
    try {
      await this.#recordEnd();
    } finally {
      this.#watch();
    }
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
