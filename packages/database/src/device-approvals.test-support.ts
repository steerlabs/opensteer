import { sql, type Kysely } from "kysely";
import { deviceThingId, DeviceIdSchema } from "@opensteer/core";
import { thingKey } from "./device-access-compiler.js";
import type { DatabaseSchema } from "./schema.js";
import { machineAccessPolicyDefault } from "@opensteer/protocol";

/** One of the person's devices, as the Home stores it. */
export async function seedDevice(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly id: string;
    readonly ownerUserId: string;
    readonly name: string;
    readonly kind?: "computer" | "phone";
    readonly removedAt?: Date | null;
  },
) {
  const deployment = await database
    .selectFrom("deployments")
    .select("id")
    .executeTakeFirstOrThrow();
  const phone = input.kind === "phone";
  await database
    .insertInto("devices")
    .values({
      id: input.id as never,
      deploymentId: deployment.id,
      ownerKind: "user",
      ownerUserId: input.ownerUserId as never,
      name: input.name,
      kind: phone ? "phone" : "computer",
      platform: phone ? "ios" : "macos",
      form: phone ? "phone" : "laptop",
      accessPolicy: sql`${JSON.stringify({ ...machineAccessPolicyDefault, use: true, apps: true })}::jsonb`,
      accessPolicyRevision: 1,
      removedAt: input.removedAt ?? null,
    } as never)
    .onConflict((conflict) => conflict.doNothing())
    .execute();
}

export async function seedDeviceApproval(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly id: string;
    readonly ownerUserId: string;
    readonly deviceId: string;
    readonly name: string;
    /** A Mac app's identity; a phone screen names none. */
    readonly app?: { readonly bundleId: string; readonly displayName: string };
    readonly definitionId?: string;
    readonly status?: "connected" | "revoked";
    readonly blockedAt?: Date | null;
  },
) {
  const app = input.app ? { ...input.app, teamId: null } : null;
  const thing = thingKey(input.definitionId ?? "macos-app", app);
  const deviceId = DeviceIdSchema.parse(input.deviceId);
  if (input.status !== "revoked")
    await database
      .insertInto("deviceRules")
      .values({
        deviceId,
        thing,
        app: app ? sql`${JSON.stringify(app)}::jsonb` : null,
        access: "read-write",
        rule: input.blockedAt ? "refuse" : "allow",
        tools: null,
        updatedAt: new Date(),
      })
      .execute();
  return deviceThingId(deviceId, thing);
}
