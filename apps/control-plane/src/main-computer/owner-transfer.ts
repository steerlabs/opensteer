import type { ControlPlaneAccountId } from "@opensteer/control-plane-protocol";
import {
  AccountTransferViewSchema,
  type AccountTransferView,
} from "@opensteer/control-plane-protocol/main-computer-completion";
import type { Kysely } from "kysely";
import type { ControlPlaneDatabaseSchema } from "../database/schema.js";
import { ControlPlaneError } from "../server/errors.js";

/** One transfer of the owner's, final states included; another account's reads as not found. */
export async function ownerTransferView(
  database: Kysely<ControlPlaneDatabaseSchema>,
  accountId: ControlPlaneAccountId,
  transferId: string,
): Promise<AccountTransferView> {
  const row = await database
    .selectFrom("deploymentTransfers")
    .innerJoin("deployments", "deployments.id", "deploymentTransfers.deploymentId")
    .select([
      "deploymentTransfers.id as transferId",
      "deploymentTransfers.deploymentId as deploymentId",
      "deploymentTransfers.kind as kind",
      "deploymentTransfers.state as state",
      "deploymentTransfers.completedHostInstanceId as completedHostInstanceId",
    ])
    .where("deploymentTransfers.id", "=", transferId)
    .where("deployments.ownerAccountId", "=", accountId)
    .executeTakeFirst();
  if (!row) throw new ControlPlaneError("not_found", "Transfer not found");
  return AccountTransferViewSchema.parse(row);
}
