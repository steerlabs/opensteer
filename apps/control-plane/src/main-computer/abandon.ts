import { randomUUID } from "node:crypto";
import {
  ConnectOperationIdSchema,
  type ControlPlaneAccountId,
} from "@opensteer/control-plane-protocol";
import {
  AccountDeploymentAbandonResponseSchema,
  type AccountDeploymentAbandonResponse,
} from "@opensteer/control-plane-protocol/main-computer-completion";
import type { DeploymentId } from "@opensteer/core";
import { sql, type Kysely, type Transaction } from "kysely";
import { lockAccountDeploymentCapacity } from "../account/account-deployment-capacity.js";
import type { ConnectLifecycleService } from "../account/connect-lifecycle.js";
import { provenToRun } from "../cloud-computers/proven-opensteer.js";
import { lockConnectSession } from "../database/advisory-locks.js";
import type { ControlPlaneDatabaseSchema } from "../database/schema.js";
import { ControlPlaneError } from "../server/errors.js";
import { keepsLease, leaseRunOut, mainComputerHoldsUntil } from "./lease.js";

export interface AbandonDeploymentOptions {
  readonly connectLifecycle?: Pick<ConnectLifecycleService, "settleHandoff">;
  /**
   * Rebuilds a paid Cloud Computer that was waiting to adopt the abandoned Opensteer as a fresh
   * boot generation, so it installs a new Opensteer instead of waiting forever. Failures are its
   * own to report; the Opensteer is already gone.
   */
  readonly freshBoot?: (computerId: string) => Promise<void>;
  /** Whether this Opensteer has to stay on its Cloud Computer (`cloudDepartureClosed`). */
  readonly departureClosed?: (
    tx: Transaction<ControlPlaneDatabaseSchema>,
    deploymentId: DeploymentId,
  ) => Promise<boolean>;
  readonly now?: () => Date;
}

type Decision =
  | { readonly step: "answered"; readonly answer: AccountDeploymentAbandonResponse }
  | { readonly step: "revoke-connect" }
  | { readonly step: "deleted"; readonly waitingComputers: readonly string[] };

/**
 * Removes an Opensteer whose main computer is gone for good ("Start new"), so the account is not
 * stranded by one-Opensteer-per-account.
 *
 * Refuses where the Account cannot tell, where `departureClosed`, or while a transfer is open; answers `lease-active`
 * while the old main computer still holds it (`mainComputerHoldsUntil`), so a computer that is
 * merely in use is never left behind. All of that is decided in one locked transaction, which
 * also takes the Host's credential away so it can never renew, and records the Connect revoke it
 * owes; only then does the provider cleanup run, and the Deployment row goes once nothing is owed.
 */
export async function abandonDeployment(
  database: Kysely<ControlPlaneDatabaseSchema>,
  accountId: ControlPlaneAccountId,
  deploymentId: DeploymentId,
  options: AbandonDeploymentOptions = {},
): Promise<AccountDeploymentAbandonResponse> {
  const now = options.now ?? (() => new Date());
  const decide = () =>
    database
      .transaction()
      .execute((tx) => decideAbandon(tx, accountId, deploymentId, now(), options.departureClosed));
  let decision = await decide();
  if (decision.step === "revoke-connect") {
    if (!options.connectLifecycle) throw connectActiveRefusal();
    // Owed since the decision committed; the handoff sweep retries it if this fails.
    await options.connectLifecycle.settleHandoff(deploymentId);
    decision = await decide();
    if (decision.step === "revoke-connect") throw connectActiveRefusal();
  }
  if (decision.step === "answered") return decision.answer;
  for (const computerId of decision.waitingComputers)
    await options.freshBoot?.(computerId).catch(() => undefined);
  return AccountDeploymentAbandonResponseSchema.parse({ status: "abandoned" });
}

async function decideAbandon(
  tx: Transaction<ControlPlaneDatabaseSchema>,
  accountId: ControlPlaneAccountId,
  deploymentId: DeploymentId,
  now: Date,
  departureClosed: AbandonDeploymentOptions["departureClosed"],
): Promise<Decision> {
  await lockConnectSession(tx, deploymentId);
  await lockAccountDeploymentCapacity(tx, accountId);
  await tx
    .selectFrom("personalHostAccountLinkChallenges")
    .select("challengeId")
    .where("reservedDeploymentId", "=", deploymentId)
    .orderBy("challengeId", "asc")
    .forNoKeyUpdate()
    .execute();
  const deployment = await tx
    .selectFrom("deployments")
    .select(["id", "leaseExpiresAt", "oidcClientId", "mainComputerKind", "reachability"])
    .where("id", "=", deploymentId)
    .where("ownerAccountId", "=", accountId)
    .where("lifecycle", "=", "active")
    // FOR UPDATE: Abandoning deletes this Deployment and cascades to its child rows.
    .forUpdate()
    .executeTakeFirst();
  if (!deployment) throw new ControlPlaneError("not_found", "Deployment was not found");
  const resource = await tx
    .selectFrom("deploymentConnectResources")
    .select(["state", "handoffOperationId", "operationKind"])
    .where("deploymentId", "=", deploymentId)
    // FOR UPDATE: Deleting the Deployment cascades to this Connect resource.
    .forUpdate()
    .executeTakeFirst();

  // One decided before the setting came on has lost its credential for good: it finishes, or its
  // owner would be left with neither Opensteer.
  const credential = await tx
    .selectFrom("deploymentCredentials")
    .select(["tokenHash", "rotatedAt"])
    .where("deploymentId", "=", deploymentId)
    .executeTakeFirst();
  // An earlier Account left a random hash instead of the mark. It replaced the credential after the
  // lease had run out and owed the revoke of Connect. Every other new credential comes with a lease
  // that ends later, except where a lapsed Cloud Computer is deleted: that asks for its deletion
  // and lets go of its Opensteer, so the setting no longer covers it.
  const decidedEarlier =
    credential !== undefined &&
    resource !== undefined &&
    (resource.state === "revoked" || resource.operationKind === "revoke") &&
    keepsLease(deployment) &&
    leaseRunOut(deployment.leaseExpiresAt, credential.rotatedAt);
  const decided = credential?.tokenHash === abandonedCredential(deploymentId) || decidedEarlier;
  if (!decided && (await departureClosed?.(tx, deploymentId)))
    throw new ControlPlaneError(
      "conflict",
      "Starting a new Opensteer isn't available while yours is on this Cloud Computer.",
      { reason: "main-computer-target-unavailable" },
    );

  const connect = await tx
    .selectFrom("deploymentConnect")
    .select(["state as connectState", "updatedAt as connectHeardAt"])
    .where("deploymentId", "=", deploymentId)
    .executeTakeFirstOrThrow();
  const holdsUntil = mainComputerHoldsUntil({ ...deployment, ...connect });
  if (!holdsUntil) throw ownServerRefusal();

  const open = await tx
    .selectFrom("deploymentTransfers")
    .select("id")
    .where("deploymentId", "=", deploymentId)
    .where("state", "in", ["preparing", "ready"])
    .executeTakeFirst();
  if (open)
    throw new ControlPlaneError("conflict", "A move of this Opensteer is open", {
      reason: "main-computer-transfer-open",
    });

  if (!leaseRunOut(holdsUntil, now))
    return {
      step: "answered",
      answer: AccountDeploymentAbandonResponseSchema.parse({
        status: "lease-active",
        leaseEndsAt: holdsUntil.toISOString(),
      }),
    };

  // Decided. The old Host's credential stops here, so it can never renew or start a move again;
  // asking, it is refused and waits.
  await tx
    .updateTable("deploymentCredentials")
    .set({ tokenHash: abandonedCredential(deploymentId), rotatedAt: now })
    .where("deploymentId", "=", deploymentId)
    .execute();
  if (resource && resource.state !== "revoked") {
    // Owed as a revoke, whoever settles it: nobody goes on with this tunnel and its address.
    if (!resource.handoffOperationId || resource.operationKind !== "revoke") {
      const operationId = ConnectOperationIdSchema.parse(`cop_${randomUUID()}`);
      await tx
        .updateTable("deploymentConnectResources")
        .set({
          handoffOperationId: operationId,
          operationExpiresAt: now,
          operationId,
          operationKind: "revoke",
          state: "deleting",
        })
        .where("deploymentId", "=", deploymentId)
        .execute();
    }
    return { step: "revoke-connect" };
  }

  await tx
    .updateTable("personalHostAccountLinkChallenges")
    .set({
      sealedIssue: null,
      sealedResult: null,
      state: sql<
        "pending" | "reserved" | "activated" | "cancelled" | "unlinked"
      >`case when state = 'activated' then 'unlinked' else 'cancelled' end`,
      updatedAt: now,
    })
    .where("reservedDeploymentId", "=", deploymentId)
    .where("state", "in", ["pending", "reserved", "activated"])
    .execute();

  // A paid Cloud Computer still waiting to adopt this Opensteer is rebuilt fresh once this commits.
  const waitingComputers = await tx
    .selectFrom("cloudComputers")
    .select("id")
    .where("adoptDeploymentId", "=", deploymentId)
    .where("state", "=", "active")
    .where("deletionRequestedAt", "is", null)
    .where("tombstonedAt", "is", null)
    .orderBy("id", "asc")
    .forNoKeyUpdate()
    .execute();

  // Deleting the Deployment cascades to its credentials, Connect state/resources, transfers,
  // former instances, and sets
  // `adopt_deployment_id = null` on any Cloud Computer or checkout waiting to adopt it.
  await tx.deleteFrom("deployments").where("id", "=", deploymentId).executeTakeFirstOrThrow();

  if (deployment.oidcClientId) {
    const usedByCloudComputer = await tx
      .selectFrom("cloudComputers")
      .select("id")
      .where("oidcClientId", "=", deployment.oidcClientId)
      .executeTakeFirst();
    if (!usedByCloudComputer) {
      await tx.deleteFrom("oauthClients").where("clientId", "=", deployment.oidcClientId).execute();
    }
  }

  const pointingComputers = await tx
    .selectFrom("cloudComputers")
    .select("id")
    .where(provenToRun(deploymentId))
    .orderBy("id", "asc")
    .forNoKeyUpdate()
    .execute();
  if (pointingComputers.length > 0) {
    await tx
      .updateTable("cloudComputers")
      .set({ deploymentId: null, hostKeyFingerprint: null, updatedAt: now })
      .where(
        "id",
        "in",
        pointingComputers.map((row) => row.id),
      )
      .execute();
  }

  return { step: "deleted", waitingComputers: waitingComputers.map((row) => row.id) };
}

/**
 * What stands in place of an abandoned Opensteer's credential hash. No credential hashes to it, so
 * none is accepted again, and only this decision writes it.
 */
function abandonedCredential(deploymentId: DeploymentId): string {
  return `abandoned:${deploymentId}`;
}

/** The Account cannot tell that this Opensteer is lost (`mainComputerHoldsUntil`). */
function ownServerRefusal(): ControlPlaneError {
  return new ControlPlaneError(
    "conflict",
    "This Opensteer runs on a computer of its own; manage it there",
  );
}

function connectActiveRefusal(): ControlPlaneError {
  return new ControlPlaneError("conflict", "Revoke Connect before abandoning this Opensteer", {
    reason: "connect-resource-active",
  });
}
