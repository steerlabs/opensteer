import {
  clearPendingBackup,
  endLease,
  ensureMainComputerRow,
  readMainComputer,
  readMainComputerName,
  readPendingBackup,
  recordBackupCompleted,
  recordBackupRunning,
  recordClockWrong,
  recordLeaseTaken,
  recordDeclinedCloudComputer,
  recordLeaseRenewed,
  recordSuperseded,
  recordTransferCompleted,
  sealMainComputer,
  unsealMainComputer,
  writeMainComputerChange,
  writePendingBackup,
  type DatabaseSchema,
  type MainComputerRow,
} from "@opensteer/database";
import type { Kysely } from "kysely";

/** The main computer's row and the writes its services make, over the Home database. */
export interface MainComputerState {
  read(): Promise<MainComputerRow | undefined>;
  /** The epoch this Home's Deployment holds. */
  epoch(): Promise<number>;
  ensure(): Promise<void>;
  /** Whether it was recorded: never once superseded. */
  recordLeaseRenewed(input: {
    readonly leaseUntil: Date;
    readonly renewedAt: Date;
  }): Promise<boolean>;
  /** Clears the lease, so no clock can make it current again. */
  endLease(): Promise<void>;
  recordClockWrong(at: Date | null): Promise<void>;
  /** A newer start of this same Opensteer holds the lease (`at`), or this Host asks anew (null). */
  recordLeaseTaken(at: Date | null): Promise<void>;
  recordSuperseded(input: { readonly epoch: number; readonly at: Date }): Promise<void>;
  recordTransferCompleted(input: {
    readonly transferId: string;
    readonly deploymentCredential: string;
    readonly issuer?: string;
  }): Promise<boolean>;
  seal(input: { readonly transferId: string; readonly at: Date }): Promise<void>;
  unseal(transferId: string): Promise<boolean>;
  recordBackupRunning(at: Date | null): Promise<void>;
  /** Also clears the pending backup `clearPendingScope`, in the same write. */
  recordBackupCompleted(at: Date, clearPendingScope?: string): Promise<void>;
  /** The backup of this database in flight for a scope (`backups.ts`), or null. */
  readPendingBackup(scope: string): Promise<unknown>;
  writePendingBackup(scope: string, record: Readonly<Record<string, unknown>>): Promise<void>;
  clearPendingBackup(scope: string): Promise<void>;
  writeChange(change: Readonly<Record<string, unknown>> | null): Promise<void>;
  recordDeclinedCloudComputer(computerId: string): Promise<void>;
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
    recordLeaseTaken: (at) => recordLeaseTaken(database, at),
    recordSuperseded: (input) => recordSuperseded(database, input),
    recordTransferCompleted: (input) => recordTransferCompleted(database, input),
    seal: (input) => sealMainComputer(database, input),
    unseal: (transferId) => unsealMainComputer(database, transferId),
    recordBackupRunning: (at) => recordBackupRunning(database, at),
    recordBackupCompleted: (at, clearPendingScope) =>
      recordBackupCompleted(database, at, clearPendingScope),
    readPendingBackup: (scope) => readPendingBackup(database, scope),
    writePendingBackup: (scope, record) => writePendingBackup(database, scope, record),
    clearPendingBackup: (scope) => clearPendingBackup(database, scope),
    writeChange: (change) => writeMainComputerChange(database, change),
    recordDeclinedCloudComputer: (computerId) => recordDeclinedCloudComputer(database, computerId),
    computerName: () => readMainComputerName(database),
  };
}
