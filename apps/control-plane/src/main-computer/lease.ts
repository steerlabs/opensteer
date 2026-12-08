import {
  HostLeaseReleaseRequestSchema,
  HostLeaseReleaseResponseSchema,
  HostLeaseRequestSchema,
  HostLeaseResponseSchema,
  hostLeaseClockMarginMilliseconds,
  hostLeaseLifetimeMilliseconds,
  type HostLeaseReleaseRequest,
  type HostLeaseReleaseResponse,
  type HostLeaseRequest,
  type HostLeaseResponse,
  type TransferView,
  type WaitingCloudComputer,
} from "@opensteer/control-plane-protocol/main-computer";
import type { DeploymentId } from "@opensteer/core";
import { sql, type Kysely, type Transaction } from "kysely";
import { hashCredential } from "../auth/credentials.js";
import type { ControlPlaneDatabaseSchema } from "../database/schema.js";
import { ControlPlaneError } from "../server/errors.js";

type Executor = Kysely<ControlPlaneDatabaseSchema> | Transaction<ControlPlaneDatabaseSchema>;

/** How long the Account holds a granted lease: its lifetime plus the clock margin. */
export const hostLeaseAccountMilliseconds =
  hostLeaseLifetimeMilliseconds + hostLeaseClockMarginMilliseconds;
export const hostLeaseSeconds = hostLeaseLifetimeMilliseconds / 1_000;

/**
 * The one answer to "may this Deployment be taken over without its current main computer?":
 * only once the lease the Account recorded for it is over. `leaseEndsAt` is that moment.
 */
export async function deploymentTakeover(
  database: Executor,
  deploymentId: DeploymentId,
  now: Date,
): Promise<{ readonly allowed: boolean; readonly leaseEndsAt: Date } | undefined> {
  const row = await database
    .selectFrom("deployments")
    .select("leaseExpiresAt")
    .where("id", "=", deploymentId)
    .executeTakeFirst();
  return row && { allowed: leaseRunOut(row.leaseExpiresAt, now), leaseEndsAt: row.leaseExpiresAt };
}

/**
 * Whether this Deployment keeps a lease with the Account at all, by the kind of main computer
 * recorded for it: a Cloud Computer's from its claim or a move onto it, a Mac's from its Host's
 * first lease renewal. A Home on the owner's own server never records one, so the Account never
 * restores, abandons or moves it as a lost main computer.
 */
export function keepsLease(deployment: {
  readonly mainComputerKind: "mac" | "cloud-computer" | null;
}): boolean {
  return deployment.mainComputerKind !== null;
}

export function leaseRunOut(leaseExpiresAt: Date, now: Date): boolean {
  return leaseExpiresAt.getTime() <= now.getTime();
}

/** The hash of a presented Host credential, or a refusal for anything that is not one. */
export function presentedHostCredentialHash(authorization: string | undefined): string {
  if (!authorization?.startsWith("Bearer osc_"))
    throw new ControlPlaneError("unauthorized", "A Host credential is required");
  const raw = authorization.slice("Bearer ".length);
  if (!/^osc_[A-Za-z0-9_-]{43}$/u.test(raw))
    throw new ControlPlaneError("unauthorized", "Host credential is invalid");
  return hashCredential(raw);
}

/** What the lease tells the current main computer about a transfer from its epoch. */
export type LeaseTransferLookup = (
  transaction: Transaction<ControlPlaneDatabaseSchema>,
  deploymentId: DeploymentId,
  epoch: number,
) => Promise<{ readonly view: TransferView | null; readonly restoreOpen: boolean }>;

export class MainComputerLeaseStore {
  readonly #database: Kysely<ControlPlaneDatabaseSchema>;
  readonly #now: () => Date;
  readonly #openTransfer: LeaseTransferLookup;

  constructor(
    database: Kysely<ControlPlaneDatabaseSchema>,
    options: {
      readonly now?: () => Date;
      readonly openTransfer?: LeaseTransferLookup;
    } = {},
  ) {
    this.#database = database;
    this.#now = options.now ?? (() => new Date());
    this.#openTransfer = options.openTransfer ?? (async () => ({ view: null, restoreOpen: false }));
  }

  /**
   * Renews the lease of the current instance at the current epoch; this is the only way any Host,
   * a newly adopted one included, comes to hold a lease. A Host instance this Deployment moved
   * away from is answered `superseded`, by the credential it held then; that is the only thing its
   * old credential still does. Anything else is refused, and a refused Host waits and asks again.
   */
  async renew(
    authorization: string | undefined,
    requestInput: HostLeaseRequest,
  ): Promise<HostLeaseResponse> {
    const credentialHash = presentedHostCredentialHash(authorization);
    const request = HostLeaseRequestSchema.parse(requestInput);
    return this.#database.transaction().execute(async (transaction) => {
      const current = await transaction
        .selectFrom("deploymentCredentials")
        .innerJoin("deployments", "deployments.id", "deploymentCredentials.deploymentId")
        .select("deployments.id as id")
        .where("deploymentCredentials.tokenHash", "=", credentialHash)
        .executeTakeFirst();
      if (!current) return this.#superseded(transaction, credentialHash, request);
      const deployment = await transaction
        .selectFrom("deployments")
        .select([
          "id",
          "ownerAccountId",
          "activeHostInstanceId",
          "epoch",
          "lifecycle",
          "mainComputerSignedOutAt",
          "mainComputerLeaseGeneration",
        ])
        .where("id", "=", current.id)
        .forNoKeyUpdate()
        .executeTakeFirst();
      // Read the credential after locking `deployments` so a racing flip is visible in this
      // statement's snapshot rather than masked by an unlocked join.
      const credential = deployment
        ? await transaction
            .selectFrom("deploymentCredentials")
            .select("tokenHash")
            .where("deploymentId", "=", deployment.id)
            .executeTakeFirst()
        : undefined;
      if (!deployment || !credential || credential.tokenHash !== credentialHash)
        return this.#superseded(transaction, credentialHash, request);
      if (
        deployment.lifecycle !== "active" ||
        deployment.id !== request.deploymentId ||
        deployment.activeHostInstanceId !== request.hostInstanceId
      )
        throw new ControlPlaneError("forbidden", "Host authority fence is stale");
      if (deployment.epoch !== request.epoch)
        throw new ControlPlaneError("conflict", "This Opensteer is at another epoch", {
          reason: "main-computer-epoch-moved",
        });
      // Released at Sign out: only a Host started since (a newer generation) takes a lease again,
      // so a renewal sent before the release, even one still in flight, cannot undo it.
      const generation = request.leaseGeneration ?? 0;
      if (
        deployment.mainComputerSignedOutAt !== null &&
        generation <= (deployment.mainComputerLeaseGeneration ?? -1)
      )
        throw new ControlPlaneError("conflict", "This main computer signed out", {
          reason: "main-computer-signed-out",
        });
      const transfer = await this.#openTransfer(transaction, deployment.id, deployment.epoch);
      // An open restore means the lease already ran out and another computer may adopt now.
      if (transfer.restoreOpen)
        throw new ControlPlaneError("conflict", "A restore of this Opensteer is open", {
          reason: "main-computer-restore-open",
        });
      const now = this.#now();
      await transaction
        .updateTable("deployments")
        .set({
          leaseExpiresAt: new Date(now.getTime() + hostLeaseAccountMilliseconds),
          mainComputerKind: request.mainComputer.kind,
          mainComputerName: request.mainComputer.name,
          mainComputerSeenAt: now,
          mainComputerSignedOutAt: null,
          mainComputerLeaseGeneration: sql<number>`greatest(main_computer_lease_generation, ${generation})`,
        })
        .where("id", "=", deployment.id)
        .executeTakeFirstOrThrow();
      // Renewing with the credential a completed move handed over shows it is installed: no move
      // need answer it again.
      const answered = await transaction
        .selectFrom("deploymentTransfers")
        .select("id")
        .where("deploymentId", "=", deployment.id)
        .where("state", "=", "completed")
        .where("sealedResult", "is not", null)
        .orderBy("id")
        .forNoKeyUpdate()
        .execute();
      if (answered.length > 0)
        await transaction
          .updateTable("deploymentTransfers")
          .set({ sealedResult: null })
          .where(
            "id",
            "in",
            answered.map((row) => row.id),
          )
          .execute();
      const transferOpen =
        transfer.view !== null &&
        (transfer.view.state === "preparing" || transfer.view.state === "ready");
      const waitingCloudComputer = !transferOpen
        ? await waitingCloudComputerFor(transaction, deployment.ownerAccountId, deployment.id)
        : undefined;
      return HostLeaseResponseSchema.parse({
        status: "current",
        epoch: deployment.epoch,
        leaseSeconds: hostLeaseSeconds,
        transfer: transfer.view,
        ...(waitingCloudComputer ? { waitingCloudComputer } : {}),
      });
    });
  }

  /**
   * Ends the current main computer's lease immediately when the person signs out there, and
   * records that it signed out so other devices say so and Restore opens at once. It records the
   * Host's generation too: from now on only a Host started since (a newer generation) renews.
   */
  async release(
    authorization: string | undefined,
    requestInput: HostLeaseReleaseRequest,
  ): Promise<HostLeaseReleaseResponse> {
    const credentialHash = presentedHostCredentialHash(authorization);
    const request = HostLeaseReleaseRequestSchema.parse(requestInput);
    return this.#database.transaction().execute(async (transaction) => {
      const current = await transaction
        .selectFrom("deploymentCredentials")
        .innerJoin("deployments", "deployments.id", "deploymentCredentials.deploymentId")
        .select("deployments.id as id")
        .where("deploymentCredentials.tokenHash", "=", credentialHash)
        .executeTakeFirst();
      if (!current) throw new ControlPlaneError("unauthorized", "Host credential is invalid");
      const deployment = await transaction
        .selectFrom("deployments")
        .select(["id", "activeHostInstanceId", "epoch", "lifecycle", "mainComputerLeaseGeneration"])
        .where("id", "=", current.id)
        .forNoKeyUpdate()
        .executeTakeFirst();
      const credential = deployment
        ? await transaction
            .selectFrom("deploymentCredentials")
            .select("tokenHash")
            .where("deploymentId", "=", deployment.id)
            .executeTakeFirst()
        : undefined;
      if (!deployment || !credential || credential.tokenHash !== credentialHash)
        throw new ControlPlaneError("unauthorized", "Host credential is invalid");
      if (
        deployment.lifecycle !== "active" ||
        deployment.id !== request.deploymentId ||
        deployment.activeHostInstanceId !== request.hostInstanceId
      )
        throw new ControlPlaneError("forbidden", "Host authority fence is stale");
      if (deployment.epoch !== request.epoch)
        throw new ControlPlaneError("conflict", "This Opensteer is at another epoch", {
          reason: "main-computer-epoch-moved",
        });
      // A release from a generation older than one that renewed since (a Host started again after
      // it, then the release arrived late) is stale: that newer Host's lease stands.
      const generation = request.leaseGeneration ?? 0;
      if (generation < (deployment.mainComputerLeaseGeneration ?? 0))
        return HostLeaseReleaseResponseSchema.parse({ released: true });
      const now = this.#now();
      await transaction
        .updateTable("deployments")
        .set({
          leaseExpiresAt: sql<Date>`least(lease_expires_at, ${now})`,
          mainComputerSignedOutAt: now,
          mainComputerLeaseGeneration: generation,
        })
        .where("id", "=", deployment.id)
        .executeTakeFirstOrThrow();
      return HostLeaseReleaseResponseSchema.parse({ released: true });
    });
  }

  async #superseded(
    transaction: Transaction<ControlPlaneDatabaseSchema>,
    credentialHash: string,
    request: HostLeaseRequest,
  ): Promise<HostLeaseResponse> {
    const former = await transaction
      .selectFrom("deploymentFormerInstances")
      .innerJoin("deployments", "deployments.id", "deploymentFormerInstances.deploymentId")
      .select([
        "deploymentFormerInstances.deploymentId as deploymentId",
        "deploymentFormerInstances.hostInstanceId as hostInstanceId",
        "deploymentFormerInstances.epoch as formerEpoch",
        "deployments.epoch as epoch",
      ])
      .where("deploymentFormerInstances.credentialHash", "=", credentialHash)
      .executeTakeFirst();
    if (
      !former ||
      former.deploymentId !== request.deploymentId ||
      former.hostInstanceId !== request.hostInstanceId ||
      former.formerEpoch !== request.epoch ||
      former.epoch <= former.formerEpoch
    )
      throw new ControlPlaneError("unauthorized", "Host credential is invalid");
    return HostLeaseResponseSchema.parse({ status: "superseded", epoch: former.epoch });
  }
}

/** The lease a flip hands the new main computer, from the moment the Account flipped. */
export function freshLease(now: Date) {
  return {
    leaseExpiresAt: new Date(now.getTime() + hostLeaseAccountMilliseconds),
    mainComputerSeenAt: now,
    mainComputerSignedOutAt: null,
    mainComputerLeaseGeneration: null,
  };
}

/**
 * A paid, booted Cloud Computer of this account waiting to adopt this Deployment, if any.
 * `oidcClientId` is set once the VM finishes its boot registration and can poll `transfer/claim`.
 */
async function waitingCloudComputerFor(
  transaction: Transaction<ControlPlaneDatabaseSchema>,
  accountId: ControlPlaneDatabaseSchema["deployments"]["ownerAccountId"],
  deploymentId: DeploymentId,
): Promise<WaitingCloudComputer | undefined> {
  const row = await transaction
    .selectFrom("cloudComputers")
    .select("id")
    .where("accountId", "=", accountId)
    .where("adoptDeploymentId", "=", deploymentId)
    .where("state", "=", "active")
    .where("billingStatus", "=", "active")
    .where("phase", "!=", "failed")
    .where("oidcClientId", "is not", null)
    .where("deletionRequestedAt", "is", null)
    .where("tombstonedAt", "is", null)
    .orderBy("createdAt", "desc")
    .limit(1)
    .executeTakeFirst();
  return row ? { computerId: row.id, name: "Cloud Computer" } : undefined;
}
