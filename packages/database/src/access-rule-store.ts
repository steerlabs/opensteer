import { deviceTasksChanged } from "./device-tasks-changed.js";
import { lockDeviceAccess } from "./device-access-lock.js";
import { accessDeviceId, agentsReached } from "./access-target.js";
import {
  OpensteerError,
  raisedBeforeEffect,
  accessRuleWidens,
  deviceFeatures,
  deviceReachRule,
  toolScopeOf,
  toolScopeWithin,
  type AccessRule,
  type DeviceFeature,
  type UserId,
} from "@opensteer/core";
import { computerAppIdentitiesEqual } from "@opensteer/integration-core";
import {
  accessChangeTarget,
  compileDevicePolicy,
  deviceAccess,
  machineAccessWidens,
  MachineAccessPolicySchema,
  type AccessChange,
  type AccessSetCommand,
  type AccessSetResult,
  type AccessTarget,
  type StoredDevicePolicy,
} from "@opensteer/protocol";
import type { Kysely, Selectable } from "kysely";
import type { DatabaseSchema } from "./schema.js";
import { administrationCommand, type CommandIdentity } from "./administration-command.js";
import { commitPersonalMutation } from "./personal-mutation.js";
import { deviceOwnershipIn } from "./machine-ownership.js";
import {
  allowsAllApps,
  compileDeviceAccess,
  computerRows,
  deviceRules,
  hasFeature,
  phoneScreenAllowed,
  phoneScreenLockstep,
  thingDecision,
  thingDefinitionId,
  thingKey,
  policyView,
  ruledDevice,
  savedThingEdit,
  type ComputerRow,
  type ThingEdit,
} from "./device-access-compiler.js";
import { comparedDigest } from "./store-primitives.js";
import {
  copyChoice,
  copyStanding,
  devicePluginRules,
  pluginRuleChange,
  setPluginRule,
  standing,
  type AccessRuleChange,
  type AccessStanding,
  type InstallationRule,
  type PluginRuleEffect,
  type RuleEffect,
} from "./plugin-rule-store.js";

export interface DeviceAccessEffects {
  before: StoredDevicePolicy;
  after: StoredDevicePolicy;
  narrowed: readonly import("./device-access-compiler.js").RemovedComputerApp[];
}
export interface AccessWriter {
  readonly ownerUserId: UserId;
  readonly identity: CommandIdentity;
  /** What the person read and said yes to (`AccessRuleChange`). It saves nothing over another. */
  readonly compared?: string | undefined;
}

const rank = { refuse: 0, selected: 1, ask: 2, allow: 3 };
function policyWidens(before: StoredDevicePolicy, after: StoredDevicePolicy) {
  const a = deviceRules(before),
    b = deviceRules(after);
  return (
    machineAccessWidens(before, after) ||
    rank[b.preset] > rank[a.preset] ||
    (["apps", "files"] as const).some((k) => rank[b[k] ?? b.preset] > rank[a[k] ?? a.preset]) ||
    (["runTasks", "forwarding", "browser"] as const).some((k) => b.kept[k] && !a.kept[k])
  );
}

/** What agents may do with one thing: as its device stands, or as they could once it is turned on. */
function thingRule(
  policy: StoredDevicePolicy,
  platform: string | null,
  thing: ThingEdit,
  on = false,
): AccessRule {
  const device = ruledDevice(policy);
  const { rules } = device;
  return {
    decision: thingDecision(
      on
        ? {
            off: false,
            rules: { ...rules, ...(rules.apps === "refuse" ? { apps: "ask" as const } : {}) },
          }
        : device,
      platform,
      thing.definitionId,
      thing.rule,
    ),
    tools: toolScopeOf(thing.access, thing.names),
  };
}

function thingWidens(
  before: StoredDevicePolicy,
  after: StoredDevicePolicy,
  platform: string | null,
  current: ThingEdit,
  edit: ThingEdit,
) {
  if (
    !toolScopeWithin(
      toolScopeOf(edit.access, edit.names),
      toolScopeOf(current.access, current.names),
    ) ||
    (current.access === "read" && edit.access === "read-write")
  )
    return true;
  if (edit.app && !computerAppIdentitiesEqual(current.app, edit.app)) return true;
  if (edit.rule && current.rule && rank[edit.rule] > rank[current.rule]) return true;
  if (edit.rule === "allow" && current.rule === null) return true;
  // Even when off, a later switch-on must not reveal an unreviewed approval.
  return [false, true].some((on) =>
    accessRuleWidens(
      thingRule(before, platform, current, on),
      thingRule(after, platform, edit, on),
    ),
  );
}
function invalid(message: string): never {
  throw raisedBeforeEffect(new OpensteerError({ code: "bad_request", message }));
}

type DeviceChange = Exclude<AccessChange, { kind: "plugin" }>;
type Device = Selectable<DatabaseSchema["devices"]>;
type DeviceThingTarget = Extract<AccessTarget, { kind: "app" | DeviceFeature }>;

/** What a change makes of a device and what is on it, and what that gives agents. No writes. */
function deviceEdit(
  device: Pick<Device, "accessPolicy" | "kind" | "platform">,
  rows: readonly ComputerRow[],
  change: DeviceChange,
) {
  const { accessPolicy: before, platform } = device;
  const main = device.kind === "home";
  const phone = device.kind === "phone" || device.kind === "agent-phone";
  let rules = structuredClone(deviceRules(before));
  let off = before.use === false;
  let shares = before.shares;
  let decision: AccessSetResult["decision"];
  let edited: readonly [now: ThingEdit, next: ThingEdit] | undefined;
  const reset = change.kind === "device" && change.reset === true;
  switch (change.kind) {
    case "device":
      if (main && change.access === "none")
        invalid("Agents can always use the computer they run on.");
      off = change.access === "none";
      if (change.access !== "none") rules.preset = change.access;
      if (reset) {
        // Its browser has no setting of its own, so this is what turns it on again.
        if (!off) rules.kept.browser = true;
        delete rules.apps;
        if (!main) delete rules.files;
        shares = main ? shares : [];
      }
      // Main's inbound SSH policy cannot be opened by a preset.
      if (main && !rules.files) rules.files = deviceRules(before).preset;
      if (phone) rules.files = "refuse";
      decision = off ? "refuse" : rules.preset;
      break;
    case "apps":
    case "files":
      if (change.kind === "files") {
        if (main || phone) invalid("Files cannot be changed on this device.");
        shares = change.folders ?? shares;
        if (change.runTasks !== undefined) rules.kept.runTasks = change.runTasks;
      } else if (phone) invalid("Choose this phone’s screen.");
      else if (change.rule === "allow" && !allowsAllApps(platform))
        invalid("Allow each app separately on this device.");
      if (change.rule === null) delete rules[change.kind];
      else rules[change.kind] = change.rule;
      decision = deviceReachRule({ off, rules }, change.kind);
      break;
    default: {
      if (change.kind !== "app" && !hasFeature(platform, change.kind))
        invalid("This device has no such thing to share.");
      const app = change.kind === "app" ? change.app : null;
      if (app && ("platform" in app ? app.platform : "macos") !== platform)
        invalid("This app belongs to another platform.");
      const definitionId = thingDefinitionId(change, platform);
      const row = rows.find((r) => r.thing === thingKey(definitionId, app));
      const current: ThingEdit = row
        ? savedThingEdit(row, platform)
        : { definitionId, app, rule: null, access: "read-write", names: null };
      const scope = change.kind === "app" ? undefined : change.tools;
      const edit: ThingEdit = {
        definitionId,
        app,
        rule: change.rule === undefined ? current.rule : change.rule,
        access: scope ? (scope.kind === "readOnly" ? "read" : "read-write") : current.access,
        names: scope ? (scope.kind === "selected" ? scope.names : null) : current.names,
      };
      edited = [current, edit];
      const lockstep =
        change.kind === "screen" &&
        phoneScreenLockstep(
          before,
          phoneScreenAllowed(row),
          edit.rule === "allow" ? edit.access : null,
        );
      if (lockstep) rules = structuredClone(deviceRules(lockstep));
      decision = thingDecision({ off, rules }, platform, definitionId, edit.rule);
      break;
    }
  }
  const policy = compileDevicePolicy({ ...before, off, main, shares, rules });
  MachineAccessPolicySchema.parse(policyView(policy));
  const things = rows.map(
    (row) => [savedThingEdit(row, platform), savedThingEdit(row, platform, reset)] as const,
  );
  const wider =
    (edited !== undefined && thingWidens(before, before, platform, ...edited)) ||
    policyWidens(before, policy) ||
    things.some((thing) => thingWidens(before, policy, platform, ...thing));
  const key = (thing: ThingEdit) => thingKey(thing.definitionId, thing.app);
  return {
    policy,
    edits: edited ? [edited[1]] : [],
    /** Each thing that has a choice, or gets one: as it is, and as it would be. */
    things: edited ? [...things.filter(([now]) => key(now) !== key(edited![1])), edited] : things,
    reset,
    decision,
    gives: wider,
  };
}

/** Whether clearing the choices for single plugins on a device gives agents more of any. */
function clearingGives(cleared: readonly InstallationRule[], policy: StoredDevicePolicy) {
  const { preset } = deviceRules(policy);
  return cleared.some(
    (row) =>
      row.accessRule === "refuse" ||
      (row.accessRule === "ask" && preset === "allow") ||
      row.accessLevel === "read" ||
      row.accessTools !== null,
  );
}

const everyTool = { accessRule: null, accessLevel: null, accessTools: null } as const;

/** What agents may do with a device and everything on it. */
function deviceStandings(
  { id: deviceId, kind, platform }: Pick<Device, "id" | "kind" | "platform">,
  policy: StoredDevicePolicy,
  things: readonly ThingEdit[],
  plugins: Awaited<ReturnType<typeof devicePluginRules>>,
): AccessStanding[] {
  const ruled = ruledDevice(policy);
  const can = deviceAccess(policy);
  const apps = deviceReachRule(ruled, "apps");
  const files = deviceReachRule(ruled, "files");
  const allowed = (is: boolean) => (is ? "allow" : "refuse");
  const own = (target: DeviceThingTarget) => {
    const definition = thingDefinitionId(target, platform);
    const app = target.kind === "app" ? target.app : null;
    const thing = things.find((t) => thingKey(t.definitionId, t.app) === thingKey(definition, app));
    return standing(
      target,
      thingDecision(ruled, platform, definition, thing?.rule ?? null),
      toolScopeOf(thing?.access ?? "read-write", thing?.names),
    );
  };
  return [
    ...(kind === "phone" || kind === "agent-phone"
      ? []
      : [
          // Elsewhere than on a Mac each app is still asked about.
          standing(
            { kind: "apps", deviceId },
            apps === "allow" && !allowsAllApps(platform) ? "ask" : apps,
          ),
          {
            ...standing({ kind: "files", deviceId }, files),
            folders: files === "selected" ? policy.shares : [],
          },
          standing({ kind: "tasks", deviceId }, allowed(can.agents)),
          standing({ kind: "browser", deviceId }, allowed(can.browser)),
        ]),
    ...deviceFeatures
      .filter((feature) => hasFeature(platform, feature))
      .map((feature) => own({ kind: feature, deviceId })),
    ...things.flatMap(({ app }) => (app ? [own({ kind: "app", deviceId, app })] : [])),
    ...plugins.map(({ copy, rules }) =>
      copyStanding(rules, { ...copy, accessPolicy: policy }, deviceId),
    ),
  ];
}

/** Comparisons treat an invalid edit as absent. A proposal must explain the refusal before asking. */
export async function accessRuleChange(
  database: Kysely<DatabaseSchema>,
  ownerUserId: UserId,
  change: AccessChange,
  purpose: "compare" | "propose" = "compare",
): Promise<AccessRuleChange | null> {
  const effect = await (change.kind === "plugin"
    ? pluginRuleChange(database, ownerUserId, change)
    : deviceRuleChange(database, ownerUserId, change, purpose));
  if (!effect) return null;
  const { saved, ...does } = effect;
  const agents = await agentsReached(database, ownerUserId, accessChangeTarget(change), does);
  const { after, before } = does;
  const ids = agents.map(({ id }) => id).sort();
  return { ...does, agents, compared: comparedDigest([saved, before, after, ids]) };
}

async function deviceRuleChange(
  database: Kysely<DatabaseSchema>,
  ownerUserId: UserId,
  change: DeviceChange,
  purpose: "compare" | "propose",
): Promise<RuleEffect | null> {
  const { deviceId } = change;
  const device = await database
    .selectFrom("devices")
    .select(["id", "accessPolicy", "accessPolicyRevision", "kind", "platform"])
    .where("id", "=", deviceId)
    .where("removedAt", "is", null)
    .executeTakeFirst();
  if (!device || (await deviceOwnershipIn(database, deviceId))?.effectiveOwner !== ownerUserId)
    return null;
  const rows = await computerRows(database, deviceId);
  let edit: ReturnType<typeof deviceEdit>;
  try {
    edit = deviceEdit(device, rows, change);
  } catch (error) {
    if (purpose === "propose") throw error;
    return null;
  }
  const { gives, policy, reset, things } = edit;
  const { accessPolicy, accessPolicyRevision: revision } = device;
  const plugins = await devicePluginRules(database, ownerUserId, deviceId);
  const copies = plugins.map(({ copy }) => copy);
  return {
    gives: gives || (reset && clearingGives(copies, policy)),
    before: deviceStandings(
      device,
      accessPolicy,
      things.map(([now]) => now),
      plugins,
    ),
    after: deviceStandings(
      device,
      policy,
      things.map(([, next]) => next),
      reset
        ? plugins.map(({ copy, rules }) => ({ copy: { ...copy, ...everyTool }, rules }))
        : plugins,
    ),
    revision: String(revision),
    // Without what is saved beside these and gives agents nothing, such as keeping a Mac awake.
    saved: [
      accessPolicy.use === false,
      accessPolicy.shares,
      deviceRules(accessPolicy),
      rows.map(({ access, app, rule, thing, tools }) => [thing, app, rule, access, tools]),
      copies.map(copyChoice),
    ],
  };
}

export async function setAccessRule(
  database: Kysely<DatabaseSchema>,
  command: AccessSetCommand,
  writer: AccessWriter,
) {
  const { compared, identity, ownerUserId } = writer;
  return commitPersonalMutation(database, async (tx, mutation) => {
    const savedEffects: { current: DeviceAccessEffects | null; plugin: PluginRuleEffect | null } = {
      current: null,
      plugin: null,
    };
    const result = await administrationCommand<AccessSetResult>(tx, identity, async () => {
      const change = command.change;
      if (
        compared !== undefined &&
        (await accessRuleChange(tx, ownerUserId, change))?.compared !== compared
      ) {
        await identity.face?.(tx, { face: "narrow" });
        return { type: command.type, outcome: "conflict", decision: null, revision: null };
      }
      const deviceId = accessDeviceId(change);
      if (!deviceId || change.kind === "plugin")
        return setPluginRule(tx, command, {
          ...writer,
          pluginChanged: (effect) => (savedEffects.plugin = effect),
        });
      await lockDeviceAccess(tx, [deviceId]);
      const device = await tx
        .selectFrom("devices")
        .selectAll()
        .where("id", "=", deviceId)
        .where("removedAt", "is", null)
        .executeTakeFirst();
      if (!device || (await deviceOwnershipIn(tx, deviceId))?.effectiveOwner !== ownerUserId)
        throw new OpensteerError({ code: "not_found", message: "Device not found." });
      if (
        command.expectedRevision !== undefined &&
        command.expectedRevision !== String(device.accessPolicyRevision)
      ) {
        await identity.face?.(tx, { face: "narrow" });
        return { type: command.type, outcome: "conflict", decision: null, revision: null };
      }
      const before = device.accessPolicy;
      const rows = await computerRows(tx, deviceId);
      const { decision, edits, gives, policy, reset } = deviceEdit(device, rows, change);
      const saved = await compileDeviceAccess(tx, deviceId, {
        policy,
        edits,
        reset,
        requestId: command.idempotencyKey,
      });
      if (saved.resetPlugins.length) mutation.bumpResource("plugin");
      await identity.face?.(tx, {
        face: gives || clearingGives(saved.resetPlugins, policy) ? "approve" : "narrow",
      });
      savedEffects.current = { before, after: saved.policy, narrowed: saved.narrowed };
      mutation.bumpResource("machine");
      const a = deviceAccess(before),
        b = deviceAccess(saved.policy);
      if (a.agents !== b.agents) await deviceTasksChanged(tx, mutation, deviceId);
      if (a.browser !== b.browser) {
        mutation.bumpResource("browser-availability");
        mutation.bumpResource("browser-placement");
      }
      return { type: command.type, outcome: "saved", decision, revision: String(saved.revision) };
    });
    // Nothing to act on when the command was a replay or a conflict.
    return { result, effects: savedEffects.current, plugin: savedEffects.plugin };
  });
}
