import type { ControlPlaneAccountId } from "@opensteer/control-plane-protocol";
import type { Kysely } from "kysely";
import type { ControlPlaneDatabaseSchema } from "../database/schema.js";

/** Decided at transfer start. The lease offer and the Account's view repeat the same answer. */
export async function cloudArrivalRefusal(
  db: Kysely<ControlPlaneDatabaseSchema>,
  from: Date | undefined,
  target: { readonly accountId: ControlPlaneAccountId | null; readonly createdAt: Date },
) {
  if (!from || target.createdAt < from) return;
  const allowed =
    target.accountId &&
    (await db
      .selectFrom("cloudComputerArrivals")
      .select("accountId")
      .where("accountId", "=", target.accountId)
      .executeTakeFirst());
  if (!allowed)
    return "Bringing an Opensteer into the cloud isn't open yet. Taking yours home to your Mac is.";
  return undefined;
}
