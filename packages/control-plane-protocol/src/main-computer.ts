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
  /** The computer's own name as its owner sees it ("Tim's MacBook Pro"), for other devices. */
  mainComputer: z.strictObject({
    kind: MainComputerKindSchema,
    name: z.string().trim().min(1).max(120),
  }),
});
export type HostLeaseRequest = z.infer<typeof HostLeaseRequestSchema>;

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
  z.strictObject({
    kind: z.literal("device"),
    deviceId: z.string().min(1).max(255),
    name: z.string().trim().min(1).max(120),
  }),
  /** A Cloud Computer this account bought to move Opensteer onto. */
  z.strictObject({ kind: z.literal("cloud-computer"), computerId: z.string().min(1).max(255) }),
]);
export type TransferTarget = z.infer<typeof TransferTargetSchema>;

export const TransferViewSchema = z.strictObject({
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
    /**
     * The transfer this Deployment has open, if any, so a sealed source learns that its change was
     * cancelled. Its completion arrives as `superseded`.
     */
    transfer: HostLeaseTransferSchema,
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
/** The archive is attached; the transfer is `ready`. Attaching the same backup again is a no-op. */
export const HostTransferArchiveResponseSchema = HostTransferBeginResponseSchema;

/** Cancelling before the flip, from the source (`DELETE hostTransferPath`) or the owner. */
export const TransferCancelResponseSchema = z.strictObject({
  transferId: TransferIdSchema,
  state: TransferStateSchema,
});

/** Why the Account refused a lease, backup or transfer step; the HTTP status says the rest. */
export const MainComputerRefusalReasonSchema = z.enum([
  /** Another transfer is already open for this Opensteer. */
  "main-computer-transfer-open",
  /** A restore is open, so the old main computer may not take a new lease until it is cancelled. */
  "main-computer-restore-open",
  /** There is no completed backup to restore from. */
  "main-computer-no-backup",
  /** The transfer is not `ready` (still preparing, already completed, or cancelled). */
  "main-computer-transfer-not-ready",
  /** Someone else holds a live claim on this transfer. */
  "main-computer-transfer-claimed",
  /** The Opensteer moved on from the epoch this step was made for. */
  "main-computer-epoch-moved",
  /** The named Cloud Computer is not this account's, or is not waiting to adopt this Opensteer. */
  "main-computer-target-unavailable",
]);
export type MainComputerRefusalReason = z.infer<typeof MainComputerRefusalReasonSchema>;

/**
 * Restore, asked from an app with a recent sign-in, onto the computer the person is on. The
 * Account opens a `restore` transfer pointing at the newest completed backup only once the old main
 * computer's lease has run out; until then it answers when that will be, so the app can say so.
 */
export const accountDeploymentRestorePath = (deploymentId: string) =>
  `/v1/account/deployments/${encodeURIComponent(deploymentId)}/restore`;
export const AccountDeploymentRestoreResponseSchema = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("opened"),
    transfer: TransferViewSchema,
    backup: z.strictObject({
      backupId: BackupIdSchema,
      completedAt: z.iso.datetime({ offset: true }),
      sizeBytes: z.number().int().min(1),
    }),
  }),
  z.strictObject({
    status: z.literal("lease-active"),
    /** When the old main computer's lease runs out, as the Account counts it. */
    leaseEndsAt: z.iso.datetime({ offset: true }),
  }),
]);
export type AccountDeploymentRestoreResponse = z.infer<
  typeof AccountDeploymentRestoreResponseSchema
>;

/** The owner's own view of one transfer; `DELETE` cancels it before the flip. */
export const accountTransferPath = (transferId: string) =>
  `/v1/account/transfers/${encodeURIComponent(transferId)}`;
/** A Mac claims a `ready` transfer it will adopt, with a recent sign-in. */
export const accountTransferClaimPath = (transferId: string) =>
  `${accountTransferPath(transferId)}/claim`;

/**
 * A random 32-byte value the claiming computer makes once per transfer and keeps until it
 * completes, so its retries after a crash are recognised as the same claimer.
 */
export const TransferClaimantKeySchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/u);
export const AccountTransferClaimRequestSchema = z.strictObject({
  claimantKey: TransferClaimantKeySchema,
  /** The Home's id for this Mac; required when the transfer names a device target. */
  deviceId: z.string().min(1).max(255).optional(),
});
export type AccountTransferClaimRequest = z.infer<typeof AccountTransferClaimRequestSchema>;

export const TransferCompletionTokenSchema = z.string().regex(/^otc_[A-Za-z0-9_-]{43}$/u);

/** What a claim hands the target: the archive to adopt and the one token that completes it. */
export const TransferClaimSchema = z.strictObject({
  transferId: TransferIdSchema,
  deploymentId: DeploymentIdSchema,
  kind: TransferKindSchema,
  fromEpoch: z.number().int().min(1),
  archive: z.strictObject({
    backupId: BackupIdSchema,
    sizeBytes: z.number().int().min(1),
    manifest: BackupManifestSummarySchema,
    /** The key the archive was sealed with. */
    dataKey: Base64KeySchema,
    url: z.url(),
    urlExpiresAt: z.iso.datetime({ offset: true }),
  }),
  /** Single use; a later claim by the same claimer replaces it. */
  completionToken: TransferCompletionTokenSchema,
  /** Until then nobody else may claim; the same claimer may claim again at any time. */
  claimExpiresAt: z.iso.datetime({ offset: true }),
});
export type TransferClaim = z.infer<typeof TransferClaimSchema>;

/**
 * A Cloud Computer waiting to adopt this account's Opensteer asks here, with its managed Home's
 * OIDC client credentials (HTTP Basic, as its other `/v1/cloud-computers/:id/*` calls), whether a
 * transfer is ready for it, and claims it when one is. `claim` is null while none is ready.
 */
export const cloudComputerTransferClaimPath = (computerId: string) =>
  `/v1/cloud-computers/${encodeURIComponent(computerId)}/transfer/claim`;
export const CloudComputerTransferClaimResponseSchema = z.strictObject({
  claim: TransferClaimSchema.nullable(),
});
export type CloudComputerTransferClaimResponse = z.infer<
  typeof CloudComputerTransferClaimResponseSchema
>;

/**
 * Completion, by the adopted Host on the target, before it has any credential: it proves the new
 * Host key with a signed discovery document (as when a personal Host is first linked) and a
 * signature over this document, made with the same key.
 */
export const hostTransferCompletePath = (transferId: string) =>
  `${hostTransferPath(transferId)}/complete`;

export const MainComputerTransferProofDocumentSchema = z.strictObject({
  purpose: z.literal("opensteer-main-computer-transfer"),
  transferId: TransferIdSchema,
  deploymentId: DeploymentIdSchema,
  fromEpoch: z.number().int().min(1),
  hostInstanceId: HostInstanceIdSchema,
  /** base64url SHA-256 of the completion token's UTF-8 bytes. */
  completionTokenSha256: z.string().regex(/^[A-Za-z0-9_-]{43}$/u),
  issuedAt: z.iso.datetime({ offset: true }),
  /** At most five minutes after `issuedAt`. */
  expiresAt: z.iso.datetime({ offset: true }),
});
export type MainComputerTransferProofDocument = z.infer<
  typeof MainComputerTransferProofDocumentSchema
>;

/** The exact bytes the new Host signs with its Ed25519 key. */
export function mainComputerTransferProofSigningBytes(
  documentInput: MainComputerTransferProofDocument,
): Uint8Array {
  const document = MainComputerTransferProofDocumentSchema.parse(documentInput);
  return new TextEncoder().encode(
    `opensteer-main-computer-transfer-v1\0${JSON.stringify([
      document.purpose,
      document.transferId,
      document.deploymentId,
      document.fromEpoch,
      document.hostInstanceId,
      document.completionTokenSha256,
      document.issuedAt,
      document.expiresAt,
    ])}`,
  );
}

export const HostTransferCompleteRequestSchema = z.strictObject({
  completionToken: TransferCompletionTokenSchema,
  /** The new Host's signed discovery envelope (`HostDiscoveryEnvelope`), checked by the Account. */
  authorityEnvelope: z.json(),
  proof: z.strictObject({
    document: MainComputerTransferProofDocumentSchema,
    signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/u),
  }),
  mainComputer: HostLeaseRequestSchema.shape.mainComputer,
});
export type HostTransferCompleteRequest = z.infer<typeof HostTransferCompleteRequestSchema>;

/** The same token and Host instance completing again get this same answer. */
export const HostTransferCompleteResponseSchema = z.strictObject({
  deploymentId: DeploymentIdSchema,
  epoch: z.number().int().min(2),
  /** The Deployment's new credential for every `/v1/host/*` call; the old one stopped at the flip. */
  hostCredential: z.string().regex(/^osc_[A-Za-z0-9_-]{43}$/u),
  /** The lease this instance now holds, counted from when it sent the request. */
  leaseSeconds: z.number().int().min(1),
});
export type HostTransferCompleteResponse = z.infer<typeof HostTransferCompleteResponseSchema>;

/** What the account directory says about the main computer of each Deployment it lists. */
export const MainComputerViewSchema = z.strictObject({
  kind: MainComputerKindSchema,
  name: z.string().trim().min(1).max(120),
  /** When it last renewed its lease. */
  lastSeenAt: z.iso.datetime({ offset: true }),
});
export type MainComputerView = z.infer<typeof MainComputerViewSchema>;
