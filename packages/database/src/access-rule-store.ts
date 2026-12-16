import { deviceTasksChanged } from "./device-tasks-changed.js";
import { accessSubject } from "./access-target.js";
import {
  writeIntegrationGrantInTransaction,
  type CreateIntegrationGrantInput,
} from "./integration-grant-write.js";
import { isDeepStrictEqual } from "node:util";
import {
  OpensteerError,
  accessRuleWidens,
  deviceReachRule,
  toolScopeOf,
  toolScopeWithin,
  type AccessDecision,
  type UserId,
} from "@opensteer/core";
import { computerAppIdentityKey, computerAppIdentitiesEqual } from "@opensteer/integration-core";
import {
  compileDevicePolicy,
  deviceAccess,
  machineAccessWidens,
  MachineAccessPolicySchema,
  type AccessChange,
  type AccessSetCommand,
  type AccessSetResult,
  type StoredDevicePolicy,
} from "@opensteer/protocol";
import type { Kysely, Transaction } from "kysely";
import type { DatabaseSchema } from "./schema.js";
import { administrationCommand, type CommandIdentity } from "./administration-command.js";
import { commitPersonalMutation } from "./personal-mutation.js";
import { deviceOwnershipIn } from "./machine-ownership.js";
import {
  compileDeviceAccess,
  computerRows,
  deviceRules,
  devicePlugins,
  thingDecision,
  policyView,
  ruledDevice,
  type ComputerRow,
  type ThingEdit,
} from "./device-access-compiler.js";
import { storedComputerApp } from "./computer-connection-writes.js";
import { fulfillDeviceAccessRequestsInTransaction } from "./request-store.js";
import { setPluginRule, type PluginRuleEffect } from "./plugin-rule-store.js";

type Tx = Transaction<DatabaseSchema>;
export interface DeviceAccessEffects {
  before: StoredDevicePolicy;
  after: StoredDevicePolicy;
  narrowed: readonly import("./integration-platform-stores.js").RemovedComputerApp[];
}
export interface AccessWriter {
  readonly ownerUserId: UserId;
  readonly identity: CommandIdentity;
  readonly widens?: ((tx: Tx) => Promise<void>) | undefined;
}

const rank = { refuse: 0, selected: 1, ask: 2, allow: 3 };
export function policyWidens(before: StoredDevicePolicy, after: StoredDevicePolicy) {
  const a = deviceRules(before),
    b = deviceRules(after);
  return (
    machineAccessWidens(before, after) ||
    rank[b.preset] > rank[a.preset] ||
    (["apps", "files"] as const).some((k) => rank[b[k] ?? b.preset] > rank[a[k] ?? a.preset]) ||
    (["runTasks", "forwarding", "browser"] as const).some((k) => b.kept[k] && !a.kept[k])
  );
}

function thingWidens(
  before: StoredDevicePolicy,
  after: StoredDevicePolicy,
  platform: string | null,
  current: ComputerRow | undefined,
  edit: ThingEdit,
) {
  const oldTools = toolScopeOf(current?.computerAccess ?? "read-write", current?.computerTools);
  const tools = toolScopeOf(edit.access, edit.names);
  if (
    !toolScopeWithin(tools, oldTools) ||
    (current?.computerAccess === "read" && edit.access === "read-write")
  )
    return true;
  if (current && edit.app && !computerAppIdentitiesEqual(current.computerApp, edit.app))
    return true;
  const previous = current?.computerRule ?? null;
  if (edit.rule && previous && rank[edit.rule] > rank[previous]) return true;
  if (edit.rule === "allow" && previous === null) return true;
  // Even when off, a later switch-on must not reveal an unreviewed approval.
  for (const on of [false, true]) {
    const decision = (p: StoredDevicePolicy, own: AccessDecision | null) => {
      const d = ruledDevice(p);
      return thingDecision(
        on
          ? {
              off: false,
              rules: { ...d.rules, ...(d.rules.apps === "refuse" ? { apps: "ask" as const } : {}) },
            }
          : d,
        platform,
        edit.definitionId,
        own,
      );
    };
    if (
      accessRuleWidens(
        { decision: decision(before, previous), tools: oldTools },
        { decision: decision(after, edit.rule), tools },
      )
    )
      return true;
  }
  return false;
}
export function accessDeviceId(change: AccessChange) {
  return change.kind === "plugin"
    ? change.source.kind === "device"
      ? change.source.deviceId
      : null
    : change.deviceId;
}
function invalid(message: string): never {
  throw new OpensteerError({ code: "bad_request", message });
}

export async function setAccessRule(
  database: Kysely<DatabaseSchema>,
  command: AccessSetCommand,
  writer: AccessWriter,
) {
  const { identity, ownerUserId } = writer;
  return commitPersonalMutation(database, async (tx, mutation) => {
    const savedEffects: { current: DeviceAccessEffects | null; plugin: PluginRuleEffect | null } = {
      current: null,
      plugin: null,
    };
    const result = await administrationCommand<AccessSetResult>(tx, identity, async () => {
      const change = command.change;
      const deviceId = accessDeviceId(change);
      if (!deviceId)
        return setPluginRule(tx, command, {
          ...writer,
          pluginChanged: (effect) => (savedEffects.plugin = effect),
        });
      const device = await tx
        .selectFrom("devices")
        .selectAll()
        .where("id", "=", deviceId)
        .where("removedAt", "is", null)
        .forNoKeyUpdate()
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
      const main = device.kind === "home";
      const before = device.accessPolicy;
      const rules = structuredClone(deviceRules(before));
      const rows = await computerRows(tx, deviceId);
      const edits: ThingEdit[] = [];
      let off = before.use === false;
      let shares = before.shares;
      let decision: AccessSetResult["decision"];
      let wider = false;
      const reset = change.kind === "device" && change.reset === true;
      switch (change.kind) {
        case "device":
          if (main && change.access === "none") invalid("Agents always use the main computer.");
          off = change.access === "none";
          if (change.access !== "none") rules.preset = change.access;
          if (reset) {
            delete rules.apps;
            if (!main) delete rules.files;
            shares = main ? shares : [];
          }
          // Main's inbound SSH policy cannot be opened by a preset.
          if (main && !rules.files) rules.files = deviceRules(before).preset;
          if (device.kind === "phone" || device.kind === "agent-phone") rules.files = "refuse";
          decision = off ? "refuse" : rules.preset;
          break;
        case "apps":
        case "files":
          if (change.kind === "files") {
            if (main || device.kind === "phone" || device.kind === "agent-phone")
              invalid("Files cannot be changed on this device.");
            shares = change.folders ?? shares;
            if (change.runTasks !== undefined) rules.kept.runTasks = change.runTasks;
          } else if (device.kind === "phone" || device.kind === "agent-phone")
            invalid("Choose this phone’s screen.");
          else if (change.rule === "allow" && device.platform !== "macos")
            invalid("Allow each app separately on this device.");
          if (change.rule === null) delete rules[change.kind];
          else rules[change.kind] = change.rule;
          decision = deviceReachRule({ off, rules }, change.kind);
          break;
        case "plugin":
        case "screen":
        case "app": {
          if (
            change.kind === "screen" &&
            device.platform !== "android" &&
            device.platform !== "ios"
          )
            invalid("This device has no phone screen.");
          if (
            change.kind === "plugin" &&
            !devicePlugins(device.platform).some((d) => d.id === change.pluginId)
          )
            invalid("This plugin is unavailable on this device.");
          const app = change.kind === "app" ? change.app : null;
          if (app && ("platform" in app ? app.platform : "macos") !== device.platform)
            invalid("This app belongs to another platform.");
          const definitionId =
            change.kind === "plugin"
              ? change.pluginId
              : change.kind === "screen"
                ? device.platform === "ios"
                  ? "iphone-screen"
                  : "android-phone"
                : "macos-app";
          const current = rows.find(
            (r) =>
              r.integrationDefinitionId === definitionId &&
              r.computerAppKey === (app ? computerAppIdentityKey(app) : null),
          );
          const rule = change.rule === undefined ? (current?.computerRule ?? null) : change.rule;
          const scope = change.kind === "plugin" ? change.tools : undefined;
          const edit = {
            definitionId,
            app,
            rule,
            access: scope
              ? scope.kind === "readOnly"
                ? ("read" as const)
                : ("read-write" as const)
              : (current?.computerAccess ?? "read-write"),
            names: scope
              ? scope.kind === "selected"
                ? scope.names
                : null
              : (current?.computerTools ?? null),
          };
          wider = thingWidens(before, before, device.platform, current, edit);
          edits.push(edit);
          decision = thingDecision({ off, rules }, device.platform, definitionId, rule);
          break;
        }
      }
      const policy = compileDevicePolicy({ ...before, off, main, shares, rules });
      MachineAccessPolicySchema.parse(policyView(policy));
      wider ||=
        policyWidens(before, policy) ||
        rows.some((row) =>
          thingWidens(before, policy, device.platform, row, {
            definitionId: row.integrationDefinitionId!,
            app: storedComputerApp(row),
            access: reset ? "read-write" : (row.computerAccess ?? "read"),
            rule: reset ? null : row.computerRule,
            names: reset ? null : row.computerTools,
          }),
        );
      await identity.face?.(tx, { face: wider ? "approve" : "narrow" });
      if (wider) await writer.widens?.(tx);
      const saved = await compileDeviceAccess(tx, deviceId, {
        policy,
        edits,
        reset,
        requestId: command.idempotencyKey,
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
      if (!isDeepStrictEqual(before, saved.policy))
        await fulfillDeviceAccessRequestsInTransaction(tx, deviceId, saved.policy);
      return { type: command.type, outcome: "saved", decision, revision: String(saved.revision) };
    });
    // Nothing to act on when the command was a replay or a conflict.
    return { result, effects: savedEffects.current, plugin: savedEffects.plugin };
  });
}

/** Old clients remove authority. Clearing an exception under Allow would do the opposite. */
export async function narrowComputerRule(tx: Tx, row: ComputerRow) {
  if (!row.deviceId || !row.integrationDefinitionId) return;
  const d = await tx
    .selectFrom("devices")
    .select(["accessPolicy", "platform"])
    .where("id", "=", row.deviceId)
    .forNoKeyUpdate()
    .executeTakeFirstOrThrow();
  const rules = deviceRules(d.accessPolicy);
  const inherited = thingDecision(
    { off: false, rules },
    d.platform,
    row.integrationDefinitionId,
    null,
  );
  const rule =
    row.computerRule === "refuse" || inherited === "allow" || rules.preset === "allow"
      ? "refuse"
      : null;
  await compileDeviceAccess(tx, row.deviceId, {
    edits: [
      {
        definitionId: row.integrationDefinitionId,
        app: storedComputerApp(row),
        access: row.computerAccess ?? "read",
        rule,
        names: row.computerTools,
      },
    ],
  });
}

export async function editComputerGrant(tx: Tx, input: CreateIntegrationGrantInput) {
  const id = input.connectionId;
  if (!id) invalid("Choose a connection.");
  const named = await tx
    .selectFrom("integrationConnections")
    .select("deviceId")
    .where("id", "=", id)
    .where("ownerUserId", "=", input.ownerUserId)
    .executeTakeFirst();
  if (!named?.deviceId)
    throw new OpensteerError({
      code: "forbidden",
      message: "The selected integration connection is unavailable",
    });
  await tx
    .selectFrom("devices")
    .select("id")
    .where("id", "=", named.deviceId)
    .forNoKeyUpdate()
    .executeTakeFirstOrThrow();
  const row = await tx
    .selectFrom("integrationConnections")
    .selectAll()
    .where("id", "=", id)
    .where("deviceId", "=", named.deviceId)
    .where("status", "=", "connected")
    .forNoKeyUpdate()
    .executeTakeFirst();
  if (!row?.integrationDefinitionId)
    throw new OpensteerError({
      code: "forbidden",
      message: "The selected integration connection is unavailable",
    });
  if (input.access !== row.computerAccess) {
    if (input.access === "read-write") await input.widens?.(tx);
    await compileDeviceAccess(tx, named.deviceId, {
      edits: [
        {
          definitionId: row.integrationDefinitionId,
          app: storedComputerApp(row),
          rule: row.computerRule,
          access: input.access,
          names: row.computerTools,
        },
      ],
    });
  }
  return writeIntegrationGrantInTransaction(tx, input);
}

/** First use under Allow all materialises only a following row. Never set an exception. */
export async function materializeAllowedApp(
  database: Kysely<DatabaseSchema>,
  owner: UserId,
  target: Extract<AccessChange, { kind: "app" }>,
) {
  return commitPersonalMutation(database, async (tx) => {
    const current = await accessSubject(tx, owner, target, true);
    if (current?.rule.decision !== "allow")
      throw new OpensteerError({ code: "forbidden", message: "App access changed." });
    if (!current.row)
      await compileDeviceAccess(tx, target.deviceId, {
        edits: [
          {
            definitionId: "macos-app",
            app: target.app,
            access: "read-write",
            names: null,
            rule: null,
          },
        ],
      });
  });
}
