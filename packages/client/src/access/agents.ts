import {
  AgentGrantResourceSchema,
  AgentGrantSchema,
  agentGrantResourceKey,
  type AgentGrantResource,
  type ThreadAccessMode,
} from "@opensteer/core";
import type { AccessView, AgentConnection } from "@opensteer/protocol";
import { agentBrowserOptions, type ProfileOption } from "../host/connected-agent-options.js";
import {
  draftHas,
  toggleDraftResource,
  grantFromDraft,
  connectionGrant,
  sameGrant,
  type AgentGrantDraft,
} from "../host/connected-agent-view.js";
import type { ConnectedAgentUpdate } from "../host/connected-agents.js";
import { computerTargetId } from "../host/device-projection.js";
import { unwrapRpcResult } from "../host/rpc-result.js";
import type { HostClient } from "../host/client.js";
import { accessCopy as words, accessList } from "./copy.js";
import { deviceKind } from "./devices.js";
import { accessDestination } from "./destinations.js";
import { agentPluginView, type DevicePluginTarget } from "./agent-plugins.js";

export interface AgentAccessOptions {
  profiles: readonly {
    deviceId: string | null;
    title: string;
    resource: ProfileOption["resource"];
  }[];
  apps: readonly {
    title: string;
    resource: Extract<AgentGrantResource, { kind: "computer-app" }>;
  }[];
  targets: readonly DevicePluginTarget[];
}

/** A paused row still names the same selection. A revoked one never does. */
export async function readAgentAccessOptions(
  client: Pick<HostClient, "rpc" | "getSnapshot">,
  signal?: AbortSignal,
): Promise<AgentAccessOptions> {
  const { connections } = unwrapRpcResult(
    await client.rpc["integrations.get"]({}, signal ? { signal } : undefined),
  );
  const snapshot = client.getSnapshot();
  const profiles = agentBrowserOptions(snapshot).profiles.map((profile) => ({
    title: profile.name,
    resource: profile.resource,
    deviceId: profile.homeRunnerId
      ? (snapshot.machines.find((m) => m.selfRunnerId === profile.homeRunnerId)?.id ??
        profile.homeRunnerId)
      : null,
  }));
  const apps: AgentAccessOptions["apps"][number][] = [];
  const targets: DevicePluginTarget[] = [];
  for (const row of connections) {
    const deviceId = computerTargetId(row.computer);
    if (!deviceId || !row.computer || row.status === "revoked" || row.status === "pending")
      continue;
    const { app } = row.computer;
    const screen = snapshot.machines.find((m) => m.id === deviceId)?.phoneDisplay?.definitionId;
    if (!app && row.definitionId !== screen) {
      targets.push({ deviceId, pluginId: row.definitionId, connectionId: row.id });
      continue;
    }
    const resource = AgentGrantResourceSchema.safeParse({
      kind: "computer-app",
      deviceId,
      approvalId: row.id,
      app: app
        ? { kind: "mac-app", bundleId: app.bundleId, teamId: app.teamId }
        : { kind: "phone-screen", definitionId: screen },
    });
    if (resource.success && resource.data.kind === "computer-app")
      apps.push({ resource: resource.data, title: app?.displayName ?? words.screen });
  }
  return { profiles, apps, targets };
}

export function agentAccessView(
  view: AccessView,
  draft: AgentGrantDraft,
  mode: ThreadAccessMode,
  options: AgentAccessOptions,
) {
  const seen = new Set<string>();
  function toggle(
    title: string,
    resource: AgentGrantResource,
    covered: string | null = null,
    detail: string | null = null,
  ) {
    seen.add(agentGrantResourceKey(resource));
    return {
      title,
      key: agentGrantResourceKey(resource),
      detail: covered ?? detail,
      link: null,
      on: !!covered || draftHas(draft, resource),
      disabled: !!covered,
      set: (on: boolean) => (covered ? draft : toggleDraftResource(draft, resource, on)),
    };
  }
  const devices = view.devices
    .map((device) => {
      const { deviceId } = device;
      const whole = { kind: "device", deviceId } as const;
      const covered = draftHas(draft, whole) ? words.covered : null;
      const apps = { kind: "device-apps", deviceId } as const;
      const blocked = (kind: "files" | "apps", title: string) =>
        device.access !== "none" && device[kind]?.rule === "refuse"
          ? { label: words.open(title), destination: accessDestination({ kind, deviceId }) }
          : null;
      const rows = [];
      if (covered) rows.push(toggle(words.whole, whole));
      if (device.apps)
        rows.push({
          ...toggle(
            words.computerUse,
            apps,
            covered,
            device.apps.rule === "refuse"
              ? words.blocked
              : words.allowedApps(deviceKind(device.platform)),
          ),
          link: blocked("apps", words.computerUse),
        });
      for (const app of options.apps) {
        if (app.resource.deviceId !== deviceId) continue;
        const named = app.resource.app.kind === "mac-app";
        rows.push(
          toggle(
            app.title,
            app.resource,
            covered ?? (named && draftHas(draft, apps) ? words.coveredApps : null),
          ),
        );
      }
      if (device.files || device.apps)
        rows.push(toggle(words.browser, { kind: "guest-browser", deviceId }, covered));
      for (const profile of options.profiles) {
        if (profile.deviceId === deviceId)
          rows.push(toggle(profile.title, profile.resource, covered, words.profiles));
      }
      if (device.files) {
        const rest = (draft.files ?? []).filter((id) => id !== deviceId);
        rows.push({
          title: words.filesTitle,
          key: "files",
          on: !!covered || !!draft.files?.includes(deviceId),
          disabled: !!covered,
          detail: covered ?? (device.files.rule === "refuse" ? words.blocked : null),
          link: blocked("files", words.filesTitle),
          set: (on: boolean) =>
            covered ? draft : { ...draft, files: on ? [...rest, deviceId] : rest },
        });
      }
      const picked = rows.filter((r) => r.on);
      return {
        deviceId,
        title: device.name,
        rows,
        summary: picked.length ? accessList(picked.map((r) => r.title)) : words.off,
        note: device.access === "none" ? words.deviceLimit(device.name) : null,
        link:
          device.access === "none"
            ? { label: words.open(device.name), destination: { page: "device", deviceId } as const }
            : null,
      };
    })
    .filter((d) => d.rows.length);
  const plugins = view.plugins.map((plugin) =>
    agentPluginView(view, plugin, draft, options.targets),
  );
  for (const plugin of plugins)
    for (const { target } of plugin.sources) {
      if (target) seen.add(agentGrantResourceKey({ kind: "plugin", target, access: "read" }));
    }
  const profiles = options.profiles
    .filter((p) => !view.devices.some((d) => d.deviceId === p.deviceId))
    .map((p) => toggle(p.title, p.resource));
  const other = draft.resources
    .filter((r) => !seen.has(agentGrantResourceKey(r)))
    .map((r) => toggle(words.missing, r));
  for (const id of draft.files ?? [])
    if (!view.devices.some((d) => d.deviceId === id && d.files)) {
      other.push({
        title: words.filesTitle,
        key: "files:" + id,
        detail: words.missing,
        link: null,
        on: true,
        disabled: false,
        set: () => ({ ...draft, files: draft.files!.filter((d) => d !== id) }),
      });
    }
  const selected = draft.scope === "selected";
  const [label, note, detail] = words.mode[mode];
  return {
    scope: draft.scope,
    choices: words.scope.map((choice) => ({ ...choice, draft: { ...draft, scope: choice.value } })),
    summary: selected
      ? words.selection(
          devices.filter((d) => d.rows.some((r) => r.on)).length,
          plugins.filter((p) => p.on).length,
          draft.tasks,
          profiles.filter((p) => p.on).length,
          other.length,
        )
      : words.scope[0].label,
    devices: selected ? devices : [],
    profiles: selected ? profiles : [],
    plugins: selected ? plugins : [],
    other: selected ? other : [],
    tasks: { on: draft.tasks, set: (on: boolean) => ({ ...draft, tasks: on }) },
    mode: { value: mode, label, detail, note: note + " " + words.limit, choices: words.modes },
    valid: AgentGrantSchema.safeParse(grantFromDraft(draft)).success,
  };
}

/** Pass the result to connectedAgentsClient(client).update(connection.id, update). */
export function agentAccessUpdate(
  connection: AgentConnection,
  draft: AgentGrantDraft,
  mode = connection.accessMode,
): ConnectedAgentUpdate {
  const grant = AgentGrantSchema.parse(grantFromDraft(draft));
  return {
    expectedRevision: connection.grantRevision ?? 1,
    ...(sameGrant(connectionGrant(connection), grant) ? {} : { grant }),
    ...(mode === connection.accessMode ? {} : { accessMode: mode }),
  };
}
