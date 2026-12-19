import {
  decideAccess,
  allTools,
  pluginGrantResource,
  intersectToolNames,
  toolScopeOf,
  type RuledTool,
  type AgentGrant,
  type UserId,
} from "@opensteer/core";
import {
  AgentConnectionStore,
  PluginAgentStore,
  PluginStore,
  coveredPluginServers,
  connectionGrantsAsHeld,
  defaultPluginRules,
  effectivePluginRule,
  installationRule,
  type PluginInstallation,
  type DatabaseSchema,
} from "@opensteer/database";
import { integrationToolEffect } from "@opensteer/integration-core/effect";
import type { AccessPluginView, AccessPluginSourceView } from "@opensteer/protocol";
import type { Kysely } from "kysely";
import { installedPluginSources } from "../plugins/engine-storage.js";

function given(
  grant: AgentGrant | null,
  pluginId: string,
  accountId?: string,
  tool?: RuledTool,
  installationId?: string,
) {
  if (!grant || grant.scope === "everything") return true;
  const resource = pluginGrantResource(grant, { kind: "installed", pluginId });
  const held =
    resource ??
    (!accountId
      ? coveredPluginServers(grant).find(
          (part) =>
            part.pluginId === pluginId &&
            (!installationId || (part.installationId ?? part.pluginId) === installationId),
        )
      : undefined);
  if (!held) return false;
  const account = resource?.accounts?.find((row) => row.accountId === accountId);
  if (accountId && resource?.accounts && !account) return false;
  const names = intersectToolNames(held.tools, account?.tools);
  if (!tool) return names?.length !== 0;
  const read = held.access === "read" || account?.access === "read";
  return (
    decideAccess({
      given: toolScopeOf(read ? "read" : "read-write"),
      rule: { decision: "allow", tools: names ? { kind: "selected", names } : allTools },
      tool,
    }).answer === "allow"
  );
}

export async function pluginAccessView(
  database: Kysely<DatabaseSchema>,
  owner: UserId,
  grant: AgentGrant | null,
): Promise<AccessPluginView[]> {
  const { items } = await new PluginStore(database).inventoryPage(owner, { limit: 500 });
  const plugins = items.filter((row) => given(grant, row.id));
  if (!plugins.length) return [];
  const settings = await new PluginAgentStore(database).settings(owner);
  const ids = plugins.flatMap((p) =>
    p.installations.flatMap((i) => (i.deviceId ? [i.deviceId] : [])),
  );
  const devices = new Map(
    ids.length
      ? (
          await database
            .selectFrom("devices")
            .select(["id", "name"])
            .where("id", "in", ids)
            .execute()
        ).map((d) => [d.id, d.name])
      : [],
  );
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
    .select([
      "tool.installationId",
      "tool.pluginId",
      "tool.version",
      "tool.name",
      "tool.title",
      "tool.annotations",
    ])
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
  );
  return plugins.map((plugin) => {
    const pluginId = plugin.id;
    const saved = settings.find((row) => row.pluginId === pluginId);
    const rules = saved ?? defaultPluginRules;
    const sandbox = linked.find((row) => row.id === pluginId);
    const accounts = sandbox?.accounts.filter((row) => given(grant, pluginId, row.accountId)) ?? [];
    const available = [
      ...(sandbox?.tools ?? []).map((tool) => ({ ...tool, title: tool.name })),
      ...servers
        .filter(
          (row) =>
            row.pluginId === pluginId &&
            row.version === plugin.version &&
            (!grant ||
              grant.scope === "everything" ||
              coveredPluginServers(grant).some(
                (part) => (part.installationId ?? part.pluginId) === row.installationId,
              )),
        )
        .map((row) => ({
          name: row.name,
          title: row.title,
          readOnly: integrationToolEffect(row.annotations) === "read",
        })),
    ].filter((tool) => given(grant, pluginId, undefined, tool));
    const tools = [...new Map(available.map((tool) => [tool.name, tool])).values()];
    const needs = sandbox?.missing
      ? { title: "Link an account", detail: null }
      : plugin.sandbox && !sandbox
        ? { title: "Plugin unavailable", detail: null }
        : plugin.server && !plugin.placement
          ? { title: "Choose a computer", detail: null }
          : null;
    const source = (
      name: string,
      accountId?: string,
      installation?: PluginInstallation,
    ): AccessPluginSourceView => {
      const rule = installation
        ? installationRule(rules, installation)
        : effectivePluginRule(rules, accountId);
      return {
        source: installation?.deviceId
          ? { kind: "device", deviceId: installation.deviceId }
          : accountId
            ? { kind: "account", accountId }
            : { kind: "plugin" },
        name,
        grantTarget: { kind: "installed", pluginId },
        ...rule,
        ...(grant?.scope === "selected" && rule.tools.kind === "selected"
          ? {
              tools: {
                kind: "selected",
                names: rule.tools.names.filter((name) =>
                  tools.some(
                    (tool) =>
                      tool.name === name &&
                      given(grant, pluginId, accountId, tool, installation?.installationId),
                  ),
                ),
              },
            }
          : {}),
        own: installation
          ? installation.accessRule
          : accountId
            ? (rules.accountRules.find((row) => row.accountId === accountId)?.decision ?? null)
            : rules.decision,
        needs,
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
      icon: null,
      fromDevice: false,
      revision: String(saved?.revision ?? 0),
      tools: tools.length ? tools.slice(0, 1000) : null,
      sources: [
        ...accounts.map((row) => source(row.label, row.accountId)),
        ...plugin.installations.flatMap((row) =>
          row.deviceId && given(grant, pluginId, undefined, undefined, row.installationId)
            ? [source(devices.get(row.deviceId) ?? plugin.name, undefined, row)]
            : [],
        ),
        ...(!accounts.length && !plugin.installations.length ? [source(plugin.name)] : []),
      ].slice(0, 200),
    };
  });
}
