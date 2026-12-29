import {
  decideAccess,
  allTools,
  coversTool,
  pluginGrantResource,
  intersectToolNames,
  limitedTools,
  toolScopeOf,
  type RuledTool,
  type AgentGrant,
  type UserId,
} from "@opensteer/core";
import {
  AgentConnectionStore,
  companyProvides,
  PluginAgentStore,
  PluginStore,
  coveredPluginServers,
  deviceRules,
  grantedInstallation,
  connectionGrantsAsHeld,
  defaultPluginRules,
  effectivePluginRule,
  installationRule,
  type PluginInventoryInstallation,
  type DatabaseSchema,
} from "@opensteer/database";
import { integrationToolEffect } from "@opensteer/integration-core/effect";
import {
  pluginMark,
  type AccessPluginView,
  type AccessPluginSourceView,
} from "@opensteer/protocol";
import type { Kysely } from "kysely";
import { installedPluginSources } from "../plugins/engine-storage.js";
import { originView, pluginSlug } from "../plugins/plugin-catalogue.js";
import { pluginIconRefOf } from "../plugins/plugin-icons.js";
import type { PluginUpdater } from "../plugins/plugin-updater.js";

function given(
  grant: AgentGrant | null,
  pluginId: string,
  accountId?: string,
  tool?: RuledTool,
  installationId?: string,
) {
  if (!grant || grant.scope === "everything") return true;
  if (installationId) {
    const scope = grantedInstallation(grant, installationId, tool);
    return scope !== null && (!tool || coversTool(scope, tool));
  }
  const resource = pluginGrantResource(grant, { kind: "installed", pluginId });
  if (!accountId && !tool && coveredPluginServers(grant).some((part) => part.pluginId === pluginId))
    return true;
  if (!resource) return false;
  const account = resource?.accounts?.find((row) => row.accountId === accountId);
  if (accountId && resource?.accounts && !account) return false;
  const names = intersectToolNames(resource.tools, account?.tools);
  if (!tool) return names?.length !== 0;
  const read = resource.access === "read" || account?.access === "read";
  return (
    decideAccess({
      given: toolScopeOf(read ? "read" : "read-write"),
      rule: { decision: "allow", tools: names ? { kind: "selected", names } : allTools },
      tool,
    }).answer === "allow"
  );
}

type OfferedTool = NonNullable<AccessPluginSourceView["offers"]>[number];
const listed = (tools: readonly OfferedTool[]) => (tools.length ? tools.slice(0, 1000) : null);
/** What several places offer, by name. A tool only reads where it only reads at each. */
function everywhere(places: readonly (readonly OfferedTool[])[]): OfferedTool[] {
  const tools = new Map<string, OfferedTool>();
  for (const tool of places.flat()) {
    const known = tools.get(tool.name);
    tools.set(
      tool.name,
      known ? { ...known, readOnly: known.readOnly && tool.readOnly } : { ...tool },
    );
  }
  return [...tools.values()];
}

/** The rules of every plugin, or of the one named, at each place it works. */
export async function pluginAccessView(
  database: Kysely<DatabaseSchema>,
  owner: UserId,
  grant: AgentGrant | null,
  catalog?: Pick<PluginUpdater, "standing">,
  pluginId?: string,
): Promise<AccessPluginView[]> {
  const { items } = await new PluginStore(database).inventoryPage(owner, {
    limit: 500,
    ...(pluginId ? { pluginIds: [pluginId] } : {}),
  });
  const plugins = items.filter((row) => given(grant, row.id));
  if (!plugins.length) return [];
  const settings = await new PluginAgentStore(database).settings(owner);
  const standing = await catalog?.standing();
  const linked = await installedPluginSources(
    database,
    plugins.filter((row) => row.sandbox).map((row) => row.id),
  );
  const servers = await database
    .selectFrom("pluginServerTools as tool")
    .innerJoin("pluginServers as server", (join) =>
      join
        .onRef("server.installationId", "=", "tool.installationId")
        .on("server.retired", "=", false)
        .onRef("server.generation", "=", "tool.generation")
        .onRef("server.version", "=", "tool.version"),
    )
    .select(["tool.installationId", "tool.name", "tool.title", "tool.annotations"])
    .where(
      "tool.pluginId",
      "in",
      plugins.map((row) => row.id),
    )
    .where("tool.status", "=", "active")
    .orderBy("tool.name")
    .execute();
  const agents =
    grant?.scope === "selected"
      ? []
      : (await new AgentConnectionStore(database).list(owner))
          .flatMap((agent) =>
            agent.state === "active" && agent.grant
              ? [{ id: agent.id, label: agent.label, grant: agent.grant }]
              : [],
          )
          .slice(0, 200);
  const held = await connectionGrantsAsHeld(
    database,
    owner,
    agents.map((agent) => agent.grant),
    agents.map((agent) => agent.id),
  );
  return plugins.map((plugin) => {
    const pluginId = plugin.id;
    const saved = settings.find((row) => row.pluginId === pluginId);
    const rules = saved ?? defaultPluginRules;
    const sandbox = linked.find((row) => row.id === pluginId);
    // An account the company provides is not the person's to see or to rule on.
    const provided = companyProvides(database, plugin.source);
    const accounts =
      sandbox?.accounts.filter(
        (row) => !provided(row.requirement) && given(grant, pluginId, row.accountId),
      ) ?? [];
    /** The tools there now, each as its own version has it. */
    const installed = (installation: PluginInventoryInstallation): OfferedTool[] =>
      servers.flatMap((row) => {
        if (!installation.answers || row.installationId !== installation.installationId) return [];
        const readOnly = integrationToolEffect(row.annotations) === "read";
        const tool = { name: row.name, title: row.title, readOnly };
        return given(grant, pluginId, undefined, tool, row.installationId) ? [tool] : [];
      });
    const own = (accountId?: string): OfferedTool[] =>
      (sandbox?.tools ?? [])
        .filter((tool) => given(grant, pluginId, accountId, tool))
        .map((tool) => ({ ...tool, title: tool.name }));
    const tools = everywhere([own(), ...plugin.installations.map(installed)]);
    const source = (
      name: string,
      accountId?: string,
      installation?: PluginInventoryInstallation,
    ): AccessPluginSourceView => {
      const offers = installation ? installed(installation) : own(accountId);
      const rule = installation
        ? {
            ...installationRule(rules, installation),
            tools: limitedTools(
              rules.tools,
              toolScopeOf(installation.accessLevel ?? "read-write", installation.accessTools),
              offers,
            ),
          }
        : effectivePluginRule(rules, accountId);
      return {
        source: installation?.deviceId
          ? { kind: "device", deviceId: installation.deviceId }
          : accountId
            ? { kind: "account", accountId }
            : { kind: "plugin" },
        name,
        device: installation
          ? !installation.accessPolicy || installation.accessPolicy.use === false
            ? "none"
            : deviceRules(installation.accessPolicy).preset
          : null,
        ...rule,
        ...(grant?.scope === "selected" && rule.tools.kind === "selected"
          ? {
              tools: {
                kind: "selected",
                names: rule.tools.names.filter((name) => offers.some((tool) => tool.name === name)),
              },
            }
          : {}),
        offers: listed(offers),
        own: installation
          ? installation.accessRule
          : accountId
            ? (rules.accountRules.find((row) => row.accountId === accountId)?.decision ?? null)
            : rules.decision,
        agents: agents.flatMap((agent, i) =>
          given(held[i]!, pluginId, accountId, undefined, installation?.installationId)
            ? [
                {
                  connectionId: agent.id,
                  name: agent.label,
                  everything: agent.grant.scope === "everything",
                },
              ]
            : [],
        ),
      };
    };
    return {
      pluginId,
      name: plugin.name,
      iconRef: plugin.sandbox
        ? pluginIconRefOf(sandbox?.icons, "plugin")
        : (standing?.(plugin)?.iconRef ?? null),
      mark: pluginMark({ origin: originView(plugin.source), slug: pluginSlug(plugin) }),
      revision: String(saved?.revision ?? 0),
      limit:
        grant?.scope === "selected" && rules.tools.kind === "selected"
          ? {
              kind: "selected",
              names: rules.tools.names.filter((name) => tools.some((tool) => tool.name === name)),
            }
          : rules.tools,
      tools: listed(tools),
      sources: [
        ...accounts.map((row) => source(row.label, row.accountId)),
        ...plugin.installations.flatMap((row) =>
          row.deviceId && given(grant, pluginId, undefined, undefined, row.installationId)
            ? [source(row.deviceName ?? plugin.name, undefined, row)]
            : [],
        ),
        ...(!accounts.length && !plugin.installations.length ? [source(plugin.name)] : []),
      ].slice(0, 200),
    };
  });
}
