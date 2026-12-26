import type { Transaction } from "kysely";
import type { ControlPlaneDatabaseSchema } from "../database/schema.js";
import { ControlPlaneError } from "../server/errors.js";

interface Fence {
  readonly deploymentId: string;
  readonly hostInstanceId: string;
  readonly epoch: number;
}

/** Only a renewal can answer a former instance, so let it distinguish a replaced credential. */
export async function lockMainComputerByCredential(
  transaction: Transaction<ControlPlaneDatabaseSchema>,
  credentialHash: string,
  fence: Fence | undefined,
) {
  const candidate = transaction
    .selectFrom("deploymentCredentials")
    .select("deploymentId")
    .where("tokenHash", "=", credentialHash);
  const row = await transaction
    .selectFrom("deployments")
    .select([
      "id",
      "ownerAccountId",
      "activeHostInstanceId",
      "epoch",
      "lifecycle",
      "mainComputerSignedOutAt",
      "mainComputerLeaseGeneration",
      "mainComputerLeaseStart",
      "mainComputerLeaseStartsEnded",
    ])
    .where("id", "=", candidate)
    .forNoKeyUpdate()
    .executeTakeFirst();
  if (!row) return;
  // The first statement can see a credential that was rotated while it waited for the lock.
  // Read it again in its own statement with the Deployment locked.
  const credential = await transaction
    .selectFrom("deploymentCredentials")
    .select("tokenHash")
    .where("deploymentId", "=", row.id)
    .executeTakeFirst();
  if (credential?.tokenHash !== credentialHash) return;
  if (
    row.lifecycle !== "active" ||
    (fence && (fence.deploymentId !== row.id || fence.hostInstanceId !== row.activeHostInstanceId))
  )
    throw new ControlPlaneError("forbidden", "Host authority fence is stale");
  if (fence && fence.epoch !== row.epoch)
    throw new ControlPlaneError("conflict", "This Opensteer is at another epoch", {
      reason: "main-computer-epoch-moved",
    });
  return row;
}

export async function lockCurrentMainComputer(
  transaction: Transaction<ControlPlaneDatabaseSchema>,
  credentialHash: string,
  fence?: Fence,
) {
  const current = await lockMainComputerByCredential(transaction, credentialHash, fence);
  if (!current) throw new ControlPlaneError("unauthorized", "Host credential is invalid");
  return current;
}
