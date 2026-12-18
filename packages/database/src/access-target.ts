import { allTools, deviceReachRule, toolScopeOf, type Request, type UserId } from "@opensteer/core";
import { AccessChangeSchema, accessChangeTarget } from "@opensteer/protocol";
import type { Kysely } from "kysely";
import { AgentConnectionStore } from "./agent-connection-store.js";
import { connectionGrantsAsHeld } from "./resource-access.js";
import {
  allowsAllApps,
  devicePlugins,
  ruledDevice,
  thingDecision,
  thingDefinitionId,
} from "./device-access-compiler.js";
import {
  defaultPluginRules,
  effectivePluginRule,
  installationOnDevice,
  installationRule,
} from "./plugin-rule-store.js";
import type { DatabaseSchema } from "./schema.js";
import { desktopAppSigner, desktopAppStorageKey, type AgentGrant } from "@opensteer/core";
import type { AccessChange, AccessTarget } from "@opensteer/protocol";
import type { ComputerRow } from "./device-access-compiler.js";

/** The device a rule or a change is about; null for an installed plugin and its accounts. */
export function accessDeviceId(target: AccessTarget | AccessChange) {
  return target.kind === "plugin"
    ? target.source.kind === "device"
      ? target.source.deviceId
      : null
    : target.deviceId;
}

/** A named grant still reaches the saved rule while the approval is paused. It lends no tools. */
export function reachesAccessTarget(
  grant: AgentGrant | null,
  target: AccessTarget,
  rows: readonly ComputerRow[],
) {
  if (!grant || grant.scope === "everything") return true;
  if (target.kind === "plugin" && target.source.kind !== "device") {
    const source = target.source;
    return grant.resources.some(
      (r) =>
        r.kind === "plugin" &&
        r.target.kind === "installed" &&
        r.target.pluginId === target.pluginId &&
        (!r.accounts ||
          (source.kind === "account" && r.accounts.some((a) => a.accountId === source.accountId))),
    );
  }
  const deviceId = accessDeviceId(target);
  if (grant.resources.some((r) => r.kind === "device" && r.deviceId === deviceId)) return true;
  if (
    target.kind === "plugin" &&
    grant.resources.some(
      (r) =>
        r.kind === "plugin" &&
        r.target.kind === "installed" &&
        r.target.pluginId === target.pluginId,
    )
  )
    return true;
  switch (target.kind) {
    case "device":
      return false;
    case "files":
      return grant.files?.includes(target.deviceId) ?? false;
    case "apps":
    case "app":
      if (grant.resources.some((r) => r.kind === "device-apps" && r.deviceId === deviceId))
        return true;
      if (target.kind === "apps") return false;
      return grant.resources.some(
        (r) =>
          r.kind === "computer-app" &&
          r.deviceId === deviceId &&
          r.app.kind === "mac-app" &&
          "bundleId" in target.app &&
          r.app.teamId === target.app.teamId &&
          r.app.bundleId === target.app.bundleId.toLowerCase() &&
          rows.some(
            (row) =>
              row.id === r.approvalId &&
              row.deviceId === deviceId &&
              row.computerAppKey === desktopAppStorageKey(target.app) &&
              row.computerApp !== null &&
              desktopAppSigner(row.computerApp) === desktopAppSigner(target.app),
          ),
      );
    case "screen":
      return grant.resources.some(
        (r) =>
          r.kind === "computer-app" &&
          r.deviceId === deviceId &&
          r.app.kind === "phone-screen" &&
          rows.some(
            (row) =>
              row.id === r.approvalId &&
              row.deviceId === deviceId &&
              r.app.kind === "phone-screen" &&
              row.integrationDefinitionId === r.app.definitionId,
          ),
      );
    case "plugin":
      return grant.resources.some(
        (r) =>
          r.kind === "plugin" &&
          r.target.kind === "device-account" &&
          rows.some(
            (row) =>
              row.deviceId === deviceId &&
              row.integrationDefinitionId === target.pluginId &&
              r.target.kind === "device-account" &&
              r.target.integrationConnectionId === row.id,
          ),
      );
  }
}

/** The same subject while paused, before first use, and when compiled into callable tools. */
export async function accessSubject(
  db: Kysely<DatabaseSchema>,
  owner: UserId,
  target: AccessTarget,
) {
  const deviceId = accessDeviceId(target);
  const installed =
    deviceId && target.kind === "plugin"
      ? await installationOnDevice(db, target.pluginId, deviceId).executeTakeFirst()
      : undefined;
  if (!deviceId || installed) {
    if (target.kind !== "plugin") return null;
    const plugin = await db
      .selectFrom("plugins")
      .select(["id", "name"])
      .where("id", "=", target.pluginId)
      .where("ownerId", "=", owner)
      .where("deleting", "=", false)
      .executeTakeFirst();
    if (!plugin) return null;
    const saved = await db
      .selectFrom("pluginAgentSettings")
      .selectAll()
      .where("ownerUserId", "=", owner)
      .where("pluginId", "=", plugin.id)
      .executeTakeFirst();
    const account = target.source.kind === "account" ? target.source.accountId : undefined;
    return {
      name: installed?.name ?? plugin.name,
      rule: installed
        ? installationRule(saved ?? defaultPluginRules, installed)
        : effectivePluginRule(saved ?? defaultPluginRules, account),
      rows: [],
      row: undefined,
    };
  }
  const device = await db
    .selectFrom("devices")
    .select(["name", "accessPolicy", "kind", "platform"])
    .where("id", "=", deviceId)
    .where("removedAt", "is", null)
    .where((eb) => eb.or([eb("ownerUserId", "=", owner), eb("kind", "=", "home")]))
    .executeTakeFirst();
  if (!device || target.kind === "device") return null;
  const ruled = ruledDevice(device.accessPolicy);
  if (target.kind === "files" || target.kind === "apps") {
    if (device.kind === "phone" || device.kind === "agent-phone") return null;
    const reach = deviceReachRule(ruled, target.kind);
    const decision =
      reach === "selected" ||
      // The main computer's files are no setting of the person's, so nobody is asked about them.
      (target.kind === "files" && device.kind === "home" && reach === "ask") ||
      (target.kind === "apps" && !allowsAllApps(device.platform) && reach === "ask")
        ? ("refuse" as const)
        : reach;
    return {
      name: device.name,
      reach,
      rule: { decision, tools: allTools },
      rows: [],
      row: undefined,
    };
  }
  const definition = thingDefinitionId(target, device.platform);
  if (target.kind === "screen" && !["ios", "android"].includes(device.platform ?? "")) return null;
  if (target.kind === "plugin" && !devicePlugins(device.platform).some((d) => d.id === definition))
    return null;
  const row = await db
    .selectFrom("integrationConnections")
    .selectAll()
    .where("ownerUserId", "=", owner)
    .where("deviceId", "=", deviceId)
    .where("connectionKind", "=", "computer")
    .where("status", "!=", "revoked")
    .where("integrationDefinitionId", "=", definition)
    .$if(target.kind === "app", (q) =>
      q.where("computerAppKey", "=", target.kind === "app" ? desktopAppStorageKey(target.app) : ""),
    )
    .executeTakeFirst();
  if (
    target.kind === "app" &&
    row?.computerApp &&
    desktopAppSigner(row.computerApp) !== desktopAppSigner(target.app)
  )
    return null;
  return {
    name: device.name,
    off: ruled.off,
    row,
    rows: row ? [row] : [],
    rule: {
      decision: thingDecision(ruled, device.platform, definition, row?.computerRule ?? null),
      tools: toolScopeOf(row?.computerAccess ?? "read-write", row?.computerTools),
    },
  };
}

/** A card names the other active connections whose current grants reach this exact thing. */
export async function accessAudience(db: Kysely<DatabaseSchema>, owner: UserId) {
  const agents = (await new AgentConnectionStore(db).list(owner))
    .flatMap((a) =>
      a.state === "active" && a.grant ? [{ id: a.id, name: a.label, grant: a.grant }] : [],
    )
    .slice(0, 200);
  const grants = await connectionGrantsAsHeld(
    db,
    owner,
    agents.map((a) => a.grant),
  );
  const rows = agents.some((a) => a.grant.scope === "selected")
    ? await db
        .selectFrom("integrationConnections")
        .selectAll()
        .where("ownerUserId", "=", owner)
        .where("connectionKind", "=", "computer")
        .where("status", "!=", "revoked")
        .execute()
    : [];
  return (target: AccessTarget, proposer?: string) => [
    ...(proposer ? ["your tasks"] : []),
    ...agents.flatMap((a, i) =>
      a.id !== proposer && reachesAccessTarget(grants[i]!, target, rows)
        ? [a.name.slice(0, 200)]
        : [],
    ),
  ];
}

export async function refreshAccessAudience(
  db: Kysely<DatabaseSchema>,
  requests: readonly Request[],
) {
  const asked = requests.filter((r) => r.status === "pending" && r.command?.alsoCovers);
  if (!asked.length) return;
  const audience = await accessAudience(db, asked[0]!.requestedBy);
  for (const request of asked) {
    const part = request.command!;
    const change = AccessChangeSchema.parse(part.command.change);
    part.alsoCovers = audience(accessChangeTarget(change), part.proposer.connectionId);
  }
}
