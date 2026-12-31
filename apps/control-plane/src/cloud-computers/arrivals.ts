import type { ControlPlaneAccountId } from "@opensteer/control-plane-protocol";
import type { DeploymentId } from "@opensteer/core";
import type { Kysely } from "kysely";
import type { ControlPlaneDatabaseSchema } from "../database/schema.js";
import { isGiven } from "./given.js";
import { provenToRun } from "./proven-opensteer.js";

/** Decided at transfer start. The lease offer and the Account's view repeat the same answer. */
export async function cloudArrivalRefusal(
  db: Kysely<ControlPlaneDatabaseSchema>,
  from: Date | undefined,
  target: { readonly accountId: ControlPlaneAccountId | null; readonly createdAt: Date },
) {
  if (!from || target.createdAt < from) return;
  if (!(await mayMove(db, target.accountId)))
    return "Bringing an Opensteer into the cloud isn't open yet. Taking yours home to your Mac is.";
  return undefined;
}

/**
 * Whether an Opensteer has to stay on its Cloud Computer: the setting covers that computer, nobody
 * asked for its deletion, and an operator made no exception. Asked before a move to a computer of
 * the person's own begins, before such a computer goes on from the Opensteer it kept, before "Start
 * new" and before a Home leaves its Account, so nothing has changed yet; what is already under way is
 * not asked again.
 */
export async function cloudDepartureClosed(
  db: Kysely<ControlPlaneDatabaseSchema>,
  from: Date | undefined,
  deploymentId: DeploymentId,
): Promise<boolean> {
  if (!from) return false;
  const leaves = await db
    .selectFrom("cloudComputers")
    .select(["accountId", "stripeSubscriptionId"])
    .where(provenToRun(deploymentId))
    .where("leftAt", "is", null)
    .where("tombstonedAt", "is", null)
    .where("deletionRequestedAt", "is", null)
    .where("createdAt", ">=", from)
    .executeTakeFirst();
  if (!leaves || !isGiven(leaves.stripeSubscriptionId)) return false;
  return !(await mayMove(db, leaves.accountId));
}

/** The operator's exception for one Account, into the cloud and out of it (`arrivals`). */
async function mayMove(
  db: Kysely<ControlPlaneDatabaseSchema>,
  accountId: ControlPlaneAccountId | null,
): Promise<boolean> {
  if (!accountId) return false;
  const exception = await db
    .selectFrom("cloudComputerArrivals")
    .select("accountId")
    .where("accountId", "=", accountId)
    .executeTakeFirst();
  return exception !== undefined;
}
