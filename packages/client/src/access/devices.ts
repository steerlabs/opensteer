import {
  devicePermissionsOff,
  type AccessDecision,
  type DevicePermissionKey,
  type DevicePermissionsMap,
} from "@opensteer/core";
import type { AccessChange, AccessDeviceView, AccessView } from "@opensteer/protocol";
import {
  allowFoldersFrom,
  appsPermissions,
  filesPermissions,
  macBlocksFolders,
} from "../host/device-permissions.js";
import { accessCopy as words } from "./copy.js";
import { computerUseView } from "./computer-use.js";
import { filesView } from "./files.js";
import { pluginMatches, pluginSourceRule } from "./plugins.js";
import { toolsSummary } from "./tools.js";
import type { AccessDestination } from "./destinations.js";
import { offOnDevice, pluginOffOnDevice } from "./off-on-device.js";

export interface DeviceAccessRow {
  readonly id: "apps" | "files" | "plugins";
  readonly title: string;
  readonly detail: string | null;
  readonly summary: string;
  readonly destination: AccessDestination | null;
  /** What the device's system keeps off, for the Turn on it can be given here; else null. */
  readonly turnOn: readonly DevicePermissionKey[] | null;
}

export function deviceKind(platform: string) {
  switch (platform.toLowerCase()) {
    case "darwin":
    case "mac":
    case "macos":
      return words.mac;
    case "ios":
    case "iphone":
      return words.iphone;
    case "android":
    case "phone":
      return words.phone;
    case "windows":
    case "win32":
      return words.pc;
    default:
      return words.computer;
  }
}

export function deviceAccessRows(view: AccessView, here?: string | null) {
  return view.devices
    .map((device) => {
      const local = device.deviceId === here;
      return {
        device,
        title: device.name,
        main: device.main,
        local,
        detail:
          [device.main && words.runsTasks, local && words.thisDevice(deviceKind(device.platform))]
            .filter(Boolean)
            .join(". ") || null,
        summary: words.deviceSummary(device.access, device.changed),
        destination: { page: "device", deviceId: device.deviceId } as const,
      };
    })
    .sort((a, b) => Number(b.main) - Number(a.main) || Number(b.local) - Number(a.local));
}

export function deviceAccessView(
  view: AccessView,
  device: AccessDeviceView,
  options: {
    here?: string | null;
    home?: string | null;
    browser?: boolean;
    setup?: boolean;
    /** What the device's own system allows, as it last said. */
    permissions?: DevicePermissionsMap | null | undefined;
    /** Why Computer Use can't be turned on here at all. */
    computerUseOff?: string | null | undefined;
  } = {},
) {
  const { deviceId, name, main, access, changed } = device;
  const kind = deviceKind(device.platform);
  const off = access === "none";
  const phone = !!device.screen || kind === words.phone || kind === words.iphone;
  const cloud =
    device.platform === "cloud" || (main && !device.apps && !phone && !device.plugins.length);
  const preset = cloud
    ? null
    : {
        value: access,
        choices: words.presets(main).map((choice) => ({
          ...choice,
          change: { kind: "device", deviceId, access: choice.value } satisfies AccessChange,
        })),
        note: words.presetNote(access, changed, kind),
        reset:
          !off && changed
            ? {
                label: words.reset(changed),
                change: { kind: "device", deviceId, access, reset: true } satisfies AccessChange,
              }
            : null,
      };
  const here = options.here === deviceId;
  const permissions = off || options.setup ? null : options.permissions;
  const rows: DeviceAccessRow[] = [];
  const add = (
    row: Omit<DeviceAccessRow, "turnOn">,
    takes: readonly DevicePermissionKey[] = [],
    about: Parameters<typeof offOnDevice>[3] = {},
  ) => {
    const wanted = devicePermissionsOff(permissions, takes);
    rows.push({ ...row, ...offOnDevice(row, wanted, { name, here }, about) });
  };
  if (!cloud && (device.apps || device.screen)) {
    const { title, detail, summary, rule } = computerUseView(device);
    add(
      { id: "apps", title, detail, summary, destination: { page: "apps", deviceId, focus: null } },
      rule === "refuse" ? [] : appsPermissions,
      { cannot: here ? options.computerUseOff : null },
    );
  }
  const files = filesView(device, view.devices.find((item) => item.main)?.name, options.home);
  if (files)
    add(
      {
        id: "files",
        title: files.title,
        detail: files.detail,
        summary: files.summary,
        destination: device.files?.alwaysOn ? null : { page: "files", deviceId },
      },
      files.rule === "refuse" ? [] : filesPermissions,
      { blocks: macBlocksFolders, from: allowFoldersFrom(name) },
    );
  const plugins = devicePluginsView(view, device, "", { here: options.here, permissions });
  if (plugins.total)
    add({
      id: "plugins",
      title: plugins.title,
      detail: plugins.detail,
      summary: plugins.summary,
      destination: { page: "plugins", deviceId },
    });
  return {
    title: name,
    detail: main ? words.mainNote : options.here === deviceId ? words.thisDevice(kind) : null,
    phone,
    cloud,
    main,
    preset,
    rows,
    browser: phone || off || options.browser === false ? null : words.browserLine,
    who:
      off || options.setup || !device.agents.length
        ? null
        : {
            note: words.whoElse(
              device.agents.map((agent) => agent.name),
              kind,
            ),
            label: words.seeAgents,
            destination: { page: "agents" } as const,
          },
  };
}

/** The plugins agents can use on one device, each with its own choice. A search narrows the rows alone. */
export function devicePluginsView(
  view: AccessView,
  device: AccessDeviceView,
  query = "",
  options: {
    here?: string | null | undefined;
    /** What the device's own system allows, as it last said. */
    permissions?: DevicePermissionsMap | null | undefined;
  } = {},
) {
  const { deviceId, name, access } = device;
  const kind = deviceKind(device.platform);
  const system = kind === words.iphone ? "iPhone Settings" : "macOS";
  const all = view.plugins.flatMap((plugin) => {
    const item = plugin.sources.find(
      ({ source }) => source.kind === "device" && source.deviceId === deviceId,
    );
    if (!item) return [];
    const rule = pluginSourceRule(view, plugin, item);
    return [
      {
        ...rule,
        plugin,
        title: plugin.name,
        ...pluginOffOnDevice(
          {
            summary: rule.summary,
            // Every tool is the usual answer, so a row only says where there are fewer.
            detail:
              rule.decision === "refuse"
                ? null
                : (item.needs?.title ??
                  (item.tools.kind === "all" ? null : toolsSummary(plugin, item.tools))),
          },
          plugin,
          { decision: rule.decision, tools: item.tools },
          options.permissions,
          // The row's choice stands where its summary would, so its line says it is off.
          { name, here: options.here === deviceId, says: `Off in ${system}` },
        ),
        destination: {
          page: "plugin",
          pluginId: plugin.pluginId,
          source: item.source,
        } as const,
      },
    ];
  });
  const rows = all.filter((row) => pluginMatches(row, query));
  const count = (decision: AccessDecision) => all.filter((r) => r.decision === decision).length;
  // One word where one answer holds for all of them; "All 25 allowed" says more than "Allow".
  const same =
    all[0] && count(all[0].decision) === all.length && count("allow") < 2 ? all[0].summary : null;
  const off = all.filter((row) => row.off).length;
  return {
    title: words.plugins,
    lead: words.pluginsLead(kind),
    note: access === "none" ? words.disabled(name) : null,
    total: all.length,
    summary: same ?? words.pluginsSummary(count("allow"), all.length),
    detail: words.pluginsDetail(
      same ? 0 : count("ask"),
      same ? 0 : count("refuse"),
      off ? `${off} off in ${system}` : null,
    ),
    /** Null while there are few enough to read at a glance. */
    search: all.length > 8 ? words.searchPlugins(all.length) : null,
    groups: [
      { key: "device", title: words.pluginsFromDevice(kind), fromDevice: true },
      { key: "installed", title: words.installed, fromDevice: false },
    ].flatMap(({ fromDevice, ...group }) => {
      const held = rows.filter((row) => row.plugin.fromDevice === fromDevice);
      return held.length ? [{ ...group, rows: held }] : [];
    }),
    empty: rows.length ? null : query.trim() ? words.noPluginMatch : words.noPlugins,
  };
}
