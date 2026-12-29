import { isDeepStrictEqual } from "node:util";
import {
  agentGrantNarrowed,
  grantedResource,
  scopedPluginGrant,
  type AgentGrant,
  type AgentGrantResource,
  type DeviceId,
  type DeviceThing,
  type UserId,
} from "@opensteer/core";
import { sql, type Transaction } from "kysely";
import { intersectGranted } from "./resource-access.js";
import type { DatabaseSchema } from "./schema.js";
import { jsonValue, lockCommandIdempotency } from "./store-primitives.js";

type End =
  | { kind: "device"; deviceId: DeviceId }
  | { kind: "device-thing"; deviceId: DeviceId; thing: DeviceThing }
  | { kind: "plugin"; pluginId: string; deviceId?: DeviceId };
/**
 * Ends what was given of a thing. An entry that narrows something broader, such as "this Mac, but
 * Calendar read-only", gave nothing of its own: it stays while the broader one does, at no more than
 * that gives, so the thing set up again is not given more freely than before. A device or a plugin
 * that is gone altogether never comes back under its ID, and leaves nothing.
 */
export function withoutEndedResource(grant: AgentGrant, end: End): AgentGrant {
  if (grant.scope === "everything") return grant;
  const ends = (row: AgentGrantResource) => {
    switch (end.kind) {
      case "device":
        return (
          (row.kind === "plugin"
            ? row.target.deviceId
            : "deviceId" in row
              ? row.deviceId
              : undefined) === end.deviceId
        );
      case "device-thing":
        return (
          row.kind === "device-thing" && row.deviceId === end.deviceId && row.thing === end.thing
        );
      case "plugin":
        return (
          row.kind === "plugin" &&
          row.target.pluginId === end.pluginId &&
          (end.deviceId === undefined || row.target.deviceId === end.deviceId)
        );
    }
  };
  const rest: AgentGrant = { ...grant, resources: grant.resources.filter((row) => !ends(row)) };
  const returns = end.kind === "device-thing" || (end.kind === "plugin" && end.deviceId);
  const limit = (row: AgentGrantResource) => {
    if (!returns || (row.kind !== "plugin" && row.kind !== "device-thing")) return [];
    const broader = grantedResource(rest, row);
    if (!broader || !agentGrantNarrowed(rest, { ...rest, resources: [...rest.resources, row] }))
      return [];
    const both = intersectGranted(row, row, broader);
    if (both) return [isDeepStrictEqual({ ...row }, both) ? row : both];
    return row.kind === "plugin" ? [scopedPluginGrant(row.target, "read", undefined, [])] : [];
  };
  const resources = grant.resources.flatMap((row) => (ends(row) ? limit(row) : [row]));
  const files =
    end.kind === "device" ? grant.files?.filter((id) => id !== end.deviceId) : grant.files;
  if (
    resources.length === grant.resources.length &&
    resources.every((row, index) => row === grant.resources[index]) &&
    files?.length === grant.files?.length
  )
    return grant;
  return { ...grant, resources, ...(files ? { files } : {}) };
}

type Tx = Transaction<DatabaseSchema>;
/**
 * Every live connection of this person, for what may change what one of them holds. Lock before
 * devices, tabs and placements, and before the agent that asked is admitted: that locks its own
 * connection, which may come after another in the lock order. A `command`'s key comes before all.
 */
export async function lockGrantHolders(
  tx: Tx,
  owner: UserId,
  command?: { readonly requestedBy: UserId; readonly idempotencyKey: string },
) {
  if (command) await lockCommandIdempotency(tx, command.requestedBy, command.idempotencyKey);
  await tx
    .selectFrom("agentConnections")
    .select("id")
    .where("userId", "=", owner)
    .where("revokedAt", "is", null)
    .orderBy(sql`principal_kind='plugin'`)
    .orderBy("id")
    .forNoKeyUpdate()
    .execute();
}
/** Re-read after any fold in the same transaction, under `lockGrantHolders`. */
export async function endGrantResource(tx: Tx, owner: UserId, end: End) {
  for (const row of await tx
    .selectFrom("agentConnections")
    .select([
      "id",
      "grant",
      "grantRevision",
      "accessMode",
      "cleanupRequestedAt",
      "cleanupCompletedAt",
    ])
    .where("userId", "=", owner)
    .where("revokedAt", "is", null)
    .where(sql<boolean>`"grant"->>'scope'='selected'`)
    .orderBy(sql`principal_kind='plugin'`)
    .orderBy("id")
    .execute()) {
    const grant = withoutEndedResource(row.grant, end);
    if (grant === row.grant) continue;
    await tx
      .updateTable("agentConnections")
      .set({
        grant: jsonValue(grant),
        grantRevision: row.grantRevision + 1,
        ...(!row.cleanupRequestedAt || row.cleanupCompletedAt
          ? {
              cleanupReason: "narrowed" as const,
              cleanupRequestedAt: new Date(),
              cleanupMinimumGrantRevision: row.grantRevision + 1,
              cleanupMaximumMode: row.accessMode,
              cleanupCompletedAt: null,
            }
          : {
              // What this ends has its own time to end in, however long the others take.
              cleanupRequestedAt: new Date(),
              cleanupMinimumGrantRevision: row.grantRevision + 1,
            }),
      })
      .where("id", "=", row.id)
      .execute();
  }
}
