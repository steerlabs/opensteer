import { randomBytes, timingSafeEqual } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  PersonalHostAccountAuthoritySchema,
  type ControlPlaneAccountId,
} from "@opensteer/control-plane-protocol";
import {
  ArchiveManifestSummarySchema,
  HostTransferArchiveRequestSchema,
  HostTransferBeginRequestSchema,
  HostTransferCopyRequestSchema,
  TransferTargetSchema,
  transferArchiveDownloadPath,
  transferCopyDownloadPath,
  type HostTransferBeginRequest,
  transferCopyNames,
  type TransferCopyName,
  type TransferState,
  type TransferView,
} from "@opensteer/control-plane-protocol/main-computer";
import {
  AccountDeploymentReclaimRequestSchema,
  AccountTransferClaimRequestSchema,
  CloudComputerTransferStatusRequestSchema,
  CloudComputerTransferStatusResponseSchema,
  HostTransferCompleteRequestSchema,
  HostTransferCompleteResponseSchema,
  TransferClaimSchema,
  TransferCopyOfferSchema,
  mainComputerTransferProofSigningBytes,
  type AccountDeploymentReclaimRequest,
  type AccountDeploymentReclaimResponse,
  type AccountTransferClaimRequest,
  type AccountTransferCopyRequest,
  type CloudComputerTransferStatusRequest,
  type CloudComputerTransferStatusResponse,
  type HostTransferCompleteRequest,
  type HostTransferCompleteResponse,
  type TransferClaim,
  type TransferCopyOffer,
} from "@opensteer/control-plane-protocol/main-computer-completion";
import { transferCopySecrets } from "@opensteer/control-plane-protocol/transfer-copy-secrets";
import { sha256Base64Url } from "@opensteer/core/crypto";
import type { ConnectOperationId } from "@opensteer/control-plane-protocol";
import type { DeploymentId, HostInstanceId } from "@opensteer/core";
import {
  HostDiscoveryEnvelopeSchema,
  hostKeyFingerprint,
  verifyHostDiscoveryEnvelope,
  type HostDiscoveryEnvelope,
} from "@opensteer/deployment-authority";
import { sql, type Kysely, type Transaction } from "kysely";
import type { ConnectLifecycleService } from "../account/connect-lifecycle.js";
import { verifyHostEnvelope } from "../account/personal-host-proof.js";
import { abandonDeployment } from "./abandon.js";
import { createHostCredential, hashCredential } from "../auth/credentials.js";
import { CloudComputerSecretCipher } from "../cloud-computers/secret-cipher.js";
import { lockConnectSession } from "../database/advisory-locks.js";
import type { ControlPlaneDatabaseSchema } from "../database/schema.js";
import { ControlPlaneError } from "../server/errors.js";
import { lockCurrentMainComputer } from "./authority.js";
import {
  flippedLease,
  leaseRunOut,
  presentedHostCredentialHash,
  type LeaseTransferLookup,
} from "./lease.js";

/** How long a claim keeps others out; the same claimer may claim again at any time. */
export const transferClaimMilliseconds = 30 * 60 * 1_000;
/** A `ready` transfer nobody completed in this long is cancelled. */
export const readyTransferMilliseconds = 24 * 60 * 60 * 1_000;
/**
 * A transfer still `preparing` after this long is cancelled: a large Agent home on a slow line may
 * take days, and the Linux computer it goes to runs all the while.
 */
export const preparingTransferMilliseconds = 7 * 24 * 60 * 60 * 1_000;
/** The longest a completion proof may be valid for, and the clock skew it tolerates. */
const proofWindowMilliseconds = 5 * 60 * 1_000;
const proofSkewMilliseconds = 60 * 1_000;

type Tx = Transaction<ControlPlaneDatabaseSchema>;

/** Who claims a transfer: a Mac its owner signed in on, or a Cloud Computer waiting to adopt. */
export type TransferClaimer =
  | { readonly kind: "mac"; readonly accountId: ControlPlaneAccountId }
  | { readonly kind: "cloud-computer"; readonly computerId: string };

/**
 * The Cloud Computer side of a move: whether a computer may be a target, and what changes for a
 * computer when the Deployment flips onto it or away from it. Without it, no Cloud Computer may be
 * a target.
 */
export interface TransferCloudComputers {
  /** Whether this Deployment has to stay on its Cloud Computer (`cloudDepartureClosed`). */
  departureClosed?(tx: Tx, deploymentId: DeploymentId): Promise<boolean>;
  /** Whether `computerId` is this account's computer waiting to adopt this Deployment. */
  isAdoptingTarget(
    tx: Tx,
    accountId: ControlPlaneAccountId,
    deploymentId: DeploymentId,
    computerId: string,
  ): Promise<boolean>;
  /** The canonical origin and OIDC client the Deployment takes on that computer, if it still waits. */
  placement(
    tx: Tx,
    computerId: string,
    deploymentId: DeploymentId,
    claimantHash: string | null,
  ): Promise<{ readonly canonicalOrigin: string; readonly oidcClientId: string } | undefined>;
  /**
   * The Cloud Computer the Deployment ran on, if any, is let go, and the adopting computer (when
   * `onto` names one) becomes the Deployment's. Returns whether any Cloud Computer changed.
   */
  flip(
    tx: Tx,
    deployment: {
      readonly id: DeploymentId;
      readonly onto: string | null;
      readonly claimantHash: string | null;
      readonly fingerprint: string;
      readonly now: Date;
    },
  ): Promise<boolean>;
  /** Called after a flip committed, so billing and deletion pick up what changed. */
  afterFlip(): void;
  /**
   * Makes the computer that keeps Agent home there, before the Opensteer is. False when that
   * computer cannot bring a copy over by itself: then no copy is offered to it.
   */
  prepareCopies?(computerId: string): Promise<boolean>;
}

export interface DeploymentTransferServiceOptions {
  /** The Account adoption operation key; completion results are sealed with it. */
  readonly operationKey: string;
  /** The Account's issuer, for the link of a Deployment that arrives on a Mac without one. */
  readonly issuer: URL;
  readonly now?: () => Date;
  readonly cloudComputers?: TransferCloudComputers;
  /** Settles the Connect revoke a flip left owed; failures are retried by the sweep. */
  readonly settleConnectHandoff?: (deploymentId: DeploymentId) => Promise<void>;
  /** Rebuilds a Cloud Computer left waiting by an abandoned Opensteer (`abandonDeployment`). */
  readonly freshBoot?: (computerId: string) => Promise<void>;
}

interface TransferRow {
  readonly id: string;
  readonly deploymentId: DeploymentId;
  readonly kind: "change" | "restore";
  readonly fromEpoch: number;
  readonly state: TransferState;
  readonly target: unknown;
  readonly claimantHash: string | null;
  readonly claimerKind: "mac" | "cloud-computer" | null;
  readonly claimerComputerId: string | null;
  readonly claimExpiresAt: Date | null;
  readonly completionTokenHash: string | null;
  readonly replacedCompletionTokenHashes: readonly string[];
  readonly completedHostInstanceId: string | null;
  readonly sealedResult: string | null;
  readonly sealedArchive: string | null;
  readonly archiveSizeBytes: string | null;
  readonly archiveManifest: unknown;
  readonly createdAt: Date;
  readonly completedAt: Date | null;
}

const transferColumns = [
  "id",
  "deploymentId",
  "kind",
  "fromEpoch",
  "state",
  "target",
  "claimantHash",
  "claimerKind",
  "claimerComputerId",
  "claimExpiresAt",
  "completionTokenHash",
  "replacedCompletionTokenHashes",
  "completedHostInstanceId",
  "sealedResult",
  "sealedArchive",
  "archiveSizeBytes",
  "archiveManifest",
  "createdAt",
  "completedAt",
] as const;

export function transferView(row: Pick<TransferRow, "id" | "kind" | "state" | "target">) {
  return {
    transferId: row.id,
    kind: row.kind,
    state: row.state,
    target: row.target === null ? null : TransferTargetSchema.parse(row.target),
  } satisfies TransferView;
}

const refusal = (
  message: string,
  reason:
    | "main-computer-transfer-open"
    | "main-computer-update-needed"
    | "main-computer-transfer-not-ready"
    | "main-computer-transfer-claimed"
    | "main-computer-epoch-moved"
    | "main-computer-target-unavailable",
) => new ControlPlaneError("conflict", message, { reason });
const transferNotFound = () => new ControlPlaneError("not_found", "Transfer not found");

/** What a transfer's source seals its copies and its archive with, and serves them for. */
interface ArchiveSecrets {
  readonly dataKey: string;
  readonly downloadToken: string;
  /** Names the copies; only a transfer whose source offered them has it. */
  readonly archiveId?: string;
  readonly agentHome?: string;
  /** The Mac that asked for the copies after a recent sign-in, by the hash of its claimant key. */
  readonly copier?: string | undefined;
  /** Everything is there and nobody has started the move: its machines fetch nothing, and may sleep. */
  readonly resting?: true | undefined;
}

/**
 * Moving an Opensteer to another computer, a change its main computer starts. The archive rests on
 * the source, which serves it to the target; the Account only hands the target what fetches and
 * opens it. The flip happens in one transaction.
 */
export class DeploymentTransferService {
  readonly #database: Kysely<ControlPlaneDatabaseSchema>;
  readonly #cipher: CloudComputerSecretCipher;
  readonly #issuer: URL;
  readonly #now: () => Date;
  readonly #cloudComputers: TransferCloudComputers | undefined;
  readonly #settleConnectHandoff: (deploymentId: DeploymentId) => Promise<void>;
  readonly #freshBoot: ((computerId: string) => Promise<void>) | undefined;

  constructor(
    database: Kysely<ControlPlaneDatabaseSchema>,
    options: DeploymentTransferServiceOptions,
  ) {
    this.#database = database;
    this.#cipher = new CloudComputerSecretCipher(options.operationKey);
    this.#issuer = options.issuer;
    this.#now = options.now ?? (() => new Date());
    this.#cloudComputers = options.cloudComputers;
    this.#settleConnectHandoff = options.settleConnectHandoff ?? (async () => undefined);
    this.#freshBoot = options.freshBoot;
  }

  /** The main computer starts a change; starting the same one again returns it. */
  async begin(authorization: string | undefined, input: HostTransferBeginRequest) {
    const credentialHash = presentedHostCredentialHash(authorization);
    const request = HostTransferBeginRequestSchema.parse(input);
    return this.#database.transaction().execute(async (tx) => {
      const current = await lockCurrentMainComputer(tx, credentialHash, request);
      // A Host from before kept its archive with the Account, which takes none: it would seal
      // and then have nowhere to put it.
      if (request.archive !== "source")
        throw refusal(
          "Update Opensteer on this computer to move it.",
          "main-computer-update-needed",
        );
      const open = await openTransfer(tx, current.id);
      if (open) {
        if (
          open.kind === "change" &&
          open.fromEpoch === current.epoch &&
          isDeepStrictEqual(open.target, request.target)
        )
          return { transferId: open.id, state: open.state };
        throw refusal("Another move of this Opensteer is open", "main-computer-transfer-open");
      }
      if (
        request.target.kind === "cloud-computer" &&
        !(await this.#cloudComputers?.isAdoptingTarget(
          tx,
          current.ownerAccountId,
          current.id,
          request.target.computerId,
        ))
      )
        throw refusal(
          "That Cloud Computer is not waiting for this Opensteer",
          "main-computer-target-unavailable",
        );
      if (request.target.kind === "device") await this.#requireDeparture(tx, current.id);
      // The target fetches the archive at the Deployment's Connect address; without one no claim
      // could succeed and the source would stay sealed for nothing. Its tunnel comes up on its own,
      // so this computer asks again later rather than taking it as a no.
      if (!(await connectOrigin(tx, current.id)))
        throw new ControlPlaneError(
          "unavailable",
          "This computer cannot be reached from your other computers yet. Opensteer will try again.",
        );
      const id = `dtr_${crypto.randomUUID()}`;
      await tx
        .insertInto("deploymentTransfers")
        .values({
          id,
          deploymentId: current.id,
          kind: "change",
          fromEpoch: current.epoch,
          state: "preparing",
          target: JSON.stringify(request.target),
          claimantHash: null,
          claimerKind: null,
          claimerComputerId: null,
          claimExpiresAt: null,
          completionTokenHash: null,
          completedHostInstanceId: null,
          sealedResult: null,
          createdAt: this.#now(),
          readyAt: null,
          completedAt: null,
          cancelledAt: null,
        })
        .execute();
      return { transferId: id, state: "preparing" as const };
    });
  }

  /**
   * The main computer serves the files of this change while it goes on working: the Account hands
   * the Cloud Computer it moves to what brings them over. Nothing is claimed by that, and the change
   * stays `preparing`.
   */
  async offerCopy(authorization: string | undefined, transferId: string, input: unknown) {
    const credentialHash = presentedHostCredentialHash(authorization);
    const copy = HostTransferCopyRequestSchema.parse(input);
    const target = await this.#database.transaction().execute(async (tx) => {
      const current = await lockCurrentMainComputer(tx, credentialHash);
      const transfer = await lockTransfer(tx, transferId, current.id);
      if (transfer.kind !== "change" || transfer.fromEpoch !== current.epoch)
        throw transferNotFound();
      const target = TransferTargetSchema.nullable().parse(transfer.target);
      if (!target) throw transferNotFound();
      if (transfer.state !== "preparing")
        throw refusal("This move is no longer being prepared", "main-computer-transfer-not-ready");
      const offered = this.#offered(transfer);
      if (offered && offered.dataKey !== copy.dataKey)
        throw refusal("This move already has a copy", "main-computer-transfer-not-ready");
      await tx
        .updateTable("deploymentTransfers")
        .set({ sealedArchive: this.#sealArchive(transfer, { ...copy, copier: offered?.copier }) })
        .where("id", "=", transferId)
        .execute();
      return target;
    });
    // Its own transaction, as every other notification that makes that computer.
    if (
      target.kind === "cloud-computer" &&
      !copy.resting &&
      !(await this.#cloudComputers?.prepareCopies?.(target.computerId))
    ) {
      await this.#database
        .updateTable("deploymentTransfers")
        .set({ sealedArchive: null })
        .where("id", "=", transferId)
        .where("state", "=", "preparing")
        .execute();
      throw transferNotFound();
    }
    return { transferId, state: "preparing" as const };
  }

  /** The copies on offer to a Cloud Computer waiting to adopt, for one of its machines. */
  async copyOffer(
    computerId: string,
    names: readonly TransferCopyName[],
  ): Promise<TransferCopyOffer | null> {
    const offered = await this.#database.transaction().execute(async (tx) => {
      const transfer = await tx
        .selectFrom("deploymentTransfers")
        .innerJoin(
          "cloudComputers",
          "cloudComputers.adoptDeploymentId",
          "deploymentTransfers.deploymentId",
        )
        .select(transferColumns.map((column) => `deploymentTransfers.${column}` as const))
        .where("cloudComputers.id", "=", computerId as never)
        .where("cloudComputers.state", "=", "active")
        .where("cloudComputers.tombstonedAt", "is", null)
        .where("cloudComputers.deletionRequestedAt", "is", null)
        .where("deploymentTransfers.state", "=", "preparing")
        .where("deploymentTransfers.sealedArchive", "is not", null)
        .executeTakeFirst();
      if (!transfer) return null;
      const target = TransferTargetSchema.nullable().parse(transfer.target);
      if (target?.kind !== "cloud-computer" || target.computerId !== computerId) return null;
      const origin = await connectOrigin(tx, transfer.deploymentId);
      return origin ? { transfer: transfer as TransferRow, origin } : null;
    });
    return offered && this.#copyOffer(offered.transfer, offered.origin, names);
  }

  async offersCopies(accountId: ControlPlaneAccountId, transferId: string): Promise<boolean> {
    return this.#database.transaction().execute(async (tx) => {
      const deploymentId = await ownedTransferDeployment(tx, accountId, transferId);
      const transfer = await lockTransfer(tx, transferId, deploymentId);
      return transfer.state === "preparing" && transfer.sealedArchive !== null;
    });
  }

  /** The copies on offer to the Mac this change is aimed at; null while there are none. */
  async copyForMac(
    accountId: ControlPlaneAccountId,
    transferId: string,
    request: AccountTransferCopyRequest,
  ): Promise<TransferCopyOffer | null> {
    return this.#database.transaction().execute(async (tx) => {
      const deploymentId = await ownedTransferDeployment(tx, accountId, transferId);
      const transfer = await lockTransfer(tx, transferId, deploymentId);
      const target = TransferTargetSchema.nullable().parse(transfer.target);
      if (target?.kind !== "device" || target.deviceId !== request.deviceId)
        throw refusal("This move is for another computer", "main-computer-target-unavailable");
      const offered = this.#offered(transfer);
      const origin = await connectOrigin(tx, deploymentId);
      if (transfer.state !== "preparing" || !offered || !origin) return null;
      await tx
        .updateTable("deploymentTransfers")
        .set({
          sealedArchive: this.#sealArchive(transfer, {
            ...offered,
            copier: macClaimantHash(request.claimantKey),
          }),
        })
        .where("id", "=", transferId)
        .execute();
      return this.#copyOffer(transfer, origin, transferCopyNames);
    });
  }

  /** Whether this Mac asked for the transfer's copies, which it could only after a recent sign-in. */
  async copiedByMac(
    accountId: ControlPlaneAccountId,
    transferId: string,
    claimantKey: string,
  ): Promise<boolean> {
    return this.#database.transaction().execute(async (tx) => {
      const deploymentId = await ownedTransferDeployment(tx, accountId, transferId);
      const transfer = await lockTransfer(tx, transferId, deploymentId);
      const copier = this.#offered(transfer)?.copier;
      // No longer than a transfer may take, even where `sweep` has not ended it yet.
      const age = this.#now().getTime() - transfer.createdAt.getTime();
      return (
        copier !== undefined &&
        age <= preparingTransferMilliseconds + readyTransferMilliseconds &&
        sameHash(copier, macClaimantHash(claimantKey))
      );
    });
  }

  #copyOffer(
    transfer: TransferRow,
    origin: string,
    names: readonly TransferCopyName[],
  ): TransferCopyOffer | null {
    const { archiveId, agentHome, resting, ...secrets } = this.#openArchive(transfer);
    if (!archiveId || resting) return null;
    return TransferCopyOfferSchema.parse({
      transferId: transfer.id,
      deploymentId: transfer.deploymentId,
      archiveId,
      ...(agentHome && names.includes("agent-home") ? { from: agentHome } : {}),
      copies: names.map((name) => ({
        name,
        url: new URL(transferCopyDownloadPath(transfer.id, name), origin).toString(),
        ...transferCopySecrets(secrets, name),
      })),
    });
  }

  /**
   * The main computer wrote the quiesced archive for this change on its own disk and serves it:
   * the Account keeps the key and download token, sealed, to hand to the target that claims it.
   */
  async attachArchive(authorization: string | undefined, transferId: string, input: unknown) {
    const credentialHash = presentedHostCredentialHash(authorization);
    const archive = HostTransferArchiveRequestSchema.parse(input);
    return this.#database.transaction().execute(async (tx) => {
      const current = await lockCurrentMainComputer(tx, credentialHash);
      const transfer = await lockTransfer(tx, transferId, current.id);
      if (transfer.kind !== "change" || transfer.fromEpoch !== current.epoch)
        throw transferNotFound();
      if (transfer.state === "ready" && transfer.sealedArchive) {
        if (this.#openArchive(transfer).dataKey === archive.dataKey)
          return { transferId, state: transfer.state };
        throw refusal("This move already has an archive", "main-computer-transfer-not-ready");
      }
      if (transfer.state !== "preparing")
        throw refusal("This move is no longer being prepared", "main-computer-transfer-not-ready");
      if (!archive.manifest.quiesced || archive.manifest.sourceEpoch !== current.epoch)
        throw new ControlPlaneError(
          "bad_request",
          "A move needs an archive written while this computer was sealed for it",
        );
      // What its copies were sealed with, if it offered any.
      const offered = this.#offered(transfer);
      if (offered && offered.dataKey !== archive.dataKey)
        throw refusal("This move has another key", "main-computer-transfer-not-ready");
      await tx
        .updateTable("deploymentTransfers")
        .set({
          state: "ready",
          readyAt: this.#now(),
          sealedArchive: this.#sealArchive(transfer, { ...archive, copier: offered?.copier }),
          archiveSizeBytes: archive.sizeBytes,
          archiveManifest: JSON.stringify(archive.manifest),
        })
        .where("id", "=", transferId)
        .execute();
      return { transferId, state: "ready" as const };
    });
  }

  /** The source abandons its change; it is still the main computer and carries on. */
  async cancelBySource(authorization: string | undefined, transferId: string) {
    const credentialHash = presentedHostCredentialHash(authorization);
    return this.#database.transaction().execute(async (tx) => {
      const current = await lockCurrentMainComputer(tx, credentialHash);
      const transfer = await lockTransfer(tx, transferId, current.id);
      if (transfer.fromEpoch !== current.epoch || transfer.kind !== "change")
        throw transferNotFound();
      return this.#cancel(tx, transfer);
    });
  }

  /** The owner abandons a change before it flipped. */
  async cancelByOwner(accountId: ControlPlaneAccountId, transferId: string) {
    return this.#database.transaction().execute(async (tx) => {
      const deploymentId = await ownedTransferDeployment(tx, accountId, transferId);
      const transfer = await lockTransfer(tx, transferId, deploymentId);
      return this.#cancel(tx, transfer);
    });
  }

  /** Refuses a move to a computer of the owner's own that has not begun (`departureClosed`). */
  async #requireDeparture(tx: Tx, deploymentId: DeploymentId): Promise<void> {
    if (await this.#cloudComputers?.departureClosed?.(tx, deploymentId))
      throw refusal(
        "Moving Opensteer to your own computer isn't available for this Cloud Computer.",
        "main-computer-target-unavailable",
      );
  }

  /** "Start new": removes a lost Opensteer once its main computer's lease has lapsed. */
  abandon(
    accountId: ControlPlaneAccountId,
    deploymentId: DeploymentId,
    connectLifecycle?: Pick<ConnectLifecycleService, "settleHandoff">,
  ) {
    return abandonDeployment(this.#database, accountId, deploymentId, {
      ...(connectLifecycle ? { connectLifecycle } : {}),
      ...(this.#freshBoot ? { freshBoot: this.#freshBoot } : {}),
      departureClosed: async (tx, id) =>
        (await this.#cloudComputers?.departureClosed?.(tx, id)) ?? false,
      now: this.#now,
    });
  }

  /** A Mac its owner signed in on claims a ready transfer onto itself. */
  async claimForMac(
    accountId: ControlPlaneAccountId,
    transferId: string,
    input: AccountTransferClaimRequest,
  ): Promise<TransferClaim> {
    const request = AccountTransferClaimRequestSchema.parse(input);
    const claimed = await this.#database.transaction().execute(async (tx) => {
      const deploymentId = await ownedTransferDeployment(tx, accountId, transferId);
      await lockOwnedDeployment(tx, accountId, deploymentId);
      const transfer = await lockTransfer(tx, transferId, deploymentId);
      const target = transfer.target === null ? null : TransferTargetSchema.parse(transfer.target);
      if (
        target?.kind === "cloud-computer" ||
        (target?.kind === "device" && target.deviceId !== request.deviceId)
      )
        throw refusal("This move is for another computer", "main-computer-target-unavailable");
      // An app from before cannot fetch the archive from the source, and would keep claiming while
      // the source stays sealed. The move is cancelled as its owner would; the source learns it
      // from its lease and carries on.
      if (request.archive !== "source") {
        if (transfer.state !== "completed") await this.#cancel(tx, transfer);
        return undefined;
      }
      return this.#claim(tx, transfer, request.claimantKey, { kind: "mac", accountId });
    });
    if (!claimed)
      throw refusal("Update Opensteer on this Mac to move it here.", "main-computer-update-needed");
    return this.#claimAnswer(claimed);
  }

  /**
   * Opens a transfer for a Mac this Opensteer moved away from, from the copy it kept there: only
   * once the main computer's lease has run out, and only for an instance that was its main computer.
   * Asked again by the same Mac, it answers with a new token. The main computer's next renewal
   * cancels it (`MainComputerLeaseStore.renew`), so at the flip it had not been heard from since.
   */
  async reclaim(
    accountId: ControlPlaneAccountId,
    deploymentId: DeploymentId,
    input: AccountDeploymentReclaimRequest,
  ): Promise<AccountDeploymentReclaimResponse> {
    const request = AccountDeploymentReclaimRequestSchema.parse(input);
    return this.#database.transaction().execute(async (tx) => {
      await lockOwnedDeployment(tx, accountId, deploymentId);
      const now = this.#now();
      const { epoch, leaseExpiresAt } = await tx
        .selectFrom("deployments")
        .select(["epoch", "leaseExpiresAt"])
        .where("id", "=", deploymentId)
        .executeTakeFirstOrThrow();
      const former = await tx
        .selectFrom("deploymentFormerInstances")
        .select("epoch")
        .where("deploymentId", "=", deploymentId)
        .where("hostInstanceId", "=", request.hostInstanceId)
        .executeTakeFirst();
      if (!former) throw transferNotFound();
      if (!leaseRunOut(leaseExpiresAt, now))
        return { status: "lease-active", leaseEndsAt: leaseExpiresAt.toISOString() };
      const open = await openTransfer(tx, deploymentId);
      if (open && open.kind !== "restore")
        throw refusal("Another move of this Opensteer is open", "main-computer-transfer-open");
      if (!open) await this.#requireDeparture(tx, deploymentId);
      const id = open?.id ?? `dtr_${crypto.randomUUID()}`;
      if (!open)
        await tx
          .insertInto("deploymentTransfers")
          .values({
            id,
            deploymentId,
            kind: "restore",
            fromEpoch: epoch,
            state: "ready",
            target: null,
            claimantHash: null,
            claimerKind: null,
            claimerComputerId: null,
            claimExpiresAt: null,
            completionTokenHash: null,
            completedHostInstanceId: null,
            sealedResult: null,
            createdAt: now,
            readyAt: now,
            completedAt: null,
            cancelledAt: null,
          })
          .execute();
      const { completionToken } = await this.#hold(
        tx,
        await lockTransfer(tx, id, deploymentId),
        request.claimantKey,
        { kind: "mac", accountId },
      );
      const connect = await tx
        .selectFrom("deploymentConnect")
        .select("generation")
        .where("deploymentId", "=", deploymentId)
        .executeTakeFirst();
      return {
        status: "claimed",
        transferId: id,
        fromEpoch: epoch,
        completionToken,
        connectGeneration: Number(connect?.generation ?? 0),
      };
    });
  }

  /**
   * A Cloud Computer waiting to adopt claims the ready change aimed at it, or learns none is
   * ready yet. `claimantKey` is derived by the caller from the computer's own credentials.
   */
  async claimForCloudComputer(
    computerId: string,
    accountId: ControlPlaneAccountId,
    deploymentId: DeploymentId,
    claimantKey: string,
    archive?: "source",
  ): Promise<TransferClaim | null> {
    const result = await this.#database.transaction().execute(async (tx) => {
      await lockOwnedDeployment(tx, accountId, deploymentId);
      const open = await openTransfer(tx, deploymentId);
      const target =
        open?.target === null || open === undefined
          ? null
          : TransferTargetSchema.parse(open.target);
      const targetedHere = target?.kind === "cloud-computer" && target.computerId === computerId;
      if (!open || open.state !== "ready" || !targetedHere) return { kind: "none" as const };
      const transfer = await lockTransfer(tx, open.id, deploymentId);
      // An adopter from before direct source downloads cannot fetch from the source and would loop
      // rejecting the claim while the source stays sealed. Cancel the move so the source unseals.
      if (archive !== "source") {
        if (transfer.state !== "completed") await this.#cancel(tx, transfer);
        return { kind: "update-needed" as const };
      }
      return {
        kind: "claimed" as const,
        claimed: await this.#claim(tx, transfer, claimantKey, {
          kind: "cloud-computer",
          computerId,
        }),
      };
    });
    if (result.kind === "update-needed")
      throw refusal(
        "Rebuild this Cloud Computer before moving Opensteer to it.",
        "main-computer-update-needed",
      );
    return result.kind === "claimed" ? this.#claimAnswer(result.claimed) : null;
  }

  /**
   * Reconciles a transfer for an adopted Cloud Computer whose local Host is still waiting.
   * Returns an explicit status only for a transfer belonging to this account's Deployment; a
   * missing transfer throws `not_found`, which never authorizes wiping local volumes.
   */
  async cloudComputerTransferStatus(input: {
    readonly computerId: string;
    readonly accountId: ControlPlaneAccountId;
    readonly deploymentId: DeploymentId;
    readonly claimantKey: string;
    readonly request: CloudComputerTransferStatusRequest;
  }): Promise<CloudComputerTransferStatusResponse> {
    const parsed = CloudComputerTransferStatusRequestSchema.parse(input.request);
    return this.#database.transaction().execute(async (tx) => {
      const owned = await tx
        .selectFrom("deployments")
        .select("id")
        .where("id", "=", input.deploymentId)
        .where("ownerAccountId", "=", input.accountId)
        .executeTakeFirst();
      if (!owned) throw transferNotFound();
      const transfer = await tx
        .selectFrom("deploymentTransfers")
        .select(transferColumns)
        .where("id", "=", parsed.transferId)
        .where("deploymentId", "=", input.deploymentId)
        .executeTakeFirst();
      if (!transfer) throw transferNotFound();
      const claimantHash = sha256Base64Url(`cloud-computer\0${input.claimantKey}`);
      const holdsCurrentClaim =
        transfer.claimerKind === "cloud-computer" &&
        transfer.claimerComputerId === input.computerId &&
        transfer.claimantHash !== null &&
        sameHash(transfer.claimantHash, claimantHash);
      const tokenMatchesCurrent =
        parsed.completionTokenSha256 !== undefined &&
        transfer.completionTokenHash !== null &&
        sameHash(transfer.completionTokenHash, parsed.completionTokenSha256);
      const tokenWasReplaced =
        parsed.completionTokenSha256 !== undefined &&
        transfer.replacedCompletionTokenHashes.some((hash) =>
          sameHash(hash, parsed.completionTokenSha256!),
        );
      if (transfer.state === "completed") {
        return CloudComputerTransferStatusResponseSchema.parse({
          status: holdsCurrentClaim ? "completed-here" : "completed-elsewhere",
        });
      }
      if (transfer.state === "cancelled") {
        return CloudComputerTransferStatusResponseSchema.parse({ status: "cancelled" });
      }
      if (transfer.state === "ready") {
        if (
          holdsCurrentClaim &&
          (parsed.completionTokenSha256 === undefined || tokenMatchesCurrent)
        ) {
          return CloudComputerTransferStatusResponseSchema.parse({ status: "active" });
        }
        if (
          !holdsCurrentClaim ||
          tokenWasReplaced ||
          (parsed.completionTokenSha256 !== undefined && !tokenMatchesCurrent)
        ) {
          return CloudComputerTransferStatusResponseSchema.parse({ status: "claim-replaced" });
        }
      }
      return CloudComputerTransferStatusResponseSchema.parse({ status: "active" });
    });
  }

  /**
   * The adopted Host on the target completes the claimed transfer: the Account flips the epoch to
   * it, records the former instance, rotates the credential and hands the new one over. No lease
   * comes with it: the Host takes its lease by renewing, like any main computer. The pinned Host
   * completing again, with a fresh proof by its key, gets the same credential until its first
   * renewal acknowledges it.
   */
  async complete(
    transferId: string,
    input: HostTransferCompleteRequest,
  ): Promise<HostTransferCompleteResponse> {
    const request = HostTransferCompleteRequestSchema.parse(input);
    const envelope = parseEnvelope(request.authorityEnvelope);
    const authority = PersonalHostAccountAuthoritySchema.parse(
      verifyHostDiscoveryEnvelope(envelope),
    );
    const tokenHash = sha256Base64Url(request.completionToken);
    let flipped = false;
    let completedDeploymentId: DeploymentId | undefined;
    const answer = await this.#database.transaction().execute(async (tx) => {
      const candidate = await tx
        .selectFrom("deploymentTransfers")
        .select("deploymentId")
        .where("id", "=", transferId)
        .executeTakeFirst();
      if (!candidate) throw transferNotFound();
      const deploymentId = candidate.deploymentId;
      completedDeploymentId = deploymentId;
      // The same order unlink takes: the Connect session, the link, then the Deployment.
      await lockConnectSession(tx, deploymentId);
      const challenge = await tx
        .selectFrom("personalHostAccountLinkChallenges")
        .select("challengeId")
        .where("reservedDeploymentId", "=", deploymentId)
        .where("state", "=", "activated")
        .forNoKeyUpdate()
        .executeTakeFirst();
      const deployment = await tx
        .selectFrom("deployments")
        .select([
          "id",
          "ownerAccountId",
          "epoch",
          "lifecycle",
          "activeHostInstanceId",
          "leaseExpiresAt",
          "accountLink",
          "hostKeyFingerprint",
        ])
        .where("id", "=", deploymentId)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (!deployment) throw transferNotFound();
      // The flip updates the Host key. Take its address in databaseLockOrder.
      await tx
        .selectFrom("deploymentAddressOwners")
        .select("deploymentId")
        .where("deploymentId", "=", deploymentId.toLowerCase())
        .forNoKeyUpdate()
        .executeTakeFirst();
      const resource = await tx
        .selectFrom("deploymentConnectResources")
        .select("state")
        .where("deploymentId", "=", deploymentId)
        .forNoKeyUpdate()
        .executeTakeFirst();
      // Every row the flip writes, in the declared order, before the transfer itself.
      const credentialRow = await tx
        .selectFrom("deploymentCredentials")
        .select(["deploymentId", "tokenHash"])
        .where("deploymentId", "=", deploymentId)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (!credentialRow) throw transferNotFound();
      await tx
        .selectFrom("deploymentConnect")
        .select("deploymentId")
        .where("deploymentId", "=", deploymentId)
        .forNoKeyUpdate()
        .executeTakeFirst();
      const transfer = await lockTransfer(tx, transferId, deploymentId);
      const isCurrentToken =
        transfer.completionTokenHash !== null && sameHash(transfer.completionTokenHash, tokenHash);
      const isReplacedToken =
        !isCurrentToken &&
        transfer.replacedCompletionTokenHashes.some((hash) => sameHash(hash, tokenHash));
      if (!isCurrentToken && !isReplacedToken) throw transferNotFound();
      // Every answer from here on, a refusal included, is to a Host that proved its key.
      const now = this.#now();
      verifyProof(request, authority, transfer, tokenHash, envelope, now);
      if (authority.deploymentId !== deploymentId)
        throw new ControlPlaneError("bad_request", "The Host is for another Opensteer");
      const fingerprint = hostKeyFingerprint(envelope.publicKey.spki);
      if (isReplacedToken) {
        if (transfer.state === "completed")
          throw refusal("This move was completed by another Host", "main-computer-epoch-moved");
        if (transfer.state === "cancelled")
          throw refusal("This move was cancelled", "main-computer-transfer-not-ready");
        throw refusal(
          "Another computer holds the claim on this move",
          "main-computer-transfer-not-ready",
        );
      }

      if (transfer.state === "completed") {
        // Only the Host the Account still pins, by instance and key, recovers its credential, and
        // only until its first lease renewal shows it installed it.
        if (
          transfer.completedHostInstanceId !== authority.hostInstanceId ||
          deployment.lifecycle !== "active" ||
          deployment.activeHostInstanceId !== authority.hostInstanceId ||
          deployment.hostKeyFingerprint !== fingerprint ||
          deployment.epoch !== transfer.fromEpoch + 1
        )
          throw refusal("This move was completed by another Host", "main-computer-epoch-moved");
        if (!transfer.sealedResult)
          throw new ControlPlaneError("conflict", "This Host already installed its credential");
        return HostTransferCompleteResponseSchema.parse({
          deploymentCredential: this.#cipher.open(
            `transfer:${transfer.id}`,
            deployment.epoch,
            transfer.sealedResult,
          ),
          epoch: deployment.epoch,
        });
      }
      if (transfer.state !== "ready" || !transfer.claimerKind)
        throw refusal("This move is not ready to complete", "main-computer-transfer-not-ready");
      if (deployment.lifecycle !== "active" || deployment.epoch !== transfer.fromEpoch)
        throw refusal("This Opensteer moved on", "main-computer-epoch-moved");
      if (authority.hostInstanceId === deployment.activeHostInstanceId)
        throw new ControlPlaneError("bad_request", "A move needs a new Host instance");
      const formerUse = await tx
        .selectFrom("deploymentFormerInstances")
        .select("epoch")
        .where("deploymentId", "=", deploymentId)
        .where("hostInstanceId", "=", authority.hostInstanceId)
        .executeTakeFirst();
      if (formerUse) throw new ControlPlaneError("bad_request", "A move needs a new Host instance");
      const keyInUse = await tx
        .selectFrom("deployments")
        .select("id")
        .where("hostKeyFingerprint", "=", fingerprint as never)
        .where("id", "!=", deploymentId)
        .executeTakeFirst();
      if (keyInUse) throw new ControlPlaneError("conflict", "That Host key belongs elsewhere");

      const epoch = transfer.fromEpoch + 1;
      const onCloudComputer = transfer.claimerKind === "cloud-computer";
      const placement = onCloudComputer
        ? await this.#requireCloudComputers().placement(
            tx,
            transfer.claimerComputerId!,
            deploymentId,
            transfer.claimantHash,
          )
        : undefined;
      if (onCloudComputer && !placement)
        throw refusal(
          "That Cloud Computer can no longer take this Opensteer",
          "main-computer-target-unavailable",
        );
      if (placement && authority.canonicalOrigin !== placement.canonicalOrigin)
        throw new ControlPlaneError("bad_request", "The Host origin does not match this computer");
      const deploymentCredential = createHostCredential();
      await tx
        .updateTable("deployments")
        .set({
          epoch,
          activeHostInstanceId: authority.hostInstanceId,
          hostKeyFingerprint: fingerprint as never,
          canonicalOrigin: placement?.canonicalOrigin ?? authority.canonicalOrigin,
          authorityEnvelope: JSON.stringify(envelope),
          // Every main computer, Mac or Cloud Computer, is reached at the same Connect address, so
          // a move never changes where apps, devices and agents find this Opensteer.
          reachability: "routed",
          oidcClientId: (placement?.oidcClientId ?? null) as never,
          // A Deployment that was never linked (a Home that ran on its own server) is linked here.
          ...(deployment.accountLink === null
            ? {
                accountLink: JSON.stringify({
                  generation: randomBytes(32).toString("base64url"),
                  issuer: this.#issuer.origin,
                  subject: deployment.ownerAccountId,
                }),
              }
            : {}),
          directoryGeneration: sql`directory_generation + 1`,
          ...flippedLease(now),
          mainComputerKind: onCloudComputer ? "cloud-computer" : "mac",
          mainComputerName: request.mainComputer.name,
          updatedAt: now,
        })
        .where("id", "=", deploymentId)
        .executeTakeFirstOrThrow();
      if (resource && resource.state !== "revoked")
        await tx
          .updateTable("deploymentConnectResources")
          .set({ handoffOperationId: `cop_${crypto.randomUUID()}` as ConnectOperationId })
          .where("deploymentId", "=", deploymentId)
          .execute();
      await tx
        .updateTable("deploymentCredentials")
        .set({ tokenHash: hashCredential(deploymentCredential), rotatedAt: now })
        .where("deploymentId", "=", deploymentId)
        .executeTakeFirstOrThrow();
      await tx
        .updateTable("deploymentConnect")
        .set({
          state: "disabled",
          origin: null,
          accessRoute: null,
          observedAt: null,
          updatedAt: now,
        })
        .where("deploymentId", "=", deploymentId)
        .execute();
      await tx
        .updateTable("deploymentTransfers")
        .set({
          state: "completed",
          completedAt: now,
          completedHostInstanceId: authority.hostInstanceId,
          sealedResult: this.#cipher.seal(`transfer:${transfer.id}`, epoch, deploymentCredential),
          sealedArchive: null,
        })
        .where("id", "=", transfer.id)
        .executeTakeFirstOrThrow();
      await tx
        .insertInto("deploymentFormerInstances")
        .values({
          deploymentId,
          epoch: transfer.fromEpoch,
          hostInstanceId: deployment.activeHostInstanceId,
          credentialHash: credentialRow.tokenHash,
          supersededAt: now,
        })
        .execute();
      if (challenge)
        await tx
          .updateTable("personalHostAccountLinkChallenges")
          .set({ hostCredentialHash: hashCredential(deploymentCredential), updatedAt: now })
          .where("challengeId", "=", challenge.challengeId)
          .executeTakeFirstOrThrow();
      if (
        await this.#cloudComputers?.flip(tx, {
          id: deploymentId,
          onto: onCloudComputer ? transfer.claimerComputerId! : null,
          claimantHash: onCloudComputer ? transfer.claimantHash : null,
          fingerprint,
          now,
        })
      )
        flipped = true;
      return HostTransferCompleteResponseSchema.parse({ deploymentCredential, epoch });
    });
    if (completedDeploymentId)
      await this.#settleConnectHandoff(completedDeploymentId).catch(() => undefined);
    if (flipped) this.#cloudComputers?.afterFlip();
    return answer;
  }

  /** Cancels transfers nobody finished in their time. */
  async sweep(): Promise<void> {
    const now = this.#now();
    const stale = await this.#database
      .selectFrom("deploymentTransfers")
      .select(["id", "deploymentId", "state"])
      .where((where) =>
        where.or([
          where.and([
            where("state", "=", "ready"),
            where("readyAt", "<", new Date(now.getTime() - readyTransferMilliseconds)),
          ]),
          where.and([
            where("state", "=", "preparing"),
            where("createdAt", "<", new Date(now.getTime() - preparingTransferMilliseconds)),
          ]),
        ]),
      )
      .orderBy("id")
      .limit(100)
      .execute();
    for (const { id, deploymentId, state } of stale)
      await this.#database.transaction().execute(async (tx) => {
        await tx
          .selectFrom("deployments")
          .select("id")
          .where("id", "=", deploymentId)
          .forNoKeyUpdate()
          .executeTakeFirst();
        const transfer = await lockTransfer(tx, id, deploymentId);
        if (transfer.state === state) await this.#cancel(tx, transfer);
      });
  }

  async #cancel(tx: Tx, transfer: TransferRow) {
    if (transfer.state === "completed")
      throw refusal("This move already completed", "main-computer-epoch-moved");
    if (transfer.state !== "cancelled")
      await tx
        .updateTable("deploymentTransfers")
        .set({ state: "cancelled", cancelledAt: this.#now(), sealedArchive: null })
        .where("id", "=", transfer.id)
        .execute();
    return { transferId: transfer.id, state: "cancelled" as const };
  }

  async #claim(tx: Tx, transfer: TransferRow, claimantKey: string, claimer: TransferClaimer) {
    if (transfer.state !== "ready" || !transfer.sealedArchive)
      throw refusal("This move is not ready", "main-computer-transfer-not-ready");
    // The source serves the archive at the Deployment's Connect address, which only it holds
    // until the flip.
    const origin = await connectOrigin(tx, transfer.deploymentId);
    if (!origin)
      throw refusal(
        "The computer moving this Opensteer cannot be reached through Opensteer Connect",
        "main-computer-transfer-not-ready",
      );
    return { transfer, origin, ...(await this.#hold(tx, transfer, claimantKey, claimer)) };
  }

  /** Records the claim, and the one token that completes the transfer. */
  async #hold(tx: Tx, transfer: TransferRow, claimantKey: string, claimer: TransferClaimer) {
    const now = this.#now();
    const claimantHash = claimerHash(claimer.kind, claimantKey);
    if (
      transfer.claimantHash &&
      transfer.claimExpiresAt &&
      transfer.claimExpiresAt > now &&
      !sameHash(transfer.claimantHash, claimantHash)
    )
      throw refusal(
        "Another computer is adopting this Opensteer",
        "main-computer-transfer-claimed",
      );
    const completionToken = `otc_${randomBytes(32).toString("base64url")}`;
    const claimExpiresAt = new Date(now.getTime() + transferClaimMilliseconds);
    const replacedCompletionTokenHashes =
      transfer.completionTokenHash !== null
        ? [
            ...transfer.replacedCompletionTokenHashes.filter(
              (hash) => hash !== transfer.completionTokenHash,
            ),
            transfer.completionTokenHash,
          ]
        : transfer.replacedCompletionTokenHashes;
    await tx
      .updateTable("deploymentTransfers")
      .set({
        claimantHash,
        claimerKind: claimer.kind,
        claimerComputerId: claimer.kind === "cloud-computer" ? claimer.computerId : null,
        claimExpiresAt,
        completionTokenHash: sha256Base64Url(completionToken),
        replacedCompletionTokenHashes: [...replacedCompletionTokenHashes],
      })
      .where("id", "=", transfer.id)
      .execute();
    return { completionToken, claimExpiresAt };
  }

  #claimAnswer(claimed: {
    readonly transfer: TransferRow;
    readonly origin: string;
    readonly completionToken: string;
    readonly claimExpiresAt: Date;
  }): TransferClaim {
    const { transfer } = claimed;
    const secrets = this.#openArchive(transfer);
    return TransferClaimSchema.parse({
      transferId: transfer.id,
      deploymentId: transfer.deploymentId,
      kind: transfer.kind,
      fromEpoch: transfer.fromEpoch,
      archive: {
        sizeBytes: Number(transfer.archiveSizeBytes),
        manifest: ArchiveManifestSummarySchema.parse(transfer.archiveManifest),
        dataKey: secrets.dataKey,
        url: new URL(transferArchiveDownloadPath(transfer.id), claimed.origin).toString(),
        downloadToken: secrets.downloadToken,
      },
      completionToken: claimed.completionToken,
      claimExpiresAt: claimed.claimExpiresAt.toISOString(),
    });
  }

  #sealArchive(transfer: TransferRow, secrets: ArchiveSecrets): string {
    const { dataKey, downloadToken, archiveId, agentHome, copier, resting } = secrets;
    return this.#cipher.seal(
      archiveContext(transfer.id),
      transfer.fromEpoch,
      JSON.stringify({ dataKey, downloadToken, archiveId, agentHome, copier, resting }),
    );
  }

  #offered(transfer: TransferRow): ArchiveSecrets | null {
    return transfer.sealedArchive === null ? null : this.#openArchive(transfer);
  }

  #openArchive(transfer: TransferRow): ArchiveSecrets {
    return JSON.parse(
      this.#cipher.open(archiveContext(transfer.id), transfer.fromEpoch, transfer.sealedArchive!),
    ) as ArchiveSecrets;
  }

  #requireCloudComputers(): TransferCloudComputers {
    if (!this.#cloudComputers)
      throw new ControlPlaneError("unavailable", "Cloud Computers are not available");
    return this.#cloudComputers;
  }
}

/** What the lease tells the current main computer about a change from its epoch. */
export const leaseTransfer: LeaseTransferLookup = async (tx, deploymentId, epoch) => {
  const change = await tx
    .selectFrom("deploymentTransfers")
    .select(["id", "kind", "state", "target"])
    .where("deploymentId", "=", deploymentId)
    .where("kind", "=", "change")
    .where("fromEpoch", "=", epoch)
    .orderBy(sql`case when state in ('preparing', 'ready') then 0 else 1 end`, "asc")
    .orderBy("createdAt", "desc")
    .limit(1)
    .executeTakeFirst();
  return change ? transferView(change) : null;
};

/** The open transfer of each listed Deployment, for the Account's directory. */
export async function openTransferViews(
  database: Kysely<ControlPlaneDatabaseSchema>,
  deploymentIds: readonly DeploymentId[],
): Promise<ReadonlyMap<string, TransferView>> {
  if (deploymentIds.length === 0) return new Map();
  const rows = await database
    .selectFrom("deploymentTransfers")
    .select(["id", "deploymentId", "kind", "state", "target"])
    .where("deploymentId", "in", deploymentIds)
    .where("state", "in", ["preparing", "ready"])
    .execute();
  return new Map(rows.map((row) => [row.deploymentId, transferView(row)]));
}

async function openTransfer(tx: Tx, deploymentId: DeploymentId) {
  return tx
    .selectFrom("deploymentTransfers")
    .select(transferColumns)
    .where("deploymentId", "=", deploymentId)
    .where("state", "in", ["preparing", "ready"])
    .executeTakeFirst();
}

/** Where the Deployment's main computer can be reached through Connect, if it can be now. */
async function connectOrigin(tx: Tx, deploymentId: DeploymentId): Promise<string | undefined> {
  const connect = await tx
    .selectFrom("deploymentConnect")
    .select(["state", "origin"])
    .where("deploymentId", "=", deploymentId)
    .executeTakeFirst();
  return connect?.origin && (connect.state === "ready" || connect.state === "offline")
    ? connect.origin
    : undefined;
}

const claimerHash = (kind: TransferClaimer["kind"], claimantKey: string) =>
  sha256Base64Url(`${kind}\0${claimantKey}`);
const macClaimantHash = (claimantKey: string) => claimerHash("mac", claimantKey);

async function lockTransfer(tx: Tx, transferId: string, deploymentId: DeploymentId) {
  const transfer = await tx
    .selectFrom("deploymentTransfers")
    .select(transferColumns)
    .where("id", "=", transferId)
    .where("deploymentId", "=", deploymentId)
    .forNoKeyUpdate()
    .executeTakeFirst();
  if (!transfer) throw transferNotFound();
  return transfer as TransferRow;
}

async function ownedTransferDeployment(
  tx: Tx,
  accountId: ControlPlaneAccountId,
  transferId: string,
): Promise<DeploymentId> {
  const owned = await tx
    .selectFrom("deploymentTransfers")
    .innerJoin("deployments", "deployments.id", "deploymentTransfers.deploymentId")
    .select("deployments.id as id")
    .where("deploymentTransfers.id", "=", transferId)
    .where("deployments.ownerAccountId", "=", accountId)
    .executeTakeFirst();
  if (!owned) throw transferNotFound();
  await tx
    .selectFrom("deployments")
    .select("id")
    .where("id", "=", owned.id)
    .forNoKeyUpdate()
    .executeTakeFirstOrThrow();
  return owned.id;
}

async function lockOwnedDeployment(
  tx: Tx,
  accountId: ControlPlaneAccountId,
  deploymentId: DeploymentId,
) {
  const deployment = await tx
    .selectFrom("deployments")
    .select("id")
    .where("id", "=", deploymentId)
    .where("ownerAccountId", "=", accountId)
    .where("lifecycle", "=", "active")
    .forNoKeyUpdate()
    .executeTakeFirst();
  if (!deployment) throw new ControlPlaneError("not_found", "Deployment was not found");
  return deployment;
}

function archiveContext(transferId: string): string {
  return `transfer-archive:${transferId}`;
}

function parseEnvelope(input: unknown): HostDiscoveryEnvelope {
  const parsed = HostDiscoveryEnvelopeSchema.safeParse(input);
  if (!parsed.success) throw new ControlPlaneError("bad_request", "The Host authority is invalid");
  return parsed.data;
}

function verifyProof(
  request: HostTransferCompleteRequest,
  authority: { readonly hostInstanceId: HostInstanceId; readonly deploymentId: DeploymentId },
  transfer: TransferRow,
  tokenHash: string,
  envelope: HostDiscoveryEnvelope,
  now: Date,
): void {
  const document = request.proof.document;
  const issuedAt = Date.parse(document.issuedAt);
  const expiresAt = Date.parse(document.expiresAt);
  const signed = (() => {
    try {
      verifyHostEnvelope(
        envelope.publicKey.spki,
        request.proof.signature,
        mainComputerTransferProofSigningBytes(document),
      );
      return true;
    } catch {
      return false;
    }
  })();
  if (
    !signed ||
    document.transferId !== transfer.id ||
    document.deploymentId !== transfer.deploymentId ||
    document.fromEpoch !== transfer.fromEpoch ||
    document.hostInstanceId !== authority.hostInstanceId ||
    document.completionTokenSha256 !== tokenHash ||
    expiresAt <= issuedAt ||
    expiresAt - issuedAt > proofWindowMilliseconds
  )
    throw new ControlPlaneError("forbidden", "The completion proof is invalid");
  // Signed by this Host for this transfer, only at the wrong time: its clock is off. Said so, so
  // the computer can ask its person to check the date and time; it waits and tries again.
  if (issuedAt > now.getTime() + proofSkewMilliseconds || expiresAt <= now.getTime())
    throw new ControlPlaneError("conflict", "This computer's clock is wrong", {
      reason: "main-computer-clock-wrong",
    });
}

function sameHash(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.byteLength === b.byteLength && timingSafeEqual(a, b);
}
