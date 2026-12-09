import type { AuthSessionId, DeviceId } from "@opensteer/core";
import type { Kysely } from "kysely";
import { getDeviceSelfRunnerId } from "./device-inventory-store.js";
import type { DatabaseSchema } from "./schema.js";

/** What the Home holds that can show the person of this session is present. */
export interface PresenceStanding {
  readonly deploymentId: string;
  /** The device this session is bound to; null for a session bound to none. */
  readonly deviceId: DeviceId | null;
  /**
   * The key of that device, while it is a device of this Opensteer: null once it was removed or
   * its Runner revoked, so a removed device's key proves nothing.
   */
  readonly devicePublicKeyPem: string | null;
  /** When the person last signed in to their account, as the grant behind this session said. */
  readonly signedInAt: Date | null;
}

/** Reads the session's presence standing; null for a session the Home no longer has. */
export async function readPresenceStanding(
  database: Kysely<DatabaseSchema>,
  sessionId: AuthSessionId,
): Promise<PresenceStanding | null> {
  const session = await database
    .selectFrom("authSessions")
    .select(["deviceId", "signedInAt"])
    .where("id", "=", sessionId)
    .executeTakeFirst();
  if (!session) return null;
  const deployment = await database
    .selectFrom("deployments")
    .select("id")
    .where("singletonKey", "=", "primary")
    .executeTakeFirstOrThrow();
  const runnerId = session.deviceId
    ? await getDeviceSelfRunnerId(database, session.deviceId)
    : null;
  const runner = runnerId
    ? await database
        .selectFrom("runners")
        .select("publicKeyPem")
        .where("id", "=", runnerId)
        .where("revokedAt", "is", null)
        .executeTakeFirst()
    : undefined;
  return {
    deploymentId: deployment.id,
    deviceId: session.deviceId,
    devicePublicKeyPem: runner?.publicKeyPem ?? null,
    signedInAt: session.signedInAt,
  };
}
