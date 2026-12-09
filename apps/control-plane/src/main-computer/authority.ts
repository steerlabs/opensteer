import type { ControlPlaneAccountId } from "@opensteer/control-plane-protocol";
import type { DeploymentId, HostInstanceId } from "@opensteer/core";
import type { Transaction } from "kysely";
import type { ControlPlaneDatabaseSchema } from "../database/schema.js";
import { ControlPlaneError } from "../server/errors.js";

export interface CurrentMainComputer {
  readonly deploymentId: DeploymentId;
  readonly ownerAccountId: ControlPlaneAccountId;
  readonly hostInstanceId: HostInstanceId;
  readonly epoch: number;
}

/**
 * The Deployment whose current credential this is, its row locked for the rest of the
 * transaction so a flip cannot pass in between. A flip rotates the credential, so holding it is
 * being the current instance at the current epoch; a former instance's credential matches nothing.
 */
export async function lockCurrentMainComputer(
  transaction: Transaction<ControlPlaneDatabaseSchema>,
  credentialHash: string,
  fence: {
    readonly deploymentId?: string;
    readonly hostInstanceId?: string;
    readonly epoch?: number;
  },
  mode: "share" | "update" = "share",
): Promise<CurrentMainComputer> {
  const candidate = await transaction
    .selectFrom("deploymentCredentials")
    .select("deploymentId")
    .where("tokenHash", "=", credentialHash)
    .executeTakeFirst();
  if (!candidate) throw new ControlPlaneError("unauthorized", "Host credential is invalid");
  const query = transaction
    .selectFrom("deployments")
    .select([
      "id as deploymentId",
      "ownerAccountId",
      "activeHostInstanceId as hostInstanceId",
      "epoch",
      "lifecycle",
    ])
    .where("id", "=", candidate.deploymentId);
  const row = await (
    mode === "update" ? query.forNoKeyUpdate() : query.forShare()
  ).executeTakeFirst();
  // Read the credential in its own statement after locking `deployments` so a racing flip's
  // rotation is always visible here.
  const credential = row
    ? await transaction
        .selectFrom("deploymentCredentials")
        .select("tokenHash")
        .where("deploymentId", "=", row.deploymentId)
        .executeTakeFirst()
    : undefined;
  if (!row || !credential || credential.tokenHash !== credentialHash)
    throw new ControlPlaneError("unauthorized", "Host credential is invalid");
  if (
    row.lifecycle !== "active" ||
    (fence.deploymentId !== undefined && fence.deploymentId !== row.deploymentId) ||
    (fence.hostInstanceId !== undefined && fence.hostInstanceId !== row.hostInstanceId)
  )
    throw new ControlPlaneError("forbidden", "Host authority fence is stale");
  if (fence.epoch !== undefined && fence.epoch !== row.epoch)
    throw new ControlPlaneError("conflict", "This Opensteer is at another epoch", {
      reason: "main-computer-epoch-moved",
    });
  return {
    deploymentId: row.deploymentId,
    ownerAccountId: row.ownerAccountId,
    hostInstanceId: row.hostInstanceId,
    epoch: row.epoch,
  };
}
