import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { OpensteerError } from "@opensteer/core";
import type {
  HostBackupBeginRequest,
  HostBackupCompleteRequest,
  HostLeaseReleaseRequest,
  HostLeaseRequest,
  HostLeaseResponse,
  HostTransferBeginRequest,
  TransferView,
  WaitingCloudComputer,
} from "@opensteer/control-plane-protocol/main-computer";
import type {
  HostTransferCompleteRequest,
  HostTransferCompleteResponse,
  MainComputerRefusalReason,
} from "@opensteer/control-plane-protocol/main-computer-completion";
import type { MainComputerRow } from "@opensteer/database";
import { AccountRequestError } from "../access/account-directory-client.js";
import type { PendingBackupRecord, PendingBackupStore } from "./backups.js";
import type { MainComputerAccount } from "./main-computer-account-client.js";
import {
  MainComputerAccountError,
  MainComputerAccountUnreachable,
} from "./main-computer-account-client.js";
import type { MainComputerState } from "./main-computer-state.js";

/** In-memory PendingBackupStore for unit tests. */
export class MemoryPendingBackupStore implements PendingBackupStore {
  readonly records = new Map<string, PendingBackupRecord>();
  async read(scope: string): Promise<PendingBackupRecord | null> {
    const found = this.records.get(scope);
    return found ? structuredClone(found) : null;
  }
  async write(record: PendingBackupRecord): Promise<void> {
    this.records.set(record.scope, structuredClone(record));
  }
  async clear(scope: string): Promise<void> {
    this.records.delete(scope);
  }
}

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
      leaseUntil: null,
      leaseRenewedAt: null,
      sealedTransferId: null,
      sealedAt: null,
      supersededEpoch: null,
      supersededAt: null,
      lastBackupAt: null,
      backupStartedAt: null,
      change: null,
      pendingCompletionTransferId: null,
      pendingCompletionToken: null,
      declinedCloudComputerIds: [],
      clockWrongAt: null,
      leaseTakenAt: null,
      pendingBackups: {},
      updatedAt: new Date(),
    };
  }
  async recordLeaseRenewed(input: { readonly leaseUntil: Date; readonly renewedAt: Date }) {
    this.writes.push("lease");
    if (!this.row || this.row.supersededEpoch !== null) return false;
    Object.assign(this.row, { leaseUntil: input.leaseUntil, leaseRenewedAt: input.renewedAt });
    return true;
  }
  async endLease() {
    this.writes.push("end-lease");
    if (this.row) this.row.leaseUntil = null;
  }
  async recordClockWrong(at: Date | null) {
    if (this.row) this.row.clockWrongAt = at;
  }
  async recordLeaseTaken(at: Date | null) {
    if (this.row) this.row.leaseTakenAt = at;
  }
  async recordSuperseded(input: { readonly epoch: number; readonly at: Date }) {
    this.writes.push("superseded");
    if (!this.row) return;
    this.row.supersededEpoch ??= input.epoch;
    this.row.supersededAt ??= input.at;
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
  async recordBackupRunning(at: Date | null) {
    if (this.row) this.row.backupStartedAt = at;
  }
  async recordBackupCompleted(at: Date, clearPendingScope?: string) {
    this.writes.push("backup-completed");
    if (!this.row) return;
    if (this.row.lastBackupAt === null || this.row.lastBackupAt < at) this.row.lastBackupAt = at;
    if (clearPendingScope !== undefined) {
      const { [clearPendingScope]: _cleared, ...kept } = this.row.pendingBackups;
      this.row.pendingBackups = kept;
    }
  }
  async readPendingBackup(scope: string) {
    const found = this.row?.pendingBackups[scope];
    return found === undefined ? null : structuredClone(found);
  }
  async writePendingBackup(scope: string, record: Readonly<Record<string, unknown>>) {
    if (!this.row) return;
    const kept = Object.fromEntries(
      Object.entries(this.row.pendingBackups).filter(
        ([key]) => !(scope.startsWith("transfer:") && key.startsWith("transfer:")),
      ),
    );
    this.row.pendingBackups = { ...kept, [scope]: structuredClone(record) };
  }
  async clearPendingBackup(scope: string) {
    if (!this.row) return;
    const { [scope]: _cleared, ...kept } = this.row.pendingBackups;
    this.row.pendingBackups = kept;
  }
  async writeChange(change: Readonly<Record<string, unknown>> | null) {
    this.writes.push(`change:${change === null ? "null" : String(change.step)}`);
    if (this.row) this.row.change = change === null ? null : { ...change };
  }
  async recordDeclinedCloudComputer(computerId: string) {
    this.writes.push(`declined:${computerId}`);
    if (this.row && !this.row.declinedCloudComputerIds.includes(computerId)) {
      this.row.declinedCloudComputerIds = [...this.row.declinedCloudComputerIds, computerId];
    }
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
  readonly leases: HostLeaseRequest[] = [];
  readonly releases: { readonly request: HostLeaseReleaseRequest; readonly timeoutMs?: number }[] =
    [];
  readonly calls: string[] = [];
  readonly backups = new Map<
    string,
    {
      readonly request: HostBackupBeginRequest;
      readonly parts: Map<number, Uint8Array>;
      state: "open" | "completed" | "aborted";
      complete?: HostBackupCompleteRequest;
      completedAt?: string;
    }
  >();
  readonly dataKey = randomBytes(32).toString("base64");
  partSizeBytes = 5 * 1024 * 1024;
  failPartUploads = 0;
  failComplete = false;
  /** Completes the backup on the Account side, then throws unreachable as if the response was lost. */
  loseCompleteResponses = 0;
  #backups = 0;

  #reach(call: string) {
    this.calls.push(call);
    if (!this.reachable) throw new MainComputerAccountUnreachable(new Error("offline"));
  }

  /** The Account's current lease generation, and whether it was released at Sign out. */
  generation = 0;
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
    if (request.leaseGeneration !== undefined) {
      if (request.leaseGeneration !== this.generation) refuse("main-computer-lease-ended");
      if (this.signedOut) refuse("main-computer-signed-out");
    }
    if (this.refusal) refuse(this.refusal);
    if (request.leaseGeneration === undefined) this.generation += 1;
    this.signedOut = false;
    return {
      status: "current",
      epoch: this.epoch,
      leaseSeconds: this.leaseSeconds,
      leaseGeneration: this.generation,
      transfer: this.transfer,
      ...(this.waitingCloudComputer ? { waitingCloudComputer: this.waitingCloudComputer } : {}),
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
  async beginBackup(request: HostBackupBeginRequest) {
    this.#reach("backup.begin");
    for (const [existingId, existing] of this.backups) {
      if (
        existing.state !== "aborted" &&
        existing.request.deploymentId === request.deploymentId &&
        existing.request.archiveId === request.archiveId &&
        existing.request.epoch === request.epoch
      ) {
        if (existing.state === "completed") {
          throw new AccountRequestError({
            request: "Backup begin returned HTTP 409",
            status: 409,
          });
        }
        return { backupId: existingId, dataKey: this.dataKey, partSizeBytes: this.partSizeBytes };
      }
    }
    const backupId = `bkp_${++this.#backups}`;
    this.backups.set(backupId, { request, parts: new Map(), state: "open" });
    return { backupId, dataKey: this.dataKey, partSizeBytes: this.partSizeBytes };
  }
  async backupPart(backupId: string, partNumber: number) {
    this.#reach(`backup.part:${partNumber}`);
    return {
      url: `https://storage.example/${backupId}/${partNumber}`,
      headers: { "x-part": String(partNumber) },
    };
  }
  async uploadPart(target: { readonly url: string }, body: Uint8Array) {
    this.#reach("backup.upload");
    if (this.failPartUploads > 0) {
      this.failPartUploads -= 1;
      throw new MainComputerAccountUnreachable(new Error("upload dropped"));
    }
    const [, , , backupId, part] = target.url.split("/");
    this.backups.get(backupId!)!.parts.set(Number(part), Uint8Array.from(body));
    return `"etag-${part}"`;
  }
  async completeBackup(backupId: string, request: HostBackupCompleteRequest) {
    this.#reach("backup.complete");
    if (this.failComplete) throw new Error("complete refused");
    const backup = this.backups.get(backupId);
    if (!backup || backup.state === "aborted") {
      throw new AccountRequestError({
        request: "Backup complete returned HTTP 404",
        status: 404,
      });
    }
    if (backup.state === "completed") {
      if (
        backup.complete?.sizeBytes !== request.sizeBytes ||
        !isDeepStrictEqual(backup.complete.manifest, request.manifest)
      ) {
        throw new AccountRequestError({
          request: "Backup complete returned HTTP 409",
          status: 409,
        });
      }
      if (this.loseCompleteResponses > 0) {
        this.loseCompleteResponses -= 1;
        throw new MainComputerAccountUnreachable(new Error("complete response lost"));
      }
      return { backupId, completedAt: backup.completedAt! };
    }
    backup.state = "completed";
    backup.complete = request;
    backup.completedAt = new Date().toISOString();
    if (this.loseCompleteResponses > 0) {
      this.loseCompleteResponses -= 1;
      throw new MainComputerAccountUnreachable(new Error("complete response lost"));
    }
    return { backupId, completedAt: backup.completedAt };
  }
  async abortBackup(backupId: string) {
    this.#reach("backup.abort");
    const backup = this.backups.get(backupId);
    if (backup) backup.state = "aborted";
  }
  readonly transfers: { request: HostTransferBeginRequest; backupId?: string }[] = [];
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
  async attachTransferArchive(transferId: string, backupId: string) {
    this.#reach("transfer.archive");
    if (this.transfer?.transferId === transferId) {
      this.transfer = { ...this.transfer, state: "ready" };
      this.transfers.at(-1)!.backupId = backupId;
    }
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
