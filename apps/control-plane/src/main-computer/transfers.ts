import { randomBytes, timingSafeEqual } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  PersonalHostAccountAuthoritySchema,
  type ControlPlaneAccountId,
} from "@opensteer/control-plane-protocol";
import {
  BackupManifestSummarySchema,
  HostTransferArchiveRequestSchema,
  HostTransferBeginRequestSchema,
  TransferTargetSchema,
  type HostTransferBeginRequest,
  type TransferState,
  type TransferView,
} from "@opensteer/control-plane-protocol/main-computer";
import {
  AccountTransferClaimRequestSchema,
  CloudComputerTransferStatusRequestSchema,
  CloudComputerTransferStatusResponseSchema,
  HostTransferCompleteRequestSchema,
  HostTransferCompleteResponseSchema,
  TransferClaimSchema,
  mainComputerTransferProofSigningBytes,
  type AccountDeploymentRestoreResponse,
  type AccountTransferClaimRequest,
  type CloudComputerTransferStatusRequest,
  type CloudComputerTransferStatusResponse,
  type HostTransferCompleteRequest,
  type HostTransferCompleteResponse,
  type TransferClaim,
} from "@opensteer/control-plane-protocol/main-computer-completion";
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
import { abandonDeployment, keepsNoLeaseRefusal } from "./abandon.js";
import { createHostCredential, hashCredential } from "../auth/credentials.js";
import { CloudComputerSecretCipher } from "../cloud-computers/secret-cipher.js";
import { lockConnectSession } from "../database/advisory-locks.js";
import type { ControlPlaneDatabaseSchema } from "../database/schema.js";
import { ControlPlaneError } from "../server/errors.js";
import { lockCurrentMainComputer } from "./authority.js";
import type { DeploymentBackupService, ProtectedBackups } from "./backups.js";
import {
  deploymentTakeover,
  flippedLease,
  keepsLease,
  presentedHostCredentialHash,
  type LeaseTransferLookup,
} from "./lease.js";

/** How long a claim keeps others out; the same claimer may claim again at any time. */
export const transferClaimMilliseconds = 30 * 60 * 1_000;
/** A `ready` transfer nobody completed in this long is cancelled. */
export const readyTransferMilliseconds = 24 * 60 * 60 * 1_000;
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
}

export interface DeploymentTransferServiceOptions {
  readonly backups: DeploymentBackupService;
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
  readonly backupId: string | null;
  readonly claimantHash: string | null;
  readonly claimerKind: "mac" | "cloud-computer" | null;
  readonly claimerComputerId: string | null;
  readonly claimExpiresAt: Date | null;
  readonly completionTokenHash: string | null;
  readonly replacedCompletionTokenHashes: readonly string[];
  readonly completedHostInstanceId: string | null;
  readonly sealedResult: string | null;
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
  "backupId",
  "claimantHash",
  "claimerKind",
  "claimerComputerId",
  "claimExpiresAt",
  "completionTokenHash",
  "replacedCompletionTokenHashes",
  "completedHostInstanceId",
  "sealedResult",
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
    | "main-computer-restore-open"
    | "main-computer-no-backup"
    | "main-computer-transfer-not-ready"
    | "main-computer-transfer-claimed"
    | "main-computer-epoch-moved"
    | "main-computer-target-unavailable",
) => new ControlPlaneError("conflict", message, { reason });
const transferNotFound = () => new ControlPlaneError("not_found", "Transfer not found");

/**
 * Moving an Opensteer to another computer: a change its main computer starts, or a restore its
 * owner opens once the old main computer's lease ran out. The flip happens in one transaction.
 */
export class DeploymentTransferService {
  readonly #database: Kysely<ControlPlaneDatabaseSchema>;
  readonly #backups: DeploymentBackupService;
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
    this.#backups = options.backups;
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
      const current = await lockCurrentMainComputer(
        tx,
        credentialHash,
        {
          deploymentId: request.deploymentId,
          hostInstanceId: request.hostInstanceId,
          epoch: request.epoch,
        },
        "update",
      );
      const open = await openTransfer(tx, current.deploymentId);
      if (open) {
        if (
          open.kind === "change" &&
          open.fromEpoch === current.epoch &&
          isDeepStrictEqual(open.target, request.target)
        )
          return { transferId: open.id, state: open.state };
        throw open.kind === "restore"
          ? refusal("A restore of this Opensteer is open", "main-computer-restore-open")
          : refusal("Another move of this Opensteer is open", "main-computer-transfer-open");
      }
      if (
        request.target.kind === "cloud-computer" &&
        !(await this.#cloudComputers?.isAdoptingTarget(
          tx,
          current.ownerAccountId,
          current.deploymentId,
          request.target.computerId,
        ))
      )
        throw refusal(
          "That Cloud Computer is not waiting for this Opensteer",
          "main-computer-target-unavailable",
        );
      const id = `dtr_${crypto.randomUUID()}`;
      await tx
        .insertInto("deploymentTransfers")
        .values({
          id,
          deploymentId: current.deploymentId,
          kind: "change",
          fromEpoch: current.epoch,
          state: "preparing",
          target: JSON.stringify(request.target),
          backupId: null,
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

  /** Attaches the quiesced backup the main computer wrote after it started this change. */
  async attachArchive(authorization: string | undefined, transferId: string, input: unknown) {
    const credentialHash = presentedHostCredentialHash(authorization);
    const { backupId } = HostTransferArchiveRequestSchema.parse(input);
    return this.#database.transaction().execute(async (tx) => {
      const current = await lockCurrentMainComputer(tx, credentialHash, {}, "update");
      const transfer = await lockTransfer(tx, transferId, current.deploymentId);
      if (transfer.kind !== "change" || transfer.fromEpoch !== current.epoch)
        throw transferNotFound();
      if (transfer.state === "ready" && transfer.backupId === backupId)
        return { transferId, state: transfer.state };
      if (transfer.state !== "preparing")
        throw refusal("This move is no longer being prepared", "main-computer-transfer-not-ready");
      const backup = await tx
        .selectFrom("deploymentBackups")
        .select(["state", "quiesced", "epoch", "createdAt"])
        .where("id", "=", backupId)
        .where("deploymentId", "=", current.deploymentId)
        .executeTakeFirst();
      if (!backup) throw new ControlPlaneError("not_found", "Backup not found");
      if (
        backup.state !== "completed" ||
        !backup.quiesced ||
        backup.epoch !== current.epoch ||
        backup.createdAt < transfer.createdAt
      )
        throw new ControlPlaneError(
          "bad_request",
          "A move needs a completed, sealed backup made after it started",
        );
      await tx
        .updateTable("deploymentTransfers")
        .set({ state: "ready", backupId, readyAt: this.#now() })
        .where("id", "=", transferId)
        .execute();
      return { transferId, state: "ready" as const };
    });
  }

  /** The source abandons its change; it is still the main computer and carries on. */
  async cancelBySource(authorization: string | undefined, transferId: string) {
    const credentialHash = presentedHostCredentialHash(authorization);
    return this.#database.transaction().execute(async (tx) => {
      const current = await lockCurrentMainComputer(tx, credentialHash, {}, "update");
      const transfer = await lockTransfer(tx, transferId, current.deploymentId);
      if (transfer.fromEpoch !== current.epoch || transfer.kind !== "change")
        throw transferNotFound();
      return this.#cancel(tx, transfer);
    });
  }

  /** The owner abandons a change or a restore before it flipped. */
  async cancelByOwner(accountId: ControlPlaneAccountId, transferId: string) {
    return this.#database.transaction().execute(async (tx) => {
      const deploymentId = await ownedTransferDeployment(tx, accountId, transferId);
      const transfer = await lockTransfer(tx, transferId, deploymentId);
      return this.#cancel(tx, transfer);
    });
  }

  /**
   * Opens a restore onto the computer the owner is on, from the newest completed backup, once the
   * old main computer's lease ran out. An open restore is answered again.
   */
  async restore(
    accountId: ControlPlaneAccountId,
    deploymentId: DeploymentId,
  ): Promise<AccountDeploymentRestoreResponse> {
    return this.#database.transaction().execute(async (tx) => {
      const deployment = await lockOwnedDeployment(tx, accountId, deploymentId);
      if (!keepsLease(deployment)) throw keepsNoLeaseRefusal();
      const now = this.#now();
      const open = await openTransfer(tx, deploymentId);
      if (open?.kind === "change")
        throw refusal("A move of this Opensteer is open", "main-computer-transfer-open");
      if (open) return { status: "opened", ...(await restoreAnswer(tx, open)) };
      const takeover = await deploymentTakeover(tx, deploymentId, now);
      if (!takeover?.allowed)
        return { status: "lease-active", leaseEndsAt: deployment.leaseExpiresAt.toISOString() };
      const newest = await tx
        .selectFrom("deploymentBackups")
        .select("id")
        .where("deploymentId", "=", deploymentId)
        .where("state", "=", "completed")
        .orderBy("completedAt", "desc")
        .limit(1)
        .executeTakeFirst();
      if (!newest) throw refusal("This Opensteer has no backup", "main-computer-no-backup");
      const id = `dtr_${crypto.randomUUID()}`;
      await tx
        .insertInto("deploymentTransfers")
        .values({
          id,
          deploymentId,
          kind: "restore",
          fromEpoch: deployment.epoch,
          state: "ready",
          target: null,
          backupId: newest.id,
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
      const opened = await lockTransfer(tx, id, deploymentId);
      return { status: "opened", ...(await restoreAnswer(tx, opened)) };
    });
  }

  /** Removes a lost Opensteer with no completed backup once its lease has lapsed. */
  abandon(
    accountId: ControlPlaneAccountId,
    deploymentId: DeploymentId,
    connectLifecycle?: Pick<ConnectLifecycleService, "settleHandoff">,
  ) {
    return abandonDeployment(this.#database, accountId, deploymentId, {
      ...(connectLifecycle ? { connectLifecycle } : {}),
      ...(this.#freshBoot ? { freshBoot: this.#freshBoot } : {}),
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
      return this.#claim(tx, transfer, request.claimantKey, { kind: "mac", accountId });
    });
    return this.#claimAnswer(claimed);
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
  ): Promise<TransferClaim | null> {
    const claimed = await this.#database.transaction().execute(async (tx) => {
      await lockOwnedDeployment(tx, accountId, deploymentId);
      const open = await openTransfer(tx, deploymentId);
      const target =
        open?.target === null || open === undefined
          ? null
          : TransferTargetSchema.parse(open.target);
      const targetedHere =
        open?.kind === "restore" ||
        (target?.kind === "cloud-computer" && target.computerId === computerId);
      if (!open || open.state !== "ready" || !targetedHere) return undefined;
      if (
        open.kind === "restore" &&
        !(await deploymentTakeover(tx, deploymentId, this.#now()))?.allowed
      )
        return undefined;
      const transfer = await lockTransfer(tx, open.id, deploymentId);
      return this.#claim(tx, transfer, claimantKey, { kind: "cloud-computer", computerId });
    });
    return claimed ? this.#claimAnswer(claimed) : null;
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
      if (
        transfer.kind === "restore" &&
        !(await deploymentTakeover(tx, deploymentId, now))?.allowed
      )
        throw refusal("The old main computer's lease is held again", "main-computer-epoch-moved");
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

  /** Cancels ready transfers nobody completed in a day. */
  async sweep(): Promise<void> {
    const now = this.#now();
    const stale = await this.#database
      .selectFrom("deploymentTransfers")
      .select(["id", "deploymentId"])
      .where("state", "=", "ready")
      .where("readyAt", "<", new Date(now.getTime() - readyTransferMilliseconds))
      .orderBy("id")
      .limit(100)
      .execute();
    for (const { id, deploymentId } of stale)
      await this.#database.transaction().execute(async (tx) => {
        await tx
          .selectFrom("deployments")
          .select("id")
          .where("id", "=", deploymentId)
          .forNoKeyUpdate()
          .executeTakeFirst();
        const transfer = await lockTransfer(tx, id, deploymentId);
        if (transfer.state === "ready") await this.#cancel(tx, transfer);
      });
  }

  async #cancel(tx: Tx, transfer: TransferRow) {
    if (transfer.state === "completed")
      throw refusal("This move already completed", "main-computer-epoch-moved");
    if (transfer.state !== "cancelled")
      await tx
        .updateTable("deploymentTransfers")
        .set({ state: "cancelled", cancelledAt: this.#now() })
        .where("id", "=", transfer.id)
        .execute();
    return { transferId: transfer.id, state: "cancelled" as const };
  }

  async #claim(tx: Tx, transfer: TransferRow, claimantKey: string, claimer: TransferClaimer) {
    if (transfer.state !== "ready" || !transfer.backupId)
      throw refusal("This move is not ready", "main-computer-transfer-not-ready");
    const now = this.#now();
    const claimantHash = sha256Base64Url(`${claimer.kind}\0${claimantKey}`);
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
    const backup = await tx
      .selectFrom("deploymentBackups")
      .select(["id", "accountId", "objectKey", "wrappedKey", "manifest", "sizeBytes"])
      .where("id", "=", transfer.backupId)
      .executeTakeFirstOrThrow();
    return { transfer, backup, completionToken, claimExpiresAt };
  }

  async #claimAnswer(claimed: {
    readonly transfer: TransferRow;
    readonly backup: {
      readonly id: string;
      readonly accountId: ControlPlaneAccountId;
      readonly objectKey: string;
      readonly wrappedKey: string;
      readonly manifest: unknown;
      readonly sizeBytes: string | null;
    };
    readonly completionToken: string;
    readonly claimExpiresAt: Date;
  }): Promise<TransferClaim> {
    const { transfer, backup } = claimed;
    const dataKey = await this.#backups.keyring.unwrap(backup.wrappedKey, {
      accountId: backup.accountId,
      deploymentId: transfer.deploymentId,
    });
    const download = this.#backups.storage.signDownload(backup.objectKey, this.#now());
    return TransferClaimSchema.parse({
      transferId: transfer.id,
      deploymentId: transfer.deploymentId,
      kind: transfer.kind,
      fromEpoch: transfer.fromEpoch,
      archive: {
        backupId: backup.id,
        sizeBytes: Number(backup.sizeBytes),
        manifest: BackupManifestSummarySchema.parse(backup.manifest),
        dataKey: dataKey.toString("base64"),
        url: download.url,
        urlExpiresAt: download.expiresAt.toISOString(),
      },
      completionToken: claimed.completionToken,
      claimExpiresAt: claimed.claimExpiresAt.toISOString(),
    });
  }

  #requireCloudComputers(): TransferCloudComputers {
    if (!this.#cloudComputers)
      throw new ControlPlaneError("unavailable", "Cloud Computers are not available");
    return this.#cloudComputers;
  }
}

/** What the lease tells the current main computer, and whether a restore is open. */
export const leaseTransfer: LeaseTransferLookup = async (tx, deploymentId, epoch) => {
  const restore = await tx
    .selectFrom("deploymentTransfers")
    .select("id")
    .where("deploymentId", "=", deploymentId)
    .where("kind", "=", "restore")
    .where("state", "in", ["preparing", "ready"])
    .executeTakeFirst();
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
  return { view: change ? transferView(change) : null, restoreOpen: restore !== undefined };
};

/** Backups an open transfer points at; retention keeps them. */
export const transferProtectedBackups: ProtectedBackups = async (tx, deploymentId) =>
  (
    await tx
      .selectFrom("deploymentTransfers")
      .select("backupId")
      .where("deploymentId", "=", deploymentId)
      .where("state", "in", ["preparing", "ready"])
      .where("backupId", "is not", null)
      .execute()
  ).map((row) => row.backupId!);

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
    .select(["id", "epoch", "leaseExpiresAt", "mainComputerKind"])
    .where("id", "=", deploymentId)
    .where("ownerAccountId", "=", accountId)
    .where("lifecycle", "=", "active")
    .forNoKeyUpdate()
    .executeTakeFirst();
  if (!deployment) throw new ControlPlaneError("not_found", "Deployment was not found");
  return deployment;
}

async function restoreAnswer(tx: Tx, transfer: TransferRow) {
  const backup = await tx
    .selectFrom("deploymentBackups")
    .select(["id", "completedAt", "sizeBytes"])
    .where("id", "=", transfer.backupId!)
    .executeTakeFirstOrThrow();
  return {
    transfer: transferView(transfer),
    backup: {
      backupId: backup.id,
      completedAt: backup.completedAt!.toISOString(),
      sizeBytes: Number(backup.sizeBytes),
    },
  };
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
