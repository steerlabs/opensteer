import type {
  CloudComputerId,
  ConnectState,
  ControlPlaneAccountId,
} from "@opensteer/control-plane-protocol";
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
import { includedFor, type IncludedSettings } from "../cloud-computers/included-ai.js";
import { cloudArrivalRefusal } from "../cloud-computers/arrivals.js";
import { hashCredential } from "../auth/credentials.js";
import type { ControlPlaneDatabaseSchema } from "../database/schema.js";
import { ControlPlaneError } from "../server/errors.js";
import { lockCurrentMainComputer, lockMainComputerByCredential } from "./authority.js";

type Executor = Kysely<ControlPlaneDatabaseSchema> | Transaction<ControlPlaneDatabaseSchema>;

/** How long the Account holds a granted lease: its lifetime plus the clock margin. */
export const hostLeaseAccountMilliseconds =
  hostLeaseLifetimeMilliseconds + hostLeaseClockMarginMilliseconds;
export const hostLeaseSeconds = hostLeaseLifetimeMilliseconds / 1_000;
/** How many replaced starts of a main computer's Host the Account remembers as ended. */
const endedLeaseStartsKept = 16;

/**
 * Whether this Deployment keeps a lease with the Account at all, by the kind of main computer
 * recorded for it: a Cloud Computer's from its claim or a move onto it, a Mac's from its Host's
 * first lease renewal. A Home on the owner's own server never records one, and neither did a Mac
 * from before leases; `mainComputerHoldsUntil` tells the two apart.
 */
export function keepsLease(deployment: {
  readonly mainComputerKind: "mac" | "cloud-computer" | null;
}): boolean {
  return deployment.mainComputerKind !== null;
}

/**
 * Whether this Account has moved to the one-Opensteer model: at least one of its Deployments keeps
 * a lease (`keepsLease`, `mainComputerKind !== null`). An account that has not moved is a Stable
 * 0.1.808 account and keeps the 0.1.808 rules.
 */
export async function accountMovedToOneOpensteer(
  database: Executor,
  accountId: ControlPlaneAccountId,
  options: { readonly excludingDeploymentId?: DeploymentId | string } = {},
): Promise<boolean> {
  let query = database
    .selectFrom("deployments")
    .select("id")
    .where("ownerAccountId", "=", accountId)
    .where("mainComputerKind", "is not", null);
  if (options.excludingDeploymentId) {
    query = query.where("id", "!=", options.excludingDeploymentId as DeploymentId);
  }
  return (await query.executeTakeFirst()) !== undefined;
}

export function leaseRunOut(leaseExpiresAt: Date, now: Date): boolean {
  return leaseExpiresAt.getTime() <= now.getTime();
}

/**
 * Until when this Opensteer is its main computer's alone: the end of its lease. A Mac from before
 * leases has none, but while its Connect is on it says every minute that it is there, so it counts as
 * holding one from when it was last heard. Null where silence says nothing, so it is never reckoned
 * as lost: such a Mac with Connect off, and a Home on the owner's own server.
 */
export function mainComputerHoldsUntil(deployment: {
  readonly mainComputerKind: "mac" | "cloud-computer" | null;
  readonly leaseExpiresAt: Date;
  readonly reachability: "canonical" | "routed";
  readonly connectState: ConnectState;
  /** When its computer last said anything of its Connect route. */
  readonly connectHeardAt: Date;
}): Date | null {
  if (keepsLease(deployment)) return deployment.leaseExpiresAt;
  const reports = deployment.connectState === "ready" || deployment.connectState === "offline";
  if (deployment.reachability !== "routed" || !reports) return null;
  return new Date(deployment.connectHeardAt.getTime() + hostLeaseAccountMilliseconds);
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

/**
 * Whether the Home of this Cloud Computer may start work now, and no other copy of it: at its
 * present epoch it said that nothing holds its work, with the lease it still has. False after a
 * fence (`fenceRestoredHome`) until the owner has resumed work on the restored machine. A read
 * without a lock, for whoever lets in or wakes the owner's separate Linux computer.
 */
export async function homeMayStartWork(
  db: Kysely<ControlPlaneDatabaseSchema> | Transaction<ControlPlaneDatabaseSchema>,
  input: { readonly computerId: CloudComputerId; readonly now: Date },
): Promise<boolean> {
  const ready = await db
    .selectFrom("cloudComputers")
    .innerJoin("deployments", "deployments.id", "cloudComputers.deploymentId")
    .select("deployments.id")
    .where("cloudComputers.id", "=", input.computerId)
    .where("cloudComputers.state", "=", "active")
    .where("cloudComputers.bootstrapReceiptAt", "is not", null)
    .where("deployments.lifecycle", "=", "active")
    .where("deployments.leaseExpiresAt", ">", input.now)
    .where("deployments.mainComputerSignedOutAt", "is", null)
    .whereRef("deployments.mainComputerWorkReadyEpoch", "=", "deployments.epoch")
    .executeTakeFirst();
  return ready !== undefined;
}

/** What the lease tells the current main computer about a transfer from its epoch. */
export type LeaseTransferLookup = (
  transaction: Transaction<ControlPlaneDatabaseSchema>,
  deploymentId: DeploymentId,
  epoch: number,
) => Promise<TransferView | null>;

/** Makers whose plan can't be signed in to on Cloud Computers made since `from`. */
interface AiPlansOff {
  readonly makers: readonly string[];
  readonly from: Date;
}

export class MainComputerLeaseStore {
  readonly #database: Kysely<ControlPlaneDatabaseSchema>;
  readonly #now: () => Date;
  readonly #arrivalsFrom: Date | undefined;
  readonly #openTransfer: LeaseTransferLookup;
  readonly #previewFrom: Date | undefined;
  readonly #includedAi: IncludedSettings | undefined;
  readonly #aiPlansOff: AiPlansOff | undefined;

  constructor(
    database: Kysely<ControlPlaneDatabaseSchema>,
    options: {
      readonly now?: () => Date;
      readonly arrivalsFrom?: Date | undefined;
      readonly openTransfer?: LeaseTransferLookup;
      readonly previewFrom?: Date | undefined;
      readonly includedAi?: IncludedSettings | undefined;
      readonly aiPlansOff?: AiPlansOff | undefined;
    } = {},
  ) {
    this.#database = database;
    this.#now = options.now ?? (() => new Date());
    this.#arrivalsFrom = options.arrivalsFrom;
    this.#openTransfer = options.openTransfer ?? (async () => null);
    this.#previewFrom =
      options.previewFrom ??
      (options.includedAi && new Date(options.includedAi.from.toISOString().slice(0, 10)));
    this.#includedAi = options.includedAi;
    this.#aiPlansOff = options.aiPlansOff;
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
    /** What the Home said beside its request (`hostOffersCloudComputerHeader`). */
    said: {
      readonly offersCloudComputer: boolean;
      readonly copiesAhead?: boolean;
      readonly readsAiPlans?: boolean;
      readonly readsIncludedAi?: boolean;
    } = { offersCloudComputer: false },
  ): Promise<HostLeaseResponse> {
    const credentialHash = presentedHostCredentialHash(authorization);
    const request = HostLeaseRequestSchema.parse(requestInput);
    return this.#database.transaction().execute(async (transaction) => {
      const deployment = await lockMainComputerByCredential(transaction, credentialHash, request);
      if (!deployment) return this.#superseded(transaction, credentialHash, request);
      // The generation is the Account's: a Host's first renewal after it starts asks for a new
      // one, and only the current one renews. A released one never renews again, so a renewal
      // sent before Sign out, even one still in flight, cannot undo the release.
      if (request.leaseGeneration !== undefined) {
        if (request.leaseGeneration !== deployment.mainComputerLeaseGeneration)
          throw new ControlPlaneError("conflict", "This lease is no longer current", {
            reason: "main-computer-lease-ended",
          });
        if (deployment.mainComputerSignedOutAt !== null)
          throw new ControlPlaneError("conflict", "This main computer signed out", {
            reason: "main-computer-signed-out",
          });
      }
      // A start the Account already answered and another start has replaced since, asking again
      // without a generation (its answer was lost): it is the older start, so its lease ended. It
      // never takes the lease back from the start that replaced it, nor undoes that one's Sign out.
      if (
        request.leaseGeneration === undefined &&
        request.leaseStart !== undefined &&
        deployment.mainComputerLeaseStartsEnded.includes(request.leaseStart)
      )
        throw new ControlPlaneError("conflict", "This lease is no longer current", {
          reason: "main-computer-lease-ended",
        });
      // The start that already holds the current generation, asking again without one: its first
      // answer was lost, or its first request arrived after its own retry. It is given that same
      // generation, so a Host never loses its lease to its own late request; and one released by
      // Sign out stays released, as a renewal of it does.
      const sameStart =
        request.leaseGeneration === undefined &&
        request.leaseStart !== undefined &&
        deployment.mainComputerLeaseGeneration !== null &&
        request.leaseStart === deployment.mainComputerLeaseStart;
      if (sameStart && deployment.mainComputerSignedOutAt !== null)
        throw new ControlPlaneError("conflict", "This main computer signed out", {
          reason: "main-computer-signed-out",
        });
      const transfer = await this.#openTransfer(transaction, deployment.id, deployment.epoch);
      const now = this.#now();
      // The main computer answers again, so no Mac takes it back from an older copy.
      await transaction
        .updateTable("deploymentTransfers")
        .set({ state: "cancelled", cancelledAt: now })
        .where("deploymentId", "=", deployment.id)
        .where("kind", "=", "restore")
        .where("state", "in", ["preparing", "ready"])
        .execute();
      const granted = await transaction
        .updateTable("deployments")
        .set({
          leaseExpiresAt: new Date(now.getTime() + hostLeaseAccountMilliseconds),
          mainComputerKind: request.mainComputer.kind,
          mainComputerName: request.mainComputer.name,
          mainComputerSeenAt: now,
          mainComputerSignedOutAt: null,
          mainComputerWorkReadyEpoch: request.workReady ? deployment.epoch : null,
          ...(request.leaseGeneration === undefined && !sameStart
            ? {
                mainComputerLeaseGeneration: sql<number>`coalesce(main_computer_lease_generation, 0) + 1`,
                mainComputerLeaseStart: request.leaseStart ?? null,
                mainComputerLeaseStartsEnded:
                  deployment.mainComputerLeaseStart === null
                    ? deployment.mainComputerLeaseStartsEnded
                    : [
                        ...deployment.mainComputerLeaseStartsEnded,
                        deployment.mainComputerLeaseStart,
                      ].slice(-endedLeaseStartsKept),
              }
            : {}),
        })
        .where("id", "=", deployment.id)
        .returning("mainComputerLeaseGeneration")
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
        transfer !== null && (transfer.state === "preparing" || transfer.state === "ready");
      const waitingCloudComputer =
        said.offersCloudComputer && !transferOpen
          ? await waitingCloudComputerFor(
              transaction,
              deployment.ownerAccountId,
              deployment.id,
              said.copiesAhead,
              this.#arrivalsFrom,
            )
          : undefined;
      const includedAi =
        said.readsIncludedAi && request.mainComputer.kind === "cloud-computer" && this.#previewFrom
          ? await includedFor(
              transaction,
              deployment.id,
              deployment.ownerAccountId,
              this.#previewFrom,
              this.#includedAi,
              now,
              request.workReady === true,
            )
          : undefined;
      const off = said.readsAiPlans ? this.#aiPlansOff : undefined;
      const aiPlansOff =
        off && (await onCloudComputerSince(transaction, deployment.id, off.from))
          ? off.makers
          : undefined;
      return HostLeaseResponseSchema.parse({
        status: "current",
        epoch: deployment.epoch,
        leaseSeconds: hostLeaseSeconds,
        leaseGeneration: granted.mainComputerLeaseGeneration,
        transfer,
        ...(waitingCloudComputer ? { waitingCloudComputer } : {}),
        ...(aiPlansOff ? { aiPlansOff } : {}),
        ...(includedAi ? { includedAi } : {}),
      });
    });
  }

  /**
   * Ends the current main computer's lease immediately when the person signs out there, and
   * records that it signed out so other devices say so and "Start new" is offered at once. Only
   * the current generation is released, and it never renews again: only a Host started since,
   * asking for a new generation, takes a lease.
   */
  async release(
    authorization: string | undefined,
    requestInput: HostLeaseReleaseRequest,
  ): Promise<HostLeaseReleaseResponse> {
    const credentialHash = presentedHostCredentialHash(authorization);
    const request = HostLeaseReleaseRequestSchema.parse(requestInput);
    return this.#database.transaction().execute(async (transaction) => {
      const deployment = await lockCurrentMainComputer(transaction, credentialHash, request);
      // Only the current generation is released; any other was ended already (a later start of
      // this Host took a newer one, or it was released before) and is answered so.
      if (
        request.leaseGeneration !== deployment.mainComputerLeaseGeneration ||
        deployment.mainComputerSignedOutAt !== null
      )
        return HostLeaseReleaseResponseSchema.parse({ released: false });
      const now = this.#now();
      await transaction
        .updateTable("deployments")
        .set({
          leaseExpiresAt: sql<Date>`least(lease_expires_at, ${now})`,
          mainComputerSignedOutAt: now,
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

/**
 * How long after a flip the Account still counts the new main computer as running before its first
 * renewal: the adopted Host renews right after it completes, so this only covers a few failed
 * tries. Nobody holds a lease meanwhile (the completion hands over a credential, never a lease);
 * it only keeps "Start new" from being offered over a healthy computer that has not renewed yet.
 */
export const flipSettleMilliseconds = 10 * 60 * 1_000;

/**
 * The record a flip leaves: no Host holds a lease at the new epoch until its first renewal, and
 * "Start new" waits only `flipSettleMilliseconds` for that renewal, never a full lease.
 */
export function flippedLease(now: Date) {
  return {
    leaseExpiresAt: new Date(now.getTime() + flipSettleMilliseconds),
    mainComputerSeenAt: now,
    mainComputerSignedOutAt: null,
  };
}

/**
 * A paid, booted Cloud Computer of this account waiting to adopt this Deployment, if any. For a
 * Home that offers it to the person; only they start a move.
 * `oidcClientId` is set once the VM finishes its boot registration and can poll `transfer/claim`.
 */
/** Whether this Opensteer runs on a Cloud Computer that was made since that day. */
async function onCloudComputerSince(
  transaction: Transaction<ControlPlaneDatabaseSchema>,
  deploymentId: DeploymentId,
  from: Date,
): Promise<boolean> {
  const row = await transaction
    .selectFrom("cloudComputers")
    .select("id")
    .where("deploymentId", "=", deploymentId)
    .where("leftAt", "is", null)
    .where("createdAt", ">=", from)
    .limit(1)
    .executeTakeFirst();
  return row !== undefined;
}

async function waitingCloudComputerFor(
  transaction: Transaction<ControlPlaneDatabaseSchema>,
  accountId: ControlPlaneDatabaseSchema["deployments"]["ownerAccountId"],
  deploymentId: DeploymentId,
  copiesAhead = false,
  arrivalsFrom?: Date,
): Promise<WaitingCloudComputer | undefined> {
  const row = await transaction
    .selectFrom("cloudComputers")
    .select(["id", "stripeCheckoutId", "createdAt", "accountId"])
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
  if (!row || (await cloudArrivalRefusal(transaction, arrivalsFrom, row))) return undefined;
  const waiting = { computerId: row.id, name: "Cloud Computer" };
  if (!copiesAhead) return waiting;

  // A lease can be lost. The first transfer to this computer, even if later stopped or
  // expired, is what spends the purchase. A restored Home also sees that decision.
  const purchase = await transaction
    .selectFrom("cloudComputerCheckouts")
    .select("requestId")
    .where("accountId", "=", accountId)
    .where("stripeSessionId", "=", row.stripeCheckoutId)
    .where("adoptDeploymentId", "=", deploymentId)
    .where("status", "=", "completed")
    .where("copyAhead", "=", true)
    .where(({ not, exists, selectFrom }) =>
      not(
        exists(
          selectFrom("deploymentTransfers")
            .select("id")
            .where("deploymentId", "=", deploymentId)
            .where(sql<string>`target ->> 'computerId'`, "=", row.id),
        ),
      ),
    )
    .executeTakeFirst();
  return purchase ? { ...waiting, copyAhead: true } : waiting;
}
