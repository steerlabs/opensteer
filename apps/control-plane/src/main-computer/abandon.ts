import { randomUUID } from "node:crypto";
import {
  ConnectOperationIdSchema,
  type ControlPlaneAccountId,
} from "@opensteer/control-plane-protocol";
import {
  AccountDeploymentAbandonResponseSchema,
  type AccountDeploymentAbandonResponse,
} from "@opensteer/control-plane-protocol/main-computer-completion";
import { HostInstanceIdSchema, type DeploymentId } from "@opensteer/core";
import { sql, type Kysely } from "kysely";
import { lockAccountDeploymentCapacity } from "../account/account-deployment-capacity.js";
import type { ConnectLifecycleService } from "../account/connect-lifecycle.js";
import { lockConnectSession } from "../database/advisory-locks.js";
import type { ControlPlaneDatabaseSchema } from "../database/schema.js";
import { ControlPlaneError } from "../server/errors.js";
import { leaseRunOut } from "./lease.js";

export interface AbandonDeploymentOptions {
  readonly connectLifecycle?: Pick<ConnectLifecycleService, "settleHandoff" | "revoke">;
  readonly now?: () => Date;
}

/**
 * Removes an Opensteer whose main computer is gone for good and has no completed backup to
 * restore from, so the account is not stranded by one-Opensteer-per-account.
 *
 * Refuses while a transfer is open or any completed backup exists; answers `lease-active` while
 * the old main computer's lease still runs. Revokes any active Connect resource before deleting
 * the Deployment row, matching Account deletion's teardown for one Deployment.
 */
export async function abandonDeployment(
  database: Kysely<ControlPlaneDatabaseSchema>,
  accountId: ControlPlaneAccountId,
  deploymentId: DeploymentId,
  options: AbandonDeploymentOptions = {},
): Promise<AccountDeploymentAbandonResponse> {
  const now = options.now ?? (() => new Date());
  const candidate = await database
    .selectFrom("deployments")
    .leftJoin(
      "deploymentConnectResources",
      "deploymentConnectResources.deploymentId",
      "deployments.id",
    )
    .select([
      "deployments.id as id",
      "deployments.activeHostInstanceId as activeHostInstanceId",
      "deployments.reachability as reachability",
      "deployments.leaseExpiresAt as leaseExpiresAt",
      "deploymentConnectResources.state as connectState",
    ])
    .where("deployments.id", "=", deploymentId)
    .where("deployments.ownerAccountId", "=", accountId)
    .where("deployments.lifecycle", "=", "active")
    .executeTakeFirst();
  if (!candidate) throw new ControlPlaneError("not_found", "Deployment was not found");

  const preOpen = await database
    .selectFrom("deploymentTransfers")
    .select("kind")
    .where("deploymentId", "=", deploymentId)
    .where("state", "in", ["preparing", "ready"])
    .executeTakeFirst();
  if (preOpen) throw openTransferRefusal(preOpen.kind);

  if (!leaseRunOut(candidate.leaseExpiresAt, now())) {
    return AccountDeploymentAbandonResponseSchema.parse({
      status: "lease-active",
      leaseEndsAt: candidate.leaseExpiresAt.toISOString(),
    });
  }

  const preBackup = await database
    .selectFrom("deploymentBackups")
    .select("id")
    .where("deploymentId", "=", deploymentId)
    .where("state", "=", "completed")
    .limit(1)
    .executeTakeFirst();
  if (preBackup) throw completedBackupRefusal();

  if (
    options.connectLifecycle &&
    candidate.connectState !== null &&
    candidate.connectState !== "revoked"
  ) {
    try {
      await options.connectLifecycle.settleHandoff(deploymentId);
      if (candidate.reachability === "routed") {
        await options.connectLifecycle.revoke(accountId, deploymentId, {
          hostInstanceId: HostInstanceIdSchema.parse(candidate.activeHostInstanceId),
          operationId: ConnectOperationIdSchema.parse(`cop_${randomUUID()}`),
        });
      }
    } catch (error) {
      if (!(error instanceof ControlPlaneError && error.code === "not_found")) throw error;
    }
  }

  return database.transaction().execute(async (tx) => {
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
      .select(["id", "leaseExpiresAt", "oidcClientId"])
      .where("id", "=", deploymentId)
      .where("ownerAccountId", "=", accountId)
      .where("lifecycle", "=", "active")
      // FOR UPDATE: Abandoning deletes this Deployment and cascades to its child rows.
      .forUpdate()
      .executeTakeFirst();
    if (!deployment) throw new ControlPlaneError("not_found", "Deployment was not found");

    const resource = await tx
      .selectFrom("deploymentConnectResources")
      .select("state")
      .where("deploymentId", "=", deploymentId)
      // FOR UPDATE: Deleting the Deployment cascades to this Connect resource.
      .forUpdate()
      .executeTakeFirst();

    const open = await tx
      .selectFrom("deploymentTransfers")
      .select("kind")
      .where("deploymentId", "=", deploymentId)
      .where("state", "in", ["preparing", "ready"])
      .executeTakeFirst();
    if (open) throw openTransferRefusal(open.kind);

    const currentNow = now();
    if (!leaseRunOut(deployment.leaseExpiresAt, currentNow)) {
      return AccountDeploymentAbandonResponseSchema.parse({
        status: "lease-active",
        leaseEndsAt: deployment.leaseExpiresAt.toISOString(),
      });
    }

    const completedBackup = await tx
      .selectFrom("deploymentBackups")
      .select("id")
      .where("deploymentId", "=", deploymentId)
      .where("state", "=", "completed")
      .limit(1)
      .executeTakeFirst();
    if (completedBackup) throw completedBackupRefusal();

    if (resource && resource.state !== "revoked") {
      throw new ControlPlaneError("conflict", "Revoke Connect before abandoning this Opensteer", {
        reason: "connect-resource-active",
      });
    }

    await tx
      .updateTable("personalHostAccountLinkChallenges")
      .set({
        sealedIssue: null,
        sealedResult: null,
        state: sql<
          "pending" | "reserved" | "activated" | "cancelled" | "unlinked"
        >`case when state = 'activated' then 'unlinked' else 'cancelled' end`,
        updatedAt: currentNow,
      })
      .where("reservedDeploymentId", "=", deploymentId)
      .where("state", "in", ["pending", "reserved", "activated"])
      .execute();

    // Deleting the Deployment cascades to its credentials, Connect state/resources, backups (whose
    // delete trigger queues storage erasure), transfers, former instances, and sets
    // `adopt_deployment_id = null` on any Cloud Computer or checkout waiting to adopt it.
    await tx.deleteFrom("deployments").where("id", "=", deploymentId).executeTakeFirstOrThrow();

    if (deployment.oidcClientId) {
      const usedByCloudComputer = await tx
        .selectFrom("cloudComputers")
        .select("id")
        .where("oidcClientId", "=", deployment.oidcClientId)
        .executeTakeFirst();
      if (!usedByCloudComputer) {
        await tx
          .deleteFrom("oauthClients")
          .where("clientId", "=", deployment.oidcClientId)
          .execute();
      }
    }

    const pointingComputers = await tx
      .selectFrom("cloudComputers")
      .select("id")
      .where("deploymentId", "=", deploymentId)
      .orderBy("id", "asc")
      .forNoKeyUpdate()
      .execute();
    if (pointingComputers.length > 0) {
      await tx
        .updateTable("cloudComputers")
        .set({
          deploymentId: null,
          hostKeyFingerprint: null,
          updatedAt: currentNow,
        })
        .where(
          "id",
          "in",
          pointingComputers.map((row) => row.id),
        )
        .execute();
    }

    return AccountDeploymentAbandonResponseSchema.parse({ status: "abandoned" });
  });
}

function openTransferRefusal(kind: "change" | "restore"): ControlPlaneError {
  return kind === "restore"
    ? new ControlPlaneError("conflict", "A restore of this Opensteer is open", {
        reason: "main-computer-restore-open",
      })
    : new ControlPlaneError("conflict", "A move of this Opensteer is open", {
        reason: "main-computer-transfer-open",
      });
}

function completedBackupRefusal(): ControlPlaneError {
  return new ControlPlaneError("conflict", "This Opensteer has a backup; restore it instead");
}
