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
 * Account, and also how long "Start new" on another computer waits after the old one was last
 * heard from. The Account adds `hostLeaseClockMargin` on its side before it treats a lease as
 * over, and the Host subtracts it, so neither clock's error can make two computers current.
 */
export const hostLeaseLifetimeMilliseconds = 60 * 60 * 1_000;
export const hostLeaseRenewIntervalMilliseconds = 5 * 60 * 1_000;
export const hostLeaseClockMarginMilliseconds = 2 * 60 * 1_000;

export const MainComputerKindSchema = z.enum(["mac", "cloud-computer"]);
export type MainComputerKind = z.infer<typeof MainComputerKindSchema>;

/**
 * "1" beside a lease request: this Home offers a Cloud Computer that is ready to the person, and
 * moves only when they say so. Earlier ones moved as soon as they heard of it, so the Account names
 * it to nobody else. Not in the body, where an earlier Account would refuse the whole lease for it.
 */
export const hostOffersCloudComputerHeader = "x-opensteer-offers-cloud-computer";

/** Older Homes reject an extra field on the waiting computer. */
export const hostCopiesAheadHeader = "x-opensteer-copies-ahead";

/** "1" beside a lease request: this Home reads `aiPlansOff`. Older ones reject the extra field. */
export const hostReadsAiPlansHeader = "x-opensteer-reads-ai-plans";
export const hostReadsIncludedAiHeader = "x-opensteer-reads-included-ai";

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
  /**
   * This Home is its owner's, and no restore waits for their Resume nor a move here for its end. Only
   * a Cloud Computer's Home says it, for the owner's separate Linux computer, which is let in and
   * woken only then: also while Opensteer moves away, which takes Agent home along from there.
   */
  workReady: z.literal(true).optional(),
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
  /** Only a new purchase for this Opensteer, until its first transfer. Never starts a move. */
  copyAhead: z.literal(true).optional(),
});
export type WaitingCloudComputer = z.infer<typeof WaitingCloudComputerSchema>;

export const TransferIdSchema = z.string().min(1).max(128);
/**
 * `restore`: a Mac takes this Opensteer back from the copy it kept (`accountDeploymentReclaimPath`).
 * Earlier releases also opened it from a stored backup.
 */
export const TransferKindSchema = z.enum(["change", "restore"]);
export const TransferStateSchema = z.enum([
  /** The source is sealing and writing the archive on its own disk. */
  "preparing",
  /** The archive is written; the target may fetch it from the source and adopt it. */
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
     * Deployment and no transfer is open. Moving still needs the person’s Switch.
     */
    waitingCloudComputer: WaitingCloudComputerSchema.optional(),
    /**
     * Makers (`aiPlanMakers`) whose plan nobody can newly sign in to on this Cloud Computer now.
     * Whoever is signed in stays so. Absent: none is off, as on every other computer.
     */
    aiPlansOff: z.array(z.string().min(1).max(64)).max(32).optional(),
    /** Only for a capable Home. "key-only", "waiting", "ended", or a short-lived IncludedGrant. */
    includedAi: z.string().max(12000).optional(),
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

const Base64KeySchema = z.string().regex(/^[A-Za-z0-9+/]{43}=$/, "A 32-byte key in base64");

/** What the source says about the archive it wrote, so the target can refuse one it cannot adopt. */
export const ArchiveManifestSummarySchema = z.strictObject({
  archiveId: z.string().min(1).max(128),
  createdAt: z.iso.datetime({ offset: true }),
  quiesced: z.boolean(),
  sourceEpoch: z.number().int().min(1),
  hostVersion: z.string().min(1).max(64),
  postgresMajor: z.number().int().min(1),
  latestMigration: z.string().min(1).max(255),
});
export type ArchiveManifestSummary = z.infer<typeof ArchiveManifestSummarySchema>;

/**
 * The copies that travel before a move's archive, while the source is still at work: each goes to
 * the computer that keeps it. `host` is the Home's own files; `agent-home` is Agent home.
 */
export const transferCopyNames = ["host", "agent-home"] as const;
export const TransferCopyNameSchema = z.enum(transferCopyNames);
export type TransferCopyName = z.infer<typeof TransferCopyNameSchema>;

/**
 * Moving Opensteer to another computer.
 *
 * A change is started by the main computer itself after its owner asks for it there: the Home
 * seals (starts no more work, settles what is running), writes one quiesced archive
 * (`@opensteer/deployment-archive`) to its own disk, sealed with a key it makes, and tells the
 * Account it is ready. The target computer then fetches that archive straight from the source,
 * over the Deployment's own address, adopts it, and the Account flips the epoch to it in one step.
 *
 * To a Cloud Computer the files go first, while everybody works: the source offers its copies
 * (`hostTransferCopyPath`), the target's computers bring them over part by part, and only then does
 * the Home seal. Its archive then holds what is left, the database and the credential key.
 * Until that flip the source is still the main computer, and if the transfer is cancelled it
 * unseals and carries on. The archive never rests with the Account: it holds only the key and the
 * download token, sealed, for as long as the transfer is open, to hand to the computer that claims
 * it.
 */
export const hostTransfersPath = "/v1/host/transfers";
export const hostTransferArchivePath = (transferId: string) =>
  `${hostTransfersPath}/${encodeURIComponent(transferId)}/archive`;
export const hostTransferCopyPath = (transferId: string) =>
  `${hostTransfersPath}/${encodeURIComponent(transferId)}/copy`;
export const hostTransferPath = (transferId: string) =>
  `${hostTransfersPath}/${encodeURIComponent(transferId)}`;

/**
 * Where the source's own Host serves a ready transfer's sealed archive (not an Account route): a
 * `GET` with `Authorization: Bearer <downloadToken>`, answering `Range: bytes=N-` so a dropped
 * download goes on where it stopped. Served while the Home is sealed for that transfer.
 */
export const transferArchiveDownloadPath = (transferId: string) =>
  `/maintenance/v1/transfers/${encodeURIComponent(transferId)}/archive`;

/**
 * Where the source's own Host serves the parts of a copy (not an Account route):
 * `GET ?part=<n>&chain=<hex>` names the last part the target holds, with the same bearer token as
 * the archive. Answers the part after it, with its digest as `ETag`, or says in
 * `x-opensteer-copy` why there is none. Served from the offer until the move ends.
 */
export const transferCopyDownloadPath = (transferId: string, copy: TransferCopyName) =>
  `/maintenance/v1/transfers/${encodeURIComponent(transferId)}/copies/${copy}`;

/** Lets its holder download one transfer's sealed archive from the source; useless without the key. */
export const TransferDownloadTokenSchema = z.string().regex(/^otd_[A-Za-z0-9_-]{43}$/u);

export const HostTransferBeginRequestSchema = z.strictObject({
  deploymentId: DeploymentIdSchema,
  hostInstanceId: HostInstanceIdSchema,
  epoch: z.number().int().min(1),
  target: TransferTargetSchema,
  /**
   * Sent by every Host that serves its own archive. A Host from before that kept its archive with
   * the Account, which no longer takes one, so a begin without this is refused before it seals.
   */
  archive: z.literal("source").optional(),
});
export type HostTransferBeginRequest = z.infer<typeof HostTransferBeginRequestSchema>;
/** Starting the same change again returns the transfer already open for it. */
export const HostTransferBeginResponseSchema = z.strictObject({
  transferId: TransferIdSchema,
  state: TransferStateSchema,
});

/**
 * The source serves this transfer's copies, sealed with the key its archive will have. Saying so
 * again with the same key is a no-op. An Account without it answers 404, and the move goes on with
 * everything in the archive.
 */
export const HostTransferCopyRequestSchema = z.strictObject({
  archiveId: z.string().min(1).max(128),
  dataKey: Base64KeySchema,
  downloadToken: TransferDownloadTokenSchema,
  /** Agent home's full name on this computer, which agents wrote into their own files. */
  agentHome: z.string().min(1).max(4_096),
  /** The target has everything there is, and the person has not started the move: nothing is fetched. */
  resting: z.literal(true).optional(),
});
export type HostTransferCopyRequest = z.infer<typeof HostTransferCopyRequestSchema>;
export const HostTransferCopyResponseSchema = z.strictObject({
  transferId: TransferIdSchema,
  state: TransferStateSchema,
});

/**
 * The sealed source wrote its quiesced archive and serves it at `transferArchiveDownloadPath`; the
 * transfer becomes `ready`. Saying so again with the same key is a no-op.
 */
export const HostTransferArchiveRequestSchema = z.strictObject({
  /** The key the source sealed the archive with, made by the source for this one transfer. */
  dataKey: Base64KeySchema,
  downloadToken: TransferDownloadTokenSchema,
  /** The sealed archive's exact size. */
  sizeBytes: z.number().int().min(1),
  manifest: ArchiveManifestSummarySchema,
});
export type HostTransferArchiveRequest = z.infer<typeof HostTransferArchiveRequestSchema>;
