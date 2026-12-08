import {
  beginLeaseGeneration,
  endLease,
  ensureMainComputerRow,
  readMainComputer,
  readMainComputerName,
  recordBackupCompleted,
  recordBackupRunning,
  recordClockSeen,
  recordClockWrong,
  recordDeclinedCloudComputer,
  recordLeaseRenewed,
  recordSuperseded,
  recordTransferCompleted,
  releaseLeaseLocally,
  sealMainComputer,
  unsealMainComputer,
  writeMainComputerChange,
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
  /** Whether it was recorded: never for an older generation than the row's. */
  recordLeaseRenewed(input: {
    readonly leaseUntil: Date;
    readonly renewedAt: Date;
    readonly generation: number;
  }): Promise<boolean>;
  /** Clears the lease, so no clock can make it current again. */
  endLease(): Promise<void>;
  /** Sign out: clears the lease and moves the generation on, before the release is sent. */
  releaseLocally(): Promise<void>;
  /** A Host start: the generation its renewals carry. */
  beginGeneration(): Promise<number>;
  recordClockSeen(now: Date): Promise<void>;
  recordClockWrong(at: Date | null): Promise<void>;
  recordSuperseded(input: { readonly epoch: number; readonly at: Date }): Promise<void>;
  recordTransferCompleted(input: {
    readonly transferId: string;
    readonly deploymentCredential: string;
    readonly issuer?: string;
  }): Promise<boolean>;
  seal(input: { readonly transferId: string; readonly at: Date }): Promise<void>;
  unseal(transferId: string): Promise<boolean>;
  recordBackupRunning(at: Date | null): Promise<void>;
  recordBackupCompleted(at: Date): Promise<void>;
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
    releaseLocally: () => releaseLeaseLocally(database),
    beginGeneration: () => beginLeaseGeneration(database),
    recordClockSeen: (now) => recordClockSeen(database, now),
    recordClockWrong: (at) => recordClockWrong(database, at),
    recordSuperseded: (input) => recordSuperseded(database, input),
    recordTransferCompleted: (input) => recordTransferCompleted(database, input),
    seal: (input) => sealMainComputer(database, input),
    unseal: (transferId) => unsealMainComputer(database, transferId),
    recordBackupRunning: (at) => recordBackupRunning(database, at),
    recordBackupCompleted: (at) => recordBackupCompleted(database, at),
    writeChange: (change) => writeMainComputerChange(database, change),
    recordDeclinedCloudComputer: (computerId) => recordDeclinedCloudComputer(database, computerId),
    computerName: () => readMainComputerName(database),
  };
}
