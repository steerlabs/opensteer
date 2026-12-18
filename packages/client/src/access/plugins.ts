import type { AccessDecision, ToolScope } from "@opensteer/core";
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

export function pluginSourceTarget(plugin: AccessPluginView, { source }: AccessPluginSourceView) {
  return { kind: "plugin", pluginId: plugin.pluginId, source } as const;
}

export function pluginAccessRows(view: AccessView, deviceId?: string) {
  return view.plugins.flatMap((plugin) => {
    const sources = plugin.sources.filter(
      ({ source }) => !deviceId || (source.kind === "device" && source.deviceId === deviceId),
    );
    const first = sources[0];
    if (deviceId && !first) return [];
    const summary = first
      ? sources.every((s) => s.decision === first.decision)
        ? words.rule[first.decision]
        : words.varies
      : words.missing;
    return [
      {
        plugin,
        title: plugin.name,
        icon: plugin.icon,
        summary,
        detail:
          deviceId && first
            ? toolsSummary(plugin, first.tools)
            : accessList(sources.filter((s) => s.source.kind !== "plugin").map((s) => s.name)) ||
              null,
        destination: {
          page: "plugin",
          pluginId: plugin.pluginId,
          source: first?.source ?? { kind: "plugin" },
        } as const,
      },
    ];
  });
}

export function pluginAccessView(
  view: AccessView,
  plugin: AccessPluginView,
  options: {
    setupDeviceId?: string;
    connections?: readonly AgentConnection[];
  } = {},
) {
  const sources = plugin.sources.flatMap((item) => {
    const target = pluginSourceTarget(plugin, item);
    const id = item.source.kind === "device" ? item.source.deviceId : null;
    if (options.setupDeviceId && id !== options.setupDeviceId) return [];
    const device = view.devices.find((d) => d.deviceId === id);
    const disabled = device?.access === "none";
    const decision = disabled ? "refuse" : item.decision;
    // A built-in plugin follows its device's preset when set to the same decision.
    // An installed plugin's computer follows the plugin's own rule instead, so keep its choice explicit.
    const change = (rule: AccessDecision | null): AccessChange => ({
      ...target,
      rule: plugin.fromDevice && device && rule === device.access ? null : rule,
    });
    const needs = decision === "refuse" ? null : item.needs;
    // Built-in permission needs ("Allow Calendar on Studio Mac") lead to OS permission setup;
    // update notices ("Update Opensteer on this Mac" / "Update Opensteer on this iPhone") stay plain text.
    const needsPermission = plugin.fromDevice && needs !== null && needs.title.startsWith("Allow ");
    return [
      {
        key: accessTargetKey(target),
        target,
        title: item.name,
        decision,
        summary: words.rule[decision],
        detail: decision === "refuse" ? null : toolsSummary(plugin, item.tools),
        note: disabled ? words.sourceOff(item.name) : decision === "ask" ? words.ask : null,
        link: disabled
          ? {
              label: words.open(item.name),
              destination: { page: "device", deviceId: device.deviceId } as const,
            }
          : null,
        needs,
        needsPermission,
        choices: disabled
          ? []
          : words.decisions.map((choice) => ({
              ...choice,
              change: change(choice.value),
            })),
        change,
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
