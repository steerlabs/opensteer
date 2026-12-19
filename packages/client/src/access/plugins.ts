import type { AccessDecision, DevicePermissionsMap, ToolScope } from "@opensteer/core";
import { toolPickerView, toolsSummary } from "./tools.js";
import { agentPluginSelection } from "./agent-plugins.js";
import { draftFromGrant, connectionGrant } from "../host/connected-agent-view.js";
import {
  accessTargetKey,
  type AccessChange,
  type AccessPluginView,
  type AccessPluginSourceView,
  type AccessView,
  type AgentConnection,
} from "@opensteer/protocol";
import { accessCopy as words, accessList } from "./copy.js";
import { pluginOffOnDevice } from "./off-on-device.js";

export function pluginSourceTarget(plugin: AccessPluginView, { source }: AccessPluginSourceView) {
  return { kind: "plugin", pluginId: plugin.pluginId, source } as const;
}

/** Every plugin, wherever it is used, whose name, sources or tools match. */
export function pluginAccessRows(view: AccessView, query = "") {
  return view.plugins
    .map((plugin) => {
      const { sources } = plugin;
      const first = sources[0];
      return {
        plugin,
        title: plugin.name,
        summary: first
          ? sources.every((s) => s.decision === first.decision)
            ? words.rule[first.decision]
            : words.varies
          : words.missing,
        detail:
          accessList(sources.filter((s) => s.source.kind !== "plugin").map((s) => s.name)) || null,
        destination: {
          page: "plugin",
          pluginId: plugin.pluginId,
          source: first?.source ?? { kind: "plugin" },
        } as const,
      };
    })
    .filter((row) => pluginMatches(row, query));
}

export function pluginMatches(
  row: { plugin: AccessPluginView; title: string; detail: string | null; summary: string },
  query: string,
) {
  return [row.title, row.detail, row.summary, ...(row.plugin.tools?.map((t) => t.title) ?? [])]
    .join(" ")
    .toLowerCase()
    .includes(query.trim().toLowerCase());
}

/** What holds for a plugin at one of its sources, and the change each choice there makes. */
export function pluginSourceRule(
  view: AccessView,
  plugin: AccessPluginView,
  item: AccessPluginSourceView,
) {
  const target = pluginSourceTarget(plugin, item);
  const { source } = item;
  const device =
    source.kind === "device" ? view.devices.find((d) => d.deviceId === source.deviceId) : undefined;
  const off = device?.access === "none" ? device : null;
  const decision = off ? "refuse" : item.decision;
  // A built-in plugin follows its device's preset when set to the same decision.
  // An installed plugin's computer follows the plugin's own rule instead, so keep its choice explicit.
  const change = (rule: AccessDecision | null): AccessChange => ({
    ...target,
    rule: plugin.fromDevice && device && rule === device.access ? null : rule,
  });
  return {
    target,
    /** The device, where it is set to No access: nothing chosen here holds until that changes. */
    off,
    decision,
    summary: words.rule[decision],
    choices: off
      ? []
      : words.decisions.map((choice) => ({ ...choice, change: change(choice.value) })),
    change,
  };
}

export function pluginAccessView(
  view: AccessView,
  plugin: AccessPluginView,
  options: {
    setupDeviceId?: string;
    connections?: readonly AgentConnection[];
    here?: string | null;
    /** What a device's own system allows, as it last said. */
    permissionsOf?: (deviceId: string) => DevicePermissionsMap | null | undefined;
  } = {},
) {
  const sources = plugin.sources.flatMap((item) => {
    const id = item.source.kind === "device" ? item.source.deviceId : null;
    if (options.setupDeviceId && id !== options.setupDeviceId) return [];
    const { off, ...rule } = pluginSourceRule(view, plugin, item);
    const { target, decision } = rule;
    return [
      {
        ...rule,
        key: accessTargetKey(target),
        title: item.name,
        ...pluginOffOnDevice(
          {
            summary: rule.summary,
            detail: decision === "refuse" ? null : toolsSummary(plugin, item.tools),
          },
          plugin,
          { decision, tools: item.tools },
          id ? options.permissionsOf?.(id) : null,
          { name: item.name, here: id !== null && id === options.here },
        ),
        note: off ? words.sourceOff(item.name) : decision === "ask" ? words.ask : null,
        link: off
          ? {
              label: words.open(item.name),
              destination: { page: "device", deviceId: off.deviceId } as const,
            }
          : null,
        needs: decision === "refuse" ? null : item.needs,
        picker: decision === "refuse" ? null : toolPickerView(plugin, item.tools),
        changeTools: (tools: ToolScope): AccessChange => ({ ...target, tools }),
        agents: item.agents,
      },
    ];
  });
  const roster = new Map(options.connections?.filter((c) => !c.revokedAt).map((c) => [c.id, c]));
  const agents = new Map(
    [
      ...Array.from(roster.values(), (c) => ({
        connectionId: c.id,
        name: c.label,
        everything: c.grant?.scope === "everything",
      })),
      ...sources.flatMap((source) => source.agents),
    ].map((agent) => [agent.connectionId, agent]),
  );
  function agentSummary(agent: AccessPluginSourceView["agents"][number]) {
    if (agent.everything) return words.everything;
    const picked = sources.filter((s) =>
      s.agents.some((a) => a.connectionId === agent.connectionId),
    );
    if (!picked.length) return words.notSelected;
    const connection = roster.get(agent.connectionId);
    if (connection) {
      const draft = draftFromGrant(connectionGrant(connection));
      const selection = agentPluginSelection(plugin, draft);
      if (selection.picked.length === picked.length) return selection.summary;
    }
    return picked.length === sources.length
      ? words.selectedAccess
      : accessList(picked.map((s) => s.title));
  }
  const who = options.setupDeviceId
    ? []
    : [
        { title: words.tasks, summary: words.everything, destination: null },
        ...[...agents.values()].map((agent) => ({
          title: agent.name,
          summary: agentSummary(agent),
          destination: {
            page: "agent",
            connectionId: agent.connectionId,
            pluginId: plugin.pluginId,
          } as const,
        })),
      ];
  const hasAccounts = sources.some((s) => s.target.source.kind === "account");
  const hasDevices = sources.some((s) => s.target.source.kind === "device");
  return {
    title: plugin.name,
    icon: plugin.icon,
    detail: plugin.fromDevice ? words.comesWith(sources.length) : words.installed,
    heading: plugin.fromDevice
      ? words.devices
      : hasAccounts && hasDevices
        ? words.deviceHeading
        : hasAccounts
          ? sources.length === 1
            ? words.account
            : words.accounts
          : hasDevices
            ? sources.length === 1
              ? words.computerHeading
              : words.computersHeading
            : null,
    sources,
    who,
  };
}
