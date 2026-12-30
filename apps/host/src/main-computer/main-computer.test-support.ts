import { OpensteerError } from "@opensteer/core";
import type {
  HostLeaseReleaseRequest,
  HostLeaseRequest,
  HostLeaseResponse,
  HostTransferArchiveRequest,
  HostTransferBeginRequest,
  HostTransferCopyRequest,
  TransferView,
  WaitingCloudComputer,
} from "@opensteer/control-plane-protocol/main-computer";
import type {
  HostTransferCompleteRequest,
  HostTransferCompleteResponse,
  MainComputerRefusalReason,
} from "@opensteer/control-plane-protocol/main-computer-completion";
import type { MainComputerRow, MainComputerStayed } from "@opensteer/database";
import type { MainComputerAccount } from "./main-computer-account-client.js";
import { AccountUnreachable } from "../access/account-directory-client.js";
import { MainComputerAccountError } from "./main-computer-account-client.js";
import type { MainComputerState } from "./main-computer-state.js";

/** The `main_computer` row and its writes, in memory, with the database's rules. */
export class MemoryMainComputerState implements MainComputerState {
  row: MainComputerRow | undefined;
  deploymentEpoch = 1;
  name: string | null = "Tim's MacBook Pro";
  credential: string | null = null;
  readonly writes: string[] = [];

  async read() {
    return this.row ? { ...this.row } : undefined;
  }
  async epoch() {
    return this.deploymentEpoch;
  }
  async ensure() {
    this.row ??= {
      singletonKey: "primary",
      restoreId: null,
      restoreStandalone: false,
      leaseUntil: null,
      leaseRenewedAt: null,
      sealedTransferId: null,
      sealedAt: null,
      supersededEpoch: null,
      supersededAt: null,
      lastBackupAt: null,
      backupStartedAt: null,
      change: null,
      stayed: null,
      pendingCompletionTransferId: null,
      pendingCompletionToken: null,
      waitingCloudComputerId: null,
      declinedCloudComputerIds: [],
      clockWrongAt: null,
      leaseTakenAt: null,
      pausedAt: null,
      pendingBackups: {},
      updatedAt: new Date(),
    };
  }
  async recordLeaseRenewed(input: { readonly leaseUntil: Date; readonly renewedAt: Date }) {
    this.writes.push("lease");
    if (!this.row || this.row.supersededEpoch !== null) return undefined;
    Object.assign(this.row, {
      leaseUntil: input.leaseUntil,
      leaseRenewedAt: input.renewedAt,
      pausedAt: null,
    });
    return this.read();
  }
  async endLease() {
    this.writes.push("end-lease");
    if (this.row) this.row.leaseUntil = null;
  }
  async recordClockWrong(at: Date | null) {
    if (this.row) this.row.clockWrongAt = at;
  }
  async recordPaused(input: { readonly at: Date; readonly leaseTaken: boolean }) {
    this.writes.push("paused");
    if (!this.row) return;
    this.row.leaseUntil = null;
    this.row.pausedAt ??= input.at;
    this.row.leaseTakenAt = input.leaseTaken ? input.at : null;
  }
  async recordSuperseded(input: { readonly epoch: number; readonly at: Date }) {
    this.writes.push("superseded");
    if (!this.row) return;
    this.row.supersededEpoch ??= input.epoch;
    this.row.supersededAt ??= input.at;
    if (this.row.change) {
      const { dataKey: _dataKey, downloadToken: _downloadToken, ...change } = this.row.change;
      this.row.change = change;
    }
    this.row.leaseUntil = null;
    this.row.pendingCompletionTransferId = null;
    this.row.pendingCompletionToken = null;
  }
  async recordTransferCompleted(input: {
    readonly transferId: string;
    readonly deploymentCredential: string;
    readonly issuer?: string;
  }) {
    this.writes.push(`transfer-completed:${input.transferId}`);
    if (
      !this.row ||
      this.row.supersededEpoch !== null ||
      this.row.pendingCompletionTransferId !== input.transferId
    )
      return false;
    this.row.pendingCompletionTransferId = null;
    this.row.pendingCompletionToken = null;
    this.row.leaseUntil = null;
    this.row.leaseRenewedAt = null;
    this.row.clockWrongAt = null;
    this.credential = input.deploymentCredential;
    return true;
  }
  async seal(input: { readonly transferId: string; readonly at: Date }) {
    this.writes.push(`seal:${input.transferId}`);
    if (
      !this.row ||
      this.row.supersededEpoch !== null ||
      (this.row.sealedTransferId !== null && this.row.sealedTransferId !== input.transferId)
    )
      throw new OpensteerError({ code: "conflict", message: "already sealed" });
    this.row.sealedTransferId = input.transferId;
    this.row.sealedAt = input.at;
  }
  async unseal(transferId: string) {
    this.writes.push(`unseal:${transferId}`);
    if (!this.row || this.row.sealedTransferId !== transferId || this.row.supersededEpoch !== null)
      return false;
    this.row.sealedTransferId = null;
    this.row.sealedAt = null;
    return true;
  }
  async writeChange(
    change: Readonly<Record<string, unknown>> | null,
    stayed: MainComputerStayed | null = null,
  ) {
    this.writes.push(`change:${change === null ? "null" : String(change.step)}`);
    if (!this.row) return;
    this.row.change = change === null ? null : { ...change };
    this.row.stayed = stayed;
  }
  async recordDeclinedCloudComputer(computerId: string) {
    this.writes.push(`declined:${computerId}`);
    if (this.row && !this.row.declinedCloudComputerIds.includes(computerId)) {
      this.row.declinedCloudComputerIds = [...this.row.declinedCloudComputerIds, computerId];
    }
  }
  async recordWaitingCloudComputer(computerId: string | null) {
    if (this.row) this.row.waitingCloudComputerId = computerId;
  }
  async computerName() {
    return this.name;
  }
}

/** An in-memory Account answering the main-computer contract. */
export class FakeMainComputerAccount implements MainComputerAccount {
  reachable = true;
  epoch = 1;
  supersededAt: number | null = null;
  leaseSeconds = 3_600;
  transfer: TransferView | null = null;
  waitingCloudComputer: WaitingCloudComputer | undefined;
  aiPlansOff: string[] | undefined;
  includedAi: string | undefined;
  readonly leases: HostLeaseRequest[] = [];
  readonly releases: { readonly request: HostLeaseReleaseRequest; readonly timeoutMs?: number }[] =
    [];
  readonly calls: string[] = [];
  #reach(call: string) {
    this.calls.push(call);
    if (!this.reachable) throw new AccountUnreachable(new Error("offline"));
  }

  /** The Account's current lease generation, and whether it was released at Sign out. */
  generation = 0;
  /** The start each generation was issued to, in order. */
  readonly #starts: string[] = [];
  signedOut = false;
  /** Every renewal is refused with this reason (409), as the Account would for a valid credential. */
  refusal: MainComputerRefusalReason | null = null;

  async lease(request: HostLeaseRequest): Promise<HostLeaseResponse> {
    this.#reach("lease");
    this.leases.push(request);
    if (this.supersededAt !== null) return { status: "superseded", epoch: this.supersededAt };
    const refuse = (refusal: MainComputerRefusalReason) => {
      throw new MainComputerAccountError({
        request: "Lease API returned HTTP 409",
        status: 409,
        refusal,
      });
    };
    // One start is given one generation, however often it asks for its first.
    const start = this.#starts.indexOf(request.leaseStart ?? "") + 1 || undefined;
    const generation = request.leaseGeneration ?? start;
    if (generation !== undefined) {
      if (generation !== this.generation) refuse("main-computer-lease-ended");
      if (this.signedOut) refuse("main-computer-signed-out");
    }
    if (this.refusal) refuse(this.refusal);
    if (generation === undefined) this.generation = this.#starts.push(request.leaseStart ?? "");
    this.signedOut = false;
    return {
      status: "current",
      epoch: this.epoch,
      leaseSeconds: this.leaseSeconds,
      leaseGeneration: this.generation,
      transfer: this.transfer,
      ...(this.waitingCloudComputer ? { waitingCloudComputer: this.waitingCloudComputer } : {}),
      ...(this.aiPlansOff ? { aiPlansOff: this.aiPlansOff } : {}),
      ...(this.includedAi ? { includedAi: this.includedAi } : {}),
    };
  }
  async releaseLease(
    request: HostLeaseReleaseRequest,
    options?: { readonly timeoutMs?: number },
  ): Promise<void> {
    this.#reach("lease.release");
    if (request.leaseGeneration === this.generation) this.signedOut = true;
    this.releases.push({
      request,
      ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    });
  }
  readonly transfers: {
    request: HostTransferBeginRequest;
    archive?: HostTransferArchiveRequest;
  }[] = [];
  async beginTransfer(request: HostTransferBeginRequest) {
    this.#reach("transfer.begin");
    if (!this.transfer || this.transfer.state === "cancelled") {
      this.transfers.push({ request });
      this.transfer = {
        transferId: `trf_${this.transfers.length}`,
        kind: "change",
        state: "preparing",
        target:
          request.target.kind === "device"
            ? request.target
            : { kind: "cloud-computer", computerId: request.target.computerId },
      };
    }
    return { transferId: this.transfer.transferId, state: this.transfer.state };
  }
  async attachTransferArchive(transferId: string, request: HostTransferArchiveRequest) {
    this.#reach("transfer.archive");
    if (this.transfer?.transferId === transferId) {
      this.transfer = { ...this.transfer, state: "ready" };
      this.transfers.at(-1)!.archive = request;
    }
  }
  /** An Account from before copies answers the offer as a path it does not know. */
  takesCopies = true;
  readonly copies: HostTransferCopyRequest[] = [];
  async offerTransferCopy(_transferId: string, request: HostTransferCopyRequest) {
    this.#reach("transfer.copy");
    if (!this.takesCopies)
      throw new MainComputerAccountError({
        request: "Transfer copy API returned HTTP 404",
        status: 404,
        refusal: null,
      });
    this.copies.push(request);
  }
  async cancelTransfer(transferId: string) {
    this.#reach("transfer.cancel");
    if (this.transfer?.transferId === transferId)
      this.transfer = { ...this.transfer, state: "cancelled" };
  }
  readonly completions: { transferId: string; request: HostTransferCompleteRequest }[] = [];
  completeResponse: HostTransferCompleteResponse | null = null;
  completeError: Error | null = null;
  async completeTransfer(
    transferId: string,
    request: HostTransferCompleteRequest,
  ): Promise<HostTransferCompleteResponse> {
    this.#reach("transfer.complete");
    this.completions.push({ transferId, request });
    if (this.completeError) throw this.completeError;
    return (
      this.completeResponse ?? {
        deploymentCredential: `cred_${transferId}`,
        epoch: request.proof.document.fromEpoch + 1,
      }
    );
  }
}

/** Two clocks a test moves by hand: the wall clock and a monotonic one. */
export class ManualLeaseClock {
  wallMs: number;
  monotonicMs = 1_000;
  constructor(start = Date.parse("2026-12-07T12:00:00.000Z")) {
    this.wallMs = start;
  }
  readonly wall = () => this.wallMs;
  readonly monotonic = () => this.monotonicMs;
  advance(ms: number) {
    this.wallMs += ms;
    this.monotonicMs += ms;
  }
}
