import { hostingComputerNotReady, requirePersonalOwner } from "./personal-settings-store.js";
import { OpensteerError, type UserId } from "@opensteer/core";
import type { Kysely } from "kysely";
import type { DatabaseSchema } from "./schema.js";

/**
 * The owner with their Home's own computer; null while that has yet to connect: the first one, which
 * brings the Home's settings, or the new one after a move.
 */
async function readPersonalOwner(database: Kysely<DatabaseSchema>, ownerId: UserId) {
  await requirePersonalOwner(database, ownerId);
  const owner = await database
    .selectFrom("personalSettings")
    .innerJoin("users", "users.id", "personalSettings.ownerId")
    .innerJoin("deployments", (join) => join.on("deployments.singletonKey", "=", "primary"))
    .leftJoin("runners as hostComputer", (join) =>
      join
        .on("hostComputer.ownerKind", "=", "deployment")
        .on("hostComputer.kind", "=", "main")
        .on("hostComputer.revokedAt", "is", null),
    )
    .select([
      "hostComputer.id as hostingComputerId",
      "personalSettings.ownerId",
      "personalSettings.agentHomePath",
      "deployments.id as deploymentId",
      "deployments.deploymentShape",
      "deployments.lifecycle",
    ])
    .where("personalSettings.ownerId", "=", ownerId)
    .where("users.disabledAt", "is", null)
    .executeTakeFirst();
  if (!owner || owner.deploymentShape.kind !== "personal" || owner.lifecycle !== "active") {
    // The caller is the owner (checked above); a Home without Personal settings is still starting.
    if (
      !owner &&
      !(await database
        .selectFrom("personalSettings")
        .select("singletonKey")
        .where("singletonKey", "=", "personal")
        .executeTakeFirst())
    )
      return null;
    throw new OpensteerError({ code: "forbidden", message: "Personal owner access is required" });
  }
  const { hostingComputerId } = owner;
  return hostingComputerId === null ? null : { ...owner, hostingComputerId };
}

/** What needs the Home's own computer: until it has connected, the answer is "not ready". */
export async function assertPersonalOwner(database: Kysely<DatabaseSchema>, ownerId: UserId) {
  const owner = await readPersonalOwner(database, ownerId);
  if (!owner) throw hostingComputerNotReady();
  return owner;
}

/**
 * What needs only the owner of an active Home. A phone may be its first device, and agents may use
 * that phone, before the Home's own computer has connected.
 */
export async function assertHomeOwner(
  database: Kysely<DatabaseSchema>,
  ownerId: UserId,
): Promise<void> {
  if (await readPersonalOwner(database, ownerId)) return;
  const home = await database
    .selectFrom("deployments")
    .select("deploymentShape")
    .where("singletonKey", "=", "primary")
    .where("lifecycle", "=", "active")
    .executeTakeFirst();
  if (home?.deploymentShape.kind !== "personal")
    throw new OpensteerError({ code: "forbidden", message: "Personal owner access is required" });
}
