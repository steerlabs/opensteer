import type { AccessChange, AccessDeviceView, AccessView } from "@opensteer/protocol";
import { accessCopy as words, accessList } from "./copy.js";
import { computerUseView } from "./computer-use.js";
import { filesView } from "./files.js";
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
  const builtIns = device.plugins.flatMap(
    (id) => view.plugins.find((plugin) => plugin.pluginId === id)?.name ?? [],
  );
  const installed = view.plugins.flatMap((plugin) =>
    !plugin.fromDevice &&
    plugin.sources.some(
      (source) => source.source.kind === "device" && source.source.deviceId === deviceId,
    )
      ? [plugin.name]
      : [],
  );
  const plugins = [...builtIns, ...installed];
  if (plugins.length)
    rows.push({
      title: words.plugins,
      detail: accessList(plugins),
      summary: String(plugins.length),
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
