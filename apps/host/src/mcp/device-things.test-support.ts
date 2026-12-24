import {
  canonicalDesktopAppIdentity,
  DeviceIdSchema,
  deviceThingId,
  deviceThingKey,
  type AccessDecision,
  type DesktopAppIdentity,
  type UserId,
} from "@opensteer/core";
import {
  DeviceRulebook,
  deviceThingSubject,
  setAccessRule,
  type DatabaseSchema,
  type DeviceThingSubject,
} from "@opensteer/database";
import {
  compileDevicePolicy,
  type AccessChange,
  type StoredDevicePolicy,
} from "@opensteer/protocol";
import type { Kysely } from "kysely";
import { randomUUID } from "node:crypto";

/** Saves one choice as the person's Settings do. */
export async function chooseAccess(
  database: Kysely<DatabaseSchema>,
  ownerUserId: UserId,
  change: AccessChange,
) {
  const idempotencyKey = randomUUID();
  return setAccessRule(
    database,
    { type: "access.set", idempotencyKey, change },
    {
      ownerUserId,
      identity: {
        type: "access.set",
        idempotencyKey,
        request: { change },
        requestedBy: ownerUserId,
        authoritySource: { kind: "person" },
      },
    },
  );
}

/** A Mac app as a grant or a direct operation names it. */
export function macAppTarget(deviceId: string, bundleId: string, displayName = bundleId) {
  const app = { bundleId, displayName, teamId: null };
  return {
    kind: "device-thing" as const,
    deviceId: DeviceIdSchema.parse(deviceId),
    thing: deviceThingKey(app),
    app,
  };
}

export function macAppThingId(deviceId: string, bundleId: string) {
  const { thing } = macAppTarget(deviceId, bundleId);
  return deviceThingId(DeviceIdSchema.parse(deviceId), thing);
}

/** A phone's whole screen, named the same way. */
export const screenTarget = (deviceId: string) => ({
  kind: "device-thing" as const,
  deviceId: DeviceIdSchema.parse(deviceId),
  thing: "screen" as const,
});

/** A device's policy as its page leaves it: on, with this answer for whatever has no choice. */
export const devicePolicy = (preset: "allow" | "ask" = "ask", off = false): StoredDevicePolicy =>
  compileDevicePolicy({
    main: false,
    off,
    shares: [],
    rules: { preset, kept: { browser: true, runTasks: true, forwarding: true } },
  });

/** One app, screen or feature with the rule the database would read for it. */
export function thingSubject(input: {
  readonly deviceId: string;
  readonly deviceName?: string;
  readonly platform?: string;
  /** An app by its identity, or a phone's own thing. */
  readonly thing: DesktopAppIdentity | "screen" | "photos" | "location" | "calendar";
  readonly rule?: AccessDecision | null;
  readonly access?: "read" | "read-write";
  readonly policy?: StoredDevicePolicy;
}): DeviceThingSubject {
  const app = typeof input.thing === "string" ? null : canonicalDesktopAppIdentity(input.thing);
  const subject = deviceThingSubject(
    {
      deviceId: DeviceIdSchema.parse(input.deviceId),
      deviceName: input.deviceName ?? "Studio Mac",
      platform: input.platform ?? "macos",
      accessPolicy: input.policy ?? devicePolicy(),
      revision: 1,
      createdAt: new Date(0),
    },
    typeof input.thing === "string" ? input.thing : deviceThingKey(input.thing),
    app,
    { app, rule: input.rule ?? null, access: input.access ?? "read-write", tools: null },
  );
  if (!subject) throw new Error("The device has no such thing.");
  return subject;
}

/** The rulebook a read of exactly these things would give. */
export const rulebook = (things: readonly DeviceThingSubject[]) =>
  new DeviceRulebook(
    things,
    things.map(({ deviceId, thing, app, chosen, rule }) => ({
      deviceId,
      thing,
      app,
      rule: chosen ? rule.decision : null,
      access: rule.tools.kind === "readOnly" ? ("read" as const) : ("read-write" as const),
      tools: rule.tools.kind === "selected" ? rule.tools.names : null,
    })) as unknown as ConstructorParameters<typeof DeviceRulebook>[1],
  );
