import {
  allTools,
  agentGrantPluginTargetKey,
  intersectToolNames,
  scopedPluginGrant,
  toolScopeOf,
  toolScopeWithin,
  type AgentGrantResource,
  type AgentGrantPluginTarget,
  type PluginAccountAccess,
  type ToolScope,
} from "@opensteer/core";
import type { AccessPluginView, AccessView, PluginSource } from "@opensteer/protocol";
import {
  toggleDraftResource,
  draftHas,
  type AgentGrantDraft,
} from "../host/connected-agent-view.js";
import { accessCopy as words, accessList } from "./copy.js";
import { toolPickerView, toolsSummary } from "./tools.js";
import { accessDestination } from "./destinations.js";

export interface DevicePluginTarget {
  deviceId: string;
  pluginId: string;
  connectionId: string;
}
type PluginGrant = Extract<AgentGrantResource, { kind: "plugin" }>;
type Terms = Pick<PluginGrant, "tools" | "access">;
function targetOf(
  pluginId: string,
  source: PluginSource,
  targets: readonly DevicePluginTarget[],
): AgentGrantPluginTarget | null {
  if (source.kind !== "device") return { kind: "installed", pluginId };
  const match = targets.find((t) => t.deviceId === source.deviceId && t.pluginId === pluginId);
  return match ? { kind: "device-account", integrationConnectionId: match.connectionId } : null;
}
function held(draft: AgentGrantDraft, target: AgentGrantPluginTarget) {
  return draft.resources.find(
    (r): r is PluginGrant =>
      r.kind === "plugin" &&
      agentGrantPluginTargetKey(r.target) === agentGrantPluginTargetKey(target),
  );
}
function terms(scope: ToolScope, readOnly = false): Terms {
  return {
    access: readOnly || scope.kind === "readOnly" ? "read" : "read-write",
    ...(scope.kind === "selected" ? { tools: scope.names } : {}),
  };
}

function accountTerms(resource: PluginGrant, accountId: string): Terms | null {
  if (!resource.accounts) return resource;
  const row = resource.accounts.find((a) => a.accountId === accountId);
  if (!row) return null;
  return { access: row.access, tools: intersectToolNames(resource.tools, row.tools) };
}

/** Editing one account keeps the other accounts' ceilings, including names held at plugin level. */
function choose(
  draft: AgentGrantDraft,
  plugin: AccessPluginView,
  source: PluginSource,
  target: AgentGrantPluginTarget,
  choice: Terms | null,
): AgentGrantDraft {
  const prior = held(draft, target);
  const without = () => (prior ? toggleDraftResource(draft, prior, false) : draft);
  if (source.kind !== "account")
    return choice
      ? toggleDraftResource(draft, { kind: "plugin", target, ...choice }, true)
      : without();
  const ids =
    prior?.accounts?.map((a) => a.accountId) ??
    plugin.sources.flatMap((s) => (s.source.kind === "account" ? [s.source.accountId] : []));
  const accounts: PluginAccountAccess = [];
  for (const accountId of ids) {
    if (!prior || accountId === source.accountId) continue;
    const saved = accountTerms(prior, accountId);
    if (saved)
      accounts.push({
        accountId,
        access: saved.access,
        ...(saved.tools ? { tools: saved.tools } : {}),
      });
  }
  if (choice) accounts.push({ accountId: source.accountId, ...choice });
  return accounts.length
    ? toggleDraftResource(draft, scopedPluginGrant(target, "read-write", accounts), true)
    : without();
}

export function agentPluginSelection(
  plugin: AccessPluginView,
  draft: AgentGrantDraft,
  targets: readonly DevicePluginTarget[],
) {
  const sources = plugin.sources.map((item) => {
    const { source } = item;
    const target = targetOf(plugin.pluginId, source, targets);
    const resource = target && held(draft, target);
    const selected =
      resource && source.kind === "account" ? accountTerms(resource, source.accountId) : resource;
    const covered =
      source.kind === "device" && draftHas(draft, { kind: "device", deviceId: source.deviceId });
    const scope = covered
      ? allTools
      : selected
        ? toolScopeOf(selected.access, selected.tools)
        : null;
    const readOnly = !covered && selected?.access === "read" && scope?.kind === "selected";
    return { item, source, target, covered, scope, readOnly };
  });
  const picked = sources.filter((s) => s.scope);
  const first = picked[0];
  const scope = first?.scope;
  const common =
    scope &&
    picked.every(
      (s) =>
        s.scope &&
        toolScopeWithin(s.scope, scope) &&
        toolScopeWithin(scope, s.scope) &&
        s.readOnly === first.readOnly,
    )
      ? { scope, readOnly: first.readOnly }
      : null;
  return {
    sources,
    picked,
    common,
    summary: !picked.length
      ? words.off
      : common
        ? toolsSummary(plugin, common.scope)
        : words.varies,
  };
}

export function agentPluginView(
  view: AccessView,
  plugin: AccessPluginView,
  draft: AgentGrantDraft,
  targets: readonly DevicePluginTarget[],
) {
  const selection = agentPluginSelection(plugin, draft, targets);
  const { common } = selection;
  const sources = selection.sources.map(({ item, source, target, covered, scope, readOnly }) => {
    const limited = scope && !toolScopeWithin(scope, item.tools);
    const device =
      source.kind === "device" ? view.devices.find((d) => d.deviceId === source.deviceId) : null;
    const blocked = item.decision === "refuse" || device?.access === "none";
    const destination =
      device?.access === "none"
        ? accessDestination({ kind: "device", deviceId: device.deviceId })
        : accessDestination({ kind: "plugin", pluginId: plugin.pluginId, source });
    const edit = (next: AgentGrantDraft, choice: Terms | null) =>
      !target || covered ? next : choose(next, plugin, source, target, choice);
    return {
      source,
      title: item.name,
      target,
      on: !!scope,
      scope,
      covered,
      disabled: !target || covered,
      summary: blocked
        ? words.blocked
        : covered
          ? words.covered
          : !target
            ? words.missing
            : scope
              ? toolsSummary(plugin, scope)
              : words.off,
      blocked,
      link: blocked
        ? { label: words.open(device?.access === "none" ? device.name : plugin.name), destination }
        : null,
      limited,
      readOnly,
      picker:
        scope && !covered
          ? toolPickerView(plugin, scope, {
              limit: limited ? words.toolLimit([item.name]) : null,
              readOnly,
            })
          : null,
      set: (on: boolean) => (on === !!scope ? draft : edit(draft, on ? terms(allTools) : null)),
      setTools: (next: ToolScope) => edit(draft, terms(next, readOnly && next.kind === "selected")),
      edit,
    };
  });
  const picked = sources.filter((s) => s.on);
  const blocked = !!sources.length && sources.every((s) => s.blocked);
  const limited = picked.filter((s) => s.limited).map((s) => s.title);
  const editable = picked.filter((s) => !s.disabled);
  return {
    title: plugin.name,
    pluginId: plugin.pluginId,
    icon: plugin.icon,
    sources,
    summary: blocked ? words.blocked : selection.summary,
    on: !!picked.length,
    disabled: sources.every((s) => s.disabled),
    label: words.usePlugin(plugin.name),
    detail:
      picked.length && picked.length < sources.length
        ? accessList(picked.map((s) => s.title))
        : null,
    note: blocked ? words.blockedNote(plugin.name) : null,
    link: blocked ? sources[0]?.link : null,
    picker:
      common && editable.length === picked.length
        ? toolPickerView(plugin, common.scope, {
            limit: limited.length ? words.toolLimit(limited) : null,
            readOnly: common.readOnly,
          })
        : null,
    set: (on: boolean) =>
      sources.reduce(
        (next, s) => (s.on === on ? next : s.edit(next, on ? terms(allTools) : null)),
        draft,
      ),
    setTools: (scope: ToolScope) =>
      editable.reduce(
        (next, s) => s.edit(next, terms(scope, s.readOnly && scope.kind === "selected")),
        draft,
      ),
  };
}
