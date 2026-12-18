import { settleAccessAsks } from "./command-request-store.js";
import {
  computerDefinitions,
  lockDeviceAccess,
  lockDeviceSettlement,
} from "./device-access-lock.js";
import { outsideName } from "@opensteer/shared/outsideName";
import { isDeepStrictEqual } from "node:util";
import {
  OpensteerError,
  type UserId,
  deviceApprovalWidened,
  deviceThingDecision,
  isPhoneDisplayDefinitionId,
  type DeviceId,
  type ResourceAccessLevel,
  type AccessDecision,
  type RuledDevice,
} from "@opensteer/core";
import {
  computerAppTools,
  computerOperationTools,
} from "@opensteer/integration-core/computer-app-tools";
import { integrationDefinitionDigest } from "@opensteer/integration-core/digest";
import {
  canonicalDesktopAppIdentity,
  computerAppIdentityKey,
  createIntegrationId,
  integrationDefinitionSummary,
  type ComputerAppDefinition,
  type IntegrationInstallation,
  type IntegrationAccess,
  type IntegrationConnectionId,
  type DesktopAppIdentity,
} from "@opensteer/integration-core";
import {
  compileDevicePolicy,
  deviceAllowed,
  deviceRulesAfterPolicyEdit,
  deviceRulesFromPolicy,
  MachineAccessPolicyViewSchema,
  type MachineAccessPolicy,
  type StoredDevicePolicy,
} from "@opensteer/protocol";
import { sql, type Transaction, type Selectable } from "kysely";
import type { DatabaseSchema, IntegrationConnectionTable } from "./schema.js";
import {
  upsertConnectionTools,
  writeIntegrationInstallationInTransaction,
  type InstallIntegrationInput,
  type RemovedComputerApp,
} from "./integration-platform-stores.js";
import {
  computerConnectionTargetInTransaction,
  type ComputerConnectionTarget,
  type LockedComputer,
  type SetComputerConnectionInput,
  finishComputerConnectionChangeInTransaction,
  storedComputerApp,
} from "./computer-connection-writes.js";
import { getDeviceSelfRunnerId, getSelfDeviceId } from "./device-inventory-store.js";
import { computerConnectionDeviceId } from "./integration-connections.js";
import { deviceOwnershipIn } from "./machine-ownership.js";
import { jsonValue } from "./store-primitives.js";
import { activeIntegrationGrantInTransaction } from "./integration-grant-write.js";

type Tx = Transaction<DatabaseSchema>;
export type ComputerRow = Selectable<IntegrationConnectionTable>;
export function devicePlugins(platform: string | null) {
  return computerDefinitions.filter(
    ({ config }) =>
      !config.kind &&
      config.platforms.some((p) => p === (platform === "macos" ? "darwin" : platform)),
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
  approval: Pick<ComputerRow, "computerRule" | "computerAccess"> | undefined,
): ResourceAccessLevel | null {
  return approval?.computerRule === "allow" ? (approval.computerAccess ?? "read") : null;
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
/** The connection definition a rule about an app, a phone's screen or a device's plugin is saved on. */
export function thingDefinitionId(
  target: { kind: "app" } | { kind: "screen" } | { kind: "plugin"; pluginId: string },
  platform: string | null,
) {
  if (target.kind === "plugin") return target.pluginId;
  if (target.kind === "screen") return platform === "ios" ? "iphone-screen" : "android-phone";
  return "macos-app";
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
export function prepareDeviceDefinition(input: {
  readonly current?: IntegrationInstallation;
  readonly definition: ComputerAppDefinition;
}): Omit<InstallIntegrationInput, "actorUserId" | "requestId"> {
  const { definition } = input;
  const summary = integrationDefinitionSummary(definition);
  const digest = integrationDefinitionDigest(definition);
  return {
    computerConnectionTools: (connectionId: IntegrationConnectionId, access: IntegrationAccess) =>
      computerAppTools(definition, access, connectionId),
    installation: {
      description: definition.description,
      id: input.current?.id ?? createIntegrationId("installation"),
      manifest: { definition: summary },
      name: definition.id,
      provenance: {
        definitionDigest: digest,
        definitionId: definition.id,
        maintainedBy: "opensteer",
      },
      sourceKind: "built-in",
      status: "active",
      title: definition.name,
      trust: "built-in",
      version: digest,
    },
    servers: [
      {
        catalog: { definitions: {}, tools: [] },
        connectionRequirement: { definitionId: definition.id, kind: "computer" },
        id: createIntegrationId("server"),
        name: "default",
        status: "active",
        statusDetail: null,
        transport: { definitionId: definition.id, type: "computer" },
      },
    ],
  };
}

/** The personal grant is a projection. Its identity, alias and default survive every edit. */
async function compilePersonalGrant(
  tx: Tx,
  row: ComputerRow,
  installationId: IntegrationInstallation["id"],
) {
  const { ownerUserId, id: connectionId } = row;
  const scope = { ownerUserId, connectionId, installationId };
  const grant = await activeIntegrationGrantInTransaction(tx, scope);
  const status = row.status === "connected" ? "active" : "paused";
  const access = row.computerAccess ?? "read";
  if (grant) {
    if (grant.access !== access || grant.status !== status)
      await tx
        .updateTable("integrationGrants")
        .set({ access, status, updatedAt: new Date() })
        .where("id", "=", grant.id)
        .execute();
  } else {
    await tx
      .insertInto("integrationGrants")
      .values({
        ...scope,
        access,
        status,
        id: createIntegrationId("grant"),
        alias: outsideName(row.computerApp?.displayName ?? row.displayName, 80) || "App",
        createdBy: ownerUserId,
        isDefault: false,
        revokedAt: null,
      })
      .execute();
  }
}

export async function compileComputerConnection(
  transaction: Transaction<DatabaseSchema>,
  input: {
    readonly access: IntegrationAccess;
    readonly app: DesktopAppIdentity | null;
    readonly now: Date;
    readonly ownerUserId: UserId;
    readonly preservePolicyRevision?: boolean;
    readonly rule?: AccessDecision | null;
    readonly tools: SetComputerConnectionInput["tools"] | null;
    readonly names?: string[] | null;
    readonly runner: LockedComputer;
    readonly target: ComputerConnectionTarget;
  },
): Promise<Selectable<IntegrationConnectionTable>> {
  const { current, definition, installed, scope } = input.target;
  const appName = input.app ? outsideName(input.app.displayName, 255) || "App" : null;
  const device = await transaction
    .selectFrom("devices")
    .select(["accessPolicy", "platform"])
    .where("id", "=", scope.deviceId)
    .executeTakeFirstOrThrow();
  const computerRule =
    input.rule === undefined
      ? input.preservePolicyRevision
        ? (current?.computerRule ?? null)
        : "allow"
      : input.rule;
  const allowed =
    thingDecision(
      ruledDevice(device.accessPolicy),
      device.platform,
      definition.id,
      computerRule,
    ) === "allow";
  if (input.preservePolicyRevision && !allowed)
    throw new OpensteerError({
      code: "forbidden",
      message: "Automatic approval is not available for this app.",
    });
  if (input.rule === undefined && !input.preservePolicyRevision)
    await transaction
      .updateTable("devices")
      .set({ accessPolicyRevision: sql`access_policy_revision+1` })
      .where("id", "=", scope.deviceId)
      .execute();
  const values = {
    computerAccess: input.access,
    computerApp: input.app === null ? null : jsonValue(canonicalDesktopAppIdentity(input.app)),
    computerAppKey: scope.appKey,
    computerRule,
    computerTools: input.names === undefined ? (current?.computerTools ?? null) : input.names,
    displayName: appName === null ? input.runner.name : `${appName} on ${input.runner.name}`,
    integrationServerId: installed.serverId,
    provider: definition.provider,
    status: allowed ? ("connected" as const) : ("paused" as const),
    statusDetail: null,
    updatedAt: input.now,
  };
  const row = await (current
    ? transaction
        .updateTable("integrationConnections")
        .set({
          ...values,
          ...(input.preservePolicyRevision
            ? {}
            : { computerPolicyRevision: sql`coalesce(computer_policy_revision, 0) + 1` }),
        })
        .where("id", "=", current.id)
        .where("connectionKind", "=", "computer")
        .returningAll()
        .executeTakeFirstOrThrow()
    : transaction
        .insertInto("integrationConnections")
        .values({
          ...values,
          accountIdentifier: null,
          capabilities: jsonValue([]),
          connectionKind: "computer",
          connectionMethod: "computer",
          credentialId: null,
          externalIdentityId: null,
          externalTenantId: null,
          id: createIntegrationId("connection"),
          integrationDefinitionId: scope.definitionId,
          ownerUserId: input.ownerUserId,
          deviceId: scope.deviceId,
          // A phone's screen belongs to the phone: it outlives the app signing out.
          runnerId: isPhoneDisplayDefinitionId(scope.definitionId)
            ? null
            : await getDeviceSelfRunnerId(transaction, scope.deviceId),
          transportKind: null,
        })
        .returningAll()
        .executeTakeFirstOrThrow());
  await compilePersonalGrant(transaction, row, installed.installationId);
  await transaction
    .updateTable("integrationServers")
    .set({ toolGeneration: sql`tool_generation + 1`, updatedAt: input.now })
    .where("id", "=", installed.serverId)
    .executeTakeFirstOrThrow();
  // First use under Automatic preserves any tool limit already attached to the app.
  if (!allowed || input.tools) {
    const tools =
      allowed && input.tools
        ? (row.builtinOperations
            ? computerOperationTools(row.builtinOperations, input.access, row.id)
            : input.tools(row.id)
          ).filter((t) => !row.computerTools || row.computerTools.includes(t.name))
        : [];
    await upsertConnectionTools(
      transaction,
      installed.serverId,
      row.id,
      { definitions: {}, tools },
      input.now,
      "delete",
    );
  }
  return row;
}

/** Discovery changes the tools, never the person's choice or the grants that name it. */
export async function saveBuiltinOperations(
  tx: Tx,
  runnerId: import("@opensteer/core").RunnerId,
  operations: ReadonlyMap<string, ComputerRow["builtinOperations"]>,
  current: () => boolean,
) {
  const deviceId = await getSelfDeviceId(tx, runnerId);
  if (!deviceId) return;
  await lockDeviceAccess(tx, [deviceId]);
  if (!current() || (await getDeviceSelfRunnerId(tx, deviceId)) !== runnerId) return;
  const rows = await computerRows(tx, deviceId);
  const now = new Date();
  for (const row of rows) {
    const id = row.integrationDefinitionId;
    const definition = computerDefinitions.find((d) => d.id === id && !d.config.kind);
    const list = id ? operations.get(id) : undefined;
    if (
      !definition ||
      list === undefined ||
      !row.integrationServerId ||
      !row.computerAccess ||
      isDeepStrictEqual(list, row.builtinOperations)
    )
      continue;
    await tx
      .updateTable("integrationConnections")
      .set({
        builtinOperations: list === null ? null : jsonValue(list),
        updatedAt: now,
      })
      .where("id", "=", row.id)
      .execute();
    await tx
      .updateTable("integrationServers")
      .set({ toolGeneration: sql`tool_generation + 1`, updatedAt: now })
      .where("id", "=", row.integrationServerId)
      .execute();
    // Kept for 0.1.998: restore the catalog on downgrade until the last invoke peer retires.
    const tools =
      row.status === "connected"
        ? computerOperationTools(
            list ?? definition.config.operations,
            row.computerAccess,
            row.id,
          ).filter((tool) => !row.computerTools || row.computerTools.includes(tool.name))
        : [];
    await upsertConnectionTools(
      tx,
      row.integrationServerId,
      row.id,
      { definitions: {}, tools },
      now,
      "delete",
    );
  }
}

export interface ThingEdit {
  definitionId: string;
  app: DesktopAppIdentity | null;
  rule: AccessDecision | null;
  access: IntegrationAccess;
  names: string[] | null;
}
/** A row's saved rule as an edit. Reset clears every choice it counts, a limit on tools included. */
export function savedThingEdit(row: ComputerRow, reset = false): ThingEdit {
  return {
    definitionId: row.integrationDefinitionId!,
    app: storedComputerApp(row),
    access: reset ? "read-write" : (row.computerAccess ?? "read"),
    rule: reset ? null : row.computerRule,
    names: reset ? null : row.computerTools,
  };
}
/** A device's approvals, read under `lockDeviceAccess`. */
export async function computerRows(tx: Tx, deviceId: DeviceId) {
  return tx
    .selectFrom("integrationConnections")
    .selectAll()
    .where("connectionKind", "=", "computer")
    .where(computerConnectionDeviceId, "=", deviceId)
    .where("status", "!=", "revoked")
    .orderBy("id")
    .execute();
}

/** Only changes in authority rebuild tools or settle waiting requests. */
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
  const rows = await computerRows(tx, deviceId);
  const edits = [...(input.edits ?? [])];
  const ruled = ruledDevice(policy);
  const narrowed: RemovedComputerApp[] = [];
  const requestId = input.requestId ?? "device.access";
  const owner = (await deviceOwnershipIn(tx, deviceId))?.effectiveOwner;
  if (!owner) return { revision, policy, narrowed };
  for (const row of rows) {
    const definitionId = row.integrationDefinitionId;
    if (
      !definitionId ||
      edits.some(
        (e) =>
          e.definitionId === definitionId &&
          (e.app ? computerAppIdentityKey(e.app) : null) === row.computerAppKey,
      )
    )
      continue;
    const edit = savedThingEdit(row, input.reset);
    const allowed = thingDecision(ruled, device.platform, definitionId, edit.rule) === "allow";
    if (!input.reset && (row.status === "connected") === allowed) continue;
    edits.push(edit);
  }
  for (const def of devicePlugins(device.platform)) {
    if (
      !rows.some((row) => row.integrationDefinitionId === def.id) &&
      !edits.some((e) => e.definitionId === def.id)
    )
      edits.push({
        definitionId: def.id,
        app: null,
        rule: null,
        access: "read-write",
        names: null,
      });
  }
  if (changed || edits.length) await lockDeviceSettlement(tx, [deviceId]);
  for (const edit of edits.sort((a, b) => a.definitionId.localeCompare(b.definitionId))) {
    const { definitionId, app, access, rule, names } = edit;
    const definition = computerDefinitions.find((d) => d.id === definitionId);
    if (!definition) throw new Error("Unknown device app");
    const installed = await tx
      .selectFrom("integrationInstallations")
      .select("id")
      .where("name", "=", definitionId)
      .executeTakeFirst();
    // No identity lock: every installer holds the Home's write lock, as this transaction does.
    if (!installed)
      await writeIntegrationInstallationInTransaction(tx, {
        ...prepareDeviceDefinition({ definition }),
        actorUserId: owner,
        requestId,
      });
    const target = await computerConnectionTargetInTransaction(tx, { definitionId, app, deviceId });
    const current = target.current;
    const now = new Date();
    const row = await compileComputerConnection(tx, {
      tools: (id) => computerAppTools(definition, access, id),
      target,
      app,
      access,
      now,
      ownerUserId: owner,
      runner: device,
      rule,
      names,
    });

    if (
      current?.status === "connected" &&
      (row.status !== "connected" ||
        (current.computerAccess === "read-write" && access === "read") ||
        (names &&
          (!current.computerTools || current.computerTools.some((n) => !names.includes(n)))))
    )
      narrowed.push({
        connectionId: row.id,
        deviceId,
        definitionId,
        app: row.computerApp,
        appKey: row.computerAppKey,
      });
    if (row.status === "connected") {
      await finishComputerConnectionChangeInTransaction(tx, {
        actorSessionId: undefined,
        recordProvenance: true,
        access,
        actorUserId: owner,
        connectionAccess: access,
        consumedSetupRequestId: null,
        created: !current,
        definitionDigest: integrationDefinitionDigest(definition),
        definitionId,
        now,
        reissueWaiting: false,
        requestId,
        row,
        target,
        widened:
          current?.status !== "connected" ||
          (current.computerAccess === "read" && access === "read-write"),
      });
    }
  }
  if (changed) await settleAccessAsks(tx, owner, { deviceId });
  return { policy, revision, narrowed };
}
