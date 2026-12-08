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
import { createHostCredential, hashCredential } from "../auth/credentials.js";
import { lockConnectSession } from "../database/advisory-locks.js";
import type { ControlPlaneDatabaseSchema } from "../database/schema.js";
import { ControlPlaneError } from "../server/errors.js";
import { keepsLease, leaseRunOut } from "./lease.js";

export interface AbandonDeploymentOptions {
  readonly connectLifecycle?: Pick<ConnectLifecycleService, "settleHandoff">;
  /**
   * Rebuilds a paid Cloud Computer that was waiting to adopt the abandoned Opensteer as a fresh
   * boot generation, so it installs a new Opensteer instead of waiting forever. Failures are its
   * own to report; the Opensteer is already gone.
   */
  readonly freshBoot?: (computerId: string) => Promise<void>;
  readonly now?: () => Date;
}

type Decision =
  | { readonly step: "answered"; readonly answer: AccountDeploymentAbandonResponse }
  | { readonly step: "revoke-connect" }
  | { readonly step: "deleted"; readonly waitingComputers: readonly string[] };

/**
 * Removes an Opensteer whose main computer is gone for good and has no completed backup to
 * restore from, so the account is not stranded by one-Opensteer-per-account.
 *
 * Refuses an Opensteer that keeps no lease (a self-hosted Home), while a transfer is open, or
 * when any completed backup exists; answers `lease-active` while the old main computer's lease
 * still runs. All of that is decided in one locked transaction, which also takes the Host's
 * credential away so it can never renew, and records the Connect revoke it owes; only then does
 * the provider cleanup run, and the Deployment row goes once nothing is owed.
 */
export async function abandonDeployment(
  database: Kysely<ControlPlaneDatabaseSchema>,
  accountId: ControlPlaneAccountId,
  deploymentId: DeploymentId,
  options: AbandonDeploymentOptions = {},
): Promise<AccountDeploymentAbandonResponse> {
  const now = options.now ?? (() => new Date());
  const decide = () =>
    database.transaction().execute((tx) => decideAbandon(tx, accountId, deploymentId, now()));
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
    .select(["id", "leaseExpiresAt", "oidcClientId", "mainComputerKind"])
    .where("id", "=", deploymentId)
    .where("ownerAccountId", "=", accountId)
    .where("lifecycle", "=", "active")
    // FOR UPDATE: Abandoning deletes this Deployment and cascades to its child rows.
    .forUpdate()
    .executeTakeFirst();
  if (!deployment) throw new ControlPlaneError("not_found", "Deployment was not found");
  if (!keepsLease(deployment)) throw keepsNoLeaseRefusal();

  const resource = await tx
    .selectFrom("deploymentConnectResources")
    .select(["state", "handoffOperationId"])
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

  if (!leaseRunOut(deployment.leaseExpiresAt, now))
    return {
      step: "answered",
      answer: AccountDeploymentAbandonResponseSchema.parse({
        status: "lease-active",
        leaseEndsAt: deployment.leaseExpiresAt.toISOString(),
      }),
    };

  const completedBackup = await tx
    .selectFrom("deploymentBackups")
    .select("id")
    .where("deploymentId", "=", deploymentId)
    .where("state", "=", "completed")
    .limit(1)
    .executeTakeFirst();
  if (completedBackup) throw completedBackupRefusal();

  // Decided. The old Host's credential stops here, so it can never renew, back up or start a
  // move again; asking, it is refused and waits.
  await tx
    .updateTable("deploymentCredentials")
    .set({ tokenHash: hashCredential(createHostCredential()), rotatedAt: now })
    .where("deploymentId", "=", deploymentId)
    .execute();
  if (resource && resource.state !== "revoked") {
    if (!resource.handoffOperationId)
      await tx
        .updateTable("deploymentConnectResources")
        .set({ handoffOperationId: ConnectOperationIdSchema.parse(`cop_${randomUUID()}`) })
        .where("deploymentId", "=", deploymentId)
        .execute();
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
      await tx.deleteFrom("oauthClients").where("clientId", "=", deployment.oidcClientId).execute();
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

/** An Opensteer that keeps no lease is never lost by the Account's reckoning: it has no lease to run out. */
export function keepsNoLeaseRefusal(): ControlPlaneError {
  return new ControlPlaneError(
    "conflict",
    "This Opensteer runs on its own server and keeps no lease; manage it there",
  );
}

function connectActiveRefusal(): ControlPlaneError {
  return new ControlPlaneError("conflict", "Revoke Connect before abandoning this Opensteer", {
    reason: "connect-resource-active",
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
