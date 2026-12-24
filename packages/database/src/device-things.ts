import {
  agentGrantAccess,
  givenResources,
  allTools,
  canonicalDesktopAppIdentity,
  decideAccess,
  deviceThingId,
  deviceThingKey,
  sameGrantedApp,
  toolScopeOf,
  type AccessDecision,
  type AccessRule,
  type AgentGrant,
  type CanonicalDesktopAppIdentity,
  type DesktopAppIdentity,
  type DeviceId,
  type DeviceThing,
  type DeviceThingId,
  type ResourceAccessLevel,
  type RuledTool,
  type ToolScope,
  type UserId,
} from "@opensteer/core";
import type { StoredDevicePolicy } from "@opensteer/protocol";
import type { Kysely } from "kysely";
import {
  deviceDefinition,
  devicePlugins,
  ruledDevice,
  thingDecision,
  thingKey,
  type ComputerRow,
} from "./device-access-compiler.js";
import type { DatabaseSchema } from "./schema.js";

/** A device whose things agents may use, as its owner's settings leave it now. */
export interface RuledDeviceRow {
  readonly deviceId: DeviceId;
  readonly deviceName: string;
  readonly platform: string | null;
  readonly accessPolicy: StoredDevicePolicy;
  /** The one revision of its rules; it only grows. */
  readonly revision: number;
  readonly createdAt: Date;
}
type SavedRule = Pick<ComputerRow, "app" | "rule" | "access" | "tools">;

/**
 * One app, screen or iPhone feature with the rule that holds for it now. Nothing of it is stored
 * but a choice the person made, so it exists before that and after.
 */
export interface DeviceThingSubject extends RuledDeviceRow {
  readonly id: DeviceThingId;
  readonly thing: DeviceThing;
  /** The app itself, signer included; null for a screen or a feature. */
  readonly app: CanonicalDesktopAppIdentity | null;
  readonly definitionId: string;
  readonly rule: AccessRule;
  /** The person's own choice for this very thing, where there is one. */
  readonly chosen: boolean;
}

function ownDevices(db: Kysely<DatabaseSchema>, owner: UserId) {
  return db
    .selectFrom("devices as device")
    .select([
      "device.id as deviceId",
      "device.name as deviceName",
      "device.platform",
      "device.accessPolicy",
      "device.accessPolicyRevision as revision",
      "device.createdAt",
    ])
    .where("device.removedAt", "is", null)
    .where((eb) =>
      eb.or([eb("device.ownerUserId", "=", owner), eb("device.ownerKind", "=", "deployment")]),
    );
}

/** Null when the device has no such thing, or its rule is about another signer's app. */
export function deviceThingSubject(
  device: RuledDeviceRow,
  thing: DeviceThing,
  app: CanonicalDesktopAppIdentity | null,
  saved: SavedRule | null,
): DeviceThingSubject | null {
  const { platform } = device;
  const identity = app ?? saved?.app ?? null;
  const definitionId = deviceDefinition(thing, platform);
  const offered = thing.startsWith("app:")
    ? identity !== null && platform !== "ios" && platform !== "android"
    : thing === "screen"
      ? platform === "ios" || platform === "android"
      : devicePlugins(platform).some(({ id }) => id === definitionId);
  if (!offered || (saved?.app && !sameGrantedApp(saved.app, identity))) return null;
  return {
    ...device,
    id: deviceThingId(device.deviceId, thing),
    thing,
    // By the name the person chose it under, whatever the app calls itself since.
    app: saved?.app ?? identity,
    definitionId,
    chosen: saved?.rule != null,
    rule: {
      decision: thingDecision(
        ruledDevice(device.accessPolicy),
        platform,
        definitionId,
        saved?.rule ?? null,
      ),
      tools: toolScopeOf(saved?.access ?? "read-write", saved?.tools),
    },
  };
}

/**
 * One thing on one of the owner's devices, in one read. `app` is the identity the device resolved;
 * without it an app is known only by the rule the person gave it.
 */
export async function readDeviceThing(
  db: Kysely<DatabaseSchema>,
  owner: UserId,
  target: { readonly deviceId: DeviceId; readonly thing: DeviceThing },
  app: CanonicalDesktopAppIdentity | null = null,
): Promise<DeviceThingSubject | null> {
  const row = await ownDevices(db, owner)
    .leftJoin("deviceRules as saved", (join) =>
      join.onRef("saved.deviceId", "=", "device.id").on("saved.thing", "=", target.thing),
    )
    .select(["saved.app", "saved.rule", "saved.access", "saved.tools"])
    .where("device.id", "=", target.deviceId)
    .executeTakeFirst();
  if (!row) return null;
  const { app: savedApp, rule, access, tools, ...device } = row;
  return deviceThingSubject(
    device,
    target.thing,
    app,
    access ? { app: savedApp, rule, access, tools } : null,
  );
}

/** Every device of one owner with the choices saved on it, to answer for any thing on them. */
export class DeviceRulebook {
  readonly #devices: ReadonlyMap<string, RuledDeviceRow>;
  readonly #saved: ReadonlyMap<string, ComputerRow>;

  constructor(devices: readonly RuledDeviceRow[], saved: readonly ComputerRow[]) {
    this.#devices = new Map(devices.map((device) => [device.deviceId, device]));
    this.#saved = new Map(saved.map((row) => [deviceThingId(row.deviceId, row.thing), row]));
  }

  get devices(): readonly RuledDeviceRow[] {
    return [...this.#devices.values()];
  }

  device(deviceId: string): RuledDeviceRow | undefined {
    return this.#devices.get(deviceId);
  }

  thing(
    deviceId: string,
    thing: DeviceThing,
    app: CanonicalDesktopAppIdentity | null = null,
  ): DeviceThingSubject | null {
    const device = this.#devices.get(deviceId);
    return device
      ? deviceThingSubject(
          device,
          thing,
          app,
          this.#saved.get(deviceThingId(device.deviceId, thing)) ?? null,
        )
      : null;
  }

  app(deviceId: string, app: DesktopAppIdentity): DeviceThingSubject | null {
    return this.thing(deviceId, deviceThingKey(app), canonicalDesktopAppIdentity(app));
  }

  /** The apps on this device the person made a choice for. */
  apps(deviceId: string): DeviceThingSubject[] {
    return [...this.#saved.values()].flatMap((row) =>
      row.deviceId === deviceId && row.app ? (this.thing(deviceId, row.thing) ?? []) : [],
    );
  }

  /** The features a phone runs itself, such as its Photos. */
  features(deviceId: string): DeviceThingSubject[] {
    return devicePlugins(this.#devices.get(deviceId)?.platform ?? null).flatMap(
      ({ id }) => this.thing(deviceId, thingKey(id, null)) ?? [],
    );
  }

  /** The same choices with every device on. */
  switchedOn(): DeviceRulebook {
    const on = this.devices.map((device) => ({
      ...device,
      accessPolicy: { ...device.accessPolicy, use: true },
    }));
    return new DeviceRulebook(on, [...this.#saved.values()]);
  }

  /** What a grant may use now. */
  lent(grant: AgentGrant): DeviceThingSubject[] {
    return this.#given(grant, (answer) => answer === "allow");
  }

  /**
   * What a grant is shown: also what asks the person first, and what is on a device that is off,
   * which says itself that agents can't use it. What the person refused is not there.
   */
  shown(grant: AgentGrant): DeviceThingSubject[] {
    return this.switchedOn().#given(grant, (answer) => answer !== "refuse");
  }

  /** An app without a choice of its own is found by its name in the grant. */
  #given(grant: AgentGrant, holds: (answer: AccessDecision) => boolean): DeviceThingSubject[] {
    const named = givenResources(grant);
    const things = this.devices.flatMap(({ deviceId }) => [
      this.thing(deviceId, "screen"),
      ...this.features(deviceId),
      ...this.apps(deviceId),
      ...named.flatMap((row) =>
        row.kind === "device-thing" && row.deviceId === deviceId && row.app
          ? [this.app(deviceId, row.app)]
          : [],
      ),
    ]);
    return [
      ...new Map(
        things.flatMap((thing) =>
          thing && holds(decideDeviceThing(thing, grant).answer) ? [[thing.id, thing]] : [],
        ),
      ).values(),
    ];
  }
}

/** Two reads, however many devices and things. */
export async function readDeviceRulebook(
  db: Kysely<DatabaseSchema>,
  owner: UserId,
): Promise<DeviceRulebook> {
  const devices = await ownDevices(db, owner).orderBy("device.id").execute();
  const saved = devices.length
    ? await db
        .selectFrom("deviceRules")
        .selectAll()
        .where(
          "deviceId",
          "in",
          devices.map(({ deviceId }) => deviceId),
        )
        .orderBy("thing")
        .execute()
    : [];
  return new DeviceRulebook(devices, saved);
}

/** What a connection's work is lent now of the person's devices. */
export async function lentDeviceThings(
  db: Kysely<DatabaseSchema>,
  owner: UserId,
  grant: AgentGrant,
): Promise<DeviceThingSubject[]> {
  return (await readDeviceRulebook(db, owner)).lent(grant);
}

/** What a connection's work is shown of the person's devices (`DeviceRulebook.shown`). */
export async function shownDeviceThings(
  db: Kysely<DatabaseSchema>,
  owner: UserId,
  grant: AgentGrant,
): Promise<DeviceThingSubject[]> {
  return (await readDeviceRulebook(db, owner)).shown(grant);
}

/** How much of a thing agents may use without asking; null when they may not. */
export function allowedLevel(subject: DeviceThingSubject | null): ResourceAccessLevel | null {
  if (subject?.rule.decision !== "allow") return null;
  return subject.rule.tools.kind === "readOnly" ? "read" : "read-write";
}

/** What a grant gives of a thing. A named limit takes precedence over a whole device. */
export function grantedThing(
  grant: AgentGrant | null | undefined,
  {
    deviceId,
    thing,
    app,
  }: Pick<DeviceThingSubject, "deviceId" | "thing"> & { readonly app: DesktopAppIdentity | null },
  tool?: RuledTool,
): ToolScope | null {
  if (!grant) return allTools;
  const target = { kind: "device-thing" as const, deviceId, thing, ...(app ? { app } : {}) };
  if (agentGrantAccess(grant, target) === null) return null;
  return !tool || agentGrantAccess(grant, target, tool) !== null
    ? allTools
    : { kind: "selected", names: [] };
}

/** May this caller use this thing, or this tool of it, now? */
export function decideDeviceThing(
  subject: DeviceThingSubject,
  grant: AgentGrant | null | undefined,
  tool?: RuledTool,
) {
  return decideAccess({
    given: grantedThing(grant, subject, tool),
    rule: subject.rule,
    ...(tool ? { tool } : {}),
  });
}
