import {
  agentGrantAccess,
  agentGrantAllowsTasks,
  agentGrantHolds,
  givenResources,
  givesNothing,
  pluginGrantResource,
  deviceThingKey,
  allTools,
  deviceReachRule,
  toolScopeOf,
  type UserId,
} from "@opensteer/core";
import { canonicalJson } from "@opensteer/shared/canonicalJson";
import type { Kysely } from "kysely";
import { AgentConnectionStore } from "./agent-connection-store.js";
import { connectionGrantsAsHeld } from "./resource-access.js";
import {
  allowsAllApps,
  hasFeature,
  ruledDevice,
  thingDecision,
  thingDefinitionId,
  thingKey,
} from "./device-access-compiler.js";
import {
  defaultPluginRules,
  effectivePluginRule,
  installationOnDevice,
  installationRule,
  type AccessStanding,
  type RuleEffect,
} from "./plugin-rule-store.js";
import { companyPluginStanding, ruleUnderCompany } from "./plugin-company.js";
import type { DatabaseSchema } from "./schema.js";
import { desktopAppSigner, type AgentGrant, type AgentGrantTarget } from "@opensteer/core";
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
  _rows: readonly ComputerRow[],
) {
  if (!grant || grant.scope === "everything") return true;
  const gives = (thing: AgentGrantTarget) => agentGrantAccess(grant, thing) !== null;
  switch (target.kind) {
    case "plugin": {
      const { pluginId, source } = target;
      if (source.kind === "device")
        return gives({
          kind: "plugin",
          target: { kind: "installed", pluginId, deviceId: source.deviceId },
        });
      const installed = { kind: "installed", pluginId } as const;
      if (!gives({ kind: "plugin", target: installed })) return false;
      const accounts = pluginGrantResource(grant, installed)?.accounts;
      return (
        !accounts ||
        (source.kind === "account" &&
          accounts.some((row) => row.accountId === source.accountId && !givesNothing(row)))
      );
    }
    case "device":
      return agentGrantHolds(grant, { kind: "device", deviceId: target.deviceId });
    case "apps":
      return agentGrantHolds(grant, { kind: "device-apps", deviceId: target.deviceId });
    case "files":
      return gives({ kind: "shell", deviceId: target.deviceId });
    case "app":
      return gives({
        kind: "device-thing",
        deviceId: target.deviceId,
        thing: deviceThingKey(target.app),
        app: target.app,
      });
    default:
      return gives({ kind: "device-thing", deviceId: target.deviceId, thing: target.kind });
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
  if (!deviceId || target.kind === "plugin") {
    if (target.kind !== "plugin" || (deviceId && !installed)) return null;
    const plugin = await db
      .selectFrom("plugins")
      .select(["id", "name", "source"])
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
    const standing = companyPluginStanding(db, plugin.source);
    const parent = ruleUnderCompany(saved ?? defaultPluginRules, standing);
    return {
      name: plugin.name,
      /** Why the company keeps all of it from running, whatever the person chose. */
      refused: standing.refused,
      // A decision about one tool reads both scopes with the tool itself (`decideInstallation`).
      installed: installed && { installation: installed, parent },
      rule: installed ? installationRule(parent, installed) : effectivePluginRule(parent, account),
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
      off: ruled.off,
      reach,
      rule: { decision, tools: allTools },
      rows: [],
      row: undefined,
    };
  }
  if (target.kind !== "app" && !hasFeature(device.platform, target.kind)) return null;
  const definition = thingDefinitionId(target, device.platform);
  const row = await db
    .selectFrom("deviceRules")
    .selectAll()
    .where("deviceId", "=", deviceId)
    .where("thing", "=", thingKey(definition, target.kind === "app" ? target.app : null))
    .executeTakeFirst();
  if (
    target.kind === "app" &&
    row?.app &&
    desktopAppSigner(row.app) !== desktopAppSigner(target.app)
  )
    return null;
  return {
    name: device.name,
    off: ruled.off,
    row,
    rows: row ? [row] : [],
    rule: {
      decision: thingDecision(ruled, device.platform, definition, row?.rule ?? null),
      tools: toolScopeOf(row?.access ?? "read-write", row?.tools),
    },
  };
}

/**
 * The connected agents a change of a rule is for: each whose grant, as the Home holds it, gives
 * anything of the thing itself, or of any other that the change makes a difference to.
 */
export async function agentsReached(
  db: Kysely<DatabaseSchema>,
  owner: UserId,
  target: AccessTarget,
  { after, before }: Pick<RuleEffect, "before" | "after">,
): Promise<{ readonly id: string; readonly name: string }[]> {
  const things: AccessStanding["thing"][] = [
    target,
    ...after
      .filter((next, index) => canonicalJson(next) !== canonicalJson(before[index]))
      .map(({ thing }) => thing),
  ];
  const agents = (await new AgentConnectionStore(db).list(owner))
    .flatMap((a) =>
      a.state === "active" && a.grant ? [{ id: a.id, name: a.label, grant: a.grant }] : [],
    )
    .slice(0, 200);
  const browser = things.find((thing) => thing.kind === "browser");
  const entries: AgentGrant[] = [
    ...agents.map(({ grant }) => grant),
    // All that is on that computer, by name: a browser profile itself does not say where it is.
    {
      scope: "selected",
      tasks: false,
      resources: browser ? [{ kind: "device", deviceId: browser.deviceId }] : [],
    },
  ];
  const roots = [...agents.map(({ id }) => id), null];
  const grants = await connectionGrantsAsHeld(db, owner, entries, roots);
  const browsers = givenResources(grants.at(-1)!).filter(
    ({ kind }) => kind === "browser-profile" || kind === "guest-browser",
  );
  const gives = (grant: AgentGrant, thing: AccessStanding["thing"]): boolean => {
    switch (thing.kind) {
      case "tasks":
        return agentGrantAllowsTasks(grant);
      case "browser":
        return browsers.some((resource) => agentGrantHolds(grant, resource));
      case "apps":
        return (
          reachesAccessTarget(grant, thing, []) ||
          givenResources(grant).some(
            (row) => row.kind === "device-thing" && row.app && row.deviceId === thing.deviceId,
          )
        );
      case "plugin": {
        // With some of its accounts only, it still has the tools that need none.
        const installed = { kind: "installed", pluginId: thing.pluginId } as const;
        return thing.source.kind === "plugin"
          ? agentGrantAccess(grant, { kind: "plugin", target: installed }) !== null
          : reachesAccessTarget(grant, thing, []);
      }
      default:
        return reachesAccessTarget(grant, thing, []);
    }
  };
  return agents.flatMap(({ id, name }, index) =>
    things.some((thing) => gives(grants[index]!, thing)) ? [{ id, name }] : [],
  );
}
