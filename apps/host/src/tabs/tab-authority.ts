import {
  hiddenTarget,
  OpensteerError,
  agentGrantAllows,
  type AgentGrant,
  isAllowedConnectionPageUrl,
  type ResourceAccessLevel,
  type DeviceId,
  DeviceTabTargetSchema,
  ThreadIdSchema,
  type TabTarget,
  type UserId,
  type WorkOwner,
  type WorkOwnerKey,
  sameOwner,
  tabWorkOwner,
  workOwnerKey,
} from "@opensteer/core";
import {
  OpensteerStore,
  PluginStore,
  pluginListLimit,
  allowedLevel,
  readDeviceRulebook,
  type DeviceRulebook,
  resolveResourceAccess,
  admitExecution,
  authoritySubject,
  bindingAgentConnectionId,
  standingGrant,
  assertTaskScriptScope,
  executionAccess,
  authorizePageAddress,
  homeAddressesOf,
  type AgentConnectionAuthority,
  requirePersonalOwner,
  effectiveDeviceOwner,
  personalDeploymentOwner,
  lineageAllowsPersonalContext,
  type TabDatabase,
  type TabRecord,
  type TabWrite,
} from "@opensteer/database";
import { macAppIdentityOf } from "@opensteer/integration-core/computer-app";
import { requireDeviceAccess } from "../administration/device-access.js";
import type { TabActor } from "./ports.js";

export function tabOwner(actor: TabActor): UserId {
  if (actor.kind === "browser-binding") return actor.authority.ownerId;
  return actor.kind === "person"
    ? actor.ownerId
    : actor.kind === "run"
      ? actor.claims.requestedBy
      : actor.caller.userId;
}
export async function tabComputers(
  ownerId: UserId,
  ids: DeviceId[],
  database: TabDatabase,
  admittedOwner?: UserId,
) {
  const rows = ids.length
    ? await database
        .selectFrom("devices")
        .leftJoin("deviceDrivers as self", (join) =>
          join
            .onRef("self.deviceId", "=", "devices.id")
            .on("self.role", "=", "self")
            .on("self.detachedAt", "is", null),
        )
        .select([
          "devices.id",
          "devices.kind",
          "devices.ownerKind",
          "devices.ownerUserId",
          "name",
          "removedAt",
          "self.runnerId as selfRunnerId",
        ])
        .where("devices.id", "in", ids)
        .execute()
    : [];
  const byId = new Map(rows.map((row) => [row.id, row]));
  const personalOwner =
    admittedOwner ??
    (rows.some((row) => row.kind === "home") ? await personalDeploymentOwner(database) : null);
  return new Map(
    ids.map((id) => {
      const row = byId.get(id);
      return [
        id,
        {
          name: row?.name ?? "Computer",
          selfRunnerId: row?.selfRunnerId ?? null,
          removed:
            !row || row.removedAt !== null || effectiveDeviceOwner(row, personalOwner) !== ownerId,
        },
      ];
    }),
  );
}
export async function tabComputer(ownerId: UserId, computerId: DeviceId, database: TabDatabase) {
  return (await tabComputers(ownerId, [computerId], database)).get(computerId)!;
}
function scope(actor: TabActor) {
  if (actor.kind === "browser-binding") return { agentBindingId: actor.authority.agentBindingId };
  return actor.kind === "run"
    ? { agentBindingId: `run:${actor.claims.runId}` }
    : actor.kind === "connection"
      ? { agentConnectionId: actor.caller.connectionId }
      : { kind: "person" as const };
}
function deny(): never {
  throw hiddenTarget("Tab not found.", "not_found");
}
function requireAccess(access: ResourceAccessLevel | null, required: ResourceAccessLevel) {
  if (!access) deny();
  if (required === "read-write" && access !== "read-write")
    throw new OpensteerError({
      code: "forbidden",
      message: "Changing tabs requires read-write access.",
    });
}
export async function authorizeTabActor(
  actor: TabActor,
  database: TabDatabase,
  required: ResourceAccessLevel = "read-write",
): Promise<void> {
  await admitTabActor(actor, database, required);
}
/** The actor's live authority, and the connection it works for, if any. */
async function admitTabActor(
  actor: TabActor,
  database: TabDatabase,
  required: ResourceAccessLevel,
): Promise<AgentConnectionAuthority | null> {
  if (actor.kind === "person") {
    await requirePersonalOwner(database, actor.ownerId);
    return null;
  }
  if (actor.kind === "run") {
    await new OpensteerStore(database).assertActiveGrant(actor.claims);
  }
  const execution = await admitExecution(database, {
    ownerUserId: tabOwner(actor),
    subject: authoritySubject(scope(actor)),
    ...(actor.kind === "browser-binding" && actor.owner.kind === "task"
      ? { threadId: actor.owner.threadId }
      : {}),
    allowWhileHomeHeld: required === "read",
  });
  // Work from a bridge anyone may speak to never sees the person's tabs; it is read from the
  // connection row this admission already read, and the person's own Run reads nothing more.
  if (actor.kind === "run" && !lineageAllowsPersonalContext(execution.agentConnection)) deny();
  if (actor.kind === "browser-binding" && actor.authority.script)
    assertTaskScriptScope(actor.authority.script, execution);
  else requireAccess(executionAccess(execution), required);
  return execution.agentConnection;
}

/** One authority view for a projection; mutations build it again under the personal commit fence. */
export async function tabReadAuthority(actor: TabActor, database: TabDatabase) {
  const lineage = await admitTabActor(actor, database, "read");
  return tabTargetAuthority(actor, database, lineage);
}

function isHumanGuest(target: TabWrite): boolean {
  return target.kind === "page" && target.openedBy === "person" && !target.profileId;
}

/**
 * The apps a window may belong to: the one it was bound under, the one its bundle ID names, or,
 * where only the window is named, any app there. The window found is checked again by its app.
 */
function windowApps(
  book: DeviceRulebook,
  computerId: DeviceId,
  target: TabTarget | TabWrite,
  grant: AgentGrant,
) {
  if ("windowApp" in target)
    return target.windowApp ? [book.app(computerId, target.windowApp)] : [];
  const bundleId = "bundleId" in target ? target.bundleId : null;
  return [
    ...book
      .lent(grant)
      .filter(
        ({ app, deviceId }) =>
          deviceId === computerId &&
          app &&
          (!bundleId || macAppIdentityOf(app)?.bundleId === bundleId),
      ),
    book.app(computerId, {
      bundleId: bundleId ?? "*",
      displayName: bundleId ?? "Any app",
      teamId: null,
    }),
  ];
}

function tabTargetAuthority(
  actor: TabActor,
  database: TabDatabase,
  lineage: AgentConnectionAuthority | null,
) {
  const selected = lineage?.grant.scope === "selected" ? lineage : null;
  const lineageTasks = new Map<string, Promise<boolean>>();
  // A task of this same connection (its lineage): what a selected grant sees.
  const inLineage = (taskId: string) => {
    let held = lineageTasks.get(taskId);
    if (!held) {
      held = database
        .selectFrom("threads")
        .select("originConnectionId")
        .where("id", "=", ThreadIdSchema.parse(taskId))
        .executeTakeFirst()
        .then((row) => Boolean(lineage && row?.originConnectionId === lineage.agentConnectionId));
      lineageTasks.set(taskId, held);
    }
    return held;
  };
  /** Whether work is this connection's: its own direct work, or a task it started. */
  const ofConnection = async (owner: WorkOwner) =>
    owner.kind === "agent"
      ? lineage?.agentConnectionId === owner.connectionId
      : inLineage(owner.threadId);
  const ownerId = tabOwner(actor);
  // Only the person passed requirePersonalOwner. An execution still needs the
  // deployment owner lookup for a Home device, even with a standing grant.
  const admittedOwner = actor.kind === "person" ? ownerId : undefined;
  const computers = new Map<DeviceId, Promise<boolean>>();
  const resources = new Map<string, Promise<boolean>>();
  const devices = new Map<string, Promise<void>>();
  let rules: Promise<DeviceRulebook> | undefined;
  const profileRows = database
    .selectFrom("browserProfiles")
    .select(["id", "homeRunnerId", "purpose"])
    .where("ownerId", "=", ownerId)
    .where("archivedAt", "is", null);
  let profiles: ReturnType<typeof profileRows.execute> | undefined;
  const pluginRows = () =>
    new PluginStore(database).inventoryPage(ownerId, { limit: pluginListLimit });
  let plugins: ReturnType<typeof pluginRows> | undefined;
  const check = async (
    targetInput: TabTarget | TabWrite,
    required: ResourceAccessLevel = "read",
  ): Promise<boolean> => {
    const target =
      "ownerId" in targetInput ? targetInput : DeviceTabTargetSchema.parse(targetInput);
    if ("ownerId" in target && target.ownerId !== ownerId) return false;
    // A device grant never includes a person's private Guest pages.
    if (lineage && "ownerId" in target && isHumanGuest(target)) return false;
    const profileId = target.kind === "page" && "profileId" in target ? target.profileId : null;
    if (
      lineage &&
      profileId &&
      !agentGrantAllows(lineage.grant, { kind: "browser-profile", profileId }, required)
    )
      return false;
    // Rule 1's page rule: to a connection's work a page on an extension's address does not exist,
    // nor to any agent's one where the person acts as themselves.
    if (
      target.kind === "page" &&
      "url" in target &&
      !authorizePageAddress(
        { agentConnection: lineage, actor: actor.kind === "person" ? "person" : "agent" },
        target.url,
        homeAddressesOf(database),
      )
    )
      return false;
    if (actor.kind === "person" && "id" in target && required === "read") return true;
    let computerId = "computerId" in target ? target.computerId : undefined;
    let pluginId: string | undefined;
    if (target.kind === "plugin") {
      const plugin = (await (plugins ??= pluginRows())).items.find(
        (plugin) => plugin.id === target.pluginId,
      );
      if (!plugin) return false;
      pluginId = plugin.id;
      if (!plugin.pageComputerId) return false;
      computerId = await new OpensteerStore(database).requireSelfDeviceId(plugin.pageComputerId);
    } else if (profileId) {
      const profile = (await (profiles ??= profileRows.execute())).find(
        (profile) => profile.id === profileId,
      );
      if (
        !profile ||
        (profile.purpose === "engine-sign-in" &&
          (actor.kind !== "person" || (!("id" in target) && !actor.engineSignIn))) ||
        (computerId &&
          profile.homeRunnerId !==
            (await new OpensteerStore(database).requireDeviceSelfRunnerId(computerId)))
      )
        return false;
      computerId = profile.homeRunnerId
        ? await new OpensteerStore(database).requireSelfDeviceId(profile.homeRunnerId)
        : undefined;
    }
    if (computerId) {
      let allowed = computers.get(computerId);
      if (!allowed) {
        const id = computerId;
        allowed = tabComputers(ownerId, [id], database, admittedOwner).then(
          (rows) => !rows.get(id)!.removed,
        );
        computers.set(id, allowed);
      }
      if (!(await allowed)) return false;
    }
    if (actor.kind === "person") return true;
    const opener =
      "openedBy" in target && target.openedBy && target.openedBy !== "person"
        ? tabWorkOwner(target.openedBy)
        : null;
    // A browser script reaches the person's tabs and the tabs its own work opened, and a
    // connection's, the tabs any of its work opened: its direct work closes idle and the next
    // call opens it again, and the tabs it left are still its own, as are those of the tasks it
    // started.
    if (
      actor.kind === "browser-binding" &&
      "id" in target &&
      target.openedBy !== "person" &&
      !(opener && sameOwner(opener, actor.owner)) &&
      !(lineage && opener && (await ofConnection(opener)))
    )
      return false;
    if (selected) {
      if (!("openedBy" in target) || target.openedBy === "person") {
        if ("id" in target) return false;
      } else if (opener && !(await ofConnection(opener))) return false;
    }
    if (!computerId && !(target.kind === "page" && "guest" in target)) return false;
    if (computerId) {
      const capability = target.kind === "page" ? "browser" : "apps";
      const key = `${computerId}:${capability}`;
      let admission = devices.get(key);
      if (!admission) {
        admission = requireDeviceAccess(database, computerId, capability, true);
        devices.set(key, admission);
      }
      await admission;
    }
    if (target.kind === "window" || target.kind === "phone") {
      if (!computerId) return false;
      const book = await (rules ??= readDeviceRulebook(database, ownerId));
      const things =
        target.kind === "phone"
          ? [book.thing(computerId, "screen")]
          : windowApps(book, computerId, target, lineage?.grant ?? { scope: "everything" });
      for (const thing of things) {
        if (!thing) continue;
        const { access } = await resolveResourceAccess(database, {
          ownerUserId: ownerId,
          ...scope(actor),
          explicitAccess: "read-write",
          connectionCeiling: allowedLevel(thing),
          grantTarget: {
            kind: "device-thing",
            deviceId: thing.deviceId,
            thing: thing.thing,
            ...(thing.app ? { app: thing.app } : {}),
          },
        });
        if (access && (required === "read" || access === "read-write")) return true;
      }
      return false;
    }
    const key = `${target.kind}:${pluginId ?? profileId ?? computerId ?? "guest"}:${required}`;
    let allowed = resources.get(key);
    if (!allowed) {
      allowed = resolveResourceAccess(database, {
        ownerUserId: ownerId,
        ...scope(actor),
        explicitAccess: "read-write",
        // A Guest page is that computer's Guest browser; a plugin's page is that plugin.
        grantTarget: profileId
          ? { kind: "browser-profile", profileId }
          : pluginId
            ? { kind: "plugin", target: { kind: "installed", pluginId } }
            : target.kind === "page" && computerId
              ? { kind: "guest-browser", deviceId: computerId }
              : { kind: "device" },
      }).then(({ access, grantAccess, execution }) => {
        if (actor.kind === "browser-binding" && actor.authority.script) {
          assertTaskScriptScope(actor.authority.script, execution);
          return profileId === actor.authority.script.profileId && grantAccess === "read-write";
        }
        return Boolean(access && (required === "read" || access === "read-write"));
      });
      resources.set(key, allowed);
    }
    return allowed;
  };
  const allowed = async (target: TabTarget | TabWrite, required: ResourceAccessLevel = "read") => {
    try {
      return await check(target, required);
    } catch (error) {
      if (
        error instanceof OpensteerError &&
        ["forbidden", "not_found", "runner_offline"].includes(error.code)
      )
        return false;
      throw error;
    }
  };
  return Object.assign(allowed, { admittedOwner });
}

/** Reuse only inside one uninterrupted operation. A commit or browser wait needs a new admission. */
export async function tabWriteAuthority(actor: TabActor, database: TabDatabase) {
  const lineage = await admitTabActor(actor, database, "read-write");
  const canRead = tabTargetAuthority(actor, database, lineage);
  const authorize = async (target: TabTarget | TabWrite) => {
    if (
      lineage !== null &&
      "kind" in target &&
      target.kind === "page" &&
      "url" in target &&
      !isAllowedConnectionPageUrl(target.url)
    )
      throw new OpensteerError({
        code: "forbidden",
        message: "Use about:blank or an HTTP(S) URL without credentials.",
      });
    if (!(await canRead(target, "read-write"))) deny();
  };
  return { canRead, authorize };
}

export async function authorizeTabTarget(
  actor: TabActor,
  target: TabTarget | TabWrite,
  database: TabDatabase,
): Promise<void> {
  await (await tabWriteAuthority(actor, database)).authorize(target);
}
export async function canReadTab(
  actor: TabActor,
  row: TabRecord,
  database: TabDatabase,
): Promise<boolean> {
  try {
    return await (
      await tabReadAuthority(actor, database)
    )(row);
  } catch (error) {
    if (
      error instanceof OpensteerError &&
      ["forbidden", "not_found", "runner_offline"].includes(error.code)
    )
      return false;
    throw error;
  }
}

/**
 * The tabs an edit affects that work for a selected connection may not change. The person's own
 * work keeps membership authority over the whole strip and pays one indexed read for it.
 */
export async function deniedTabRows(
  actor: TabActor,
  rows: readonly TabRecord[],
  database: TabDatabase,
): Promise<ReadonlySet<TabRecord["id"]>> {
  if (actor.kind === "person" || !rows.length) return new Set();
  const agentConnectionId =
    actor.kind === "connection"
      ? actor.caller.connectionId
      : await bindingAgentConnectionId(database, scope(actor).agentBindingId!);
  const connection = agentConnectionId ? await admitTabActor(actor, database, "read-write") : null;
  const grant = connection?.grant;
  if (grant?.scope !== "selected") {
    // Membership edits may close even an offline or removed target. They must
    // still leave engine tabs alone, including for tasks without a connection.
    const home = homeAddressesOf(database);
    const denied = new Set(
      rows
        .filter((row) => (connection && isHumanGuest(row)) || home.isPersons(row.url))
        .map((row) => row.id),
    );
    const ids = [...new Set(rows.flatMap((row) => (row.profileId ? [row.profileId] : [])))];
    if (ids.length) {
      const engines = await database
        .selectFrom("browserProfiles")
        .select("id")
        .where("id", "in", ids)
        .where("purpose", "=", "engine-sign-in")
        .execute();
      const privateIds = new Set(engines.map(({ id }) => id));
      if (grant)
        for (const profileId of ids)
          if (!agentGrantAllows(grant, { kind: "browser-profile", profileId }, "read-write"))
            privateIds.add(profileId);
      for (const row of rows)
        if (row.profileId && privateIds.has(row.profileId)) denied.add(row.id);
    }
    return denied;
  }
  const check = tabTargetAuthority(actor, database, connection);
  const denied = new Set<TabRecord["id"]>();
  for (const row of rows) if (!(await check(row, "read-write"))) denied.add(row.id);
  return denied;
}

/**
 * The work an actor may see as a tab's user: the person's own tasks and connected agents, and
 * for work in a selected connection's lineage only that lineage's (its tasks and its own direct
 * work).
 */
export async function readableTabWork(
  actor: TabActor,
  owners: readonly WorkOwner[],
  database: TabDatabase,
): Promise<Set<WorkOwnerKey>> {
  if (!owners.length) return new Set();
  const ids = owners.flatMap((owner) => (owner.kind === "task" ? [owner.threadId] : []));
  const agentConnectionId =
    actor.kind === "person"
      ? null
      : actor.kind === "connection"
        ? actor.caller.connectionId
        : await bindingAgentConnectionId(database, scope(actor).agentBindingId!);
  const rows = ids.length
    ? await database
        .selectFrom("threads")
        .select(["id", "originConnectionId"])
        .where("id", "in", ids)
        .where("createdBy", "=", tabOwner(actor))
        .execute()
    : [];
  // Every connected agent named is the owner's: a tab's holders are read from the owner's tabs.
  const agents = owners.flatMap((owner) => (owner.kind === "agent" ? [owner] : []));
  const readable = (connectionId: string | null) =>
    new Set<WorkOwnerKey>([
      ...rows
        .filter((row) => connectionId === null || row.originConnectionId === connectionId)
        .map((row) => workOwnerKey({ kind: "task", threadId: row.id })),
      ...agents
        .filter((agent) => connectionId === null || agent.connectionId === connectionId)
        .map(workOwnerKey),
    ]);
  if (!agentConnectionId) return readable(null);
  // What it may see is authority: read through the one standing statement, as the last read
  // before it is used. A connection with no standing sees no work at all; a selected grant sees
  // its own lineage's.
  const grant = await standingGrant(database, tabOwner(actor), agentConnectionId);
  if (grant === null) return new Set();
  return readable(grant.scope === "selected" ? agentConnectionId : null);
}
