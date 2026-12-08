import { DeploymentIdSchema, HostInstanceIdSchema } from "@opensteer/core";
import { z } from "zod";

/**
 * The main computer's lease on its Opensteer.
 *
 * One Deployment runs on one computer at a time. The Account is the only place that can say which:
 * it pins (`deploymentId`, `epoch`, the active Host instance) and hands that instance a lease it
 * must keep renewing. A Host whose lease has run out starts no work until the Account confirms it
 * is still current, and a Host the Account has moved on from learns so here and never starts work
 * again. The epoch only ever rises, by one, when the Account moves the Deployment to another
 * computer.
 */
export const hostLeasePath = "/v1/host/lease";

/**
 * How long a granted lease lasts, and how often its holder renews it.
 *
 * The lifetime is the longest a main computer keeps starting work while it cannot reach the
 * Account, and also the longest a Restore onto another computer waits after the old one was last
 * heard from. The Account adds `hostLeaseClockMargin` on its side before it treats a lease as
 * over, and the Host subtracts it, so neither clock's error can make two computers current.
 */
export const hostLeaseLifetimeMilliseconds = 60 * 60 * 1_000;
export const hostLeaseRenewIntervalMilliseconds = 5 * 60 * 1_000;
export const hostLeaseClockMarginMilliseconds = 2 * 60 * 1_000;

export const MainComputerKindSchema = z.enum(["mac", "cloud-computer"]);
export type MainComputerKind = z.infer<typeof MainComputerKindSchema>;

export const HostLeaseRequestSchema = z.strictObject({
  deploymentId: DeploymentIdSchema,
  hostInstanceId: HostInstanceIdSchema,
  /** The epoch this Host believes it holds, from its own database. */
  epoch: z.number().int().min(1),
  /**
   * The lease generation the Account issued this Host process, from the answer to its first
   * renewal. Absent on that first renewal after every start: the Account then issues a new one
   * (and every earlier one stops being current). Present, it is renewed only while it is the
   * Account's current generation and not released.
   */
  leaseGeneration: z.number().int().min(1).max(2_147_483_647).optional(),
  /**
   * A value this Host process made when it started, sent while it holds no generation. The same
   * start asking again (its first answer was lost, or its first request arrived after its own
   * retry) is answered with the one generation that start was given, never a newer one.
   */
  leaseStart: z.string().min(16).max(64).optional(),
  /** The computer's own name as its owner sees it ("Tim's MacBook Pro"), for other devices. */
  mainComputer: z.strictObject({
    kind: MainComputerKindSchema,
    name: z.string().trim().min(1).max(120),
  }),
});
export type HostLeaseRequest = z.infer<typeof HostLeaseRequestSchema>;

/** Sent by the current lease holder on sign-out to end its lease immediately. */
export const HostLeaseReleaseRequestSchema = z.strictObject({
  deploymentId: DeploymentIdSchema,
  hostInstanceId: HostInstanceIdSchema,
  /** The epoch this Host believes it holds, from its own database. */
  epoch: z.number().int().min(1),
  /**
   * The generation the Account issued this Host process. Only the current one is released; from
   * then on no renewal of it (one already in flight included) is granted.
   */
  leaseGeneration: z.number().int().min(1).max(2_147_483_647),
});
export type HostLeaseReleaseRequest = z.infer<typeof HostLeaseReleaseRequestSchema>;

/**
 * `released: false` when the generation was not the current one (a later start of this Host took
 * a newer one, or it was released already): nothing changed. Either way the sender holds no lease.
 */
export const HostLeaseReleaseResponseSchema = z.strictObject({
  released: z.boolean(),
});
export type HostLeaseReleaseResponse = z.infer<typeof HostLeaseReleaseResponseSchema>;

/** A Cloud Computer bought for this account that is booted and waiting to adopt this Opensteer. */
export const WaitingCloudComputerSchema = z.strictObject({
  computerId: z.string().min(1).max(255),
  name: z.string().trim().min(1).max(120),
});
export type WaitingCloudComputer = z.infer<typeof WaitingCloudComputerSchema>;

export const TransferIdSchema = z.string().min(1).max(128);
export const TransferKindSchema = z.enum(["change", "restore"]);
export const TransferStateSchema = z.enum([
  /** The source is sealing and writing the archive. */
  "preparing",
  /** The archive is attached; the target may adopt it. */
  "ready",
  /** The target adopted it and the Account flipped the epoch. Final. */
  "completed",
  /** Abandoned before the flip. Final; the source is still the main computer. */
  "cancelled",
]);
export type TransferState = z.infer<typeof TransferStateSchema>;

export const TransferTargetSchema = z.discriminatedUnion("kind", [
  /**
   * A Mac that is already one of this Opensteer's devices. `deviceId` is the Home's id for it;
   * the Account only carries it so that Mac can recognise the transfer as its own.
   */
  z.object({
    kind: z.literal("device"),
    deviceId: z.string().min(1).max(255),
    name: z.string().trim().min(1).max(120),
  }),
  /** A Cloud Computer this account bought to move Opensteer onto. */
  z.object({ kind: z.literal("cloud-computer"), computerId: z.string().min(1).max(255) }),
]);
export type TransferTarget = z.infer<typeof TransferTargetSchema>;

/**
 * Read by apps that update on their own schedule (the account's listing carries it), so it and
 * its target tolerate fields a newer Account adds.
 */
export const TransferViewSchema = z.object({
  transferId: TransferIdSchema,
  kind: TransferKindSchema,
  state: TransferStateSchema,
  target: TransferTargetSchema.nullable(),
});
export type TransferView = z.infer<typeof TransferViewSchema>;

/** What a renewed lease also tells the current main computer about a change it started. */
export const HostLeaseTransferSchema = TransferViewSchema.nullable();

export const HostLeaseResponseSchema = z.discriminatedUnion("status", [
  /** This instance is the main computer for `epoch` and may start work for `leaseSeconds`. */
  z.strictObject({
    status: z.literal("current"),
    epoch: z.number().int().min(1),
    /** Counted by the Host from the moment it sent the request, never from when the answer came. */
    leaseSeconds: z.number().int().min(1),
    /** The generation this lease is under: issued anew on a start's first renewal, else echoed. */
    leaseGeneration: z.number().int().min(1).max(2_147_483_647),
    /**
     * The transfer this Deployment has open, if any, so a sealed source learns that its change was
     * cancelled. Its completion arrives as `superseded`.
     */
    transfer: HostLeaseTransferSchema,
    /**
     * Present while a paid Cloud Computer of this account is booted far enough to adopt this
     * Deployment and no transfer is open, so this Mac moves Opensteer onto it automatically.
     */
    waitingCloudComputer: WaitingCloudComputerSchema.optional(),
  }),
  /**
   * The Account has moved this Deployment to another computer at `epoch`. Final: this instance
   * stops starting work for good and its computer becomes an ordinary device.
   */
  z.strictObject({
    status: z.literal("superseded"),
    epoch: z.number().int().min(2),
  }),
]);
export type HostLeaseResponse = z.infer<typeof HostLeaseResponseSchema>;

/**
 * Backups of Opensteer, written by its Host wherever it runs (a Mac or a Cloud Computer).
 *
 * A backup is one sealed deployment archive (`@opensteer/deployment-archive`). The Account makes
 * the data key, hands it to the Host once to seal with, and keeps only the wrapped key beside the
 * backup's row, so deleting that row makes the stored bytes unreadable. The bytes go straight to
 * storage in parts through URLs the Account signs; the Account never sees them.
 */
export const hostBackupsPath = "/v1/host/backups";
export const hostBackupPartsPath = (backupId: string) =>
  `${hostBackupsPath}/${encodeURIComponent(backupId)}/parts`;
export const hostBackupCompletePath = (backupId: string) =>
  `${hostBackupsPath}/${encodeURIComponent(backupId)}/complete`;
export const hostBackupPath = (backupId: string) =>
  `${hostBackupsPath}/${encodeURIComponent(backupId)}`;

export const BackupIdSchema = z.string().min(1).max(128);
const Base64KeySchema = z.string().regex(/^[A-Za-z0-9+/]{43}=$/, "A 32-byte key in base64");

export const HostBackupBeginRequestSchema = z.strictObject({
  deploymentId: DeploymentIdSchema,
  hostInstanceId: HostInstanceIdSchema,
  epoch: z.number().int().min(1),
  archiveId: z.string().min(1).max(128),
  /** True when the Home was sealed first, so the archive holds everything it will ever do here. */
  quiesced: z.boolean(),
});
export type HostBackupBeginRequest = z.infer<typeof HostBackupBeginRequestSchema>;

export const HostBackupBeginResponseSchema = z.strictObject({
  backupId: BackupIdSchema,
  /** The key to seal this one archive with. Never stored by the Host. */
  dataKey: Base64KeySchema,
  /** Every part but the last is exactly this many bytes. */
  partSizeBytes: z
    .number()
    .int()
    .min(5 * 1024 * 1024),
});
export type HostBackupBeginResponse = z.infer<typeof HostBackupBeginResponseSchema>;

export const HostBackupPartRequestSchema = z.strictObject({
  partNumber: z.number().int().min(1).max(10_000),
});
/** Where to `PUT` one part. The storage's `ETag` response header is the part's receipt. */
export const HostBackupPartResponseSchema = z.strictObject({
  url: z.url(),
  headers: z.record(z.string(), z.string()),
});
export type HostBackupPartResponse = z.infer<typeof HostBackupPartResponseSchema>;

export const BackupManifestSummarySchema = z.strictObject({
  archiveId: z.string().min(1).max(128),
  createdAt: z.iso.datetime({ offset: true }),
  quiesced: z.boolean(),
  sourceEpoch: z.number().int().min(1),
  hostVersion: z.string().min(1).max(64),
  postgresMajor: z.number().int().min(1),
  latestMigration: z.string().min(1).max(255),
});
export type BackupManifestSummary = z.infer<typeof BackupManifestSummarySchema>;

export const HostBackupCompleteRequestSchema = z.strictObject({
  parts: z
    .array(
      z.strictObject({
        partNumber: z.number().int().min(1).max(10_000),
        etag: z.string().min(1).max(256),
      }),
    )
    .min(1)
    .max(10_000),
  sizeBytes: z.number().int().min(1),
  manifest: BackupManifestSummarySchema,
});
export type HostBackupCompleteRequest = z.infer<typeof HostBackupCompleteRequestSchema>;
export const HostBackupCompleteResponseSchema = z.strictObject({
  backupId: BackupIdSchema,
  completedAt: z.iso.datetime({ offset: true }),
});

/**
 * Moving Opensteer to another computer.
 *
 * A change is started by the main computer itself after its owner asks for it there: the Home
 * seals (starts no more work, settles what is running), writes one quiesced backup, and attaches
 * it. The target computer then adopts that archive and the Account flips the epoch to it in one
 * step; until that flip the source is still the main computer, and if the transfer is cancelled
 * it unseals and carries on. A restore has no source: the Account allows it only once the old
 * main computer's lease has run out, and it adopts the newest backup.
 */
export const hostTransfersPath = "/v1/host/transfers";
export const hostTransferArchivePath = (transferId: string) =>
  `${hostTransfersPath}/${encodeURIComponent(transferId)}/archive`;
export const hostTransferPath = (transferId: string) =>
  `${hostTransfersPath}/${encodeURIComponent(transferId)}`;

export const HostTransferBeginRequestSchema = z.strictObject({
  deploymentId: DeploymentIdSchema,
  hostInstanceId: HostInstanceIdSchema,
  epoch: z.number().int().min(1),
  target: TransferTargetSchema,
});
export type HostTransferBeginRequest = z.infer<typeof HostTransferBeginRequestSchema>;
/** Starting the same change again returns the transfer already open for it. */
export const HostTransferBeginResponseSchema = z.strictObject({
  transferId: TransferIdSchema,
  state: TransferStateSchema,
});

/** Attaches the quiesced backup this Host just completed; the transfer becomes `ready`. */
export const HostTransferArchiveRequestSchema = z.strictObject({ backupId: BackupIdSchema });
