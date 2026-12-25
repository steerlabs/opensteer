import { DeploymentIdSchema, HostInstanceIdSchema } from "@opensteer/core";
import { z } from "zod";
import {
  ArchiveManifestSummarySchema,
  HostLeaseRequestSchema,
  HostTransferBeginResponseSchema,
  MainComputerKindSchema,
  TransferCopyNameSchema,
  TransferDownloadTokenSchema,
  TransferIdSchema,
  TransferKindSchema,
  TransferStateSchema,
  transferCopyNames,
  hostTransferPath,
} from "./main-computer.js";

const Base64KeySchema = z.string().regex(/^[A-Za-z0-9+/]{43}=$/, "A 32-byte key in base64");

/** The source's archive is written; the transfer is `ready`. */
export const HostTransferArchiveResponseSchema = HostTransferBeginResponseSchema;
export type HostTransferArchiveResponse = z.infer<typeof HostTransferArchiveResponseSchema>;

/** Cancelling before the flip, from the source (`DELETE hostTransferPath`) or the owner. */
export const TransferCancelResponseSchema = z.strictObject({
  transferId: TransferIdSchema,
  state: TransferStateSchema,
});
export type TransferCancelResponse = z.infer<typeof TransferCancelResponseSchema>;

/** Why the Account refused a lease or transfer step; the HTTP status says the rest. */
export const MainComputerRefusalReasonSchema = z.enum([
  /** Another transfer is already open for this Opensteer. */
  "main-computer-transfer-open",
  /** The Host keeps its archive with the Account, which no longer takes one: it needs an update. */
  "main-computer-update-needed",
  /** The transfer is not `ready` (still preparing, already completed, or cancelled). */
  "main-computer-transfer-not-ready",
  /** Someone else holds a live claim on this transfer. */
  "main-computer-transfer-claimed",
  /** The Opensteer moved on from the epoch this step was made for. */
  "main-computer-epoch-moved",
  /** The named Cloud Computer is not this account's, or is not waiting to adopt this Opensteer. */
  "main-computer-target-unavailable",
  /**
   * This main computer signed out and released its lease; it takes a lease again only after it is
   * started again (signed in), never from a renewal it sent before the release.
   */
  "main-computer-signed-out",
  /**
   * The renewal's lease generation is not the Account's current one (a later start of this Host
   * took a newer one): it holds no lease, and asks for a new generation.
   */
  "main-computer-lease-ended",
  /**
   * A correctly signed completion proof whose times are outside what the Account accepts: this
   * computer's date and time are wrong. It waits and tries again; nothing is final.
   */
  "main-computer-clock-wrong",
]);
export type MainComputerRefusalReason = z.infer<typeof MainComputerRefusalReasonSchema>;

/**
 * Start over without the old main computer, asked from an app with a recent sign-in: allowed only
 * once that computer has not renewed its lease in time, so one that is merely being used is never
 * left behind. The account's Opensteer is then gone and the app sets up a new one the first-Mac
 * way.
 */
export const accountDeploymentAbandonPath = (deploymentId: string) =>
  `/v1/account/deployments/${encodeURIComponent(deploymentId)}/abandon`;
export const AccountDeploymentAbandonResponseSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("abandoned") }),
  z.strictObject({
    status: z.literal("lease-active"),
    leaseEndsAt: z.iso.datetime({ offset: true }),
  }),
]);
export type AccountDeploymentAbandonResponse = z.infer<
  typeof AccountDeploymentAbandonResponseSchema
>;

/** The owner's own view of one transfer; `DELETE` cancels it before the flip. */
export const accountTransferPath = (transferId: string) =>
  `/v1/account/transfers/${encodeURIComponent(transferId)}`;
/**
 * `GET accountTransferPath`: one transfer of the owner's, in whatever state, final ones included.
 * A Mac moving Opensteer onto itself reads it before setting aside anything it made: only a
 * transfer that ended without that Mac is a reason to. Another account's transfer is `not_found`.
 */
export const AccountTransferViewSchema = z.strictObject({
  transferId: TransferIdSchema,
  deploymentId: DeploymentIdSchema,
  kind: TransferKindSchema,
  state: TransferStateSchema,
  /** For `completed`: the Host instance that completed it, now the main computer's. */
  completedHostInstanceId: HostInstanceIdSchema.nullable(),
});
export type AccountTransferView = z.infer<typeof AccountTransferViewSchema>;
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
  /**
   * Sent by every app that downloads the archive from the source. An app from before that cannot
   * adopt this transfer, so its claim cancels it (the sealed source carries on) and is refused.
   */
  archive: z.literal("source").optional(),
});
export type AccountTransferClaimRequest = z.infer<typeof AccountTransferClaimRequestSchema>;

export const TransferCompletionTokenSchema = z.string().regex(/^otc_[A-Za-z0-9_-]{43}$/u);

/**
 * A Mac this Opensteer moved away from takes it back from the copy it kept, asked from an app with
 * a recent sign-in, once the main computer has not renewed its lease in time. A `restore` transfer
 * like any other from here on: the Host started from that copy completes it, as a new instance.
 * The main computer's next renewal cancels it.
 */
export const accountDeploymentReclaimPath = (deploymentId: string) =>
  `/v1/account/deployments/${encodeURIComponent(deploymentId)}/reclaim`;
export const AccountDeploymentReclaimRequestSchema = z.strictObject({
  claimantKey: TransferClaimantKeySchema,
  /** The Host instance the copy was, one this Opensteer moved away from. */
  hostInstanceId: HostInstanceIdSchema,
});
export type AccountDeploymentReclaimRequest = z.infer<typeof AccountDeploymentReclaimRequestSchema>;
export const AccountDeploymentReclaimResponseSchema = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("claimed"),
    transferId: TransferIdSchema,
    fromEpoch: z.number().int().min(1),
    completionToken: TransferCompletionTokenSchema,
    /**
     * The number of the last route published here. The copy knows only the one it had when it was
     * set aside, and the Account takes another computer's route only under a later number.
     */
    connectGeneration: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  }),
  z.strictObject({
    status: z.literal("lease-active"),
    leaseEndsAt: z.iso.datetime({ offset: true }),
  }),
]);
export type AccountDeploymentReclaimResponse = z.infer<
  typeof AccountDeploymentReclaimResponseSchema
>;

/**
 * What a claim hands the target: where the source serves the archive, what opens it, and the one
 * token that completes the transfer.
 */
export const TransferClaimSchema = z.strictObject({
  transferId: TransferIdSchema,
  deploymentId: DeploymentIdSchema,
  kind: TransferKindSchema,
  fromEpoch: z.number().int().min(1),
  archive: z.strictObject({
    sizeBytes: z.number().int().min(1),
    manifest: ArchiveManifestSummarySchema,
    /** The key the source sealed the archive with. */
    dataKey: Base64KeySchema,
    /** `transferArchiveDownloadPath` at the Deployment's own address, answered by the source. */
    url: z.url(),
    /** Sent as `Authorization: Bearer` on every request to `url`. */
    downloadToken: TransferDownloadTokenSchema,
  }),
  /** Single use; a later claim by the same claimer replaces it. */
  completionToken: TransferCompletionTokenSchema,
  /** Until then nobody else may claim; the same claimer may claim again at any time. */
  claimExpiresAt: z.iso.datetime({ offset: true }),
});
export type TransferClaim = z.infer<typeof TransferClaimSchema>;

/**
 * What brings a transfer's copies over while its source is still at work. Nothing is claimed with
 * it: it moves files, never the Opensteer.
 */
export const TransferCopyOfferSchema = z.strictObject({
  transferId: TransferIdSchema,
  deploymentId: DeploymentIdSchema,
  archiveId: z.string().min(1).max(128),
  /** With Agent home: its full name on the computer it comes from. */
  from: z.string().min(1).max(4_096).optional(),
  /** Each copy meant for the asker, with what opens that copy alone (`transferCopySecrets`). */
  copies: z
    .array(
      z.strictObject({
        name: TransferCopyNameSchema,
        /** `transferCopyDownloadPath` at the Deployment's own address. */
        url: z.url(),
        /** The key every part of it is sealed with. */
        dataKey: Base64KeySchema,
        downloadToken: TransferDownloadTokenSchema,
      }),
    )
    .min(1)
    .max(transferCopyNames.length),
});
export type TransferCopyOffer = z.infer<typeof TransferCopyOfferSchema>;

/**
 * The Mac a change is aimed at asks here, with a recent sign-in, for what brings the copies over
 * while the change is prepared: null until they are offered, and once the archive is ready. Its
 * claimant key then stands for that sign-in, here and for the claim: the claim comes when everybody
 * waits, perhaps hours later.
 */
export const accountTransferCopyPath = (transferId: string) =>
  `${accountTransferPath(transferId)}/copy`;
export const AccountTransferCopyRequestSchema = AccountTransferClaimRequestSchema.pick({
  claimantKey: true,
}).extend({ deviceId: z.string().min(1).max(255) });
export type AccountTransferCopyRequest = z.infer<typeof AccountTransferCopyRequestSchema>;
export const AccountTransferCopyResponseSchema = z.strictObject({
  copy: TransferCopyOfferSchema.nullable(),
});
export type AccountTransferCopyResponse = z.infer<typeof AccountTransferCopyResponseSchema>;

/**
 * A Cloud Computer waiting to adopt this account's Opensteer asks here, with its managed Home's
 * OIDC client credentials (HTTP Basic, as its other `/v1/cloud-computers/:id/*` calls), whether a
 * transfer is ready for it, and claims it when one is. `claim` is null while none is ready.
 */
export const cloudComputerTransferClaimPath = (computerId: string) =>
  `/v1/cloud-computers/${encodeURIComponent(computerId)}/transfer/claim`;
export const CloudComputerTransferClaimRequestSchema = z.strictObject({
  /** Absent on older adopters (from before direct source downloads): the Account refuses cleanly. */
  archive: z.literal("source").optional(),
  /** This computer brings copies over: the answer may carry an offer of them. */
  copies: z.literal(true).optional(),
});
export type CloudComputerTransferClaimRequest = z.infer<
  typeof CloudComputerTransferClaimRequestSchema
>;
export const CloudComputerTransferClaimResponseSchema = z.strictObject({
  claim: TransferClaimSchema.nullable(),
});
export type CloudComputerTransferClaimResponse = z.infer<
  typeof CloudComputerTransferClaimResponseSchema
>;
/**
 * The answer to an asker that brings copies (`copies`), and to nobody else: a computer from before
 * them refuses the whole answer over a field it does not know.
 */
export const CloudComputerTransferCopyingClaimResponseSchema =
  CloudComputerTransferClaimResponseSchema.extend({
    /** Only while there is nothing to claim yet. */
    copy: TransferCopyOfferSchema.optional(),
  });

/**
 * An adopted Cloud Computer whose local Host is still waiting reconciles the transfer with the
 * Account here (HTTP Basic with its OIDC client credentials). Only an explicit terminal answer
 * (`claim-replaced`, `completed-elsewhere`, `cancelled`) justifies wiping its attempt volumes.
 */
export const cloudComputerTransferStatusPath = (computerId: string) =>
  `/v1/cloud-computers/${encodeURIComponent(computerId)}/transfer/status`;
export const CloudComputerTransferStatusRequestSchema = z.strictObject({
  transferId: TransferIdSchema,
  /** base64url SHA-256 of the completion token this computer adopted with, when known. */
  completionTokenSha256: z
    .string()
    .regex(/^[A-Za-z0-9_-]{43}$/u)
    .optional(),
});
export type CloudComputerTransferStatusRequest = z.infer<
  typeof CloudComputerTransferStatusRequestSchema
>;
export const CloudComputerTransferStatusSchema = z.enum([
  "active",
  "completed-here",
  "claim-replaced",
  "completed-elsewhere",
  "cancelled",
]);
export type CloudComputerTransferStatus = z.infer<typeof CloudComputerTransferStatusSchema>;
export const CloudComputerTransferStatusResponseSchema = z.strictObject({
  status: CloudComputerTransferStatusSchema,
});
export type CloudComputerTransferStatusResponse = z.infer<
  typeof CloudComputerTransferStatusResponseSchema
>;

/**
 * Reported by an adopting Cloud Computer after the Account explicitly answered that its claim was
 * replaced, another computer completed the move, or the move was cancelled, and it has cleared its
 * local volumes. Marks the Cloud Computer as needing attention because it does not hold Opensteer.
 */
export const cloudComputerTransferNotHoldingPath = (computerId: string) =>
  `/v1/cloud-computers/${encodeURIComponent(computerId)}/transfer/not-holding`;
export const CloudComputerTransferNotHoldingReasonSchema = z.enum([
  "claim-replaced",
  "completed-elsewhere",
  "cancelled",
]);
export type CloudComputerTransferNotHoldingReason = z.infer<
  typeof CloudComputerTransferNotHoldingReasonSchema
>;
export const CloudComputerTransferNotHoldingRequestSchema = z.strictObject({
  transferId: TransferIdSchema,
  reason: CloudComputerTransferNotHoldingReasonSchema,
});
export type CloudComputerTransferNotHoldingRequest = z.infer<
  typeof CloudComputerTransferNotHoldingRequestSchema
>;
export const CloudComputerTransferNotHoldingResponseSchema = z.strictObject({
  recorded: z.literal(true),
  /**
   * The reported transfer is no longer the one this Cloud Computer waits for: a newer one for it
   * is open, so it still waits for its Opensteer and goes back to claiming instead of stopping.
   */
  waiting: z.literal(true).optional(),
});
export type CloudComputerTransferNotHoldingResponse = z.infer<
  typeof CloudComputerTransferNotHoldingResponseSchema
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

/**
 * The pinned Host completing again, with a fresh proof by its key, gets this same answer until its
 * first lease renewal shows it installed the credential. No lease comes with it: the Host takes its
 * lease by renewing, as every main computer does.
 */
export const HostTransferCompleteResponseSchema = z.strictObject({
  /** The Deployment's new credential for every `/v1/host/*` call; the old one stopped at the flip. */
  deploymentCredential: z.string().regex(/^osc_[A-Za-z0-9_-]{43}$/u),
  epoch: z.number().int().min(2),
});
export type HostTransferCompleteResponse = z.infer<typeof HostTransferCompleteResponseSchema>;

/** What the account directory says about the main computer of each Deployment it lists. */
export const MainComputerViewSchema = z.object({
  kind: MainComputerKindSchema,
  name: z.string().trim().min(1).max(120),
  /** When it last renewed its lease. */
  lastSeenAt: z.iso.datetime({ offset: true }),
  /** True when the person signed out on this main computer; cleared by its next lease. */
  signedOut: z.boolean().optional(),
});
export type MainComputerView = z.infer<typeof MainComputerViewSchema>;

/** What the Account tells an app before deleting the account, so it can offer Export first. */
export const accountDeletionPath = "/v1/account/deletion";
export const AccountDeletionViewSchema = z.strictObject({
  /** True when the account's Opensteer has a main computer whose lease has not run out. */
  mainComputerCurrent: z.boolean(),
  mainComputer: MainComputerViewSchema.nullable(),
  /** When that lease runs out, or null when no main computer is current. */
  leaseEndsAt: z.iso.datetime({ offset: true }).nullable(),
});
export type AccountDeletionView = z.infer<typeof AccountDeletionViewSchema>;
