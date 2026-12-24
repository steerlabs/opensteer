import {
  sameGrantedApp,
  deviceThingKey,
  deviceThingId,
  DeviceThingSchema,
  type DeviceFeature,
  type DeviceThing,
  type DeviceThingId,
  type AccessDecision,
  type DeviceId,
  type ResourceAccessLevel,
  type RuledDevice,
  deviceApprovalWidened,
  deviceThingDecision,
  isPhoneDisplayDefinitionId,
} from "@opensteer/core";
import {
  canonicalDesktopAppIdentity,
  computerAppIdentityKey,
  type DesktopAppIdentity,
  type IntegrationAccess,
} from "@opensteer/integration-core";
import { settleAccessAsks } from "./command-request-store.js";
import {
  computerDefinitions,
  lockDeviceAccess,
  lockDeviceSettlement,
} from "./device-access-lock.js";
import { isDeepStrictEqual } from "node:util";
import { sql, type Kysely, type Transaction, type Selectable } from "kysely";
import type { DatabaseSchema, DeviceRuleTable } from "./schema.js";
import { deviceOwnershipIn } from "./machine-ownership.js";
import { jsonValue } from "./store-primitives.js";
type Tx = Transaction<DatabaseSchema>;
export type ComputerRow = Selectable<DeviceRuleTable>;
export interface RemovedComputerApp {
  readonly app: ComputerRow["app"];
  readonly appKey: string | null;
  readonly connectionId: DeviceThingId;
  readonly deviceId: DeviceId;
  readonly definitionId: string;
}
export function thingKey(definition: string, app: DesktopAppIdentity | null): DeviceThing {
  return app
    ? deviceThingKey(app)
    : isPhoneDisplayDefinitionId(definition)
      ? "screen"
      : DeviceThingSchema.parse(definition);
}
export function deviceDefinition(thing: DeviceThing, platform: string | null) {
  return thing.startsWith("app:")
    ? "macos-app"
    : thing === "screen"
      ? platform === "ios"
        ? "iphone-screen"
        : "android-phone"
      : thing;
}
import {
  compileDevicePolicy,
  deviceAllowed,
  deviceRulesAfterPolicyEdit,
  deviceRulesFromPolicy,
  MachineAccessPolicyViewSchema,
  type MachineAccessPolicy,
  type StoredDevicePolicy,
} from "@opensteer/protocol";
export function devicePlugins(platform: string | null) {
  return computerDefinitions.filter(
    ({ config }) =>
      platform === "ios" && !config.kind && config.platforms.some((p) => p === platform),
  );
}

export function policyView(policy: StoredDevicePolicy): MachineAccessPolicy {
  return MachineAccessPolicyViewSchema.parse(policy);
}

export function deviceRules(policy: StoredDevicePolicy) {
  return policy.rules ?? deviceRulesFromPolicy(policy, false);
}
export function initialDevicePolicy(policy: MachineAccessPolicy, main = false) {
  return compileDevicePolicy({
    ...policy,
    main,
    off: policy.use === false,
    rules: deviceRulesFromPolicy(policy, false),
  });
}
/** A device's policy with "Let agents use" or its apps switched, as the person switching them would. */
export function editedDevicePolicy(
  stored: StoredDevicePolicy,
  edit: { readonly use?: boolean; readonly apps?: boolean },
) {
  const previous = deviceAllowed(stored);
  const edited = {
    ...policyView(stored),
    use: edit.use ?? previous.use,
    browser: previous.browser,
    apps: edit.apps ?? previous.apps,
    agents: previous.agents,
  };
  return compileDevicePolicy({
    ...edited,
    main: false,
    ...deviceRulesAfterPolicyEdit({ ...stored, rules: deviceRules(stored) }, edited),
  });
}
/** The level a phone's screen approval allows agents, or null when it allows nothing. */
export function phoneScreenAllowed(
  approval: Pick<ComputerRow, "rule" | "access"> | undefined,
): ResourceAccessLevel | null {
  return approval?.rule === "allow" ? (approval.access ?? "read") : null;
}
/**
 * Allowing a phone's screen turns its apps on with it: the screen is one of them. Only a write that
 * widens the screen's approval does, so lowering it or saving it again never turns apps back on.
 * The device's policy with apps on, or null when it stays as it is.
 */
export function phoneScreenLockstep(
  policy: StoredDevicePolicy,
  before: ResourceAccessLevel | null,
  after: ResourceAccessLevel | null,
) {
  return after !== null && deviceApprovalWidened(before, after) && !deviceAllowed(policy).apps
    ? editedDevicePolicy(policy, { apps: true })
    : null;
}
/**
 * What a device without its own app can hold: whether agents use it, its apps and its screen. The
 * rest ran on the app (its browser, files, tasks, local services), so it is off and stays off.
 */
export function selfLessDevicePolicy(policy: StoredDevicePolicy) {
  const { files: _files, ...rules } = deviceRules(policy);
  return compileDevicePolicy({
    main: false,
    off: policy.use === false,
    shares: [],
    rules: {
      ...rules,
      ...(rules.preset === "allow" ? { files: "ask" as const } : {}),
      kept: { browser: false, runTasks: false, forwarding: false },
    },
    keepAwakeWhilePluggedIn: policy.keepAwakeWhilePluggedIn,
  });
}
export function ruledDevice(policy: StoredDevicePolicy) {
  return { off: policy.use === false, rules: deviceRules(policy) };
}
/** The definition of an app, or of what a phone has of its own. */
export function thingDefinitionId(
  target: { kind: "app" } | { kind: DeviceFeature },
  platform: string | null,
) {
  if (target.kind === "app") return "macos-app";
  return deviceDefinition(target.kind, platform);
}
/** Whether a device of this platform has such a thing of its own. */
export function hasFeature(platform: string | null, feature: DeviceFeature) {
  return platform === "ios" || (platform === "android" && feature === "screen");
}
/** Only a Mac's apps can all be allowed at once. Elsewhere agents use the person's own pointer. */
export function allowsAllApps(platform: string | null) {
  return platform === "macos";
}
export function thingDecision(
  device: RuledDevice,
  platform: string | null,
  definitionId: string,
  own: AccessDecision | null,
) {
  return deviceThingDecision(
    device,
    isPhoneDisplayDefinitionId(definitionId)
      ? "shared-input"
      : definitionId !== "macos-app"
        ? "plugin"
        : allowsAllApps(platform)
          ? "app"
          : "shared-input",
    own,
  );
}
export interface ThingEdit {
  definitionId: string;
  app: DesktopAppIdentity | null;
  rule: AccessDecision | null;
  access: IntegrationAccess;
  names: string[] | null;
}
/** A row's saved rule as an edit. Reset clears every choice it counts, a limit on tools included. */

export function savedThingEdit(
  row: ComputerRow,
  platform: string | null,
  reset = false,
): ThingEdit {
  return {
    definitionId: deviceDefinition(row.thing, platform),
    app: row.app,
    access: reset ? "read-write" : row.access,
    rule: reset ? null : row.rule,
    names: reset ? null : row.tools,
  };
}
export async function computerRows(db: Kysely<DatabaseSchema>, deviceId: DeviceId) {
  return db
    .selectFrom("deviceRules")
    .selectAll()
    .where("deviceId", "=", deviceId)
    .orderBy("thing")
    .execute();
}
export async function removeDeviceRules(
  tx: Tx,
  deviceIds: readonly DeviceId[],
  thing?: DeviceThing,
) {
  if (!deviceIds.length) return [];
  await tx
    .selectFrom("deviceRules")
    .select("thing")
    .where("deviceId", "in", deviceIds)
    .$if(!!thing, (q) => q.where("thing", "=", thing!))
    .orderBy("deviceId")
    .orderBy("thing")
    // FOR UPDATE: removal deletes the choices.
    .forUpdate()
    .execute();
  const rows = await tx
    .deleteFrom("deviceRules")
    .where("deviceId", "in", deviceIds)
    .$if(!!thing, (q) => q.where("thing", "=", thing!))
    .returning(["deviceId", "thing"])
    .execute();
  if (rows.length)
    await tx
      .updateTable("devices")
      .set({ accessPolicyRevision: sql`access_policy_revision+1`, updatedAt: new Date() })
      .where(
        "id",
        "in",
        rows.map((r) => r.deviceId),
      )
      .execute();
  return rows.map((r) => deviceThingId(r.deviceId, r.thing));
}

export async function compileDeviceAccess(
  tx: Tx,
  deviceId: DeviceId,
  input: {
    policy?: StoredDevicePolicy;
    edits?: readonly ThingEdit[];
    reset?: boolean;
    requestId?: string;
    forceRevision?: boolean;
  } = {},
) {
  await lockDeviceAccess(tx, [deviceId]);
  const device = await tx
    .selectFrom("devices")
    .selectAll()
    .where("id", "=", deviceId)
    .executeTakeFirstOrThrow();
  const saved = input.policy ?? device.accessPolicy;
  const policy = compileDevicePolicy({
    ...saved,
    main: device.kind === "home",
    off: saved.use === false || device.removedAt !== null,
    rules: deviceRules(saved),
  });
  const changed =
    !isDeepStrictEqual(policy, device.accessPolicy) ||
    input.forceRevision ||
    input.edits?.length ||
    input.reset;
  if (changed)
    await tx
      .updateTable("devices")
      .set({
        accessPolicy: jsonValue(policy),
        accessPolicyRevision: sql`access_policy_revision+1`,
        updatedAt: new Date(),
      })
      .where("id", "=", deviceId)
      .execute();
  const revision = device.accessPolicyRevision + (changed ? 1 : 0);
  const narrowed: RemovedComputerApp[] = [];
  if (!changed) return { policy, revision, narrowed, resetPlugins: [] };
  const rows = await computerRows(tx, deviceId);
  const edits = new Map(input.edits?.map((e) => [thingKey(e.definitionId, e.app), e]));
  for (const row of rows) {
    const edit = edits.get(row.thing) ?? savedThingEdit(row, device.platform, input.reset);
    if (
      thingDecision(
        ruledDevice(device.accessPolicy),
        device.platform,
        edit.definitionId,
        row.rule,
      ) === "allow" &&
      (thingDecision(ruledDevice(policy), device.platform, edit.definitionId, edit.rule) !==
        "allow" ||
        (row.access === "read-write" && edit.access === "read") ||
        (edit.names && (!row.tools || row.tools.some((n) => !edit.names!.includes(n)))) ||
        (row.app && !sameGrantedApp(row.app, edit.app)))
    ) {
      narrowed.push({
        connectionId: deviceThingId(deviceId, row.thing),
        deviceId,
        definitionId: edit.definitionId,
        app: row.app,
        appKey: row.app ? computerAppIdentityKey(row.app) : null,
      });
    }
  }
  if (input.reset) await tx.deleteFrom("deviceRules").where("deviceId", "=", deviceId).execute();
  for (const [thing, edit] of edits) {
    if (edit.rule === null && edit.access === "read-write" && edit.names === null) {
      await tx
        .deleteFrom("deviceRules")
        .where("deviceId", "=", deviceId)
        .where("thing", "=", thing)
        .execute();
      continue;
    }
    const values = {
      app: edit.app ? jsonValue(canonicalDesktopAppIdentity(edit.app)) : null,
      rule: edit.rule,
      access: edit.access,
      tools: edit.names,
      updatedAt: new Date(),
    };
    await tx
      .insertInto("deviceRules")
      .values({ deviceId, thing, ...values })
      .onConflict((c) => c.columns(["deviceId", "thing"]).doUpdateSet(values))
      .execute();
  }
  const resetPlugins = await lockDeviceSettlement(tx, [deviceId], input.reset);
  if (resetPlugins.length)
    await tx
      .updateTable("pluginServers")
      .set({ accessRule: null, accessLevel: null, accessTools: null, updatedAt: new Date() })
      .where(
        "installationId",
        "in",
        resetPlugins.map((row) => row.installationId),
      )
      .execute();
  const owner = (await deviceOwnershipIn(tx, deviceId))?.effectiveOwner;
  if (owner) await settleAccessAsks(tx, owner, { deviceId });
  if (resetPlugins.length) {
    const ids = resetPlugins.map((row) => row.pluginId);
    await tx
      .selectFrom("pluginAgentSettings")
      .select("pluginId")
      .where("pluginId", "in", ids)
      .orderBy("pluginId")
      .forNoKeyUpdate()
      .execute();
    await tx
      .updateTable("pluginAgentSettings")
      .set({ revision: sql`revision+1` })
      .where("pluginId", "in", ids)
      .execute();
  }
  return { policy, revision, narrowed, resetPlugins };
}
