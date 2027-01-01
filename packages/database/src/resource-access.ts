import { firingMayRun } from "./firing-policy.js";
import { accessCeiling } from "./access-ceiling.js";
import { accessSubject, reachesAccessTarget } from "./access-target.js";
import { accessChangeTarget, type AccessTarget } from "@opensteer/protocol";
import {
  deviceDefinition,
  hasFeature,
  thingDecision,
  ruledDevice,
} from "./device-access-compiler.js";
import { assertHomeOwner, assertPersonalOwner } from "./private-resource-owner.js";
import type { ThisHomeAddressSet } from "@opensteer/shared/homeAddress";
import { z } from "zod";
import {
  operationReview,
  type BrowserProfileId,
  AgentGrantResourceSchema,
  AgentGrantSchema,
  RunIdSchema,
  threadAccessModeAtMost,
  ThreadIdSchema,
  TriggerOccurrenceIdSchema,
  TriggerWatchActivationIdSchema,
  agentEndedForPersonMessage,
  agentGrantAccess,
  excludedBrowsers,
  agentGrantAllowsTasks,
  deviceFeatures,
  allTools,
  toolScopeOf,
  type RuledTool,
  type ToolScope,
  AgentConnectionIdSchema,
  DeviceIdSchema,
  agentGrantHolds,
  grantedResource,
  givenResources,
  everythingAgentGrant,
  givesNothing,
  agentGrantNarrowed,
  agentGrantResourceKey,
  chatEndedMessage,
  connectionModeRefusal,
  isAgentGrantCoveringResource,
  sameGrantedApp,
  requestOptionDeclines,
  intersectResourceAccess,
  intersectAccountAccess,
  intersectToolNames,
  scopedPluginGrant,
  isAllowedConnectionPageUrl,
  isExtensionUrl,
  minThreadAccessMode,
  OpensteerError,
  raisedBeforeEffect,
  type AgentAccessChange,
  type AgentConnectionId,
  type AgentGrant,
  type AgentGrantResource,
  type RequestId,
  type AgentGrantTarget,
  type AgentOperationTarget,
  type DeviceId,
  type DeviceThing,
  type ResourceAccessLevel,
  type RunnerId,
  type RunId,
  type ThreadAccessMode,
  type ThreadId,
  type UserId,
  type WorkOwner,
} from "@opensteer/core";
import {
  commandFace,
  commandGovernedKinds,
  commandRow,
  type Command,
  type CommandFace,
  type CommandResource,
  type CommandResourceKind,
  type CommandRow,
  type CommandType,
  type CommandScope,
  type EffectClass,
} from "@opensteer/protocol/command-table";
import {
  deviceAccess,
  isDevicePolicyCapability,
  sharesMayReachBrowserProfiles,
} from "@opensteer/protocol";
import { sql, type Kysely, type RawBuilder } from "kysely";
import type { BridgeSenders, DatabaseSchema, ThreadRow } from "./schema.js";
import {
  activePluginBinding,
  agentsHeld,
  connectionState,
  liveConnection,
  liveMcpParent,
  firingStopped,
} from "./connection-liveness.js";
import { executePrepared, withDatabaseTransaction } from "./connection.js";
import { companyHold } from "./company-connection-store.js";
import { companyOf } from "./company.js";
import { HomeWorkWaiting, mainComputerStanding } from "./main-computer-store.js";
import { assertPluginAllowed, companyRefusal } from "./plugin-company.js";
import { assertBridgeChatSender, type BridgeSenderContext } from "./bridge-admission.js";
import { cancelledAssignmentLineage } from "./work-predicates.js";
import {
  type AgentOperationRow,
  agentWorkBinding,
  isAgentWorkBinding,
  parseAgentWorkBinding,
} from "./agent-work-store.js";

/**
 * Who an effect is for. A binding names an execution the Home issued (`run:`, `trigger:`,
 * `watch:`, `thread:`; a connected agent's open work adds `agent:`). Its facts are read here, never taken from
 * the caller.
 */
export type AuthoritySubject =
  | { readonly kind: "person" }
  | {
      readonly kind: "connection";
      readonly agentConnectionId: string;
      /**
       * Work of a task under the connection (a Run's, an automation's), as it stands now with no
       * execution of it live: the connection's live grant and its Tasks switch, as delegated work
       * needs. Without it, the connection acting directly.
       */
      readonly delegated?: true;
      /** A durable effect's recorded task, which still limits the connection on reconciliation. */
      readonly threadId?: ThreadId;
      /** Sender facts the Home recorded for an ingress command. */
      readonly chat?: BridgeSenderContext;
    }
  | { readonly kind: "binding"; readonly bindingId: string };

/** The external agent connection an execution works for, as it stands now. */
export interface AgentConnectionAuthority {
  readonly agentConnectionId: string;
  readonly grant: AgentGrant;
  readonly grantRevision: number;
  readonly consentVersion: number;
  readonly accessMode: ThreadAccessMode;
  readonly principalKind?: "mcp" | "chat" | "plugin";
  /**
   * Who may speak to a messaging bridge; null for an MCP connection. Work descending from a
   * bridge anyone in its conversation may speak to runs without the person's personal context.
   */
  readonly bridgeSenders?: BridgeSenders | null;
}

/**
 * The grant a connection's lineage holds, the only one admission, its reach and the listing
 * read: a chat anyone may speak in holds what a selected grant with nothing in it holds (X15),
 * its own tasks as its grant allows them (a chat's messages are delegated work) and no thing of
 * the person's.
 */
export function effectiveConnectionGrant(
  grant: AgentGrant,
  bridgeSenders: BridgeSenders | null | undefined,
): AgentGrant {
  if (bridgeSenders !== "anyone") return grant;
  // Such a chat is made holding only tasks and the plugins the person chose; an `everything`
  // grant or files on one (it cannot be made so now) lend nothing of the person's.
  if (grant.scope === "everything") return { scope: "selected", tasks: true, resources: [] };
  const { files: _files, ...held } = grant;
  return held;
}

const iosFeatures = deviceFeatures.filter((thing) => hasFeature("ios", thing));
const androidFeatures = deviceFeatures.filter((thing) => hasFeature("android", thing));

// A crash before consent commits leaves an ordinary, empty, signed-out browser.
const cloudOrders = new Map<Set<string>, UserId>();

export function beginCloudOrder(scope: DisposableStack, owner: UserId) {
  const profiles = new Set<string>();
  cloudOrders.set(profiles, owner);
  const close = () => cloudOrders.delete(profiles);
  scope.defer(close);
  scope.adopt(setTimeout(close, 120_000).unref(), clearTimeout);
}

export function noteCloudProfile(owner: UserId, id: string) {
  for (const [profiles, user] of cloudOrders) if (user === owner) profiles.add(id);
}

/**
 * What a grant's covering resources (`agentGrantCoveringKinds`) cover now, as one SQL value over
 * a stored grant (a jsonb expression) and its owner: `devices`, the ids its covering resources
 * name that are still one of the person's devices (the person's own, or the Home's) and not
 * removed; and `resources`, what a `device` covers there whose device is a fact only the Home
 * knows, named as a selected grant would name it. On a computer: its `device-apps` and
 * `guest-browser`; every active browser profile whose home is that computer (the Runner that
 * holds it is that device's own, never where a session of it runs; never the AI engine sign-in
 * profile); every local server it runs. On a phone, its screen and the features of its platform.
 * `homes` are those of `devices` that are the Home's own computer; `serverParts` the plugin servers
 * it reaches: every one on a computer it covers, and each plugin it names, where it names it.
 * A browser made for a connection is left out of other roots' implicit access.
 * Device rules still decide what can be used. A removed device covers nothing.
 *
 * The only definition of coverage the Home reads: a connection's standing
 * (`readConnectionStanding`), a change's narrowing (`connectionGrantsAsHeld`) and the Disconnect
 * set (`connectionAttempts`) all read it.
 */
export function grantCoverage(
  grant: RawBuilder<unknown>,
  ownerUserId: RawBuilder<unknown>,
  rootId: RawBuilder<unknown>,
): RawBuilder<unknown> {
  const pending = [...cloudOrders.keys()].flatMap((profiles) => [...profiles]);
  return sql`(with named as (
      select entry from jsonb_array_elements(case when ${grant}->>'scope' = 'selected'
        then ${grant}->'resources' else '[]'::jsonb end) resource(entry)
    ), dedicated as (
      select p.id from browser_profiles p
      where p.owner_id = ${ownerUserId} and p.purpose = 'person' and ${rootId}::text is not null
        and (p.kept_from_agents or p.made_for_connection_id <> ${rootId} or
          (p.made_for_connection_id is null and p.id = any(${pending}::text[])))
    ), covering as (
      select distinct entry->>'kind' as kind, entry->>'deviceId' as device_id
      from named where entry->>'kind' in ('device', 'device-apps', 'guest-browser')
      union
      select 'device-files', device_id from jsonb_array_elements_text(
        case when ${grant}->>'scope' = 'selected' then coalesce(${grant}->'files', '[]'::jsonb)
        else '[]'::jsonb end) files(device_id)
    ), live as (
      select covering.kind, devices.id, devices.kind as device_kind, devices.platform
      from covering join devices on devices.id = covering.device_id
      where devices.removed_at is null
        and (devices.owner_user_id = ${ownerUserId} or devices.owner_kind = 'deployment')
    ), whole as (
      select id, device_kind, platform from live where kind = 'device'
    ), held as (
      -- Its own Runner, as getSelfDeviceId reads it.
      select whole.id, drivers.runner_id from whole join device_drivers drivers
        on drivers.device_id = whole.id and drivers.role = 'self' and drivers.detached_at is null
      join runners on runners.id = drivers.runner_id and runners.revoked_at is null
    ), reached_servers as (
      select placement.installation_id, held.id as device_id
      from held join plugin_servers placement on placement.computer_id = held.runner_id
      union
      select installed.installation_id, d.device_id
      from named join plugin_servers installed on installed.plugin_id = entry->'target'->>'pluginId'
      left join device_drivers d on d.runner_id=installed.computer_id and d.role='self' and d.detached_at is null
        and exists(select from devices where id=d.device_id and removed_at is null)
      where entry->>'kind' = 'plugin' and (not (entry->'target' ? 'deviceId') or d.device_id=entry->'target'->>'deviceId')
    ), server_parts as (
      select placement.plugin_id as id, nullif(placement.installation_id, placement.plugin_id) as installation_id,
        case when placement.installation_id = plugin.id or not exists (
          select 1 from plugin_servers sibling where sibling.plugin_id = placement.plugin_id
            and not sibling.retired and sibling.installation_id <> placement.installation_id
        ) then coalesce(version.server->>'transportId', plugin.id)
          else placement.installation_id end as transport_id,
        reached.device_id
      from reached_servers reached join plugin_servers placement on placement.installation_id = reached.installation_id
      join plugins plugin on plugin.id = placement.plugin_id and not placement.retired
      join plugin_versions version on (version.plugin_id, version.version) = (plugin.id, placement.version)
      where plugin.owner_id = ${ownerUserId} and not plugin.deleting
        -- A Mac's app answers at the version that Mac has.
        and (placement.version = plugin.active_version or version.server->>'kind' = 'app')
        and (version.server->>'kind' in ('app','launch', 'attach') or version.server->'spec'->>'mcpPath' is not null)
    )
    select jsonb_build_object(
      'excludedBrowsers', coalesce((select jsonb_agg(id) from dedicated), '[]'::jsonb),
      'serverParts', coalesce((select jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
        'pluginId', id, 'installationId', installation_id, 'transportId', transport_id, 'deviceId', device_id))) from server_parts), '[]'::jsonb),
      'devices', coalesce((select jsonb_agg(distinct id) from live), '[]'::jsonb),
      'homes', coalesce((select jsonb_agg(distinct id) from live where device_kind = 'home'), '[]'::jsonb),
      'resources', coalesce((select jsonb_agg(resource) from (
        select jsonb_build_object('kind', part.kind, 'deviceId', whole.id) as resource
        from whole cross join (values ('device-apps'), ('guest-browser')) part(kind)
        where whole.device_kind not in ('phone', 'agent-phone')
        union all
        select jsonb_build_object('kind', 'device-thing', 'deviceId', whole.id,
          'thing', feature.thing, 'access', 'read-write')
        from whole cross join lateral unnest(case whole.platform
          when 'ios' then ${iosFeatures}::text[]
          when 'android' then ${androidFeatures}::text[] end) feature(thing)
        where whole.device_kind in ('phone', 'agent-phone')
        union all
        select jsonb_build_object('kind', 'browser-profile', 'profileId', profiles.id)
        from held join browser_profiles profiles on profiles.home_runner_id = held.runner_id
        where profiles.owner_id = ${ownerUserId} and profiles.archived_at is null
          and profiles.purpose = 'person'
      ) covered), '[]'::jsonb)))`;
}

const GrantCoverageSchema = z.object({
  excludedBrowsers: z.array(z.string()).default([]),
  devices: z.array(z.string()),
  homes: z.array(z.string()),
  resources: z.array(z.unknown()),
  serverParts: z
    .array(
      z.object({
        pluginId: z.string(),
        installationId: z.string().optional(),
        transportId: z.string(),
        deviceId: DeviceIdSchema.optional(),
      }),
    )
    .default([]),
});
const serverParts = Symbol("serverParts");

type ServerPart = z.infer<typeof GrantCoverageSchema>["serverParts"][number] & {
  access: ResourceAccessLevel;
  tools?: string[];
};
type HeldGrant = AgentGrant & {
  readonly [serverParts]?: readonly ServerPart[];
};

/**
 * Whether a selected grant holds anything whose access can be read or asked about. What it names
 * that is gone counts for nothing, so no listing hints at it.
 */
function holdsAccessTargets(grant: Extract<HeldGrant, { scope: "selected" }>): boolean {
  return (
    Boolean(grant.files?.length) ||
    givenResources(grant).some(
      (entry) =>
        entry.kind === "device-thing" ||
        entry.kind === "plugin" ||
        entry.kind === "device" ||
        entry.kind === "device-apps",
    )
  );
}

export function coveredPluginServers(grant: HeldGrant): readonly ServerPart[] {
  return grant[serverParts] ?? [];
}

export function pluginServerAccess(grant: HeldGrant, id: string): ResourceAccessLevel | null {
  if (grant.scope === "everything") return "read-write";
  return (
    coveredPluginServers(grant).find((server) => (server.installationId ?? server.pluginId) === id)
      ?.access ?? null
  );
}

/** What a grant gives of a plugin where it is installed, or of one tool of it there. */
export function grantedInstallation(
  grant: HeldGrant | null | undefined,
  installationId: string,
  tool?: RuledTool,
): ToolScope | null {
  if (!grant || grant.scope === "everything") return allTools;
  const part = coveredPluginServers(grant).find(
    (entry) => (entry.installationId ?? entry.pluginId) === installationId,
  );
  if (!part || (tool && part.tools && !part.tools.includes(tool.name))) return null;
  return toolScopeOf(part.access);
}

export type ExecutionGrantTarget =
  AgentGrantTarget | { readonly kind: "plugin-server"; readonly pluginId: string };

export function executionGrantAccess(grant: AgentGrant, target: ExecutionGrantTarget) {
  if (target.kind === "plugin-server") return pluginServerAccess(grant, target.pluginId);
  return agentGrantAccess(grant, target);
}

export function agentOperationGrantTarget(target: AgentOperationTarget): ExecutionGrantTarget;
export function agentOperationGrantTarget(
  target: AgentOperationTarget | null,
): ExecutionGrantTarget | undefined;
export function agentOperationGrantTarget(
  target: AgentOperationTarget | null,
): ExecutionGrantTarget | undefined {
  return target?.serverId ? { kind: "plugin-server", pluginId: target.serverId } : target?.grant;
}

/**
 * A stored grant as the Home holds it, with its coverage (`grantCoverage`) read in the same
 * statement: a covering resource whose device is no longer the person's grants nothing and is
 * left out, and what a `device` covers is added by name (explicit limits kept). Every rule past
 * the standing read (`agentGrantAccess`, the listings, the tools) reads this.
 *
 * A `device` on the computer that hosts the Home (`devices.kind = 'home'`) is held as what it
 * covers there, by name, and not as itself: a shell to that computer reaches the Home's own
 * database and keys, so only `everything` holds it.
 */
export function grantAsHeld(grant: AgentGrant, coverage: unknown): HeldGrant {
  const covered = GrantCoverageSchema.safeParse(coverage);
  const excluded = new Set(covered.success ? covered.data.excludedBrowsers : []);
  if (grant.scope === "everything") {
    if (!covered.success) throw covered.error;
    return excluded.size ? { ...grant, [excludedBrowsers]: excluded } : grant;
  }
  const live = new Set(covered.success ? covered.data.devices : []);
  const homes = new Set(covered.success ? covered.data.homes : []);
  const byKey = new Map<string, AgentGrantResource>();
  for (const resource of grant.resources)
    if (
      !isAgentGrantCoveringResource(resource) ||
      (live.has(resource.deviceId) && !(resource.kind === "device" && homes.has(resource.deviceId)))
    )
      byKey.set(agentGrantResourceKey(resource), resource);
  for (const value of covered.success ? covered.data.resources : []) {
    const resource = AgentGrantResourceSchema.safeParse(value);
    if (!resource.success) continue;
    // Only what the computer supplies implicitly. An explicit entry above still counts.
    if (resource.data.kind === "browser-profile" && excluded.has(resource.data.profileId)) continue;
    const key = agentGrantResourceKey(resource.data);
    if (!byKey.has(key)) byKey.set(key, resource.data);
  }
  // Resolve before dropping the Home's shell grant. An installation on it is still covered.
  const installed = covered.success ? covered.data.serverParts : [];
  const servers = grantedServers(grant, installed);
  for (const { pluginId, deviceId } of installed) {
    if (!deviceId || !homes.has(deviceId)) continue;
    const target = { kind: "installed" as const, pluginId, deviceId };
    if (grantedResource(grant, { kind: "plugin", target })?.kind !== "device") continue;
    const named = scopedPluginGrant(target, "read-write");
    byKey.set(agentGrantResourceKey(named), named);
  }
  return {
    scope: "selected",
    tasks: grant.tasks,
    ...(servers.length ? { [serverParts]: servers } : {}),
    resources: [...byKey.entries()]
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([, resource]) => resource),
    // As with a whole `device`, never on the computer that hosts the Home, nor one that is gone.
    ...grantedFilesOf(
      (grant.files ?? []).filter((deviceId) => live.has(deviceId) && !homes.has(deviceId)),
    ),
  };
}

/** What a grant gives of each installation. One it gives no tool of is not given. */
function grantedServers(
  grant: AgentGrant,
  installed: readonly z.infer<typeof GrantCoverageSchema>["serverParts"][number][],
): ServerPart[] {
  return installed.flatMap(({ pluginId, installationId, transportId, deviceId }) => {
    const target = { kind: "installed" as const, pluginId, deviceId };
    const row = grantedResource(grant, { kind: "plugin", target });
    const tools = row?.kind === "plugin" ? row.tools : undefined;
    if (!row || givesNothing(row)) return [];
    return [
      {
        pluginId,
        transportId,
        ...(installationId ? { installationId } : {}),
        ...(deviceId ? { deviceId } : {}),
        access: row.kind === "plugin" ? row.access : ("read-write" as const),
        ...(tools ? { tools } : {}),
      },
    ];
  });
}

type LimitedResource = Extract<AgentGrantResource, { kind: "plugin" | "device-thing" }>;
/** What two entries that each cover `resource` both give of it; null when they share no account. */
export function intersectGranted(
  resource: LimitedResource,
  left: AgentGrantResource,
  right: AgentGrantResource,
): LimitedResource | null {
  const access = intersectResourceAccess(
    "access" in left ? left.access : "read-write",
    "access" in right ? right.access : "read-write",
  )!;
  const tools = intersectToolNames(
    "tools" in left ? left.tools : undefined,
    "tools" in right ? right.tools : undefined,
  );
  if (resource.kind === "device-thing") {
    const { tools: _tools, ...thing } = resource;
    return { ...thing, access, ...(tools ? { tools } : {}) };
  }
  const accounts = intersectAccountAccess(
    left.kind === "plugin" ? left.accounts : undefined,
    right.kind === "plugin" ? right.accounts : undefined,
  );
  return accounts && !accounts.length
    ? null
    : scopedPluginGrant(resource.target, access, accounts, tools);
}

export function intersectHeldGrants(ceiling: HeldGrant, parent: HeldGrant): HeldGrant {
  if (ceiling.scope === "everything") {
    if (parent.scope === "selected" || !ceiling[excludedBrowsers]) return parent;
    if (!parent[excludedBrowsers]) return ceiling;
    return {
      scope: "everything",
      [excludedBrowsers]: new Set([...ceiling[excludedBrowsers], ...parent[excludedBrowsers]]),
    };
  }
  if (parent.scope === "everything")
    return parent[excludedBrowsers]
      ? { ...ceiling, resources: ceiling.resources.filter((row) => agentGrantHolds(parent, row)) }
      : ceiling;
  const resources = new Map<string, AgentGrantResource>();
  const candidates = [...ceiling.resources, ...parent.resources];
  // A global plugin on one side and a device on the other meet on that device.
  for (const [left, right] of [
    [ceiling, parent],
    [parent, ceiling],
  ] as const)
    for (const row of left.resources)
      if (row.kind === "plugin" && !row.target.deviceId)
        for (const device of right.resources)
          if (device.kind === "device")
            candidates.push({ ...row, target: { ...row.target, deviceId: device.deviceId } });
  for (const resource of candidates) {
    if (resource.kind === "plugin" || resource.kind === "device-thing") {
      const left = grantedResource(ceiling, resource),
        right = grantedResource(parent, resource);
      if (!left || !right) continue;
      const both = intersectGranted(resource, left, right);
      if (both) resources.set(agentGrantResourceKey(resource), both);
      // Keep an empty exception if dropping it would expose a wider default.
      else if (resource.kind === "plugin" && resource.target.deviceId)
        resources.set(
          agentGrantResourceKey(resource),
          scopedPluginGrant(resource.target, "read", undefined, []),
        );
    } else if (agentGrantHolds(ceiling, resource) && agentGrantHolds(parent, resource)) {
      resources.set(agentGrantResourceKey(resource), resource);
    }
  }
  // Read from the resources that are left, so a server part never outlives its plugin.
  const heldServers = grantedServers(
    { scope: "selected", tasks: false, resources: [...resources.values()] },
    coveredPluginServers(ceiling).filter(
      (server) => pluginServerAccess(parent, server.installationId ?? server.pluginId) !== null,
    ),
  );
  return {
    scope: "selected",
    tasks: ceiling.tasks && parent.tasks,
    ...(heldServers.length ? { [serverParts]: heldServers } : {}),

    resources: [...resources.values()],
    ...grantedFilesOf(
      [...(ceiling.files ?? []), ...(parent.files ?? [])].filter(
        (deviceId) =>
          agentGrantAccess(ceiling, { kind: "shell", deviceId }) !== null &&
          agentGrantAccess(parent, { kind: "shell", deviceId }) !== null,
      ),
    ),
  };
}

function grantedFilesOf(deviceIds: readonly string[]) {
  return deviceIds.length ? { files: [...new Set(deviceIds)].sort() } : {};
}

/**
 * Grants as the Home would hold them for this owner now (`grantAsHeld`), in one statement: what a
 * change of a grant is compared by (`agentGrantNarrowed`), so a covering resource removed or
 * replaced reads as a narrowing and named things replaced by one that covers them do not.
 */
export async function connectionGrantsAsHeld(
  database: Kysely<DatabaseSchema>,
  ownerUserId: UserId,
  grants: readonly AgentGrant[],
  // A new connection has no browser of its own. Only the person's inventory passes null.
  roots: readonly (string | null)[] = grants.map(() => ""),
): Promise<readonly AgentGrant[]> {
  if (!grants.length) return grants;
  if (roots.length !== grants.length) throw new Error("Expected one root per grant.");
  const owner = sql`${ownerUserId}::text`;
  const { rows } = await sql<{ coverage: unknown }>`
    select ${grantCoverage(sql`grants.value`, owner, sql`grants.root`)} as coverage
    from unnest(${grants.map((grant) => JSON.stringify(grant))}::jsonb[], ${roots}::text[])
      with ordinality grants(value, root, at)
    order by grants.at
  `.execute(database);
  return grants.map((grant, index) => grantAsHeld(grant, rows[index]?.coverage));
}

interface Reached {
  readonly connectionIds: readonly string[];
  /** The person's own tasks may use it. */
  readonly tasks: boolean;
}
/** Each browser and device of the person's, with the connections that can reach it now. */
export interface ConnectionReach {
  readonly browsers: readonly (Reached & {
    readonly profileId: string;
    readonly withoutAsking: readonly string[];
  })[];
  readonly devices: readonly (Reached & { readonly deviceId: DeviceId })[];
}

/** As many as a list of access answers for (`AccessReachViewSchema`), the oldest first. */
const connectionReachLimits = { browsers: 1_000, devices: 200 };

/**
 * Who can reach what, for the lists that show the person their browsers and devices: every grant
 * as the Home holds it (`effectiveConnectionGrant`, `grantAsHeld`) and the device's own switches
 * (`deviceSwitchAdmits`), so that no list works it out for itself. A connection that waits, or that
 * the person stopped, reaches nothing until it goes on. One made for another is not named: it holds
 * no more than its parent, which is. Apps can ask first. An Ask rule for files, however,
 * leaves the computer’s file access off until the person approves it.
 *
 * Two ways are easy to miss. A computer's files include local browser data where the person
 * allows commands or shares a folder that can contain it. A task has the files and commands of
 * the computer it is on, the Home's own or another that takes tasks, so whoever may start one there
 * reaches that computer, its "Files and commands" switched off or not.
 */
export async function readConnectionReach(
  database: Kysely<DatabaseSchema>,
  ownerUserId: UserId,
): Promise<ConnectionReach> {
  const rows = await database
    .selectFrom("agentConnections")
    .select(["id", "grant", "bridgeSenders", "principalKind", "accessMode"])
    .where("userId", "=", ownerUserId)
    .where("stoppedAt", "is", null)
    .where("parentConnectionId", "is", null)
    .where(liveConnection(database))
    .orderBy("createdAt", "desc")
    .execute();
  const devices = await database
    .selectFrom("devices")
    .leftJoin("deviceDrivers", (join) =>
      join
        .onRef("deviceDrivers.deviceId", "=", "devices.id")
        .on("deviceDrivers.role", "=", "self")
        .on("deviceDrivers.detachedAt", "is", null),
    )
    .select([
      "devices.id",
      "devices.kind",
      "devices.platform",
      "devices.accessPolicy",
      "deviceDrivers.runnerId",
    ])
    .where("devices.removedAt", "is", null)
    .where((eb) =>
      eb.or([eb("devices.ownerUserId", "=", ownerUserId), eb("devices.kind", "=", "home")]),
    )
    .orderBy("devices.createdAt")
    .execute();
  const rules = await database
    .selectFrom("deviceRules")
    .select(["deviceId", "thing", "rule"])
    .where(sql<boolean>`device_id = any(${devices.map(({ id }) => id)}::text[])`)
    .execute();
  const profiles = await database
    .selectFrom("browserProfiles")
    .select(["id", "homeRunnerId", "hostedBrowserId", "madeForConnectionId", "keptFromAgents"])
    .where("ownerId", "=", ownerUserId)
    .where("archivedAt", "is", null)
    .where("purpose", "=", "person")
    .orderBy("createdAt")
    .limit(connectionReachLimits.browsers)
    .execute();
  const grants = await connectionGrantsAsHeld(
    database,
    ownerUserId,
    rows.map(({ grant, bridgeSenders }) =>
      effectiveConnectionGrant(AgentGrantSchema.parse(grant), bridgeSenders),
    ),
    rows.map(({ id }) => id),
  );
  type Device = (typeof devices)[number];
  /** The computer tasks run on is always in use: no switch of its own turns it off. */
  const admits = (device: Device, capability: string) =>
    device.kind === "home" || deviceSwitchAdmits(device.accessPolicy, capability);
  // A share can reach the computer without including any of its browser data.
  const profileFiles = new Set(
    devices.filter(
      ({ accessPolicy: policy }) => policy.commands || sharesMayReachBrowserProfiles(policy.shares),
    ),
  );
  const reachesFiles = (grant: AgentGrant, device: Device, target: "device" | "browser") =>
    device.kind === "home"
      ? agentGrantAllowsTasks(grant)
      : agentGrantAccess(grant, { kind: "shell", deviceId: device.id }) !== null &&
        ((admits(device, "files") && (target === "device" || profileFiles.has(device))) ||
          (agentGrantAllowsTasks(grant) && admits(device, "agents")));
  /** One app, or one thing of a phone's: by its own rule there, as `reachesTarget` reads it. */
  const thing = (device: Device, name: DeviceThing) =>
    thingDecision(
      ruledDevice(device.accessPolicy),
      device.platform,
      deviceDefinition(name, device.platform),
      rules.find((row) => row.deviceId === device.id && row.thing === name)?.rule ?? null,
    ) !== "refuse";
  const reachesDevice = (grant: AgentGrant, device: Device): boolean => {
    if (reachesFiles(grant, device, "device")) return true;
    if (grant.scope === "everything") return admits(device, "use");
    return (
      givenResources(grant).some((held) => {
        if (!("deviceId" in held) || held.deviceId !== device.id) return false;
        switch (held.kind) {
          case "device":
            return admits(device, "use");
          case "device-apps":
            return admits(device, "apps");
          case "guest-browser":
            return admits(device, "browser");
          case "device-thing":
            return thing(device, held.thing);
        }
      }) ||
      // A plugin where it runs now, never one that is gone.
      (admits(device, "use") &&
        coveredPluginServers(grant).some((server) => server.deviceId === device.id))
    );
  };
  const computers = new Map(devices.map((device) => [device.runnerId, device]));
  const directBrowser = (grant: AgentGrant, profile: (typeof profiles)[number]): boolean => {
    const device = profile.homeRunnerId === null ? undefined : computers.get(profile.homeRunnerId);
    return (
      (!device || admits(device, "browser")) &&
      agentGrantAccess(grant, { kind: "browser-profile", profileId: profile.id }) !== null
    );
  };
  const reachesBrowser = (grant: AgentGrant, profile: (typeof profiles)[number]) => {
    const device = profile.homeRunnerId === null ? undefined : computers.get(profile.homeRunnerId);
    return (
      // A first import can be waiting for its hosted ID even after a restart.
      (!!device &&
        !profile.keptFromAgents &&
        profile.hostedBrowserId === null &&
        reachesFiles(grant, device, "browser")) ||
      directBrowser(grant, profile)
    );
  };
  const ceiling = accessCeiling(database);
  const unrestricted = !ceiling || ceiling === "full-access";
  const who = (reaches: (grant: AgentGrant) => boolean) =>
    rows.flatMap(({ id }, index) => (reaches(grants[index]!) ? [id] : []));
  return {
    browsers: profiles.map((profile) => ({
      profileId: profile.id,
      connectionIds: who((grant) => reachesBrowser(grant, profile)),
      // A task's access to files does not entitle a direct browser call to skip review.
      withoutAsking: unrestricted
        ? rows.flatMap((row, index) =>
            row.principalKind === "mcp" &&
            (row.accessMode === "full-access" || profile.madeForConnectionId === row.id) &&
            directBrowser(grants[index]!, profile)
              ? [row.id]
              : [],
          )
        : [],
      tasks: reachesBrowser(everythingAgentGrant, profile),
    })),
    devices: devices.slice(0, connectionReachLimits.devices).map((device) => ({
      deviceId: device.id as DeviceId,
      connectionIds: who((grant) => reachesDevice(grant, device)),
      tasks: reachesDevice(everythingAgentGrant, device),
    })),
  };
}

/** Whether work in this lineage may use the person's personal context (memory, tabs, apps). */
export function lineageAllowsPersonalContext(
  connection: Pick<AgentConnectionAuthority, "bridgeSenders"> | null,
): boolean {
  return connection?.bridgeSenders !== "anyone";
}

/**
 * Whether an admitted execution may persist or remove profile Chrome extensions via CDP
 * (`Extensions.loadUnpacked`, `Extensions.uninstall`): Full access with personal context on the
 * person's own lineage, the same standing under which the door runs a command at once.
 */
export function executionMayManageExtensions(
  execution: Pick<ExecutionAuthority, "actor" | "agentConnection" | "mode">,
): boolean {
  return (
    execution.actor === "native" &&
    execution.agentConnection === null &&
    execution.mode === "full-access" &&
    lineageAllowsPersonalContext(execution.agentConnection)
  );
}

/**
 * Whether work in this lineage may use the person's personal context, from its connection's own
 * row. The person's own work reads nothing: it has no connection, and always has it.
 */
export async function lineagePersonalContext(
  database: Kysely<DatabaseSchema>,
  connectionId: string | null,
): Promise<boolean> {
  if (connectionId === null) return true;
  const { rows } = await sql<{ personal: boolean }>`
    select ${lineageHasPersonalContext(sql`${connectionId}::text`)} as personal
  `.execute(database);
  return rows[0]?.personal === true;
}

/**
 * The one rule, as SQL over a lineage's connection id (null: the person's own work): personal
 * context only where no bridge anyone may speak to is the lineage. Every reader of the rule (a
 * Run, a session) asks it here.
 */
export function lineageHasPersonalContext(connectionId: RawBuilder<unknown>): RawBuilder<boolean> {
  return sql<boolean>`(${connectionId} is null or exists (
    select 1 from agent_connections personal_lineage
    where personal_lineage.id = ${connectionId}
      and personal_lineage.bridge_senders is distinct from 'anyone'))`;
}

/** One execution as the Home resolved it: whom it works for and every mode in its lineage. */
export interface ExecutionAuthority {
  readonly ownerUserId: UserId;
  readonly subject: AuthoritySubject;
  /**
   * Who acts, proven by the row that authenticated it: the person, a native execution of the
   * person, or an execution working for an agent connection. Anything else was refused.
   */
  readonly actor: "person" | "native" | "agent";
  readonly threadId: ThreadId | null;
  readonly runId: RunId | null;
  /** Absent for the person's own work. */
  readonly agentConnection: AgentConnectionAuthority | null;
  readonly taskMode: ThreadAccessMode | null;
  /** The Run's own snapshot, for a Run binding while that Run is active. */
  readonly runMode: ThreadAccessMode | null;
  /** The minimum of every mode in the lineage; the person's own work keeps its legacy rule. */
  readonly mode: ThreadAccessMode;
  /** The company's most, already in `mode`. It holds the tasks this work reaches too. */
  readonly ceiling?: ThreadAccessMode | undefined;
}

/**
 * Whom an execution works for: its task, the connected agent working directly (no task), or
 * nobody for the person's own work outside a task.
 */
export function executionOwner(
  execution: Pick<ExecutionAuthority, "threadId" | "agentConnection">,
): WorkOwner | null {
  if (execution.threadId) return { kind: "task", threadId: execution.threadId };
  return execution.agentConnection
    ? {
        kind: "agent",
        connectionId: AgentConnectionIdSchema.parse(execution.agentConnection.agentConnectionId),
      }
    : null;
}

const activeRunStatuses = ["queued", "starting", "running", "waiting"] as const;

function activeThreadRuns(database: Kysely<DatabaseSchema>, threadId: ThreadId, ownerId: UserId) {
  return database
    .selectFrom("runs")
    .select(["connectionId", "accessMode"])
    .where("threadId", "=", threadId)
    .where("requestedBy", "=", ownerId)
    .where("status", "in", activeRunStatuses)
    .orderBy("createdAt", "desc");
}

function forbidden(message: string): OpensteerError {
  return new OpensteerError({ code: "forbidden", message });
}
export const lineageEndedMessage =
  "This connected agent's access ended. The person can reconnect it from Connected agents.";
export { agentEndedForPersonMessage, chatEndedMessage };
export const tasksWithdrawnMessage = "This connected agent may no longer start tasks.";
/** The same refusal for a chat; it is recorded with the message the chat sent. */
export const chatTasksWithdrawnMessage = "This chat may no longer start tasks.";

/** What a connection's standing read also checks, in the same statement. */
interface ConnectionTarget {
  readonly grantTarget?: ExecutionGrantTarget | undefined;
  readonly writeTargetName?: string | undefined;
  /**
   * The computer the work would run on (its task's, or a named environment's): held by the
   * lineage (`lineageHoldsComputer`), read in the same statement. Not held reads as not found.
   */
  readonly computer?: ComputerTarget | undefined;
}

interface ConnectionTargetCheck extends ConnectionTarget {
  /** Direct calls are refused while stopped. Delegated work waits. */
  readonly acting: boolean;
}

/** What a stopped connected agent is told on every call until the person resumes it. */
export const agentStoppedMessage =
  "The person stopped this agent in Opensteer. Nothing will run until they press Resume there. Tell them, and ask them to press Resume.";

/**
 * The person stopped this connected agent: every call it makes is refused until they press
 * Resume. Raised only by a standing read made for the connection acting itself (`acting`), the
 * one place Stop is enforced.
 */
export class AgentStopped extends OpensteerError {
  constructor() {
    super({ code: "forbidden", reason: "agent-stopped", message: agentStoppedMessage });
  }
}

/** Whether a browser profile still exists, belongs to this owner, and is not archived. */
function activeOwnedBrowserProfileExists(ownerUserId: UserId, profileId: string) {
  return sql<boolean>`exists (
    select 1 from browser_profiles
    where purpose = 'person' and id = ${profileId}
      and owner_id = ${ownerUserId}
      and archived_at is null
  )`;
}

async function activeOwnedBrowserProfile(
  database: Kysely<DatabaseSchema>,
  ownerUserId: UserId,
  profileId: string,
): Promise<boolean> {
  const row = await database
    .selectNoFrom(activeOwnedBrowserProfileExists(ownerUserId, profileId).as("active"))
    .executeTakeFirst();
  return row?.active === true;
}

/**
 * The one statement for where a connection stands: its row and its state (`connectionState`).
 * Every reader of a connection's standing is a view of this (`readConnectionRowStanding`,
 * `liveAgentConnection`, `delegatingConnectionStanding`).
 */
async function readConnectionStanding(
  database: Kysely<DatabaseSchema>,
  ownerUserId: UserId,
  agentConnectionId: string,
  lock: boolean,
  {
    withCause = false,
    browserProfileId,
    computer,
  }: {
    /** Also why its work ended (its cleanup's reason): read only by a refusal that names it. */
    readonly withCause?: boolean;
    /** Concrete browser profile being admitted: active and owned, read in the same statement. */
    readonly browserProfileId?: string | undefined;
    /** The computer the work would run on: whether the lineage holds it, in the same statement. */
    readonly computer?: ComputerTarget | undefined;
  } = {},
) {
  const now = new Date();
  const query = database
    .selectFrom("agentConnections")
    .leftJoin("agentConnections as parent", (join) =>
      join
        .onRef("parent.id", "=", "agentConnections.parentConnectionId")
        .onRef("parent.userId", "=", "agentConnections.userId"),
    )
    .select([
      "agentConnections.id",
      "agentConnections.label",
      "agentConnections.grant",
      "agentConnections.grantRevision",
      "agentConnections.consentVersion",
      "agentConnections.accessMode",
      "agentConnections.cleanupMinimumGrantRevision",
      "agentConnections.cleanupMaximumMode",
      "agentConnections.bridgeSenders",
      "agentConnections.bridgeAccountId",
      "agentConnections.principalKind",
      // Whether the person stopped it: every reader decides what that means for it (`acting`). One
      // made for a stopped agent since is stopped with it. Delegated work decides separately.
      sql<Date | null>`coalesce(agent_connections.stopped_at, parent.stopped_at)`.as("stoppedAt"),
      "parent.grant as parentGrant",
      "parent.accessMode as parentMode",
      "parent.consentVersion as parentConsentVersion",
      connectionState(database, now, liveMcpParent(now)).as("connectionState"),
      // What its covering resources cover now, in this same statement (`grantAsHeld`).
      grantCoverage(
        sql`agent_connections."grant"`,
        sql`${ownerUserId}::text`,
        sql`coalesce(agent_connections.parent_connection_id,agent_connections.id)`,
      ).as("coverage"),
      sql`case when parent.id is not null then ${grantCoverage(sql`parent."grant"`, sql`${ownerUserId}::text`, sql`parent.id`)} end`.as(
        "parentCoverage",
      ),
    ])
    .$if(withCause, (query) =>
      query.select(["agentConnections.cleanupReason", "agentConnections.revokedCause"]),
    )
    .$if(browserProfileId !== undefined, (query) =>
      query.select(
        activeOwnedBrowserProfileExists(ownerUserId, browserProfileId!).as("browserProfileActive"),
      ),
    )
    .$if(computer !== undefined, (query) =>
      query.select(
        sql<boolean>`(${lineageHoldsComputer(
          sql`agent_connections."grant"`,
          sql`agent_connections.bridge_senders`,
          computerOf(computer!),
          sql`${ownerUserId}::text`,
        )} and (parent.id is null or ${lineageHoldsComputer(
          sql`parent."grant"`,
          sql`parent.bridge_senders`,
          computerOf(computer!),
          sql`${ownerUserId}::text`,
        )}))`.as("holdsComputer"),
      ),
    )
    .where("agentConnections.id", "=", agentConnectionId)
    .where("agentConnections.userId", "=", ownerUserId);
  // Read many times in one call of an agent, and large: parsing and planning it costs several
  // times what running it does.
  const {
    rows: [row],
  } = await executePrepared(database, lock ? query.forShare("agentConnections") : query);
  if (!row) return undefined;
  const {
    connectionState: state,
    browserProfileActive,
    holdsComputer,
    coverage,
    parentGrant,
    parentCoverage,
    parentMode,
    parentConsentVersion,
    ...stored
  } = row as typeof row & { readonly holdsComputer?: boolean };
  // The grant as the Home holds it now: nothing past this reads the stored one (G1, K6).
  const held = grantAsHeld(AgentGrantSchema.parse(stored.grant), coverage);
  const connection = {
    ...stored,
    grant:
      parentGrant && state === "live"
        ? intersectHeldGrants(
            held,
            grantAsHeld(AgentGrantSchema.parse(parentGrant), parentCoverage),
          )
        : held,
    accessMode: minThreadAccessMode(stored.accessMode, parentMode, accessCeiling(database)),
    consentVersion:
      parentConsentVersion === null
        ? stored.consentVersion
        : Math.min(stored.consentVersion, parentConsentVersion),
  };
  return { connection, state, browserProfileActive, holdsComputer };
}

/**
 * Whether a connection acting itself still stands exactly as an admission read it, in the one
 * statement of its standing: live and not stopped, with the same grant revision, mode, consent
 * and sender rule.
 * That row is the whole of such an admission, so it may be kept on this. Every other subject is
 * admitted again in full: an agent's open work's admission is also that work (closed, stopped),
 * and delegated work's is its task and Run.
 */
export async function connectionStandsAsAdmitted(
  database: Kysely<DatabaseSchema>,
  execution: Pick<ExecutionAuthority, "agentConnection" | "ownerUserId" | "subject">,
): Promise<boolean> {
  const { agentConnection: admitted, subject } = execution;
  if (!admitted || subject.kind !== "connection" || subject.delegated) return false;
  const read = await readConnectionStanding(
    database,
    execution.ownerUserId,
    admitted.agentConnectionId,
    false,
  );
  return (
    read?.state === "live" &&
    !read.connection.stoppedAt &&
    read.connection.grantRevision === admitted.grantRevision &&
    read.connection.accessMode === admitted.accessMode &&
    read.connection.consentVersion === admitted.consentVersion &&
    // Who may speak to a chat: "owner" or "anyone", or none for an MCP connection.
    (read.connection.bridgeSenders ?? null) === (admitted.bridgeSenders ?? null)
  );
}

/**
 * The refusal for work whose connection is a chat that is only waiting (its account paused or
 * needing attention), from the same read that found it not live: the caller holds the work
 * rather than refuse it, and never asks a second time.
 */
export class ConnectionWaiting extends OpensteerError {
  /** `reason`: the company's, while it allows no other agents (`agentsHeld`). */
  constructor(reason: string | null = null) {
    super({ code: "forbidden", message: reason ?? lineageEndedMessage });
  }
}

/** Whether a refusal says its connection is a chat that waits (`ConnectionWaiting`). */
export function connectionIsWaiting(error: unknown): boolean {
  return error instanceof ConnectionWaiting;
}

/**
 * A live connection's row, or, from the same statement, whether one that is not live is a chat
 * that waits: live, waiting or ended, answered once. Read for the connection acting itself, a
 * stopped one is refused.
 */
export async function readConnectionRowStanding(
  database: Kysely<DatabaseSchema>,
  ownerUserId: UserId,
  agentConnectionId: string,
  lock: boolean,
  { grantTarget, writeTargetName, computer, acting }: ConnectionTargetCheck,
) {
  const browserProfileId =
    grantTarget?.kind === "browser-profile" ? grantTarget.profileId : undefined;
  const read = await readConnectionStanding(database, ownerUserId, agentConnectionId, lock, {
    browserProfileId,
    computer,
  });
  if (acting && read?.connection.stoppedAt && read.state !== "ended") throw new AgentStopped();
  if (!read || read.state !== "live" || read.connection.stoppedAt)
    return {
      row: undefined,
      waiting: read !== undefined && read.state !== "ended",
      // A chat is a connection with a sender rule; what it says when it has ended is a chat's.
      chat: read !== undefined && read.connection.bridgeSenders !== null,
    };
  // The effective grant, from this one place (G1, K6): nothing past it reads the stored one. A
  // chat anyone may speak in is narrowed here (its row cannot store more: agent_connections_bridge).
  const grant = effectiveConnectionGrant(read.connection.grant, read.connection.bridgeSenders);
  const row = { ...read.connection, grant };
  const access = grantTarget && executionGrantAccess(grant, grantTarget);
  if (
    access === null ||
    (browserProfileId !== undefined && read.browserProfileActive !== true) ||
    (computer !== undefined && read.holdsComputer !== true)
  )
    throw new OpensteerError({ code: "not_found", message: "That item is unavailable." });
  if (access === "read" && writeTargetName !== undefined)
    throw forbidden(`${writeTargetName} is shared for reading only.`);
  return { row, waiting: false, chat: row.bridgeSenders !== null };
}

export async function readLiveAgentConnectionRow(
  database: Kysely<DatabaseSchema>,
  ownerUserId: UserId,
  agentConnectionId: string,
  lock: boolean,
  target: ConnectionTargetCheck,
) {
  return (await readConnectionRowStanding(database, ownerUserId, agentConnectionId, lock, target))
    .row;
}

/** The live connection, or a refusal: a revoked or expired connection has no authority. */
export async function liveAgentConnection(
  database: Kysely<DatabaseSchema>,
  ownerUserId: UserId,
  agentConnectionId: string,
  target: ConnectionTargetCheck,
): Promise<
  AgentConnectionAuthority & {
    readonly cleanupMinimumGrantRevision: number | null;
    readonly cleanupMaximumMode: ThreadAccessMode | null;
  }
> {
  const { row, waiting, chat } = await readConnectionRowStanding(
    database,
    ownerUserId,
    agentConnectionId,
    false,
    target,
  );
  if (!row)
    throw waiting
      ? new ConnectionWaiting(agentsHeld(database))
      : forbidden(chat ? chatEndedMessage : lineageEndedMessage);
  return {
    agentConnectionId: row.id,
    grant: row.grant,
    grantRevision: row.grantRevision,
    consentVersion: row.consentVersion,
    accessMode: row.accessMode,
    principalKind: row.principalKind,
    bridgeSenders: row.bridgeSenders,
    cleanupMinimumGrantRevision: row.cleanupMinimumGrantRevision,
    cleanupMaximumMode: row.cleanupMaximumMode,
  };
}

/**
 * Which of the person's tasks a connected agent may read: all of them with `everything`, its own
 * lineage with a `selected` grant. Refused once the grant no longer holds Tasks or the caller's
 * mode is above the connection's.
 */
export async function connectionTaskReadScope(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly userId: UserId;
    readonly connectionId: string;
    readonly accessMode: ThreadAccessMode;
  },
  refusal = "Task is unavailable",
): Promise<"everything" | "selected"> {
  // The connection reading for itself: refused while the person has it stopped.
  const { grant, accessMode } = await liveAgentConnection(
    database,
    input.userId,
    input.connectionId,
    { acting: true },
  );
  if (!agentGrantAllowsTasks(grant) || !threadAccessModeAtMost(input.accessMode, accessMode))
    throw forbidden(refusal);
  return grant.scope;
}

export async function connectionTaskRequestScope(
  database: Kysely<DatabaseSchema>,
  input: Parameters<typeof connectionTaskReadScope>[1],
): Promise<"everything" | "selected" | "direct"> {
  const { grant, accessMode } = await liveAgentConnection(
    database,
    input.userId,
    input.connectionId,
    { acting: true },
  );
  if (!threadAccessModeAtMost(input.accessMode, accessMode))
    throw forbidden("Request is unavailable");
  // A direct operation belongs to this connection even without a Tasks grant.
  return agentGrantAllowsTasks(grant) ? grant.scope : "direct";
}

/**
 * Where a connection stands for new delegated work, read as one fact in one statement: `live`
 * (its state is live and its grant holds Tasks), `waiting` (a chat whose account is paused or
 * needs attention: its work is held) or `ended`. The same state and grant rule as
 * `liveDelegatingConnection`, for a caller that must tell held from lost.
 */
export async function delegatingConnectionStanding(
  database: Kysely<DatabaseSchema>,
  ownerUserId: UserId,
  agentConnectionId: string,
  /** The computer its work runs on: work there ends once the lineage no longer holds it. */
  computer?: ComputerTarget,
): Promise<"live" | "waiting" | "ended"> {
  const read = await readConnectionStanding(database, ownerUserId, agentConnectionId, false, {
    computer,
  });
  if (!read || read.state !== "live") return read?.state ?? "ended";
  if (!agentGrantAllowsTasks(read.connection.grant) || (computer && !read.holdsComputer))
    return "ended";
  return read.connection.stoppedAt ? "waiting" : "live";
}

/**
 * Holds the rows of the connections an interface build is recorded for, and says whether every
 * one still stands (live or waiting). A Disconnect ends a connection under its row and reverts
 * the builds it holds in the same transaction, so a build recorded for an ended one would outlive
 * it: the caller records none. Held in the lock order (non-plugin rows, then plugin rows, each by
 * ID), before any Run or build row.
 */
export async function holdStandingConnections(
  database: Kysely<DatabaseSchema>,
  ownerUserId: UserId,
  agentConnectionIds: readonly string[],
): Promise<boolean> {
  const ids = [...new Set(agentConnectionIds)];
  if (!ids.length) return true;
  const rows = await database
    .selectFrom("agentConnections")
    .select(["id", "pluginId"])
    .where("id", "in", ids)
    .where("userId", "=", ownerUserId)
    .execute();
  if (rows.length !== ids.length) return false;
  const ordered = rows.toSorted(
    (a, b) => Number(a.pluginId !== null) - Number(b.pluginId !== null) || (a.id < b.id ? -1 : 1),
  );
  for (const { id } of ordered) {
    const read = await readConnectionStanding(database, ownerUserId, id, true);
    if (!read || read.state === "ended") return false;
  }
  return true;
}

/**
 * A connection's grant as its standing allows it, from the one statement: the grant while the
 * connection is live, and null otherwise. What a connection may see is decided from this, never
 * from the grant row alone.
 */
export async function standingGrant(
  database: Kysely<DatabaseSchema>,
  ownerUserId: UserId,
  agentConnectionId: string,
): Promise<AgentGrant | null> {
  const read = await readConnectionStanding(database, ownerUserId, agentConnectionId, false);
  return read?.state === "live" ? read.connection.grant : null;
}

/**
 * Why a connection's work was refused, from the one statement of its standing: its cleanup's
 * reason (the person's Disconnect, a narrowed grant, an expiry), an ended connection with none
 * (its credential lapsed) as expired, and a live one with none as nothing.
 */
export async function connectionEndReason(
  database: Kysely<DatabaseSchema>,
  ownerUserId: UserId,
  agentConnectionId: string,
): Promise<"revoked" | "expired" | "narrowed" | null> {
  const read = await readConnectionStanding(database, ownerUserId, agentConnectionId, false, {
    withCause: true,
  });
  if (!read) return null;
  return read.connection.cleanupReason ?? (read.state === "ended" ? "expired" : null);
}

/**
 * Where a connection stands after a change, from the one statement of its standing: still
 * standing (its grant or mode may have moved either way), revoked by the person, or expired
 * (ended without a revocation); ended otherwise (a chat, or one the Home revoked on a reused
 * refresh token); null when there is no such connection.
 */
export async function connectionAfterChange(
  database: Kysely<DatabaseSchema>,
  ownerUserId: UserId,
  agentConnectionId: string,
): Promise<"live" | "revoked" | "expired" | "ended" | null> {
  const read = await readConnectionStanding(database, ownerUserId, agentConnectionId, false, {
    withCause: true,
  });
  return connectionChangeCause(read);
}

function connectionChangeCause(read: Awaited<ReturnType<typeof readConnectionStanding>>) {
  if (!read) return null;
  if (read.state === "live") return "live";
  // The Home itself ended it on a reused refresh token: the person did not disconnect it.
  if (read.connection.cleanupReason === "revoked")
    return read.connection.revokedCause === "token-reuse" ? "ended" : "revoked";
  // A chat ends with its account or its computer, not by expiring.
  if (read.state !== "ended" || read.connection.bridgeAccountId !== null) return "ended";
  return "expired";
}

/**
 * What happened to a connection since `held` was read from it, from the one statement of its
 * standing; null while nothing of it was taken back (`meetsConnectionFloor`), even for a moment.
 */
export async function connectionChangeSince(
  database: Kysely<DatabaseSchema>,
  ownerUserId: UserId,
  held: Pick<AgentConnectionAuthority, "agentConnectionId" | "grantRevision" | "accessMode">,
): Promise<AgentAccessChange | null> {
  const now = await readLiveAgentConnectionRow(
    database,
    ownerUserId,
    held.agentConnectionId,
    false,
    { acting: false },
  );
  if (!now) {
    const after = await connectionAfterChange(database, ownerUserId, held.agentConnectionId);
    if (after === "live") return "changed";
    return after === "revoked" ? "disconnected" : after === "expired" ? "expired" : "ended";
  }
  return meetsConnectionFloor(now, held.grantRevision, held.accessMode) &&
    threadAccessModeAtMost(held.accessMode, now.accessMode)
    ? null
    : "changed";
}

/**
 * The connection delegated work may still run for: live, and still granted Tasks.
 */
export async function liveDelegatingConnection(
  database: Kysely<DatabaseSchema>,
  ownerUserId: UserId,
  agentConnectionId: string,
  target?: ConnectionTarget,
) {
  const connection = await liveAgentConnection(database, ownerUserId, agentConnectionId, {
    ...target,
    acting: false,
  });
  if (!agentGrantAllowsTasks(connection.grant)) throw forbidden(tasksWithdrawnMessage);
  return connection;
}

export function meetsConnectionFloor(
  connection: Pick<
    Awaited<ReturnType<typeof liveAgentConnection>>,
    "cleanupMinimumGrantRevision" | "cleanupMaximumMode"
  >,
  revision: number | null,
  mode: ThreadAccessMode | null,
): boolean {
  const floor = connection.cleanupMinimumGrantRevision;
  return (
    floor === null ||
    (revision !== null &&
      (revision > floor ||
        (revision === floor &&
          (connection.cleanupMaximumMode === null ||
            (mode !== null && threadAccessModeAtMost(mode, connection.cleanupMaximumMode))))))
  );
}

/**
 * The one send rule, applied at send, at dequeue, at every follow-up claim and before a provider
 * session is chosen: work for a connection enters, and keeps running in, only its own lineage's
 * tasks, or the person's own tasks when its grant is `everything`. Native work and the person may
 * use any of the person's tasks.
 */
export function sendEligible(
  connection: Pick<AgentConnectionAuthority, "agentConnectionId" | "grant"> | null,
  taskOriginConnectionId: string | null,
): boolean {
  if (!connection) return true;
  if (taskOriginConnectionId === connection.agentConnectionId) return true;
  return taskOriginConnectionId === null && connection.grant.scope === "everything";
}

/**
 * A stopped agent's task keeps messages but takes no instruction to run, including
 * answers. A task whose connection has ended accepts neither.
 */
export async function assertPersonMayContinue(
  database: Kysely<DatabaseSchema>,
  ownerUserId: UserId,
  taskOriginConnectionId: string | null,
  action: "write" | "activate" = "write",
): Promise<void> {
  if (taskOriginConnectionId === null) return;
  const standing = await readConnectionRowStanding(
    database,
    ownerUserId,
    taskOriginConnectionId,
    false,
    { acting: action === "activate" },
  );
  if (standing.row || standing.waiting) return;
  throw forbidden(standing.chat ? chatEndedMessage : agentEndedForPersonMessage);
}

/**
 * The one standing check for answering a Request (live, durable, or direct-operation): neither the
 * Request's own connection nor its task's origin connection may have ended. Called in the
 * transaction that records a decision, never in a post-effect receipt write. For the person's own
 * tasks both ids are null and this runs no query.
 */
export async function assertRequestOriginMayContinue(
  database: Kysely<DatabaseSchema>,
  ownerUserId: UserId,
  origin: {
    readonly connectionId: string | null;
    readonly threadOriginConnectionId: string | null;
  },
): Promise<void> {
  for (const id of new Set([origin.connectionId, origin.threadOriginConnectionId]))
    await assertPersonMayContinue(database, ownerUserId, id, "activate");
}

/** The send rule against the connection as it stands now; refuses as an unknown task would. */
export async function assertSendEligible(
  database: Kysely<DatabaseSchema>,
  ownerUserId: UserId,
  taskOriginConnectionId: string | null,
  agentConnectionId: string | null,
  /**
   * Whether the connection itself sends (refused while stopped) or work it delegated does, and
   * the computer the work would run on, read in the connection's standing statement.
   */
  check: Pick<ConnectionTargetCheck, "acting" | "computer">,
): Promise<AgentConnectionAuthority | null> {
  if (!agentConnectionId) return null;
  const connection = await liveAgentConnection(database, ownerUserId, agentConnectionId, check);
  if (!sendEligible(connection, taskOriginConnectionId)) throw forbidden("Task is unavailable");
  return connection;
}

/**
 * A binding's immutable connection, read before any lock is taken: a Run's own, a task's origin,
 * an automation's origin or an agent's own work's. Null only for a native execution of the person; a binding
 * that names nothing, or whose Run and task disagree, is refused rather than read as the person's.
 */
export async function bindingAgentConnectionId(
  database: Kysely<DatabaseSchema>,
  bindingId: string,
  onMissing?: () => OpensteerError,
): Promise<string | null> {
  const facts = await bindingFacts(database, bindingId);
  if (!facts && onMissing) throw onMissing();
  if (!facts || facts.inconsistent) throw forbidden("Task authority is no longer available");
  return facts.agentConnectionId;
}

/**
 * The connection a subject acts for, read in the caller's transaction: its own, or its binding's
 * lineage (a connection's Run, its own work or automation). Null for the person and their own Runs.
 */
export async function subjectAgentConnectionId(
  database: Kysely<DatabaseSchema>,
  subject: AuthoritySubject,
): Promise<string | null> {
  if (subject.kind === "person") return null;
  if (subject.kind === "connection") return subject.agentConnectionId;
  return bindingAgentConnectionId(database, subject.bindingId);
}

interface BindingFacts {
  /** Null for a connected agent's own work (`agent:`), which is no task's. */
  readonly threadId: ThreadId | null;
  readonly runId: RunId | null;
  readonly agentConnectionId: string | null;
  /** The execution is still non-terminal and its own authority still stands. */
  readonly live: boolean;
  /** The execution has not ended yet, even if its authority was taken away (for narrowing commands). */
  readonly active: boolean;
  /** Its own lineage and its task's disagree: neither may be assumed. */
  readonly inconsistent: boolean;
  readonly createdBy: UserId;
  readonly taskMode: ThreadAccessMode | null;
  /** A Run binding's own snapshot, from the same read. */
  readonly runMode: ThreadAccessMode | null;
  readonly admittedGrantRevision?: number | null;
  readonly admittedAccessMode?: ThreadAccessMode | null;
}

/** Every fact a binding needs, in one read of the row that names it joined to its task. */
async function bindingFacts(
  database: Kysely<DatabaseSchema>,
  bindingId: string,
): Promise<BindingFacts | null> {
  const task = ["threads.createdBy", "threads.accessMode as taskMode"] as const;
  if (bindingId.startsWith("run:")) {
    const runId = RunIdSchema.parse(bindingId.slice(4));
    const query = database
      .selectFrom("runs")
      .innerJoin("threads", "threads.id", "runs.threadId")
      .select([
        ...task,
        "runs.threadId",
        "runs.connectionId",
        "runs.status",
        "runs.accessMode",
        "runs.admittedGrantRevision",
        "runs.admittedAccessMode",
        "threads.originConnectionId",
        // Standing is what the person or the Home has decided, read from rows: nothing here
        // compares a clock. A lease that ran out is the Runner being late, which the entry check
        // answers for the caller and recovery answers for the Run; it takes no authority away.
        sql<boolean>`(
          runs.status in ('queued', 'starting', 'running', 'waiting')
          and runs.finish_intent is null
          and ${executionEnvironmentAdmitted(sql.ref("threads.environmentId"), sql.ref("threads.createdBy"))}
          and (runs.assignment_id is null or not ${cancelledAssignmentLineage(sql.ref("runs.assignmentId"))})
          and (
            (runs.binding_generation is null and runs.status in ('queued', 'starting'))
            or (
              runs.binding_generation is not null
              and exists (
                select 1 from grants g
                where g.run_id = runs.id
                  and g.binding_generation = runs.binding_generation
                  and g.status = 'active'
                  and not exists (
                    select 1 from run_attempts a
                    where a.run_id = g.run_id
                      and a.binding_generation = g.binding_generation
                      and a.runner_id = g.runner_id
                      and a.runner_boot_id = g.runner_boot_id
                      and a.terminal_evidence_at is not null
                  )
              )
              and exists (
                select 1 from provider_sessions ps
                join runners r on r.id = ps.runner_id
                where ps.id = runs.provider_session_id
                  and ps.active = true
                  and ps.binding_generation = runs.binding_generation
                  and ps.harness_instance_id = runs.harness_instance_id
                  and ps.status not in ('stopped', 'broken')
                  and r.revoked_at is null
              )
            )
          )
        )`.as("live"),
      ])
      .where("runs.id", "=", runId);
    const {
      rows: [row],
    } = await executePrepared(database, query);
    return row
      ? {
          threadId: row.threadId,
          runId,
          agentConnectionId: row.connectionId,
          live: row.live,
          active: (activeRunStatuses as readonly string[]).includes(row.status),
          // A task in a lineage only ever runs work of that lineage.
          inconsistent:
            row.originConnectionId !== null && row.connectionId !== row.originConnectionId,
          createdBy: row.createdBy,
          taskMode: row.taskMode,
          runMode: row.accessMode,
          admittedGrantRevision: row.admittedGrantRevision,
          admittedAccessMode: row.admittedAccessMode,
        }
      : null;
  }
  const agentWork = parseAgentWorkBinding(bindingId);
  if (agentWork) {
    const row = await database
      .selectFrom("agentWork")
      .innerJoin("agentConnections", "agentConnections.id", "agentWork.connectionId")
      .select([
        "agentWork.userId",
        sql<boolean>`(agent_work.generation = ${agentWork.generation}
          and agent_work.active_at is not null)`.as("open"),
        sql<boolean>`agent_connections.stopped_at is not null`.as("stopped"),
      ])
      .where("agentWork.connectionId", "=", agentWork.connectionId)
      .executeTakeFirst();
    return row
      ? {
          threadId: null,
          runId: null,
          agentConnectionId: agentWork.connectionId,
          // Its generation still open, and the person has not stopped the agent.
          live: row.open && !row.stopped,
          active: row.open,
          inconsistent: false,
          createdBy: row.userId,
          taskMode: null,
          runMode: null,
        }
      : null;
  }
  if (bindingId.startsWith("thread:")) {
    const threadId = ThreadIdSchema.parse(bindingId.slice(7));
    const row = await database
      .selectFrom("threads")
      .select([...task, "originConnectionId"])
      .where("id", "=", threadId)
      .executeTakeFirst();
    if (!row) return null;
    // A task binding speaks for the task's own lineage; an active Run of another lineage on it
    // makes "the task's work" ambiguous, so it is refused rather than given the task's authority.
    const runs = await activeThreadRuns(database, threadId, row.createdBy).execute();
    return {
      threadId,
      runId: null,
      agentConnectionId: row.originConnectionId,
      live: true,
      active: true,
      inconsistent: runs.some(({ connectionId }) => connectionId !== row.originConnectionId),
      createdBy: row.createdBy,
      taskMode: row.taskMode,
      runMode: runs[0]?.accessMode ?? null,
    };
  }
  const row = bindingId.startsWith("trigger:")
    ? await database
        .selectFrom("triggerOccurrences")
        .innerJoin("triggers", "triggers.id", "triggerOccurrences.triggerId")
        .innerJoin("threads", "threads.id", "triggers.anchorThreadId")
        .select([
          ...task,
          "triggers.anchorThreadId",
          "triggers.originConnectionId",
          "triggerOccurrences.admittedGrantRevision",
          "triggerOccurrences.admittedAccessMode",
          sql<boolean>`trigger_occurrences.status in ('pending', 'running')`.as("active"),
          sql<boolean>`(
            trigger_occurrences.status in ('pending', 'running')
            and trigger_occurrences.terminal_evidence_at is null
            and not ${firingStopped}
            and (triggers.status = 'active' or trigger_occurrences.status = 'running')
            and ${firingMayRun}
            and threads.status <> 'archived'
            and threads.done_at is null
            and threads.removed_at is null
            and ${executionEnvironmentAdmitted(sql.ref("threads.environmentId"), sql.ref("triggers.createdBy"))}
          )`.as("live"),
        ])
        .where("triggerOccurrences.id", "=", TriggerOccurrenceIdSchema.parse(bindingId.slice(8)))
        .executeTakeFirst()
    : bindingId.startsWith("watch:")
      ? await database
          .selectFrom("triggerWatchActivations")
          .innerJoin("triggers", "triggers.id", "triggerWatchActivations.triggerId")
          .innerJoin("threads", "threads.id", "triggers.anchorThreadId")
          .select([
            ...task,
            "triggers.anchorThreadId",
            "triggers.originConnectionId",
            "triggerWatchActivations.admittedGrantRevision",
            "triggerWatchActivations.admittedAccessMode",
            sql<boolean>`trigger_watch_activations.desired = 'active'
              and trigger_watch_activations.observed not in ('expired', 'stopped')`.as("active"),
            sql<boolean>`(
              trigger_watch_activations.desired = 'active'
              and trigger_watch_activations.observed not in ('expired', 'stopped')
              and trigger_watch_activations.terminal_evidence_at is null
              and triggers.status = 'active'
              and triggers.kind = 'watch'
              and triggers.current_revision_id = trigger_watch_activations.revision_id
              and threads.status <> 'archived'
              and threads.done_at is null
              and threads.removed_at is null
              and ${executionEnvironmentAdmitted(sql.ref("threads.environmentId"), sql.ref("triggers.createdBy"))}
            )`.as("live"),
          ])
          .where(
            "triggerWatchActivations.id",
            "=",
            TriggerWatchActivationIdSchema.parse(bindingId.slice(6)),
          )
          .executeTakeFirst()
      : undefined;
  return row
    ? {
        threadId: row.anchorThreadId,
        runId: null,
        agentConnectionId: row.originConnectionId,
        live: row.live,
        active: row.active,
        inconsistent: false,
        createdBy: row.createdBy,
        taskMode: row.taskMode,
        runMode: null,
        admittedGrantRevision: row.admittedGrantRevision,
        admittedAccessMode: row.admittedAccessMode,
      }
    : null;
}

/**
 * Whether this Home may start work now: the one fact every starter reads (the dispatch of queued
 * Runs, automation programs and messages steered into a Run, the schedule claim, channel ingress,
 * a connected agent's direct effects). A Home the Account manages holds a `main_computer` row and
 * may start work only while it is not superseded, not sealed and its lease has not run out; a Home
 * without the row (one on its own server) always may. Held work waits, never fails: it stays
 * queued and goes on when the lease is renewed or the Home is unsealed. Reads never ask this.
 *
 * A Home that works for a company holds a `company_connection` row, and may start work only while
 * the company does not hold it (`held_because`) and has answered lately enough (`fresh_until`). Both have a second clock in the Host, as the lease has.
 *
 * `lease_until` is written only by the lease keeper, which clears it at every Host start before
 * anything runs and again when its monotonic deadline passes: the wall-clock comparison here can
 * only end admission sooner (a clock set forward), never extend it past the keeper's clearing.
 */
export function homeWorkHeld(): RawBuilder<boolean> {
  return sql<boolean>`(exists (
    select 1 from main_computer held_home
    where held_home.superseded_epoch is not null
      or held_home.pending_completion_transfer_id is not null
      or held_home.sealed_at is not null
      or held_home.lease_until is null
      or held_home.lease_until <= statement_timestamp())
    or ${companyWorkHeld()})`;
}
/** The company's part of it, alone for what the main computer's lease never holds. */
export function companyWorkHeld(): RawBuilder<boolean> {
  return sql<boolean>`exists (
    select 1 from company_connection held_company
    where held_company.held_because is not null
      or held_company.fresh_until <= statement_timestamp())`;
}

/**
 * `homeWorkHeld`, read inside the transaction that claims work: the rows are held shared so a seal,
 * or a company's new rules, wait for this claim to commit, and every claim after it sees them.
 */
export async function homeWorkHeldAtClaim(transaction: Kysely<DatabaseSchema>): Promise<boolean> {
  await sql`select
    (select 1 from main_computer where singleton_key = 'primary' for share) as home,
    (select 1 from company_connection where singleton_key = 'primary' for share) as company`.execute(
    transaction,
  );
  const held = await sql<{ held: boolean }>`select ${homeWorkHeld()} as held`.execute(transaction);
  return held.rows[0]?.held === true;
}

/**
 * A change that does not come through the Host's HTTP edge (a message from a chat, a Runner
 * redeeming its enrollment over its own connection, an agent's call opening its work or an
 * operation) is refused before it is kept while this Home is sealed for a move or has moved:
 * the other computer adopts the snapshot, which would not have it. The row is held shared, in the
 * transaction that writes, so a seal waits for the change being kept and every change after it
 * sees the seal. One kept while only the lease is out is fine: the data here is still the only
 * copy (a message waits unclaimed, as other held work does).
 */
export async function assertHomeTakesChanges(transaction: Kysely<DatabaseSchema>): Promise<void> {
  const row = await transaction
    .selectFrom("mainComputer")
    .select(["sealedAt", "supersededEpoch"])
    .where("singletonKey", "=", "primary")
    .forShare()
    .executeTakeFirst();
  if (row?.supersededEpoch != null) throw raisedBeforeEffect(new HomeWorkWaiting("moved"));
  if (row?.sealedAt != null) throw raisedBeforeEffect(new HomeWorkWaiting("moving"));
}

/** Refuses, before any effect, work this Home may not start now (`homeWorkHeld`). */
export async function assertHomeMayStartWork(database: Kysely<DatabaseSchema>): Promise<void> {
  const waiting = await homeWorkWaiting(database);
  if (waiting) throw raisedBeforeEffect(waiting);
}

/** Why this Home may not start work now; undefined when it may. One read of both rows. */
export async function homeWorkWaiting(
  database: Kysely<DatabaseSchema>,
  now = new Date(),
): Promise<HomeWorkWaiting | undefined> {
  const row = await database
    .selectFrom(sql<{ one: number }>`(select 1 as one)`.as("home"))
    .leftJoin("mainComputer as main", (join) => join.on("main.singletonKey", "=", "primary"))
    .leftJoin("companyConnection as company", (join) =>
      join.on("company.singletonKey", "=", "primary"),
    )
    .select([
      "main.singletonKey as managed",
      "main.sealedAt",
      "main.supersededEpoch",
      "main.pendingCompletionTransferId",
      "main.leaseUntil",
      "company.name",
      "company.heldBecause",
      "company.freshUntil",
    ])
    .executeTakeFirstOrThrow();
  const standing = mainComputerStanding(row.managed ? row : undefined, now);
  if (standing !== "ok") return new HomeWorkWaiting(standing);
  // What is in force in memory is so a moment before the row that says it is committed.
  const held = companyOf(database).current?.held ?? companyHold(row, now);
  return held === null ? undefined : new HomeWorkWaiting("company", held);
}

/**
 * Is this execution still allowed at all? Resolves the subject server-side and intersects every
 * live mode in its lineage; when nothing resolves the answer is a refusal, never `full-access`.
 * A supplied thread must be the binding's own. A supplied target must be in the live grant.
 */
export async function admitExecution(
  database: Kysely<DatabaseSchema>,
  input: ConnectionTarget & {
    readonly ownerUserId: UserId;
    readonly subject: AuthoritySubject;
    readonly threadId?: ThreadId | undefined;
    /** Pure reads and receipt lookups pass true so reading keeps working while the Home waits. */
    readonly allowWhileHomeHeld?: boolean | undefined;
  },
): Promise<ExecutionAuthority> {
  if (!input.allowWhileHomeHeld) await assertHomeMayStartWork(database);
  return admitExecutionWith(database, input, undefined);
}

/**
 * The admission, given the binding's row when the caller already read it in this transaction,
 * so a command's admission reads its Run once.
 */
async function admitExecutionWith(
  database: Kysely<DatabaseSchema>,
  input: Parameters<typeof admitExecution>[1],
  known: BindingFacts | null | undefined,
  allowNarrowing = false,
): Promise<ExecutionAuthority> {
  await assertHomeOwner(database, input.ownerUserId);
  const { subject, ownerUserId } = input;
  const ceiling = accessCeiling(database);
  const base = { ownerUserId, subject, runId: null, runMode: null, ceiling } as const;
  if (subject.kind === "person") {
    if (
      input.grantTarget?.kind === "browser-profile" &&
      !(await activeOwnedBrowserProfile(database, ownerUserId, input.grantTarget.profileId))
    )
      throw new OpensteerError({ code: "not_found", message: "That item is unavailable." });
    const task = input.threadId ? await ownedThread(database, input.threadId, ownerUserId) : null;
    return {
      ...base,
      threadId: input.threadId ?? null,
      actor: "person",
      agentConnection: null,
      taskMode: task && minThreadAccessMode(task.accessMode, ceiling),
      mode: "full-access",
    };
  }
  if (subject.kind === "connection") {
    const connection = subject.delegated
      ? await liveDelegatingConnection(database, ownerUserId, subject.agentConnectionId, input)
      : await liveAgentConnection(database, ownerUserId, subject.agentConnectionId, {
          ...input,
          acting: true,
        });
    const threadId = subject.threadId ?? input.threadId;
    if (input.threadId && threadId !== input.threadId)
      throw forbidden("Task authority is no longer available");
    let taskMode: ThreadAccessMode | null = null;
    let runMode: ThreadAccessMode | null = null;
    if (threadId) {
      const thread = await ownedThread(database, threadId, ownerUserId);
      if (
        connection.grant.scope === "selected" &&
        thread.originConnectionId !== connection.agentConnectionId
      )
        throw forbidden("Task is unavailable");
      taskMode = thread.accessMode;
      if (subject.threadId) {
        const run = await activeThreadRuns(database, threadId, ownerUserId)
          .where("connectionId", "=", connection.agentConnectionId)
          .executeTakeFirst();
        runMode = run?.accessMode ?? null;
      }
    }
    return {
      ...base,
      threadId: threadId ?? null,
      actor: "agent",
      agentConnection: connection,
      taskMode,
      runMode,
      mode: subject.threadId
        ? minThreadAccessMode(connection.accessMode, taskMode, runMode)
        : connection.accessMode,
    };
  }
  const facts = known === undefined ? await bindingFacts(database, subject.bindingId) : known;
  // Owner means a known owner: an unknown, ended or inconsistent execution is refused.
  if (
    !facts ||
    !facts.active ||
    facts.inconsistent ||
    facts.createdBy !== ownerUserId ||
    (input.threadId && input.threadId !== facts.threadId)
  )
    throw forbidden("Task authority is no longer available");
  const execution = {
    ...base,
    threadId: facts.threadId,
    runId: facts.runId,
    taskMode: facts.taskMode && minThreadAccessMode(facts.taskMode, ceiling),
    runMode: facts.runMode,
  };
  if (!facts.agentConnectionId) {
    if (!allowNarrowing && !facts.live) throw forbidden("Task authority is no longer available");
    if (
      input.grantTarget?.kind === "browser-profile" &&
      !(await activeOwnedBrowserProfile(database, ownerUserId, input.grantTarget.profileId))
    )
      throw new OpensteerError({ code: "not_found", message: "That item is unavailable." });
    return {
      ...execution,
      actor: "native",
      agentConnection: null,
      mode: subject.bindingId.startsWith("thread:")
        ? minThreadAccessMode(facts.taskMode, facts.runMode, ceiling)
        : minThreadAccessMode(facts.runMode ?? facts.taskMode, ceiling),
    };
  }
  // An agent's own work acts directly and needs no Tasks switch; delegated work needs it.
  const direct = isAgentWorkBinding(subject.bindingId);
  const connection = direct
    ? await liveAgentConnection(database, ownerUserId, facts.agentConnectionId, {
        ...input,
        acting: true,
      })
    : await liveDelegatingConnection(database, ownerUserId, facts.agentConnectionId, input);
  if (direct && !directOperationsAllowed(connection))
    throw forbidden("This connected agent was approved before direct work.");
  if (
    !allowNarrowing &&
    (!facts.live ||
      (facts.admittedGrantRevision !== undefined &&
        facts.admittedGrantRevision !== null &&
        !meetsConnectionFloor(
          connection,
          facts.admittedGrantRevision,
          facts.admittedAccessMode ?? null,
        )))
  )
    throw forbidden("Task authority is no longer available");
  return {
    ...execution,
    actor: "agent",
    agentConnection: connection,
    mode: minThreadAccessMode(connection.accessMode, facts.taskMode, facts.runMode),
  };
}

async function ownedThread(database: Kysely<DatabaseSchema>, id: ThreadId, owner: UserId) {
  const thread = await database
    .selectFrom("threads")
    .select(["createdBy", "accessMode", "originConnectionId"])
    .where("id", "=", id)
    .executeTakeFirst();
  if (!thread || thread.createdBy !== owner)
    throw forbidden("Task authority is no longer available");
  return thread;
}

/** SQL preflight only. An allowed account can run under an Ask default.
 * The actual tool and accounts are checked at dispatch. */
export const pluginUnavailable = sql<boolean>`(settings.decision = 'refuse' or
  (settings.decision = 'ask' and not settings.account_rules @> '[{"decision":"allow"}]'::jsonb))`;

export function pluginsOff(database: Kysely<DatabaseSchema>, ownerId: UserId) {
  return database
    .selectFrom("pluginAgentSettings as settings")
    .select("settings.pluginId")
    .where("settings.ownerUserId", "=", ownerId)
    .where(pluginUnavailable);
}
export async function pluginOn(
  database: Kysely<DatabaseSchema>,
  ownerId: UserId,
  pluginId: string,
): Promise<boolean> {
  if ((await companyRefusal(database, pluginId)) !== null) return false;
  const off = await pluginsOff(database, ownerId)
    .where("settings.pluginId", "=", pluginId)
    .executeTakeFirst();
  return off === undefined;
}

/**
 * May this admitted execution touch this concrete resource? The grant's ceiling only: the
 * owner's own approval, its access level and the Device switch are intersected by the caller.
 */
export function authorizeTarget(
  execution: Pick<ExecutionAuthority, "actor" | "agentConnection">,
  target: ExecutionGrantTarget,
): ResourceAccessLevel | null {
  // The person, or a native execution proven by its own row, reaches everything they own.
  if (execution.actor === "agent")
    return execution.agentConnection
      ? executionGrantAccess(execution.agentConnection.grant, target)
      : null;
  return execution.actor === "person" || execution.actor === "native" ? "read-write" : null;
}

/**
 * The device's term of an admission: "Let agents use this device" is on and the person allowed
 * this capability there (`deviceAccess`). Off reads as off for every capability, the ones the
 * person allowed included; a capability the policy does not back (an app, allowed by its own
 * choice) is the master switch alone. Its SQL twin for where tasks run is `environmentAgentsOff`.
 */
export function deviceSwitchAdmits(accessPolicy: unknown, capability: string): boolean {
  if (typeof accessPolicy !== "object" || accessPolicy === null) return false;
  const access = deviceAccess(accessPolicy as Parameters<typeof deviceAccess>[0]);
  return isDevicePolicyCapability(capability) ? access[capability] : access.use;
}

/**
 * The device term of what a device lends an agent that is not a task place (a Chrome sign-in
 * connected on it), as SQL over a device id: the device is still a device of this Opensteer,
 * and it is the main computer or its "Let agents use this device" switch is on
 * (`deviceSwitchAdmits` with no capability). A source with no device lends nothing. The Home
 * reads it before such a source is inspected for an agent and again right before its effect.
 */
export function deviceLendsToAgents(deviceId: RawBuilder<unknown>): RawBuilder<boolean> {
  return sql<boolean>`exists (
    select 1 from devices lending_device
    where lending_device.id = ${deviceId}
      and lending_device.removed_at is null
      and (lending_device.kind = 'home'
        or coalesce(lending_device.access_policy->>'use', 'true') <> 'false'))`;
}

/**
 * The one predicate for "this person's execution may use this environment", as SQL over an
 * environment id and a person: the person owns the Home and is enabled, and the environment's
 * computer is theirs (their own, or the Home's own computer), not revoked, and enrolled to run
 * tasks (`agents`). Any such computer is a place tasks run; a task stays on its own environment's
 * computer. A Run's commands and events are fenced to the runner it is bound to separately
 * (`executionBindingHolds`). The device's Agents switch is the Host's term, not this one: a Run
 * queued on a computer switched off is held, never refused.
 */
export function executionEnvironmentAdmitted(
  environmentId: RawBuilder<unknown> | string,
  userId: RawBuilder<unknown> | UserId,
): RawBuilder<boolean> {
  return sql<boolean>`exists (
    select 1 from execution_environments admitted_environment
    join runners admitted_runner on admitted_runner.id = admitted_environment.runner_id
    join personal_settings admitted_settings on admitted_settings.singleton_key = 'personal'
      and admitted_settings.owner_id = ${userId}
    join users admitted_owner on admitted_owner.id = admitted_settings.owner_id
    where admitted_environment.id = ${environmentId}
      and admitted_owner.disabled_at is null
      and admitted_runner.revoked_at is null
      and admitted_runner.allowed_modules ? 'agents'
      and (admitted_runner.owner_kind = 'user' and admitted_runner.owner_user_id = admitted_settings.owner_id
        or admitted_runner.owner_kind = 'deployment' and admitted_runner.kind = 'main'))`;
}

/** The predicate over a `threads` row in the query: may `userId` execute in this task? */
export function threadExecutionAdmitted(userId: UserId): RawBuilder<boolean> {
  return executionEnvironmentAdmitted(sql.ref("threads.environmentId"), userId);
}

export async function executionEnvironmentIsAvailableToUser(
  database: Kysely<DatabaseSchema>,
  environmentId: string,
  userId: UserId,
): Promise<boolean> {
  const { rows } = await sql<{ available: boolean }>`
    select ${executionEnvironmentAdmitted(environmentId, userId)} as available
  `.execute(database);
  return rows[0]?.available === true;
}

/**
 * The computer term of a connection's lineage, as SQL over its grant (as stored), its sender rule,
 * an environment and the person: may work for that connection run on this environment's
 * computer? The environment must pass the one predicate (`executionEnvironmentAdmitted`); then
 * the Home's own computer needs only what a task needs (Tasks, read by the caller's standing);
 * any other computer needs what a shell there needs (`authorizeTarget` over `grantAsHeld` with
 * `{ kind: "shell", deviceId }`): `everything` (never a chat anyone may speak in,
 * `effectiveConnectionGrant`), or a selected grant naming that computer's live device or its files
 * (those never for such a chat either). A
 * task there runs commands there. The only definition: the connection's standing reads it for a
 * target (`readConnectionStanding`), the door asks it (`admitExecutionComputer`), and the
 * Disconnect set reads it over its own row (`connectionAttempts`).
 */
export function lineageHoldsComputer(
  grant: RawBuilder<unknown>,
  bridgeSenders: RawBuilder<unknown>,
  environmentId: RawBuilder<unknown> | string,
  ownerUserId: RawBuilder<unknown> | UserId,
): RawBuilder<boolean> {
  return sql<boolean>`(${executionEnvironmentAdmitted(environmentId, ownerUserId)} and exists (
    select 1 from execution_environments held_environment
    join personal_settings held_settings on held_settings.singleton_key = 'personal'
    where held_environment.id = ${environmentId} and (
      held_environment.runner_id = held_settings.agent_home_computer_id
      or (${grant}->>'scope' = 'everything' and ${bridgeSenders} is distinct from 'anyone')
      or (${grant}->>'scope' = 'selected' and exists (
        select 1 from device_drivers held_driver
        join devices held_device on held_device.id = held_driver.device_id
        where held_driver.runner_id = held_environment.runner_id and held_driver.role = 'self'
          and held_driver.detached_at is null and held_device.removed_at is null
          and held_device.kind <> 'home'
          and (${grant}->'resources' @> jsonb_build_array(
            jsonb_build_object('kind', 'device', 'deviceId', held_device.id))
            or (${grant}->'files' ? held_device.id
              and ${bridgeSenders} is distinct from 'anyone')))))))`;
}

/** A standing read's computer: the environment named, the one a task runs on, or an automation's. */
export type ComputerTarget =
  | { readonly environmentId: string }
  | { readonly threadId: string }
  | { readonly triggerId: string };
function computerOf(target: ComputerTarget): RawBuilder<unknown> {
  if ("environmentId" in target) return sql`${target.environmentId}::text`;
  if ("threadId" in target)
    return sql`(select computer_task.environment_id from threads computer_task
        where computer_task.id = ${target.threadId})`;
  return sql`(select computer_anchor.environment_id from triggers computer_trigger
      join threads computer_anchor on computer_anchor.id = computer_trigger.anchor_thread_id
      where computer_trigger.id = ${target.triggerId})`;
}

/**
 * May this execution start work on this environment's computer? The person and their own agents
 * wherever the predicate admits it; a connected agent's lineage where its grant holds that
 * computer (`lineageHoldsComputer`, over the effective grant admission read). False reads exactly
 * like a computer that does not exist (rule 5); the device's Agents switch is the Host's term.
 */
export async function admitExecutionComputer(
  database: Kysely<DatabaseSchema>,
  execution: Pick<ExecutionAuthority, "actor" | "agentConnection" | "ownerUserId">,
  environmentId: string,
): Promise<boolean> {
  const connection = execution.actor === "agent" ? execution.agentConnection : null;
  if (execution.actor === "agent" && !connection) return false;
  const { rows } = await sql<{ admitted: boolean }>`
    select ${
      connection
        ? lineageHoldsComputer(
            sql`${JSON.stringify(connection.grant)}::jsonb`,
            sql`null::text`,
            environmentId,
            execution.ownerUserId,
          )
        : executionEnvironmentAdmitted(environmentId, execution.ownerUserId)
    } as admitted
  `.execute(database);
  return rows[0]?.admitted === true;
}

/**
 * A signed-in person opening a link in their own task. The task, never a supplied computer,
 * determines where localhost lives. Recheck the task binding (including any delegating grant)
 * after a turn finishes too. This grants no file access or ability to start a server.
 */
export async function taskPreviewComputer(
  database: Kysely<DatabaseSchema>,
  ownerUserId: UserId,
  threadId: ThreadId,
): Promise<RunnerId | null> {
  const task = await database
    .selectFrom("threads")
    .innerJoin("executionEnvironments as environment", "environment.id", "threads.environmentId")
    .innerJoin("deviceDrivers as driver", "driver.runnerId", "environment.runnerId")
    .innerJoin("devices", "devices.id", "driver.deviceId")
    .select(["environment.runnerId", "threads.environmentId", "devices.accessPolicy"])
    .where("threads.id", "=", threadId)
    .where("threads.createdBy", "=", ownerUserId)
    .where("threads.status", "!=", "archived")
    .where("threads.doneAt", "is", null)
    .where("threads.removedAt", "is", null)
    .where("threads.followsMainComputer", "=", false)
    .where("driver.role", "=", "self")
    .where("driver.detachedAt", "is", null)
    .where("devices.removedAt", "is", null)
    .where(threadExecutionAdmitted(ownerUserId))
    .executeTakeFirst();
  if (!task || !deviceSwitchAdmits(task.accessPolicy, "agents")) return null;
  try {
    await admitExecution(database, {
      ownerUserId,
      subject: { kind: "binding", bindingId: `thread:${threadId}` },
      computer: { environmentId: task.environmentId },
      threadId,
    });
  } catch (error) {
    if (error instanceof OpensteerError) return null;
    throw error;
  }
  return task.runnerId;
}

export type ServerComputerActivity = { readonly stopped?: boolean; readonly asleep?: boolean };

/** Server code and its source reads both need reach to the computer. Only code needs Apps and Agents. */
export async function admitServerPlacement(
  database: Kysely<DatabaseSchema>,
  execution: Pick<ExecutionAuthority, "actor" | "ownerUserId" | "agentConnection" | "mode">,
  runnerId: RunnerId,
  {
    readsFiles = false,
    deviceId,
    activity,
    purpose = "run-server",
  }: {
    readonly readsFiles?: boolean;
    readonly deviceId?: DeviceId;
    readonly activity?: ServerComputerActivity | undefined;
    readonly purpose?: "run-server" | "files" | "stop";
  } = {},
): Promise<CommandRuleAnswer> {
  const target = await database
    .selectFrom("deviceDrivers")
    .innerJoin("devices", "devices.id", "deviceDrivers.deviceId")
    .innerJoin("runners", "runners.id", "deviceDrivers.runnerId")
    .select(["devices.id", "devices.kind", "devices.accessPolicy"])
    .where("deviceDrivers.runnerId", "=", runnerId)
    .where("deviceDrivers.role", "=", "self")
    .where("deviceDrivers.detachedAt", "is", null)
    .where("devices.removedAt", "is", null)
    .where("runners.revokedAt", "is", null)
    .$if(deviceId !== undefined, (query) => query.where("devices.id", "=", deviceId!))
    .where((eb) =>
      eb.or([
        eb("devices.ownerKind", "=", "deployment"),
        eb("devices.ownerUserId", "=", execution.ownerUserId),
      ]),
    )
    .executeTakeFirst();
  if (!target) return { answer: "not_found" };
  const phone = target.kind === "phone" || target.kind === "agent-phone";
  const access = deviceAccess(target.accessPolicy);
  if (execution.actor === "person") {
    if (!phone && (readsFiles || purpose === "files") && !access.files)
      return { answer: "not_found" };
    return { answer: "now" };
  }
  if (phone) return { answer: "not_found" };
  if ((readsFiles || purpose === "files") && !access.files) return { answer: "not_found" };
  const grant = execution.agentConnection?.grant;
  if (
    grant?.scope === "selected" &&
    (target.kind === "home" || !agentGrantAccess(grant, { kind: "shell", deviceId: target.id }))
  )
    return { answer: "not_found" };
  if (
    purpose !== "stop" &&
    (activity?.stopped ||
      activity?.asleep ||
      (purpose === "run-server" && (!access.agents || !access.apps)))
  )
    return { answer: "not_found" };
  return execution.mode === "full-access" ? { answer: "now" } : { answer: "ask", reason: "mode" };
}

async function pluginHomeComputer(database: Kysely<DatabaseSchema>, owner: UserId) {
  const home = await database
    .selectFrom("personalSettings")
    .select("agentHomeComputerId")
    .where("ownerId", "=", owner)
    .executeTakeFirst();
  return home?.agentHomeComputerId;
}

export async function admitPluginHomeSource(
  database: Kysely<DatabaseSchema>,
  execution: Pick<ExecutionAuthority, "actor" | "ownerUserId" | "agentConnection" | "mode">,
  activity?: (runnerId: RunnerId) => ServerComputerActivity | undefined,
): Promise<CommandRuleAnswer> {
  const home = await pluginHomeComputer(database, execution.ownerUserId);
  return home
    ? admitServerPlacement(database, execution, home, {
        purpose: "files",
        activity: activity?.(home),
      })
    : { answer: "not_found" };
}

async function findPlacementRunner(database: Kysely<DatabaseSchema>, deviceId: DeviceId) {
  const row = await database
    .selectFrom("deviceDrivers")
    .select("runnerId")
    .where("deviceId", "=", deviceId)
    .where("role", "=", "self")
    .where("detachedAt", "is", null)
    .executeTakeFirst();
  return row?.runnerId;
}

async function reachesPluginForWrite(
  database: Kysely<DatabaseSchema>,
  execution: ExecutionAuthority,
  pluginId: string,
  computerId: RunnerId | null,
) {
  return (
    authorizeTarget(execution, { kind: "plugin", target: { kind: "installed", pluginId } }) ===
      "read-write" ||
    (computerId !== null &&
      (await admitServerPlacement(database, execution, computerId)).answer !== "not_found")
  );
}

/**
 * Of these environments, the ones on which work may start for the person's own execution (no
 * grant) or a connection's lineage holding this effective grant: `admitExecutionComputer` for
 * each, in one statement. A listing says a computer can run tasks only as naming it is answered.
 */
export async function admittedExecutionComputers(
  database: Kysely<DatabaseSchema>,
  ownerUserId: UserId,
  grant: AgentGrant | null,
  environmentIds: readonly string[],
): Promise<ReadonlySet<string>> {
  if (environmentIds.length === 0) return new Set();
  const candidate = sql`candidate.id`;
  const { rows } = await sql<{ id: string }>`
    select candidate.id from unnest(${[...environmentIds]}::text[]) as candidate(id)
    where ${
      grant
        ? lineageHoldsComputer(
            sql`${JSON.stringify(grant)}::jsonb`,
            sql`null::text`,
            candidate,
            ownerUserId,
          )
        : executionEnvironmentAdmitted(candidate, ownerUserId)
    }
  `.execute(database);
  return new Set(rows.map(({ id }) => id));
}

/** A waiting operation can name its number only while its target is still granted.
 * Check reach even for a stopped connection, without admitting it to act. */
export async function waitingOperationStanding(
  database: Kysely<DatabaseSchema>,
  operation: AgentOperationRow,
  tools: {
    offersAskPerson(grant: AgentGrant, mode: ThreadAccessMode): boolean;
    calledNames(calls: string): readonly string[];
    accessTarget(requestId: RequestId): Promise<AccessTarget | null>;
  },
): Promise<"hidden" | "stopped" | "reachable" | Exclude<AgentAccessChange, "changed">> {
  const { userId, connectionId, tool } = operation;
  const target = agentOperationGrantTarget(operation.target);
  const read = await readConnectionStanding(database, userId, connectionId, false, {
    withCause: true,
    browserProfileId: target.kind === "browser-profile" ? target.profileId : undefined,
  });
  if (read?.state !== "live") {
    const cause = connectionChangeCause(read);
    return cause === "revoked" ? "disconnected" : cause === "expired" ? "expired" : "ended";
  }
  const live = read.connection;
  const grant = effectiveConnectionGrant(live.grant, live.bridgeSenders);
  if (target.kind === "device") {
    // A question has no concrete target. An access ask stands for the proposed change.
    if (tool === "ask_person") {
      if (!tools.offersAskPerson(grant, live.accessMode)) return "hidden";
    } else {
      const ask = operation.requestId && (await tools.accessTarget(operation.requestId));
      if (!ask || !reachesAccessTarget(grant, ask, [])) return "hidden";
      if (ask.kind !== "device" && !(await accessSubject(database, userId, ask))) return "hidden";
      if (
        tool === "plugin_execute" &&
        ask.kind === "plugin" &&
        agentGrantAccess(grant, {
          kind: "plugin",
          target: {
            kind: "installed",
            pluginId: ask.pluginId,
            ...(ask.source.kind === "device" ? { deviceId: ask.source.deviceId } : {}),
          },
        }) !== "read-write"
      )
        return "hidden";
    }
  } else {
    const readOnly = operation.effect === "read";
    const access = executionGrantAccess(grant, target);
    if (!access || (!readOnly && access !== "read-write")) return "hidden";
    if (tool === "plugin_call" && (target.kind === "plugin" || target.kind === "plugin-server")) {
      const names = tools.calledNames(operation.calls);
      if (
        !names.length ||
        names.some((name) =>
          target.kind === "plugin-server"
            ? !grantedInstallation(grant, target.pluginId, { name, readOnly })
            : !agentGrantAccess(grant, target, { name, readOnly }),
        )
      )
        return "hidden";
    }
    if (target.kind === "browser-profile" && !read.browserProfileActive) return "hidden";
    if (
      target.kind === "device-thing" &&
      !(await reachesTarget(
        database,
        {
          actor: "agent",
          ownerUserId: userId,
          agentConnection: { ...live, grant, agentConnectionId: live.id },
        },
        target,
      ))
    )
      return "hidden";
  }
  return live.stoppedAt || operation.ending === "stopped" ? "stopped" : "reachable";
}

export async function reachesTarget(
  database: Kysely<DatabaseSchema>,
  execution: Pick<ExecutionAuthority, "actor" | "agentConnection" | "ownerUserId">,
  target: ExecutionGrantTarget,
): Promise<boolean> {
  if (authorizeTarget(execution, target) === null) return false;
  if (target.kind === "browser-profile")
    return activeOwnedBrowserProfile(database, execution.ownerUserId, target.profileId);
  if (target.kind !== "device-thing" || !execution.agentConnection) return true;
  const device = await database
    .selectFrom("devices")
    .leftJoin("deviceRules", (j) =>
      j.onRef("deviceRules.deviceId", "=", "devices.id").on("deviceRules.thing", "=", target.thing),
    )
    .select(["devices.accessPolicy", "devices.platform", "deviceRules.app", "deviceRules.rule"])
    .where("devices.id", "=", target.deviceId as DeviceId)
    .where("devices.removedAt", "is", null)
    .where((eb) =>
      eb.or([
        eb("devices.ownerUserId", "=", execution.ownerUserId),
        eb("devices.ownerKind", "=", "deployment"),
      ]),
    )
    .executeTakeFirst();
  if (!device || (device.app && !sameGrantedApp(device.app, target.app ?? null))) return false;
  if (target.thing === "screen") {
    if (device.platform !== "ios" && device.platform !== "android") return false;
  } else if (target.thing.startsWith("app:")) {
    if (device.platform === "ios" || device.platform === "android") return false;
  } else if (device.platform !== "ios") return false;
  return (
    thingDecision(
      ruledDevice(device.accessPolicy),
      device.platform,
      deviceDefinition(target.thing, device.platform),
      device.rule,
    ) === "allow"
  );
}

/**
 * May this admitted execution know of a browser page at this address? Two rules, one answer:
 * - A page on an extension's address does not exist to a connection's work (its own work and
 *   the Runs of its tasks).
 * - A page where the person acts as themselves (`ThisHomeAddressSet.isPersons`: this Home's
 *   canonical origin, its remote route, loopback on its own ports, and its Account) does not exist
 *   to any agent's work, a connected agent's (`agent`) or a Run of the person's own agents
 *   (`native`): it is neither listed, opened nor reached there, and reads exactly as an absent
 *   page or a refused address.
 *   `home` is the set of addresses to check. A recorded place keeps only a site.
 * The person sees every page.
 */
export function authorizePageAddress(
  // The connection that leads the work, if any: its admitted execution's, or a caller's lineage;
  // and whose work it is.
  execution: {
    readonly agentConnection: object | null;
    readonly actor?: ExecutionAuthority["actor"];
  },
  url: unknown,
  home: ThisHomeAddressSet | null = null,
): boolean {
  if (execution.agentConnection !== null && isExtensionUrl(url)) return false;
  return execution.actor === "person" || home === null || !home.isPersons(url);
}

/**
 * May this admitted execution read a recorded place? The page rule judges only a browser tab's
 * place: a tab's place keeps only its page's web origin, and records none for a page without one,
 * an extension's page among them, so a connection's work reads a tab's place only where it has a
 * web origin, past rows included (P3). A Mac app window's or a phone screen's place has no address
 * and is not a page: it is read as any place (P9). The person and their own agents read every
 * place.
 */
export function authorizePlaceSite(
  execution: { readonly agentConnection: object | null },
  place: { readonly kind: string; readonly site: string | null },
): boolean {
  return (
    execution.agentConnection === null ||
    place.kind !== "page" ||
    (place.site !== null &&
      // A place keeps a site, never a page of this Home: only the extension rule judges it.
      authorizePageAddress({ ...execution, actor: "agent" }, place.site, null))
  );
}

/**
 * Direct operations need a consent the person made on the grant screen. A connection that kept
 * its old `everything` at consent version 1 may delegate as before, but not act directly.
 */
export function directOperationsAllowed(connection: AgentConnectionAuthority): boolean {
  return connection.consentVersion >= 2;
}

/**
 * A plugin binding can only carry authority the publishing execution already holds. Accepting any
 * grant when there is no connection is the reach/admission answer (the person's own agents hold
 * the person's reach); creating or widening an unparented plugin connection is governed by
 * human approval at dispatch and under the binding's row lock.
 */
function pluginDelegationRefusal(
  execution: ExecutionAuthority,
  grant: AgentGrant,
  mode: ThreadAccessMode,
): OpensteerError | undefined {
  const connection = execution.agentConnection;
  // A plugin acting through its own connection never gives one: what it asks for doesn't matter.
  if (connection && connection.principalKind !== "mcp")
    return new OpensteerError({
      code: "forbidden",
      reason: "caller-kind",
      message: "A plugin can't create or change a plugin connection.",
    });
  if (
    (connection && agentGrantNarrowed(grant, connection.grant)) ||
    !threadAccessModeAtMost(mode, execution.mode)
  )
    return new OpensteerError({
      code: "forbidden",
      reason: "wider-delegation",
      message:
        "A plugin connection can't get more access or a higher access mode than this agent has.",
    });
  return undefined;
}

export function assertPluginDelegation(
  execution: ExecutionAuthority,
  grant: AgentGrant,
  mode: ThreadAccessMode,
): void {
  const refusal = pluginDelegationRefusal(execution, grant, mode);
  if (refusal) throw refusal;
}

/** Whether an admitted execution reaches only what its connection's grant names. */
export function selectedGrantOf(
  execution: Pick<ExecutionAuthority, "agentConnection">,
): Extract<AgentGrant, { scope: "selected" }> | null {
  const grant = execution.agentConnection?.grant;
  return grant?.scope === "selected" ? grant : null;
}

type AuthorityScope =
  | {
      readonly kind: "person";
      readonly agentConnectionId?: never;
      readonly agentBindingId?: never;
      readonly threadId?: never;
    }
  | ({ readonly kind?: never; readonly threadId?: ThreadId | undefined } & (
      | { readonly agentBindingId: string; readonly agentConnectionId?: never }
      | { readonly agentConnectionId: string; readonly agentBindingId?: never }
      | {
          readonly threadId: ThreadId;
          readonly agentBindingId?: never;
          readonly agentConnectionId?: never;
        }
    ));

export type ResourceAccessInput = AuthorityScope & {
  readonly ownerUserId: UserId;
  /** Never an integration connection: an external agent is named `agentConnectionId`. */
  readonly connectionId?: never;
  readonly explicitAccess?: ResourceAccessLevel | null;
  readonly connectionCeiling?: ResourceAccessLevel | null;
  /** The concrete thing the effect touches. Without one, a `selected` grant is refused. */
  readonly grantTarget?: ExecutionGrantTarget;
  /**
   * A listing of what the caller may use: it starts nothing, so it is answered while this Home
   * waits (`assertHomeMayStartWork` is for starting work; reads never ask it).
   */
  readonly listing?: true;
};

export function authoritySubject(input: AuthorityScope): AuthoritySubject {
  if (input.agentBindingId) return { kind: "binding", bindingId: input.agentBindingId };
  if (input.agentConnectionId)
    return { kind: "connection", agentConnectionId: input.agentConnectionId };
  if (input.threadId) return { kind: "binding", bindingId: `thread:${input.threadId}` };
  if (input.kind === "person") return { kind: "person" };
  throw forbidden("Task authority is no longer available");
}

/** Both questions at once, for a caller with one concrete target in hand. */
export async function resolveResourceAccess(
  database: Kysely<DatabaseSchema>,
  input: ResourceAccessInput,
) {
  const execution = await admitExecution(database, {
    ownerUserId: input.ownerUserId,
    subject: authoritySubject(input),
    ...(input.threadId && (input.agentBindingId || input.agentConnectionId)
      ? { threadId: input.threadId }
      : {}),
    ...(input.explicitAccess === "read" || input.listing ? { allowWhileHomeHeld: true } : {}),
  });
  const runAccess = executionAccessCeiling(execution);
  const grantAccess = input.grantTarget
    ? authorizeTarget(execution, input.grantTarget)
    : selectedGrantOf(execution)
      ? null
      : "read-write";
  return {
    execution,
    runAccess,
    grantAccess,
    access: intersectResourceAccess(
      intersectResourceAccess(
        intersectResourceAccess(input.explicitAccess ?? null, input.connectionCeiling),
        runAccess,
      ),
      grantAccess,
    ),
  };
}

/** The script keeps the task and grant it was admitted under across waits and callbacks. */
export interface TaskScriptScope {
  readonly mode: ThreadAccessMode;
  readonly connectionId: string | null;
  readonly revision: number | null;
}
export function assertTaskScriptScope(scope: TaskScriptScope, execution: ExecutionAuthority) {
  if (
    !threadAccessModeAtMost(scope.mode, execution.mode) ||
    (execution.taskMode && !threadAccessModeAtMost(scope.mode, execution.taskMode)) ||
    (execution.agentConnection?.agentConnectionId ?? null) !== scope.connectionId ||
    (execution.agentConnection?.grantRevision ?? null) !== scope.revision
  )
    throw new OpensteerError({
      code: "forbidden",
      message: "This task's mode or grant changed. The script cannot continue.",
    });
}

/** The execution's structural read/write ceiling, with no resource implied. */
export function executionAccess(
  execution: Pick<ExecutionAuthority, "mode" | "subject"> &
    Partial<Pick<ExecutionAuthority, "taskMode">>,
  explicitAccess: ResourceAccessLevel | null = "read-write",
): ResourceAccessLevel | null {
  return intersectResourceAccess(explicitAccess, executionAccessCeiling(execution));
}

/** Raw sessions have no per-write approval. Reviewed tools use the target grant directly. */
function executionAccessCeiling(
  execution: Pick<ExecutionAuthority, "mode" | "subject"> &
    Partial<Pick<ExecutionAuthority, "taskMode">>,
) {
  const { subject } = execution;
  if (
    (subject.kind === "binding" && isAgentWorkBinding(subject.bindingId)) ||
    (subject.kind === "connection" && !subject.delegated)
  )
    return "read-write";
  return operationReview(
    minThreadAccessMode(execution.mode, execution.taskMode ?? null),
    "write",
    "task",
  ) === "ask"
    ? "read"
    : "read-write";
}

export type CommandAnswer = "now" | "ask" | "not_found";
/** Why an agent is asked rather than let through; nothing here is shown to a connection. */
export type CommandAskReason =
  "widens-other" | "grant" | "approval" | "secret" | "identity" | "mode" | "lineage";

/** A caller as the command rule reads it. The person never reaches the rule. */
export interface CommandRuleCaller {
  /** Null for your own agents: a Run or program with no connection in its lineage. */
  readonly connection: { readonly grant: "everything" | "selected" } | null;
  /** The lineage's mode: the lowest of every mode in it. */
  readonly mode: ThreadAccessMode;
  readonly subject?: AuthoritySubject | undefined;
  /**
   * The governed thing exists and is within the caller's reach: for a connection, inside its
   * grant and its lineage, or its own connection; for your own agents, one of the person's.
   * Outside reach reads exactly like something that does not exist.
   */
  readonly reach: boolean;
  /** For a task row: the task's mode is no higher than the caller's, so it is its own work. */
  readonly ownWork: boolean;
  /**
   * The governed thing is in the caller's own lineage (a connection's, or for your own agents the
   * person's), so what goes on after the command is its own work, in its own Disconnect set.
   * Undefined where that is not known: a face that runs on then asks.
   */
  readonly ownLineage?: boolean;
  /** The command only stops work started by the caller's connection. */
  readonly ownStop?: true;
}

/** A type-level restriction provable without looking up a target. */
export type CommandUnavailable =
  "person-only" | "selected-grant" | "other-connection" | "caller-kind" | "not-held";

export interface CommandRuleAnswer {
  readonly unavailable?: CommandUnavailable;
  readonly answer: CommandAnswer;
  readonly reason?: CommandAskReason;
}

const answerOrder: readonly CommandAnswer[] = ["now", "ask", "not_found"];
function stricter(left: CommandRuleAnswer, right: CommandRuleAnswer): CommandRuleAnswer {
  return answerOrder.indexOf(right.answer) > answerOrder.indexOf(left.answer) ? right : left;
}
function looser<T extends CommandRuleAnswer>(left: T, right: T): T {
  return answerOrder.indexOf(right.answer) < answerOrder.indexOf(left.answer) ? right : left;
}

/**
 * The one rule for commands, as data: the face's class and the row's scope against who calls.
 * `face` undefined means only the stored state can tell which face this is; the caller is held to
 * the strictest one until the store decides. It reads nothing; `admitCommand` gathers the facts.
 */
export function commandRule(
  row: CommandRow,
  face: number | undefined,
  caller: CommandRuleCaller,
): CommandRuleAnswer {
  const answer =
    face === undefined
      ? row.faces.map((_, index) => commandFaceRule(row, index, caller)).reduce(stricter)
      : commandFaceRule(row, face, caller);
  // A proposal has the same reach as its underlying action, but never executes as an agent.
  if (row.personProposal && answer.answer !== "not_found")
    return { answer: "ask", reason: "approval" };
  return answer.answer === "now" && row.requiresHumanApproval
    ? { answer: "ask", reason: "approval" }
    : answer;
}

function commandFaceRule(
  row: CommandRow,
  face: number,
  caller: CommandRuleCaller,
): CommandRuleAnswer {
  const shape = row.faces[face];
  if (!caller.reach && row.scope !== "home") return { answer: "not_found" };
  if (!shape) return { answer: "not_found", unavailable: "not-held" };
  if (shape.personOnly || shape.class === "person-view")
    return { answer: "not_found", unavailable: "person-only" };
  if (row.personOnHome) return actsAsPersonOnHome(caller);
  const classes = shape.also ? [shape.class, shape.also] : [shape.class];
  const answer = classes
    .map((effect) => classRule(effect, row.scope, shape, caller))
    .reduce((left, right) => stricter(left, right));
  // An agent answering an existing ask is pointed back to that ask.
  return answer.answer === "now" && row.answersAsk?.faces.includes(face)
    ? { answer: "ask", reason: "approval" }
    : answer;
}

/**
 * A Run or a connection with the whole Home can act with the person's session: its mode decides
 * whether the person is asked. A standing task re-admitted later (`thread:`) asks. Everything
 * else (a selected grant, an automation, an unknown or missing subject) reads as not found.
 */
function actsAsPersonOnHome(
  caller: Pick<CommandRuleCaller, "connection" | "mode" | "subject">,
): CommandRuleAnswer {
  const subject = caller.subject;
  if (caller.connection?.grant === "selected")
    return { answer: "not_found", unavailable: "selected-grant" };
  if (!subject) return { answer: "not_found", unavailable: "caller-kind" };
  if (subject.kind === "person") return { answer: "now" };
  if (subject.kind === "binding") {
    const kind = subject.bindingId.slice(0, subject.bindingId.indexOf(":") + 1);
    if (kind === "thread:") return { answer: "ask", reason: "mode" };
    if (kind !== "run:" && !isAgentWorkBinding(subject.bindingId))
      return { answer: "not_found", unavailable: "caller-kind" };
  }
  return caller.mode === "full-access" ? { answer: "now" } : { answer: "ask", reason: "mode" };
}

function classRule(
  effect: EffectClass,
  scope: CommandScope,
  face: CommandFace,
  caller: CommandRuleCaller,
): CommandRuleAnswer {
  const connection = caller.connection;
  if (connection) {
    // Another connection is another principal's, `everything` included.
    if (scope === "other-connection")
      return { answer: "not_found", unavailable: "other-connection" };
    if (connection.grant === "selected" && (scope === "home" || effect === "identity"))
      return { answer: "not_found", unavailable: "selected-grant" };
  }
  if (effect === "narrow" && caller.ownStop) return { answer: "now" };
  switch (effect) {
    case "approve":
      return { answer: "ask", reason: "approval" };
    case "widen-other":
      return { answer: "ask", reason: "widens-other" };
    case "secret":
      return { answer: "ask", reason: "secret" };
    case "identity":
      return { answer: "ask", reason: "identity" };
    default:
  }
  // What goes on after the command, unless it is in the caller's own lineage, gives another
  // lineage more than it holds and is out of reach of the caller's Stop and Disconnect: the person
  // is asked. For your own agents too (T1): a program put on the computer to run as a connected
  // agent's task is not their own work.
  // A thing with no originating connection belongs to the person and their own agents.
  const ownLineage = face.lineage === "person" ? !connection : (caller.ownLineage ?? !connection);
  if (face.lineage && !ownLineage) return { answer: "ask", reason: "lineage" };
  if (effect === "read") return { answer: "now" };
  const selected = connection?.grant === "selected";
  // Destroying, or making something new, inside a selected grant asks: it changes what is granted.
  if (selected && (effect === "destroy" || (effect === "widen-self" && scope === "new")))
    return { answer: "ask", reason: "grant" };
  if (caller.mode === "full-access") return { answer: "now" };
  if (face.readWrite && caller.mode !== "auto") return { answer: "ask", reason: "mode" };
  // Below Full access the person is asked for every effect outside the caller's own task work.
  const ownTaskWork =
    scope === "task" &&
    caller.ownWork &&
    !face.fullAccess &&
    (effect === "preference" || effect === "narrow" || effect === "widen-self");
  return ownTaskWork ? { answer: "now" } : { answer: "ask", reason: "mode" };
}

/** What the Home answers a command, and on which face it decided. */
export interface CommandAdmission {
  readonly answer: CommandAnswer;
  /** Undefined while only the stored state can tell: the strictest face was applied. */
  readonly face: number | undefined;
  readonly reason?: CommandAskReason;
  /** Null for the person, who is admitted by the session and reads nothing. */
  readonly execution: ExecutionAuthority | null;
  /** The exact attempt or run the caller can stop in its own lineage. */
  readonly ownStopId?: string;
}

/** The store's own view of what a two-faced command does, reported inside its transaction. */
export interface CommandStoredFace {
  readonly face: EffectClass;
}

/**
 * The subject a connection is admitted as: its open work when it has some, so what it does there
 * and the asks it opens are that work's own; otherwise the connection itself. One read of its work
 * row, by its key.
 */
export async function connectionAdmissionSubject(
  database: Kysely<DatabaseSchema>,
  connectionId: AgentConnectionId,
): Promise<AuthoritySubject> {
  const open = await database
    .selectFrom("agentWork")
    .select("generation")
    .where("connectionId", "=", connectionId)
    .where("activeAt", "is not", null)
    .executeTakeFirst();
  return open
    ? { kind: "binding", bindingId: agentWorkBinding(connectionId, open.generation) }
    : { kind: "connection", agentConnectionId: connectionId };
}

/** The subject an agent's credential speaks for: its connection, or the execution it is bound to. */
export function commandSubject(callerKey: string): AuthoritySubject {
  return callerKey.startsWith("connection:")
    ? { kind: "connection", agentConnectionId: callerKey.slice("connection:".length) }
    : { kind: "binding", bindingId: callerKey };
}

/**
 * The one admission for Home commands: `now`, `ask` the person, or `not_found`. The person is
 * admitted by the session and reads nothing. For an agent, in one transaction under its
 * connection row's `FOR SHARE`: its execution as `admitExecution` reads it (binding, every mode
 * in its lineage, and the effective grant read in the same statement), then the
 * governed thing itself (the task it belongs to and that task's lineage and mode, a profile in
 * the grant, its own connection), then the rule.
 *
 * The face is the input's, or the store's when it reports one (`stored`). With `awaitingStore`,
 * at commit before the store has looked, a command only the store can tell passes if some face of
 * it could be `now`; it must then be reported before it commits (`administrationCommand`).
 */
function isNarrowFace(row: CommandRow, index: number | undefined): boolean {
  if (index === undefined) return false;
  const shape = row.faces[index];
  return shape?.class === "narrow" && shape.also === undefined;
}

/** Re-read at commit under the personal mutation fence. Forgetting a limit can
 * widen a later install for a different connection, including a parent or child. */
async function forgetsPluginLimits(
  db: Kysely<DatabaseSchema>,
  owner: UserId,
  id: string,
  command: Command,
) {
  const remove = command.type === "plugins.remove";
  let affected;
  switch (command.type) {
    case "plugins.remove":
    case "plugins.update": // The catalog can replace or drop the local part.
      affected = sql`true`;
      break;
    case "plugins.server.uninstall":
      affected = command.deviceId ? sql`d.device_id = ${command.deviceId}` : sql`true`;
      break;
    case "plugins.server.install":
      // Multi-install servers add a copy. A single-placement server moves it.
      affected = sql`d.device_id is distinct from ${command.deviceId}
        and (v.server->>'kind' = 'start' or (v.sandbox is not null and v.server->>'kind' <> 'app'))`;
      break;
    case "plugins.publish":
      affected = command.parts.server
        ? sql`d.device_id is distinct from ${command.parts.server.targetDeviceId}`
        : sql`true`;
      break;
    case "plugins.version.activate":
      // Activation keeps installations in place unless the version retires them.
      affected = sql`exists (select from plugin_versions where plugin_id = ${id}
        and version = ${command.version} and server is null)`;
      break;
    default:
      return false;
  }
  const { rows } = await sql<{ ask: boolean }>`
    with affected as (
      select d.device_id, s.access_rule, s.access_level, s.access_tools
      from plugin_servers s
      left join device_drivers d on d.runner_id = s.computer_id and d.role = 'self' and d.detached_at is null
      left join plugin_versions v on v.plugin_id = s.plugin_id and v.version = s.version
      where s.plugin_id = ${id} and (${affected})
    )
    select (${remove} and exists (
      select from plugin_agent_settings where owner_user_id = ${owner} and plugin_id = ${id}
        and (decision <> 'allow' or tools->>'kind' <> 'all' or ask_unlisted or exists (
          select from jsonb_array_elements(account_rules) r
          where r->>'decision' in ('ask','refuse') or r->'tools'->>'kind' <> 'all'))
    )) or exists (
      select from affected where access_rule in ('ask','refuse') or access_level = 'read' or access_tools is not null
    ) or exists (
      select from agent_connections c, jsonb_array_elements(c."grant"->'resources') r
      where c.user_id = ${owner} and c.revoked_at is null and r->>'kind' = 'plugin'
        and r->'target'->>'pluginId' = ${id}
        and (${remove} or r->'target'->>'deviceId' in (select device_id from affected))
        and (r->>'access' = 'read' or r ? 'tools' or r ? 'accounts')
    ) as ask`.execute(db);
  return rows[0]!.ask;
}

/** Only direct work in the empty browser created with this connection has its own consent.
 * Call after admission, never as proof that the caller has access to the target. */
export async function ownsConsentBrowser(
  database: Kysely<DatabaseSchema>,
  execution: ExecutionAuthority,
  profileId: string,
) {
  const { subject, agentConnection, ceiling } = execution;
  if (
    !agentConnection ||
    (ceiling && ceiling !== "full-access") ||
    !(subject.kind === "connection"
      ? !subject.delegated && !subject.threadId
      : subject.kind === "binding" && isAgentWorkBinding(subject.bindingId))
  )
    return false;
  return !!(await database
    .selectFrom("browserProfiles")
    .select("id")
    .where("id", "=", profileId as BrowserProfileId)
    .where("ownerId", "=", execution.ownerUserId)
    .where("madeForConnectionId", "=", agentConnection.agentConnectionId)
    .where("archivedAt", "is", null)
    .where("purpose", "=", "person")
    .executeTakeFirst());
}

export async function admitCommand(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly ownerUserId: UserId;
    readonly subject: AuthoritySubject;
    readonly command: Command;
    readonly stored?: CommandStoredFace | undefined;
    readonly awaitingStore?: true;
    /**
     * The caller's execution as the door just read it. Reused only where nothing is held: work
     * with no connection in its lineage, whose execution a Disconnect cannot change.
     */
    readonly execution?: ExecutionAuthority;
  },
): Promise<CommandAdmission> {
  const row = commandRow(input.command.type) as CommandRow | undefined;
  if (!row) return { answer: "not_found", face: undefined, execution: null };
  const face = commandFaceFor(row, input);
  if (input.subject.kind === "person") return { answer: "now", face, execution: null };
  // Making a dedicated browser is the person's own consent, never a proposal.
  if (input.command.type === "connection.update" && input.command.newBrowser)
    return { answer: "not_found", face, execution: null };
  // A Run's row is read once: it names the connection to hold, and admission reads the rest of
  // it. Only a connection is held, in one transaction with the rest, so a Disconnect meanwhile is
  // seen; work with no connection in its lineage has nothing to hold and needs no transaction,
  // and the execution the door just read of it is its execution still.
  const reused =
    input.execution && input.execution.agentConnection === null ? input.execution : undefined;
  const binding =
    input.subject.kind === "binding" && !reused
      ? await bindingFacts(database, input.subject.bindingId)
      : undefined;
  const connectionId =
    input.subject.kind === "connection"
      ? input.subject.agentConnectionId
      : binding && !binding.inconsistent
        ? binding.agentConnectionId
        : null;
  const admit = async (transaction: Kysely<DatabaseSchema>) => {
    if (connectionId)
      await transaction
        .selectFrom("agentConnections")
        .select("id")
        .where("id", "=", connectionId)
        // One that ended stays ended, which admission reads below: there is nothing to hold.
        .where("revokedAt", "is", null)
        .forShare()
        .executeTakeFirst();
    if (input.subject.kind === "connection" && input.subject.chat)
      await assertBridgeChatSender(
        transaction,
        input.ownerUserId,
        input.subject.agentConnectionId,
        input.subject.chat,
      );
    const mayResolveNarrow =
      isNarrowFace(row, face) ||
      (face === undefined && !input.stored && input.command.type === "request.respond");
    const execution =
      reused ??
      (await admitExecutionWith(
        transaction,
        { ownerUserId: input.ownerUserId, subject: input.subject },
        binding,
        mayResolveNarrow,
      ));
    if (!principalHoldsCommand(execution, input.command.type))
      return { execution, reach: outOfReach, unavailable: true };
    const governed = (row.governs as (command: Command) => CommandResource)(input.command);
    const reach = await commandReach(transaction, execution, row, governed, input.command, face);
    // A command that can only narrow or remove authority (Stop of its own task, pausing its own
    // automation, declining a Request) stays allowed while the execution is still non-terminal;
    // every other face requires full live standing.
    const resolved = face ?? (input.stored ? undefined : reach.face);
    if (!reused && binding && !binding.live && !isNarrowFace(row, resolved))
      throw forbidden("Task authority is no longer available");
    // A plugin connection this agent can't give: its own limit, said once the target is one it
    // reaches; a target out of reach reads as missing whatever the input asks.
    const delegation =
      (input.command.type === "plugins.publish" ||
        input.command.type === "plugins.connection.set") &&
      input.command.connection
        ? pluginDelegationRefusal(
            execution,
            input.command.connection.grant,
            input.command.connection.accessMode,
          )
        : undefined;
    if (delegation) {
      if (!reach.reach) return { execution, reach: outOfReach, unavailable: true };
      throw delegation;
    }
    // Said here, so the person is never asked for a yes that the store then refuses.
    if (
      input.command.type === "plugins.publish" &&
      input.command.connection !== undefined &&
      reach.reach &&
      reach.ownLineage === false
    )
      throw new OpensteerError({
        code: "forbidden",
        reason: "caller-kind",
        message: "This plugin's connection is not yours to change.",
        next: "Publish it without `connection`: the plugin keeps the one it has.",
      });
    const forgets =
      reach.reach &&
      governed.kind === "plugin" &&
      governed.id !== null &&
      (await forgetsPluginLimits(transaction, input.ownerUserId, governed.id, input.command));
    // Off blocks use. Stopping one's own work and asking the person before a
    // destructive change to saved limits are still possible.
    if (
      reach.reach &&
      reach.ownStopId === undefined &&
      !forgets &&
      governed.kind === "plugin" &&
      governed.id !== null &&
      !(await pluginOn(transaction, input.ownerUserId, governed.id))
    ) {
      await assertPluginAllowed(transaction, governed.id);
      return { execution, reach: outOfReach, pluginOff: true };
    }
    // A connected agent's lineage starts work on a computer other than the Home's own only where
    // it holds what a shell there needs (`lineageHoldsComputer`): a new task there, or anything
    // that starts or steers work in a task or automation there. A command that only takes
    // authority away (Stop, an automation paused) is never refused by it. An `everything` grant
    // holds every computer, so only a selected grant is read for work in an existing task.
    const computer =
      execution.actor !== "agent" || !reach.reach
        ? undefined
        : input.command.type === "thread.start"
          ? input.command.environmentId
          : effectiveGrantScope(execution) === "selected" && startsWork(input.command, reach)
            ? reach.environmentId
            : undefined;
    if (computer !== undefined && !(await admitExecutionComputer(transaction, execution, computer)))
      return { execution, reach: outOfReach };
    return { execution, reach, forgets };
  };
  const { execution, reach, unavailable, pluginOff, forgets } =
    database.isTransaction || !connectionId
      ? await admit(database)
      : await withDatabaseTransaction(database, admit);
  if (unavailable) return { answer: "not_found", face: undefined, execution };
  if (pluginOff)
    throw new OpensteerError({
      code: "forbidden",
      reason: "plugin-off",
      message: "This plugin is Off for agents.",
      next: "The person can change this plugin’s access in Plugins. Continue with the tools you can use.",
    });
  const connection = execution.agentConnection;
  if (input.command.type === "plugins.publish" && !reach.reach)
    return { answer: "not_found", face: undefined, execution };
  if (
    connection &&
    ((input.command.type === "tab.open" &&
      input.command.target.kind === "page" &&
      !isAllowedConnectionPageUrl(input.command.target.url)) ||
      (input.command.type === "browser.session.start" &&
        input.command.input.initialUrl !== undefined &&
        !isAllowedConnectionPageUrl(input.command.input.initialUrl)))
  )
    throw forbidden("Use about:blank or an HTTP(S) URL without credentials.");
  // A connected agent's lineage never takes a task to a mode the agent may not hold
  // (`connectionModeRefusal`): the mode a command names, or the one a new task without one
  // inherits from its parent (`resolveCreateThreadAccessMode`). Work that already runs at such a
  // mode (a task from before, kept as it was) is not moved into it, so what it starts may keep it:
  // a new task may keep its starter's mode, and a task's mode may be set to what it already is.
  const named =
    row.scope === "task"
      ? input.command.type === "thread.sendMessage" || input.command.type === "thread.start"
        ? input.command.execution?.accessMode
        : (input.command as { readonly accessMode?: unknown }).accessMode
      : undefined;
  const taskMode =
    typeof named === "string"
      ? named
      : input.command.type === "thread.start"
        ? reach.taskMode
        : undefined;
  const kept = input.command.type === "thread.access.update" ? reach.taskMode : execution.mode;
  if (connection && typeof taskMode === "string" && taskMode !== kept) {
    const refusal = connectionModeRefusal(
      connection.bridgeSenders == null ? "agent" : "chat",
      taskMode as ThreadAccessMode,
      "task",
    );
    if (refusal)
      throw new OpensteerError({
        code: "forbidden",
        ...refusal,
        next: 'Send accessMode "approval-required", "auto" or "full-access".',
      });
  }
  // The same holding rule the listing reads, where it is admitted (and readmitted at the effect).
  if (connection && !lineageAllowsPersonalContext(connection) && anyoneChatHoldsNo(row))
    return { answer: "not_found", face: undefined, execution };
  const scope = effectiveGrantScope(execution);
  const caller: CommandRuleCaller = {
    connection: scope ? { grant: scope } : null,
    mode: execution.mode,
    subject: execution.subject,
    reach: reach.reach,
    ownWork: reach.ownWork,
    ...(reach.ownLineage === undefined ? {} : { ownLineage: reach.ownLineage }),
    ...(reach.ownStopId === undefined ? {} : { ownStop: true as const }),
  };
  const decide = (at: number | undefined): CommandAdmission => ({
    ...commandRule(forgets ? { ...row, requiresHumanApproval: true } : row, at, caller),
    face: at,
    execution,
    ...(reach.ownStopId === undefined ? {} : { ownStopId: reach.ownStopId }),
  });
  // A face only stored state can tell, read by the Home from that state where it can (the kind of
  // the Request an answer is for), never taken from the caller.
  const known = face ?? (input.stored ? undefined : reach.face);
  if (known !== undefined || !input.awaitingStore) {
    const answer = decide(known);
    const command = input.command;
    if (
      answer.answer === "ask" &&
      answer.reason === "mode" &&
      command.type === "tab.open" &&
      command.target.kind === "page" &&
      "profileId" in command.target &&
      command.target.profileId &&
      (await ownsConsentBrowser(database, execution, command.target.profileId))
    )
      return { answer: "now", face: known, execution };
    return answer;
  }
  // Before the store has looked: the most this command could be. The store's report decides.
  const best = row.faces
    .map((_, index) => decide(index))
    .reduce((left, right) => looser(left, right));
  return { ...best, face: undefined };
}

/**
 * Whether a command starts or steers work in the task or automation it governs: a message, a
 * resumed queue or reopened task, an answer that lets a Run go on, an automation made, changed,
 * turned on, run or given secrets.
 */
function startsWork(command: Command, reach: CommandReach): boolean {
  switch (command.type) {
    case "thread.sendMessage":
    case "thread.input.steer":
    case "thread.inputQueue.resume":
    case "trigger.create":
    case "trigger.update":
    case "trigger.reschedule":
    case "trigger.run":
    // A secret set, removed or proposed restarts an active watch of the automation.
    case "trigger.secrets.set":
      return true;
    // An answer lets the Run that asked go on there; only a decline narrows (its stored face).
    case "request.respond":
      return reach.face !== 2;
    // Reopening a task; marking it done only narrows.
    case "thread.done.set":
      return (command as { readonly done?: boolean }).done === false;
    // Letting a task go on once its usage limit resets; calling that off only narrows.
    case "thread.limitRecovery.set":
      return (command as { readonly autoResume?: boolean }).autoResume === true;
    // Turning an automation on; pausing or archiving it only narrows.
    case "trigger.status.set":
      return (command as { readonly status?: string }).status === "active";
    default:
      return false;
  }
}

/** The grant scope the rule reads, from the effective grant admission holds; null for your own agents. */
function effectiveGrantScope(
  execution: Pick<ExecutionAuthority, "agentConnection">,
): "everything" | "selected" | null {
  return execution.agentConnection?.grant.scope ?? null;
}

/**
 * What a chat anyone in its conversation may message never holds (X15, K3): any automation
 * command, whatever thing it names (a new one names its anchor task). A stranger's message never
 * ends in a standing automation that later runs with a task's authority.
 */
function anyoneChatHoldsNo(row: CommandRow): boolean {
  return row.family === "automations";
}

/** A caller as whether it holds a command reads it: its live scope and grant, and its mode. */
export interface CommandHolder {
  readonly scope: "everything" | "selected" | null;
  readonly grant: AgentGrant | null;
  readonly mode: ThreadAccessMode;
  /** A chat anyone in its conversation may message: it may have no automation (X15). */
  readonly anyoneChat?: boolean;
  /** The execution this was read from, for the admission that follows it. */
  readonly execution?: ExecutionAuthority;
}

/** X13: selected connections see only themselves. Directory reads use the admitted lineage
 * and effective grant. The execution's mode governs effects. */
export function connectionDirectoryScope(
  execution: Pick<ExecutionAuthority, "actor" | "agentConnection"> | undefined,
): "all" | "self" | "none" {
  if (execution?.agentConnection)
    return execution.agentConnection.grant.scope === "everything" ? "all" : "self";
  return execution?.actor === "person" || execution?.actor === "native" ? "all" : "none";
}

/**
 * Whether a caller holds a command type at all: the one function the listing and the door both
 * ask, from the caller's live grant, before any input is read (rule 5). A selected grant holds a
 * type only if it holds the kind of thing the type governs, as admission reaches it per thing.
 */
export function commandHolds(type: CommandType, holder: CommandHolder): boolean {
  return commandUnavailable(type, holder) === undefined;
}

export function commandUnavailable(
  type: CommandType,
  holder: CommandHolder,
): CommandUnavailable | undefined {
  const row = commandRow(type) as CommandRow;
  const rule = commandTypeRule(row, {
    connection: holder.scope ? { grant: holder.scope } : null,
    mode: holder.mode,
    subject: holder.execution?.subject,
  });
  if (rule.answer === "not_found") return rule.unavailable ?? "not-held";
  if (
    !principalHoldsCommand(holder.execution, type) ||
    (holder.anyoneChat && anyoneChatHoldsNo(row))
  )
    return "not-held";
  const grant = holder.grant;
  if (holder.scope !== "selected" || grant?.scope !== "selected") return undefined;
  if (
    type === "plugins.publish" ||
    type === "plugins.server.start" ||
    type === "plugins.server.install"
  )
    return grant.resources.some((entry) => entry.kind === "device") ? undefined : "not-held";
  if (
    (type === "plugins.server.stop" || type === "plugins.server.uninstall") &&
    grant.resources.some((entry) => entry.kind === "device")
  )
    return undefined;
  // A new thing has nothing to be outside of: admission reaches it, and a selected grant asks.
  if (row.scope === "new") return undefined;
  // Otherwise what it governs must be a kind this grant reaches some thing of.
  return commandGovernedKinds(type).some((kind) => selectedHoldsKind(kind, grant))
    ? undefined
    : "not-held";
}

function principalHoldsCommand(
  execution: ExecutionAuthority | undefined,
  type: CommandType,
): boolean {
  const principal = execution?.agentConnection?.principalKind;
  if (type === "plugins.connection.set") return principal === undefined || principal === "mcp";
  return (
    principal !== "plugin" ||
    (type !== "connection.authorize" &&
      type !== "connection.intent.create" &&
      type !== "connection.token.create")
  );
}

/**
 * Whether a selected grant reaches any thing of this kind, by the rule `commandReach` applies to
 * the thing itself: a kind it names through `grantNamed` (or through one, as a profile's tabs),
 * task work through Tasks, and its own Requests and its own connection (D9). A kind with no reach
 * rule for a selected grant is not held.
 */
function selectedHoldsKind(
  kind: CommandResourceKind,
  grant: Extract<AgentGrant, { scope: "selected" }>,
): boolean {
  const named = grantNamed[(reachedThrough[kind] ?? kind) as keyof typeof grantNamed];
  if (named) return givenResources(grant).some((entry) => named.holds(entry));
  switch (kind) {
    case "task":
    case "assignment":
    case "automation":
      return agentGrantAllowsTasks(grant);
    case "access":
      return holdsAccessTargets(grant);
    case "request":
    case "connection":
      return true;
    default:
      return false;
  }
}

/**
 * What a caller holds, from the one admission's own read (`admitExecution`): its scope and
 * effective grant (null for your own agents) and its live mode; `gone` once it may not act.
 * The listing, the parse gate and the door's admission all start from this.
 */
export async function commandCallerHolder(
  database: Kysely<DatabaseSchema>,
  ownerUserId: UserId,
  subject: AuthoritySubject,
): Promise<CommandHolder | "gone"> {
  try {
    const execution = await admitExecution(database, {
      ownerUserId,
      subject,
      allowWhileHomeHeld: true,
    });
    const connection = execution.agentConnection;
    return {
      scope: connection?.grant.scope ?? null,
      grant: connection?.grant ?? null,
      mode: execution.mode,
      ...(connection && !lineageAllowsPersonalContext(connection) ? { anyoneChat: true } : {}),
      execution,
    };
  } catch (error) {
    if (error instanceof ConnectionWaiting) return "gone";
    if (error instanceof OpensteerError && error.code === "forbidden") return "gone";
    throw error;
  }
}

export const commandNotFoundMessage = "That item is unavailable.";
export const commandAccessChangedMessage =
  "This agent's access changed before the change was made.";

/**
 * At commit, inside the effect's transaction: the command must still be `now` for this agent, on
 * the face the store sees. What is no longer reachable reads as the fixed not found; what now
 * needs the person refuses with `authority-changed`. Nothing is written either way.
 */
export async function assertCommandAdmitted(
  transaction: Kysely<DatabaseSchema>,
  input: Parameters<typeof admitCommand>[1],
): Promise<void> {
  const admission = await admitCommand(transaction, input);
  if (admission.answer === "now") return;
  if (admission.answer === "not_found")
    throw new OpensteerError({ code: "not_found", message: commandNotFoundMessage });
  throw new OpensteerError({
    code: "forbidden",
    reason: "authority-changed",
    message: commandAccessChangedMessage,
  });
}

/** Read worker reach under the same rules used to admit the root. */
export async function admittedTaskStopThreads(
  database: Kysely<DatabaseSchema>,
  ownerId: UserId,
  threadIds: readonly ThreadId[],
  execution: ExecutionAuthority | null,
  approved = false,
): Promise<ReadonlySet<ThreadId>> {
  const threads = await commandTaskFacts(database)
    .where("id", "in", threadIds)
    .where("createdBy", "=", ownerId)
    .where("removedAt", "is", null)
    .execute();
  return new Set(
    threads
      .filter((thread) => {
        if (!execution) return true;
        const reach = commandTaskReach(execution, thread, { type: "thread.stop" });
        return (
          reach.reach &&
          (approved
            ? sendEligible(execution.agentConnection, thread.originConnectionId)
            : reach.ownWork)
        );
      })
      .map(({ id }) => id),
  );
}

function commandFaceFor(
  row: CommandRow,
  input: { readonly command: Command; readonly stored?: CommandStoredFace | undefined },
): number | undefined {
  const fromInput = commandFace(input.command);
  if (!input.stored) return fromInput;
  // The store's view decides; an input that says otherwise is not the command that was admitted.
  const index = row.faces.findIndex(
    (face, at) =>
      face.class === input.stored!.face && (fromInput === undefined || fromInput === at),
  );
  return index === -1 ? (row.faces.length > 1 ? undefined : 0) : index;
}

interface CommandReach {
  readonly reach: boolean;
  readonly ownWork: boolean;
  /** The governed task's stored mode, read where it is in reach. */
  readonly taskMode?: ThreadAccessMode;
  /** The governed thing's lineage is the caller's own; undefined where it has none. */
  readonly ownLineage?: boolean;
  /** The in-lineage work the caller can stop without changing the plugin's standing state. */
  readonly ownStopId?: string;
  /** The face the stored state shows, where the Home read it while finding the thing. */
  readonly face?: number;
  /** The governed task's environment, read where it is in reach. */
  readonly environmentId?: string;
}
const inReach: CommandReach = { reach: true, ownWork: true };
const outOfReach: CommandReach = { reach: false, ownWork: false };

/** The callerKey recorded in `commands.authority_source` for this admitted execution. */
function commandCallerKey(execution: ExecutionAuthority): string | null {
  if (execution.subject.kind === "connection")
    return `connection:${execution.subject.agentConnectionId}`;
  if (execution.subject.kind === "binding") {
    // An agent's commands are its connection's, whichever generation of its work sent them.
    if (isAgentWorkBinding(execution.subject.bindingId))
      return execution.agentConnection
        ? `connection:${execution.agentConnection.agentConnectionId}`
        : null;
    return execution.subject.bindingId;
  }
  return null;
}

/** Read the lineage of the work being stopped, which can differ from the plugin's origin. */
async function ownPluginStop(
  database: Kysely<DatabaseSchema>,
  command: Command,
  connectionId: string,
): Promise<string | undefined> {
  if (command.type === "plugins.hosted.cancel" && command.removeIfNeverLive !== true) {
    const attempt = await database
      .selectFrom("pluginServerAttempts")
      .select("id")
      .where("backend", "=", "hosted")
      .where("resourceId", "=", command.pluginId)
      .where("connectionId", "=", connectionId)
      .where("terminalEvidenceAt", "is", null)
      .executeTakeFirst();
    return attempt?.id;
  }
  if (command.type === "plugins.workflow.stop") {
    const run = await database
      .selectFrom("pluginWorkflowAuthority")
      .select("runId")
      .where("pluginId", "=", command.pluginId)
      .where("runId", "=", command.runId)
      .where("starterConnectionId", "=", connectionId)
      .executeTakeFirst();
    return run?.runId ?? undefined;
  }
  return undefined;
}

function commandTaskFacts(database: Kysely<DatabaseSchema>) {
  return database
    .selectFrom("threads")
    .select(["id", "createdBy", "accessMode", "originConnectionId", "environmentId"]);
}

function commandTaskReach(
  execution: ExecutionAuthority,
  thread: Pick<
    ThreadRow,
    "id" | "createdBy" | "accessMode" | "originConnectionId" | "environmentId"
  >,
  command: Command | { readonly type: "thread.stop" },
  origin?: string | null,
): CommandReach {
  if (thread.createdBy !== execution.ownerUserId) return outOfReach;
  const connection = execution.agentConnection;
  const lineage = origin === undefined ? thread.originConnectionId : origin;
  // Working in a task gives reach to it. Ownership follows its origin.
  if (connection && thread.id !== execution.threadId) {
    if (!agentGrantAllowsTasks(connection.grant) || !sendEligible(connection, lineage))
      return outOfReach;
  }
  const ownLineage = lineage === (connection ? connection.agentConnectionId : null);
  // An automation has its own origin, even when anchored to the task this work runs in.
  const ownTask =
    !connection ||
    execution.mode === "full-access" ||
    (ownLineage && command.type !== "node.stop") ||
    command.type === "assignment.cancel" ||
    (origin === undefined &&
      thread.id === execution.threadId &&
      (command.type === "thread.start" ||
        command.type === "request.respond" ||
        ((command.type === "run.interrupt" || command.type === "node.stop") &&
          command.runId === execution.runId)));
  const mode =
    command.type === "thread.stop" && connection && ownLineage
      ? minThreadAccessMode(thread.accessMode, connection.accessMode)
      : minThreadAccessMode(thread.accessMode, execution.ceiling);
  // Queued work runs at the connection's mode or lower. This only relaxes the mode check.
  const queued =
    connection &&
    command.type === "thread.sendMessage" &&
    command.delivery !== "steer" &&
    command.execution === undefined;
  return {
    reach: true,
    ownWork: ownTask && (queued || threadAccessModeAtMost(mode, execution.mode)),
    ownLineage,
    taskMode: thread.accessMode,
    environmentId: thread.environmentId,
  };
}

/**
 * Whether the governed thing exists and is within this agent's reach, and whether a task row's
 * task is its own work. A task is reached in its lineage (a connection's own, or the person's
 * with `everything`) and only with Tasks in the grant; its mode decides own work. A Request, a
 * delegation and an automation are reached through the task they belong to; a Request of no task
 * through the connection that opened it. A Home question belongs to no connection.
 * A selected grant reaches a nameable thing only when the input names it the way the grant does;
 * one the Home cannot name from the input (a device app, a device-data grant, a plugin account,
 * a tab without a profile) is outside until its family's store resolves it. Agents only: the
 * person never comes here.
 */
async function commandReach(
  database: Kysely<DatabaseSchema>,
  execution: ExecutionAuthority,
  row: CommandRow,
  resource: CommandResource,
  command: Command,
  face: number | undefined,
): Promise<CommandReach> {
  const connection = execution.agentConnection;
  const scope = effectiveGrantScope(execution);
  const selected = scope === "selected";
  // Recheck the field restriction when a proposal is reviewed or a write commits
  // after the originating connection was narrowed.
  if (
    selected &&
    row.agentSchemas &&
    !row.agentSchemas(selected).some((schema) => schema.safeParse(command).success)
  )
    return outOfReach;
  const owner = execution.ownerUserId;
  if (resource.kind === "access" && command.type === "access.set") {
    const target = accessChangeTarget(command.change);
    if (
      selected &&
      (connection?.grant.scope !== "selected" || !reachesAccessTarget(connection.grant, target, []))
    )
      return outOfReach;
    // The person is never asked about a plugin that is not there.
    if (target.kind === "plugin" && !(await accessSubject(database, owner, target)))
      return outOfReach;
    return inReach;
  }
  /**
   * Who this caller works for: the task it works in, or the agent working directly in its open
   * work. What it opens is its own work, and only that.
   */
  const ownTask = execution.threadId;
  const ownAgent =
    execution.subject.kind === "binding"
      ? (parseAgentWorkBinding(execution.subject.bindingId)?.connectionId ?? null)
      : null;
  const hosted =
    command.type === "plugins.hosted.exec" ||
    command.type === "plugins.hosted.inspect" ||
    command.type === "plugins.hosted.deploy" ||
    command.type === "plugins.hosted.cancel" ||
    command.type === "plugins.hosted.remove";
  const plugin =
    resource.kind === "plugin" && resource.id !== null
      ? await commandPlugin(database, owner, resource.id, {
          placement: command.type === "plugins.publish" || hosted,
        })
      : undefined;
  if (resource.kind === "plugin" && resource.id !== null && !plugin) return outOfReach;
  const pluginReach = {
    ...inReach,
    // The person's agents act in the Home's lineage. A connection owns what it publishes, but not
    // while that acts with access which is not the connection's to give or to end.
    ownLineage:
      !connection ||
      resource.id === null ||
      (plugin?.originConnectionId === connection.agentConnectionId &&
        !(await actsByAnothersGrant(database, owner, resource.id, connection))),
  };
  const target = grantTargetOf(resource);
  const namedAccess = target && authorizeTarget(execution, target);
  const shape = face === undefined ? undefined : row.faces[face];
  if (connection && namedAccess && shape?.class === "narrow" && shape.also === undefined) {
    const ownStopId = await ownPluginStop(database, command, connection.agentConnectionId);
    if (ownStopId !== undefined) return { ...pluginReach, ownStopId };
  }
  if (
    namedAccess === "read" &&
    row.faces.some(
      ({ class: effect, also }, index) =>
        (face === undefined || index === face) && (effect !== "read" || also !== undefined),
    )
  ) {
    const name = resource.kind === "plugin" ? "This plugin" : "This item";
    throw forbidden(`${name} is shared for reading only.`);
  }
  if (command.type === "plugins.hosted.exec") {
    // A computer grant, a running plugin or a visitor link cannot authorize live administration.
    if (!plugin || connection?.principalKind === "plugin" || namedAccess !== "read-write")
      return outOfReach;
    return pluginReach;
  }
  if (command.type === "plugins.connection.set") {
    if (
      !pluginReach.ownLineage ||
      connection?.principalKind === "plugin" ||
      namedAccess !== "read-write"
    )
      return outOfReach;
    return pluginReach;
  }
  if (command.type === "plugins.publish") {
    const part = command.parts.server;
    const readsHomeFiles =
      Boolean(command.parts.pages || command.parts.sandbox) ||
      (part?.kind === "start" && !part.sourceOnTarget) ||
      (part?.kind === "launch" && part.source !== undefined);
    if (part) {
      const runnerId = await findPlacementRunner(database, part.targetDeviceId);
      if (
        !runnerId ||
        (
          await admitServerPlacement(database, execution, runnerId, {
            readsFiles: part.kind === "start" && !!part.sourceOnTarget,
          })
        ).answer === "not_found"
      )
        return outOfReach;
    }
    if (readsHomeFiles && (await admitPluginHomeSource(database, execution)).answer === "not_found")
      return outOfReach;
    // Publishing changes the code on every installation. A device grant cannot
    // supply that authority on a different computer.
    if (plugin && namedAccess !== "read-write") {
      const copies = await database
        .selectFrom("pluginServers")
        .select("computerId")
        .where("pluginId", "=", plugin.id)
        .where("retired", "=", false)
        .execute();
      if (!copies.length) return outOfReach;
      for (const copy of copies)
        if (!(await reachesPluginForWrite(database, execution, plugin.id, copy.computerId)))
          return outOfReach;
    }
    return pluginReach;
  }
  if (hosted) {
    // The cloud copy requires write access to the plugin. Lineage decides whether the face asks.
    if (!plugin) return outOfReach;
    const writes = await reachesPluginForWrite(
      database,
      execution,
      plugin.id,
      plugin.computerId ?? null,
    );
    if (!writes) return outOfReach;
    if (
      command.type === "plugins.hosted.deploy" ||
      (command.type === "plugins.hosted.inspect" && command.previewVersion !== undefined)
    ) {
      // The first cloud publish of a version that runs in place reads its folder in Agent home:
      // the Files switch, standing and grant decide, exactly as for a publish.
      const version =
        command.type === "plugins.hosted.inspect"
          ? command.previewVersion!
          : (command.version ?? plugin.activeVersion);
      const firstPin =
        version !== null &&
        !(await database
          .selectFrom("pluginHostedSources")
          .select("version")
          .where("pluginId", "=", plugin.id)
          .where("version", "=", version)
          .executeTakeFirst());
      const server = firstPin
        ? (
            await database
              .selectFrom("pluginVersions")
              .select("server")
              .where("pluginId", "=", plugin.id)
              .where("version", "=", version)
              .where("pageSource", "=", "server")
              .executeTakeFirst()
          )?.server
        : null;
      if (
        server?.kind === "start" &&
        !server.spec.sourceOnTarget &&
        !server.spec.snapshotDigest &&
        (await admitPluginHomeSource(database, execution)).answer === "not_found"
      )
        return outOfReach;
    }
    return pluginReach;
  }
  if (
    command.type === "plugins.server.start" ||
    command.type === "plugins.server.stop" ||
    command.type === "plugins.server.install" ||
    command.type === "plugins.server.uninstall"
  ) {
    const pluginId = command.pluginId;
    const placements = await database
      .selectFrom("pluginServers as placement")
      .innerJoin("pluginVersions as version", (join) =>
        join
          .onRef("version.pluginId", "=", "placement.pluginId")
          .onRef("version.version", "=", "placement.version"),
      )
      .select([
        "placement.computerId",
        "placement.installationId",
        "version.server",
        "version.sandbox",
      ])
      .where("placement.pluginId", "=", pluginId)
      .where("placement.retired", "=", false)
      .execute();
    const deviceId = command.deviceId;
    const selected = deviceId ? await findPlacementRunner(database, deviceId) : undefined;
    if (deviceId && !selected) return outOfReach;
    const installing = command.type === "plugins.server.install";
    const placement = installing
      ? placements[0]
      : selected
        ? placements.find((row) => row.computerId === selected)
        : placements.length === 1
          ? placements[0]
          : undefined;
    if (!placement && !installing) return outOfReach;
    if (installing) {
      const moving = placement?.sandbox || placement?.server?.kind === "start";
      if (moving) {
        for (const prior of placements)
          if (!(await reachesPluginForWrite(database, execution, pluginId, prior.computerId)))
            return outOfReach;
      } else if (
        !(await reachesPluginForWrite(database, execution, pluginId, null)) &&
        !pluginReach.ownLineage &&
        !placements.some(
          (row) =>
            authorizeTarget(execution, { kind: "plugin-server", pluginId: row.installationId }) ===
            "read-write",
        )
      )
        return outOfReach;
    }
    if (command.type !== "plugins.server.stop" && command.type !== "plugins.server.uninstall") {
      const target = selected ?? placement?.computerId;
      if (!target) return outOfReach;
      const admission = await admitServerPlacement(database, execution, target);
      if (admission.answer === "not_found") return outOfReach;
      const source =
        installing && !placement && plugin && plugin.activeVersion !== null
          ? (
              await database
                .selectFrom("pluginVersions")
                .select("server")
                .where("pluginId", "=", pluginId)
                .where("version", "=", plugin.activeVersion)
                .executeTakeFirst()
            )?.server
          : placement?.server;
      if (
        installing &&
        source?.kind === "start" &&
        !source.spec.sourceOnTarget &&
        !source.spec.snapshotDigest &&
        // Moving a placement snapshots the live source even when the destination is
        // Agent home itself. A reinstall without a placement can still run in place.
        target !==
          (placement?.computerId ??
            (typeof source.spec.folder === "string"
              ? await pluginHomeComputer(database, execution.ownerUserId)
              : source.spec.folder.computerId)) &&
        (await admitPluginHomeSource(database, execution)).answer === "not_found"
      )
        return outOfReach;
    } else if (
      !(
        pluginReach.ownLineage &&
        (
          await admitServerPlacement(database, execution, placement!.computerId, {
            purpose: "stop",
          })
        ).answer !== "not_found"
      ) &&
      authorizeTarget(execution, { kind: "plugin", target: { kind: "installed", pluginId } }) !==
        "read-write" &&
      authorizeTarget(execution, { kind: "plugin-server", pluginId: placement!.installationId }) !==
        "read-write"
    )
      return outOfReach;
    return pluginReach;
  }
  const own = (mode: ThreadAccessMode) => threadAccessModeAtMost(mode, execution.mode);
  const task = async (threadId: string, origin?: string | null): Promise<CommandReach> => {
    const thread = await commandTaskFacts(database)
      .where("id", "=", threadId as ThreadId)
      .executeTakeFirst();
    return thread ? commandTaskReach(execution, thread, command, origin) : outOfReach;
  };
  const both = (left: CommandReach, right: CommandReach): CommandReach => ({
    reach: left.reach && right.reach,
    ownWork: left.ownWork && right.ownWork,
    ...(left.taskMode === undefined ? {} : { taskMode: left.taskMode }),
    ...(left.environmentId === undefined ? {} : { environmentId: left.environmentId }),
    ...(left.ownLineage === undefined && right.ownLineage === undefined
      ? {}
      : { ownLineage: left.ownLineage !== false && right.ownLineage !== false }),
  });
  const granted = (target: ExecutionGrantTarget | null) =>
    target === null ? !selected : authorizeTarget(execution, target) !== null;
  const profile = async (profileId: string): Promise<boolean> => {
    if (!granted({ kind: "browser-profile", profileId })) return false;
    const idempotencyKey =
      command.type === "browser.profile.delete" &&
      "idempotencyKey" in command &&
      typeof command.idempotencyKey === "string"
        ? command.idempotencyKey
        : null;
    const callerKey = idempotencyKey === null ? null : commandCallerKey(execution);
    if (idempotencyKey === null || callerKey === null)
      return activeOwnedBrowserProfile(database, owner, profileId);
    // An active owned profile is in reach; an archived owned profile is reached only by a retry
    // of the same caller's succeeded browser.profile.delete carrying its resolved idempotency key.
    const row = await database
      .selectNoFrom(
        sql<boolean>`exists (
          select 1 from browser_profiles
          where purpose = 'person' and id = ${profileId}
            and owner_id = ${owner}
            and (
              archived_at is null
              or exists (
                select 1 from commands
                where requested_by = ${owner}
                  and idempotency_key = ${idempotencyKey}
                  and type = 'browser.profile.delete'
                  and status = 'succeeded'
                  and authority_source->>'callerKey' = ${callerKey}
                  and payload->'request'->>'profileId' = ${profileId}
              )
            )
        )`.as("active"),
      )
      .executeTakeFirst();
    return row?.active === true;
  };
  /** Tabs by id: every one the owner's in an active profile (or Guest), and under a selected grant in a profile it holds. */
  const tabsReach = async (ids: readonly string[]): Promise<CommandReach> => {
    const tabs = await database
      .selectFrom("personalTabs")
      .leftJoin("browserProfiles", (join) =>
        join
          .onRef("browserProfiles.id", "=", "personalTabs.profileId")
          .on("browserProfiles.purpose", "=", "person"),
      )
      .select([
        "personalTabs.profileId",
        "personalTabs.kind",
        "personalTabs.ownerId",
        "personalTabs.openedBy",
        "browserProfiles.ownerId as profileOwnerId",
        "browserProfiles.archivedAt as profileArchivedAt",
      ])
      .where("personalTabs.id", "in", ids as never)
      .execute();
    if (tabs.length !== new Set(ids).size || tabs.some((tab) => tab.ownerId !== owner))
      return outOfReach;
    if (
      connection &&
      tabs.some((tab) => tab.kind === "page" && tab.profileId === null && tab.openedBy === "person")
    )
      return outOfReach;
    if (
      tabs.some(
        (tab) =>
          tab.profileId !== null &&
          (tab.profileOwnerId !== owner || tab.profileArchivedAt !== null),
      )
    )
      return outOfReach;
    if (
      connection &&
      tabs.some(
        (tab) =>
          !granted(
            tab.profileId === null ? null : { kind: "browser-profile", profileId: tab.profileId },
          ),
      )
    )
      return outOfReach;
    // Its own work is what its own task, or the agent itself, opened; the person's tabs, and
    // anything that records no opener, are not.
    const opened = (tab: (typeof tabs)[number]) => {
      const by = tab.openedBy as unknown;
      if (typeof by !== "object" || by === null) return false;
      const { taskId, connectionId } = by as { taskId?: unknown; connectionId?: unknown };
      return ownTask !== null ? taskId === ownTask : ownAgent !== null && connectionId === ownAgent;
    };
    return { reach: true, ownWork: tabs.every(opened) };
  };
  if (command.type === "browser.sign-in.copy") {
    if (command.from === command.to) return outOfReach;
    const profileAllowed = async (profileId: string) => {
      if (!(await profile(profileId))) return false;
      const host = await database
        .selectFrom("browserProfiles")
        .leftJoin("runners", (j) =>
          j
            .onRef("runners.id", "=", "browserProfiles.homeRunnerId")
            .on("runners.revokedAt", "is", null),
        )
        .leftJoin("deviceDrivers", (j) =>
          j
            .onRef("deviceDrivers.runnerId", "=", "runners.id")
            .on("deviceDrivers.role", "=", "self")
            .on("deviceDrivers.detachedAt", "is", null),
        )
        .leftJoin("devices", (j) =>
          j.onRef("devices.id", "=", "deviceDrivers.deviceId").on("devices.removedAt", "is", null),
        )
        .select(["browserProfiles.homeRunnerId", "devices.accessPolicy"])
        .where("browserProfiles.id", "=", profileId as never)
        .executeTakeFirst();
      if (!host) return false;
      if (host.homeRunnerId === null) return true;
      return host.accessPolicy != null && deviceSwitchAdmits(host.accessPolicy, "browser");
    };
    if (!(await profileAllowed(command.to))) return outOfReach;
    if (command.from.startsWith("bsr_")) {
      if (selected) return outOfReach;
      const src = await database
        .selectFrom("browserSources")
        .select("id")
        .where("id", "=", command.from as never)
        .where("ownerId", "=", owner)
        .where("revokedAt", "is", null)
        .where(deviceLendsToAgents(sql.ref("browserSources.deviceId")))
        .executeTakeFirst();
      return src ? { reach: true, ownWork: false } : outOfReach;
    }
    return (await profileAllowed(command.from)) ? { reach: true, ownWork: true } : outOfReach;
  }
  if (row.scope === "home") return inReach;
  if (row.scope === "other-connection") return connection ? outOfReach : inReach;
  if (connection && (command.type === "thread.input.steer" || command.type === "node.stop")) {
    const id = connection.agentConnectionId;
    const run = await database
      .selectFrom("runs")
      .select("connectionId")
      .where("threadId", "=", command.threadId)
      .where("id", "=", command.type === "node.stop" ? command.runId : command.expectedRunId)
      .executeTakeFirst();
    if (!run || (run.connectionId !== null && run.connectionId !== id)) return outOfReach;
    if (command.type === "thread.input.steer") {
      if (run.connectionId !== id) return outOfReach;
      const waiting = await database
        .selectFrom("threadInputs")
        .select(["authoritySource", "connectionId"])
        .where("threadId", "=", command.threadId)
        .where("messageId", "=", command.messageId)
        .executeTakeFirst();
      if (waiting?.connectionId !== id || waiting.authoritySource.kind === "user-session")
        return outOfReach;
    }
  }
  switch (resource.kind) {
    case "task": {
      const requested: CommandReach = {
        reach: true,
        ownWork: resource.mode === undefined || own(resource.mode as ThreadAccessMode),
      };
      if (resource.id === null)
        return connection && !agentGrantAllowsTasks(connection.grant) ? outOfReach : requested;
      return both(await task(resource.id), requested);
    }
    case "request": {
      const request = await database
        .selectFrom("requests")
        .select([
          "originatingRunId",
          "originatingThreadId",
          "originatingConnectionId",
          "requestedBy",
          "kind",
          "presentation",
          "command",
        ])
        .where("id", "=", resource.id as RequestId)
        .executeTakeFirst();
      if (!request || request.requestedBy !== owner) return outOfReach;
      const reach =
        request.originatingThreadId !== null
          ? await task(request.originatingThreadId)
          : request.originatingConnectionId !== null
            ? // A connected agent's own: only it, and the person's agents, reach it.
              !connection || request.originatingConnectionId === connection.agentConnectionId
              ? { ...inReach, ownLineage: connection !== null }
              : outOfReach
            : !connection && answerFace(request, command) !== 2
              ? { ...inReach, ownLineage: true }
              : outOfReach;
      if (
        connection &&
        request.originatingThreadId !== null &&
        request.originatingThreadId === execution.threadId &&
        !reach.ownLineage &&
        request.originatingConnectionId !== connection.agentConnectionId &&
        (execution.runId === null || request.originatingRunId !== execution.runId)
      )
        return outOfReach;
      // The face is read from the Request only once it is in reach: outside reads like missing.
      return reach.reach && command.type === "request.respond"
        ? { ...reach, face: answerFace(request, command) }
        : reach;
    }
    case "assignment": {
      const assignment = await database
        .selectFrom("delegations")
        .innerJoin("runs as child", "child.id", "delegations.childRunId")
        .select(["delegations.parentThreadId", "delegations.parentRunId", "child.connectionId"])
        .where("delegations.id", "=", resource.id as never)
        .executeTakeFirst();
      if (!assignment) return outOfReach;
      const parent = await task(assignment.parentThreadId);
      if (!connection || !parent.reach) return parent;
      const delegated =
        (execution.runId !== null && assignment.parentRunId === execution.runId) ||
        assignment.connectionId === connection.agentConnectionId;
      return { ...parent, ownWork: delegated && parent.ownWork };
    }
    case "automation": {
      const trigger = await database
        .selectFrom("triggers")
        .select(["anchorThreadId", "originConnectionId", "createdBy"])
        .where("id", "=", resource.id as never)
        .executeTakeFirst();
      if (!trigger || trigger.createdBy !== owner) return outOfReach;
      return task(trigger.anchorThreadId, trigger.originConnectionId);
    }
    case "connection":
      return !connection || resource.id === connection.agentConnectionId ? inReach : outOfReach;
    case "tabs": {
      const ids = resource.ids ?? [];
      if (ids.length > 0) return tabsReach(ids);
      // A connection must name the tab to establish who opened it.
      if (connection && command.type === "tab.reopen") return { reach: !selected, ownWork: false };
      return { reach: !selected, ownWork: !selected && (ownTask !== null || ownAgent !== null) };
    }
    case "tab-group": {
      // A group is reached only when every tab in it is: none of its tabs is in an archived
      // profile, and under a selected grant every one is a tab in a profile it holds (never an
      // empty group). A member with no tab row hides the group from a selected grant only, as
      // before. Decided in one statement whatever the group is: a hidden group does the same work
      // as a missing one and answers the same (A6, rule 5).
      const excluded =
        connection?.grant.scope === "everything" ? connection.grant[excludedBrowsers] : undefined;
      const grantedProfiles = selected
        ? (connection?.grant.scope === "selected" ? connection.grant.resources : [])
            .flatMap((entry) => (entry.kind === "browser-profile" ? [entry.profileId] : []))
            .filter((profileId) => granted({ kind: "browser-profile", profileId }))
        : [];
      const { rows } = await sql<{ readonly reach: boolean }>`
        select exists (
          select 1
          from tab_layouts layout
          cross join lateral jsonb_array_elements(layout.items) item
          where layout.owner_id = ${owner}
            and item->>'kind' = 'group'
            and item->'group'->>'groupId' = ${resource.id}
            and (${!selected}
              or jsonb_array_length(coalesce(item->'group'->'tabIds', '[]'::jsonb)) > 0)
            and not exists (
              select 1
              from jsonb_array_elements_text(coalesce(item->'group'->'tabIds', '[]'::jsonb))
                member(tab_id)
              left join personal_tabs tab
                on tab.id = member.tab_id and tab.owner_id = ${owner}
              left join browser_profiles profile
                on profile.id = tab.profile_id
                  and profile.owner_id = ${owner}
                  and profile.purpose = 'person'
                  and profile.archived_at is null
              where (tab.profile_id is not null and profile.id is null)
                or tab.profile_id = any(${[...(excluded ?? [])]}::text[])
                or (${Boolean(connection)} and tab.kind = 'page' and tab.profile_id is null
                    and tab.opened_by = '"person"'::jsonb)
                or (${selected}
                  and (tab.profile_id is null or not (tab.profile_id = any(${grantedProfiles}::text[])))))
        ) as reach
      `.execute(database);
      // A group records no opener: it is never an agent's own work.
      return rows[0]?.reach ? { reach: true, ownWork: false } : outOfReach;
    }
    case "browser-session": {
      const session = await database
        .selectFrom("browserSessions")
        .leftJoin("browserProfiles", (join) =>
          join
            .onRef("browserProfiles.id", "=", "browserSessions.profileId")
            .on("browserProfiles.purpose", "=", "person"),
        )
        .select([
          "browserSessions.profileId",
          "browserSessions.opener",
          "browserProfiles.ownerId as profileOwnerId",
          "browserProfiles.archivedAt as profileArchivedAt",
        ])
        .where("browserSessions.id", "=", resource.id as never)
        .executeTakeFirst();
      if (!session) return outOfReach;
      if (
        session.profileId !== null &&
        (session.profileOwnerId !== owner || session.profileArchivedAt !== null)
      )
        return outOfReach;
      if (
        !granted(
          session.profileId === null
            ? null
            : { kind: "browser-profile", profileId: session.profileId },
        )
      )
        return outOfReach;
      if (connection) {
        const by = session.opener;
        const opened =
          (by?.kind === "agent" && by.connectionId === connection.agentConnectionId) ||
          (by?.kind === "task" &&
            by.threadId === ownTask &&
            (
              await database
                .selectFrom("runs")
                .select("connectionId")
                .where("id", "=", by.runId)
                .where("threadId", "=", by.threadId)
                .executeTakeFirst()
            )?.connectionId === connection.agentConnectionId);
        return { reach: true, ownWork: opened };
      }
      const used =
        (ownTask !== null || ownAgent !== null) &&
        (await database
          .selectFrom("browserSessionUses")
          .select("id")
          .where("sessionId", "=", resource.id as never)
          .$if(ownTask !== null, (query) => query.where("threadId", "=", ownTask!))
          .$if(ownTask === null, (query) => query.where("connectionId", "=", ownAgent!))
          .executeTakeFirst()) !== undefined;
      return { reach: true, ownWork: used };
    }
    case "browser-profile": {
      // A new profile has nothing to be outside of; a page with no profile is a Guest page,
      // which no selected grant names.
      if (row.scope === "new" && resource.id === null) return inReach;
      const reach = resource.id === null ? !selected : await profile(resource.id);
      if (!reach) return outOfReach;
      if (resource.task !== undefined) {
        const target = await task(resource.task);
        if (connection && command.type === "browser.session.start") {
          const opens = execution.mode === "auto" && (ownTask !== null || ownAgent !== null);
          if (!target.reach || !target.ownWork || opens || execution.mode === "full-access")
            return target;
          const madeForAgent =
            resource.id !== null &&
            (!execution.ceiling || execution.ceiling === "full-access") &&
            !!(await database
              .selectFrom("browserProfiles")
              .select("id")
              .where("id", "=", resource.id as BrowserProfileId)
              .where("ownerId", "=", owner)
              .where("madeForConnectionId", "=", connection.agentConnectionId)
              .where("archivedAt", "is", null)
              .where("purpose", "=", "person")
              .executeTakeFirst());
          return { ...target, ownWork: madeForAgent };
        }
        return target;
      }
      // A tab its own task, or the agent itself, opens is its own work; a browser not started
      // for either is not.
      return {
        reach: true,
        ownWork: command.type === "tab.open" && (ownTask !== null || ownAgent !== null),
      };
    }
    default: {
      // A new thing (no id yet) has nothing to be outside of; an existing one is named or not.
      const reach = !selected || (row.scope === "new" && resource.id === null) || !!namedAccess;
      if (!reach) return outOfReach;
      if (resource.task !== undefined) return task(resource.task);
      if (resource.kind !== "plugin") return inReach;
      if (!connection) return pluginReach;
      if (command.type === "plugins.workflow.start") return { ...inReach, ownLineage: true };
      if (
        command.type === "plugins.schedule.run" ||
        (command.type === "plugins.schedule.configure" && command.enabled)
      ) {
        // A fresh schedule runs under its enabler. Running an existing copy early still uses
        // its saved enabler's authority, even when another connection requests the firing.
        // A schedule nobody enabled lends no one's authority: its firing is declined.
        const schedule = await database
          .selectFrom("pluginScheduleAuthority")
          .select("enablerConnectionId")
          .where("pluginId", "=", command.pluginId)
          .where("scheduleName", "=", command.schedule)
          .executeTakeFirst();
        return {
          ...inReach,
          ownLineage: !schedule || schedule.enablerConnectionId === connection.agentConnectionId,
        };
      }
      return pluginReach;
    }
  }
}

/**
 * The plugin an ID names: one the owner has with an active version.
 */
/**
 * Whether a plugin acts now with a connection someone else than this one gave it: the person, or
 * another agent. Whatever runs its code anew runs it with that.
 */
async function actsByAnothersGrant(
  database: Kysely<DatabaseSchema>,
  owner: UserId,
  pluginId: string,
  { agentConnectionId }: { readonly agentConnectionId: string },
): Promise<boolean> {
  const connection = await database
    .selectFrom("agentConnections")
    .select("agentConnections.id")
    .where("agentConnections.userId", "=", owner)
    .where("agentConnections.pluginId", "=", pluginId)
    .where("agentConnections.revokedAt", "is", null)
    .where("agentConnections.parentConnectionId", "is distinct from", agentConnectionId)
    .where(activePluginBinding())
    .executeTakeFirst();
  return connection !== undefined;
}

async function commandPlugin(
  database: Kysely<DatabaseSchema>,
  owner: UserId,
  id: string,
  { placement }: { readonly placement: boolean },
) {
  return database
    .selectFrom("plugins as plugin")
    .innerJoin("pluginVersions as version", (join) =>
      join
        .onRef("version.pluginId", "=", "plugin.id")
        .onRef("version.version", "=", "plugin.activeVersion"),
    )
    .select(["plugin.id", "plugin.originConnectionId", "plugin.activeVersion"])
    .$if(placement, (query) =>
      query
        .leftJoin("pluginServers as placement", (join) =>
          join
            .onRef("placement.pluginId", "=", "plugin.id")
            .on(
              sql<boolean>`placement.installation_id = (select p.installation_id from plugin_servers p where p.plugin_id=plugin.id and not p.retired order by p.installation_id=p.plugin_id desc,p.installation_id limit 1)`,
            ),
        )
        .select("placement.computerId"),
    )
    .where("plugin.ownerId", "=", owner)
    .where("plugin.deleting", "=", false)
    .where("plugin.id", "=", id)
    .executeTakeFirst();
}

/**
 * Which face an answer to a stored Request is, read from that Request: the answer to an agent's
 * question is the caller's own work; a decline narrows; anything else allows what the person was
 * asked, which is the person's to give.
 */
function answerFace(
  request: { readonly kind: string; readonly presentation: unknown; readonly command: unknown },
  command: Command,
): number {
  if (request.kind === "harness.input") return 0;
  // A proposed command is the person's to answer, either way: an agent's answer points at it.
  if (request.command !== null) return 1;
  const response = (
    command as {
      readonly response?: { kind?: string; optionId?: string; value?: { decision?: unknown } };
    }
  ).response;
  if (response?.kind === "external" && response.value?.decision === "declined") return 2;
  if (response?.kind === "choice") {
    const options = (request.presentation as { options?: readonly { id: string; hint?: string }[] })
      .options;
    const chosen = options?.find((option) => option.id === response.optionId);
    if (chosen && requestOptionDeclines(chosen as never)) return 2;
  }
  return 1;
}

/** A type is held if any one face is available, before looking up its target. */
function commandTypeRule(
  row: CommandRow,
  caller: Pick<CommandRuleCaller, "connection" | "mode" | "subject">,
): CommandRuleAnswer {
  return row.faces
    .map((_, face) => commandRule(row, face, { ...caller, reach: true, ownWork: true }))
    .reduce(looser);
}

export function commandHeld(
  row: CommandRow,
  caller: Pick<CommandRuleCaller, "connection" | "mode" | "subject">,
): boolean {
  return commandTypeRule(row, caller).answer !== "not_found";
}

/**
 * The kinds a selected grant names a thing of, and how: the one table both what is listed
 * (`selectedHoldsKind`) and what is reached (`grantTargetOf`) read.
 */
const grantNamed = {
  "browser-profile": {
    target: (id: string): AgentGrantTarget => ({ kind: "browser-profile", profileId: id }),
    holds: (entry: AgentGrantResource) => entry.kind === "browser-profile",
  },
  plugin: {
    target: (id: string): AgentGrantTarget => ({
      kind: "plugin",
      target: { kind: "installed", pluginId: id },
    }),
    holds: (entry: AgentGrantResource) =>
      entry.kind === "plugin" && entry.target.kind === "installed",
  },
} satisfies Partial<Record<CommandResourceKind, unknown>>;
/** Kinds reached through a thing a grant names: a profile's sessions, tabs and tab groups. */
const reachedThrough: Partial<Record<CommandResourceKind, keyof typeof grantNamed>> = {
  "browser-session": "browser-profile",
  tabs: "browser-profile",
  // A group of tabs, each in a profile it holds (commandReach: tab-group).
  "tab-group": "browser-profile",
};

function grantTargetOf(resource: CommandResource): ExecutionGrantTarget | null {
  if (resource.id === null) return null;
  const named = grantNamed[resource.kind as keyof typeof grantNamed];
  return named ? named.target(resource.id) : null;
}

export async function assertLineageCompatibleReuse(
  database: Kysely<DatabaseSchema>,
  callerId: ThreadId,
  targetId: ThreadId,
): Promise<void> {
  const rows = await database
    .selectFrom("threads")
    .select(["id", "createdBy", "accessMode", "originConnectionId"])
    .where("id", "in", [callerId, targetId])
    .execute();
  const caller = rows.find((row) => row.id === callerId);
  const target = rows.find((row) => row.id === targetId);
  if (
    !caller ||
    !target ||
    caller.createdBy !== target.createdBy ||
    !threadAccessModeAtMost(target.accessMode, caller.accessMode) ||
    caller.originConnectionId !== target.originConnectionId
  )
    throw new OpensteerError({ code: "forbidden", message: "Start a new task for this work" });
  await assertPersonalOwner(database, caller.createdBy);
}
