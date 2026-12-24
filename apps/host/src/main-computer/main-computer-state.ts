import {
  endLease,
  ensureMainComputerRow,
  readMainComputer,
  readMainComputerName,
  recordClockWrong,
  recordPaused,
  recordDeclinedCloudComputer,
  recordWaitingCloudComputer,
  recordLeaseRenewed,
  recordSuperseded,
  recordTransferCompleted,
  sealMainComputer,
  unsealMainComputer,
  writeMainComputerChange,
  type DatabaseSchema,
  type MainComputerRow,
  type MainComputerStayed,
} from "@opensteer/database";
import type { Kysely } from "kysely";

/** The main computer's row and the writes its services make, over the Home database. */
export interface MainComputerState {
  read(): Promise<MainComputerRow | undefined>;
  /** The epoch this Home's Deployment holds. */
  epoch(): Promise<number>;
  ensure(): Promise<void>;
  /** The row it was recorded in; undefined when it was not, as never once superseded. */
  recordLeaseRenewed(input: {
    readonly leaseUntil: Date;
    readonly renewedAt: Date;
  }): Promise<MainComputerRow | undefined>;
  /** Clears the lease, so no clock can make it current again. */
  endLease(): Promise<void>;
  recordClockWrong(at: Date | null): Promise<void>;
  /** Asked for a lease, the Account gave none: it ends any held here, and the apps say so. */
  recordPaused(input: { readonly at: Date; readonly leaseTaken: boolean }): Promise<void>;
  recordSuperseded(input: { readonly epoch: number; readonly at: Date }): Promise<void>;
  recordTransferCompleted(input: {
    readonly transferId: string;
    readonly deploymentCredential: string;
    readonly issuer?: string;
  }): Promise<boolean>;
  seal(input: { readonly transferId: string; readonly at: Date }): Promise<void>;
  unseal(transferId: string): Promise<boolean>;
  /** `stayed`: why a move ended by itself. Every other write clears it. */
  writeChange(
    change: Readonly<Record<string, unknown>> | null,
    stayed?: MainComputerStayed,
  ): Promise<void>;
  recordDeclinedCloudComputer(computerId: string): Promise<void>;
  recordWaitingCloudComputer(computerId: string | null): Promise<void>;
  computerName(): Promise<string | null>;
}

export function databaseMainComputerState(database: Kysely<DatabaseSchema>): MainComputerState {
  return {
    read: () => readMainComputer(database),
    epoch: async () =>
      (
        await database
          .selectFrom("deployments")
          .select("epoch")
          .where("singletonKey", "=", "primary")
          .executeTakeFirstOrThrow()
      ).epoch,
    ensure: () => ensureMainComputerRow(database),
    recordLeaseRenewed: (input) => recordLeaseRenewed(database, input),
    endLease: () => endLease(database),
    recordClockWrong: (at) => recordClockWrong(database, at),
    recordPaused: (input) => recordPaused(database, input),
    recordSuperseded: (input) => recordSuperseded(database, input),
    recordTransferCompleted: (input) => recordTransferCompleted(database, input),
    seal: (input) => sealMainComputer(database, input),
    unseal: (transferId) => unsealMainComputer(database, transferId),
    writeChange: (change, stayed) => writeMainComputerChange(database, change, stayed),
    recordDeclinedCloudComputer: (computerId) => recordDeclinedCloudComputer(database, computerId),
    recordWaitingCloudComputer: (computerId) => recordWaitingCloudComputer(database, computerId),
    computerName: () => readMainComputerName(database),
  };
}
