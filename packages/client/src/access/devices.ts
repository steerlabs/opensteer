import type { AccessDecision } from "@opensteer/core";
import type { AccessChange, AccessDeviceView, AccessView } from "@opensteer/protocol";
import { accessCopy as words } from "./copy.js";
import { computerUseView } from "./computer-use.js";
import { filesView } from "./files.js";
import { pluginMatches, pluginSourceRule } from "./plugins.js";
import { toolsSummary } from "./tools.js";
import type { AccessDestination } from "./destinations.js";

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
  options: { here?: string | null; home?: string | null; browser?: boolean; setup?: boolean } = {},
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
  const rows: {
    title: string;
    detail: string | null;
    summary: string;
    destination: AccessDestination | null;
  }[] = [];
  if (!cloud && (device.apps || device.screen)) {
    const { title, detail, summary } = computerUseView(device);
    rows.push({ title, detail, summary, destination: { page: "apps", deviceId, focus: null } });
  }
  const files = filesView(device, view.devices.find((item) => item.main)?.name, options.home);
  if (files)
    rows.push({
      title: files.title,
      detail: files.detail,
      summary: files.summary,
      destination: device.files?.alwaysOn ? null : { page: "files", deviceId },
    });
  const plugins = devicePluginsView(view, device);
  if (plugins.total)
    rows.push({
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
    needs: off || options.setup ? null : device.needs,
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
export function devicePluginsView(view: AccessView, device: AccessDeviceView, query = "") {
  const { deviceId, name, access } = device;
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
        // Every tool is the usual answer, so a row only says where there are fewer.
        detail:
          rule.decision === "refuse" || item.tools.kind === "all"
            ? null
            : toolsSummary(plugin, item.tools),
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
  const kind = deviceKind(device.platform);
  return {
    title: words.plugins,
    lead: words.pluginsLead(kind),
    note: access === "none" ? words.disabled(name) : null,
    total: all.length,
    summary: same ?? words.pluginsSummary(count("allow"), all.length),
    detail: same ? words.pluginsDetail(0, 0) : words.pluginsDetail(count("ask"), count("refuse")),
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
